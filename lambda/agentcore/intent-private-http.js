import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Readable } from 'node:stream';
import { intentFunctionOrigin } from '../shared/platform/azure/intent-routes.js';

const privateAddresses = new BlockList();
privateAddresses.addSubnet('10.0.0.0', 8);
privateAddresses.addSubnet('172.16.0.0', 12);
privateAddresses.addSubnet('192.168.0.0', 16);

// Check the actual socket lookup, not a separate DNS preflight. Keep the
// pinned Functions hostname for TLS and Host. Never follow a redirect or
// send a capability to the public address when a private DNS link is lost.
export async function privateIntentPost(
  url,
  { method, body, headers, signal, redirect },
  { resolve = lookup, send = request } = {},
) {
  const target = new URL(url);
  intentFunctionOrigin(target.origin);
  if (
    method !== 'POST' ||
    redirect !== 'error' ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw new Error('Invalid private intent request');
  signal.throwIfAborted();
  return new Promise((fulfill, reject) => {
    const req = send(
      target,
      {
        method,
        headers,
        signal,
        agent: false,
        family: 4,
        rejectUnauthorized: true,
        lookup(hostname, _options, callback) {
          resolve(hostname, { family: 4 }, (error, address) => {
            if (error || !isIPv4(address) || !privateAddresses.check(address)) {
              callback(new Error('A private intent endpoint is required'));
              return;
            }
            callback(null, address, 4);
          });
        },
      },
      (reply) => {
        if (reply.statusCode !== 200) {
          reply.destroy();
          reject(new Error('Private intent request failed'));
          return;
        }
        fulfill(new Response(Readable.toWeb(reply), { headers: reply.headers }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
