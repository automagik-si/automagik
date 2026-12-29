import { expect, test } from 'vitest';
import { randomBytes } from 'node:crypto';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import clients from '../clients.json';
import {
  cimdResources, identityResources, localDeviceResources, localDeviceScopes, managedResources, oauthResourceOptions,
  productResources, workitScopes,
} from '../src/oauth-resources';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { clientSeedSQL, type ClientSeedOverrides } from '../scripts/client-seed';
import { desktop, digest, issuer, jsonOK, origin, p1aWorker, verifier, type Tokens, type WorkerResponse } from './brain-p1a';

// Workit: a reviewed native CLI (RFC 8252 loopback with PKCE S256, or the RFC 8628 device grant)
// and a confidential MCP server, both linked to the RFC 8707 resource https://workit.automagik.si
// and the only clients registered for the workit:read and workit:write scopes.
const id = p1aWorker();
const workit = 'https://workit.automagik.si';
const llm = 'https://llm.automagik.si';
const workitCli = { client_id: 'workit-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const alex = { client_id: 'alex-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const mcpCallback = 'https://workit.example.com/oauth/callback';
const workitMcp = { client_id: 'workit-mcp', redirect_uri: mcpCallback };
const identity = 'openid profile offline_access';
const all = `${identity} workit:read workit:write`;
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const userInfo = issuer + '/oauth2/userinfo';
type DeviceCodes = { device_code: string; user_code: string; verification_uri_complete: string; expires_in: number; interval: number };

async function oauthError(response: WorkerResponse, status: number, error: string) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect(JSON.parse(body).error, body).toBe(error);
}
// Where an authorization request ends: the client's callback, or the service's own error page.
const authorized = async (params: Record<string, string>) => id.redirect(await id.authorize(params));
const deviceCode = (fields: Record<string, string> = {}) => id.request('/api/auth/device/code', {
  session: false, form: { client_id: workitCli.client_id, scope: all, resource: workit, ...fields },
});
const token = (form: Record<string, string>, headers?: Record<string, string>) =>
  id.request('/api/auth/oauth2/token', { session: false, form, headers });
const refresh = (refreshToken: string, fields: Record<string, string> = {}, headers?: Record<string, string>) =>
  token({ grant_type: 'refresh_token', client_id: workitCli.client_id, refresh_token: refreshToken, ...fields }, headers);
const decide = (action: 'claim' | 'approve', userCode: string) =>
  id.request(`/api/id/device/${action}`, { json: { user_code: userCode } });
const links = async (resource: string) => (await (await id.db()).prepare(
  'SELECT clientId FROM oauthClientResource WHERE resourceId = ? ORDER BY clientId').bind(resource).all()).results;
async function seed(overrides: ClientSeedOverrides = {}) {
  const db = await id.db();
  const statements = clientSeedSQL(digest('re-seed'), overrides).split(';').filter(sql => sql.trim());
  await db.batch(statements.map(sql => db.prepare(sql)));
}
/** Enables the confidential Workit MCP as its operator does, and returns its new secret. */
async function enableMcp() {
  const secret = randomBytes(32).toString('base64url');
  await seed({ 'workit-mcp': { redirectUris: [mcpCallback], secretHash: digest(secret), disabled: false } });
  return secret;
}
/** Where a Workit MCP authorization request with no PKCE at all ends. */
const mcpWithoutPkce = async (fields: Record<string, string>) => id.redirect(await id.request(
  '/api/auth/oauth2/authorize?' + new URLSearchParams({ ...workitMcp, response_type: 'code', state: 'test-state', ...fields })));
const count = async (sql: string, ...values: string[]) =>
  (await id.db()).prepare(`SELECT count(*) AS n FROM ${sql}`).bind(...values).first<number>('n');
/** The authorization codes issued and not yet redeemed, for one client or for all. */
const issuedCodes = (clientId = '%') => count(
  `verification WHERE json_extract(value, '$.type') = 'authorization_code' AND json_extract(value, '$.query.client_id') LIKE ?`, clientId);

/** A Workit access token: a five-minute EdDSA at+jwt for the resource, naming the client that got it. */
async function expectWorkitAccess(accessToken: string, { clientId = workitCli.client_id, scope = all, passkey = true } = {}) {
  expect(decodeProtectedHeader(accessToken)).toMatchObject({ alg: 'EdDSA', typ: 'at+jwt' });
  const { payload } = await jwtVerify(accessToken, await id.jwks(), {
    issuer, audience: workit, typ: 'at+jwt', algorithms: ['EdDSA'],
  });
  // With `openid` the provider also names its own UserInfo endpoint; without it, the resource alone.
  expect(payload.aud).toEqual(scope.split(' ').includes('openid') ? [workit, userInfo] : workit);
  expect(payload.azp).toBe(clientId);
  expect(payload.client_id).toBe(clientId);
  expect(payload.scope).toBe(scope);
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
async function expectIdToken(idToken: string, clientId: string, passkey: boolean) {
  expect(decodeProtectedHeader(idToken).alg).toBe('EdDSA');
  const { payload } = await jwtVerify(idToken, await id.jwks(), { issuer, audience: clientId, algorithms: ['EdDSA'] });
  if (passkey) expect(payload).toMatchObject({ amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey' });
  else {
    expect(payload).not.toHaveProperty('amr');
    expect(payload).not.toHaveProperty(SIGN_IN_METHOD_CLAIM);
  }
  return payload;
}

test('the seed installs Workit CLI and the Workit resource, linked to the two reviewed Workit clients only', async () => {
  const db = await id.db();
  const client = (clientId: string) => db.prepare(`SELECT id, name, applicationType, tokenEndpointAuthMethod, redirectUris,
    scopes, grantTypes, responseTypes, requirePKCE, skipConsent, disabled, clientSecret FROM oauthClient WHERE clientId = ?`)
    .bind(clientId).first();
  expect(await client('workit-cli')).toEqual({
    id: 'seed:workit-cli', name: 'Workit CLI', applicationType: 'native', tokenEndpointAuthMethod: 'none',
    redirectUris: JSON.stringify(['http://127.0.0.1:49152/callback']), scopes: JSON.stringify(all.split(' ')),
    grantTypes: JSON.stringify(['authorization_code', deviceGrant, 'refresh_token']),
    responseTypes: JSON.stringify(['code']), requirePKCE: 1, skipConsent: 0, disabled: 0, clientSecret: null,
  });
  expect(await db.prepare('SELECT id, identifier, name, accessTokenTtl, allowedScopes, disabled FROM oauthResource WHERE identifier = ?')
    .bind(workit).first()).toEqual({
    id: `seed:${workit}`, identifier: workit, name: 'Workit MCP', accessTokenTtl: 300,
    allowedScopes: JSON.stringify(all.split(' ')), disabled: 0,
  });
  expect(await links(workit)).toEqual([{ clientId: 'workit-cli' }, { clientId: 'workit-mcp' }]);
  for (const clientId of ['workit-cli', 'workit-mcp']) {
    expect((await db.prepare('SELECT resourceId FROM oauthClientResource WHERE clientId = ?').bind(clientId).all()).results, clientId)
      .toEqual([{ resourceId: workit }]);
  }

  // The reviewed lists themselves: the gateway stays identity-only, and Workit is the one product resource.
  expect(workitScopes).toEqual(['workit:read', 'workit:write']);
  expect(oauthResourceOptions.scopes).toEqual(expect.arrayContaining(workitScopes));
  expect(identityResources.map(({ identifier }) => identifier)).toEqual([llm]);
  expect(productResources).toEqual([{
    identifier: workit, name: 'Workit MCP', accessTokenTtl: 300, scopes: all.split(' '), clientIds: ['workit-cli', 'workit-mcp'],
  }]);
  expect(managedResources).toEqual([...identityResources, ...productResources]);
  // No other reviewed client is registered for a Workit scope, and no other resource allows one.
  expect(clients.filter(entry => entry.scopes?.some(scope => workitScopes.includes(scope))).map(entry => entry.clientId))
    .toEqual(['workit-cli', 'workit-mcp']);
  expect(localDeviceScopes.filter(scope => workitScopes.includes(scope))).toEqual([]);
  const others = await db.prepare('SELECT identifier, allowedScopes FROM oauthResource WHERE identifier <> ?').bind(workit)
    .all<{ identifier: string; allowedScopes: string }>();
  expect(others.results.length).toBe(localDeviceResources.length + identityResources.length + cimdResources.length);
  for (const { identifier, allowedScopes } of others.results) {
    expect(JSON.parse(allowedScopes).filter((scope: string) => scope.startsWith('workit:')), identifier).toEqual([]);
  }
});

test('Workit CLI loopback PKCE on any port: a five-minute passkey at+jwt for Workit, an ID token and a rotated refresh', async () => {
  await id.signup();
  const code = await id.code({ ...workitCli, scope: all, resource: workit });
  const tokens = await jsonOK<Tokens>(await id.exchange(code, { ...workitCli, resource: workit }));
  expect(tokens.expires_in).toBe(300);
  expect(tokens.scope).toBe(all);
  const access = await expectWorkitAccess(tokens.access_token);
  const idToken = await expectIdToken(tokens.id_token!, workitCli.client_id, true);
  expect(idToken.sub).toBe(access.sub);
  expect(tokens.refresh_token).toBeTruthy();

  const renewed = await jsonOK<Tokens>(await refresh(tokens.refresh_token!, { resource: workit }));
  expect(renewed.expires_in).toBe(300);
  expect(renewed.refresh_token).toBeTruthy();
  expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
  // A refresh proves no new sign-in: no WebAuthn claim on either token.
  expect((await expectWorkitAccess(renewed.access_token, { passkey: false })).sub).toBe(access.sub);
  await expectIdToken(renewed.id_token!, workitCli.client_id, false);
  // The rotated token is spent.
  await oauthError(await refresh(tokens.refresh_token!), 400, 'invalid_grant');
});

test('Workit CLI without openid: the access token names Workit alone, and there is no ID token', async () => {
  await id.signup();
  const scope = 'offline_access workit:read workit:write';
  const code = await id.code({ ...workitCli, scope, resource: workit });
  const tokens = await jsonOK<Tokens>(await id.exchange(code, { ...workitCli, resource: workit }));
  expect(tokens.expires_in).toBe(300);
  expect(tokens).not.toHaveProperty('id_token');
  const access = await expectWorkitAccess(tokens.access_token, { scope });
  expect(access.aud).toBe(workit);
  const renewed = await jsonOK<Tokens>(await refresh(tokens.refresh_token!, { resource: workit }));
  expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
  expect((await expectWorkitAccess(renewed.access_token, { scope, passkey: false })).aud).toBe(workit);

  // A narrower grant carries only what was asked for.
  const readOnly = 'workit:read';
  const narrow = await jsonOK<Tokens>(await id.exchange(
    await id.code({ ...workitCli, scope: readOnly, resource: workit }), { ...workitCli, resource: workit }));
  expect(narrow).not.toHaveProperty('refresh_token');
  expect((await expectWorkitAccess(narrow.access_token, { scope: readOnly })).scope).toBe(readOnly);
});

test('Workit CLI is refused a localhost redirect on a changing port, the LLM gateway and the Brain resources', async () => {
  await id.signup();
  // RFC 8252's changing-port exception is for the 127.0.0.1 literal, never a DNS name or another path.
  for (const uri of ['http://localhost:54321/callback', 'http://localhost:49152/callback',
    'http://127.0.0.1:54321/unregistered', 'https://workit.automagik.si/callback']) {
    const response = await id.authorize({ ...workitCli, scope: all, resource: workit, redirect_uri: uri });
    expect(response.headers.get('location'), uri).toBeNull();
    const refused = await id.redirect(response);
    expect(refused.origin, uri).toBe(origin);
    expect(refused.searchParams.has('error'), uri).toBe(true);
    expect(refused.searchParams.has('code'), uri).toBe(false);
  }
  for (const resource of [llm, ...localDeviceResources.map(({ identifier }) => identifier), 'https://workit.automagik.si/mcp']) {
    const refused = await authorized({ ...workitCli, scope: all, resource });
    expect(refused.searchParams.get('error'), resource).toBe('invalid_target');
    expect(refused.searchParams.has('code'), resource).toBe(false);
    await oauthError(await deviceCode({ resource }), 400, 'invalid_target');
  }
  // A code bound to Workit is not redeemed for the gateway, and its refresh token does not reach it.
  const code = await id.code({ ...workitCli, scope: all, resource: workit });
  await oauthError(await id.exchange(code, { ...workitCli, resource: llm }), 400, 'invalid_target');
  const tokens = await jsonOK<Tokens>(await id.exchange(
    await id.code({ ...workitCli, scope: all, resource: workit }), { ...workitCli, resource: workit }));
  await oauthError(await refresh(tokens.refresh_token!, { resource: llm }), 400, 'invalid_target');
  // Workit CLI is registered for no Brain scope.
  const brainScope = await authorized({ ...workitCli, scope: 'openid brain:interactive', resource: workit });
  expect(brainScope.searchParams.get('error')).toBe('invalid_scope');
  await oauthError(await deviceCode({ scope: 'openid brain:agent' }), 400, 'invalid_scope');
});

test('Workit CLI device grant: the review names Workit CLI and Workit MCP, then a passkey at+jwt and a rotated refresh', async () => {
  const db = await id.db();
  const codes = await jsonOK<DeviceCodes>(await deviceCode());
  expect(codes.verification_uri_complete).toBe(`${origin}/device?user_code=${codes.user_code}`);
  expect([codes.expires_in, codes.interval]).toEqual([600, 5]);
  const poll = async () => {
    await db.prepare('UPDATE deviceCode SET lastPolledAt = NULL WHERE deviceCode = ?').bind(codes.device_code).run();
    return token({ grant_type: deviceGrant, client_id: workitCli.client_id, device_code: codes.device_code });
  };
  await oauthError(await poll(), 400, 'authorization_pending');

  await id.signup();
  const session = (await db.prepare('SELECT id, userId FROM session ORDER BY createdAt DESC LIMIT 1')
    .first<{ id: string; userId: string }>())!;
  expect(await jsonOK(await decide('claim', codes.user_code))).toEqual({
    user_code: codes.user_code,
    account: { name: await db.prepare('SELECT name FROM "user" WHERE id = ?').bind(session.userId).first<string>('name') },
    client_id: 'workit-cli', client_name: 'Workit CLI', scope: all,
    resource: workit, resource_names: ['Workit MCP'],
  });
  await oauthError(await poll(), 400, 'authorization_pending');
  expect(await jsonOK(await decide('approve', codes.user_code))).toEqual({ success: true });
  // Another client cannot redeem the approved code: not one registered for the grant, nor any other.
  await oauthError(await token({ grant_type: deviceGrant, client_id: alex.client_id, device_code: codes.device_code }),
    400, 'invalid_grant');
  await oauthError(await token({ grant_type: deviceGrant, client_id: desktop.client_id, device_code: codes.device_code }),
    400, 'unauthorized_client');

  const tokens = await jsonOK<Tokens>(await poll());
  expect(tokens.expires_in).toBe(300);
  expect(tokens.scope).toBe(all);
  const access = await expectWorkitAccess(tokens.access_token);
  expect(access.sub).toBe(session.userId);
  expect(tokens).not.toHaveProperty('grant_id');
  expect(access).not.toHaveProperty('grant_id');
  expect((await expectIdToken(tokens.id_token!, workitCli.client_id, true)).sub).toBe(session.userId);
  await oauthError(await poll(), 400, 'invalid_grant');

  const renewed = await jsonOK<Tokens>(await refresh(tokens.refresh_token!));
  expect(renewed.refresh_token).toBeTruthy();
  expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
  expect((await expectWorkitAccess(renewed.access_token, { passkey: false })).sub).toBe(session.userId);
  await oauthError(await refresh(tokens.refresh_token!), 400, 'invalid_grant');
});

test('cross-client isolation: Alex CLI and the desktop app get neither the Workit resource nor a Workit scope', async () => {
  const db = await id.db();
  await id.signup();
  for (const client of [alex, desktop]) {
    const label = client.client_id;
    const target = await authorized({ ...client, scope: 'openid profile', resource: workit });
    expect(target.searchParams.get('error'), label).toBe('invalid_target');
    expect(target.searchParams.has('code'), label).toBe(false);
    for (const scope of workitScopes) {
      const refused = await authorized({ ...client, scope: `openid ${scope}` });
      expect(refused.searchParams.get('error'), `${label} ${scope}`).toBe('invalid_scope');
      expect(refused.searchParams.has('code'), `${label} ${scope}`).toBe(false);
    }
  }
  // Alex CLI's own grants do not reach Workit either: by device code, by code exchange or by refresh.
  await oauthError(await deviceCode({ client_id: alex.client_id, scope: identity }), 400, 'invalid_target');
  for (const scope of workitScopes) {
    await oauthError(await deviceCode({ client_id: alex.client_id, scope: `openid ${scope}`, resource: llm }), 400, 'invalid_scope');
  }
  const alexCode = await id.code({ ...alex, scope: identity, resource: llm });
  await oauthError(await id.exchange(alexCode, { ...alex, resource: workit }), 400, 'invalid_target');
  const alexTokens = await jsonOK<Tokens>(await id.exchange(
    await id.code({ ...alex, scope: identity, resource: llm }), { ...alex, resource: llm }));
  await oauthError(await refresh(alexTokens.refresh_token!, { client_id: alex.client_id, resource: workit }), 400, 'invalid_target');
  // A Workit code is its own client's: Alex CLI cannot redeem it.
  const workitCode = await id.code({ ...workitCli, scope: all, resource: workit });
  await oauthError(await id.exchange(workitCode, { ...alex, resource: workit }), 400, 'invalid_grant');
  await oauthError(await id.exchange(workitCode, alex), 400, 'invalid_grant');
  // Nor the other way round: an Alex CLI code is not Workit CLI's to redeem.
  const foreignCode = await id.code({ ...alex, scope: identity, resource: llm });
  await oauthError(await id.exchange(foreignCode, { ...workitCli, resource: llm }), 400, 'invalid_grant');
  await oauthError(await id.exchange(foreignCode, workitCli), 400, 'invalid_grant');

  // Stray links, added by hand or by an older seed, open the resource until the next seed removes them.
  await db.prepare(`INSERT INTO oauthClientResource (id, clientId, resourceId)
    VALUES ('stray-alex', 'alex-cli', ?1), ('stray-desktop', 'automagik-desktop', ?1), ('seed:brain-cli:${workit}', 'brain-cli', ?1)`)
    .bind(workit).run();
  const stray = await authorized({ ...desktop, scope: 'openid profile', resource: workit });
  expect(stray.searchParams.get('error')).toBeNull();
  const otherLinks = async () => (await db.prepare('SELECT id, clientId, resourceId FROM oauthClientResource WHERE resourceId <> ? ORDER BY id')
    .bind(workit).all()).results;
  const before = await otherLinks();
  await seed();
  expect(await links(workit)).toEqual([{ clientId: 'workit-cli' }, { clientId: 'workit-mcp' }]);
  expect(await otherLinks()).toEqual(before);
  for (const client of [alex, desktop]) {
    const refused = await authorized({ ...client, scope: 'openid profile', resource: workit });
    expect(refused.searchParams.get('error'), client.client_id).toBe('invalid_target');
  }
  // Seeding again changes nothing, and Workit CLI still signs in.
  const allLinks = async () => (await db.prepare('SELECT * FROM oauthClientResource ORDER BY id').all()).results;
  const settled = await allLinks();
  await seed();
  expect(await allLinks()).toEqual(settled);
  const tokens = await jsonOK<Tokens>(await id.exchange(
    await id.code({ ...workitCli, scope: all, resource: workit }), { ...workitCli, resource: workit }));
  await expectWorkitAccess(tokens.access_token);
});

test('Workit MCP stays disabled in the untouched seed', async () => {
  const db = await id.db();
  expect(await db.prepare(`SELECT id, name, applicationType, tokenEndpointAuthMethod, redirectUris, scopes, grantTypes,
    responseTypes, requirePKCE, skipConsent, disabled, clientSecret FROM oauthClient WHERE clientId = 'workit-mcp'`).first())
    .toEqual({
      id: 'seed:workit-mcp', name: 'Workit MCP', applicationType: 'web', tokenEndpointAuthMethod: 'client_secret_basic',
      redirectUris: '[]', scopes: JSON.stringify(all.split(' ')), grantTypes: JSON.stringify(['authorization_code', 'refresh_token']),
      responseTypes: JSON.stringify(['code']), requirePKCE: 1, skipConsent: 0, disabled: 1, clientSecret: null,
    });
  await id.signup();
  const response = await id.authorize({ ...workitMcp, scope: all, resource: workit });
  expect(response.headers.get('location')).toBeNull();
  const refused = await id.redirect(response);
  expect(refused.origin).toBe(origin);
  expect(refused.searchParams.has('error')).toBe(true);
  expect(refused.searchParams.has('code')).toBe(false);
  // It is a web client: it gets no device code, enabled or not.
  await oauthError(await deviceCode({ client_id: 'workit-mcp' }), 400, 'invalid_client');
});

test('Workit MCP, enabled by its seed overrides, completes client_secret_basic with S256 PKCE and refuses a request without PKCE', async () => {
  const db = await id.db();
  const secret = await enableMcp();
  expect(await db.prepare(`SELECT tokenEndpointAuthMethod, redirectUris, requirePKCE, skipConsent, disabled, clientSecret
    FROM oauthClient WHERE clientId = 'workit-mcp'`).first()).toEqual({
    tokenEndpointAuthMethod: 'client_secret_basic', redirectUris: JSON.stringify([mcpCallback]), requirePKCE: 1,
    skipConsent: 0, disabled: 0, clientSecret: digest(secret),
  });
  expect(await links(workit)).toEqual([{ clientId: 'workit-cli' }, { clientId: 'workit-mcp' }]);
  const basic = (value: string) => ({ authorization: 'Basic ' + Buffer.from(`workit-mcp:${value}`).toString('base64') });
  const exchange = (code: string, fields: Record<string, string> = {}, headers: Record<string, string> = basic(secret)) =>
    token({ grant_type: 'authorization_code', ...workitMcp, code, code_verifier: verifier, ...fields }, headers);
  await id.signup();

  // No PKCE at all, with or without the resource: no code.
  const unprotected: Record<string, string>[] = [{ scope: identity }, { scope: all, resource: workit }];
  for (const fields of unprotected) {
    const missing = await mcpWithoutPkce(fields);
    expect(missing.searchParams.get('error'), fields.scope).toBe('invalid_request');
    expect(missing.searchParams.get('error_description'), fields.scope).toContain('pkce');
    expect(missing.searchParams.has('code'), fields.scope).toBe(false);
  }
  // Nor with the plain method, an empty challenge, or a challenge with no method named.
  const weak: Record<string, string>[] = [{ code_challenge_method: 'plain' }, { code_challenge: '', code_challenge_method: '' }];
  for (const pkce of weak) {
    const refused = await authorized({ ...workitMcp, scope: all, resource: workit, ...pkce });
    expect(refused.searchParams.has('error'), JSON.stringify(pkce)).toBe(true);
    expect(refused.searchParams.has('code'), JSON.stringify(pkce)).toBe(false);
  }
  // Only the reviewed HTTPS callback, and never a loopback one.
  for (const uri of ['https://workit.example.com/other', 'http://127.0.0.1:54321/callback']) {
    const response = await id.authorize({ ...workitMcp, scope: identity, redirect_uri: uri });
    expect(response.headers.get('location'), uri).toBeNull();
    expect((await id.redirect(response)).searchParams.has('code'), uri).toBe(false);
  }

  // OIDC only: an ID token for the client, an opaque access token for UserInfo, a rotated refresh.
  const oidcCode = await id.code({ ...workitMcp, scope: identity });
  // The secret is required, in the Basic header only.
  await oauthError(await exchange(oidcCode, {}, {}), 400, 'invalid_client');
  await oauthError(await exchange(oidcCode, {}, basic(randomBytes(32).toString('base64url'))), 401, 'invalid_client');
  await oauthError(await exchange(oidcCode, { code_verifier: randomBytes(48).toString('base64url') }), 400, 'invalid_grant');
  const oidc = await jsonOK<Tokens>(await exchange(await id.code({ ...workitMcp, scope: identity })));
  expect(oidc.scope).toBe(identity);
  expect(oidc.access_token.split('.')).not.toHaveLength(3);
  const idToken = await expectIdToken(oidc.id_token!, 'workit-mcp', true);
  const profile = await jsonOK<{ sub: string }>(await id.request('/api/auth/oauth2/userinfo', {
    session: false, headers: { authorization: 'Bearer ' + oidc.access_token },
  }));
  expect(profile.sub).toBe(idToken.sub);
  const oidcRenewed = await jsonOK<Tokens>(await refresh(oidc.refresh_token!, { client_id: 'workit-mcp' }, basic(secret)));
  expect(oidcRenewed.refresh_token).not.toBe(oidc.refresh_token);
  await expectIdToken(oidcRenewed.id_token!, 'workit-mcp', false);
  // A grant made without the resource never gains it.
  await oauthError(await refresh(oidcRenewed.refresh_token!, { client_id: 'workit-mcp', resource: workit }, basic(secret)),
    400, 'invalid_target');

  // With the Workit resource: the same five-minute at+jwt, naming Workit MCP.
  const tokens = await jsonOK<Tokens>(await exchange(
    await id.code({ ...workitMcp, scope: all, resource: workit }), { resource: workit }));
  expect(tokens.expires_in).toBe(300);
  const access = await expectWorkitAccess(tokens.access_token, { clientId: 'workit-mcp' });
  expect(access.sub).toBe(idToken.sub);
  await expectIdToken(tokens.id_token!, 'workit-mcp', true);
  // A refresh needs the secret too, and rotates.
  await oauthError(await refresh(tokens.refresh_token!, { client_id: 'workit-mcp', resource: workit }), 400, 'invalid_client');
  const renewed = await jsonOK<Tokens>(await refresh(tokens.refresh_token!, { client_id: 'workit-mcp', resource: workit }, basic(secret)));
  expect(renewed.refresh_token).not.toBe(tokens.refresh_token);
  await expectWorkitAccess(renewed.access_token, { clientId: 'workit-mcp', passkey: false });
  // Still no gateway, no Brain resource and no device code for it.
  for (const resource of [llm, localDeviceResources[0].identifier]) {
    const refused = await authorized({ ...workitMcp, scope: identity, resource });
    expect(refused.searchParams.get('error'), resource).toBe('invalid_target');
  }
  await oauthError(await deviceCode({ client_id: 'workit-mcp' }), 400, 'invalid_client');
});

test('Workit MCP requirePKCE refuses a request without PKCE at runtime, with no offline_access or with an OIDC nonce', async () => {
  await enableMcp();
  await id.signup();
  // The provider refuses offline_access without PKCE or an OIDC nonce for every client, whatever its
  // requirePKCE. These requests pass that rule, so the client's own requirePKCE is what refuses them.
  const unprotected: Record<string, string>[] = [
    { scope: 'openid workit:read', resource: workit }, { scope: 'openid' }, { scope: 'workit:read workit:write', resource: workit },
    { scope: all, resource: workit, nonce: 'test-nonce' },
  ];
  for (const fields of unprotected) {
    const label = JSON.stringify(fields);
    const refused = await mcpWithoutPkce(fields);
    expect(refused.origin + refused.pathname, label).toBe(mcpCallback);
    expect(refused.searchParams.get('error'), label).toBe('invalid_request');
    expect(refused.searchParams.get('error_description'), label).toBe('pkce is required for this client');
    expect(refused.searchParams.get('state'), label).toBe('test-state');
    expect(refused.searchParams.has('code'), label).toBe(false);
  }
  // With offline_access and no nonce, the provider's own rule answers first.
  const offline = await mcpWithoutPkce({ scope: all, resource: workit });
  expect(offline.searchParams.get('error')).toBe('invalid_request');
  expect(offline.searchParams.get('error_description')).toBe('pkce or OIDC nonce is required when requesting offline_access scope');
  // None of them reached consent, and none left a code behind.
  expect(await count('oauthConsent')).toBe(0);
  expect(await issuedCodes()).toBe(0);
});

test('first-time consent: Workit CLI and Workit MCP stop at /consent with no authorization code until the account approves', async () => {
  const secret = await enableMcp();
  await id.signup();
  const clients: { client: typeof workitMcp; headers?: Record<string, string> }[] = [
    { client: workitCli },
    { client: workitMcp, headers: { authorization: 'Basic ' + Buffer.from(`workit-mcp:${secret}`).toString('base64') } },
  ];
  for (const { client, headers } of clients) {
    const label = client.client_id;
    const consents = () => count('oauthConsent WHERE clientId = ?', label);
    // Asked twice: an unanswered request leaves nothing behind that a second one could use.
    let consent!: URL;
    for (let attempt = 0; attempt < 2; attempt++) {
      consent = await authorized({ ...client, scope: all, resource: workit });
      expect(consent.origin, label).toBe(origin);
      expect(consent.pathname, label).toBe('/consent');
      expect(consent.searchParams.get('client_id'), label).toBe(label);
      expect(consent.searchParams.get('scope'), label).toBe(all);
      expect(consent.searchParams.has('code'), label).toBe(false);
      expect(consent.searchParams.has('error'), label).toBe(false);
      expect(await consents(), label).toBe(0);
      expect(await issuedCodes(label), label).toBe(0);
    }
    // Only the account's approval issues the code, to the client's own callback.
    const approved = await id.redirect(await id.request('/api/auth/oauth2/consent', {
      json: { accept: true, oauth_query: consent.search.slice(1) },
    }));
    expect(approved.origin + approved.pathname, label).toBe(client.redirect_uri);
    expect(approved.searchParams.get('state'), label).toBe('test-state');
    const code = approved.searchParams.get('code')!;
    expect(code, label).toBeTruthy();
    expect(await consents(), label).toBe(1);
    expect(await issuedCodes(label), label).toBe(1);
    const tokens = await jsonOK<Tokens>(await token(
      { grant_type: 'authorization_code', ...client, code, code_verifier: verifier, resource: workit }, headers));
    await expectWorkitAccess(tokens.access_token, { clientId: label });
  }
});

test('the signed-in page names Workit CLI, and never the confidential Workit MCP', async () => {
  const named = await id.request('/api/id/app?client_id=workit-cli', { session: false });
  expect(named.status).toBe(200);
  expect(await named.json()).toEqual({ client_id: 'workit-cli', client_name: 'Workit CLI' });
  for (const app of ['workit-mcp', 'Workit CLI', 'Workit MCP', 'workit']) {
    const response = await id.request('/api/id/app?' + new URLSearchParams({ client_id: app }), { session: false });
    expect(response.status, app).toBe(404);
    expect(await response.text(), app).toBe('Not found');
  }
  // Enabling the confidential client does not make it a native app the page may name.
  await seed({ 'workit-mcp': { redirectUris: [mcpCallback], secretHash: digest('enabled'), disabled: false } });
  expect((await id.request('/api/id/app?client_id=workit-mcp', { session: false })).status).toBe(404);
});
