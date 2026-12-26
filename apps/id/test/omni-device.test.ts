import { expect, test } from 'vitest';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { clientSeedSQL } from '../scripts/client-seed';
import { refreshRevocationPolicy } from '../src/client-policy';
import { DEVICE_CODE_GRANT } from '../src/device-authorization';
import { localDeviceResources } from '../src/oauth-resources';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { GRANT_INVALIDATIONS, GRANT_STATUS } from '../src/strict-oauth-grants';
import {
  desktop, digest, issuer, jsonOK, origin, p1aWorker, RACE_HOLD_HEADER, type Tokens, type WorkerResponse,
} from './brain-p1a';

const id = p1aWorker();
const clientId = 'omni-device';
const scope = 'openid profile offline_access';
const llm = 'https://llm.automagik.si';
const workit = 'https://workit.automagik.si';
const otherResources = [workit, ...localDeviceResources.map(({ identifier }) => identifier)];

type Codes = {
  device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string;
  expires_in: number; interval: number;
};
type GrantTokens = Tokens & { grant_id: string; refresh_token: string; id_token: string; expires_at: number };

async function oauthError(response: WorkerResponse, status: number, error: string) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  const fields = JSON.parse(body);
  expect(fields, body).toMatchObject({ error });
  expect(fields).not.toHaveProperty('access_token');
}

const deviceCode = (fields: Record<string, string> = {}) => id.request('/api/auth/device/code', {
  session: false, form: { client_id: clientId, resource: llm, scope, ...fields },
});
const decide = (action: 'claim' | 'approve', codes: Codes) =>
  id.request(`/api/id/device/${action}`, { json: { user_code: codes.user_code } });
const postToken = (form: Record<string, string> | URLSearchParams) =>
  id.request('/api/auth/oauth2/token', { session: false, form });
const poll = (codes: Codes) =>
  postToken({ client_id: clientId, grant_type: DEVICE_CODE_GRANT, device_code: codes.device_code });
const refresh = (token: string, resource?: string) =>
  postToken({ client_id: clientId, grant_type: 'refresh_token', refresh_token: token, ...(resource ? { resource } : {}) });
const revoke = (token: string) =>
  id.request('/api/auth/oauth2/revoke', { session: false, form: { client_id: clientId, token } });
const bearer = (token: string) => ({ session: false, headers: { authorization: 'Bearer ' + token } });
const userInfo = (token: string) => id.request('/api/auth/oauth2/userinfo', bearer(token));
const readGrant = (tokens: GrantTokens, path = GRANT_STATUS, extra = {}) =>
  id.request('/api/auth' + path + '?' + new URLSearchParams({ grant_id: tokens.grant_id, ...extra }),
    bearer(tokens.access_token));

async function approved(fields: Record<string, string> = {}) {
  const codes = await jsonOK<Codes>(await deviceCode(fields));
  await jsonOK(await decide('claim', codes));
  await jsonOK(await decide('approve', codes));
  return codes;
}

async function pair() {
  return jsonOK<GrantTokens>(await poll(await approved()));
}

async function gatewayClaims(tokens: GrantTokens, passkey: boolean) {
  expect(decodeProtectedHeader(tokens.access_token)).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
  const jwks = await id.jwks();
  const { payload } = await jwtVerify(tokens.access_token, jwks, { issuer, audience: llm, typ: 'at+jwt' });
  expect(payload).toMatchObject({
    aud: [llm, issuer + '/oauth2/userinfo'], sub: expect.any(String), client_id: clientId,
    grant_id: tokens.grant_id, scope,
  });
  expect(payload.exp! - payload.iat!).toBe(300);
  expect(tokens.expires_in).toBe(300);
  const oidc = await jwtVerify(tokens.id_token, jwks, { issuer, audience: clientId });
  for (const claims of [payload, oidc.payload]) {
    expect(claims.amr).toEqual(passkey ? ['webauthn'] : undefined);
    expect(claims[SIGN_IN_METHOD_CLAIM]).toBe(passkey ? 'passkey' : undefined);
  }
  return payload;
}

async function ended(tokens: GrantTokens) {
  expect(await jsonOK(await readGrant(tokens))).toEqual({ grant_id: tokens.grant_id, active: false, revision: 1 });
  expect(await jsonOK(await readGrant(tokens, GRANT_INVALIDATIONS))).toEqual({
    invalidations: [{ grant_id: tokens.grant_id, revision: 1, revoked_at: expect.any(Number) }],
  });
  expect(await jsonOK(await readGrant(tokens, GRANT_INVALIDATIONS, { after: '1' }))).toEqual({ invalidations: [] });
  await oauthError(await userInfo(tokens.access_token), 401, 'invalid_token');
}

test('the seed registers Omni as a strict public device client with only the LLM gateway', async () => {
  const sql = clientSeedSQL(digest('test-seed'));
  const client = {
    id: 'seed:omni-device', clientId, name: 'Omni install', applicationType: 'native',
    tokenEndpointAuthMethod: 'none', redirectUris: '[]', scopes: JSON.stringify(scope.split(' ')),
    grantTypes: JSON.stringify([DEVICE_CODE_GRANT, 'refresh_token']), skipConsent: 0, disabled: 0, clientSecret: null,
  };
  expect(sql).toContain(`VALUES ('seed:omni-device', 'omni-device', 'Omni install', 'native', 'none', '[]', ` +
    `'${client.scopes}', '${client.grantTypes}', 0, 0, NULL, 1, 1, '[]')`);
  expect(sql.replace(/\s+/g, ' ')).toContain(`'omni-device', '${llm}') ON CONFLICT(clientId, resourceId) DO NOTHING`);
  const db = await id.db();
  const row = await db.prepare(`SELECT id, clientId, name, applicationType, tokenEndpointAuthMethod, redirectUris,
    scopes, grantTypes, skipConsent, disabled, clientSecret FROM oauthClient WHERE clientId = ?`)
    .bind(clientId).first<typeof client>();
  expect(row).toEqual(client);
  expect(refreshRevocationPolicy(row!)).toBe('strict-per-grant');
  expect((await db.prepare('SELECT resourceId FROM oauthClientResource WHERE clientId = ?').bind(clientId).all()).results)
    .toEqual([{ resourceId: llm }]);
});

test('Omni pairing opens a strict grant with passkey proof and refreshes within that grant', async () => {
  const db = await id.db();
  await id.signup();
  const codes = await jsonOK<Codes>(await deviceCode());
  expect(codes).toMatchObject({ verification_uri: origin + '/device', expires_in: 600, interval: 5 });
  expect(new URL(codes.verification_uri_complete).searchParams.get('user_code')).toBe(codes.user_code);
  await oauthError(await poll(codes), 400, 'authorization_pending');

  await db.prepare("UPDATE session SET signInMethod = 'whatsapp'").run();
  await oauthError(await decide('claim', codes), 403, 'access_denied');
  await db.prepare("UPDATE session SET signInMethod = 'passkey'").run();
  expect(await jsonOK(await decide('claim', codes))).toMatchObject({
    client_id: clientId, client_name: 'Omni install', resource: llm, resource_names: ['Automagik LLM Gateway'], scope,
  });
  await db.prepare("UPDATE session SET signInMethod = 'whatsapp'").run();
  await oauthError(await decide('approve', codes), 403, 'access_denied');
  await db.prepare("UPDATE session SET signInMethod = 'passkey'").run();
  expect(await jsonOK(await decide('approve', codes))).toEqual({ success: true });
  const rowId = await db.prepare('SELECT id FROM deviceCode WHERE deviceCode = ?').bind(codes.device_code).first('id');
  await db.prepare('UPDATE deviceCode SET lastPolledAt = NULL WHERE id = ?').bind(rowId).run();

  const tokens = await jsonOK<GrantTokens>(await poll(codes));
  expect(tokens.grant_id).toBe(`device:${rowId}`);
  const { sub } = await gatewayClaims(tokens, true);
  const stored = await db.prepare(`SELECT id, authorizationCodeId, expiresAt FROM oauthRefreshToken WHERE token = ?`)
    .bind(digest(tokens.refresh_token)).first<{ id: string; authorizationCodeId: string; expiresAt: string }>();
  expect(stored?.authorizationCodeId).toBe(tokens.grant_id);
  expect(await db.prepare('SELECT * FROM strictOAuthGrant WHERE id = ?').bind(tokens.grant_id).first()).toEqual({
    id: tokens.grant_id, clientId, userId: sub, resource: llm, currentRefreshId: stored!.id,
    idleExpiresAt: Math.floor(Date.parse(stored!.expiresAt) / 1000), revokedAt: null,
  });
  expect(await db.prepare('SELECT * FROM strictOAuthAccess WHERE digest = ?').bind(digest(tokens.access_token)).first())
    .toEqual({ digest: digest(tokens.access_token), grantId: tokens.grant_id, expiresAt: tokens.expires_at });
  for (const resource of otherResources) {
    await oauthError(await refresh(tokens.refresh_token, resource), 400, 'invalid_target');
  }
  const duplicate = new URLSearchParams({ client_id: clientId, grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token, resource: llm });
  duplicate.append('resource', llm);
  await oauthError(await postToken(duplicate), 400, 'invalid_target');
  const next = await jsonOK<GrantTokens>(await refresh(tokens.refresh_token, llm));
  expect(next.grant_id).toBe(tokens.grant_id);
  expect(next.refresh_token).not.toBe(tokens.refresh_token);
  expect(await gatewayClaims(next, false)).toMatchObject({ sub });
  expect(await jsonOK(await readGrant(next))).toEqual({ grant_id: tokens.grant_id, active: true, revision: 0 });
});

test.each(['refresh token', 'access token', 'refresh replay'])(
  'Omni %s ends only its install for the same account', async action => {
    await id.signup();
    const a = await pair();
    const b = await pair();
    expect(a.grant_id).not.toBe(b.grant_id);
    const { sub } = await gatewayClaims(a, true);
    expect(await gatewayClaims(b, true)).toMatchObject({ sub });
    expect(await jsonOK(await userInfo(a.access_token))).toMatchObject({ sub });
    const rotated = await jsonOK<GrantTokens>(await refresh(a.refresh_token));
    if (action === 'refresh replay') await oauthError(await refresh(a.refresh_token), 400, 'invalid_grant');
    else await jsonOK(await revoke(action === 'refresh token' ? rotated.refresh_token : a.access_token));

    await ended(a);
    await ended(rotated);
    await oauthError(await refresh(rotated.refresh_token), 400, 'invalid_grant');
    expect(await jsonOK(await userInfo(b.access_token))).toMatchObject({ sub });
    expect(await jsonOK(await readGrant(b))).toEqual({ grant_id: b.grant_id, active: true, revision: 0 });
    expect(await jsonOK(await readGrant(b, GRANT_INVALIDATIONS))).toEqual({ invalidations: [] });
    const renewed = await jsonOK<GrantTokens>(await refresh(b.refresh_token));
    expect(renewed.grant_id).toBe(b.grant_id);
    expect(renewed.refresh_token).not.toBe(b.refresh_token);
    expect(await gatewayClaims(renewed, false)).toMatchObject({ sub });
  },
);

test('Omni device and gateway requests stay within their reviewed grants and resources', async () => {
  await oauthError(await id.exchange('unused', { client_id: clientId, resource: llm }), 400, 'unauthorized_client');
  for (const resource of otherResources) {
    await oauthError(await deviceCode({ resource }), 400, 'invalid_target');
  }
  await oauthError(await deviceCode({ client_id: 'workit-cli' }), 400, 'invalid_target');
  await id.signup();
  await id.enableCli();
  for (const fields of [desktop, {}]) {
    const denied = await id.redirect(await id.authorize({ ...fields, scope, resource: llm }));
    expect(denied.searchParams.get('error')).toBe('invalid_target');
  }
});

test('re-seeding removes stray gateway links and preserves only reviewed gateway clients', async () => {
  const db = await id.db();
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('stray-workit', 'workit-cli', ?1), ('stray-brain', 'brain-cli', ?1)`).bind(llm).run();
  const seed = clientSeedSQL(digest('re-seed')).split(';').filter(sql => sql.trim());
  await db.batch(seed.map(sql => db.prepare(sql)));
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(llm).all()).results).toEqual([{ clientId: 'alex-cli' }, { clientId: 'automagik-desktop-alex' }, { clientId }]);
  await oauthError(await deviceCode({ client_id: 'workit-cli' }), 400, 'invalid_target');
});

test('Omni gets no passkey claims when the approving session has expired', async () => {
  await id.signup();
  const codes = await approved();
  await (await id.db()).prepare("UPDATE session SET expiresAt = '2000-01-01T00:00:00.000Z'").run();
  await gatewayClaims(await jsonOK<GrantTokens>(await poll(codes)), false);
});

test('staff recovery ends Omni pairings and unredeemed approvals', async () => {
  await id.signup();
  const a = await pair();
  const b = await pair();
  const { sub } = await gatewayClaims(a, true);
  const pending = await approved();
  await id.recover(sub!);
  await oauthError(await poll(pending), 400, 'invalid_grant');
  for (const tokens of [a, b]) {
    await ended(tokens);
    await oauthError(await refresh(tokens.refresh_token), 400, 'invalid_grant');
  }
});

test('staff recovery prevents an in-flight Omni exchange from opening a grant without a refresh token', async () => {
  await id.signup();
  const db = await id.db();
  const codes = await approved({ scope: 'openid profile' });
  const owner = await db.prepare('SELECT userId FROM deviceCode WHERE deviceCode = ?')
    .bind(codes.device_code).first<string>('userId');
  let reached!: () => void;
  let release!: () => void;
  const atBarrier = new Promise<void>(resolve => { reached = resolve; });
  const allowOpen = new Promise<void>(resolve => { release = resolve; });
  const runtime = await id.raceIsolate(async () => {
    reached();
    await allowOpen;
  });
  const exchange = id.request('/api/auth/oauth2/token', {
    runtime, session: false, headers: { [RACE_HOLD_HEADER]: 'before-open' },
    form: { client_id: clientId, grant_type: DEVICE_CODE_GRANT, device_code: codes.device_code },
  });
  try {
    expect(await Promise.race([atBarrier.then(() => 'before-open'), exchange.then(response => response.status)]))
      .toBe('before-open');
    await id.recover(owner!);
  } finally {
    release();
  }
  await oauthError(await exchange, 400, 'invalid_grant');
  expect(await db.prepare('SELECT count(*) AS n FROM strictOAuthGrant').first('n')).toBe(0);
});

test('an Omni grant receipt failure discards both provider token rows', async () => {
  await id.signup();
  // Without a resource or openid, the provider stores an opaque access token as well as the refresh.
  const codes = await approved({ resource: '', scope: 'profile offline_access' });
  const db = await id.db();
  await db.prepare(`CREATE TRIGGER fail_omni_receipt BEFORE INSERT ON strictOAuthAccess
    BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END`).run();
  await oauthError(await poll(codes), 503, 'temporarily_unavailable');
  for (const table of ['strictOAuthGrant', 'strictOAuthAccess', 'oauthRefreshToken', 'oauthAccessToken']) {
    expect(await db.prepare(`SELECT count(*) AS n FROM ${table}`).first('n'), table).toBe(0);
  }
  await oauthError(await poll(codes), 400, 'invalid_grant');
});
