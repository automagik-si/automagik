import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { unstable_splitSqlQuery } from 'wrangler';
import { SoftwareAuthenticator } from './authenticator';
import { localResource, remoteResource } from './p0/store';
import { stockOrigin, stockIssuer, stockScope } from './p0/stock-options';

let script: string;
let schema: string;
let mf: Miniflare;
let db: Awaited<ReturnType<Miniflare['getD1Database']>>;
let ip: number;
let state: string;
let secret: string;
let runtimes: Miniflare[];
const native = 'p0-native';
const callback = 'http://127.0.0.1:46751/callback';
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const tokenUrl = stockIssuer + '/oauth2/token';
const resourceScope = 'openid offline_access ' + stockScope;

beforeAll(async () => {
  const result = await build({
    entryPoints: ['test/p0/stock-worker.ts'], bundle: true, write: false, format: 'esm',
    platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker'],
    external: ['node:*', 'cloudflare:*'],
  });
  script = result.outputFiles[0].text;
  schema = execFileSync('bun', ['test/p0/stock-schema.mjs'], { encoding: 'utf8' });
  expect(schema).toContain('create table "deviceCode"');
});
function instance() {
  const runtime = new Miniflare({
    modules: [{ type: 'ESModule', path: resolve('test/p0/stock-bundle.mjs'), contents: script }],
    compatibilityDate: '2025-11-18', compatibilityFlags: ['nodejs_compat'],
    bindings: { AUTH_SECRET: secret },
    d1Databases: { DB: 'p0-stock-db' }, d1Persist: state, outboundService: () => { throw new Error('Offline fixture'); },
  });
  runtimes.push(runtime);
  return runtime;
}
beforeEach(async () => {
  ip = 1;
  state = await mkdtemp(join(tmpdir(), 'p0-stock-'));
  secret = randomUUID() + randomUUID();
  runtimes = [];
  mf = instance();
  db = await mf.getD1Database('DB');
  for (const sql of unstable_splitSqlQuery(schema)) await db.prepare(sql).run();
  await db.batch([
    db.prepare('INSERT INTO oauthResource (id,identifier,name,allowedScopes) VALUES (?,?,?,?),(?,?,?,?)')
      .bind('local', localResource, 'Local', JSON.stringify(resourceScope.split(' ')),
        'remote', remoteResource, 'Remote', JSON.stringify(resourceScope.split(' '))),
    db.prepare(`INSERT INTO oauthClient (id,clientId,redirectUris,applicationType,tokenEndpointAuthMethod,
      grantTypes,responseTypes,scopes,requirePKCE,skipConsent) VALUES (?,?,?,?,?,?,?,?,1,1)`)
      .bind(native, native, JSON.stringify([callback]), 'native', 'none',
        JSON.stringify(['authorization_code', 'refresh_token', deviceGrant]), '["code"]', JSON.stringify(resourceScope.split(' '))),
    db.prepare("INSERT INTO oauthClientResource (id,clientId,resourceId) VALUES ('link',?,?)").bind(native, localResource),
  ]);
});
afterEach(async () => {
  await Promise.all((runtimes ?? []).map(runtime => runtime.dispose()));
  if (state) await rm(state, { force: true, recursive: true });
});

function request(path: string, body?: object, options: { form?: boolean; cookie?: string; headers?: Record<string, string>; runtime?: Miniflare } = {}) {
  return (options.runtime ?? mf).dispatchFetch(stockOrigin + path, {
    method: body ? 'POST' : 'GET',
    headers: { ...(options.form ? {} : { origin: stockOrigin }), 'cf-connecting-ip': `192.0.2.${ip++}`,
      ...(body ? { 'content-type': options.form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}), ...options.headers },
    body: body ? options.form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body) : null,
    redirect: 'manual',
  });
}
type Answer = Awaited<ReturnType<typeof request>>;
async function status(response: Answer, expected: number) {
  expect(response.status, await response.clone().text()).toBe(expected);
  return response;
}
async function json(response: Answer, expected = 200) {
  return (await status(response, expected)).json() as Promise<Record<string, any>>;
}
const cookie = (answer: Answer) => answer.headers.getSetCookie().map(entry => entry.split(';', 1)[0]).join('; ');
async function person(name: string) {
  const email = `${name}@test.example`;
  const response = await status(await request('/api/auth/sign-up/email', {
    email, name, password: randomUUID(),
  }), 200);
  return { email, cookie: cookie(response), id: ((await response.json()) as { user: { id: string } }).user.id };
}
const token = (body: object, headers?: Record<string, string>) => request('/api/auth/oauth2/token', body, { form: true, headers });
const codeBody = { client_id: native, scope: resourceScope, resource: localResource };
const deviceCode = (overrides: object = {}) => request('/api/auth/device/code', { ...codeBody, ...overrides }, { form: true });

test('stock invite acceptance on D1 can leave a member despite restoring the pending invitation', async () => {
  const owner = await person('owner'), invited = await person('invited');
  const org = await json(await request('/api/auth/organization/create',
    { name: 'Fixture org', slug: 'fixture-org' }, { cookie: owner.cookie }));
  const invitation = await json(await request('/api/auth/organization/invite-member',
    { email: invited.email, role: 'member', organizationId: org.id }, { cookie: owner.cookie }));
  await db.prepare(`CREATE TRIGGER fail_invite_session BEFORE UPDATE OF activeOrganizationId ON session
    BEGIN SELECT RAISE(ABORT,'fixture write fault'); END`).run();
  await status(await request('/api/auth/organization/accept-invitation',
    { invitationId: invitation.id }, { cookie: invited.cookie }), 500);
  expect(await db.prepare('SELECT status FROM invitation WHERE id = ?').bind(invitation.id).first('status')).toBe('pending');
  expect(await db.prepare('SELECT role FROM member WHERE organizationId = ? AND userId = ?')
    .bind(org.id, invited.id).first('role')).toBe('member');
});

test('stock organization adapter deletion on D1 loses members before a failed invitation delete', async () => {
  const owner = await person('owner');
  const org = await json(await request('/api/auth/organization/create',
    { name: 'Fixture org', slug: 'fixture-org' }, { cookie: owner.cookie }));
  const invitation = await json(await request('/api/auth/organization/invite-member',
    { email: 'new@test.example', role: 'member', organizationId: org.id }, { cookie: owner.cookie }));
  expect(await db.prepare('SELECT count(*) AS n FROM member WHERE organizationId = ?').bind(org.id).first('n')).toBe(1);
  await db.prepare(`CREATE TRIGGER fail_delete_invite BEFORE DELETE ON invitation
    BEGIN SELECT RAISE(ABORT,'fixture write fault'); END`).run();
  await status(await request('/api/auth/organization/delete', { organizationId: org.id }, { cookie: owner.cookie }), 500);
  expect(await db.prepare('SELECT id FROM organization WHERE id = ?').bind(org.id).first('id')).toBe(org.id);
  expect(await db.prepare('SELECT status FROM invitation WHERE id = ?').bind(invitation.id).first('status')).toBe('pending');
  expect(await db.prepare('SELECT count(*) AS n FROM member WHERE organizationId = ?').bind(org.id).first('n')).toBe(0);
});

test('stock DCR on D1 can leave a client row when its first resource link fails', async () => {
  const make = (label: string) => request('/api/auth/oauth2/register', {
    client_name: label, redirect_uris: ['https://client.example.test/callback'],
    application_type: 'web', token_endpoint_auth_method: 'none', grant_types: ['authorization_code'],
    response_types: ['code'], scope: 'openid',
  });
  const control = await json(await make('Control registration'), 201);
  expect(await db.prepare('SELECT resourceId FROM oauthClientResource WHERE clientId = ?')
    .bind(control.client_id).first('resourceId')).toBe(localResource);
  await db.prepare(`CREATE TRIGGER fail_registration_link BEFORE INSERT ON oauthClientResource
    BEGIN SELECT RAISE(ABORT,'fixture write fault'); END`).run();
  await status(await make('Faulted registration'), 500);
  const id = await db.prepare('SELECT clientId FROM oauthClient WHERE name = ?').bind('Faulted registration').first<string>('clientId');
  expect(id).toBeTruthy();
  expect(await db.prepare('SELECT count(*) AS n FROM oauthClientResource WHERE clientId = ?').bind(id!).first('n')).toBe(0);
});

test('stock session-backed passkey registration leaves the credential when session insertion fails', async () => {
  const owner = await person('owner');
  const authn = new SoftwareAuthenticator();
  const optionsResponse = await request('/api/auth/passkey/generate-register-options', undefined, { cookie: owner.cookie });
  const options = await json(optionsResponse);
  const assertion = authn.register(options as Parameters<SoftwareAuthenticator['register']>[0], stockOrigin);
  await db.prepare(`CREATE TRIGGER fail_passkey_session BEFORE INSERT ON session
    BEGIN SELECT RAISE(ABORT,'fixture write fault'); END`).run();
  await status(await request('/api/auth/passkey/verify-registration',
    { response: assertion, createSession: true }, { cookie: owner.cookie + '; ' + cookie(optionsResponse) }), 500);
  expect(await db.prepare('SELECT userId FROM passkey').first('userId')).toBe(owner.id);
  expect(await db.prepare('SELECT count(*) AS n FROM session').first('n')).toBe(1);
});

test('stock OAuth device exchange is single-use, checks linked resources and lacks approval-time key binding', async () => {
  const owner = await person('owner');
  const metadata = await json(await request('/.well-known/oauth-authorization-server/api/auth'));
  expect(metadata.issuer).toBe(stockIssuer);
  expect(metadata.device_authorization_endpoint).toBe(stockIssuer + '/device/code');
  await status(await deviceCode({ resource: remoteResource }), 400);
  const codes = await json(await deviceCode());
  expect(codes).toMatchObject({ interval: 5, expires_in: 600 });
  const check = () => ({ client_id: native, grant_type: deviceGrant, device_code: codes.device_code });
  const preview = await json(await request('/api/auth/device?' + new URLSearchParams({ user_code: codes.user_code }),
    undefined, { cookie: owner.cookie }));
  expect(preview).toMatchObject({ status: 'pending', client_id: native, scope: resourceScope });
  expect(preview.jkt).toBeUndefined();
  const approve = () => request('/api/auth/device/approve', { userCode: codes.user_code }, { cookie: owner.cookie });
  const approvals = await Promise.all([approve(), approve()]);
  const approvalStatuses = approvals.map(answer => answer.status).sort();
  expect([[200, 200], [200, 400]]).toContainEqual(approvalStatuses);
  await status(await approve(), 400);
  // Creation and approval took no proof and did not persist a confirmation thumbprint.
  const recorded = await db.prepare('SELECT userId, status FROM deviceCode').first();
  expect(recorded).toEqual({ userId: owner.id, status: 'approved' });
  console.info('P0 stock device approvals', approvalStatuses);
  const exchanges = await Promise.all([token(check()), token(check())]);
  expect(exchanges.map(answer => answer.status).sort()).toEqual([200, 400]);
  const issued = await json(exchanges.find(answer => answer.status === 200)!);
  expect(issued.token_type).toBe('Bearer');
  expect(issued.refresh_token).toBeTruthy();
  const jwks = createLocalJWKSet(await json(await request('/api/auth/jwks')) as any);
  const verified = await jwtVerify(issued.access_token, jwks, { issuer: stockIssuer, audience: localResource });
  expect(verified.protectedHeader.typ).toBe('at+jwt');
  expect(verified.payload.sub).toBe(owner.id);
  expect(verified.payload.cnf).toBeUndefined();
  expect(await db.prepare('SELECT count(*) AS n FROM deviceCode').first('n')).toBe(0);
  const next = { client_id: native, grant_type: 'refresh_token', refresh_token: issued.refresh_token };
  const refused = await json(await token({ ...next, resource: remoteResource }), 400);
  expect(refused.error).toBe('invalid_target');
  expect((await json(await token(next))).refresh_token).toBeTruthy();

  const onlineOnly = await json(await deviceCode({ scope: 'openid ' + stockScope }));
  await json(await request('/api/auth/device?' + new URLSearchParams({ user_code: onlineOnly.user_code }),
    undefined, { cookie: owner.cookie }));
  await json(await request('/api/auth/device/approve', { userCode: onlineOnly.user_code }, { cookie: owner.cookie }));
  expect((await json(await token({ ...check(), device_code: onlineOnly.device_code }))).refresh_token).toBeUndefined();
});

test('stock private_key_jwt workload authenticates, rejects replay and enforces exact resource and scope', async () => {
  const client = 'p0-workload';
  const retired = await generateKeyPair('ES256', { extractable: true });
  const current = await generateKeyPair('ES256', { extractable: true });
  const jwks = { keys: [
    { ...await exportJWK(retired.publicKey), kid: 'first', alg: 'ES256' },
    { ...await exportJWK(current.publicKey), kid: 'second', alg: 'ES256' },
  ] };
  await db.batch([
    db.prepare(`INSERT INTO oauthClient (id,clientId,redirectUris,tokenEndpointAuthMethod,grantTypes,
      clientCredentialsScopes,scopes,jwks) VALUES (?,?,'[]','private_key_jwt','["client_credentials"]',?,?,?)`)
      .bind(client, client, JSON.stringify([stockScope]), JSON.stringify([stockScope, 'profile']), JSON.stringify(jwks)),
    db.prepare("INSERT INTO oauthClientResource (id,clientId,resourceId) VALUES ('workload-link',?,?)").bind(client, localResource),
  ]);
  function assertion(key = current, kid = 'second') {
    return new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid }).setIssuer(client).setSubject(client)
      .setAudience(stockIssuer).setJti(randomUUID()).setIssuedAt().setExpirationTime('60s').sign(key.privateKey);
  }
  const body = (jwt: string, overrides: object = {}) => ({
    client_id: client, grant_type: 'client_credentials', client_assertion: jwt,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', scope: stockScope,
    resource: localResource, ...overrides,
  });
  const submitted = body(await assertion());
  const issued = await json(await token(submitted));
  expect(issued.refresh_token).toBeUndefined();
  expect(issued.id_token).toBeUndefined();
  const verifier = createLocalJWKSet(await json(await request('/api/auth/jwks')) as any);
  const checked = await jwtVerify(issued.access_token, verifier, { issuer: stockIssuer, audience: localResource });
  expect(checked.payload.client_id).toBe(client);
  expect(checked.payload.scope).toBe(stockScope);
  await status(await token(submitted), 400);
  await json(await token(body(await assertion(retired, 'first'))));
  expect((await json(await token(body(await assertion(), { resource: remoteResource })), 400)).error).toBe('invalid_target');
  await status(await token(body(await assertion(), { scope: 'profile' })), 400);
  await status(await token({ client_id: native, grant_type: 'client_credentials', resource: localResource }), 400);
  const validInspection = await json(await request('/api/auth/oauth2/introspect', {
    client_id: client, token: issued.access_token,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: await assertion(),
  }, { form: true }));
  expect(validInspection.active).toBe(true);
  await db.prepare('UPDATE oauthClient SET disabled = 1 WHERE clientId = ?').bind(client).run();
  expect((await json(await token(body(await assertion())), 400)).error).toBe('invalid_client');
});

test('stock code flow requires linked resource for a JWT audience and refuses a code bound elsewhere', async () => {
  const owner = await person('owner');
  const verifier = randomUUID() + randomUUID();
  const query = {
    client_id: native, redirect_uri: callback, scope: 'openid ' + stockScope, response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  };
  async function authorize(resource?: string) {
    const response = await request('/api/auth/oauth2/authorize?' +
      new URLSearchParams({ ...query, ...(resource ? { resource } : {}) }), undefined, { cookie: owner.cookie });
    return new URL(response.headers.get('location') ?? (await json(response)).url, stockOrigin);
  }
  const without = await authorize();
  const asToken = (code: string, overrides: object = {}) => token({
    client_id: native, redirect_uri: callback, grant_type: 'authorization_code', code_verifier: verifier,
    code, ...overrides,
  });
  const issued = await json(await asToken(without.searchParams.get('code')!));
  expect(issued.access_token.split('.')).toHaveLength(1); // Omitted resource produces an opaque token.
  const wrong = await authorize(remoteResource);
  expect(wrong.searchParams.get('error')).toBe('invalid_target');
  const differing = await authorize(localResource);
  expect((await json(await asToken(differing.searchParams.get('code')!, { resource: remoteResource }), 400)).error)
    .toBe('invalid_target');
  const correct = await authorize(localResource);
  const jwt = await json(await asToken(correct.searchParams.get('code')!, { resource: localResource }));
  const jwks = createLocalJWKSet(await json(await request('/api/auth/jwks')) as any);
  await jwtVerify(jwt.access_token, jwks, { issuer: stockIssuer, audience: localResource });
});

test('stock device-code and token rate buckets are shared across runtimes and independent by IP', async () => {
  const peer = instance();
  for (const [path, body, expected, limit] of [
    ['/device/code', codeBody, 200, 60],
    ['/oauth2/token', { client_id: native, grant_type: deviceGrant, device_code: randomUUID() }, 400, 20],
  ] as const) {
    const call = (address: string, runtime = mf) => request('/api/auth' + path, body, {
      form: true, runtime, headers: { 'cf-connecting-ip': address },
    });
    for (let i = 0; i < limit; i++) await status(await call('198.51.100.7'), expected);
    await status(await call('198.51.100.7', peer), 429);
    await status(await call('198.51.100.8', peer), expected);
  }
  const counters = await db.prepare('SELECT count FROM rateLimit ORDER BY count').all<{ count: number }>();
  expect(counters.results.map(row => row.count)).toEqual([1, 1, 20, 60]);
});
