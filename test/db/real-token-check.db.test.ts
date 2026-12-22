// The surface with jwt-tenant-auth's real token check against a local
// issuer, and the real command runner against Postgres.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTokenCheck } from 'jwt-tenant-auth';
import { startLocalIssuer, type LocalIssuer } from 'jwt-tenant-auth/local-issuer';
import { SERVICE_NAME, createRunner, migration, runs } from '../fixtures/service.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { call, serveSurface, type Listening } from '../support/http.ts';
import { memoryLogger } from '../support/memory-logger.ts';
import { newWireId } from '../support/ids.ts';

const AUDIENCE = 'https://notes.test/';

describe('the surface with the real token check', () => {
  let db: TestDatabase;
  let issuer: LocalIssuer;
  let server: Listening;
  const userId = newWireId();
  const home = newWireId();
  const scopes = [`${SERVICE_NAME}:read`, `${SERVICE_NAME}:write`];

  before(async () => {
    db = await createTestDatabase('rest_token');
    await db.migrate(migration(ROLES.service));
    issuer = await startLocalIssuer({ mode: 'test' });
    const tokenCheck = createTokenCheck({ mode: 'test', audience: AUDIENCE, trustedIssuers: [issuer.trustedIssuer] });
    server = await serveSurface({ runner: await createRunner(db.connect(ROLES.service)), authenticate: tokenCheck.authenticate, serviceName: SERVICE_NAME, logger: memoryLogger() });
  });
  after(async () => {
    await server?.close();
    await issuer?.close();
    await db?.drop();
  });

  const token = (extra: { audience?: string; expiresIn?: number } = {}) =>
    issuer.issueToken({ audience: extra.audience ?? AUDIENCE, userId, tenants: { [home]: ['MEMBER'] }, scopes, ...(extra.expiresIn !== undefined ? { expiresIn: extra.expiresIn } : {}) });

  it('runs an operation for the caller a valid token names', async () => {
    const { status, body } = await call(`${server.url}/api/shout?text=hi`, await token());
    assert.deepEqual([status, body], [200, 'HI']);
  });

  it('refuses a token for another audience, an expired one, and one sent only as a cookie', async () => {
    for (const bad of [await token({ audience: 'https://other.test/' }), await token({ expiresIn: -60 })]) {
      const { status, headers } = await call(`${server.url}/api/shout?text=hi`, bad);
      assert.equal(status, 401);
      assert.equal(headers.get('www-authenticate'), 'Bearer');
    }
    const { status } = await call(`${server.url}/api/shout?text=hi`, undefined, { headers: { cookie: `token=${await token()}` } });
    assert.equal(status, 401);
  });

  it('refuses a token that lists several tenants and marks no default, when the request names none, as bad input', async () => {
    const other = newWireId();
    const several = await issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [home]: ['MEMBER'], [other]: ['MEMBER'] }, scopes });
    const before = runs.get('shout') ?? 0;
    const { status, body } = await call(`${server.url}/api/shout?text=hi`, several);
    assert.equal(status, 400);
    assert.equal(body.errors.length, 1);
    assert.ok(!JSON.stringify(body).includes(home) && !JSON.stringify(body).includes(other), 'the tenants are not sent');
    assert.equal(runs.get('shout') ?? 0, before);
    const named = await call(`${server.url}/api/shout?text=hi`, several, { headers: { 'tenant-id': other } });
    assert.deepEqual([named.status, named.body], [200, 'HI']);
  });

  it('picks no tenant itself when only one is left after one listed twice in different case is dropped', async () => {
    const twice = '01jdq8m2k4t9v6x3c5b7n0p2r9';
    const upper = twice.toUpperCase();
    const token = await issuer.issueToken({ audience: AUDIENCE, userId, tenants: { [twice]: ['MEMBER'], [upper]: ['MEMBER'], [home]: ['MEMBER'] }, scopes });
    const before = runs.get('shout') ?? 0;
    const { status, body } = await call(`${server.url}/api/shout?text=hi`, token);
    assert.equal(status, 400);
    assert.ok(!JSON.stringify(body).includes(home), 'the tenant left is not sent');
    assert.equal(runs.get('shout') ?? 0, before, 'not run in the one tenant left');
  });
});
