import { expect, test } from 'vitest';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { enterpriseDomainCommand } from '../scripts/enterprise-domain';
import { cleanupOrphanUsers, cleanupExpiredGoogleChallenges } from '../src/cleanup';
import { DEVICE_CODE_GRANT } from '../src/device-authorization';
import { LINKED_DOMAIN_TTL_MS } from '../src/google';
import { FRESH_SIGN_IN_MS } from '../src/passkeys';
import { LINKED_DOMAIN_VERIFIED_AT_CLAIM, LINKED_VERIFIED_DOMAIN_CLAIM,
  SIGN_IN_METHOD_CLAIM, VERIFIED_DOMAIN_CLAIM } from '../src/sign-in-method';
import { SoftwareAuthenticator } from './authenticator';
import { avatarUploads } from './avatar-fixtures';
import { googleConfig, googleProvider } from './google-provider';
import { admit, authorization, cookie, deliver, expectError, instance, jsonOK, origin, request,
  runtime, setCookie, signup, startWhatsApp, verifier } from './service-harness';

const startPath = '/api/auth/sign-in/social';
const link = '/api/auth/google/link';
const unlink = '/api/auth/google/unlink';
const methods = '/api/id/account/methods';
const callbackPath = '/api/auth/callback/google';
const workit = 'https://workit.automagik.si';
const client = { client_id: 'workit-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
const invitation = '/sign-in#google_error=invitation';
const failed = '/sign-in#google_error=failed';
const workspace = 'northwind.example';
const photoUrl = 'https://lh3.googleusercontent.com/test-avatar';
const db = () => runtime.getD1Database('DB');
const out = (r: { headers: Headers }) => r.headers.get('location');
const users = async () =>
  (await db()).prepare('SELECT count(*) AS n FROM "user"').first<number>('n');
const allow = async () => {
  const command = enterpriseDomainCommand(['--local', 'add', workspace]);
  return (await db()).prepare(command.sql).run();
};
const googleAccountDomain = async (subject = 'google-subject-1') => (await db()).prepare(`SELECT verifiedDomain, domainVerifiedAt
  FROM account WHERE providerId = 'google' AND accountId = ?`).bind(subject).first<{
    verifiedDomain: string | null; domainVerifiedAt: number | null;
  }>();

async function google(whatsapp = false) {
  const provider = await googleProvider();
  const config = { ...googleConfig, GOOGLE_CLIENT_ID: ` ${googleConfig.GOOGLE_CLIENT_ID} ` };
  const mf = await instance(whatsapp, undefined, false, config, undefined, provider.outbound);
  const send: typeof request = (path, body, options) => request(path, body, { ...options, mf });
  async function begin(body = {}, headers?: Record<string, string>, path = startPath) {
    const response = await send(path, body, { headers });
    const stateCookie = response.headers.getSetCookie()
      .find(value => value.startsWith('__Host-automagik-id-google='));
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=300']) {
      expect(stateCookie, await response.clone().text()).toContain(part);
    }
    expect(stateCookie).not.toContain('Domain=');
    return new URL((await jsonOK(response)).url);
  }
  async function complete(url: URL, claims: Record<string, unknown> = {}, badSignature = false) {
    const target = await provider.callback(url, claims, badSignature);
    const result = await send(target.pathname + target.search);
    expect(result.status, await result.clone().text()).toBe(303);
    expect(await result.text()).toBe('');
    expect(result.headers.get('cache-control')).toBe('no-store');
    return result;
  }
  return { mf, provider, send, begin, complete };
}

type GoogleTest = Awaited<ReturnType<typeof google>>;

async function authorize(g: GoogleTest, extra = {}) {
  const response = await g.send(authorization({ ...client, resource: workit, ...extra }));
  const location = out(response) ?? (await response.json() as { url: string }).url;
  return new URL(location, origin);
}

async function exchange(g: GoogleTest, callback: URL) {
  if (callback.pathname === '/consent') {
    const confirmed = await jsonOK(await g.send('/api/auth/oauth2/consent', {
      accept: true, oauth_query: callback.search.slice(1),
    }));
    callback = new URL(confirmed.url);
  }
  expect(callback.origin + callback.pathname, callback.href).toBe(client.redirect_uri);
  expect(callback.searchParams.get('state')).toBe('test-state');
  const code = callback.searchParams.get('code');
  expect(code, callback.href).toBeTruthy();
  return jsonOK(await g.send('/api/auth/oauth2/token', {
    ...client, grant_type: 'authorization_code', code, code_verifier: verifier, resource: workit,
  }, { form: true, cookie: '' }));
}

async function verifiedTokens(g: GoogleTest, issued: { id_token: string; access_token: string }) {
  const jwks = createLocalJWKSet(await jsonOK(await g.send('/api/auth/jwks')));
  const issuer = origin + '/api/auth';
  const id = await jwtVerify(issued.id_token, jwks, { issuer, audience: client.client_id });
  const access = await jwtVerify(issued.access_token, jwks, {
    issuer, audience: workit, typ: 'at+jwt',
  });
  for (const { payload } of [id, access]) {
    expect(payload).not.toHaveProperty('email');
    expect(JSON.stringify(payload)).not.toContain('person@northwind.example');
  }
  return [id.payload, access.payload];
}

async function signInWithPasskey(g: GoogleTest, authenticator: SoftwareAuthenticator) {
  setCookie('');
  const challenge = await jsonOK(await g.send('/api/auth/passkey/generate-authenticate-options'));
  await jsonOK(await g.send('/api/auth/passkey/verify-authentication', {
    response: authenticator.authenticate(challenge, origin),
  }));
}

async function linkWorkspace(g: GoogleTest) {
  await allow();
  const passkey = await signup();
  expect(out(await g.complete(await g.begin({}, undefined, link))))
    .toBe('/account?google=connected');
  return passkey;
}

const codeTokens = async (g: GoogleTest, extra = {}) => verifiedTokens(g, await exchange(g, await authorize(g, extra)));

function expectNoLinkedDomain(payload: object) {
  expect(payload).not.toHaveProperty(LINKED_VERIFIED_DOMAIN_CLAIM);
  expect(payload).not.toHaveProperty(LINKED_DOMAIN_VERIFIED_AT_CLAIM);
}

function expectPasskeyDomain(payload: object, verifiedAt?: number) {
  expect(payload).toMatchObject({ [SIGN_IN_METHOD_CLAIM]: 'passkey', amr: ['webauthn'] });
  expect(payload).not.toHaveProperty(VERIFIED_DOMAIN_CLAIM);
  if (verifiedAt === undefined) expectNoLinkedDomain(payload);
  else expect(payload).toMatchObject({
    [LINKED_VERIFIED_DOMAIN_CLAIM]: workspace,
    [LINKED_DOMAIN_VERIFIED_AT_CLAIM]: Math.floor(verifiedAt / 1000),
  });
}

test('Google auth surface stays closed until both credentials are set', async () => {
  const configs = [
    {}, { GOOGLE_CLIENT_ID: 'test' }, { GOOGLE_CLIENT_SECRET: 'test' },
    { ...googleConfig, GOOGLE_CLIENT_SECRET: '   ',
      WORKSPACE_CONNECTIONS_URL: 'http://apps.example' },
    { ...googleConfig, GOOGLE_CLIENT_ID: '  ',
      WORKSPACE_CONNECTIONS_URL: 'https://user@apps.example' },
  ];
  for (const config of configs) {
    const mf = await instance(false, undefined, false, config as Record<string, string>);
    const paths = [startPath, link, unlink, '/api/auth/google/finish', '/api/auth/google/start'];
    for (const path of paths) {
      expect((await request(path, {}, { mf })).status).toBe(404);
    }
    expect((await request(callbackPath, undefined, { mf })).status).toBe(404);
    expect(await jsonOK(await request('/api/id/config', undefined, { mf }))).toEqual({
      phoneEnabled: false, whatsappEnabled: false, googleEnabled: false,
    });
  }
});

test('Google Workspace admission resumes Workit OAuth and imports a private avatar', async () => {
  const g = await google();
  const database = await db();
  await allow();
  const photo = (await avatarUploads(1))[1];
  g.provider.images.set(photoUrl, () => new Response(new Uint8Array(photo.image)));
  const login = await authorize(g);
  expect(login.pathname).toBe('/sign-in');
  const oauth_query = login.search.slice(1);
  const changed = oauth_query.replace('test-state', 'changed');
  const tampered = await g.send(startPath, { oauth_query: changed });
  expect(tampered.status).toBe(400);
  const started = await g.begin({ oauth_query });
  expect(started.href).not.toContain('workit-cli');
  const result = await g.complete(started, { hd: 'Northwind.Example', picture: photoUrl });
  const resume = new URL(out(result)!, origin);
  expect(resume.pathname).toBe('/consent');
  const issued = await exchange(g, resume);
  const [id, access] = await verifiedTokens(g, issued);
  const local = await jsonOK(await g.send('/api/auth/get-session'));
  expect(local).toMatchObject({
    user: { name: 'Example User' }, session: { signInMethod: 'google' },
  });
  expect(local.user.image).toMatch(/^https:\/\/id\.automagik\.si\/avatars\/[0-9a-f-]{36}$/);
  expect(id).toMatchObject({
    sub: local.user.id, name: 'Example User', picture: local.user.image, nonce: 'test-nonce',
  });
  for (const payload of [id, access]) {
    expect(payload).toMatchObject({
      [SIGN_IN_METHOD_CLAIM]: 'google', [VERIFIED_DOMAIN_CLAIM]: 'northwind.example',
    });
    expect(payload).not.toHaveProperty('amr');
    expectNoLinkedDomain(payload);
  }
  const served = await g.send(new URL(local.user.image).pathname);
  expect(served.headers.get('content-type')).toBe(photo.type);
  expect(Buffer.from(await served.arrayBuffer())).toEqual(photo.expected);
  expect(await database.prepare('SELECT email, emailVerified FROM "user"').first()).toEqual({
    email: expect.stringMatching(/^[a-f\d-]{36}@id\.invalid$/), emailVerified: 0,
  });
  expect(await database.prepare('SELECT * FROM account').first()).toMatchObject({
    accountId: 'google-subject-1', providerId: 'google', userId: local.user.id,
    accessToken: null, refreshToken: null, idToken: null, scope: null,
    accessTokenExpiresAt: null, refreshTokenExpiresAt: null,
  });
  const storedSession = await database.prepare('SELECT signInMethod, verifiedDomain FROM session')
    .first();
  expect(storedSession).toEqual({
    signInMethod: 'google', verifiedDomain: 'northwind.example',
  });
  expect(await database.prepare('SELECT count(*) AS n FROM admission_ticket').first('n')).toBe(0);
  expect(await jsonOK(await g.send(methods))).toEqual({
    hasPasskey: false, passkeyCount: 0, googleLinked: true, verifiedDomain: 'northwind.example',
  });
  const device = await jsonOK(await g.send('/api/auth/device/code', {
    client_id: client.client_id, scope: 'openid profile', resource: workit,
  }, { form: true, headers: { origin } }));
  for (const action of ['claim', 'approve']) {
    const denied = await g.send(`/api/id/device/${action}`, { user_code: device.user_code });
    expect(denied.status).toBe(403);
  }

  const refreshable = await authorize(g, { scope: 'openid profile offline_access' });
  const withRefresh = await exchange(g, refreshable);
  const refreshed = await jsonOK(await g.send('/api/auth/oauth2/token', {
    client_id: client.client_id, grant_type: 'refresh_token',
    refresh_token: withRefresh.refresh_token,
  }, { form: true, cookie: '' }));
  for (const payload of await verifiedTokens(g, refreshed)) {
    for (const claim of [VERIFIED_DOMAIN_CLAIM, SIGN_IN_METHOD_CLAIM, 'amr']) {
      expect(payload).not.toHaveProperty(claim);
    }
  }
});

test.each([
  ['personal Google account', { hd: undefined, email: 'consumer@personal.example' }],
  ['unverified Workspace email', { email_verified: false }],
  ['non-boolean Workspace verification', { email_verified: 'true' }],
  ['unlisted Workspace domain', { hd: 'outsider.example' }],
  ['consumer hosted domain', { hd: 'gmail.com' }],
  ['malformed hosted domain', { hd: 'northwind.example\n' }],
])('Google admission refuses %s without a ticket', async (_label, claims) => {
  const g = await google();
  await allow();
  expect(out(await g.complete(await g.begin(), claims))).toBe(invitation);
  expect(await users()).toBe(0);
});

test('Google resumes a signed create prompt only after creating a new principal', async () => {
  const g = await google();
  await allow();
  const beginCreate = async () => {
    const login = await authorize(g, { prompt: 'create' });
    expect(login.pathname).toBe('/sign-in');
    return g.begin({ oauth_query: login.search.slice(1) });
  };
  const first = await g.complete(await beginCreate());
  await exchange(g, new URL(out(first)!, origin));
  setCookie('');
  const second = await g.complete(await beginCreate());
  const again = new URL(out(second)!, origin);
  expect(again.pathname).toBe('/sign-in');
  expect(again.hash).toBe('#google_error=create');
  expect(again.searchParams.get('prompt')).toBe('create');
  expect(await users()).toBe(1);
});

test('Google checks the domain at callback and lets an existing subject return', async () => {
  const g = await google();
  await allow();
  const started = await g.begin();
  const database = await db();
  const toggle = (command: string) =>
    database.prepare(enterpriseDomainCommand(['--local', command, 'northwind.example']).sql).run();
  await toggle('disable');
  expect(out(await g.complete(started))).toBe(invitation);
  expect(await users()).toBe(0);
  await toggle('add');
  expect(out(await g.complete(await g.begin()))).toBe('/account');
  await toggle('disable');
  setCookie('');
  expect(out(await g.complete(await g.begin(), { hd: undefined }))).toBe('/account');
  expect(await users()).toBe(1);
  expect(await jsonOK(await g.send(methods))).toMatchObject({ verifiedDomain: null });
  await database.prepare('DELETE FROM session').run();
  await database.prepare('UPDATE "user" SET createdAt = ?').bind('2020-01-01T00:00:00.000Z').run();
  expect(await cleanupOrphanUsers(database)).toBe(0);
});

test('Google sign-in consumes an invite once, including across parallel callbacks', async () => {
  const g = await google();
  const headers = await admit();
  const invalidName = 'person@northwind.example';
  const a = await g.begin({}, headers);
  const aCookie = cookie;
  const b = await g.begin({}, headers);
  const bCookie = cookie;
  const [first, second] = await Promise.all([
    g.provider.callback(a, { hd: undefined, name: invalidName }),
    g.provider.callback(b, { hd: undefined, name: invalidName, sub: 'google-subject-2' }),
  ]);
  const targets = await Promise.all([first, second].map((url, index) =>
    g.send(url.pathname + url.search, undefined, { cookie: index ? bCookie : aCookie })));
  expect(targets.map(out).sort()).toEqual(['/account', invitation]);
  expect(await users()).toBe(1);
  expect(await (await db()).prepare('SELECT name FROM "user"').first()).toEqual({
    name: 'Automagik user',
  });
  expect(await (await db()).prepare('SELECT state FROM admission_ticket').first('state'))
    .toBe('used');
  await expectError(await g.send(startPath, {}, { headers }), 403, 'INVITATION_USED');
});

test.each([
  ['issuer', { iss: 'https://issuer.example' }],
  ['audience', { aud: 'other-client' }],
  ['multiple audiences', { aud: [googleConfig.GOOGLE_CLIENT_ID, 'other-client'] }],
  ['authorized party', { azp: 'other-client' }],
  ['expired token', { exp: 1 }],
  ['missing expiry', { exp: undefined }],
  ['nonce', { nonce: 'wrong-nonce' }],
  ['signature', {}],
])('Google callback refuses invalid %s even for an enabled domain', async (kind, claims) => {
  const g = await google();
  await allow();
  expect(out(await g.complete(await g.begin(), claims, kind === 'signature'))).toBe(failed);
  expect(await users()).toBe(0);
});

test('Google callback binds state, browser cookie, PKCE and one-time use', async () => {
  const g = await google();
  await allow();
  const url = await g.begin();
  const originalCookie = cookie;
  const target = await g.provider.callback(url);
  const path = target.pathname + target.search;
  expect(out(await g.send(path, undefined, { cookie: '' }))).toBe(failed);
  const badState = new URL(target);
  badState.searchParams.set('state', 'x'.repeat(43));
  expect(out(await g.send(badState.pathname + badState.search))).toBe(failed);
  expect(g.provider.visited).toEqual([]);
  const database = await db();
  await database.prepare('UPDATE google_challenge SET verifier = ?').bind('z'.repeat(43)).run();
  expect(out(await g.send(path, undefined, { cookie: originalCookie }))).toBe(failed);
  expect(out(await g.send(path, undefined, { cookie: originalCookie }))).toBe(failed);
  expect(g.provider.visited).toEqual(['https://oauth2.googleapis.com/token']);
  expect(await users()).toBe(0);

  const expired = await g.provider.callback(await g.begin());
  await database.prepare('UPDATE google_challenge SET expiresAt = 0').run();
  expect(out(await g.send(expired.pathname + expired.search))).toBe(failed);
  expect(await database.prepare('SELECT 1 FROM google_challenge').first()).not.toBeNull();
  await cleanupExpiredGoogleChallenges(database);
  expect(await database.prepare('SELECT 1 FROM google_challenge').first()).toBeNull();
});

test('Google links explicitly with one owner and rejects cross-origin mutations', async () => {
  const g = await google();
  await allow();
  const passkey = await signup();
  const passkeyCookie = cookie;
  // The browser's passkey session does not implicitly link a new Google identity.
  expect(out(await g.complete(await g.begin()))).toBe('/account');
  const googleUser = await jsonOK(await g.send('/api/auth/get-session'));
  expect(googleUser.user.id).not.toBe(passkey.userId);
  expect(await users()).toBe(2);
  setCookie(passkeyCookie);
  const sameOrigin = { 'sec-fetch-site': 'same-site' };
  for (const path of [startPath, link, unlink]) {
    const foreign = await g.send(path, {}, { headers: { origin: 'https://foreign.example' } });
    expect(foreign.status).toBe(403);
    expect((await g.send(path, {}, { headers: sameOrigin })).status).toBe(403);
  }
  const attempt = await g.begin({}, undefined, link);
  expect(out(await g.complete(attempt))).toBe('/account?google=conflict');
  expect(await jsonOK(await g.send(methods))).toMatchObject({ googleLinked: false });
  const switched = await g.begin({}, undefined, link);
  const proofCookie = cookie.split('; ')
    .find(part => part.startsWith('__Host-automagik-id-google='));
  const wrongSession = await g.provider.callback(switched, { sub: 'google-subject-2' });
  expect(out(await g.send(wrongSession.pathname + wrongSession.search, undefined, {
    cookie: proofCookie,
  }))).toBe('/account?google=failed');
  setCookie(passkeyCookie);
  const linked = await g.begin({}, undefined, link);
  expect(out(await g.complete(linked, { sub: 'google-subject-2' })))
    .toBe('/account?google=connected');
  expect(await jsonOK(await g.send(methods))).toEqual({
    hasPasskey: true, passkeyCount: 1, googleLinked: true, verifiedDomain: null,
    linkedVerifiedDomain: workspace, linkedDomainVerifiedAt: (await googleAccountDomain('google-subject-2'))?.domainVerifiedAt,
  });
  const owner = await (await db()).prepare('SELECT userId FROM account WHERE accountId = ?')
    .bind('google-subject-2').first('userId');
  expect(owner).toBe(passkey.userId);
  expect(await users()).toBe(2);
  await jsonOK(await g.send(unlink, {}));
  expect(await jsonOK(await g.send(methods))).toMatchObject({ googleLinked: false });
});

test('Google link refuses a WhatsApp-only session before it can add a credential', async () => {
  const g = await google(true);
  const started = await startWhatsApp(g.mf);
  expect((await deliver(g.mf, started.code)).status).toBe(200);
  await jsonOK(await g.send('/api/auth/whatsapp/status'));
  expect(await jsonOK(await g.send('/api/auth/get-session')))
    .toMatchObject({ session: { signInMethod: 'whatsapp' } });
  expect(await jsonOK(await g.send(methods))).toMatchObject({
    hasPasskey: false, googleLinked: false,
  });
  await expectError(await g.send(link, {}), 403, 'SESSION_NOT_FRESH');
});

test('Google link refuses a passkey session at the freshness cutoff', async () => {
  const g = await google();
  await signup();
  await (await db()).prepare('UPDATE session SET createdAt = ?')
    .bind(Date.now() - FRESH_SIGN_IN_MS).run();
  await expectError(await g.send(link, {}), 403, 'SESSION_NOT_FRESH');
});

test('Google link callback refuses a session that no longer records passkey proof', async () => {
  const g = await google();
  await signup();
  const pending = await g.begin({}, undefined, link);
  await (await db()).prepare("UPDATE session SET signInMethod = 'whatsapp'").run();
  expect(out(await g.complete(pending))).toBe('/account?google=conflict');
  expect(await jsonOK(await g.send(methods))).toMatchObject({ googleLinked: false });
});

test.each([
  ['stale passkey', 'passkey', FRESH_SIGN_IN_MS],
  ['stale Google', 'google', FRESH_SIGN_IN_MS],
  ['fresh WhatsApp', 'whatsapp', 0],
] as const)('Google unlink refuses a %s session', async (_label, signInMethod, age) => {
  const g = await google();
  await signup();
  const pending = await g.begin({}, undefined, link);
  expect(out(await g.complete(pending))).toBe('/account?google=connected');
  await (await db()).prepare('UPDATE session SET signInMethod = ?, createdAt = ?')
    .bind(signInMethod, Date.now() - age).run();
  await expectError(await g.send(unlink, {}), 403, 'SESSION_NOT_FRESH');
  expect(await jsonOK(await g.send(methods))).toMatchObject({ googleLinked: true });
});

test('Google link and unlink require an authenticated session', async () => {
  const g = await google();
  for (const path of [link, unlink]) {
    expect((await g.send(path, {})).status).toBe(401);
  }
});

test('Google unlink refuses the last sign-in method before first passkey enrollment', async () => {
  const g = await google();
  await allow();
  await g.complete(await g.begin());
  await expectError(await g.send(unlink, {}), 409, 'LAST_SIGN_IN_METHOD');
  const authenticator = new SoftwareAuthenticator();
  const options = await jsonOK(await g.send('/api/auth/passkey/add/generate-register-options'));
  await jsonOK(await g.send('/api/auth/passkey/add/verify-registration', {
    response: authenticator.register(options, origin), createSession: true,
  }));
  expect(await jsonOK(await g.send(methods)))
    .toMatchObject({ googleLinked: true, passkeyCount: 1 });
  expect((await g.send('/api/auth/passkey/add/generate-register-options')).status).toBe(403);
  expect(await jsonOK(await g.send('/api/auth/get-session')))
    .toMatchObject({ session: { signInMethod: 'google' } });
  await jsonOK(await g.send(unlink, {}));
  expect(await jsonOK(await g.send(methods)))
    .toMatchObject({ googleLinked: false, passkeyCount: 1 });
  await expectError(await g.send(link, {}), 403, 'SESSION_NOT_FRESH');
});

test('a linked passkey session cannot carry the previous Google domain', async () => {
  const g = await google();
  const passkey = await signup();
  const database = await db();
  await database.prepare('UPDATE oauthClient SET skipConsent = 1 WHERE clientId = ?')
    .bind(client.client_id).run();
  expect(out(await g.complete(await g.begin({}, undefined, link))))
    .toBe('/account?google=connected');
  setCookie('');
  expect(out(await g.complete(await g.begin()))).toBe('/account');
  const googleSession = await jsonOK(await g.send('/api/auth/get-session'));
  expect(googleSession.user.id).toBe(passkey.userId);
  expect(await jsonOK(await g.send(methods)))
    .toMatchObject({ verifiedDomain: 'northwind.example' });
  const forgery = JSON.stringify({ id_token: {
    [VERIFIED_DOMAIN_CLAIM]: { values: ['outsider.example'] },
    [SIGN_IN_METHOD_CLAIM]: { values: ['passkey'] }, amr: { values: ['webauthn'] },
  } });
  const forgedGoogle = await exchange(g, await authorize(g, { claims: forgery }));
  for (const payload of await verifiedTokens(g, forgedGoogle)) {
    expect(payload).toMatchObject({
      [VERIFIED_DOMAIN_CLAIM]: 'northwind.example', [SIGN_IN_METHOD_CLAIM]: 'google',
    });
    expect(payload).not.toHaveProperty('amr');
    expectNoLinkedDomain(payload);
  }

  await signInWithPasskey(g, passkey.authenticator);
  const passkeySession = await jsonOK(await g.send('/api/auth/get-session'));
  expect(passkeySession.user.id).toBe(passkey.userId);
  // A stale value on a passkey row still cannot authorize Workspace membership.
  await database.prepare('UPDATE session SET verifiedDomain = ? WHERE id = ?')
    .bind('northwind.example', passkeySession.session.id).run();
  const forgedPasskey = await exchange(g, await authorize(g, { claims: forgery }));
  for (const payload of await verifiedTokens(g, forgedPasskey)) {
    expect(payload).toMatchObject({ [SIGN_IN_METHOD_CLAIM]: 'passkey', amr: ['webauthn'] });
    expect(payload).not.toHaveProperty(VERIFIED_DOMAIN_CLAIM);
  }
});

test('a fresh Google link supplies the bounded Workspace claim pair on passkey code exchanges', async () => {
  const g = await google();
  const before = Date.now();
  await linkWorkspace(g);
  const account = await googleAccountDomain();
  expect(account).toMatchObject({ verifiedDomain: workspace, domainVerifiedAt: expect.any(Number) });
  const verifiedAt = account!.domainVerifiedAt!;
  expect(verifiedAt).toBeGreaterThanOrEqual(before);
  expect(verifiedAt).toBeLessThanOrEqual(Date.now());
  expect(await jsonOK(await g.send(methods))).toMatchObject({
    verifiedDomain: null, linkedVerifiedDomain: workspace, linkedDomainVerifiedAt: verifiedAt,
  });
  for (const payload of await codeTokens(g)) expectPasskeyDomain(payload, verifiedAt);
});

test('passkey enrollment after Google sign-in preserves linked proof until it expires or Google clears it', async () => {
  const g = await google();
  await allow();
  expect(out(await g.complete(await g.begin()))).toBe('/account');
  const options = await jsonOK(await g.send('/api/auth/passkey/add/generate-register-options'));
  const authenticator = new SoftwareAuthenticator();
  await jsonOK(await g.send('/api/auth/passkey/add/verify-registration', {
    response: authenticator.register(options, origin), createSession: true,
  }));
  await signInWithPasskey(g, authenticator);
  const initial = await googleAccountDomain();
  expect(initial).toMatchObject({ verifiedDomain: workspace, domainVerifiedAt: expect.any(Number) });
  for (const payload of await codeTokens(g)) expectPasskeyDomain(payload, initial!.domainVerifiedAt!);

  const stale = Date.now() - LINKED_DOMAIN_TTL_MS - 1_000;
  await (await db()).prepare("UPDATE account SET domainVerifiedAt = ? WHERE providerId = 'google'")
    .bind(stale).run();
  for (const payload of await codeTokens(g)) expectPasskeyDomain(payload);
  const passkeyCookie = cookie;
  setCookie('');
  const reverifiedAfter = Date.now();
  expect(out(await g.complete(await g.begin()))).toBe('/account');
  const reverified = await googleAccountDomain();
  expect(reverified).toMatchObject({ verifiedDomain: workspace, domainVerifiedAt: expect.any(Number) });
  expect(reverified!.domainVerifiedAt).toBeGreaterThanOrEqual(reverifiedAfter);
  setCookie(passkeyCookie);
  for (const payload of await codeTokens(g)) expectPasskeyDomain(payload, reverified!.domainVerifiedAt!);

  setCookie('');
  expect(out(await g.complete(await g.begin(), { hd: undefined }))).toBe('/account');
  expect(await googleAccountDomain()).toEqual({ verifiedDomain: null, domainVerifiedAt: null });
  setCookie(passkeyCookie);
  for (const payload of await codeTokens(g)) expectPasskeyDomain(payload);
});

test.each([
  ['the Workspace domain is disabled', async (database: D1Database) => {
    await database.prepare('UPDATE enterprise_domain SET enabled = 0 WHERE domain = ?').bind(workspace).run();
  }],
  ['verification is too far in the future', async (database: D1Database) => {
    await database.prepare("UPDATE account SET domainVerifiedAt = ? WHERE providerId = 'google'")
      .bind(Date.now() + 120_000).run();
  }],
  ['verification time is fractional', async (database: D1Database) => {
    await database.prepare("UPDATE account SET domainVerifiedAt = ? WHERE providerId = 'google'")
      .bind(Date.now() + 0.5).run();
  }],
  ['the stored domain is invalid despite an enabled row', async (database: D1Database) => {
    const invalid = 'invalid_domain.example';
    await database.batch([
      database.prepare('INSERT INTO enterprise_domain (domain, createdAt, updatedAt) VALUES (?, 0, 0)').bind(invalid),
      database.prepare("UPDATE account SET verifiedDomain = ? WHERE providerId = 'google'").bind(invalid),
    ]);
  }],
] as const)('passkey exchanges omit the linked claim pair when %s', async (_condition, invalidate) => {
  const g = await google();
  await linkWorkspace(g);
  await invalidate(await db());
  const accountMethods = await jsonOK(await g.send(methods));
  expect(accountMethods).toMatchObject({ googleLinked: true, verifiedDomain: null });
  expect(accountMethods).not.toHaveProperty('linkedVerifiedDomain');
  expect(accountMethods).not.toHaveProperty('linkedDomainVerifiedAt');
  for (const payload of await codeTokens(g)) expectPasskeyDomain(payload);
});

test('unlinking Google drops the claim pair before a previously authorized code is exchanged', async () => {
  const g = await google();
  await linkWorkspace(g);
  await (await db()).prepare('UPDATE oauthClient SET skipConsent = 1 WHERE clientId = ?')
    .bind(client.client_id).run();
  const code = await authorize(g);
  expect(code.searchParams.has('code')).toBe(true);
  await jsonOK(await g.send(unlink, {}));
  expect(await googleAccountDomain()).toBeNull();
  for (const payload of await verifiedTokens(g, await exchange(g, code))) expectPasskeyDomain(payload);
});

test('a passkey-approved device code carries linked Workspace claims and its refresh omits them', async () => {
  const g = await google();
  await linkWorkspace(g);
  const device = await jsonOK(await g.send('/api/auth/device/code', {
    client_id: client.client_id, scope: 'openid profile offline_access', resource: workit,
  }, { form: true, cookie: '' }));
  for (const action of ['claim', 'approve']) {
    await jsonOK(await g.send(`/api/id/device/${action}`, { user_code: device.user_code }));
  }
  const issued = await jsonOK(await g.send('/api/auth/oauth2/token', {
    client_id: client.client_id, grant_type: DEVICE_CODE_GRANT, device_code: device.device_code,
  }, { form: true, cookie: '' }));
  const account = await googleAccountDomain();
  expect(account?.domainVerifiedAt).toEqual(expect.any(Number));
  for (const payload of await verifiedTokens(g, issued)) expectPasskeyDomain(payload, account!.domainVerifiedAt!);
  const renewed = await jsonOK(await g.send('/api/auth/oauth2/token', {
    client_id: client.client_id, grant_type: 'refresh_token', refresh_token: issued.refresh_token,
  }, { form: true, cookie: '' }));
  for (const payload of await verifiedTokens(g, renewed)) {
    expectNoLinkedDomain(payload);
    for (const claim of [SIGN_IN_METHOD_CLAIM, VERIFIED_DOMAIN_CLAIM, 'amr']) {
      expect(payload).not.toHaveProperty(claim);
    }
  }
});

test('client and resource claim sources cannot supply or override the linked Workspace claim pair', async () => {
  const g = await google();
  await allow();
  await signup();
  const proposed = {
    [LINKED_VERIFIED_DOMAIN_CLAIM]: 'outsider.example', [LINKED_DOMAIN_VERIFIED_AT_CLAIM]: 1234,
  };
  const claims = JSON.stringify({ id_token: Object.fromEntries(
    Object.entries(proposed).map(([key, value]) => [key, { value }]),
  ) });
  await (await db()).prepare('UPDATE oauthResource SET customClaims = ? WHERE identifier = ?')
    .bind(JSON.stringify({ ...proposed, team: 'example' }), workit).run();
  const [id, access] = await codeTokens(g, { claims });
  expect(access).toMatchObject({ team: 'example' });
  for (const payload of [id, access]) expectPasskeyDomain(payload);

  expect(out(await g.complete(await g.begin({}, undefined, link)))).toBe('/account?google=connected');
  const account = await googleAccountDomain();
  expect(account?.domainVerifiedAt).toEqual(expect.any(Number));
  for (const payload of await codeTokens(g, { claims })) expectPasskeyDomain(payload, account!.domainVerifiedAt!);
});

test('Google avatar import refuses other hosts, redirects and oversized streams', async () => {
  const g = await google();
  const to = 'https://photos.example/redirect-destination';
  const redirected = 'https://lh3.googleusercontent.com/redirect';
  const oversized = 'https://lh3.googleusercontent.com/oversized';
  g.provider.images.set(redirected, () => Response.redirect(to, 302));
  g.provider.images.set(oversized, () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(256 * 1024));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  })));
  await allow();
  for (const [index, picture] of [to, redirected, oversized].entries()) {
    const response = await g.complete(await g.begin(), { sub: 'google-photo-' + index, picture });
    expect(out(response)).toBe('/account');
    expect((await jsonOK(await g.send('/api/auth/get-session'))).user.image).toBeNull();
  }
  expect(g.provider.visited).not.toContain(to);
  expect(g.provider.visited).toContain(redirected);
  expect(g.provider.visited).toContain(oversized);
  expect(await (await db()).prepare('SELECT count(*) AS n FROM user_avatar').first('n')).toBe(0);
});

test('enterprise domain commands sort, disable, and re-enable runtime rows', async () => {
  const database = await db();
  const cmd = (args: string[]) => database.prepare(enterpriseDomainCommand(args).sql);
  await cmd(['--local', 'add', 'northwind.example']).run();
  await cmd(['--remote', 'add', 'acme.example']).run();
  await cmd(['--local', 'disable', 'northwind.example']).run();
  const list = cmd(['--local', 'list']);
  expect((await list.all()).results).toEqual([
    { domain: 'acme.example', enabled: 1,
      createdAt: expect.any(Number), updatedAt: expect.any(Number) },
    { domain: 'northwind.example', enabled: 0,
      createdAt: expect.any(Number), updatedAt: expect.any(Number) },
  ]);
  await cmd(['--local', 'add', 'northwind.example']).run();
  expect((await list.all()).results[1].enabled).toBe(1);
});

test('enterprise domain command rejects consumer domains, invalid DNS and extra args', () => {
  for (const domain of ['gmail.com', 'googlemail.com', '@gmail.com', '-bad.example',
    'Northwind.Example',
    'one..example', 'northwind.example.', 'northwind.example\n', 'https://northwind.example',
    "northwind.example';SELECT 1;--", 'x'.repeat(64) + '.example']) {
    expect(() => enterpriseDomainCommand(['--local', 'add', domain])).toThrow();
    expect(() => enterpriseDomainCommand(['--remote', 'disable', domain])).toThrow();
  }
  for (const args of [[], ['list'], ['--remote', 'list', 'extra'], ['--local', 'add']]) {
    expect(() => enterpriseDomainCommand(args)).toThrow();
  }
});
