import { expect, test } from 'vitest';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { localDeviceResources } from '../src/oauth-resources';
import { GRANT_INVALIDATIONS, GRANT_STATUS } from '../src/strict-oauth-grants';
import { StrictGrantStore } from '../src/strict-grant-store';
import {
  cli, digest, desktop, issuer, jsonOK, p1aWorker, RACE_HOLD_HEADER, verifier,
  type RaceHoldStage, type Tokens, type WorkerResponse,
} from './brain-p1a';

const id = p1aWorker({ provisionCli: true });
const resource = localDeviceResources[0].identifier;
type GrantTokens = Tokens & { refresh_token: string; grant_id: string };

async function grant(params: Record<string, string> = { resource }) {
  return jsonOK<GrantTokens>(await id.exchange(await id.code(params), params.resource ? { resource: params.resource } : {}));
}

function refresh(token: string, fields: Record<string, string> = {}, headers?: Record<string, string>) {
  return id.request('/api/auth/oauth2/token', { session: false, headers, form: {
    grant_type: 'refresh_token', client_id: cli.client_id, refresh_token: token, ...fields,
  } });
}

function revoke(token: string, clientId = cli.client_id) {
  return id.request('/api/auth/oauth2/revoke', {
    session: false, form: { token, client_id: clientId },
  });
}

function readGrant(tokens: Tokens & { grant_id: string }, path = GRANT_STATUS, grantId = tokens.grant_id, extra = {}) {
  return id.request('/api/auth' + path + '?' + new URLSearchParams({ grant_id: grantId, ...extra }), {
    session: false, headers: { authorization: 'Bearer ' + tokens.access_token },
  });
}

function userInfo(accessToken: string, form = false) {
  return id.request('/api/auth/oauth2/userinfo', {
    session: false,
    ...(form ? { form: { access_token: accessToken } } : { headers: { authorization: 'Bearer ' + accessToken } }),
  });
}

async function assertReplayResult(code: string, responses: [WorkerResponse, WorkerResponse], offline: boolean,
  headers?: Record<string, string>) {
  const grantId = digest(code);
  const ok = responses.filter(response => response.ok);
  const failed = responses.filter(response => !response.ok);
  expect(ok.length).toBeLessThanOrEqual(1);
  expect(failed.length).toBeGreaterThanOrEqual(1);
  for (const response of failed) await error(response, 400, 'invalid_grant');
  const db = await id.db();
  if (ok.length === 1) {
    const tokens = await jsonOK<Tokens & { grant_id: string }>(ok[0]);
    expect(tokens.grant_id).toBe(grantId);
    expect(Boolean(tokens.refresh_token)).toBe(offline);
    expect(await jsonOK(await readGrant(tokens))).toMatchObject({ grant_id: grantId, active: false, revision: 1 });
    expect(await jsonOK(await readGrant(tokens, GRANT_INVALIDATIONS))).toEqual({
      invalidations: [{ grant_id: grantId, revision: 1, revoked_at: expect.any(Number) }],
    });
    await error(await userInfo(tokens.access_token, false), 401, 'invalid_token');
    await error(await userInfo(tokens.access_token, true), 401, 'invalid_token');
    if (offline) await error(await refresh(tokens.refresh_token!, {}, headers), 400, 'invalid_grant');
    const row = await db.prepare('SELECT revokedAt FROM strictOAuthGrant WHERE id = ?')
      .bind(grantId).first<{ revokedAt: number | null }>();
    expect(row?.revokedAt).toEqual(expect.any(Number));
  } else {
    expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant WHERE id = ?').bind(grantId).first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthAccess WHERE grantId = ?').bind(grantId).first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken WHERE authorizationCodeId = ?').bind(grantId).first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT count(*) AS n FROM oauthAccessToken WHERE authorizationCodeId = ?').bind(grantId).first()).toEqual({ n: 0 });
  }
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
  // `/device/code` is offered (RFC 8628, test/cli-device-auth.test.ts); its first-party
  // session route `/device/token` is not.
  for (const path of ['/oauth2/introspect', '/oauth2/register', '/device/token']) {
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

test('strict revoke of a spent Desktop token leaves both strict grants refreshable', async () => {
  await id.signup();
  const a = await grant();
  const b = await grant();
  const code = await id.code({ ...desktop, scope: 'openid offline_access' });
  const upstream = await jsonOK<GrantTokens>(await id.exchange(code, desktop));
  await jsonOK(await refresh(upstream.refresh_token, { client_id: desktop.client_id }));

  const response = await revoke(upstream.refresh_token);
  const db = await id.db();
  expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken WHERE clientId = ?')
    .bind(cli.client_id).first()).toEqual({ n: 2 });
  expect(await jsonOK(response)).toEqual({});
  for (const tokens of [a, b]) {
    expect(await jsonOK(await readGrant(tokens))).toMatchObject({ active: true, revision: 0 });
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
  }
});

test('strict revoke returns RFC 7009 success for an unknown token', async () => {
  expect(await jsonOK(await revoke(crypto.randomUUID()))).toEqual({});
});

test('assertion-only revoke authenticates once on strict and RFC 0032 paths', async () => {
  const studio = { client_id: 'brain', redirect_uri: 'https://studio.example.test/auth/callback' };
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'local-revoke-test', alg: 'ES256' };
  async function credentials(endpoint: string) {
    return {
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: jwk.kid })
        .setIssuer(studio.client_id).setSubject(studio.client_id).setAudience(issuer + endpoint)
        .setIssuedAt().setExpirationTime('60s').setJti(crypto.randomUUID()).sign(privateKey),
    };
  }
  const db = await id.db();
  await db.prepare('UPDATE oauthClient SET disabled = 0, redirectUris = ?, jwks = ? WHERE clientId = ?')
    .bind(JSON.stringify([studio.redirect_uri]), JSON.stringify({ keys: [jwk] }), studio.client_id).run();
  const form = { token: crypto.randomUUID(), ...await credentials('/oauth2/revoke') };
  const revokeWithAssertion = (fields: Record<string, string>) =>
    id.request('/api/auth/oauth2/revoke', { session: false, form: fields });
  expect(await jsonOK(await revokeWithAssertion(form))).toEqual({});
  await error(await revokeWithAssertion(form), 400, 'invalid_client');

  // A generated ID uses RFC 0032 even if its public client ID matches a seed.
  await db.prepare("UPDATE oauthClient SET id = 'generated-id' WHERE clientId = ?").bind(studio.client_id).run();
  await id.signup();
  const code = await id.code({ ...studio, scope: 'openid offline_access' });
  const tokens = await jsonOK<Tokens>(await id.exchange(code, { ...studio, ...await credentials('/oauth2/token') }));
  const response = await revokeWithAssertion({ token: tokens.refresh_token!, ...await credentials('/oauth2/revoke') });
  expect(response.status, await response.text()).toBe(200);
  expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken WHERE clientId = ? AND revoked IS NOT NULL')
    .bind(studio.client_id).first()).toEqual({ n: 1 });
});

test('UserInfo checks the strict grant for both bearer and form JWTs', async () => {
  await id.signup();
  const tokens = await grant({ scope: 'openid brain:interactive offline_access', resource });
  const info = (form: boolean) => id.request('/api/auth/oauth2/userinfo', {
    session: false,
    ...(form ? { form: { access_token: tokens.access_token } } :
      { headers: { authorization: 'Bearer ' + tokens.access_token } }),
  });
  expect(await jsonOK(await info(true))).toEqual(await jsonOK(await info(false)));
  expect(await jsonOK(await revoke(tokens.access_token))).toEqual({});
  await error(await info(false), 401, 'invalid_token');
  await error(await info(true), 401, 'invalid_token');
});

test.each(['brain:interactive', 'brain:interactive offline_access'])('code replay invalidates the grant for %s', async scope => {
  await id.signup();
  const code = await id.code({ scope, resource });
  const tokens = await jsonOK<Tokens & { grant_id: string }>(await id.exchange(code, { resource }));
  expect(Boolean(tokens.refresh_token)).toBe(scope.includes('offline_access'));
  await error(await id.exchange(code, { resource, client_id: 'missing-client' }), 400, 'invalid_client');
  expect(await jsonOK(await readGrant(tokens))).toMatchObject({ active: true, revision: 0 });
  expect(await jsonOK(await readGrant(tokens, GRANT_INVALIDATIONS))).toEqual({ invalidations: [] });

  await error(await id.exchange(code, { resource }), 400, 'invalid_grant');
  const invalidations = await jsonOK(await readGrant(tokens, GRANT_INVALIDATIONS, tokens.grant_id, { after: '0' }));
  expect(invalidations).toEqual({
    invalidations: [{ grant_id: tokens.grant_id, revision: 1, revoked_at: expect.any(Number) }],
  });
  expect(await jsonOK(await readGrant(tokens))).toMatchObject({ active: false, revision: 1 });
  await error(await id.exchange(code, { resource }), 400, 'invalid_grant');
  expect(await jsonOK(await readGrant(tokens, GRANT_INVALIDATIONS))).toEqual(invalidations);
});

test.each([
  ['access-only', 'openid brain:interactive', false],
  ['offline_access', 'openid brain:interactive offline_access', true],
] as const)('deterministic code replay across D1 ordering refuses or revokes %s grants', async (_label, scope, offline) => {
  await id.signup();
  for (const stage of ['after-consume', 'before-open', 'after-open'] as const satisfies readonly RaceHoldStage[]) {
    const code = await id.code({ scope, resource });
    let reached!: () => void;
    let release!: () => void;
    const atBarrier = new Promise<void>(resolve => { reached = resolve; });
    const allowContinue = new Promise<void>(resolve => { release = resolve; });
    const heldRuntime = await id.raceIsolate(async heldStage => {
      expect(heldStage).toBe(stage);
      reached();
      await allowContinue;
    });
    const winnerPromise = id.request('/api/auth/oauth2/token', {
      runtime: heldRuntime,
      session: false,
      headers: { [RACE_HOLD_HEADER]: stage },
      form: { grant_type: 'authorization_code', ...cli, code, code_verifier: verifier, resource },
    });
    await atBarrier;
    const replay = await id.exchange(code, { resource });
    release();
    const winner = await winnerPromise;
    await assertReplayResult(code, [winner, replay], offline);
    if (stage !== 'after-open') {
      expect(winner.status).toBe(400);
      expect(replay.status).toBe(400);
    } else {
      expect(winner.status).toBe(200);
      expect(replay.status).toBe(400);
    }
  }
});

test.each([
  ['access-only', 'openid brain:interactive', false],
  ['offline_access', 'openid brain:interactive offline_access', true],
] as const)('concurrent code exchange and replay never leaves %s grant active', async (_label, scope, offline) => {
  await id.signup();
  const iterations = 10;
  for (let i = 0; i < iterations; i++) {
    const code = await id.code({ scope, resource });
    // Separate IPv4 addresses avoid tripping the /oauth2/token 20/min per-IP bucket across iterations.
    const headers = { 'cf-connecting-ip': `198.51.100.${i + 1}` };
    const exchange = () => id.request('/api/auth/oauth2/token', {
      session: false, headers, form: { grant_type: 'authorization_code', ...cli, code, code_verifier: verifier, resource },
    });
    const responses = await Promise.all([exchange(), exchange()]);
    await assertReplayResult(code, responses, offline, headers);
  }
});

test.each([
  ['resource', localDeviceResources[1].identifier], ['scope', 'brain:agent'],
] as const)('spent refresh revokes the successor before checking a mismatched %s', async (field, value) => {
  await id.signup();
  const original = await grant();
  const next = await jsonOK<GrantTokens>(await refresh(original.refresh_token));
  await error(await refresh(original.refresh_token, { [field]: value }), 400, 'invalid_grant');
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

test('a multi-resource code exchange rejected by the strict grant hook leaves no provider tokens', async () => {
  await id.signup();
  const code = await id.code();
  const form = new URLSearchParams({ grant_type: 'authorization_code', ...cli, code, code_verifier: verifier });
  for (const { identifier } of localDeviceResources) form.append('resource', identifier);
  await error(await id.request('/api/auth/oauth2/token', { session: false, form }), 400, 'invalid_target');
  const db = await id.db();
  expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken').first()).toEqual({ n: 0 });
});

test('a client disabled during code issuance leaves neither provider token row', async () => {
  await id.signup();
  const code = await id.code({ scope: 'openid offline_access' });
  const db = await id.db();
  await db.prepare(`CREATE TRIGGER disable_issuing_client AFTER INSERT ON oauthAccessToken
    BEGIN UPDATE oauthClient SET disabled = 1 WHERE clientId = NEW.clientId; END`).run();
  await error(await id.exchange(code), 400, 'invalid_grant');
  expect(await db.prepare('SELECT count(*) AS n FROM oauthAccessToken').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken').first()).toEqual({ n: 0 });
});

test('ordinary client unknown and replayed codes write zero strict rows even when strict writes fail', async () => {
  await id.signup();
  const db = await id.db();
  const unknown = await id.exchange('unknown-desktop-code', desktop);
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ error: 'invalid_grant', error_description: 'invalid code' });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthCode').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthReplay').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthAccess').first()).toEqual({ n: 0 });

  await db.prepare(`CREATE TRIGGER fail_code_insert BEFORE INSERT ON strictOAuthCode
    BEGIN SELECT RAISE(ABORT, 'strict code write blocked'); END`).run();
  await db.prepare(`CREATE TRIGGER fail_replay_insert BEFORE INSERT ON strictOAuthReplay
    BEGIN SELECT RAISE(ABORT, 'strict replay write blocked'); END`).run();
  await db.prepare(`CREATE TRIGGER fail_replay_update BEFORE UPDATE ON strictOAuthReplay
    BEGIN SELECT RAISE(ABORT, 'strict replay update blocked'); END`).run();
  await db.prepare(`CREATE TRIGGER fail_replay_delete BEFORE DELETE ON strictOAuthReplay
    BEGIN SELECT RAISE(ABORT, 'strict replay delete blocked'); END`).run();
  await db.prepare(`CREATE TRIGGER fail_grant_update BEFORE UPDATE ON strictOAuthGrant
    BEGIN SELECT RAISE(ABORT, 'strict grant update blocked'); END`).run();

  const unknownWithTrigger = await id.exchange('unknown-desktop-code-blocked', desktop);
  expect(unknownWithTrigger.status).toBe(400);
  expect(await unknownWithTrigger.json()).toMatchObject({ error: 'invalid_grant', error_description: 'invalid code' });

  const desktopCode = await id.code({ ...desktop, scope: 'openid offline_access' });
  expect((await id.exchange(desktopCode, desktop)).status).toBe(200);
  const desktopReplay = await id.exchange(desktopCode, desktop);
  expect(desktopReplay.status).toBe(400);
  expect(await desktopReplay.json()).toMatchObject({ error: 'invalid_grant', error_description: 'invalid code' });

  await db.prepare('DROP TRIGGER fail_code_insert').run();
  await db.prepare('DROP TRIGGER fail_replay_insert').run();
  await db.prepare('DROP TRIGGER fail_replay_update').run();
  await db.prepare('DROP TRIGGER fail_replay_delete').run();
  await db.prepare('DROP TRIGGER fail_grant_update').run();
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthCode').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthReplay').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthAccess').first()).toEqual({ n: 0 });
});

test('a strict code replayed by another client still revokes or blocks its grant', async () => {
  await id.signup();
  const openedCode = await id.code({ scope: 'openid brain:interactive offline_access', resource });
  const tokens = await jsonOK<GrantTokens>(await id.exchange(openedCode, { resource }));
  expect(await jsonOK(await readGrant(tokens))).toMatchObject({ active: true, revision: 0 });
  await error(await id.exchange(openedCode, desktop), 400, 'invalid_grant');
  expect(await jsonOK(await readGrant(tokens))).toMatchObject({ active: false, revision: 1 });
  await error(await userInfo(tokens.access_token, false), 401, 'invalid_token');
  await error(await userInfo(tokens.access_token, true), 401, 'invalid_token');
  await error(await refresh(tokens.refresh_token), 400, 'invalid_grant');

  for (const stage of ['after-consume', 'before-open'] as const satisfies readonly RaceHoldStage[]) {
    const code = await id.code({ scope: 'openid brain:interactive', resource });
    let reached!: () => void;
    let release!: () => void;
    const atBarrier = new Promise<void>(resolve => { reached = resolve; });
    const allowContinue = new Promise<void>(resolve => { release = resolve; });
    const heldRuntime = await id.raceIsolate(async heldStage => {
      expect(heldStage).toBe(stage);
      reached();
      await allowContinue;
    });
    const winnerPromise = id.request('/api/auth/oauth2/token', {
      runtime: heldRuntime,
      session: false,
      headers: { [RACE_HOLD_HEADER]: stage },
      form: { grant_type: 'authorization_code', ...cli, code, code_verifier: verifier, resource },
    });
    await atBarrier;
    const replay = await id.exchange(code, desktop);
    release();
    const winner = await winnerPromise;
    await assertReplayResult(code, [winner, replay], false);
    expect(winner.status).toBe(400);
    expect(replay.status).toBe(400);
  }
});

test('strict replay tombstones and code ownership rows are swept in bounded batches by age', async () => {
  await id.signup();
  const db = await id.db();
  const code = await id.code({ scope: 'openid brain:interactive', resource });
  await jsonOK(await id.exchange(code, { resource }));

  const now = Math.floor(Date.now() / 1000);
  const aged = now - 3660;
  const fresh = now - 3540;
  const totalAged = 25;
  await db.batch([
    ...Array.from({ length: totalAged }, (_, i) =>
      db.prepare('INSERT INTO strictOAuthReplay (id, at) VALUES (?, ?)').bind(`aged-replay-${i}`, aged)),
    db.prepare('INSERT INTO strictOAuthReplay (id, at) VALUES (?, ?)').bind('fresh-replay', fresh),
  ]);

  await error(await id.exchange(code, { resource }), 400, 'invalid_grant');
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id LIKE 'aged-replay-%'").first())
    .toEqual({ n: 5 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id = 'fresh-replay'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthReplay WHERE id = ?').bind(digest(code)).first())
    .toEqual({ n: 1 });

  await error(await id.exchange(code, { resource }), 400, 'invalid_grant');
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id LIKE 'aged-replay-%'").first())
    .toEqual({ n: 0 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id = 'fresh-replay'").first())
    .toEqual({ n: 1 });

  await db.batch([
    ...Array.from({ length: totalAged }, (_, i) =>
      db.prepare('INSERT INTO strictOAuthCode (id, at) VALUES (?, ?)').bind(`aged-code-${i}`, aged)),
    db.prepare('INSERT INTO strictOAuthCode (id, at) VALUES (?, ?)').bind('fresh-code', fresh),
  ]);

  const nextCode = await id.code({ scope: 'openid brain:interactive', resource });
  await jsonOK(await id.exchange(nextCode, { resource }));
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id LIKE 'aged-code-%'").first())
    .toEqual({ n: 5 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id = 'fresh-code'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthCode WHERE id = ?').bind(digest(nextCode)).first())
    .toEqual({ n: 0 });

  const thirdCode = await id.code({ scope: 'openid brain:interactive', resource });
  await jsonOK(await id.exchange(thirdCode, { resource }));
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id LIKE 'aged-code-%'").first())
    .toEqual({ n: 0 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id = 'fresh-code'").first())
    .toEqual({ n: 1 });
});

test('UserInfo refuses a strict JWT when its receipt is missing or its seed row is replaced', async () => {
  await id.signup();
  const db = await id.db();

  const missingReceipt = await grant({ scope: 'openid brain:interactive offline_access', resource });
  expect(missingReceipt.access_token.includes('.')).toBe(true);
  expect((await userInfo(missingReceipt.access_token, false)).status).toBe(200);
  expect((await userInfo(missingReceipt.access_token, true)).status).toBe(200);
  await db.prepare('DELETE FROM strictOAuthAccess WHERE grantId = ?').bind(missingReceipt.grant_id).run();
  await error(await userInfo(missingReceipt.access_token, false), 401, 'invalid_token');
  await error(await userInfo(missingReceipt.access_token, true), 401, 'invalid_token');

  const replacedSeed = await grant({ scope: 'openid brain:interactive', resource });
  expect(replacedSeed.access_token.includes('.')).toBe(true);
  expect((await userInfo(replacedSeed.access_token, false)).status).toBe(200);
  expect((await userInfo(replacedSeed.access_token, true)).status).toBe(200);

  const original = await db.prepare(
    'SELECT redirectUris, scopes, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes FROM oauthClient WHERE clientId = ?',
  ).bind(cli.client_id).first<{
    redirectUris: string; scopes: string | null; tokenEndpointAuthMethod: string | null;
    applicationType: string | null; grantTypes: string | null; responseTypes: string | null;
  }>();
  expect(original).toBeTruthy();
  await db.prepare('DELETE FROM oauthClient WHERE clientId = ?').bind(cli.client_id).run();
  await db.prepare(`INSERT INTO oauthClient
    (id, clientId, disabled, skipConsent, redirectUris, scopes, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes)
    VALUES (?, ?, 0, 1, ?, ?, ?, ?, ?, ?)`)
    .bind('generated-brain-cli', cli.client_id, original!.redirectUris, original!.scopes,
      original!.tokenEndpointAuthMethod, original!.applicationType, original!.grantTypes, original!.responseTypes).run();
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant WHERE id = ?').bind(replacedSeed.grant_id).first())
    .toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthAccess WHERE grantId = ?').bind(replacedSeed.grant_id).first())
    .toEqual({ n: 0 });
  await error(await userInfo(replacedSeed.access_token, false), 401, 'invalid_token');
  await error(await userInfo(replacedSeed.access_token, true), 401, 'invalid_token');
});

test('UserInfo refuses an opaque strict token when its receipt is missing while Desktop tokens succeed', async () => {
  await id.signup();
  const db = await id.db();

  const opaqueStrict = await grant({ scope: 'openid offline_access' });
  expect(opaqueStrict.access_token.includes('.')).toBe(false);
  expect((await userInfo(opaqueStrict.access_token, false)).status).toBe(200);
  expect((await userInfo(opaqueStrict.access_token, true)).status).toBe(200);
  await db.prepare('DELETE FROM strictOAuthAccess WHERE grantId = ?').bind(opaqueStrict.grant_id).run();
  expect(await db.prepare('SELECT count(*) AS n FROM oauthAccessToken WHERE authorizationCodeId = ?')
    .bind(opaqueStrict.grant_id).first()).toEqual({ n: 1 });
  await error(await userInfo(opaqueStrict.access_token, false), 401, 'invalid_token');
  await error(await userInfo(opaqueStrict.access_token, true), 401, 'invalid_token');

  const desktopOpaqueCode = await id.code({ ...desktop, scope: 'openid offline_access' });
  const desktopOpaque = await jsonOK<Tokens>(await id.exchange(desktopOpaqueCode, desktop));
  expect(desktopOpaque.access_token.includes('.')).toBe(false);
  expect((await userInfo(desktopOpaque.access_token, false)).status).toBe(200);
  expect((await userInfo(desktopOpaque.access_token, true)).status).toBe(200);

  const desktopResource = 'urn:automagik:test:desktop-userinfo';
  await db.batch([
    db.prepare(`INSERT INTO oauthResource (id, identifier, name, accessTokenTtl, allowedScopes, disabled)
      VALUES (?, ?, ?, 300, ?, 0)`).bind('test:desktop-userinfo', desktopResource, 'Desktop test resource', JSON.stringify(['openid'])),
    db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId) VALUES (?, ?, ?)`)
      .bind('test:desktop-userinfo-link', desktop.client_id, desktopResource),
  ]);
  const desktopJwtCode = await id.code({ ...desktop, scope: 'openid', resource: desktopResource });
  const desktopJwt = await jsonOK<Tokens>(await id.exchange(desktopJwtCode, { ...desktop, resource: desktopResource }));
  expect(desktopJwt.access_token.includes('.')).toBe(true);
  expect((await userInfo(desktopJwt.access_token, false)).status).toBe(200);
  expect((await userInfo(desktopJwt.access_token, true)).status).toBe(200);
});

test('generated row with reviewed strict public ID stays ordinary and skips strict sweeps even when deletes fail', async () => {
  await id.signup();
  const db = await id.db();
  const original = await db.prepare(
    'SELECT redirectUris, scopes, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes FROM oauthClient WHERE clientId = ?',
  ).bind(cli.client_id).first<{
    redirectUris: string; scopes: string | null; tokenEndpointAuthMethod: string | null;
    applicationType: string | null; grantTypes: string | null; responseTypes: string | null;
  }>();
  expect(original).toBeTruthy();
  await db.prepare('DELETE FROM oauthClient WHERE clientId = ?').bind(cli.client_id).run();
  await db.prepare(`INSERT INTO oauthClient
    (id, clientId, disabled, skipConsent, redirectUris, scopes, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes)
    VALUES (?, ?, 0, 1, ?, ?, ?, ?, ?, ?)`)
    .bind('generated-brain-cli', cli.client_id, original!.redirectUris, original!.scopes,
      original!.tokenEndpointAuthMethod, original!.applicationType, original!.grantTypes, original!.responseTypes).run();

  const aged = Math.floor(Date.now() / 1000) - 7200;
  await db.batch([
    db.prepare('INSERT INTO strictOAuthCode (id, at) VALUES (?, ?)').bind('unrelated-aged-code', aged),
    db.prepare('INSERT INTO strictOAuthReplay (id, at) VALUES (?, ?)').bind('unrelated-aged-replay', aged),
  ]);
  await db.prepare(`CREATE TRIGGER fail_strict_code_delete BEFORE DELETE ON strictOAuthCode
    BEGIN SELECT RAISE(ABORT, 'strict code delete blocked'); END`).run();
  await db.prepare(`CREATE TRIGGER fail_strict_replay_delete BEFORE DELETE ON strictOAuthReplay
    BEGIN SELECT RAISE(ABORT, 'strict replay delete blocked'); END`).run();

  const code = await id.code({ scope: 'openid offline_access' });
  const response = await id.exchange(code);
  const tokens = await jsonOK<Tokens & { grant_id?: string }>(response);
  expect(tokens.access_token).toBeTruthy();
  expect(tokens.refresh_token).toBeTruthy();
  expect(tokens.grant_id).toBeUndefined();
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id = 'unrelated-aged-code'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id = 'unrelated-aged-replay'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthCode').first()).toEqual({ n: 1 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthReplay').first()).toEqual({ n: 1 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthAccess').first()).toEqual({ n: 0 });

  // Direct store check: even if the row changed between policy lookup and batch execution,
  // the SQL ownership predicate guards both sweeps and the insert.
  await new StrictGrantStore(db).recordStrictCode('raced-code-id', cli.client_id, `seed:${cli.client_id}`);
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id = 'unrelated-aged-code'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id = 'unrelated-aged-replay'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id = 'raced-code-id'").first())
    .toEqual({ n: 0 });

  await db.prepare('DROP TRIGGER fail_strict_code_delete').run();
  await db.prepare('DROP TRIGGER fail_strict_replay_delete').run();

  // Without delete triggers, an ordinary exchange still leaves unrelated cleanup rows untouched.
  const secondCode = await id.code({ scope: 'openid offline_access' });
  const secondTokens = await jsonOK<Tokens & { grant_id?: string }>(await id.exchange(secondCode));
  expect(secondTokens.grant_id).toBeUndefined();
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthCode WHERE id = 'unrelated-aged-code'").first())
    .toEqual({ n: 1 });
  expect(await db.prepare("SELECT count(*) AS n FROM strictOAuthReplay WHERE id = 'unrelated-aged-replay'").first())
    .toEqual({ n: 1 });
});

test('verification delete hook checks stored client row policy before touching strict code tables', async () => {
  await id.signup();
  const db = await id.db();
  await db.prepare("UPDATE oauthClient SET id = 'generated-brain-cli' WHERE clientId = ?").bind(cli.client_id).run();
  await db.prepare('ALTER TABLE strictOAuthCode RENAME TO strictOAuthCodeAway').run();
  const tokens = await jsonOK<Tokens & { grant_id?: string }>(
    await id.exchange(await id.code({ scope: 'openid offline_access' })),
  );
  expect(tokens.access_token).toBeTruthy();
  expect(tokens.refresh_token).toBeTruthy();
  expect(tokens.grant_id).toBeUndefined();
});

test('malformed JSON-null verification value keeps Desktop 400 invalid_grant response', async () => {
  await id.signup();
  const db = await id.db();
  const code = await id.code({ ...desktop, scope: 'openid offline_access' });
  const updated = await db.prepare("UPDATE verification SET value = 'null' WHERE identifier = ?").bind(digest(code)).run();
  expect(updated.meta.changes).toBe(1);

  const response = await id.exchange(code, desktop);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: 'invalid_grant',
    error_description: 'malformed verification value',
  });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthCode').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthReplay').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthAccess').first()).toEqual({ n: 0 });
});

test('UserInfo refuses a receipt-less grant_id-less JWT via stored-row azp fallback only for strict seeds', async () => {
  await id.signup();
  const db = await id.db();
  const user = await db.prepare('SELECT id FROM user LIMIT 1').first<{ id: string }>();
  expect(user).toBeTruthy();

  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const kid = 'test-userinfo-fallback-key';
  await db.prepare(
    'INSERT INTO jwks (id, publicKey, privateKey, createdAt, alg, crv) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(kid, JSON.stringify(await exportJWK(publicKey)), 'unused', new Date().toISOString(), 'ES256', 'P-256').run();

  const azpOnlyJwt = await new SignJWT({
    sub: user!.id,
    aud: [resource, issuer + '/oauth2/userinfo'],
    azp: cli.client_id,
    scope: 'openid',
  })
    .setProtectedHeader({ alg: 'ES256', kid, typ: 'at+jwt' })
    .setIssuer(issuer)
    .setIssuedAt()
    .setExpirationTime('300s')
    .sign(privateKey);

  // Strict seed row: refused on both header and form transports without grant_id.
  await error(await userInfo(azpOnlyJwt, false), 401, 'invalid_token');
  await error(await userInfo(azpOnlyJwt, true), 401, 'invalid_token');

  // Replace the strict seed row with an enabled generated row under the same public client ID:
  // policy resolves against the stored row, so the exact same JWT delegates and succeeds.
  const original = await db.prepare(
    'SELECT redirectUris, scopes, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes FROM oauthClient WHERE clientId = ?',
  ).bind(cli.client_id).first<{
    redirectUris: string; scopes: string | null; tokenEndpointAuthMethod: string | null;
    applicationType: string | null; grantTypes: string | null; responseTypes: string | null;
  }>();
  expect(original).toBeTruthy();
  await db.prepare('DELETE FROM oauthClient WHERE clientId = ?').bind(cli.client_id).run();
  await db.prepare(`INSERT INTO oauthClient
    (id, clientId, disabled, skipConsent, redirectUris, scopes, tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes)
    VALUES (?, ?, 0, 1, ?, ?, ?, ?, ?, ?)`)
    .bind('generated-brain-cli', cli.client_id, original!.redirectUris, original!.scopes,
      original!.tokenEndpointAuthMethod, original!.applicationType, original!.grantTypes, original!.responseTypes).run();

  expect(await jsonOK(await userInfo(azpOnlyJwt, false))).toMatchObject({ sub: user!.id });
  expect(await jsonOK(await userInfo(azpOnlyJwt, true))).toMatchObject({ sub: user!.id });
});

test.each([
  ['access-only', 'openid brain:interactive', false],
  ['offline_access', 'openid brain:interactive offline_access', true],
] as const)('staff recovery revokes %s strict grants while preserving earlier revocations and other accounts', async (_label, scope, offline) => {
  await id.signup();
  const owner = await jsonOK<{ user: { id: string } }>(await id.request('/api/auth/get-session'));
  const active = await grant({ scope, resource });
  expect(Boolean(active.refresh_token)).toBe(offline);
  expect(await jsonOK(await readGrant(active))).toMatchObject({ grant_id: active.grant_id, active: true, revision: 0 });
  expect(await jsonOK(await readGrant(active, GRANT_INVALIDATIONS, active.grant_id, { after: '0' })))
    .toEqual({ invalidations: [] });
  expect((await userInfo(active.access_token, false)).status).toBe(200);
  expect((await userInfo(active.access_token, true)).status).toBe(200);

  const prior = await grant({ scope, resource });
  expect((await revoke(prior.access_token)).status).toBe(200);
  const db = await id.db();
  const earlierRevokedAt = Math.floor(Date.now() / 1000) - 120;
  await db.prepare('UPDATE strictOAuthGrant SET revokedAt = ? WHERE id = ?').bind(earlierRevokedAt, prior.grant_id).run();

  await id.signup();
  const other = await jsonOK<{ user: { id: string } }>(await id.request('/api/auth/get-session'));
  expect(other.user.id).not.toBe(owner.user.id);
  const otherGrant = await grant({ scope, resource });
  expect(await jsonOK(await readGrant(otherGrant))).toMatchObject({ grant_id: otherGrant.grant_id, active: true, revision: 0 });

  await id.recover(owner.user.id);
  expect(await db.prepare("SELECT count(*) AS n FROM admission_ticket WHERE userId = ? AND purpose = 'recover' AND state = 'used'")
    .bind(owner.user.id).first()).toEqual({ n: 1 });
  expect(await db.prepare('SELECT count(*) AS n FROM session WHERE userId = ?').bind(owner.user.id).first()).toEqual({ n: 0 });

  expect(await jsonOK(await readGrant(active))).toMatchObject({ grant_id: active.grant_id, active: false, revision: 1 });
  expect(await jsonOK(await readGrant(active, GRANT_INVALIDATIONS, active.grant_id, { after: '0' }))).toEqual({
    invalidations: [{ grant_id: active.grant_id, revision: 1, revoked_at: expect.any(Number) }],
  });
  expect(await jsonOK(await readGrant(active, GRANT_INVALIDATIONS, active.grant_id, { after: '1' })))
    .toEqual({ invalidations: [] });
  await error(await userInfo(active.access_token, false), 401, 'invalid_token');
  await error(await userInfo(active.access_token, true), 401, 'invalid_token');
  if (offline) await error(await refresh(active.refresh_token), 400, 'invalid_grant');

  expect(await db.prepare('SELECT revokedAt FROM strictOAuthGrant WHERE id = ?').bind(prior.grant_id).first())
    .toEqual({ revokedAt: earlierRevokedAt });
  expect(await jsonOK(await readGrant(prior, GRANT_INVALIDATIONS, prior.grant_id, { after: '0' }))).toEqual({
    invalidations: [{ grant_id: prior.grant_id, revision: 1, revoked_at: earlierRevokedAt }],
  });

  expect(await jsonOK(await readGrant(otherGrant))).toMatchObject({ grant_id: otherGrant.grant_id, active: true, revision: 0 });
  expect(await jsonOK(await readGrant(otherGrant, GRANT_INVALIDATIONS, otherGrant.grant_id, { after: '0' })))
    .toEqual({ invalidations: [] });
  expect((await userInfo(otherGrant.access_token, false)).status).toBe(200);
  expect((await userInfo(otherGrant.access_token, true)).status).toBe(200);
  if (offline) expect((await refresh(otherGrant.refresh_token)).status).toBe(200);
});
