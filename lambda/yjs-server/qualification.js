// Operator client only. Use the same protocol and locked dependencies as the
// document service, without shipping a second copy in the dashboard or API.
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as sync from 'y-protocols/sync';
import {
  SYNC,
  PERSISTENCE,
  CAPABILITY,
  PERMISSIONS,
  FLUSH,
  SAVED,
  persistenceMessage,
} from './protocol.js';

// One bounded wait at a time. A frame can arrive while the caller is still
// awaiting its HTTP response. Keep the observation, never a queue of frames.
export function observeSocket(
  url,
  { origin, connect = (target, settings) => new WebSocket(target, settings), timeout = 15000 },
  receive,
) {
  const ws = connect(url, {
    origin,
    followRedirects: false,
    handshakeTimeout: timeout,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });
  let pending,
    failed = false;
  function close() {
    if (failed) return;
    failed = true;
    pending?.();
    ws.terminate();
  }
  ws.on('error', close);
  ws.on('close', close);
  ws.on('open', () => pending?.());
  ws.on('message', (data, binary) => {
    try {
      receive(data, binary);
      pending?.();
    } catch {
      close();
    }
  });
  function wait(test = () => ws.readyState === WebSocket.OPEN) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(close, timeout);
      pending = () => {
        if (!failed && !test()) return;
        clearTimeout(timer);
        pending = undefined;
        if (failed) reject(new Error('Realtime observation failed'));
        else resolve();
      };
      pending();
    });
  }
  return { wait, close, send: (bytes) => ws.send(bytes) };
}

async function join(url, options, writer) {
  const doc = new Y.Doc();
  const markers = doc.getMap('qualification');
  let persistent = false,
    writable,
    synced = 0,
    saved = 0,
    request = 0;
  const socket = observeSocket(url, options, (data, binary) => {
    if (!binary) throw new Error('Expected a document frame');
    const decoder = decoding.createDecoder(data);
    const type = decoding.readVarUint(decoder);
    if (type === SYNC) {
      const kind = decoding.readVarUint(decoder);
      if (kind === sync.messageYjsSyncStep2 || kind === sync.messageYjsUpdate) {
        Y.applyUpdate(doc, decoding.readVarUint8Array(decoder), socket);
        if (kind === sync.messageYjsSyncStep2) synced++;
      }
    } else if (type === PERSISTENCE) {
      const kind = decoding.readVarUint(decoder);
      const value = decoding.readVarUint(decoder);
      if (kind === CAPABILITY) persistent = value === 1;
      if (kind === PERMISSIONS) writable = value === 1;
      if (kind === SAVED && value === request) saved = value;
    }
  });
  function send(write, payload) {
    const frame = encoding.createEncoder();
    encoding.writeVarUint(frame, SYNC);
    write(frame, payload);
    socket.send(encoding.toUint8Array(frame));
  }
  doc.on('update', (update, origin) => {
    if (origin !== socket) send(sync.writeUpdate, update);
  });
  function close() {
    socket.close();
    doc.destroy();
  }
  async function synchronize() {
    const previous = synced;
    send(sync.writeSyncStep1, doc);
    await socket.wait(() => synced > previous);
    if (!persistent || writable !== writer) throw new Error('Unexpected document permissions');
  }
  try {
    await socket.wait();
    await synchronize();
    return {
      markers,
      synchronize,
      close,
      observe: (key, value) => socket.wait(() => markers.get(key) === value),
      async flush() {
        socket.send(persistenceMessage(FLUSH, ++request));
        await socket.wait(() => saved === request);
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

export async function verifySharedDraft({ ownerUrl, viewerUrl, ...options }) {
  const key = randomUUID(),
    forbidden = randomUUID();
  const owner = await join(ownerUrl, options, true);
  let viewer;
  try {
    viewer = await join(viewerUrl, options, false);
    try {
      owner.markers.set(key, true);
      await owner.flush();
      await viewer.observe(key, true);
      // The server processes frames in order. The step-2 reply fences the
      // rejected update. A clean client must never recover the viewer's edit.
      viewer.markers.set(forbidden, true);
      await viewer.synchronize();
      viewer.close();
      viewer = await join(viewerUrl, options, false);
      if (viewer.markers.get(key) !== true || viewer.markers.has(forbidden))
        throw new Error('Unexpected draft on reconnect');
    } finally {
      // The first owner's flush or connection may have failed after a
      // successful write. Clean up from the latest server state in either case.
      const cleanup = await join(ownerUrl, options, true);
      try {
        cleanup.markers.delete(key);
        cleanup.markers.delete(forbidden);
        await cleanup.flush();
      } finally {
        cleanup.close();
      }
    }
    await viewer.observe(key, undefined);
  } finally {
    viewer?.close();
    owner.close();
  }
}
