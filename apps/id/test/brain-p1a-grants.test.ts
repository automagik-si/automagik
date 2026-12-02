import { expect, test } from 'vitest';
import { jwtVerify } from 'jose';
import { localDeviceResources } from '../src/oauth-resources';
import { GRANT_INVALIDATIONS, GRANT_STATUS } from '../src/strict-oauth-grants';
import { cli, desktop, issuer, jsonOK, p1aWorker, type Tokens, type WorkerResponse } from './brain-p1a';

const id = p1aWorker();
const resource = localDeviceResources[0].identifier;
type GrantTokens = Tokens & { refresh_token: string; grant_id: string };

async function grant(params: Record<string, string> = { resource }) {
  return jsonOK<GrantTokens>(await id.exchange(await id.code(params), params.resource ? { resource: params.resource } : {}));
}

function refresh(token: string, fields: Record<string, string> = {}) {
  return id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: 'refresh_token', client_id: cli.client_id, refresh_token: token, ...fields,
  } });
}

function revoke(token: string, clientId = cli.client_id) {
  return id.request('/api/auth/oauth2/revoke', {
    session: false, form: { token, client_id: clientId },
  });
}

function readGrant(tokens: GrantTokens, path = GRANT_STATUS, grantId = tokens.grant_id, extra = {}) {
  return id.request('/api/auth' + path + '?' + new URLSearchParams({ grant_id: grantId, ...extra }), {
    session: false, headers: { authorization: 'Bearer ' + tokens.access_token },
  });
}

async function error(response: WorkerResponse, status: number, code: string) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect(JSON.parse(body)).toMatchObject({ error: code });
}

test('successor keeps the signed grant id and resource, while same-client siblings survive replay', async () => {
  await id.signup();
  const a = await grant();
  const b = await grant();
  const otherResource = localDeviceResources[1].identifier;
  await error(await refresh(a.refresh_token, { resource: otherResource }), 400, 'invalid_target');
  await error(await refresh(a.refresh_token, { scope: 'brain:agent' }), 400, 'invalid_scope');
  await error(await refresh(a.refresh_token, { client_id: desktop.client_id }), 400, 'invalid_grant');
  const next = await jsonOK<GrantTokens>(await refresh(a.refresh_token));
  expect(next.grant_id).toBe(a.grant_id);
  expect(next.refresh_token).not.toBe(a.refresh_token);
  const access = await jwtVerify(next.access_token, await id.jwks(), { issuer, audience: resource, typ: 'at+jwt' });
  expect(access.payload).toMatchObject({ grant_id: a.grant_id, aud: resource, client_id: cli.client_id });
  expect(access.payload.exp! - access.payload.iat!).toBe(300);
  await error(await refresh(a.refresh_token), 400, 'invalid_grant');
  await error(await refresh(next.refresh_token), 400, 'invalid_grant');
  expect(await jsonOK(await readGrant(a))).toMatchObject({ active: false, revision: 1 });
  expect(await jsonOK(await readGrant(next))).toMatchObject({ active: false, revision: 1 });
  expect(await jsonOK(await readGrant(b))).toMatchObject({ active: true, revision: 0 });
  expect((await refresh(b.refresh_token)).status).toBe(200);
});

test('two concurrent refreshes produce at most one successor and immediately invalidate it', async () => {
  await id.signup();
  const original = await grant();
  const responses = await Promise.all([refresh(original.refresh_token), refresh(original.refresh_token)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 400]);
  const winner = await jsonOK<GrantTokens>(responses.find(response => response.ok)!);
  await error(await refresh(winner.refresh_token), 400, 'invalid_grant');
  const result = await jsonOK<{ invalidations: Array<unknown> }>(await readGrant(winner, GRANT_INVALIDATIONS));
  expect(result.invalidations).toEqual([{ grant_id: winner.grant_id, revision: 1, revoked_at: expect.any(Number) }]);
  expect(await jsonOK(await readGrant(winner, GRANT_INVALIDATIONS, winner.grant_id, { after: '1' })))
    .toEqual({ invalidations: [] });
});

test('status and invalidations require the exact grant credential and survive isolate restart', async () => {
  await id.signup();
  const a = await grant();
  const b = await grant();
  expect((await id.request('/api/auth' + GRANT_STATUS + '?grant_id=' + a.grant_id)).status).toBe(401);
  const runtime = id.isolate();
  for (const path of [GRANT_STATUS, GRANT_INVALIDATIONS]) {
    await error(await readGrant(a, path, b.grant_id), 401, 'invalid_token');
    const status = await id.request('/api/auth' + path + '?grant_id=' + a.grant_id, {
      runtime, session: false, headers: { authorization: 'Bearer ' + a.access_token },
    });
    expect(status.status).toBe(200);
    expect(status.headers.get('cache-control')).toContain('no-store');
  }
  for (const path of ['/oauth2/introspect', '/oauth2/register', '/device/code']) {
    expect((await id.request('/api/auth' + path, { form: {} })).status).toBe(404);
  }
});

test('another client cannot revoke and logout through a spent refresh revokes its successor', async () => {
  await id.signup();
  const original = await grant();
  expect((await revoke(original.refresh_token, desktop.client_id)).status).toBe(200);
  const next = await jsonOK<GrantTokens>(await refresh(original.refresh_token));
  expect((await revoke(next.access_token, desktop.client_id)).status).toBe(200);
  expect(await jsonOK(await readGrant(next))).toMatchObject({ active: true });
  expect((await revoke(original.refresh_token)).status).toBe(200);
  expect((await revoke(original.refresh_token)).status).toBe(200);
  expect(await jsonOK(await readGrant(next))).toMatchObject({ active: false, revision: 1 });
  await error(await refresh(next.refresh_token), 400, 'invalid_grant');
});

test('logout and refresh interleaving cannot leave the grant active', async () => {
  await id.signup();
  const a = await grant();
  const sibling = await grant();
  const [logout, renewed] = await Promise.all([revoke(a.refresh_token), refresh(a.refresh_token)]);
  expect(logout.status).toBe(200);
  if (renewed.ok) {
    const next = await jsonOK<GrantTokens>(renewed);
    await error(await refresh(next.refresh_token), 400, 'invalid_grant');
    expect(await jsonOK(await readGrant(next))).toMatchObject({ active: false });
  } else {
    await error(renewed, 400, 'invalid_grant');
  }
  expect(await jsonOK(await readGrant(a))).toMatchObject({ active: false });
  expect((await refresh(sibling.refresh_token)).status).toBe(200);
});

test('a failed receipt write rolls back rotation, successor and opaque access together', async () => {
  await id.signup();
  const original = await grant({ scope: 'openid offline_access' });
  const db = await id.db();
  const count = async (table: 'oauthRefreshToken' | 'oauthAccessToken' | 'strictOAuthAccess') =>
    (await db.prepare('SELECT count(*) AS n FROM ' + table).first<{ n: number }>())?.n;
  await db.prepare(`CREATE TRIGGER fail_receipt BEFORE INSERT ON strictOAuthAccess
    BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END`).run();
  await error(await refresh(original.refresh_token), 503, 'temporarily_unavailable');
  expect(await count('oauthRefreshToken')).toBe(1);
  expect(await count('oauthAccessToken')).toBe(1);
  expect(await count('strictOAuthAccess')).toBe(1);
  expect(await jsonOK(await readGrant(original))).toMatchObject({ active: true, revision: 0 });
  await db.prepare('DROP TRIGGER fail_receipt').run();

  const next = await jsonOK<GrantTokens>(await refresh(original.refresh_token));
  const info = () => id.request('/api/auth/oauth2/userinfo', {
    session: false, headers: { authorization: 'Bearer ' + next.access_token },
  });
  expect((await info()).status).toBe(200);
  expect((await revoke(next.access_token)).status).toBe(200);
  expect((await info()).status).toBe(401);
});

test('an initial grant write failure releases no tokens and leaves no family', async () => {
  await id.signup();
  const code = await id.code({ resource });
  const db = await id.db();
  await db.prepare(`CREATE TRIGGER fail_initial_receipt BEFORE INSERT ON strictOAuthAccess
    BEGIN SELECT RAISE(ABORT, 'test open failure'); END`).run();
  await error(await id.exchange(code, { resource }), 503, 'temporarily_unavailable');
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken').first()).toEqual({ n: 0 });
  await db.prepare('DROP TRIGGER fail_initial_receipt').run();
  await error(await id.exchange(code, { resource }), 400, 'invalid_grant');
});
