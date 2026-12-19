import { randomUUID } from 'node:crypto';

async function documentUrl({ scope, frontend, base }, api, token) {
  const signed = await api(base + '/realtime-token', { body: {} });
  const now = Math.floor(Date.now() / 1000);
  if (
    typeof signed.token !== 'string' ||
    !/^[\w-]+\.[\w-]+$/.test(signed.token) ||
    !Number.isSafeInteger(signed.exp) ||
    signed.exp <= now ||
    signed.exp > now + 630 ||
    !Array.isArray(signed.scopes) ||
    signed.scopes.length !== 2 ||
    !signed.scopes.includes('intent:' + scope.intentId) ||
    !signed.scopes.includes('project:' + scope.projectId)
  )
    throw new Error('Unexpected document grant');
  const url = new URL('/yjs/intent-draft-' + scope.intentId, frontend.VITE_YJS_SERVER_URL);
  url.searchParams.set('token', token);
  url.searchParams.set('docToken', signed.token);
  return url.href;
}

async function eventUrl({ base, frontend, viewer }) {
  const { url, expiresInSeconds } = await viewer(base + '/realtime-connect', { body: {} });
  // Both service names come from var.name in infra/azure/collaboration.tf.
  const name = new URL(frontend.VITE_YJS_SERVER_URL).hostname.split('-yjs.')[0];
  const prefix = `wss://${name}-events.webpubsub.azure.com/client/hubs/aidlc?access_token=`;
  if (
    expiresInSeconds !== 600 ||
    typeof url !== 'string' ||
    !url.startsWith(prefix) ||
    !/^[\w.-]+$/.test(url.slice(prefix.length))
  )
    throw new Error('Unexpected event grant');
  return url;
}

function verifyMessage(message, { id, content }, scope, discussionId, redacted) {
  if (
    message.id !== id ||
    message.sprintId !== scope.intentId ||
    message.authorId !== scope.ownerUserId ||
    message.discussionId !== discussionId ||
    message.redacted !== redacted ||
    typeof message.content !== 'string' ||
    (redacted ? message.content.includes(content) : message.content !== content)
  )
    throw new Error('Unexpected discussion response');
}

export async function exerciseRealtime(options) {
  const {
    check,
    base,
    scope,
    frontend,
    owner,
    viewer,
    ownerToken,
    viewerToken,
    connect,
    timeout,
    cleanup,
  } = options;
  const { observeSocket, verifySharedDraft } = await check(
    'realtime dependencies',
    () => import('../lambda/yjs-server/qualification.js'),
  );
  const config = { origin: frontend.VITE_APP_ORIGIN, connect, timeout };
  const { ownerUrl, viewerUrl, events } = await check('scoped realtime grants', async () => ({
    ownerUrl: await documentUrl(options, owner, ownerToken),
    viewerUrl: await documentUrl(options, viewer, viewerToken),
    events: await eventUrl(options),
  }));
  await check('draft sync, viewer denial and cleanup', () =>
    verifySharedDraft({ ...config, ownerUrl, viewerUrl }),
  );

  const input = {
    id: 'dm-' + randomUUID(),
    content: 'Disposable deployment qualification message',
  };
  let discussionId,
    delivered = false;
  const socket = await check('Web PubSub connection', async () => {
    const client = observeSocket(events, config, (bytes) => {
      const event = JSON.parse(bytes.toString());
      if (event.sprintId !== scope.intentId) throw new Error('Unexpected event scope');
      if (event.messageId !== input.id || event.action !== 'discussion.message') return;
      if (
        event.discussionId !== discussionId ||
        event.refresh !== true ||
        !event.eventId ||
        typeof event.eventId !== 'string' ||
        Object.keys(event).length !== 6
      )
        throw new Error('Unexpected message hint');
      delivered = true;
    });
    await client.wait();
    return client;
  });
  try {
    discussionId = await check('intent discussion', async () => {
      const thread = await owner(base + '/discussions', { body: { entityType: 'intent' } });
      if (
        thread.sprintId !== scope.intentId ||
        thread.entityType !== 'intent' ||
        thread.entityId !== scope.intentId ||
        typeof thread.id !== 'string' ||
        !/^disc-[a-f0-9-]{36}$/.test(thread.id)
      )
        throw new Error('Unexpected discussion');
      return thread.id;
    });
    const messages = base + '/discussions/' + discussionId + '/messages';
    async function readBack(redacted) {
      const page = await viewer(messages + '?messageId=' + input.id);
      if (!Array.isArray(page.messages) || page.messages.length !== 1)
        throw new Error('Missing message');
      verifyMessage(page.messages[0], input, scope, discussionId, redacted);
    }
    try {
      await check('discussion write and retry', async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await owner(messages, { status: 201, body: input });
          verifyMessage(result, input, scope, discussionId, false);
        }
      });
      await check('Web PubSub delivery and viewer readback', async () => {
        await socket.wait(() => delivered);
        await readBack(false);
      });
    } finally {
      // A lost POST response can still mean a committed message. Always
      // attempt redaction by client ID, with a fresh HTTP deadline.
      await check('discussion cleanup', async () => {
        const result = await cleanup(messages + '/' + input.id + '/redact', { body: {} });
        verifyMessage(result, input, scope, discussionId, true);
      });
    }
    await check('viewer redaction readback', () => readBack(true));
  } finally {
    socket.close();
  }
}
