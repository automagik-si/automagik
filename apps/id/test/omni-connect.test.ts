import { expect, test } from 'vitest';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import clients from '../clients.json';
import {
  canonicalOmniOrigin, cimdResources, identityResources, identityScopes, localDeviceResources, localDeviceScopes,
  managedResources, oauthResourceOptions, omniAccessTokenTtl, omniConnectClientIds, omniConnectScopes,
  omniResourceId, omniResourceLinkId,
} from '../src/oauth-resources';
import { DEVICE_CODE_GRANT } from '../src/device-authorization';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { clientSeedSQL } from '../scripts/client-seed';
import { omniResourceCommand, parseOmniResourceList, wranglerExecArgs } from '../scripts/omni-resource';
import { desktop, digest, issuer, jsonOK, origin, p1aWorker, type Tokens, type WorkerResponse } from './brain-p1a';

const id = p1aWorker();
const omniOrigin = 'https://omni.example.com';
const llm = 'https://llm.automagik.si';
const workit = 'https://workit.automagik.si';
const alex = { client_id: 'alex-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const workitCli = { client_id: 'workit-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const omniScopesOnly = omniConnectScopes.join(' ');
const omniScopesOffline = `offline_access ${omniScopesOnly}`;

type DeviceCodes = {
  device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string;
  expires_in: number; interval: number;
};

async function oauthError(response: WorkerResponse, status: number, error: string | readonly string[]) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  const parsed = JSON.parse(body) as { error?: string };
  if (Array.isArray(error)) expect(error, body).toContain(parsed.error);
  else expect(parsed.error, body).toBe(error);
}

async function applySql(sql: string) {
  const db = await id.db();
  const statements = sql.split(';').map(statement => statement.trim()).filter(Boolean);
  await db.batch(statements.map(statement => db.prepare(statement)));
}

const deviceCode = (fields: Record<string, string | undefined> = {}) => {
  const form: Record<string, string> = {};
  for (const [key, value] of Object.entries({ client_id: alex.client_id, scope: omniScopesOnly, resource: omniOrigin, ...fields })) {
    if (value !== undefined) form[key] = value;
  }
  return id.request('/api/auth/device/code', { session: false, form });
};
const decide = (action: 'claim' | 'approve' | 'deny', userCode: string) =>
  id.request(`/api/id/device/${action}`, { json: { user_code: userCode } });
const pollNow = async (codes: DeviceCodes) => {
  await (await id.db()).prepare('UPDATE deviceCode SET lastPolledAt = NULL WHERE deviceCode = ?')
    .bind(codes.device_code).run();
  return id.request('/api/auth/oauth2/token', {
    session: false,
    form: { grant_type: DEVICE_CODE_GRANT, client_id: alex.client_id, device_code: codes.device_code },
  });
};
const refresh = (refreshToken: string, fields: Record<string, string> = {}) =>
  id.request('/api/auth/oauth2/token', {
    session: false,
    form: { grant_type: 'refresh_token', client_id: alex.client_id, refresh_token: refreshToken, ...fields },
  });
const authorized = async (params: Record<string, string | undefined>) => {
  const query = new URLSearchParams({
    ...alex, response_type: 'code', state: 'test-state',
    code_challenge: digest('omni-test-verifier'), code_challenge_method: 'S256',
  });
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) query.delete(key);
    else query.set(key, value);
  }
  return id.redirect(await id.request('/api/auth/oauth2/authorize?' + query.toString()));
};

const postAuthorize = (
  entries: Array<[string, string]>,
  options: { session?: boolean; accept?: string } = {},
) => {
  const form = new URLSearchParams([
    ['client_id', alex.client_id],
    ['redirect_uri', alex.redirect_uri],
    ['response_type', 'code'],
    ['state', 'post-state'],
    ['code_challenge', digest('omni-post-verifier')],
    ['code_challenge_method', 'S256'],
    ...entries,
  ]);
  return id.request('/api/auth/oauth2/authorize', {
    session: options.session,
    form,
    headers: { accept: options.accept ?? 'text/html', 'MF-Sec-Fetch-Mode': 'navigate' },
  });
};

async function expectOmniAccessToken(accessToken: string, { scope, passkey }: { scope: string; passkey: boolean }) {
  const header = decodeProtectedHeader(accessToken);
  expect(Object.keys(header).sort()).toEqual(['alg', 'kid', 'typ']);
  expect(header).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
  expect(typeof header.kid === 'string' && header.kid.length > 0).toBe(true);
  const { payload } = await jwtVerify(accessToken, await id.jwks(), {
    issuer, audience: omniOrigin, typ: 'at+jwt', algorithms: ['EdDSA'],
  });
  expect(payload.aud).toBe(omniOrigin);
  expect(payload.iss).toBe(issuer);
  expect(payload.client_id).toBe('alex-cli');
  expect(payload.azp).toBe('alex-cli');
  expect(payload.scope).toBe(scope);
  expect(payload.jti).toMatch(/^[\x21-\x7e]{32}$/);
  expect(typeof payload.iat).toBe('number');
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

test('Omni Connect scopes are registered only on Alex CLI and never on managed or local-device resources', async () => {
  expect(omniConnectScopes).toEqual([
    'omni:connect', 'omni:instances:read', 'omni:messages:send', 'omni:webhooks:write',
  ]);
  expect(omniConnectClientIds).toEqual(['alex-cli']);
  expect(omniAccessTokenTtl).toBe(300);
  expect(oauthResourceOptions.scopes).toEqual(expect.arrayContaining(omniConnectScopes));
  expect(oauthResourceOptions.enforcePerClientResources).toBe(true);

  expect(clients.filter(client => client.scopes?.some(scope => scope.startsWith('omni:'))).map(client => client.clientId))
    .toEqual(['alex-cli']);
  expect(localDeviceScopes.filter(scope => scope.startsWith('omni:'))).toEqual([]);
  expect(identityResources.map(({ identifier, scopes }) => ({ identifier, scopes }))).toEqual([
    { identifier: llm, scopes: [...identityScopes, 'llm:inference', 'llm:usage:read'] },
  ]);

  const db = await id.db();
  const seededResources = await db.prepare('SELECT identifier, allowedScopes FROM oauthResource')
    .all<{ identifier: string; allowedScopes: string }>();
  expect(seededResources.results.length).toBe(localDeviceResources.length + managedResources.length + cimdResources.length);
  const cimdIdentifiers = cimdResources.map(({ identifier }) => identifier);
  for (const { identifier, allowedScopes } of seededResources.results) {
    const omni = JSON.parse(allowedScopes).filter((scope: string) => scope.startsWith('omni:'));
    // A CIMD resource carries only the Omni attachment scopes, never an Omni Connect scope.
    if (cimdIdentifiers.includes(identifier)) {
      expect(omni, identifier).toEqual(['omni:attachments:read', 'omni:attachments:write']);
      expect(omni.filter((scope: string) => omniConnectScopes.includes(scope)), identifier).toEqual([]);
    } else {
      expect(omni, identifier).toEqual([]);
    }
  }
});

test('Omni Connect device ceremony mints a 300s passkey at+jwt without openid and rotates refresh without passkey claims', async () => {
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);
  const db = await id.db();

  // 1. Device code ceremony WITHOUT openid and WITHOUT offline_access.
  const codes = await jsonOK<DeviceCodes>(await deviceCode({ scope: omniScopesOnly, resource: omniOrigin }));
  expect(codes.verification_uri).toBe(origin + '/device');
  expect(codes.verification_uri_complete).toBe(`${origin}/device?user_code=${codes.user_code}`);

  await id.signup();
  const session = (await db.prepare('SELECT id, userId FROM session ORDER BY createdAt DESC LIMIT 1')
    .first<{ id: string; userId: string }>())!;
  const accountName = await db.prepare('SELECT name FROM "user" WHERE id = ?')
    .bind(session.userId).first<string>('name');

  // Non-passkey session is refused claim and approval with 403.
  await db.prepare("UPDATE session SET signInMethod = 'whatsapp'").run();
  await oauthError(await decide('claim', codes.user_code), 403, 'access_denied');
  await oauthError(await decide('approve', codes.user_code), 403, 'access_denied');
  await db.prepare("UPDATE session SET signInMethod = 'passkey'").run();

  expect(await jsonOK(await decide('claim', codes.user_code))).toEqual({
    user_code: codes.user_code,
    account: { name: accountName },
    client_id: 'alex-cli',
    client_name: 'Alex CLI',
    scope: omniScopesOnly,
    resource: omniOrigin,
    resource_names: [omniOrigin],
  });
  await db.prepare("UPDATE session SET signInMethod = 'whatsapp'").run();
  await oauthError(await decide('approve', codes.user_code), 403, 'access_denied');
  await db.prepare("UPDATE session SET signInMethod = 'passkey'").run();
  expect(await jsonOK(await decide('approve', codes.user_code))).toEqual({ success: true });

  const tokens = await jsonOK<Tokens>(await pollNow(codes));
  expect(tokens.expires_in).toBe(300);
  expect(tokens.scope).toBe(omniScopesOnly);
  expect(tokens).not.toHaveProperty('id_token');
  expect(tokens).not.toHaveProperty('refresh_token');
  const firstPayload = await expectOmniAccessToken(tokens.access_token, { scope: omniScopesOnly, passkey: true });
  expect(firstPayload.sub).toBe(session.userId);

  // 2. Device code ceremony WITH offline_access (still no openid): refresh rotates, strips passkey claims, fresh jti.
  const offlineCodes = await jsonOK<DeviceCodes>(await deviceCode({ scope: omniScopesOffline, resource: omniOrigin }));
  await jsonOK(await decide('claim', offlineCodes.user_code));
  await jsonOK(await decide('approve', offlineCodes.user_code));
  const initial = await jsonOK<Tokens>(await pollNow(offlineCodes));
  expect(initial.expires_in).toBe(300);
  expect(initial).not.toHaveProperty('id_token');
  expect(initial.refresh_token).toBeTruthy();
  const initialPayload = await expectOmniAccessToken(initial.access_token, { scope: omniScopesOffline, passkey: true });

  const renewed = await jsonOK<Tokens>(await refresh(initial.refresh_token!, { resource: omniOrigin }));
  expect(renewed.expires_in).toBe(300);
  expect(renewed).not.toHaveProperty('id_token');
  expect(renewed.refresh_token).toBeTruthy();
  expect(renewed.refresh_token).not.toBe(initial.refresh_token);
  const renewedPayload = await expectOmniAccessToken(renewed.access_token, { scope: omniScopesOffline, passkey: false });
  expect(renewedPayload.sub).toBe(initialPayload.sub);
  expect(renewedPayload.jti).not.toBe(initialPayload.jti);

  // Old refresh token is rejected on reuse.
  await oauthError(await refresh(initial.refresh_token!, { resource: omniOrigin }), 400, 'invalid_grant');
});

test('Omni Connect authorization_code + consent + token + refresh flow mints passkey at+jwt and strips passkey on refresh', async () => {
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);
  await id.signup();
  const db = await id.db();
  const session = (await db.prepare('SELECT id, userId FROM session ORDER BY createdAt DESC LIMIT 1')
    .first<{ id: string; userId: string }>())!;

  const codeVerifier = 'omni-authcode-pkce-verifier-0123456789abcdef';
  const start = await id.request('/api/auth/oauth2/authorize?' + new URLSearchParams({
    ...alex,
    response_type: 'code',
    scope: omniScopesOffline,
    resource: omniOrigin,
    state: 'authcode-state',
    code_challenge: digest(codeVerifier),
    code_challenge_method: 'S256',
  }).toString());
  const consentUrl = await id.redirect(start);
  expect(consentUrl.pathname).toBe('/consent');

  const callbackUrl = await id.redirect(await id.request('/api/auth/oauth2/consent', {
    json: { accept: true, oauth_query: consentUrl.search.slice(1) },
  }));
  expect(callbackUrl.origin + callbackUrl.pathname).toBe(alex.redirect_uri);
  expect(callbackUrl.searchParams.get('state')).toBe('authcode-state');
  const code = callbackUrl.searchParams.get('code');
  expect(code).toBeTruthy();

  const initial = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: {
      grant_type: 'authorization_code',
      ...alex,
      code: code!,
      code_verifier: codeVerifier,
      resource: omniOrigin,
    },
  }));
  expect(initial.expires_in).toBe(300);
  expect(initial.scope).toBe(omniScopesOffline);
  expect(initial).not.toHaveProperty('id_token');
  expect(initial.refresh_token).toBeTruthy();
  const initialPayload = await expectOmniAccessToken(initial.access_token, { scope: omniScopesOffline, passkey: true });
  expect(initialPayload.sub).toBe(session.userId);

  const renewed = await jsonOK<Tokens>(await refresh(initial.refresh_token!, { resource: omniOrigin }));
  expect(renewed.expires_in).toBe(300);
  expect(renewed.scope).toBe(omniScopesOffline);
  expect(renewed).not.toHaveProperty('id_token');
  expect(renewed.refresh_token).toBeTruthy();
  expect(renewed.refresh_token).not.toBe(initial.refresh_token);
  const renewedPayload = await expectOmniAccessToken(renewed.access_token, { scope: omniScopesOffline, passkey: false });
  expect(renewedPayload.sub).toBe(session.userId);
  expect(renewedPayload.jti).not.toBe(initialPayload.jti);

  await oauthError(await refresh(initial.refresh_token!, { resource: omniOrigin }), 400, 'invalid_grant');
});

test('POST /api/auth/oauth2/authorize preserves form resources without 500 across valid, omitted-scope, resourceless, and repeated-resource requests', async () => {
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);

  // 1. Valid unauthenticated form POST redirects to /sign-in (never 500).
  const unauthRes = await postAuthorize(
    [['scope', 'omni:connect'], ['resource', omniOrigin]],
    { session: false },
  );
  expect(unauthRes.status, await unauthRes.clone().text()).toBe(302);
  const signInUrl = new URL(unauthRes.headers.get('location')!, origin);
  expect(signInUrl.pathname).toBe('/sign-in');

  // Signed-in valid form POST redirects to /consent (never 500).
  await id.signup();
  const signedInRes = await postAuthorize([['scope', 'omni:connect'], ['resource', omniOrigin]]);
  expect(signedInRes.status).toBe(302);
  const consentUrl = new URL(signedInRes.headers.get('location')!, origin);
  expect(consentUrl.pathname).toBe('/consent');

  // 2. Explicit omni:connect with NO resource -> RFC 6749 invalid_target redirect (never 500).
  const noResourceRes = await postAuthorize([['scope', 'omni:connect']]);
  expect(noResourceRes.status).toBe(302);
  const noResourceUrl = new URL(noResourceRes.headers.get('location')!, origin);
  expect(noResourceUrl.origin + noResourceUrl.pathname).toBe(alex.redirect_uri);
  expect(noResourceUrl.searchParams.get('error')).toBe('invalid_target');
  expect(noResourceUrl.searchParams.get('state')).toBe('post-state');
  expect(noResourceUrl.searchParams.has('code')).toBe(false);

  // 3. Omitted scope (defaults to alex-cli scopes including omni:*) with NO resource or LLM resource.
  const omittedNoResourceRes = await postAuthorize([]);
  expect(omittedNoResourceRes.status).toBe(302);
  const omittedNoResourceUrl = new URL(omittedNoResourceRes.headers.get('location')!, origin);
  expect(omittedNoResourceUrl.origin + omittedNoResourceUrl.pathname).toBe(alex.redirect_uri);
  expect(omittedNoResourceUrl.searchParams.get('error')).toBe('invalid_target');
  expect(omittedNoResourceUrl.searchParams.has('code')).toBe(false);

  const omittedLlmRes = await postAuthorize([['resource', llm]]);
  expect(omittedLlmRes.status).toBe(302);
  const omittedLlmUrl = new URL(omittedLlmRes.headers.get('location')!, origin);
  expect(omittedLlmUrl.origin + omittedLlmUrl.pathname).toBe(alex.redirect_uri);
  expect(omittedLlmUrl.searchParams.get('error')).toBe('invalid_scope');
  expect(omittedLlmUrl.searchParams.has('code')).toBe(false);

  // 4. Repeated resource form fields (both orders) must be preserved and rejected with invalid_scope.
  for (const resources of [[omniOrigin, llm], [llm, omniOrigin]]) {
    const repeatedRes = await postAuthorize([
      ['scope', 'openid omni:connect'],
      ['resource', resources[0]],
      ['resource', resources[1]],
    ]);
    expect(repeatedRes.status, resources.join(',')).toBe(302);
    const repeatedUrl = new URL(repeatedRes.headers.get('location')!, origin);
    expect(repeatedUrl.origin + repeatedUrl.pathname).toBe(alex.redirect_uri);
    expect(repeatedUrl.searchParams.get('error'), resources.join(',')).toBe('invalid_scope');
    expect(repeatedUrl.searchParams.has('code'), resources.join(',')).toBe(false);
  }

  const db = await id.db();
  expect(await db.prepare(`SELECT count(*) AS n FROM verification WHERE json_extract(value, '$.type') = 'authorization_code'`).first('n')).toBe(0);
});

test('cross-resource and resourceless isolation for Omni Connect', async () => {
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);
  const disabledOrigin = 'https://disabled-omni.example.com';
  await applySql(omniResourceCommand(['--local', 'add', disabledOrigin]).sql);
  await applySql(omniResourceCommand(['--local', 'disable', disabledOrigin]).sql);
  const unlinkedOrigin = 'https://unlinked-omni.example.com';
  await applySql(omniResourceCommand(['--local', 'add', unlinkedOrigin]).sql);
  await applySql(omniResourceCommand(['--local', 'unlink', unlinkedOrigin, 'alex-cli']).sql);
  const unregisteredOrigin = 'https://unregistered.example.com';

  await id.signup();

  // (a) & (b) Resourceless omni:* requests MUST fail closed on both /device/code and /oauth2/authorize.
  for (const scope of ['omni:connect', 'openid omni:connect', omniScopesOnly]) {
    await oauthError(await deviceCode({ scope, resource: undefined }), 400, ['invalid_target', 'invalid_scope']);
    await oauthError(await deviceCode({ scope, resource: '' }), 400, ['invalid_target', 'invalid_scope']);
    await oauthError(await deviceCode({ scope, resource: `${issuer}/oauth2/userinfo` }), 400, ['invalid_target', 'invalid_scope']);

    const authNoResource = await authorized({ scope, resource: undefined });
    expect(['invalid_target', 'invalid_scope'], scope).toContain(authNoResource.searchParams.get('error'));
    expect(authNoResource.searchParams.has('code'), scope).toBe(false);

    const authUserInfoOnly = await authorized({ scope, resource: `${issuer}/oauth2/userinfo` });
    expect(['invalid_target', 'invalid_scope'], scope).toContain(authUserInfoOnly.searchParams.get('error'));
    expect(authUserInfoOnly.searchParams.has('code'), scope).toBe(false);
  }
  // Omitting scope on /oauth2/authorize for alex-cli defaults to client scopes (which include omni:*): must also fail closed without a resource.
  const omittedScope = await authorized({ scope: undefined, resource: undefined });
  expect(['invalid_target', 'invalid_scope']).toContain(omittedScope.searchParams.get('error'));
  expect(omittedScope.searchParams.has('code')).toBe(false);

  // (c) Alex CLI requesting omni:* on https://llm.automagik.si -> invalid_scope (both alone and mixed with openid).
  for (const scope of ['omni:connect', 'openid omni:connect', omniScopesOnly]) {
    await oauthError(await deviceCode({ scope, resource: llm }), 400, 'invalid_scope');
    const refused = await authorized({ scope, resource: llm });
    expect(refused.searchParams.get('error'), scope).toBe('invalid_scope');
    expect(refused.searchParams.has('code'), scope).toBe(false);
  }
  // Multi-resource request mixing Omni and LLM gateway with omni:* -> invalid_scope.
  const mixedDevice = await id.request('/api/auth/device/code', {
    session: false,
    form: new URLSearchParams([
      ['client_id', alex.client_id], ['scope', 'openid omni:connect'], ['resource', omniOrigin], ['resource', llm],
    ]),
  });
  await oauthError(mixedDevice, 400, 'invalid_scope');

  // (d), (e), (f) Unregistered, disabled, and unlinked Omni origins -> invalid_target.
  for (const target of [unregisteredOrigin, disabledOrigin, unlinkedOrigin]) {
    await oauthError(await deviceCode({ scope: 'omni:connect', resource: target }), 400, 'invalid_target');
    const refused = await authorized({ scope: 'omni:connect', resource: target });
    expect(refused.searchParams.get('error'), target).toBe('invalid_target');
    expect(refused.searchParams.has('code'), target).toBe(false);
  }

  // Verify no device codes or authorization codes leaked from any refused request.
  const db = await id.db();
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  expect(await db.prepare(`SELECT count(*) AS n FROM verification WHERE json_extract(value, '$.type') = 'authorization_code'`).first('n')).toBe(0);
});

test('cross-client isolation for Omni Connect', async () => {
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);
  await id.signup();

  // Other clients (automagik-desktop, workit-cli, omni-device) get neither omni:* scopes nor the Omni resource.
  for (const client of [desktop, workitCli]) {
    for (const scope of omniConnectScopes) {
      const refusedScope = await authorized({ ...client, scope: `openid ${scope}`, resource: omniOrigin });
      expect(['invalid_scope', 'invalid_target'], `${client.client_id} ${scope}`)
        .toContain(refusedScope.searchParams.get('error'));
      expect(refusedScope.searchParams.has('code')).toBe(false);

      const refusedNoResource = await authorized({ ...client, scope: `openid ${scope}`, resource: undefined });
      expect(refusedNoResource.searchParams.get('error'), `${client.client_id} ${scope}`).toBe('invalid_scope');
      expect(refusedNoResource.searchParams.has('code')).toBe(false);
    }
    const refusedTarget = await authorized({ ...client, scope: 'openid profile', resource: omniOrigin });
    expect(refusedTarget.searchParams.get('error'), client.client_id).toBe('invalid_target');
    expect(refusedTarget.searchParams.has('code')).toBe(false);
  }
  for (const clientId of ['workit-cli', 'omni-device']) {
    for (const scope of omniConnectScopes) {
      await oauthError(await deviceCode({ client_id: clientId, scope, resource: omniOrigin }), 400, ['invalid_scope', 'invalid_target']);
      await oauthError(await deviceCode({ client_id: clientId, scope, resource: undefined }), 400, 'invalid_scope');
    }
    await oauthError(await deviceCode({ client_id: clientId, scope: 'openid', resource: omniOrigin }), 400, 'invalid_target');
  }
  // Desktop is not registered for device_code at all.
  await oauthError(await deviceCode({ client_id: 'automagik-desktop', scope: 'omni:connect', resource: omniOrigin }), 400, 'invalid_client');

  // Verify no device codes or authorization codes leaked from any refused request.
  const db = await id.db();
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  expect(await db.prepare(`SELECT count(*) AS n FROM verification WHERE json_extract(value, '$.type') = 'authorization_code'`).first('n')).toBe(0);
});

test('clientSeedSQL re-seed preserves op:omni:* resources and links while stripping stray links on managed resources', async () => {
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin]).sql);
  const db = await id.db();

  // Add stray links on both managed resources (llm and workit).
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('stray-llm', 'automagik-desktop', ?1), ('stray-workit', 'alex-cli', ?2)`)
    .bind(llm, workit).run();

  await applySql(clientSeedSQL(digest('re-seed')));

  // op:omni:* resource and its alex-cli link are completely intact.
  expect(await db.prepare('SELECT id, identifier, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource WHERE identifier = ?')
    .bind(omniOrigin).first()).toEqual({
    id: omniResourceId(omniOrigin),
    identifier: omniOrigin,
    name: 'Omni (omni.example.com)',
    accessTokenTtl: 300,
    allowedScopes: JSON.stringify([...identityScopes, ...omniConnectScopes]),
    disabled: 0,
  });
  expect((await db.prepare('SELECT id, clientId, resourceId FROM oauthClientResource WHERE resourceId = ?')
    .bind(omniOrigin).all()).results).toEqual([
    { id: omniResourceLinkId('alex-cli', omniOrigin), clientId: 'alex-cli', resourceId: omniOrigin },
  ]);

  // Stray links on managed resources were stripped.
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(llm).all()).results).toEqual([{ clientId: 'alex-cli' }, { clientId: 'automagik-desktop-alex' }, { clientId: 'omni-device' }]);
  expect((await db.prepare('SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId')
    .bind(workit).all()).results).toEqual([{ clientId: 'workit-cli' }, { clientId: 'workit-mcp' }]);
});

test('omniResourceCommand validates canonical origins, enforces client allowlist, and keeps SQL scoped to op:omni', async () => {
  // Valid canonical origins.
  for (const valid of ['https://omni.example.com', 'https://omni.example.com:8443', 'https://sub.omni.example.org']) {
    expect(canonicalOmniOrigin(valid), valid).toBe(valid);
  }
  expect(omniResourceId(omniOrigin)).toBe('op:omni:https://omni.example.com');
  expect(omniResourceLinkId('alex-cli', omniOrigin)).toBe('op:omni:alex-cli:https://omni.example.com');

  // Invalid / non-canonical / loopback / IP / reserved / managed-resource-colliding origins.
  const rejected = [
    '', ' ', ' https://omni.example.com', 'https://omni.example.com ', 'https://omni.example.com\n',
    'http://omni.example.com', 'ftp://omni.example.com',
    'https://omni.example.com/', 'https://omni.example.com/api', 'https://omni.example.com?a=1',
    'https://omni.example.com#frag', 'https://Omni.Example.com', 'https://omni.example.com:443',
    'https://omni.example.com:0', 'https://user:pass@omni.example.com', 'https://@omni.example.com',
    'https://localhost', 'https://sub.localhost', 'https://omni.local', 'https://omni.invalid',
    'https://omni.localdomain', 'https://singlelabel', 'https://omni.example.com.',
    'https://127.0.0.1', 'https://127.0.0.1:8443', 'https://127.0.0.2', 'https://10.0.0.1',
    'https://192.168.1.1', 'https://[::1]', 'https://[2001:db8::1]',
    llm, workit, origin, 'https://llm.automagik.si:8443', 'https://id.automagik.si:8443',
    localDeviceResources[0].identifier,
  ];
  for (const bad of rejected) {
    expect(canonicalOmniOrigin(bad), bad).toBeNull();
    expect(() => omniResourceCommand(['--local', 'add', bad]), `add ${bad}`).toThrow('Enter a canonical HTTPS Omni origin');
    expect(() => omniResourceCommand(['--remote', 'disable', bad]), `disable ${bad}`).toThrow('Enter a canonical HTTPS Omni origin');
    expect(() => omniResourceCommand(['--local', 'unlink', bad, 'alex-cli']), `unlink ${bad}`).toThrow('Enter a canonical HTTPS Omni origin');
  }
  // Custom idOrigin collision is also refused via canonicalOmniOrigin, --id-origin, and BETTER_AUTH_URL.
  expect(canonicalOmniOrigin('https://id.custom.example', 'https://id.custom.example')).toBeNull();
  expect(canonicalOmniOrigin('https://id.custom.example:8443', 'https://id.custom.example/api/auth')).toBeNull();
  expect(() => omniResourceCommand(['--local', 'add', 'https://id.custom.example', '--id-origin', 'https://id.custom.example']))
    .toThrow('Enter a canonical HTTPS Omni origin');
  expect(() => omniResourceCommand(['--local', 'add', 'https://id.custom.example:8443', '--id-origin', 'https://id.custom.example/api/auth']))
    .toThrow('Enter a canonical HTTPS Omni origin');
  expect(() => omniResourceCommand(['--remote', 'disable', 'https://id.custom.example', '--id-origin', 'https://id.custom.example']))
    .toThrow('Enter a canonical HTTPS Omni origin');
  expect(() => omniResourceCommand(['--local', 'unlink', 'https://id.custom.example', 'alex-cli', '--id-origin', 'https://id.custom.example']))
    .toThrow('Enter a canonical HTTPS Omni origin');
  expect(() => omniResourceCommand(['--local', 'add', 'https://id.custom.example'], { BETTER_AUTH_URL: 'https://id.custom.example/api/auth' }))
    .toThrow('Enter a canonical HTTPS Omni origin');
  expect(() => omniResourceCommand(['--local', 'add', 'https://id.custom.example:8443'], { BETTER_AUTH_URL: 'https://id.custom.example' }))
    .toThrow('Enter a canonical HTTPS Omni origin');
  // Valid Omni origin succeeds with custom --id-origin and with invalid/unset BETTER_AUTH_URL fallback.
  expect(omniResourceCommand(['--local', 'add', omniOrigin, '--id-origin', 'https://id.custom.example']).origin).toBe(omniOrigin);
  expect(omniResourceCommand(['--local', 'add', omniOrigin], { BETTER_AUTH_URL: 'not-a-url' }).origin).toBe(omniOrigin);
  expect(() => omniResourceCommand(['--local', 'add', origin, '--id-origin', 'https://id.custom.example']))
    .toThrow('Enter a canonical HTTPS Omni origin');

  // Unknown / disallowed clients and invalid CLI arguments are rejected.
  for (const clientId of ['automagik-desktop', 'workit-cli', 'workit-mcp', 'omni-device', 'unknown', '']) {
    expect(() => omniResourceCommand(['--local', 'add', omniOrigin, '--client', clientId]), `add ${clientId}`)
      .toThrow('Client is not allowed for Omni resources');
    expect(() => omniResourceCommand(['--local', 'unlink', omniOrigin, clientId]), `unlink ${clientId}`)
      .toThrow('Client is not allowed for Omni resources');
  }
  for (const args of [
    [], ['--staging', 'list'], ['--local'], ['--local', 'list', 'extra'],
    ['--local', 'add'], ['--local', 'add', omniOrigin, '--other', 'alex-cli'],
    ['--local', 'add', omniOrigin, '--id-origin'], ['--local', 'add', omniOrigin, '--id-origin', 'not-a-url'],
    ['--local', 'add', omniOrigin, '--id-origin', 'https://id.a.example', '--id-origin', 'https://id.b.example'],
    ['--local', 'disable'], ['--local', 'unlink', omniOrigin], ['--local', 'delete', omniOrigin],
  ]) {
    expect(() => omniResourceCommand(args), JSON.stringify(args)).toThrow('Usage:');
  }

  // Execute generated add, list, disable, re-add, and unlink SQL against real D1.
  const db = await id.db();
  const addCmd = omniResourceCommand(['--local', 'add', omniOrigin]);
  expect(addCmd.sql).toContain(`WHERE "oauthResource".id LIKE 'op:omni:%'`);
  await applySql(addCmd.sql);

  const listQuery = () => db.prepare(omniResourceCommand(['--local', 'list']).sql).all<{
    id: string; identifier: string; name: string; accessTokenTtl: number; allowedScopes: string; disabled: number; clientIds: string;
  }>();
  const listed = (await listQuery()).results;
  expect(listed).toEqual([{
    id: `op:omni:${omniOrigin}`,
    identifier: omniOrigin,
    name: 'Omni (omni.example.com)',
    accessTokenTtl: 300,
    allowedScopes: JSON.stringify([...identityScopes, ...omniConnectScopes]),
    disabled: 0,
    clientIds: JSON.stringify(['alex-cli']),
  }]);
  expect(parseOmniResourceList(JSON.stringify([{ results: listed }]))).toEqual(listed);

  // Disable sets disabled = 1 only for op:omni:% rows.
  await applySql(omniResourceCommand(['--local', 'disable', omniOrigin]).sql);
  expect((await listQuery()).results[0].disabled).toBe(1);

  // Re-adding re-enables and preserves the existing link cleanly (idempotent).
  await applySql(omniResourceCommand(['--local', 'add', omniOrigin, '--client', 'alex-cli']).sql);
  expect((await listQuery()).results[0]).toMatchObject({ disabled: 0, clientIds: JSON.stringify(['alex-cli']) });

  // Unlink removes only op:omni:% links; list shows empty clientIds.
  await applySql(omniResourceCommand(['--local', 'unlink', omniOrigin, 'alex-cli']).sql);
  expect((await listQuery()).results[0]).toMatchObject({ disabled: 0, clientIds: '[]' });

  // Verify managed seed:* resources are never listed by list, and SQL guards never touch seed:* rows.
  expect((await listQuery()).results.map(r => r.identifier)).toEqual([omniOrigin]);
  const seedOrigin = 'https://seeded-custom.example.com';
  await db.prepare(`INSERT INTO oauthResource (id, identifier, name, accessTokenTtl, allowedScopes, disabled)
    VALUES ('seed:custom', ?1, 'Seeded Resource', 900, '["openid"]', 0)`).bind(seedOrigin).run();
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('seed:alex-cli:custom', 'alex-cli', ?1)`).bind(seedOrigin).run();
  await applySql(omniResourceCommand(['--local', 'add', seedOrigin]).sql);
  await applySql(omniResourceCommand(['--local', 'disable', seedOrigin]).sql);
  await applySql(omniResourceCommand(['--local', 'unlink', seedOrigin, 'alex-cli']).sql);
  expect(await db.prepare('SELECT id, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource WHERE identifier = ?')
    .bind(seedOrigin).first()).toEqual({
    id: 'seed:custom', name: 'Seeded Resource', accessTokenTtl: 900, allowedScopes: '["openid"]', disabled: 0,
  });
  expect((await db.prepare('SELECT id FROM oauthClientResource WHERE resourceId = ?').bind(seedOrigin).all()).results)
    .toEqual([{ id: 'seed:alex-cli:custom' }]);
});

test('Omni Connect enforces a single distinct target resource across GET, POST, and device authorization', async () => {
  const omniA = 'https://omni-a.example.com';
  const omniB = 'https://omni-b.example.com';
  const userInfo = `${issuer}/oauth2/userinfo`;
  await applySql(omniResourceCommand(['--local', 'add', omniA]).sql);
  await applySql(omniResourceCommand(['--local', 'add', omniB]).sql);
  await id.signup();

  const getAuthorizeWithResources = async (resources: string[], verifier = 'omni-single-get-verifier-0123456789abcdef') => {
    const query = new URLSearchParams([
      ['client_id', alex.client_id],
      ['redirect_uri', alex.redirect_uri],
      ['response_type', 'code'],
      ['scope', omniScopesOnly],
      ['state', 'single-get-state'],
      ['code_challenge', digest(verifier)],
      ['code_challenge_method', 'S256'],
      ...resources.map((resource): [string, string] => ['resource', resource]),
    ]);
    return id.redirect(await id.request('/api/auth/oauth2/authorize?' + query.toString()));
  };

  const postDeviceWithResources = (resources: string[]) => id.request('/api/auth/device/code', {
    session: false,
    form: new URLSearchParams([
      ['client_id', alex.client_id],
      ['scope', omniScopesOnly],
      ...resources.map((resource): [string, string] => ['resource', resource]),
    ]),
  });

  // 1. Two registered Omni origins (both orders) and explicit UserInfo alongside an Omni origin (both orders)
  // MUST be rejected with invalid_target across GET /oauth2/authorize, POST /oauth2/authorize, and POST /device/code.
  for (const resources of [[omniA, omniB], [omniB, omniA], [omniA, userInfo], [userInfo, omniA]]) {
    const label = resources.join(', ');

    const getUrl = await getAuthorizeWithResources(resources);
    expect(getUrl.origin + getUrl.pathname, `GET ${label}`).toBe(alex.redirect_uri);
    expect(getUrl.searchParams.get('error'), `GET ${label}`).toBe('invalid_target');
    expect(getUrl.searchParams.has('code'), `GET ${label}`).toBe(false);

    const postRes = await postAuthorize([
      ['scope', omniScopesOnly],
      ...resources.map((resource): [string, string] => ['resource', resource]),
    ]);
    expect(postRes.status, `POST ${label}`).toBe(302);
    const postUrl = new URL(postRes.headers.get('location')!, origin);
    expect(postUrl.origin + postUrl.pathname, `POST ${label}`).toBe(alex.redirect_uri);
    expect(postUrl.searchParams.get('error'), `POST ${label}`).toBe('invalid_target');
    expect(postUrl.searchParams.has('code'), `POST ${label}`).toBe(false);

    await oauthError(await postDeviceWithResources(resources), 400, 'invalid_target');
  }

  // No codes leaked from any refused request.
  const db = await id.db();
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  expect(await db.prepare(`SELECT count(*) AS n FROM verification WHERE json_extract(value, '$.type') = 'authorization_code'`).first('n')).toBe(0);

  // 2. Duplicate identical origin control ([omniA, omniA]) is accepted across GET, POST, and device_code,
  // and inheriting the grant at token exchange (without repeating resource) produces exact scalar aud === omniA.
  const assertScalarAudience = async (accessToken: string) => {
    const { payload } = await jwtVerify(accessToken, await id.jwks(), {
      issuer, audience: omniA, typ: 'at+jwt', algorithms: ['EdDSA'],
    });
    expect(typeof payload.aud).toBe('string');
    expect(payload.aud).toBe(omniA);
    expect(payload.scope).toBe(omniScopesOnly);
    expect(payload.exp! - payload.iat!).toBe(300);
    expect(payload.amr).toEqual(['webauthn']);
    expect(payload[SIGN_IN_METHOD_CLAIM]).toBe('passkey');
  };

  // GET /oauth2/authorize with duplicate [omniA, omniA] -> consent -> token exchange without resource.
  const getVerifier = 'omni-dup-get-pkce-verifier-0123456789abcdef';
  const getConsent = await getAuthorizeWithResources([omniA, omniA], getVerifier);
  expect(getConsent.pathname).toBe('/consent');
  const getCallback = await id.redirect(await id.request('/api/auth/oauth2/consent', {
    json: { accept: true, oauth_query: getConsent.search.slice(1) },
  }));
  const getCode = getCallback.searchParams.get('code');
  expect(getCode).toBeTruthy();
  const getTokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: { grant_type: 'authorization_code', ...alex, code: getCode!, code_verifier: getVerifier },
  }));
  await assertScalarAudience(getTokens.access_token);

  // POST /oauth2/authorize with duplicate [omniA, omniA] -> consent -> token exchange without resource.
  await db.prepare('DELETE FROM oauthConsent').run();
  const postVerifier = 'omni-dup-post-pkce-verifier-0123456789abcdef';
  const postDupRes = await id.request('/api/auth/oauth2/authorize', {
    form: new URLSearchParams([
      ['client_id', alex.client_id],
      ['redirect_uri', alex.redirect_uri],
      ['response_type', 'code'],
      ['scope', omniScopesOnly],
      ['state', 'dup-post-state'],
      ['code_challenge', digest(postVerifier)],
      ['code_challenge_method', 'S256'],
      ['resource', omniA],
      ['resource', omniA],
    ]),
    headers: { accept: 'text/html', 'MF-Sec-Fetch-Mode': 'navigate' },
  });
  expect(postDupRes.status).toBe(302);
  const postConsent = new URL(postDupRes.headers.get('location')!, origin);
  expect(postConsent.pathname).toBe('/consent');
  const postCallback = await id.redirect(await id.request('/api/auth/oauth2/consent', {
    json: { accept: true, oauth_query: postConsent.search.slice(1) },
  }));
  const postCode = postCallback.searchParams.get('code');
  expect(postCode).toBeTruthy();
  const postTokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
    session: false,
    form: { grant_type: 'authorization_code', ...alex, code: postCode!, code_verifier: postVerifier },
  }));
  await assertScalarAudience(postTokens.access_token);

  // POST /device/code with duplicate [omniA, omniA] -> claim -> approve -> poll without resource.
  const dupCodes = await jsonOK<DeviceCodes>(await postDeviceWithResources([omniA, omniA]));
  await jsonOK(await decide('claim', dupCodes.user_code));
  await jsonOK(await decide('approve', dupCodes.user_code));
  const deviceTokens = await jsonOK<Tokens>(await pollNow(dupCodes));
  await assertScalarAudience(deviceTokens.access_token);
});

test('wranglerExecArgs and parseOmniResourceList keep list on --command and reject remote import stats', async () => {
  const listSql = omniResourceCommand(['--remote', 'list']).sql;
  const addSql = omniResourceCommand(['--remote', 'add', omniOrigin]).sql;
  const disableSql = omniResourceCommand(['--remote', 'disable', omniOrigin]).sql;
  const unlinkSql = omniResourceCommand(['--remote', 'unlink', omniOrigin, 'alex-cli']).sql;

  for (const mode of ['--remote', '--local'] as const) {
    const listArgs = wranglerExecArgs(mode, 'list', listSql);
    expect(listArgs).toEqual([
      'x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
      '--config', 'wrangler.local.toml', '--json', '--command', listSql,
    ]);
    expect(listArgs).not.toContain('--file');

    for (const [command, sql] of [['add', addSql], ['disable', disableSql], ['unlink', unlinkSql]] as const) {
      const writeArgs = wranglerExecArgs(mode, command, sql, '/tmp/omni-resource.sql');
      expect(writeArgs, `${mode} ${command}`).toEqual([
        'x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
        '--config', 'wrangler.local.toml', '--json', '--file', '/tmp/omni-resource.sql',
      ]);
      expect(writeArgs, `${mode} ${command}`).not.toContain('--command');
      expect(writeArgs, `${mode} ${command}`).not.toContain(omniOrigin);
    }
  }

  // Empty list output is valid.
  expect(parseOmniResourceList(JSON.stringify([{ results: [], success: true }]))).toEqual([]);

  // Valid populated row output (matching real D1 SELECT output) is accepted.
  const validRow = {
    id: `op:omni:${omniOrigin}`,
    identifier: omniOrigin,
    name: 'Omni (omni.example.com)',
    accessTokenTtl: 300,
    allowedScopes: JSON.stringify([...identityScopes, ...omniConnectScopes]),
    disabled: 0,
    clientIds: JSON.stringify(['alex-cli']),
  };
  expect(parseOmniResourceList(JSON.stringify([{ results: [validRow], success: true }]))).toEqual([validRow]);

  // Wrangler remote-import statistics output MUST be rejected with Invalid Wrangler list output.
  const importStats = JSON.stringify([{
    results: [{ 'Total queries executed': 1, 'Rows read': 1, 'Rows written': 0 }],
    success: true,
  }]);
  expect(() => parseOmniResourceList(importStats)).toThrow('Invalid Wrangler list output');

  // Other malformed payloads are also rejected.
  for (const bad of [
    'not-json',
    '{}',
    '[]',
    JSON.stringify([{ results: null }]),
    JSON.stringify([{ results: [{ ...validRow, id: 'seed:custom' }] }]),
    JSON.stringify([{ results: [{ ...validRow, accessTokenTtl: '300' }] }]),
    JSON.stringify([{ results: [{ ...validRow, disabled: 2 }] }]),
    JSON.stringify([{ results: [{ ...validRow, clientIds: ['alex-cli'] }] }]),
  ]) {
    expect(() => parseOmniResourceList(bad), bad).toThrow('Invalid Wrangler list output');
  }
});
