import { expect, it, vi } from 'vitest';
import { createGitHubIssues } from '../intent-github-issues.js';
const repo = 'team/app';
const project = { id: 'p', gitRepo: repo };
const binding = {
  projectId: 'p',
  repo,
  installationId: 1,
  repositoryId: 2,
  issueReaderInstallationId: 3,
};
const issue = {
  number: 4,
  title: 'Ticket',
  body: 'Steps',
  html_url: 'https://github.com/team/app/issues/4',
  state: 'open',
  node_id: 'node',
};
const source = {
  bindingId: 'github-issues-2',
  resourceType: 'issue',
  resourceId: '4',
  resourceUrl: issue.html_url,
};
function reader() {
  const fetchImpl = vi.fn();
  const access = vi.fn(async () => ({ fetchImpl }));
  const api = createGitHubIssues({
    bindings: [binding],
    origin: 'https://dashboard.invalid',
    access,
  });
  return { api, fetchImpl, access };
}
it('reads GitHub issue and discussion pages in the project repository only', async () => {
  const { api, fetchImpl, access } = reader();
  expect(api.trackers(project)).toMatchObject([
    { id: source.bindingId, provider: 'github-issues', externalProjectKey: repo },
  ]);
  expect(api.trackers({ ...project, id: 'other' })).toEqual([]);
  fetchImpl.mockResolvedValueOnce(
    Response.json([{ pull_request: {} }, issue], {
      headers: { link: '<https://other.invalid>; rel="next"' },
    }),
  );
  const browse = (id, comments = false) =>
    api.browse(project, source.bindingId, id, comments, new URLSearchParams('q=ticket'));
  expect(await browse()).toMatchObject({
    items: [{ resourceId: '4', title: 'Ticket' }],
    hasNext: true,
  });
  fetchImpl
    .mockResolvedValueOnce(Response.json(issue))
    .mockResolvedValueOnce(Response.json([{ id: 1, body: 'Comment' }]));
  expect(await browse('4', true)).toMatchObject({
    comments: [{ id: '1', body: 'Comment' }],
    nextPage: null,
  });
  expect(access).toHaveBeenCalledWith('p', binding, 'issues:read');
  for (const [url, options] of fetchImpl.mock.calls) {
    expect(url.startsWith('https://api.github.com/repos/team/app/issues')).toBe(true);
    expect(options).toMatchObject({ method: 'GET', redirect: 'error' });
  }
});
it('pins the verified issue and rejects forged, closed, transferred and PR sources', async () => {
  const { api, fetchImpl, access } = reader();
  for (const target of [
    { ...project, id: 'other' },
    { ...project, gitRepo: 'team/other' },
  ])
    await expect(api.pin(target, source)).rejects.toThrow();
  expect(access).not.toHaveBeenCalled();
  for (const patch of [
    { state: 'closed' },
    { pull_request: {} },
    { number: 5 },
    { node_id: null },
    { html_url: 'https://other.invalid' },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json({ ...issue, ...patch }));
    await expect(api.pin(project, source)).rejects.toThrow();
  }
  fetchImpl.mockImplementation(async () => Response.json(issue));
  await expect(
    api.pin(project, { ...source, resourceUrl: 'https://other.invalid' }),
  ).rejects.toThrow();
  expect(await api.pin(project, source)).toMatchObject({
    source: { ...source, provider: 'github-issues' },
    hostedIssue: { binding, nodeId: 'node', number: 4 },
  });
});

const upload = 'https://github.com/user-attachments/files/123/notes.txt';
const imageId = '11111111-2222-3333-4444-555555555555';
const imageUrl = 'https://github.com/user-attachments/assets/' + imageId;
const signed =
  'https://private-user-images.githubusercontent.com/123/456-' + imageId + '.png?sig=private';
const pinned = { binding, number: 4, nodeId: issue.node_id };

function attachmentReader() {
  const { api, access, fetchImpl } = reader();
  access.mockResolvedValue({ token: 'reader-material', fetchImpl });
  const currentIssue = {
    ...issue,
    body: upload + '?api=ignored\nhttps://example.invalid/unsafe.txt',
  };
  const asset = vi.fn();
  fetchImpl.mockImplementation(async (url, options) => {
    if (!url.startsWith('https://api.github.com/')) return asset(url, options);
    if (!url.includes('/comments')) return Response.json(currentIssue);
    if (url.endsWith('page=1'))
      return Response.json([{ id: 1, body: upload }], {
        headers: { link: '<https://other.invalid>; rel="next"' },
      });
    return Response.json([
      { id: 2, body: '![Diagram](' + imageUrl + ')', body_html: '<img src="' + signed + '">' },
    ]);
  });
  const read = (id) => api.attachments(project, pinned, id);
  return { read, asset, currentIssue, fetchImpl, access, api };
}

it('re-discovers files and rendered private images without persisting signed links or forwarding credentials', async () => {
  const { read, asset, fetchImpl } = attachmentReader();
  const { attachments } = await read();
  expect(attachments).toMatchObject([
    { filename: 'notes.txt', commentId: null },
    { skipReason: expect.any(String) },
    { commentId: '2' },
  ]);
  expect(JSON.stringify(attachments)).not.toContain('https:');
  expect(await read(attachments[1].id)).toMatchObject({ status: 'skipped' });
  expect(await read('a'.repeat(64))).toMatchObject({ status: 'failed' });
  expect(asset).not.toHaveBeenCalled();
  asset
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: signed } }))
    .mockResolvedValueOnce(new Response('notes', { headers: { 'content-type': 'text/plain' } }))
    .mockResolvedValueOnce(
      new Response(Buffer.from('89504e470d0a1a0a', 'hex'), {
        headers: { 'content-type': 'image/png' },
      }),
    );
  const notes = await read(attachments[0].id);
  expect(notes).toMatchObject({ bytes: Buffer.from('notes'), source: { attachmentUrl: upload } });
  const image = await read(attachments[2].id);
  expect(image).toMatchObject({
    descriptor: { filename: imageId + '.png' },
    source: { attachmentUrl: imageUrl, commentId: '2' },
  });
  expect(JSON.stringify([notes, image])).not.toContain('sig=');
  expect(
    asset.mock.calls.map(([url, options]) => [
      url,
      options.headers?.Authorization,
      options.redirect,
    ]),
  ).toEqual([
    [upload, 'Bearer reader-material', 'manual'],
    [signed, undefined, 'manual'],
    [signed, undefined, 'manual'],
  ]);
  expect(
    fetchImpl.mock.calls.some(
      ([, opts]) => opts.headers?.Accept === 'application/vnd.github.full+json',
    ),
  ).toBe(true);
});
it('rejects changed grants, issue replacement and vanished references before download', async () => {
  const { api, read, currentIssue, access, asset } = attachmentReader();
  expect(() =>
    api.attachments(project, {
      ...pinned,
      binding: { ...binding, issueReaderInstallationId: 100 },
    }),
  ).toThrow();
  expect(access).not.toHaveBeenCalled();
  const { attachments } = await read();
  currentIssue.node_id = 'replacement';
  await expect(read(attachments[0].id)).rejects.toThrow(/verify/);
  currentIssue.node_id = issue.node_id;
  currentIssue.state = 'closed';
  await expect(read()).rejects.toThrow(/verify/);
  expect(asset).not.toHaveBeenCalled();
});
it.each([
  [
    () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private' } }),
    'failed',
  ],
  [() => new Response('private', { status: 403 }), 'failed'],
  [() => new Response('HTML', { headers: { 'content-type': 'text/html' } }), 'skipped'],
  [() => new Response('reader-material'), 'skipped'],
  [() => new Response(Buffer.from([0x00, 0xff])), 'skipped'],
  [
    () =>
      new Response('<html>sign in</html>', {
        headers: {
          'content-type': 'image/png',
          'content-disposition': 'attachment; filename="diagram.png"',
        },
      }),
    'skipped',
  ],
  [
    () =>
      new Response('fake zip', {
        headers: { 'content-disposition': 'attachment; filename="brief.docx"' },
      }),
    'skipped',
  ],
  [
    () =>
      new Response('x', {
        headers: { 'content-disposition': 'attachment; filename="../bad.txt"' },
      }),
    'skipped',
  ],
  [() => new Response(Buffer.alloc(5 * 1024 * 1024 + 1)), 'skipped'],
])(
  'handles unsafe and oversized files without disclosing provider details %#',
  async (response, status) => {
    const { read, asset } = attachmentReader();
    asset.mockResolvedValueOnce(response());
    const result = await read((await read()).attachments[0].id);
    expect(result).toEqual({ status, reason: expect.any(String) });
    expect(result.reason).not.toContain('private');
    expect(asset).toHaveBeenCalledTimes(1);
  },
);
