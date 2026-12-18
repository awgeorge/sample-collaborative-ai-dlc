import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { hash } from './quorum-release.mjs';
// Use the SDK's HTTP boundary so the tests also check identity and conditional
// headers, error decoding and the ETags returned by downloads and uploads.
export function mockJournal(journalUrl) {
  return {
    version: 0,
    versions: new Map(),
    metadata: new Map(),
    versionReads: [],
    lists: [],
    get versionId() {
      return '2026-12-17T00:00:00.' + String(this.version).padStart(7, '0') + 'Z';
    },
    retain(state) {
      this.state = state;
      this.version++;
      this.versions.set(this.versionId, Buffer.from(JSON.stringify(state)));
      return this.versionId;
    },
    // Simulate an independent writer advancing a linked journal.
    appendLinked(state) {
      const previous = this.metadata.get(this.versionId);
      const parent = hash(
        JSON.stringify([previous.quorumparent, this.versionId, previous.quorumsha256]),
      );
      const id = this.retain(state);
      this.metadata.set(id, { quorumparent: parent, quorumsha256: hash(this.versions.get(id)) });
    },
    writes: [],
    async sendRequest(request) {
      assert.equal(request.headers.get('authorization'), 'Bearer fixture');
      const { searchParams } = new URL(request.url);
      const version = searchParams.get('versionid');
      searchParams.delete('timeout');
      if (version) {
        assert.equal(request.method, 'GET');
        this.versionReads.push(version);
      }
      const response = (status, headers, body = {}) => ({
        request,
        status,
        headers: { toJson: () => headers },
        ...body,
      });
      const reject = (status, code) =>
        response(
          status,
          {
            'x-ms-error-code': code,
            'content-type': 'application/xml',
          },
          { bodyAsText: '<Error><Code>' + code + '</Code></Error>' },
        );
      if (this.error) return reject(...this.error);
      if (searchParams.get('comp') === 'list') {
        assert.equal(request.method, 'GET');
        assert.equal(request.url.split('?')[0], journalUrl.split('/applications.json')[0]);
        assert.equal(searchParams.get('restype'), 'container');
        assert.equal(searchParams.get('prefix'), 'applications.json');
        assert.deepEqual(searchParams.get('include').split(',').toSorted(), [
          'deleted',
          'metadata',
          'versions',
        ]);
        assert.ok(Number(searchParams.get('maxresults')) > 0);
        const marker = searchParams.get('marker') ?? '';
        this.lists.push(marker);
        const items = [...this.versions.keys()].map((id) => ({
          name: 'applications.json',
          id,
          current: id === this.versionId,
        }));
        const page = this.listPage?.(items, marker) ?? { items };
        if (page.denied) return reject(403, 'AuthorizationFailure');
        const rows = page.items.map(
          ({ name, id, current, deleted }) =>
            '<Blob><Name>' +
            name +
            '</Name><VersionId>' +
            id +
            '</VersionId>' +
            (current ? '<IsCurrentVersion>true</IsCurrentVersion>' : '') +
            (deleted ? '<Deleted>true</Deleted>' : '') +
            '<Metadata>' +
            Object.entries(this.metadata.get(id) ?? {})
              .map(([key, value]) => '<' + key + '>' + value + '</' + key + '>')
              .join('') +
            '</Metadata>' +
            '<Properties><BlobType>BlockBlob</BlobType></Properties></Blob>',
        );
        const bodyAsText =
          '<EnumerationResults ServiceEndpoint="' +
          new URL(journalUrl).origin +
          '/" ContainerName="' +
          new URL(journalUrl).pathname.split('/')[1] +
          '"><Prefix>applications.json</Prefix>' +
          (marker ? '<Marker>' + marker + '</Marker>' : '') +
          '<Blobs>' +
          rows.join('') +
          '</Blobs><NextMarker>' +
          (page.next ?? '') +
          '</NextMarker></EnumerationResults>';
        return response(200, { 'content-type': 'application/xml' }, { bodyAsText });
      }
      assert.equal(request.url.split('?')[0], journalUrl);
      assert.equal(searchParams.size, version ? 1 : 0, request.url);
      const etag = '"' + this.version + '"';
      if (request.method === 'HEAD') return response(200, { etag });
      if (request.method === 'GET') {
        const bytes = version
          ? this.versions.get(version)
          : this.state && Buffer.from(JSON.stringify(this.state));
        if (!bytes) return reject(404, 'BlobNotFound');
        return response(
          200,
          {
            etag,
            'x-ms-version-id': version ?? this.versionId,
            ...Object.fromEntries(
              Object.entries(this.metadata.get(version ?? this.versionId) ?? {}).map(
                ([key, value]) => ['x-ms-meta-' + key, value],
              ),
            ),
            'content-length': String(bytes.length),
          },
          { readableStreamBody: Readable.from(bytes) },
        );
      }
      assert.equal(request.method, 'PUT');
      const match = request.headers.get('if-match');
      const create = request.headers.get('if-none-match');
      if (this.version ? match !== etag : create !== '*') return reject(412, 'ConditionNotMet');
      this.retain(JSON.parse(Buffer.from(request.body)));
      this.metadata.set(this.versionId, {
        quorumsha256: request.headers.get('x-ms-meta-quorumsha256'),
        quorumparent: request.headers.get('x-ms-meta-quorumparent'),
      });
      this.writes.push(this.state);
      return response(201, { etag: '"' + this.version + '"', 'x-ms-version-id': this.versionId });
    },
  };
}

export function mockRegistry(login, repository, manifest, bytes, remote) {
  return {
    async sendRequest(request) {
      const { origin, pathname, searchParams } = new URL(request.url);
      assert.equal(origin, 'https://' + login);
      assert.ok(pathname.startsWith('/v2/' + repository + '/'));
      const response = (status, data = {}, body = {}) => ({
        request,
        status,
        headers: Object.assign(new Headers(data), { toJSON: () => data }),
        ...body,
      });
      if (request.method === 'GET') {
        remote.reads++;
        assert.equal(
          decodeURIComponent(pathname),
          '/v2/' + repository + '/manifests/' + manifest.digest,
        );
        if (!remote.bytes || remote.denied)
          return response(
            remote.denied ? 403 : 404,
            { 'content-type': 'application/json' },
            { bodyAsText: '{"errors":[]}' },
          );
        return response(
          200,
          { 'content-type': manifest.mediaType, 'docker-content-digest': manifest.digest },
          { readableStreamBody: Readable.from(remote.bytes) },
        );
      }
      remote.writes.push(request.method);
      if (pathname.includes('/manifests/')) {
        assert.equal(request.method, 'PUT');
        assert.equal(
          decodeURIComponent(pathname),
          '/v2/' + repository + '/manifests/' + manifest.digest,
        );
        assert.deepEqual(Buffer.from(request.body), bytes);
        remote.bytes = bytes;
        return response(201, { 'docker-content-digest': manifest.digest });
      }
      const location = '/v2/' + repository + '/blobs/uploads/fixture?state=1';
      if (request.method === 'POST') return response(202, { location });
      if (request.method === 'PATCH') {
        remote.blob = Buffer.from(request.body);
        return response(202, { location });
      }
      assert.equal(request.method, 'PUT');
      const digest = 'sha256:' + hash(remote.blob);
      assert.equal(searchParams.get('digest'), digest);
      return response(201, {
        'docker-content-digest': remote.wrongDigest ? manifest.digest : digest,
      });
    },
  };
}
