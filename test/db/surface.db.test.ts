// The REST surface over HTTP, with the real command runner against Postgres.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FailureRecord } from 'graphql-command-runner';
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from 'node-http-refusal';
import { INTERNAL_MESSAGE, OPENAPI_PATH, PATH_PREFIX, UNAUTHENTICATED_MESSAGE } from '../../src/index.ts';
import { SERVICE_NAME, createRunner, migration, runs } from '../fixtures/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { call, chunk, postForm, postJson, rawRequest, requestHead, serveSurface, testAuthenticate, type Answer, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { newWireId } from '../support/ids.ts';

const WIRE_ID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

describe('the REST surface', () => {
  let db: TestDatabase;
  let server: Listening;
  const logger = memoryLogger();
  const failures: FailureRecord[] = [];
  const auth = testAuthenticate(SERVICE_NAME);
  const url = (path: string) => `${server.url}${path}`;
  const get = (path: string, token = 'member', headers: Record<string, string> = {}) => call(url(path), token, { headers });

  before(async () => {
    db = await createTestDatabase('rest');
    await db.migrate(migration(ROLES.service));
    const runner = await createRunner(db.connect(ROLES.service), failures);
    server = await serveSurface({ runner, authenticate: auth.authenticate, serviceName: SERVICE_NAME, logger });
  });
  after(async () => {
    await server?.close();
    await db?.drop();
  });

  async function addFolder(name: string, token = 'member'): Promise<string> {
    const { status, body } = await postJson(url('/api/addFolder'), token, { name });
    assert.equal(status, 200, JSON.stringify(body));
    return body.folder.id;
  }

  describe('routes', () => {
    it('serves every path under /api/: one route per operation, and the OpenAPI document', () => {
      assert.equal(server.surface.pathPrefix, PATH_PREFIX);
      assert.ok(OPENAPI_PATH.startsWith(PATH_PREFIX));
      assert.deepEqual(
        Object.keys(server.surface.openApi['paths'] as object).sort(),
        ['addFolder', 'addNote', 'adminReport', 'echo', 'explode', 'noTags', 'note', 'notes', 'refuse', 'renameFolder', 'shout'].map((n) => `/api/${n}`).sort(),
      );
    });

    it('answers a query on GET, marked for the caller\'s own cache only', async () => {
      const { status, headers, body } = await get('/api/shout?text=hi');
      assert.equal(status, 200);
      assert.equal(body, 'HI');
      assert.equal(headers.get('cache-control'), 'private');
      assert.match(headers.get('content-type') ?? '', /^application\/json/);
    });

    it('answers a query on POST too, for inputs too deep for a query string', async () => {
      const { status, headers, body } = await postJson(url('/api/echo'), 'member', { filters: [{ min: 1, inner: { depth: 2 } }] });
      assert.equal(status, 200);
      assert.deepEqual(body.given, ['filters']);
      assert.equal(headers.get('cache-control'), null);
    });

    it('answers a mutation only on POST', async () => {
      for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
        const { status, headers, body } = await call(url('/api/addFolder?name=x'), 'member', { method });
        assert.equal(status, 405, method);
        assert.equal(headers.get('allow'), 'POST');
        assert.ok(body.errors[0].message);
      }
      assert.equal(runs.get('addFolder') ?? 0, 0);
    });

    it('refuses other methods on a query route with 405, naming GET and POST', async () => {
      for (const method of ['PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
        const { status, headers } = await call(url('/api/shout?text=hi'), 'member', { method });
        assert.equal(status, 405, method);
        assert.equal(headers.get('allow'), 'GET, POST');
      }
    });

    it('refuses an Accept that rules out JSON with 406, and a body that is neither JSON nor a form with 415', async () => {
      assert.equal((await get('/api/shout?text=hi', 'member', { accept: 'text/html' })).status, 406);
      assert.equal((await get('/api/shout?text=hi', 'member', { accept: 'application/json;q=0' })).status, 406);
      assert.equal((await get('/api/shout?text=hi', 'member', { accept: 'text/html, */*;q=0.1' })).status, 200);
      for (const type of ['text/plain', 'multipart/form-data; boundary=x', 'application/json; charset=latin1', 'application/xml']) {
        const { status, body } = await call(url('/api/addFolder'), 'member', { method: 'POST', body: '{"name":"x"}', headers: { 'content-type': type } });
        assert.equal(status, 415, type);
        assert.ok(body.errors[0].message);
      }
      const noType = await call(url('/api/addFolder'), 'member', { method: 'POST', body: new Blob(['{"name":"x"}']) as unknown as string });
      assert.equal(noType.status, 415);
    });

    it('refuses a GET with a body, and a POST with a query string', async () => {
      const { status } = await rawRequest(server.port, requestHead('GET', '/api/shout?text=hi', { authorization: 'Bearer member', 'content-length': '2' }) + '{}');
      assert.equal(status, 400);
      const post = await postJson(url('/api/shout?text=hi'), 'member', {});
      assert.equal(post.status, 400);
    });
  });

  describe('parameters and bodies', () => {
    it('converts query-string parameters by the arguments\' types', async () => {
      const { status, body } = await get(
        '/api/echo?text=a+b&count=3&ratio=0.25&flag=1&colour=BLUE&tags=x&tags[]=y&counts=1&counts=2&filter[min]=5&filter[name]=n&filter[colours]=RED&day=2026-12-02',
      );
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body, {
        given: ['colour', 'count', 'counts', 'day', 'filter', 'flag', 'ratio', 'tags', 'text'],
        text: 'a b',
        count: 3,
        ratio: 0.25,
        flag: true,
        colour: 'BLUE',
        tags: ['x', 'y'],
        counts: [1, 2],
        filter: { min: 5, name: 'n', colours: ['RED'] },
        day: '2026-12-02',
        at: null,
        amount: null,
        id: null,
      });
    });

    it('takes a missing parameter as not given, and an empty one as an empty String or bad input', async () => {
      assert.deepEqual((await get('/api/echo')).body.given, []);
      const empty = await get('/api/echo?text=');
      assert.deepEqual([empty.body.given, empty.body.text], [['text'], '']);
      for (const query of ['count=', 'flag=', 'colour=', 'day=', 'id=', 'amount=']) {
        const { status, body } = await get(`/api/echo?${query}`);
        assert.equal(status, 400, query);
        assert.match(body.errors[0].message, /empty/);
      }
    });

    it('refuses values graphql-js refuses as bad input, before the handler runs', async () => {
      const before = runs.get('echo');
      for (const query of ['colour=red', 'count=99999999999', 'count=x', 'flag=yes', 'nope=1', 'filter[inner][depth]=1', '__proto__[x]=1', 'constructor[prototype][x]=1']) {
        const { status, body } = await get(`/api/echo?${query}`);
        assert.equal(status, 400, query);
        assert.ok(body.errors[0].message, query);
      }
      assert.equal(runs.get('echo'), before);
      assert.equal(({} as Record<string, unknown>)['x'], undefined);
    });

    it('refuses percent-encoding that is not UTF-8, and answers a parse refusal on GET and POST alike, keeping the connection', async () => {
      const onGet = await get('/api/shout?text=%FF');
      const onPost = await postForm(url('/api/shout'), 'member', 'text=%FF');
      for (const answer of [onGet, onPost]) {
        assert.equal(answer.status, 400);
        assert.match(answer.body.errors[0].message, /UTF-8/);
        assert.notEqual(answer.headers.get('connection'), 'close');
      }
    });

    it('takes a JSON body as it is, explicit nulls included', async () => {
      const { status, body } = await postJson(url('/api/echo'), 'member', { text: null, count: 2, filter: { min: null, colours: ['RED'] } });
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body.given, ['count', 'filter', 'text']);
      assert.equal(body.text, null);
      assert.deepEqual(body.filter, { min: null, name: null, colours: ['RED'] });
    });

    it('refuses a JSON body that is not an object of the operation\'s arguments', async () => {
      for (const text of ['[]', 'null', '"x"', '{', '{"nope":1}', '{"__proto__":{"x":1}}', '{"count":"3"}']) {
        const { status } = await postJson(url('/api/echo'), 'member', text);
        assert.equal(status, 400, text);
      }
      const notUtf8 = await call(url('/api/echo'), 'member', { method: 'POST', body: new Blob([Buffer.from([0x7b, 0xff, 0x7d])]) as unknown as string, headers: { 'content-type': 'application/json' } });
      assert.equal(notUtf8.status, 400);
    });

    it('takes a form body by the same rules as a query string', async () => {
      const { status, body } = await postForm(url('/api/echo'), 'member', 'count=4&tags=a&tags=b&filter[name]=f');
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual([body.count, body.tags, body.filter.name], [4, ['a', 'b'], 'f']);
      assert.equal((await postForm(url('/api/echo'), 'member', 'count=')).status, 400);
    });

    it('treats an empty POST body as no arguments', async () => {
      const { status, body } = await call(url('/api/notes'), 'member', { method: 'POST' });
      assert.equal(status, 200);
      assert.ok(Array.isArray(body));
      assert.equal((await call(url('/api/shout'), 'member', { method: 'POST' })).status, 400, 'a required argument is still required');
    });
  });

  describe('wire forms', () => {
    it('sends each value in its one text form, and refuses malformed ones as bad input', async () => {
      const id = newWireId();
      const { status, body } = await get(`/api/echo?id=${id.toUpperCase()}&at=2026-12-02T10:00:00.5%2B02:00&amount=%2B007.50&day=2026-02-28`);
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual([body.id, body.at, body.amount, body.day], [id, '2026-12-02T08:00:00.5Z', '7.50', '2026-02-28']);
      for (const query of ['id=abc', 'at=2026-12-02T10:00:00', 'amount=1e3', 'day=2026-02-30', 'amount=1.5.0']) {
        const { status, body } = await get(`/api/echo?${query}`);
        assert.equal(status, 400, query);
        assert.ok(body.errors[0].message);
      }
    });

    it('answers a well-formed ID that matches nothing as not found', async () => {
      const { status, body } = await get(`/api/note?id=${newWireId()}`);
      assert.equal(status, 404);
      assert.deepEqual(Object.keys(body), ['errors']);
      assert.equal(body.errors.length, 1);
      assert.equal(body.errors[0].__typename, 'NotFound');
      assert.equal(typeof body.errors[0].message, 'string');
    });
  });

  describe('outcomes', () => {
    it('returns the runner\'s result unchanged, with links as bare IDs', async () => {
      const folder = await addFolder('inbox');
      const first = await postJson(url('/api/addNote'), 'member', { body: 'first', colour: 'RED', folderId: folder });
      assert.equal(first.status, 200, JSON.stringify([first.body, failures.at(-1)]));
      const firstId = first.body.note.id;
      const other = await addFolder('other');
      const second = await postJson(url('/api/addNote'), 'member', { body: 'second', colour: 'BLUE', folderId: folder, alsoInIds: [other, folder] });
      assert.equal(second.status, 200);
      assert.match(firstId, WIRE_ID);
      assert.deepEqual(second.body, { note: { id: second.body.note.id, body: 'second', colour: 'BLUE', folder, alsoIn: [other, folder] }, errors: [] });
      const read = await get(`/api/note?id=${second.body.note.id}`);
      assert.deepEqual(read.body, second.body.note);
    });

    it('answers a declared error with its code, carrying its type name and fields in the body', async () => {
      const folder = await addFolder('taken');
      const first = await postJson(url('/api/addNote'), 'member', { body: 'only once', colour: 'RED', folderId: folder });
      const again = await postJson(url('/api/addNote'), 'member', { body: 'only once', colour: 'BLUE', folderId: folder });
      assert.equal(again.status, 409);
      assert.deepEqual(again.body, {
        note: null,
        errors: [{ __typename: 'BodyTaken', message: 'A note with that body exists.', note: { ...first.body.note } }],
      });
      const missing = await postJson(url('/api/addNote'), 'member', { body: 'nowhere', colour: 'RED', folderId: newWireId() });
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.body, { note: null, errors: [{ __typename: 'NotFound', message: 'No folder has that ID.' }] });
    });

    it('answers a null result that is not an entity as 200 with null, not as not found', async () => {
      const { status, body } = await get('/api/noTags');
      assert.deepEqual([status, body], [200, null]);
    });

    it('answers bad input from a handler with 400 and its message', async () => {
      const { status, body } = await get('/api/refuse?text=x');
      assert.deepEqual([status, body], [400, { errors: [{ message: 'That text is refused.' }] }]);
    });

    it('answers a role not allowed with 403, and a missing scope with 403, each with the runner\'s message', async () => {
      const role = await get('/api/adminReport');
      assert.equal(role.status, 403);
      assert.equal((await get('/api/adminReport', 'admin')).status, 200);
      const reader = await postJson(url('/api/addFolder'), 'reader', { name: 'x' });
      assert.equal(reader.status, 403);
      for (const answer of [role, reader]) {
        assert.deepEqual(Object.keys(answer.body), ['errors']);
        assert.equal(answer.body.errors.length, 1);
        assert.equal(typeof answer.body.errors[0].message, 'string');
        assert.notEqual(answer.body.errors[0].message, INTERNAL_MESSAGE);
      }
      assert.notEqual(role.body.errors[0].message, reader.body.errors[0].message, 'a missing role and a missing scope are told apart');
      assert.match(reader.body.errors[0].message, /notes:write/);
    });

    it('answers an unexpected failure with 500 and nothing about it', async () => {
      const { status, body } = await get('/api/explode');
      assert.deepEqual([status, body], [500, { errors: [{ message: INTERNAL_MESSAGE }] }]);
      assert.ok(failures.some((f) => f.operation === 'explode'), 'logged for the operator, by the runner');
    });

    it('keeps each tenant to its own rows', async () => {
      const folder = await addFolder('mine');
      const note = await postJson(url('/api/addNote'), 'member', { body: 'private', colour: 'RED', folderId: folder });
      const theirs = await get(`/api/note?id=${note.body.note.id}`, 'neighbour');
      assert.equal(theirs.status, 404);
      assert.ok(!(await get('/api/notes', 'neighbour')).body.some((n: { body: string }) => n.body === 'private'));
    });
  });

  describe('idempotency keys', () => {
    it('returns the first result to a retry with the same key, without running the mutation again', async () => {
      const key = `key-${newWireId()}`;
      const first = await postJson(url('/api/addFolder'), 'member', { name: 'once', idempotencyKey: key });
      const count = runs.get('addFolder');
      const retry = await postForm(url('/api/addFolder'), 'member', `name=once&idempotencyKey=${key}`);
      assert.equal(retry.status, 200);
      assert.deepEqual(retry.body, first.body);
      assert.equal(runs.get('addFolder'), count);
      const other = await postJson(url('/api/addFolder'), 'member', { name: 'different', idempotencyKey: key });
      assert.equal(other.status, 400);
      assert.equal(runs.get('addFolder'), count);
    });

    it('takes no key on a mutation declared idempotent', async () => {
      const id = await addFolder('to rename');
      const { status } = await postJson(url('/api/renameFolder'), 'member', { id, name: 'renamed', idempotencyKey: 'k' });
      assert.equal(status, 400);
    });
  });

  describe('the token check', () => {
    it('answers 401, not 404, for a path that is no route when there is no valid token', async () => {
      for (const token of [undefined, 'forged']) {
        const { status, headers } = await call(url('/api/x'), token);
        assert.equal(status, 401, `${token}: what routes exist is not told to a caller without a token`);
        assert.equal(headers.get('www-authenticate'), 'Bearer');
      }
      assert.equal((await call(url('/api/x'), 'member')).status, 404, 'with a token it is not found');
      for (const [token, status] of [['two-tenants', 400], ['one-left', 400], ['bad-tenant', 400], ['other-tenant', 403]] as const) {
        assert.equal((await call(url('/api/x'), token)).status, status, `${token}: the token check's refusal comes before the route lookup`);
      }
    });

    it('refuses a request without a valid token with 401, the same whether or not the route exists', async () => {
      for (const path of ['/api/shout?text=hi', OPENAPI_PATH, '/api/addFolder', '/api/note?id=' + newWireId()]) {
        for (const token of [undefined, 'forged']) {
          const { status, headers, body } = await call(url(path), token);
          assert.equal(status, 401, `${path} ${token}`);
          assert.equal(headers.get('www-authenticate'), 'Bearer');
          assert.deepEqual(body, { errors: [{ message: 'A valid bearer token is required.' }] });
          assert.equal(headers.get('connection'), 'close');
        }
      }
    });

    it('keeps a refusal without a valid token under 1 KiB, whatever the token check\'s message', async () => {
      for (const token of [undefined, 'forged', 'wordy']) {
        for (const path of ['/api/shout?text=hi', '/api/x', OPENAPI_PATH]) {
          const raw = await rawRequest(server.port, requestHead('GET', path, token ? { authorization: `Bearer ${token}` } : {}));
          assert.equal(raw.status, 401, `${token} ${path}`);
          const body = raw.raw.slice(raw.raw.indexOf('\r\n\r\n') + 4);
          assert.ok(Buffer.byteLength(body, 'latin1') <= 1024, `${token} ${path}: ${body.length} bytes`);
          assert.deepEqual(JSON.parse(body), { errors: [{ message: UNAUTHENTICATED_MESSAGE }] });
        }
      }
    });

    it('takes the token only as a bearer token in Authorization, never from a cookie or the query string', async () => {
      assert.equal((await call(url('/api/shout?text=hi'), undefined, { headers: { cookie: 'token=member; authorization=Bearer member' } })).status, 401);
      assert.equal((await call(url('/api/shout?text=hi&access_token=member'), undefined)).status, 401);
    });

    it('answers the token check\'s other refusals with their codes, and its failure as a masked 500', async () => {
      assert.equal((await get('/api/shout?text=hi', 'bad-tenant')).status, 400);
      assert.equal((await get('/api/shout?text=hi', 'other-tenant')).status, 403);
      const failed = await get('/api/shout?text=hi', 'throws');
      assert.deepEqual([failed.status, failed.body], [500, { errors: [{ message: INTERNAL_MESSAGE }] }]);
    });

    it('answers a request that names no tenant, when the token can\'t settle on one, as bad input, picking none itself', async () => {
      const before = { shout: runs.get('shout') ?? 0, addFolder: runs.get('addFolder') ?? 0 };
      for (const token of ['two-tenants', 'one-left']) {
        for (const answer of [await get('/api/shout?text=hi', token), await postJson(url('/api/addFolder'), token, { name: 'nowhere' }), await get(OPENAPI_PATH, token)]) {
          assert.equal(answer.status, 400, token);
          assert.deepEqual(answer.body, { errors: [{ message: 'Name the tenant with Tenant-Id.' }] }, `${token}: the tenants are not sent`);
          assert.ok(!JSON.stringify(answer.body).includes(auth.home), token);
          assert.equal(answer.headers.get('connection'), 'close', `${token}: refused before the body`);
        }
      }
      assert.deepEqual({ shout: runs.get('shout') ?? 0, addFolder: runs.get('addFolder') ?? 0 }, before, 'nothing ran, not even in the one tenant listed');
    });

    it('refuses before any of the body arrives, sends no 100 Continue, and closes the connection', async () => {
      const head = requestHead('POST', '/api/addFolder', { 'content-type': 'application/json', 'content-length': '13', expect: '100-continue' });
      const result = await rawRequest(server.port, head, { body: '{"name":"no"}', bodyDelayMs: 1500, waitMs: 3000 });
      assert.equal(result.status, 401);
      assert.doesNotMatch(result.raw, /100 Continue/);
      assert.ok(result.firstByteMs! < 1000, `answered before the body was sent (${result.firstByteMs} ms)`);
      assert.ok(result.closedMs! < 1500, 'and closed the connection');
    });

    it('refuses a request that names no tenant before any of the body arrives, too', async () => {
      for (const token of ['two-tenants', 'one-left']) {
        const head = requestHead('POST', '/api/addFolder', { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': '13', expect: '100-continue' });
        const result = await rawRequest(server.port, head, { body: '{"name":"no"}', bodyDelayMs: 1500, waitMs: 3000 });
        assert.equal(result.status, 400, token);
        assert.doesNotMatch(result.raw, /100 Continue/);
        assert.ok(result.firstByteMs! < 1000, `${token}: answered before the body was sent (${result.firstByteMs} ms)`);
        assert.ok(result.closedMs! < 1500, `${token}: and closed the connection`);
      }
    });

    it('sends 100 Continue to a caller with a valid token, then runs the call', async () => {
      const body = '{"name":"continued"}';
      const head = requestHead('POST', '/api/addFolder', { authorization: 'Bearer member', 'content-type': 'application/json', 'content-length': String(body.length), expect: '100-continue', connection: 'close' });
      const result = await rawRequest(server.port, head, { body, bodyDelayMs: 300 });
      assert.match(result.raw, /^HTTP\/1\.1 100 Continue/);
      assert.equal(result.status, 200);
    });
  });

  describe('the request body limit', () => {
    it('refuses a compressed body after the token check, before reading it, since nothing decompresses it', async () => {
      const before = runs.get('addFolder') ?? 0;
      for (const encoding of ['gzip', 'br', 'deflate', 'zstd', 'identity, gzip', 'x-anything']) {
        const head = requestHead('POST', '/api/addFolder', { authorization: 'Bearer member', 'content-type': 'application/json', 'content-encoding': encoding, 'content-length': '12' });
        const result = await rawRequest(server.port, head, { body: '{"name":"z"}', bodyDelayMs: 1500 });
        assert.equal(result.status, 415, encoding);
        assert.ok(result.firstByteMs! < 1000, `${encoding}: refused before the body`);
      }
      for (const encoding of ['gzip, chunked', 'deflate, chunked', 'x-anything, chunked']) {
        const head = requestHead('POST', '/api/addFolder', { authorization: 'Bearer member', 'content-type': 'application/json', 'transfer-encoding': encoding });
        const result = await rawRequest(server.port, head, { body: chunk(gzipSync('{"name":"z"}')), bodyDelayMs: 1500 });
        assert.equal(result.status, 415, `Transfer-Encoding: ${encoding}`);
        assert.ok(result.firstByteMs! < 1000, `${encoding}: refused before the body`);
      }
      const chunked = await rawRequest(server.port, requestHead('POST', '/api/addFolder', { authorization: 'Bearer member', 'content-type': 'application/json', 'transfer-encoding': 'Chunked', connection: 'close' }), { body: chunk('{"name":"chunked"}') });
      assert.equal(chunked.status, 200, 'chunked alone is taken');
      const noToken = await rawRequest(server.port, requestHead('POST', '/api/addFolder', { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '12' }), { body: '{"name":"z"}', bodyDelayMs: 1500 });
      assert.equal(noToken.status, 401, 'the token check comes first');
      assert.equal(runs.get('addFolder') ?? 0, before + 1, 'only the chunked one ran');
      const identity = await call(url('/api/addFolder'), 'member', { method: 'POST', body: '{"name":"plain"}', headers: { 'content-type': 'application/json', 'content-encoding': 'identity' } });
      assert.equal(identity.status, 200);
    });

    it('refuses a stated length over the limit with 413 before reading any of it', async () => {
      const head = requestHead('POST', '/api/addFolder', { authorization: 'Bearer member', 'content-type': 'application/json', 'content-length': String(DEFAULT_MAX_REQUEST_BODY_SIZE + 1) });
      const result = await rawRequest(server.port, head, { body: 'x', bodyDelayMs: 1500 });
      assert.equal(result.status, 413);
      assert.ok(result.firstByteMs! < 1000);
    });

    it('refuses a chunked body once it crosses the limit, and closes the connection', async () => {
      const head = requestHead('POST', '/api/addFolder', { authorization: 'Bearer member', 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      const result = await rawRequest(server.port, head, { body: chunk(Buffer.alloc(DEFAULT_MAX_REQUEST_BODY_SIZE + 10, 0x20), false), waitMs: 5000 });
      assert.ok(result.status === 413 || result.status === null, `413 or a reset, got ${result.status}`);
      assert.ok(result.closedMs !== null && result.closedMs < 5000, 'the connection was closed');
    });

    it('accepts a body of exactly the limit', async () => {
      const padding = ' '.repeat(DEFAULT_MAX_REQUEST_BODY_SIZE - '{"name":"big"}'.length);
      const { status } = await postJson(url('/api/addFolder'), 'member', `{"name":"big"}${padding}`);
      assert.equal(status, 200);
    });
  });

  describe('the OpenAPI document', () => {
    let doc: any;
    it('refuses an Accept that rules out JSON, as every route does', async () => {
      assert.equal((await get(OPENAPI_PATH, 'member', { accept: 'text/html' })).status, 406);
    });

    before(async () => {
      const answer: Answer = await get(OPENAPI_PATH);
      assert.equal(answer.status, 200);
      doc = answer.body;
    });

    it('is OpenAPI 3.1, describing every route with its parameters and responses', () => {
      assert.equal(doc.openapi, '3.1.0');
      assert.equal(doc.info.title, SERVICE_NAME);
      assert.deepEqual(Object.keys(doc.paths).sort(), Object.keys(server.surface.openApi['paths'] as object).sort());
      assert.deepEqual(Object.keys(doc.paths['/api/echo']).sort(), ['get', 'post']);
      assert.deepEqual(Object.keys(doc.paths['/api/addNote']), ['post']);
      const params = doc.paths['/api/echo'].get.parameters;
      assert.deepEqual(params[0], { $ref: '#/components/parameters/TenantId' });
      // Filter holds an input object and filters is a list of them: JSON body only.
      assert.equal(params.find((p: any) => p.name === 'filter' || p.name === 'filters'), undefined);
      assert.match(doc.paths['/api/echo'].get.description, /Only a JSON body .* can give filter, filters/);
      assert.deepEqual(params.find((p: any) => p.name === 'count').schema.type, 'integer');
      assert.equal(doc.paths['/api/shout'].get.parameters.find((p: any) => p.name === 'text').required, true);
      const addNote = doc.paths['/api/addNote'].post;
      assert.ok(addNote.requestBody.content['application/json'].schema.properties.idempotencyKey, 'the key is an ordinary argument');
      assert.deepEqual(Object.keys(addNote.responses).sort(), ['200', '400', '401', '403', '404', '405', '406', '409', '413', '415', '500']);
      assert.match(addNote.responses['409'].description, /BodyTaken/);
      assert.equal(doc.paths['/api/notes'].get.responses['404'], undefined);
      assert.equal(doc.paths['/api/noTags'].get.responses['404'], undefined, 'a null list is not not found');
      assert.ok(doc.paths['/api/note'].get.responses['404']);
    });

    it('describes answers that the answers actually match', async () => {
      const ajv = new Ajv2020({ strict: false, validateFormats: false });
      const check = (path: string, method: string, status: string, body: unknown) => {
        const schema = doc.paths[path][method].responses[status].content['application/json'].schema;
        assert.ok(ajv.validate(schema, body), `${path} ${status}: ${ajv.errorsText()}\n${JSON.stringify(body)}`);
      };
      const folder = await addFolder('described');
      const note = await postJson(url('/api/addNote'), 'member', { body: 'described', colour: 'RED', folderId: folder });
      check('/api/addNote', 'post', '200', note.body);
      check('/api/addNote', 'post', '409', (await postJson(url('/api/addNote'), 'member', { body: 'described', colour: 'RED', folderId: folder })).body);
      check('/api/addNote', 'post', '404', (await postJson(url('/api/addNote'), 'member', { body: 'x', colour: 'RED', folderId: newWireId() })).body);
      check('/api/note', 'get', '200', (await get(`/api/note?id=${note.body.note.id}`)).body);
      check('/api/note', 'get', '404', (await get(`/api/note?id=${newWireId()}`)).body);
      check('/api/notes', 'get', '200', (await get('/api/notes')).body);
      check('/api/noTags', 'get', '200', (await get('/api/noTags')).body);
      check('/api/echo', 'get', '200', (await get('/api/echo?filter[min]=1&at=2026-01-01T00:00:00Z&amount=-1.5&id=' + newWireId())).body);
      const common = (status: string, body: unknown) =>
        assert.ok(ajv.validate(doc.components.responses[status].content['application/json'].schema, body), `${status}: ${ajv.errorsText()}\n${JSON.stringify(body)}`);
      common('400', (await get('/api/refuse?text=x')).body);
      common('400', (await get('/api/shout?text=hi', 'two-tenants')).body);
      common('401', (await get('/api/shout?text=hi', 'forged')).body);
      common('403', (await get('/api/adminReport')).body);
      common('403', (await postJson(url('/api/addFolder'), 'reader', { name: 'x' })).body);
      common('500', (await get('/api/explode')).body);
      common('500', (await get('/api/shout?text=hi', 'throws')).body);
    });
  });
});
