import { expect, test } from 'vitest';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { identityResources, localDeviceResources } from '../src/oauth-resources';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { DEVICE_CODE_BATCH_LIMIT } from '../src/cleanup';
import { desktop, issuer, jsonOK, origin, p1aWorker, type Tokens, type WorkerResponse } from './brain-p1a';

// Alex CLI: a reviewed native client of Automagik ID, signing in for the LLM gateway either
// through a loopback redirect (RFC 8252, PKCE S256) or the device grant (RFC 8628).
const id = p1aWorker();
const llm = 'https://llm.automagik.si';
const alex = { client_id: 'alex-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const identity = 'openid profile offline_access';
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
type DeviceCodes = {
  device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string;
  expires_in: number; interval: number;
};

async function oauthError(response: WorkerResponse, status: number, error: string) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect(JSON.parse(body).error, body).toBe(error);
}
const deviceCode = (fields: Record<string, string> = {}, json = false) => id.request('/api/auth/device/code', {
  session: false, [json ? 'json' : 'form']: { client_id: alex.client_id, scope: identity, resource: llm, ...fields },
});
async function poll(codes: DeviceCodes) {
  // The test does not wait out the five-second interval between polls.
  await (await id.db()).prepare('UPDATE deviceCode SET lastPolledAt = NULL WHERE deviceCode = ?')
    .bind(codes.device_code).run();
  return id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: deviceGrant, client_id: alex.client_id, device_code: codes.device_code,
  } });
}
const review = (userCode: string) => id.request('/api/auth/device?' + new URLSearchParams({ user_code: userCode }));
const approve = (userCode: string, session = true) => id.request('/api/auth/device/approve', { session, json: { userCode } });
const signedInWith = async (method: string | null) =>
  (await id.db()).prepare('UPDATE session SET signInMethod = ?').bind(method).run();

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
    redirectUris: JSON.stringify(['http://127.0.0.1:49152/callback']), scopes: JSON.stringify(identity.split(' ')),
    grantTypes: JSON.stringify(['authorization_code', deviceGrant, 'refresh_token']),
    responseTypes: JSON.stringify(['code']), requirePKCE: 1, skipConsent: 0, disabled: 0, clientSecret: null,
  });
  expect(await db.prepare('SELECT identifier, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource WHERE identifier = ?')
    .bind(llm).first()).toEqual({
    identifier: llm, name: 'Automagik LLM Gateway', accessTokenTtl: 300, allowedScopes: JSON.stringify(identity.split(' ')), disabled: 0,
  });
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ?').bind(llm).all()).results)
    .toEqual([{ clientId: 'alex-cli' }]);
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

test('per-client resources: Alex gets no Brain resource, and no other client gets the gateway', async () => {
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
    await oauthError(await poll(codes), 400, 'authorization_pending');
  }
  const row = await (await id.db()).prepare('SELECT clientId, oauthClientId, scope, resources, status, userId FROM deviceCode LIMIT 1').first();
  expect(row).toEqual({ clientId: 'alex-cli', oauthClientId: 'alex-cli', scope: identity, resources: JSON.stringify([llm]), status: 'pending', userId: null });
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

test('only a passkey session claims and approves a code; then Alex gets a passkey at+jwt for the gateway', async () => {
  const db = await id.db();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  const typed = `${codes.user_code.slice(0, 4)}-${codes.user_code.slice(4)}`.toLowerCase();
  // Signed out: the code's status, nothing about who asks, and no approval.
  expect(await jsonOK(await id.request('/api/auth/device?user_code=' + codes.user_code, { session: false })))
    .toEqual({ user_code: codes.user_code, status: 'pending' });
  await oauthError(await approve(codes.user_code, false), 401, 'unauthorized');

  await id.signup();
  // A WhatsApp or an older session can neither claim nor approve the code.
  for (const method of ['whatsapp', null]) {
    await signedInWith(method);
    await oauthError(await review(typed), 403, 'access_denied');
    await oauthError(await approve(typed), 403, 'access_denied');
    expect(await db.prepare('SELECT userId, status, signInMethod FROM deviceCode').first())
      .toEqual({ userId: null, status: 'pending', signInMethod: null });
  }
  await signedInWith('passkey');
  const session = await db.prepare('SELECT id, userId FROM session').first<{ id: string; userId: string }>();
  expect(await jsonOK(await review(typed))).toEqual({
    user_code: typed, status: 'pending', client_id: 'alex-cli', client_name: 'Alex CLI', scope: identity,
    resource: llm, resource_names: ['Automagik LLM Gateway'],
  });
  expect(await db.prepare('SELECT userId, status, signInMethod, approvingSessionId FROM deviceCode').first())
    .toEqual({ userId: session!.userId, status: 'pending', signInMethod: 'passkey', approvingSessionId: session!.id });
  await oauthError(await poll(codes), 400, 'authorization_pending');

  // The session that approves must still be a passkey session.
  await signedInWith('whatsapp');
  await oauthError(await approve(typed), 403, 'access_denied');
  await signedInWith('passkey');
  expect(await jsonOK(await approve(typed))).toEqual({ success: true });
  expect(await db.prepare('SELECT status FROM deviceCode').first('status')).toBe('approved');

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

  const tokens = await jsonOK<Tokens>(await poll(codes));
  const access = await expectLlmAccess(tokens.access_token, true);
  expect(access.sub).toBe(session!.userId);
  const idToken = await expectIdToken(tokens.id_token!, true);
  expect(idToken.sub).toBe(session!.userId);
  expect(tokens.refresh_token).toBeTruthy();
  expect(tokens.scope).toBe(identity);
  // Redeemed once: the row is gone, a replay is refused.
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  await oauthError(await poll(codes), 400, 'invalid_grant');

  const renewed = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: 'refresh_token', client_id: alex.client_id, refresh_token: tokens.refresh_token!,
  } }));
  await expectLlmAccess(renewed.access_token, false);
});

test('a code approved without a recorded passkey proof carries no WebAuthn claim', async () => {
  const db = await id.db();
  await id.signup();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  await jsonOK(await review(codes.user_code));
  await jsonOK(await approve(codes.user_code));
  await db.prepare('UPDATE deviceCode SET signInMethod = NULL').run();
  const tokens = await jsonOK<Tokens>(await poll(codes));
  await expectLlmAccess(tokens.access_token, false);
  await expectIdToken(tokens.id_token!, false);
});

test('denied codes answer access_denied, expired ones expired_token, and another account cannot approve', async () => {
  const db = await id.db();
  const denied = await jsonOK<DeviceCodes>(await deviceCode());
  const expired = await jsonOK<DeviceCodes>(await deviceCode());
  const taken = await jsonOK<DeviceCodes>(await deviceCode());
  await id.signup();
  await jsonOK(await review(denied.user_code));
  expect(await jsonOK(await id.request('/api/auth/device/deny', { json: { userCode: denied.user_code } }))).toEqual({ success: true });
  await oauthError(await poll(denied), 400, 'access_denied');
  await oauthError(await poll(denied), 400, 'invalid_grant');

  await db.prepare('UPDATE deviceCode SET expiresAt = ? WHERE deviceCode = ?')
    .bind(new Date(Date.now() - 1000).toISOString(), expired.device_code).run();
  await oauthError(await review(expired.user_code), 400, 'expired_token');
  await oauthError(await approve(expired.user_code), 400, 'expired_token');
  await oauthError(await poll(expired), 400, 'expired_token');

  // Claimed by this account: a second account sees the status only and cannot approve it.
  await jsonOK(await review(taken.user_code));
  await jsonOK(await id.request('/api/auth/sign-out', { json: {} }));
  await id.signup();
  expect(await jsonOK(await review(taken.user_code))).toEqual({ user_code: taken.user_code, status: 'pending' });
  await oauthError(await approve(taken.user_code), 403, 'access_denied');
  await oauthError(await poll(taken), 400, 'authorization_pending');
});

test('the hourly cleanup removes expired device codes in bounded batches and keeps live ones', async () => {
  const db = await id.db();
  const live = await jsonOK<DeviceCodes>(await deviceCode());
  const past = new Date(Date.now() - 60_000).toISOString();
  const rows = Array.from({ length: DEVICE_CODE_BATCH_LIMIT + 3 }, (_, index) => db.prepare(
    `INSERT INTO deviceCode (id, deviceCode, userCode, expiresAt, status, clientId, oauthClientId)
     VALUES (?, ?, ?, ?, ?, 'alex-cli', 'alex-cli')`).bind(`old-${index}`, `device-${index}`, `USER${index}`, past,
    ['pending', 'approved', 'denied'][index % 3]));
  await db.batch(rows);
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
