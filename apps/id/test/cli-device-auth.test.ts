import { expect, test } from 'vitest';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { alexMcpScopes, identityResources, localDeviceResources, omniConnectScopes } from '../src/oauth-resources';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { DEVICE_CODE_BATCH_LIMIT } from '../src/cleanup';
import { deviceDecision } from '../src/device-authorization';
import { clientSeedSQL } from '../scripts/client-seed';
import { SoftwareAuthenticator } from './authenticator';
import { desktop, digest, issuer, jsonOK, origin, p1aWorker, type Tokens, type WorkerResponse } from './brain-p1a';

// Alex CLI: a reviewed native client of Automagik ID, signing in for the LLM gateway either
// through a loopback redirect (RFC 8252, PKCE S256) or the device grant (RFC 8628).
const id = p1aWorker();
const llm = 'https://llm.automagik.si';
const alex = { client_id: 'alex-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const identity = 'openid profile offline_access';
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const gatewayClients = [{ clientId: 'alex-cli' }, { clientId: 'automagik-desktop-alex' }, { clientId: 'omni-device' }];
type DeviceCodes = {
  device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string;
  expires_in: number; interval: number;
};
type DeviceRequestOptions = { headers?: Record<string, string>; runtime?: ReturnType<typeof id.isolate> };

async function oauthError(response: WorkerResponse, status: number, error: string) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect(JSON.parse(body).error, body).toBe(error);
}
const deviceCode = (fields: Record<string, string> = {}, json = false, options: DeviceRequestOptions = {}) =>
  id.request('/api/auth/device/code', {
    ...options, session: false, [json ? 'json' : 'form']: { client_id: alex.client_id, scope: identity, resource: llm, ...fields },
  });
// One poll as the client makes it. `pollNow` first forgets the last poll, so a test need not wait
// out the five-second interval; `slow_down` itself is tested with `pollAsIs`.
const pollAsIs = (codes: DeviceCodes, options: DeviceRequestOptions = {}) =>
  id.request('/api/auth/oauth2/token', { ...options, session: false, form: {
    grant_type: deviceGrant, client_id: alex.client_id, device_code: codes.device_code,
  } });
async function pollNow(codes: DeviceCodes, options?: DeviceRequestOptions) {
  await (await id.db()).prepare('UPDATE deviceCode SET lastPolledAt = NULL WHERE deviceCode = ?')
    .bind(codes.device_code).run();
  return pollAsIs(codes, options);
}
type Decision = 'claim' | 'approve' | 'deny';
const decide = (action: Decision, userCode: string, options: { session?: boolean; headers?: Record<string, string> } = {}) =>
  id.request(`/api/id/device/${action}`, { ...options, json: { user_code: userCode } });
const claim = (userCode: string, session = true) => decide('claim', userCode, { session });
const approve = (userCode: string, session = true) => decide('approve', userCode, { session });
const deny = (userCode: string, session = true) => decide('deny', userCode, { session });
const signedInWith = async (method: string | null) =>
  (await id.db()).prepare('UPDATE session SET signInMethod = ?').bind(method).run();
const row = async (codes: DeviceCodes) => (await id.db()).prepare(
  'SELECT id, userId, status, signInMethod, approvingSessionId FROM deviceCode WHERE deviceCode = ?',
).bind(codes.device_code).first<{ id: string; userId: string | null; status: string; signInMethod: string | null;
  approvingSessionId: string | null }>();
const accountName = async (userId: string) => (await id.db()).prepare('SELECT name FROM "user" WHERE id = ?')
  .bind(userId).first<string>('name');
const currentSession = async () => (await id.db()).prepare('SELECT id, userId FROM session ORDER BY createdAt DESC LIMIT 1')
  .first<{ id: string; userId: string }>();
const refresh = (refreshToken: string, fields: Record<string, string> = {}) =>
  id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: 'refresh_token', client_id: alex.client_id, refresh_token: refreshToken, ...fields,
  } });
async function approved(fields: Record<string, string> = {}) {
  const codes = await jsonOK<DeviceCodes>(await deviceCode(fields));
  await jsonOK(await claim(codes.user_code));
  expect(await jsonOK(await approve(codes.user_code))).toEqual({ success: true });
  return codes;
}
// A passkey sign-in on the sign-in page, as after a recovery.
async function signInWith(authenticator: SoftwareAuthenticator) {
  const options = await jsonOK<{ challenge: string; rpId: string }>(
    await id.request('/api/auth/passkey/generate-authenticate-options'));
  await jsonOK(await id.request('/api/auth/passkey/verify-authentication', {
    json: { response: authenticator.authenticate(options, origin) },
  }));
}
function noStore(response: WorkerResponse, label: string) {
  expect(response.headers.get('cache-control'), label).toBe('no-store');
}

async function expectLlmAccess(token: string, passkey: boolean) {
  expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
  const { payload } = await jwtVerify(token, await id.jwks(), { issuer, audience: llm, typ: 'at+jwt' });
  // With `openid` the provider also names its own UserInfo endpoint; no other audience.
  expect(payload.aud).toEqual([llm, issuer + '/oauth2/userinfo']);
  expect(payload.client_id).toBe(alex.client_id);
  expect(typeof payload.sub).toBe('string');
  expect(payload.exp! - payload.iat!).toBe(300);
  if (passkey) {
    expect(payload.amr).toEqual(['webauthn']);
    expect(payload[SIGN_IN_METHOD_CLAIM]).toBe('passkey');
  } else {
    expect(payload).not.toHaveProperty('amr');
    expect(payload).not.toHaveProperty(SIGN_IN_METHOD_CLAIM);
  }
  return payload;
}
async function expectIdToken(token: string, passkey: boolean) {
  expect(decodeProtectedHeader(token).alg).toBe('EdDSA');
  const { payload } = await jwtVerify(token, await id.jwks(), { issuer, audience: alex.client_id });
  if (passkey) expect(payload.amr).toEqual(['webauthn']);
  else expect(payload).not.toHaveProperty('amr');
  return payload;
}

test('the seed installs Alex CLI as a reviewed native PKCE client linked to the LLM gateway only', async () => {
  const db = await id.db();
  const row = await db.prepare(`SELECT id, applicationType, tokenEndpointAuthMethod, redirectUris, scopes, grantTypes,
    responseTypes, requirePKCE, skipConsent, disabled, clientSecret FROM oauthClient WHERE clientId = 'alex-cli'`).first();
  expect(row).toEqual({
    id: 'seed:alex-cli', applicationType: 'native', tokenEndpointAuthMethod: 'none',
    redirectUris: JSON.stringify(['http://127.0.0.1:49152/callback']),
    scopes: JSON.stringify([...identity.split(' '), ...omniConnectScopes, ...alexMcpScopes]),
    grantTypes: JSON.stringify(['authorization_code', deviceGrant, 'refresh_token']),
    responseTypes: JSON.stringify(['code']), requirePKCE: 1, skipConsent: 0, disabled: 0, clientSecret: null,
  });
  expect(await db.prepare('SELECT identifier, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource WHERE identifier = ?')
    .bind(llm).first()).toEqual({
    identifier: llm, name: 'Automagik LLM Gateway', accessTokenTtl: 300, allowedScopes: JSON.stringify([...identity.split(' '), 'llm:inference', 'llm:usage:read']), disabled: 0,
  });
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(llm).all()).results).toEqual(gatewayClients);
  expect((await db.prepare('SELECT resourceId FROM oauthClientResource WHERE clientId = ?').bind('alex-cli').all()).results)
    .toEqual([{ resourceId: llm }]);
  expect(identityResources.map(({ identifier }) => identifier)).toEqual([llm]);
});

test('loopback PKCE on any port: a five-minute passkey at+jwt for the gateway, an ID token and a rotated refresh', async () => {
  await id.signup();
  const created = await id.redirect(await id.authorize({ ...alex, scope: identity, resource: llm, prompt: 'create' }));
  expect(created.pathname).toBe('/sign-in');
  expect(created.searchParams.get('prompt')).toBe('create');
  expect(created.searchParams.get('client_id')).toBe(alex.client_id);

  const code = await id.code({ ...alex, scope: identity, resource: llm });
  const tokens = await jsonOK<Tokens>(await id.exchange(code, { ...alex, resource: llm }));
  expect(tokens.expires_in).toBe(300);
  const access = await expectLlmAccess(tokens.access_token, true);
  const idToken = await expectIdToken(tokens.id_token!, true);
  expect(idToken.sub).toBe(access.sub);
  expect(idToken[SIGN_IN_METHOD_CLAIM]).toBe('passkey');
  expect(tokens.refresh_token).toBeTruthy();

  const renewed = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: 'refresh_token', client_id: alex.client_id, refresh_token: tokens.refresh_token!, resource: llm,
  } }));
  expect(renewed.refresh_token).toBeTruthy();
  expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
  // A refresh proves no new sign-in: no WebAuthn claim on either token.
  await expectLlmAccess(renewed.access_token, false);
  expect((await jwtVerify(renewed.id_token!, await id.jwks(), { issuer, audience: alex.client_id })).payload)
    .not.toHaveProperty(SIGN_IN_METHOD_CLAIM);
  await oauthError(await id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: 'refresh_token', client_id: alex.client_id, refresh_token: tokens.refresh_token!,
  } }), 400, 'invalid_grant');
});

test('a WhatsApp session signs no WebAuthn proof into the gateway token', async () => {
  await id.signup();
  await signedInWith('whatsapp');
  const code = await id.code({ ...alex, scope: identity, resource: llm });
  const tokens = await jsonOK<Tokens>(await id.exchange(code, { ...alex, resource: llm }));
  const { payload } = await jwtVerify(tokens.access_token, await id.jwks(), { issuer, audience: llm, typ: 'at+jwt' });
  expect(payload).not.toHaveProperty('amr');
  expect(payload[SIGN_IN_METHOD_CLAIM]).toBe('whatsapp');
  expect(await expectIdToken(tokens.id_token!, false)).toMatchObject({ [SIGN_IN_METHOD_CLAIM]: 'whatsapp' });
});

test('per-client resources: Alex gets no Brain resource, and unlinked clients get no gateway', async () => {
  await id.signup();
  for (const { identifier: resource } of localDeviceResources) {
    const refused = await id.redirect(await id.authorize({ ...alex, scope: identity, resource }));
    expect(refused.searchParams.get('error'), resource).toBe('invalid_target');
  }
  const desktopAsks = await id.redirect(await id.authorize({ ...desktop, scope: 'openid profile', resource: llm }));
  expect(desktopAsks.searchParams.get('error')).toBe('invalid_target');
  await id.enableCli();
  const cliAsks = await id.redirect(await id.authorize({ scope: 'openid offline_access', resource: llm }));
  expect(cliAsks.searchParams.get('error')).toBe('invalid_target');
  // A code bound to the gateway cannot be redeemed for anything else.
  const code = await id.code({ ...alex, scope: identity, resource: llm });
  await oauthError(await id.exchange(code, { ...alex, resource: localDeviceResources[0].identifier }), 400, 'invalid_target');
  await oauthError(await deviceCode({ resource: localDeviceResources[0].identifier }), 400, 'invalid_target');
});

test('discovery advertises the device authorization endpoint and grant', async () => {
  for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server/api/auth']) {
    const metadata = await jsonOK<{ device_authorization_endpoint: string; grant_types_supported: string[] }>(
      await id.request(path, { session: false }));
    expect(metadata.device_authorization_endpoint, path).toBe(issuer + '/device/code');
    expect(metadata.grant_types_supported, path).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token', deviceGrant]));
  }
});

test('a device code, in a form or JSON, points at the service\'s own /device page', async () => {
  for (const json of [false, true]) {
    const codes = await jsonOK<DeviceCodes>(await deviceCode({}, json));
    expect(codes.device_code).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(codes.user_code).toMatch(/^[A-Z2-9]{8}$/);
    expect(codes.verification_uri).toBe(origin + '/device');
    expect(codes.verification_uri_complete).toBe(`${origin}/device?user_code=${codes.user_code}`);
    expect([codes.expires_in, codes.interval]).toEqual([600, 5]);
    await oauthError(await pollNow(codes), 400, 'authorization_pending');
  }
  const stored = await (await id.db()).prepare('SELECT clientId, oauthClientId, scope, resources, status, userId FROM deviceCode LIMIT 1').first();
  expect(stored).toEqual({ clientId: 'alex-cli', oauthClientId: 'alex-cli', scope: identity, resources: JSON.stringify([llm]), status: 'pending', userId: null });
});

test('device polling from one IP can continue for the full code lifetime and redeem after approval', async () => {
  const options = { headers: { 'cf-connecting-ip': '203.0.113.20' } };
  const codes = await jsonOK<DeviceCodes>(await deviceCode({}, false, options));
  for (let poll = 0; poll < 125; poll++) {
    await oauthError(await pollNow(codes, options), 400, 'authorization_pending');
  }

  await id.signup();
  await jsonOK(await claim(codes.user_code));
  await jsonOK(await approve(codes.user_code));
  const tokens = await jsonOK<Tokens>(await pollNow(codes, options));
  const access = await expectLlmAccess(tokens.access_token, true);
  const idToken = await expectIdToken(tokens.id_token!, true);
  expect(idToken.sub).toBe(access.sub);
  expect(tokens.refresh_token).toBeTruthy();
});

test('the token route allows 240 requests per IP and returns 429 across D1 isolates on the next poll', async () => {
  const ip = '203.0.113.21';
  const options = { headers: { 'cf-connecting-ip': ip } };
  const codes = await jsonOK<DeviceCodes>(await deviceCode({}, false, options));
  await oauthError(await pollNow(codes, options), 400, 'authorization_pending');

  const db = await id.db();
  const key = `${ip}|/oauth2/token`;
  const count = () => db.prepare('SELECT count FROM rateLimit WHERE key = ?').bind(key).first<number>('count');
  expect(await count()).toBe(1);
  // Keep the real request timestamp and advance only the persisted count to the last free slot.
  await db.prepare('UPDATE rateLimit SET count = ? WHERE key = ?').bind(239, key).run();
  await oauthError(await pollNow(codes, options), 400, 'authorization_pending');
  expect(await count()).toBe(240);

  const refused = await pollNow(codes, { ...options, runtime: id.isolate() });
  expect(refused.status).toBe(429);
  expect(await count()).toBe(240);
});

test('only a reviewed, enabled client registered for the device grant gets a code', async () => {
  const db = await id.db();
  await oauthError(await deviceCode({ client_id: 'unregistered' }), 400, 'invalid_client');
  // Brain device login is reviewed for this grant but stays disabled until it is provisioned.
  await oauthError(await deviceCode({ client_id: 'brain-device', scope: 'offline_access brain:agent', resource: localDeviceResources[0].identifier }), 400, 'invalid_client');
  for (const clientId of ['brain-cli', 'automagik-desktop', 'automagik-cloud', 'realism-bench']) {
    await db.prepare('UPDATE oauthClient SET disabled = 0 WHERE clientId = ?').bind(clientId).run();
    await oauthError(await deviceCode({ client_id: clientId, scope: 'openid' }), 400, 'invalid_client');
  }
  // A row the seed did not write is not reviewed, whatever it says about itself.
  await db.prepare(`INSERT INTO oauthClient (id, clientId, name, applicationType, tokenEndpointAuthMethod, redirectUris,
    scopes, grantTypes, responseTypes, requirePKCE, disabled) VALUES ('generated', 'self-made', 'Self made', 'native', 'none',
    '[]', '["openid"]', ?, '[]', 1, 0)`).bind(JSON.stringify([deviceGrant])).run();
  await oauthError(await deviceCode({ client_id: 'self-made', scope: 'openid' }), 400, 'invalid_client');
  await db.prepare("UPDATE oauthClient SET disabled = 1 WHERE clientId = 'alex-cli'").run();
  await oauthError(await deviceCode(), 400, 'invalid_client');
  await db.prepare("UPDATE oauthClient SET disabled = 0 WHERE clientId = 'alex-cli'").run();
  await oauthError(await deviceCode({ client_id: '' }), 400, 'invalid_request');
  await oauthError(await deviceCode({ scope: 'openid brain:admin' }), 400, 'invalid_scope');
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
});

test('a code request that names an account is refused the same way, whether or not the account exists', async () => {
  const db = await id.db();
  await id.signup();
  const existing = (await currentSession())!.userId;
  const answers = new Set<string>();
  for (const json of [false, true]) {
    for (const userId of [existing, 'no-such-account', '']) {
      const response = await deviceCode({ user_id: userId }, json);
      noStore(response, `user_id ${JSON.stringify(userId)}`);
      const body = await response.text();
      expect(response.status, body).toBe(400);
      answers.add(body);
    }
  }
  // One answer for every variant: no account oracle, and the code is never bound to anyone.
  expect([...answers].map(body => JSON.parse(body))).toEqual([
    expect.objectContaining({ error: 'invalid_request', error_description: 'user_id is not supported' }),
  ]);
  await oauthError(await id.request('/api/auth/device/code', { session: false, form: new URLSearchParams([
    ['client_id', alex.client_id], ['scope', identity], ['resource', llm], ['user_id', ''], ['user_id', existing],
  ]) }), 400, 'invalid_request');
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  for (const json of [false, true]) await jsonOK(await deviceCode({}, json));
  expect((await db.prepare('SELECT userId FROM deviceCode').all()).results).toEqual([{ userId: null }, { userId: null }]);
});

test('only a live passkey session claims and approves a code; then Alex gets a passkey at+jwt for the gateway', async () => {
  const db = await id.db();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  const typed = `${codes.user_code.slice(0, 4)}-${codes.user_code.slice(4)}`.toLowerCase();
  // Signed out: nothing is claimed or answered.
  for (const action of ['claim', 'approve', 'deny'] as const) {
    await oauthError(await decide(action, typed, { session: false }), 401, 'unauthorized');
  }

  await id.signup();
  // A WhatsApp or an older session can neither claim nor approve the code.
  for (const method of ['whatsapp', null]) {
    await signedInWith(method);
    await oauthError(await claim(typed), 403, 'access_denied');
    await oauthError(await approve(typed), 403, 'access_denied');
    expect(await row(codes)).toMatchObject({ userId: null, status: 'pending', signInMethod: null, approvingSessionId: null });
  }
  await signedInWith('passkey');
  const session = (await currentSession())!;
  const claimed = await claim(typed);
  noStore(claimed, 'claim');
  expect(await jsonOK(claimed)).toEqual({
    user_code: typed, account: { name: await accountName(session.userId) },
    client_id: 'alex-cli', client_name: 'Alex CLI', scope: identity,
    resource: llm, resource_names: ['Automagik LLM Gateway'],
  });
  // Claiming is not approving, and the same account may claim again (a reloaded page).
  expect(await row(codes)).toMatchObject({ userId: session.userId, status: 'pending', signInMethod: null, approvingSessionId: null });
  await jsonOK(await claim(codes.user_code));
  await oauthError(await pollNow(codes), 400, 'authorization_pending');

  // The session that approves must still be a passkey session.
  await signedInWith('whatsapp');
  await oauthError(await approve(typed), 403, 'access_denied');
  await signedInWith('passkey');
  const allowed = await approve(typed);
  noStore(allowed, 'approve');
  expect(await jsonOK(allowed)).toEqual({ success: true });
  const answered = (await row(codes))!;
  expect(answered).toMatchObject({ userId: session.userId, status: 'approved', signInMethod: 'passkey', approvingSessionId: session.id });

  // The first-party session route is not offered: no session cookie for an OAuth device code.
  const sessionRedemption = await id.request('/api/auth/device/token', { session: false, form: {
    grant_type: deviceGrant, client_id: alex.client_id, device_code: codes.device_code,
  } });
  expect(sessionRedemption.status).toBe(404);
  expect(sessionRedemption.headers.getSetCookie()).toEqual([]);
  // Another client cannot redeem it either.
  await oauthError(await id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: deviceGrant, client_id: 'automagik-desktop', device_code: codes.device_code,
  } }), 400, 'unauthorized_client');

  const tokens = await jsonOK<Tokens>(await pollNow(codes));
  const access = await expectLlmAccess(tokens.access_token, true);
  expect(tokens).not.toHaveProperty('grant_id');
  expect(access).not.toHaveProperty('grant_id');
  expect(access.sub).toBe(session.userId);
  const idToken = await expectIdToken(tokens.id_token!, true);
  expect(idToken.sub).toBe(session.userId);
  expect(tokens.refresh_token).toBeTruthy();
  expect(tokens.scope).toBe(identity);
  // The proof is the consumed code's: the grant is its approving session's, its family the code's.
  expect(await db.prepare('SELECT sessionId, authorizationCodeId FROM oauthRefreshToken').first())
    .toEqual({ sessionId: session.id, authorizationCodeId: `device:${answered.id}` });
  // Redeemed once: the row is gone, a replay is refused.
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  await oauthError(await pollNow(codes), 400, 'invalid_grant');

  const renewed = await jsonOK<Tokens>(await refresh(tokens.refresh_token!));
  await expectLlmAccess(renewed.access_token, false);
});

test('a redeemed code says passkey only while its approving passkey session is the account\'s', async () => {
  const db = await id.db();
  await id.signup();
  // Approved, then the approving session no longer counts as a passkey sign-in.
  const changed = await approved();
  await signedInWith('whatsapp');
  const later = await jsonOK<Tokens>(await pollNow(changed));
  const { payload } = await jwtVerify(later.access_token, await id.jwks(), { issuer, audience: llm, typ: 'at+jwt' });
  expect(payload).not.toHaveProperty('amr');
  expect(payload[SIGN_IN_METHOD_CLAIM]).toBe('whatsapp');
  await expectIdToken(later.id_token!, false);

  // A code approved without the service's approval (no approving session) proves nothing.
  await signedInWith('passkey');
  const unproven = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(unproven.user_code));
  await db.prepare("UPDATE deviceCode SET status = 'approved' WHERE deviceCode = ?").bind(unproven.device_code).run();
  const bare = await jsonOK<Tokens>(await pollNow(unproven));
  await expectLlmAccess(bare.access_token, false);
  await expectIdToken(bare.id_token!, false);

  // Signing out before the client redeems an approval ends it.
  const ended = await approved();
  await jsonOK(await id.request('/api/auth/sign-out', { json: {} }));
  expect(await row(ended)).toBeNull();
  await oauthError(await pollNow(ended), 400, 'invalid_grant');
});

test('a code approved by a passkey session that has since expired in place says nothing of passkey', async () => {
  const db = await id.db();
  await id.signup();
  const codes = await approved();
  const session = (await currentSession())!;
  // The session expires naturally: its row stays, so nothing cascades to the approved code.
  await db.prepare('UPDATE session SET expiresAt = ? WHERE id = ?')
    .bind(new Date(Date.now() - 1000).toISOString(), session.id).run();
  expect(await db.prepare('SELECT count(*) AS n FROM session WHERE id = ?').bind(session.id).first('n')).toBe(1);
  expect(await row(codes)).toMatchObject({ status: 'approved', approvingSessionId: session.id });
  const tokens = await jsonOK<Tokens>(await pollNow(codes));
  expect((await expectLlmAccess(tokens.access_token, false)).sub).toBe(session.userId);
  const idToken = await expectIdToken(tokens.id_token!, false);
  expect(idToken).not.toHaveProperty(SIGN_IN_METHOD_CLAIM);
});

test('a decision is judged when it is written: a code that expires while the request waits is not allowed', async () => {
  const db = await id.db();
  await id.signup();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(codes.user_code));
  const session = (await currentSession())!;
  const request = new Request(`${origin}/api/id/device/approve`, {
    method: 'POST', body: JSON.stringify({ user_code: codes.user_code }),
    headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
  });
  // The request arrives while the code is live; the session read is slow, and the code expires
  // before the write runs.
  const answer = await deviceDecision(request, db as unknown as D1Database, origin, 'approve', async () => {
    const expiresAt = Date.now() + 50;
    await db.prepare('UPDATE deviceCode SET expiresAt = ? WHERE deviceCode = ?')
      .bind(new Date(expiresAt).toISOString(), codes.device_code).run();
    while (Date.now() <= expiresAt + 20) await new Promise(resolve => setTimeout(resolve, 10));
    return { session: { id: session.id, signInMethod: 'passkey' }, user: { id: session.userId } };
  });
  expect(answer.status).toBe(400);
  expect((await answer.json() as { error: string }).error).toBe('expired_token');
  expect(await row(codes)).toMatchObject({ status: 'pending', approvingSessionId: null, signInMethod: null });
  await oauthError(await pollNow(codes), 400, 'expired_token');
});

test('the claim names the account that claimed the code, not the one the page loaded with', async () => {
  await id.signup();
  const first = (await currentSession())!.userId;
  await (await id.db()).prepare('UPDATE "user" SET name = ? WHERE id = ?').bind('Ada Lovelace', first).run();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  // The device page loaded as Ada; another tab of the same browser switches to Grace before Continue.
  await jsonOK(await id.request('/api/auth/sign-out', { json: {} }));
  await id.signup();
  const second = (await currentSession())!.userId;
  await (await id.db()).prepare('UPDATE "user" SET name = ? WHERE id = ?').bind('Grace Hopper', second).run();
  const claimed = await jsonOK<{ account: unknown }>(await claim(codes.user_code));
  expect(claimed.account).toEqual({ name: 'Grace Hopper' });
  expect(await row(codes)).toMatchObject({ userId: second, status: 'pending' });
});

test('a session that cannot be read changes nothing, and a user code over 64 characters is refused', async () => {
  const db = await id.db();
  await id.signup();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(codes.user_code));
  const long = `${codes.user_code}${'-'.repeat(57)}`;
  expect(long.length).toBe(65);
  for (const action of ['claim', 'approve', 'deny'] as const) {
    await oauthError(await decide(action, long), 400, 'invalid_request');
    await oauthError(await id.request(`/api/id/device/${action}`, { json: { userCode: long } }), 400, 'invalid_request');
    await oauthError(await id.request(`/api/id/device/${action}`, { json: {} }), 400, 'invalid_request');
  }
  expect(await jsonOK(await claim(`${codes.user_code}${'-'.repeat(56)}`))).toMatchObject({ client_id: 'alex-cli' });

  // The session table is unreadable: every answer fails closed and the code stays pending.
  await db.prepare('ALTER TABLE session RENAME TO session_unreadable').run();
  try {
    for (const action of ['claim', 'approve', 'deny'] as const) {
      const response = await decide(action, codes.user_code);
      noStore(response, action);
      await oauthError(response, 503, 'temporarily_unavailable');
    }
  } finally {
    await db.prepare('ALTER TABLE session_unreadable RENAME TO session').run();
  }
  expect(await row(codes)).toMatchObject({ status: 'pending', approvingSessionId: null, signInMethod: null });
  await oauthError(await pollNow(codes), 400, 'authorization_pending');
  expect(await jsonOK(await approve(codes.user_code))).toEqual({ success: true });
});

test('Allow and Cancel on one code: exactly one answer wins, and the other changes nothing', async () => {
  await id.signup();
  for (let round = 0; round < 4; round++) {
    const codes = await jsonOK<DeviceCodes>(await deviceCode());
    await jsonOK(await claim(codes.user_code));
    const answers = await Promise.all(round % 2 ? [deny(codes.user_code), approve(codes.user_code)] :
      [approve(codes.user_code), deny(codes.user_code)]);
    expect(answers.map(answer => answer.status).sort()).toEqual([200, 409]);
    const won = answers.findIndex(answer => answer.status === 200);
    const lost = answers[1 - won];
    expect(JSON.parse(await lost.text()).error).toBe('invalid_grant');
    const approvedFirst = (round % 2 ? 1 : 0) === won;
    expect((await row(codes))!.status).toBe(approvedFirst ? 'approved' : 'denied');
    // The client gets what the winning answer said.
    if (approvedFirst) expect((await jsonOK<Tokens>(await pollNow(codes))).access_token).toBeTruthy();
    else await oauthError(await pollNow(codes), 400, 'access_denied');
  }
  // Two approvals: one.
  const twice = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(twice.user_code));
  expect((await Promise.all([approve(twice.user_code), approve(twice.user_code)])).map(answer => answer.status).sort())
    .toEqual([200, 409]);
  // An acknowledged Allow is final too. The rounds above leave the order to chance.
  const allowed = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(allowed.user_code));
  await jsonOK(await approve(allowed.user_code));
  await oauthError(await deny(allowed.user_code), 409, 'invalid_grant');
  expect((await row(allowed))!.status).toBe('approved');
  // An acknowledged cancellation is final: a later Allow is refused and the client is denied.
  const cancelled = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(cancelled.user_code));
  expect(await jsonOK(await deny(cancelled.user_code))).toEqual({ success: true });
  await oauthError(await approve(cancelled.user_code), 409, 'invalid_grant');
  await oauthError(await claim(cancelled.user_code), 409, 'invalid_grant');
  expect((await row(cancelled))!.status).toBe('denied');
  await oauthError(await pollNow(cancelled), 400, 'access_denied');
});

test('a client that polls sooner than the interval is told to slow down', async () => {
  const db = await id.db();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  await oauthError(await pollAsIs(codes), 400, 'authorization_pending');
  await oauthError(await pollAsIs(codes), 400, 'slow_down');
  await oauthError(await pollAsIs(codes), 400, 'slow_down');
  // Once the five seconds have passed, the client may ask again.
  await db.prepare('UPDATE deviceCode SET lastPolledAt = ? WHERE deviceCode = ?')
    .bind(new Date(Date.now() - 5_500).toISOString(), codes.device_code).run();
  await oauthError(await pollAsIs(codes), 400, 'authorization_pending');
  await oauthError(await pollAsIs(codes), 400, 'slow_down');
});

test('the provider\'s device routes are not offered, another site answers nothing, and no device answer is stored', async () => {
  await id.signup();
  const created = await deviceCode();
  noStore(created, 'device/code');
  const codes = await jsonOK<DeviceCodes>(created);
  const refused = await deviceCode({ client_id: 'unregistered' });
  noStore(refused, 'device/code refused');
  await oauthError(refused, 400, 'invalid_client');
  const provider: [string, Parameters<typeof id.request>[1]][] = [
    // A top-level cross-site navigation to the provider's read used to claim the code.
    [`/api/auth/device?user_code=${codes.user_code}`, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } }],
    [`/api/auth/device?user_code=${codes.user_code}`, {}],
    ['/api/auth/device/approve', { json: { userCode: codes.user_code } }],
    ['/api/auth/device/deny', { json: { userCode: codes.user_code } }],
    ['/api/auth/device/token', { form: { grant_type: deviceGrant, client_id: alex.client_id, device_code: codes.device_code } }],
  ];
  for (const [path, init] of provider) {
    const response = await id.request(path, init);
    expect(response.status, path).toBe(404);
    noStore(response, path);
    // The Worker's own refusal: the request never reached the provider.
    expect(await response.text(), path).toBe('Not found');
  }
  expect(await row(codes)).toMatchObject({ userId: null, status: 'pending' });

  // Only the service's own page may answer: another origin, a sibling site, no origin, or a GET.
  const foreign: Record<string, string>[] = [
    { origin: 'https://evil.example' }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'null' }, { origin: '' },
    { origin: 'https://id.automagik.si.evil.example' },
  ];
  for (const action of ['claim', 'approve', 'deny'] as const) {
    for (const headers of foreign) {
      const response = await decide(action, codes.user_code, { headers });
      noStore(response, `${action} ${JSON.stringify(headers)}`);
      await oauthError(response, 403, 'invalid_request');
    }
    const read = await id.request(`/api/id/device/${action}?user_code=${codes.user_code}`);
    expect(read.status, action).toBe(405);
    noStore(read, `GET ${action}`);
  }
  expect(await row(codes)).toMatchObject({ userId: null, status: 'pending' });
  const denied = await deny(codes.user_code);
  noStore(denied, 'deny');
  await oauthError(denied, 409, 'access_denied');
});

test('staff recovery ends every device code of the account; its new passkey connects a device with offline access', async () => {
  const db = await id.db();
  await id.signup();
  const owner = (await currentSession())!.userId;
  const before = await jsonOK<Tokens>(await id.exchange(await id.code({ ...alex, scope: identity, resource: llm }),
    { ...alex, resource: llm }));
  // An approved online-only code and a claimed one, both waiting for their client.
  const online = await approved({ scope: 'openid profile' });
  const pending = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await claim(pending.user_code));

  const replacement = await id.recover(owner);
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  await oauthError(await pollNow(online), 400, 'invalid_grant');
  await oauthError(await pollNow(pending), 400, 'invalid_grant');
  await oauthError(await refresh(before.refresh_token!), 400, 'invalid_grant');

  await signInWith(replacement);
  const session = (await currentSession())!;
  expect(session.userId).toBe(owner);
  const codes = await approved();
  const tokens = await jsonOK<Tokens>(await pollNow(codes));
  expect((await expectLlmAccess(tokens.access_token, true)).sub).toBe(owner);
  const renewed = await jsonOK<Tokens>(await refresh(tokens.refresh_token!));
  // Signed out, the new grant still renews as its own family; the one from before recovery does not.
  await jsonOK(await id.request('/api/auth/sign-out', { json: {} }));
  expect(await db.prepare('SELECT count(*) AS n FROM oauthRefreshToken WHERE userId = ? AND sessionId IS NOT NULL')
    .bind(owner).first('n')).toBe(0);
  expect((await jsonOK<Tokens>(await refresh(renewed.refresh_token!))).refresh_token).toBeTruthy();
  await oauthError(await refresh(before.refresh_token!), 400, 'invalid_grant');
});

test('a refresh never adds the gateway to a grant made without it', async () => {
  await id.signup();
  const created = await jsonOK<DeviceCodes>(await id.request('/api/auth/device/code', {
    session: false, form: { client_id: alex.client_id, scope: identity },
  }));
  expect(await jsonOK(await claim(created.user_code))).not.toHaveProperty('resource');
  await jsonOK(await approve(created.user_code));
  const device = await jsonOK<Tokens>(await pollNow(created));
  await oauthError(await refresh(device.refresh_token!, { resource: llm }), 400, 'invalid_target');

  const code = await id.code({ ...alex, scope: identity });
  const loopback = await jsonOK<Tokens>(await id.exchange(code, alex));
  await oauthError(await refresh(loopback.refresh_token!, { resource: llm }), 400, 'invalid_target');
  // Without a resource the refresh still works, and still names no gateway.
  const renewed = await jsonOK<Tokens>(await refresh(device.refresh_token!));
  expect(renewed.access_token.split('.')).not.toHaveLength(3);
});

test('a resource\'s own claims never carry amr, the sign-in method or another server-owned claim into a token', async () => {
  const db = await id.db();
  await db.prepare('UPDATE oauthResource SET customClaims = ? WHERE identifier = ?').bind(JSON.stringify({
    amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey', acr: '9', sub: 'someone-else', team: 'gateway',
  }), llm).run();
  // A refresh is no new sign-in: neither token says how the person signed in, whatever the resource says.
  async function noSignIn(tokens: Tokens) {
    expect(await expectLlmAccess(tokens.access_token, false)).toMatchObject({ team: 'gateway' });
    expect(await expectIdToken(tokens.id_token!, false)).not.toHaveProperty(SIGN_IN_METHOD_CLAIM);
  }
  await id.signup();
  await signedInWith('whatsapp');
  const whatsapp = await jsonOK<Tokens>(await id.exchange(await id.code({ ...alex, scope: identity, resource: llm }),
    { ...alex, resource: llm }));
  const { payload } = await jwtVerify(whatsapp.access_token, await id.jwks(), { issuer, audience: llm, typ: 'at+jwt' });
  const owner = (await currentSession())!.userId;
  expect(payload).toMatchObject({ team: 'gateway', sub: owner, [SIGN_IN_METHOD_CLAIM]: 'whatsapp' });
  expect(payload).not.toHaveProperty('amr');
  expect(payload.acr).not.toBe('9');
  expect((await expectIdToken(whatsapp.id_token!, false))[SIGN_IN_METHOD_CLAIM]).toBe('whatsapp');
  await noSignIn(await jsonOK<Tokens>(await refresh(whatsapp.refresh_token!)));

  await signedInWith('passkey');
  const tokens = await jsonOK<Tokens>(await pollNow(await approved()));
  expect(await expectLlmAccess(tokens.access_token, true)).toMatchObject({ team: 'gateway', sub: owner });
  expect((await expectIdToken(tokens.id_token!, true))[SIGN_IN_METHOD_CLAIM]).toBe('passkey');
  await noSignIn(await jsonOK<Tokens>(await refresh(tokens.refresh_token!)));
});

test('re-seeding links the LLM gateway to Alex CLI and Omni install and removes stray links', async () => {
  const db = await id.db();
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('stray-desktop', 'automagik-desktop', ?1), ('seed:brain-cli:https://llm.automagik.si', 'brain-cli', ?1)`)
    .bind(llm).run();
  await id.signup();
  const stray = await id.redirect(await id.authorize({ ...desktop, scope: 'openid profile', resource: llm }));
  expect(stray.searchParams.get('error')).toBeNull();
  const brainLinks = () => db.prepare('SELECT count(*) AS n FROM oauthClientResource WHERE resourceId = ?')
    .bind(localDeviceResources[0].identifier).first('n');
  const brainBefore = await brainLinks();

  const seed = clientSeedSQL(digest('re-seed')).split(';').filter(sql => sql.trim());
  await db.batch(seed.map(sql => db.prepare(sql)));
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(llm).all()).results).toEqual(gatewayClients);
  expect(await brainLinks()).toBe(brainBefore);
  const refused = await id.redirect(await id.authorize({ ...desktop, scope: 'openid profile', resource: llm }));
  expect(refused.searchParams.get('error')).toBe('invalid_target');
});

test('re-seeding keeps an Alex gateway link made under another row id, and still removes stray links', async () => {
  const db = await id.db();
  // The same logical link (alex-cli, gateway), provisioned by hand under its own row id, and a stray one.
  await db.prepare('DELETE FROM oauthClientResource WHERE clientId = ? AND resourceId = ?').bind('alex-cli', llm).run();
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('legacy-manual-link-id', 'alex-cli', ?1), ('stray-desktop', 'automagik-desktop', ?1)`).bind(llm).run();
  const seed = clientSeedSQL(digest('re-seed')).split(';').filter(sql => sql.trim());
  const failure = await db.batch(seed.map(sql => db.prepare(sql))).then(() => null, (error: unknown) => String(error));
  expect(failure).toBeNull();
  expect((await db.prepare('SELECT id, clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(llm).all()).results).toEqual([
    { id: 'legacy-manual-link-id', clientId: 'alex-cli' },
    { id: `seed:automagik-desktop-alex:${llm}`, clientId: 'automagik-desktop-alex' },
    { id: `seed:omni-device:${llm}`, clientId: 'omni-device' },
  ]);
  await id.signup();
  const tokens = await jsonOK<Tokens>(await id.exchange(await id.code({ ...alex, scope: identity, resource: llm }),
    { ...alex, resource: llm }));
  await expectLlmAccess(tokens.access_token, true);
});

const brainRows = async () => (await (await id.db()).prepare(`SELECT id, clientId, resourceId FROM oauthClientResource
  WHERE resourceId <> ? ORDER BY id`).bind(llm).all()).results;
const alexSeedLink = `seed:alex-cli:${llm}`;

test('re-seeding relinks Alex CLI to the gateway when a stray link holds its seed row id', async () => {
  const db = await id.db();
  // The gateway row handed to the desktop app with its row id kept: the seed's own id now names a stray link.
  const reassigned = await db.prepare('UPDATE oauthClientResource SET clientId = ? WHERE id = ?')
    .bind('automagik-desktop', alexSeedLink).run();
  expect(reassigned.meta.changes).toBe(1);
  const brainBefore = await brainRows();
  const seed = clientSeedSQL(digest('re-seed')).split(';').filter(sql => sql.trim());
  const failure = await db.batch(seed.map(sql => db.prepare(sql))).then(() => null, (error: unknown) => String(error));
  expect(failure).toBeNull();
  expect((await db.prepare('SELECT id, clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(llm).all()).results).toEqual([
    { id: alexSeedLink, clientId: 'alex-cli' },
    { id: `seed:automagik-desktop-alex:${llm}`, clientId: 'automagik-desktop-alex' },
    { id: `seed:omni-device:${llm}`, clientId: 'omni-device' },
  ]);
  expect(await brainRows()).toEqual(brainBefore);
  // Seeding again changes nothing.
  const allLinks = async () => (await db.prepare('SELECT * FROM oauthClientResource ORDER BY id').all()).results;
  const settled = await allLinks();
  await db.batch(seed.map(sql => db.prepare(sql)));
  expect(await allLinks()).toEqual(settled);
  await id.signup();
  const tokens = await jsonOK<Tokens>(await id.exchange(await id.code({ ...alex, scope: identity, resource: llm }),
    { ...alex, resource: llm }));
  await expectLlmAccess(tokens.access_token, true);
  const refused = await id.redirect(await id.authorize({ ...desktop, scope: 'openid profile', resource: llm }));
  expect(refused.searchParams.get('error')).toBe('invalid_target');
});

test('re-seeding links Alex CLI to the gateway when a Brain link holds its seed row id', async () => {
  const db = await id.db();
  // A Brain link renamed to the gateway link's seed id: the seed writes Alex's link under a fresh id
  // and leaves the Brain link exactly as it is.
  const brainLink = `seed:brain-cli:${localDeviceResources[0].identifier}`;
  await db.prepare('DELETE FROM oauthClientResource WHERE id = ?').bind(alexSeedLink).run();
  await db.prepare('UPDATE oauthClientResource SET id = ? WHERE id = ?').bind(alexSeedLink, brainLink).run();
  const brainBefore = await brainRows();
  expect(brainBefore).toContainEqual({ id: alexSeedLink, clientId: 'brain-cli', resourceId: localDeviceResources[0].identifier });
  const seed = clientSeedSQL(digest('re-seed')).split(';').filter(sql => sql.trim());
  const failure = await db.batch(seed.map(sql => db.prepare(sql))).then(() => null, (error: unknown) => String(error));
  expect(failure).toBeNull();
  const gateway = (await db.prepare('SELECT id, clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId').bind(llm)
    .all<{ id: string; clientId: string }>()).results;
  expect(gateway.map(({ clientId }) => ({ clientId }))).toEqual(gatewayClients);
  expect(gateway[0].id).toMatch(new RegExp(`^${alexSeedLink.replace(/[.:/]/g, '\\$&')}:[0-9a-f]{16}$`));
  expect(await brainRows()).toEqual(brainBefore);
  await id.signup();
  const tokens = await jsonOK<Tokens>(await id.exchange(await id.code({ ...alex, scope: identity, resource: llm }),
    { ...alex, resource: llm }));
  await expectLlmAccess(tokens.access_token, true);
});

test('denied codes answer access_denied, expired ones expired_token, and another account cannot answer a claimed code', async () => {
  const db = await id.db();
  const denied = await jsonOK<DeviceCodes>(await deviceCode());
  const expired = await jsonOK<DeviceCodes>(await deviceCode());
  const taken = await jsonOK<DeviceCodes>(await deviceCode());
  const unclaimed = await jsonOK<DeviceCodes>(await deviceCode());
  await id.signup();
  await jsonOK(await claim(denied.user_code));
  const cancelled = await deny(denied.user_code);
  noStore(cancelled, 'deny');
  expect(await jsonOK(cancelled)).toEqual({ success: true });
  await oauthError(await pollNow(denied), 400, 'access_denied');
  await oauthError(await pollNow(denied), 400, 'invalid_grant');
  await oauthError(await claim(denied.user_code), 400, 'invalid_grant');

  await db.prepare('UPDATE deviceCode SET expiresAt = ? WHERE deviceCode = ?')
    .bind(new Date(Date.now() - 1000).toISOString(), expired.device_code).run();
  await oauthError(await claim(expired.user_code), 400, 'expired_token');
  await oauthError(await approve(expired.user_code), 400, 'expired_token');
  await oauthError(await pollNow(expired), 400, 'expired_token');
  await oauthError(await claim('ZZZZ-ZZZZ'), 400, 'invalid_grant');
  // A code must be claimed before it is answered.
  await oauthError(await approve(unclaimed.user_code), 409, 'access_denied');
  await oauthError(await deny(unclaimed.user_code), 409, 'access_denied');

  // Claimed by this account: a second account can neither claim nor answer it.
  await jsonOK(await claim(taken.user_code));
  const first = (await row(taken))!.userId;
  await jsonOK(await id.request('/api/auth/sign-out', { json: {} }));
  await id.signup();
  for (const action of ['claim', 'approve', 'deny'] as const) {
    await oauthError(await decide(action, taken.user_code), 409, 'access_denied');
  }
  expect(await row(taken)).toMatchObject({ userId: first, status: 'pending' });
  await oauthError(await pollNow(taken), 400, 'authorization_pending');
});

test('the hourly cleanup removes expired device codes in bounded batches and keeps live ones', async () => {
  const db = await id.db();
  const live = await jsonOK<DeviceCodes>(await deviceCode());
  const past = new Date(Date.now() - 60_000).toISOString();
  await db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO deviceCode (id, deviceCode, userCode, expiresAt, status, clientId, oauthClientId)
     SELECT 'old-' || i, 'device-' || i, 'USER' || i, ?2,
            CASE i % 3 WHEN 0 THEN 'pending' WHEN 1 THEN 'approved' ELSE 'denied' END,
            'alex-cli', 'alex-cli'
     FROM n`,
  ).bind(DEVICE_CODE_BATCH_LIMIT + 2, past).run();
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(DEVICE_CODE_BATCH_LIMIT + 4);
  const worker = await id.isolate().getWorker();
  const run = () => worker.scheduled({ cron: '17 * * * *', scheduledTime: new Date() });
  await run();
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(4);
  await run();
  expect((await db.prepare('SELECT deviceCode FROM deviceCode').all()).results).toEqual([{ deviceCode: live.device_code }]);
});

test('the signed-in page names only reviewed native apps', async () => {
  expect(await jsonOK(await id.request('/api/id/app?client_id=alex-cli', { session: false })))
    .toEqual({ client_id: 'alex-cli', client_name: 'Alex CLI' });
  expect(await jsonOK(await id.request('/api/id/app?client_id=automagik-desktop', { session: false })))
    .toEqual({ client_id: 'automagik-desktop', client_name: 'Automagik desktop' });
  for (const app of ['FakeBank', '<script>alert(1)</script>', 'automagik-cloud', 'brain', '', 'Alex CLI']) {
    const response = await id.request('/api/id/app?' + new URLSearchParams({ client_id: app }), { session: false });
    expect(response.status, app).toBe(404);
    expect(await response.text()).toBe('Not found');
  }
  expect((await id.request('/api/id/app?client_id=alex-cli', { session: false, json: {} })).status).toBe(404);
});

test('the device and signed-in pages answer only at their own address, with the security headers', async () => {
  for (const path of ['/device.html', '/signed-in.html', '/device.HTML', '/signed-in.htm', '/%64evice.html']) {
    const response = await id.request(path, { session: false });
    expect(response.status, path).toBe(404);
    expect(response.headers.get('content-security-policy'), path).toContain("frame-ancestors 'none'");
  }
  for (const path of ['/device?user_code=ABCD-EFGH', '/signed-in?app=alex-cli']) {
    const response = await id.request(path, { session: false });
    // No page bundle in this runtime; the address is still the Worker's own and secured.
    expect(response.status, path).toBe(501);
    expect(response.headers.get('x-frame-options'), path).toBe('DENY');
  }
});

test('protected Alex has separate consent and independently revocable installations', async () => {
  await id.signup();
  const client = { ...alex, client_id: 'automagik-desktop-alex' };
  const request = { ...client, scope: identity + ' llm:inference llm:usage:read', resource: llm, prompt: 'consent' };
  expect((await id.redirect(await id.authorize(request))).pathname).toBe('/consent');
  const grant = async () => jsonOK<Tokens>(await id.exchange(await id.code(request), { ...client, resource: llm }));
  const a = await grant();
  const b = await grant();
  const { payload } = await jwtVerify(a.access_token, await id.jwks(), { issuer, audience: llm, typ: 'at+jwt' });
  expect(payload.client_id).toBe(client.client_id);
  expect(payload.grant_id).toEqual(expect.any(String));
  const second = await jwtVerify(b.access_token, await id.jwks(), { issuer, audience: llm });
  expect(second.payload.grant_id).toEqual(expect.any(String));
  expect(second.payload.grant_id).not.toBe(payload.grant_id);
  expect(payload.exp! - payload.iat!).toBe(300);
  const params = { client_id: client.client_id, resource: llm };
  const rotated = await jsonOK<Tokens>(await refresh(a.refresh_token!, params));
  const renewed = await jwtVerify(rotated.access_token, await id.jwks(), { issuer, audience: llm });
  expect(renewed.payload.grant_id).toBe(payload.grant_id);
  expect(rotated.refresh_token).not.toBe(a.refresh_token);
  await jsonOK(await id.request('/api/auth/oauth2/revoke', { session: false,
    form: { client_id: client.client_id, token: rotated.refresh_token! } }));
  expect((await refresh(rotated.refresh_token!, params)).status).toBe(400);
  expect((await refresh(b.refresh_token!, params)).status).toBe(200);
});

test('the protected Alex scopes are not delegated to existing gateway clients', async () => {
  for (const client_id of ['alex-cli', 'omni-device']) {
    for (const scope of ['llm:inference', 'llm:usage:read']) {
      await oauthError(await deviceCode({ client_id, scope: identity + ' ' + scope }), 400, 'invalid_scope');
    }
  }
});
