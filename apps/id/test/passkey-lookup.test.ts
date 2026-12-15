import { expect, test } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { symmetricEncrypt } from 'better-auth/crypto';
import { decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import clients from '../clients.json';
import { identityResources, productResources } from '../src/oauth-resources';
import { clientSeedSQL, type ClientSeedOverrides } from '../scripts/client-seed';
import { SoftwareAuthenticator } from './authenticator';
import { ADMISSION_HEADER } from './admission';
import { digest, issuer, jsonOK, origin, p1aWorker, verifier, type Tokens, type WorkerResponse } from './brain-p1a';

// Workit RFC v3 Phase 2B on Automagik ID. ID-1: every passkey registration asks the browser
// whether the new credential supports PRF, and nothing more. ID-2(a): the confidential Workit MCP
// client, seeded with its two reviewed callbacks, uses exactly those. ID-2(b): a confidential
// client reads the active passkey public keys of a person who consented to it, with a signed
// proof, and moves a credential's signature counter forward with a compare-and-swap.
const id = p1aWorker();
const workit = productResources[0].identifier;
const llm = identityResources[0].identifier;
const oauthCallback = 'https://workit.automagik.si/oauth/callback';
const vaultCallback = 'https://workit.automagik.si/vault/auth/callback';
const workitMcp = { client_id: 'workit-mcp', redirect_uri: oauthCallback };
const all = 'openid profile offline_access workit:read workit:write';
const LOOKUP = '/api/id/passkeys/v1/lookup';
const COUNTER = '/api/id/passkeys/v1/counter';
const PROOF_TYP = 'id-passkey-lookup+jwt';
const PRF_HINT = { credProps: true, prf: {} };
const PERSON = 'Ada Lovelace-Example';
const PHONE = '+15550009876';

type Body = Record<string, unknown>;
type Credential = {
  credentialId: string; active: true; publicKeyCoseB64: string; counter: number; deviceType: string;
  backedUp: boolean; transports: string[]; prfEnabled: null;
};
type Lookup = {
  iss: string; aud: string; sub: string; rpId: string; userHandleB64Url: null; nonce: string | null;
  issuedAt: number; expiresAt: number; credentials: Credential[]; proofJws: string;
};

const credentialOf = (authenticator: SoftwareAuthenticator) => Buffer.from(authenticator.id).toString('base64url');
// Not a credential ID WebAuthn can make: one character left over, spare bits set, or over 1023 bytes.
const badCredentialIds = ['A', 'AAAAA', 'AB', 'AAB', randomBytes(1024).toString('base64url'), 'A'.repeat(1368)];
const basic = (clientId: string, secret: string) =>
  'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`).toString('base64');

async function seed(overrides: ClientSeedOverrides = {}) {
  const db = await id.db();
  const statements = clientSeedSQL(digest(id.inboundSecret()), overrides).split(';').filter(sql => sql.trim());
  await db.batch(statements.map(sql => db.prepare(sql)));
}
/** Enables Workit MCP as its operator does, with both reviewed callbacks, and returns its secret. */
async function enableMcp() {
  const secret = randomBytes(32).toString('base64url');
  await seed({ 'workit-mcp': { redirectUris: [oauthCallback, vaultCallback], secretHash: digest(secret), disabled: false } });
  return secret;
}

/** A new account with one passkey, signed in, named, with a phone number on file. */
async function newPerson(authenticator = new SoftwareAuthenticator()) {
  const options = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0]>(await id.request(
    '/api/auth/passkey/generate-register-options', { headers: { [ADMISSION_HEADER]: await id.mintTicket() } }));
  await jsonOK(await id.request('/api/auth/passkey/verify-registration', {
    json: { response: authenticator.register(options, origin), createSession: true },
  }));
  const db = await id.db();
  const sub = (await db.prepare('SELECT userId FROM passkey WHERE credentialID = ?').bind(credentialOf(authenticator))
    .first<string>('userId'))!;
  // Phone numbers are unique: the first person of a test gets PHONE, the next ones their own.
  const taken = await db.prepare('SELECT count(*) AS n FROM "user" WHERE phoneNumber IS NOT NULL').first<number>('n');
  await db.prepare('UPDATE "user" SET name = ?, phoneNumber = ?, phoneNumberVerified = 1 WHERE id = ?')
    .bind(PERSON, taken ? `+1555000${1000 + taken!}` : PHONE, sub).run();
  return { sub, authenticator };
}
/** A second passkey on the signed-in account, through the add routes. */
async function addPasskey(authenticator = new SoftwareAuthenticator()) {
  const options = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0]>(
    await id.request('/api/auth/passkey/add/generate-register-options'));
  await jsonOK(await id.request('/api/auth/passkey/add/verify-registration', {
    json: { response: authenticator.register(options, origin), name: 'Second key' },
  }));
  return authenticator;
}
/** The signed-in person approves Workit MCP on its consent page (an oauthConsent row). */
async function consentToMcp() {
  await id.code({ ...workitMcp, scope: all, resource: workit });
}

function call(path: string, body: Body | string, { auth, contentType = 'application/json', method = 'POST' }: {
  auth?: string | null; contentType?: string | null; method?: string;
} = {}) {
  return id.request(path, {
    session: false, method, body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {
      ...(contentType === null ? {} : { 'content-type': contentType }),
      ...(auth ? { authorization: auth } : {}),
    },
  });
}

async function refused(response: WorkerResponse, status: number, error: string, label = '') {
  const text = await response.text();
  expect(response.status, `${label} ${text}`).toBe(status);
  expect(JSON.parse(text), label).toEqual({ error });
  expect(response.headers.get('cache-control'), label).toBe('no-store');
  if (status === 401) expect(response.headers.get('www-authenticate'), label).toBe('Basic realm="Automagik ID"');
  else expect(response.headers.get('www-authenticate'), label).toBeNull();
}
/** Status, headers and body, for proving two refusals cannot be told apart. */
async function wire(response: WorkerResponse) {
  return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
}
const storedCounter = async (credentialId: string) => (await id.db())
  .prepare('SELECT counter FROM passkey WHERE credentialID = ?').bind(credentialId).first<number>('counter');

/** Workit MCP enabled, a person with two passkeys who consented to it, and the client's Basic header. */
async function consentedPerson() {
  const secret = await enableMcp();
  const person = await newPerson();
  const second = await addPasskey();
  await consentToMcp();
  return { ...person, second, auth: basic('workit-mcp', secret), secret };
}

test('every registration route asks the browser for the PRF capability, with no eval and no salt', async () => {
  const expectHint = (options: Body, label: string) => {
    // Exactly the hint: no `eval`, no `evalByCredential`, no salt.
    expect(options.extensions, label).toEqual(PRF_HINT);
    expect(options.authenticatorSelection, label).toMatchObject({ residentKey: 'required', userVerification: 'required' });
    expect((options.rp as { id: string }).id, label).toBe('automagik.si');
  };
  // Sign-up.
  const first = new SoftwareAuthenticator();
  const signup = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0] & Body>(await id.request(
    '/api/auth/passkey/generate-register-options', { headers: { [ADMISSION_HEADER]: await id.mintTicket() } }));
  expectHint(signup, 'signup');
  await jsonOK(await id.request('/api/auth/passkey/verify-registration', {
    json: { response: first.register(signup, origin), createSession: true },
  }));
  const db = await id.db();
  const sub = (await db.prepare('SELECT userId FROM passkey WHERE credentialID = ?').bind(credentialOf(first))
    .first<string>('userId'))!;
  // Adding a passkey to the signed-in account.
  const second = new SoftwareAuthenticator();
  const add = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0] & Body>(
    await id.request('/api/auth/passkey/add/generate-register-options'));
  expectHint(add, 'add');
  await jsonOK(await id.request('/api/auth/passkey/add/verify-registration', {
    json: { response: second.register(add, origin), name: 'Second key' },
  }));
  // Recovery with a staff ticket.
  const headers = { [ADMISSION_HEADER]: await id.mintTicket({ use: 'recover', sub }) };
  const started = await id.request('/api/auth/passkey/recover/generate-register-options', { session: false, headers });
  const jar = started.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ');
  const recover = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0] & Body>(started);
  expectHint(recover, 'recover');
  const third = new SoftwareAuthenticator();
  expect(await jsonOK(await id.request('/api/auth/passkey/recover/verify-registration', {
    session: false, headers: { ...headers, cookie: jar }, json: { response: third.register(recover, origin) },
  }))).toEqual({ status: true });
  // Each ceremony finished, and nothing about PRF was stored: the passkey rows are as before.
  const rows = await db.prepare('SELECT credentialID FROM passkey WHERE userId = ? ORDER BY createdAt, id').bind(sub)
    .all<{ credentialID: string }>();
  expect(rows.results.map(row => row.credentialID).sort())
    .toEqual([first, second, third].map(credentialOf).sort());
  const columns = (await db.prepare('PRAGMA table_info(passkey)').all<{ name: string }>()).results.map(column => column.name);
  expect(columns.filter(name => /prf/i.test(name))).toEqual([]);
});

test('the sign-in and account pages hand the PRF hint to the browser unchanged', async () => {
  const json = {
    challenge: 'AAECAwQFBgcICQoLDA0ODw', rp: { id: 'automagik.si', name: 'Automagik ID' },
    user: { id: 'dXNlcg', name: 'person', displayName: 'Person' }, pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    excludeCredentials: [{ id: 'AQID', type: 'public-key' }], extensions: { prf: {}, credProps: true },
  };
  for (const page of ['pages/id.js', 'pages/account.js']) {
    const source = await readFile(page, 'utf8');
    const start = source.indexOf('const bytes = ');
    const end = source.indexOf('// WebAuthn JSON:', start);
    expect(start, page).toBeGreaterThan(-1);
    expect(end, page).toBeGreaterThan(start);
    const load = (PublicKeyCredential: unknown) =>
      new Function('PublicKeyCredential', `${source.slice(start, end)}\nreturn creationOptions;`)(PublicKeyCredential) as
        (value: typeof json) => { extensions: unknown; challenge: unknown };
    // The browser's own parser gets the options as the service sent them.
    const parsed: unknown[] = [];
    const native = load({ parseCreationOptionsFromJSON: (value: unknown) => { parsed.push(value); return value; } });
    expect(native(json).extensions, page).toEqual({ prf: {}, credProps: true });
    expect(parsed, page).toEqual([json]);
    // By hand, the extensions are carried over as they are.
    const byHand = load({})(json);
    expect(byHand.extensions, page).toEqual({ prf: {}, credProps: true });
    expect(byHand.challenge, page).toBeInstanceOf(Uint8Array);
  }
});

test('Workit MCP seeded with both reviewed callbacks completes authorization on each and refuses any other', async () => {
  // The reviewed seed stays as it was: no callbacks and disabled until its operator enables it.
  expect(clients.find(client => client.clientId === 'workit-mcp')).toMatchObject({
    tokenEndpointAuthMethod: 'client_secret_basic', redirectUris: [], disabled: true,
  });
  const secret = await enableMcp();
  const db = await id.db();
  expect(await db.prepare('SELECT redirectUris, disabled FROM oauthClient WHERE clientId = ?').bind('workit-mcp').first())
    .toEqual({ redirectUris: JSON.stringify([oauthCallback, vaultCallback]), disabled: 0 });
  await newPerson();
  for (const callback of [oauthCallback, vaultCallback]) {
    const client = { client_id: 'workit-mcp', redirect_uri: callback };
    const code = await id.code({ ...client, scope: all, resource: workit });
    const tokens = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', {
      session: false, headers: { authorization: basic('workit-mcp', secret) },
      form: { grant_type: 'authorization_code', ...client, code, code_verifier: verifier, resource: workit },
    }));
    const { payload } = await jwtVerify(tokens.access_token, await id.jwks(), { issuer, audience: workit, typ: 'at+jwt' });
    expect(payload.client_id, callback).toBe('workit-mcp');
  }
  for (const uri of [
    'https://workit.automagik.si/oauth/callback/', 'https://workit.automagik.si/oauth/callback?x=1',
    'https://workit.automagik.si/oauth/*', 'https://workit.automagik.si/*', 'https://*.automagik.si/oauth/callback',
    'https://workit.automagik.si/vault/auth/other', 'https://workit.automagik.si/vault/auth/callback/extra',
    'http://workit.automagik.si/oauth/callback', 'https://workit.automagik.si.example/oauth/callback',
    'https://workit.automagik.si/vault/auth/callback#x', 'http://127.0.0.1:54321/callback', 'https://workit.automagik.si',
  ]) {
    const response = await id.authorize({ client_id: 'workit-mcp', redirect_uri: uri, scope: all, resource: workit });
    // Refused on the service itself: never sent to the unregistered address, and no code made.
    const text = await response.text();
    const location = response.headers.get('location') ??
      (response.status === 200 ? (JSON.parse(text) as { url?: string }).url ?? null : null);
    if (location) {
      const target = new URL(location, origin);
      expect(target.origin, uri).toBe(origin);
      expect(target.searchParams.has('code'), uri).toBe(false);
    } else {
      expect(response.status, `${uri} ${text}`).toBeGreaterThanOrEqual(400);
    }
  }
  expect(await db.prepare(`SELECT count(*) AS n FROM verification
    WHERE json_extract(value, '$.type') = 'authorization_code'`).first<number>('n')).toBe(0);
});

test('lookup returns the consented person active passkeys with a signed proof minted on first use', async () => {
  const person = await consentedPerson();
  const db = await id.db();
  const rows = (await db.prepare(`SELECT credentialID, publicKey, counter, deviceType, backedUp, transports FROM passkey
    WHERE userId = ? ORDER BY createdAt ASC, id ASC`).bind(person.sub).all<{
    credentialID: string; publicKey: string; counter: number; deviceType: string; backedUp: number; transports: string | null;
  }>()).results;
  expect(rows.map(row => row.credentialID)).toEqual([credentialOf(person.authenticator), credentialOf(person.second)]);
  const expected: Credential[] = rows.map(row => ({
    credentialId: row.credentialID, active: true, publicKeyCoseB64: row.publicKey, counter: row.counter,
    deviceType: row.deviceType, backedUp: Boolean(row.backedUp), transports: ['internal'], prfEnabled: null,
  }));
  // No token has been signed yet: the lookup mints the service's first signing key itself.
  expect(await db.prepare('SELECT count(*) AS n FROM jwks').first<number>('n')).toBe(0);
  const metadata = await jsonOK<{ issuer: string }>(await id.request('/.well-known/oauth-authorization-server/api/auth'));
  expect(metadata.issuer).toBe(issuer);

  const nonce = randomBytes(16).toString('base64url');
  const cases: { body: Body; credentials: Credential[]; nonce: string | null; contentType?: string }[] = [
    { body: { sub: person.sub, audience: workit }, credentials: expected, nonce: null },
    { body: { sub: person.sub, audience: workit, nonce }, credentials: expected, nonce },
    { body: { sub: person.sub, audience: workit, credentialId: expected[1].credentialId }, credentials: [expected[1]], nonce: null,
      contentType: 'Application/JSON; charset=utf-8' },
    { body: { sub: person.sub, audience: workit, credentialId: expected[0].credentialId, nonce },
      credentials: [expected[0]], nonce },
  ];
  for (const { body, credentials, nonce: echoed, contentType } of cases) {
    const label = JSON.stringify(body);
    const before = Math.floor(Date.now() / 1000);
    const response = await call(LOOKUP, body, { auth: person.auth, contentType });
    expect(response.headers.get('cache-control'), label).toBe('no-store');
    expect(response.headers.get('content-security-policy'), label).toContain("default-src 'none'");
    const text = await response.text();
    expect(response.status, text).toBe(200);
    // No name, phone number or internal email; the exact shapes below rule out every other field.
    for (const secret of [PERSON, PHONE, '@id.invalid']) expect(text, `${label} ${secret}`).not.toContain(secret);
    const result = JSON.parse(text) as Lookup;
    expect(result.issuedAt, label).toBeGreaterThanOrEqual(before);
    expect(result.issuedAt, label).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(result, label).toEqual({
      iss: issuer, aud: workit, sub: person.sub, rpId: 'automagik.si', userHandleB64Url: null, nonce: echoed,
      issuedAt: result.issuedAt, expiresAt: result.issuedAt + 60, credentials, proofJws: result.proofJws,
    });
    // The proof verifies against the live JWKS, as its own token type, and says the same.
    const header = decodeProtectedHeader(result.proofJws);
    expect(header, label).toEqual({ typ: PROOF_TYP, alg: 'EdDSA', kid: header.kid });
    const kids = (await jsonOK<{ keys: { kid: string }[] }>(await id.request('/api/auth/jwks'))).keys.map(key => key.kid);
    expect(kids, label).toContain(header.kid);
    const { payload } = await jwtVerify(result.proofJws, await id.jwks(), {
      issuer, audience: workit, subject: person.sub, typ: PROOF_TYP, algorithms: ['EdDSA'],
    });
    expect(payload, label).toEqual({
      iss: issuer, aud: workit, sub: person.sub, rpId: 'automagik.si', userHandleB64Url: null, nonce: echoed,
      iat: result.issuedAt, exp: result.expiresAt, credentials,
    });
    expect(payload.exp! - payload.iat!, label).toBe(60);
    // Never mistaken for an access token or an ID token.
    await expect(jwtVerify(result.proofJws, await id.jwks(), { typ: 'at+jwt' }), label).rejects.toThrow();
  }
  expect(await db.prepare('SELECT count(*) AS n FROM jwks').first<number>('n')).toBe(1);
});

test('the passkey routes take POST only and say so', async () => {
  const { auth, sub } = await consentedPerson();
  for (const path of [LOOKUP, COUNTER]) {
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const label = `${method} ${path}`;
      const response = await id.request(`${path}?sub=${encodeURIComponent(sub)}`, {
        session: false, method, headers: { authorization: auth },
      });
      expect(response.status, label).toBe(405);
      expect(response.headers.get('allow'), label).toBe('POST');
      expect(response.headers.get('cache-control'), label).toBe('no-store');
      if (method !== 'HEAD') expect(await response.json(), label).toEqual({ error: 'method_not_allowed' });
    }
  }
});

test('lookup refuses malformed requests with invalid_request', async () => {
  const { auth, sub } = await consentedPerson();
  const good = { sub, audience: workit };
  const bodies: (Body | string)[] = [
    '{', '', 'null', '[]', '"text"', '42', JSON.stringify([good]),
    { ...good, extra: 1 }, `${JSON.stringify(good).slice(0, -1)},"__proto__":{}}`, { audience: workit }, { sub },
    { ...good, sub: '' }, { ...good, sub: 'has space' }, { ...good, sub: 'x'.repeat(129) }, { ...good, sub: 5 },
    { ...good, sub: 'café' }, { ...good, audience: '' }, { ...good, audience: 'http://workit.automagik.si' },
    { ...good, audience: 'workit.automagik.si' }, { ...good, audience: `${workit}#frag` }, { ...good, audience: `${workit} ` },
    { ...good, audience: 'HTTPS://workit.automagik.si' }, { ...good, audience: 'https://placeholder@proxy.example.com' },
    { ...good, audience: `https://${'a'.repeat(510)}.si` }, { ...good, audience: [workit] },
    { ...good, credentialId: '' }, { ...good, credentialId: null }, { ...good, credentialId: 'abc=' },
    { ...good, credentialId: 'a+b/' }, { ...good, credentialId: 'x'.repeat(513) }, { ...good, credentialId: 7 },
    ...badCredentialIds.map(credentialId => ({ ...good, credentialId })),
    { ...good, nonce: null }, { ...good, nonce: '' }, { ...good, nonce: randomBytes(15).toString('base64url') },
    { ...good, nonce: randomBytes(33).toString('base64url') }, { ...good, nonce: randomBytes(16).toString('base64') },
    // 22 characters whose last one carries bits past the 16 bytes: not the canonical spelling.
    { ...good, nonce: `${randomBytes(16).toString('base64url').slice(0, 21)}B` }, { ...good, nonce: 16 },
    JSON.stringify({ ...good, nonce: 'x'.repeat(4096) }),
  ];
  for (const body of bodies) {
    const label = typeof body === 'string' ? body.slice(0, 60) : JSON.stringify(body).slice(0, 120);
    await refused(await call(LOOKUP, body, { auth }), 400, 'invalid_request', label);
  }
  for (const contentType of [null, 'text/plain', 'application/x-www-form-urlencoded', 'application/jsonx',
    'application/json-patch+json', 'multipart/form-data']) {
    await refused(await call(LOOKUP, good, { auth, contentType }), 400, 'invalid_request', String(contentType));
  }
  // A body past 4096 bytes is refused before it is read as JSON, valid or not.
  const padded = `${JSON.stringify(good).slice(0, -1)}${' '.repeat(4096)}}`;
  await refused(await call(LOOKUP, padded, { auth }), 400, 'invalid_request', 'oversized');
  // The same request, well formed, is answered.
  expect((await call(LOOKUP, good, { auth })).status).toBe(200);
});

test('lookup and counter refuse a client that is not an enabled client_secret_basic client', async () => {
  const { sub, secret, authenticator } = await consentedPerson();
  const db = await id.db();
  const credentialId = credentialOf(authenticator);
  const requests: [string, Body][] = [
    [LOOKUP, { sub, audience: workit }],
    [COUNTER, { sub, credentialId, expectedCounter: 0, newCounter: 1 }],
  ];
  const wrongSecret = randomBytes(32).toString('base64url');
  const headers: [string, string | null][] = [
    ['none', null], ['bearer', `Bearer ${secret}`], ['empty basic', 'Basic '], ['not base64', 'Basic %%%'],
    ['no separator', 'Basic ' + Buffer.from(`workit-mcp${secret}`).toString('base64')],
    ['empty secret', basic('workit-mcp', '')], ['empty id', 'Basic ' + Buffer.from(`:${secret}`).toString('base64')],
    ['wrong secret', basic('workit-mcp', wrongSecret)], ['secret prefix', basic('workit-mcp', secret.slice(0, -1))],
    ['secret digest', basic('workit-mcp', digest(secret))], ['unknown client', basic('no-such-client', secret)],
    ['public client', basic('workit-cli', secret)], ['oversized', basic('workit-mcp', secret + 'x'.repeat(4096))],
  ];
  for (const [path, body] of requests) {
    for (const [label, auth] of headers) await refused(await call(path, body, { auth }), 401, 'invalid_client', `${path} ${label}`);
  }
  // The right secret passes; the same client disabled, or set to another method, does not.
  expect((await call(LOOKUP, requests[0][1], { auth: basic('workit-mcp', secret) })).status).toBe(200);
  await db.prepare(`UPDATE oauthClient SET tokenEndpointAuthMethod = 'client_secret_post' WHERE clientId = 'workit-mcp'`).run();
  for (const [path, body] of requests) {
    await refused(await call(path, body, { auth: basic('workit-mcp', secret) }), 401, 'invalid_client', `${path} post`);
  }
  await db.prepare(`UPDATE oauthClient SET tokenEndpointAuthMethod = 'client_secret_basic', disabled = 1
    WHERE clientId = 'workit-mcp'`).run();
  for (const [path, body] of requests) {
    await refused(await call(path, body, { auth: basic('workit-mcp', secret) }), 401, 'invalid_client', `${path} disabled`);
  }
  await db.prepare(`UPDATE oauthClient SET disabled = 0, clientSecret = NULL WHERE clientId = 'workit-mcp'`).run();
  for (const [path, body] of requests) {
    await refused(await call(path, body, { auth: basic('workit-mcp', secret) }), 401, 'invalid_client', `${path} no secret`);
  }
  // No refusal moved the counter.
  expect(await storedCounter(credentialId)).toBe(0);
});

test('lookup answers only for an enabled audience linked to the authenticated client', async () => {
  const { sub, auth } = await consentedPerson();
  const db = await id.db();
  // Another confidential client, enabled but linked to no resource, for a person who consented to it.
  const omniSecret = randomBytes(32).toString('base64url');
  await seed({
    'workit-mcp': { redirectUris: [oauthCallback, vaultCallback], secretHash: (await db.prepare(
      'SELECT clientSecret FROM oauthClient WHERE clientId = ?').bind('workit-mcp').first<string>('clientSecret'))!, disabled: false },
    omni: { redirectUris: ['https://omni.example.com/callback'], secretHash: digest(omniSecret), disabled: false },
  });
  await db.prepare(`INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt)
    VALUES ('omni-consent', 'omni', ?, '["openid"]', ?2, ?2)`).bind(sub, new Date().toISOString()).run();
  const omni = basic('omni', omniSecret);
  for (const [label, audience, authorization] of [
    ['a resource linked to other clients', llm, auth], ['an unknown resource', 'https://unknown.example.com', auth],
    ['a near miss', `${workit}/`, auth], ['another product path', `${workit}/mcp`, auth],
    ['an unlinked client', workit, omni], ['an unlinked client and resource', llm, omni],
  ] as const) {
    await refused(await call(LOOKUP, { sub, audience }, { auth: authorization }), 403, 'access_denied', label);
  }
  expect((await call(LOOKUP, { sub, audience: workit }, { auth })).status).toBe(200);
  // A disabled resource is refused as well, while its link stays.
  await db.prepare('UPDATE oauthResource SET disabled = 1 WHERE identifier = ?').bind(workit).run();
  await refused(await call(LOOKUP, { sub, audience: workit }, { auth }), 403, 'access_denied', 'disabled resource');
  await db.prepare('UPDATE oauthResource SET disabled = NULL WHERE identifier = ?').bind(workit).run();
  expect((await call(LOOKUP, { sub, audience: workit }, { auth })).status).toBe(200);
});

test('lookup gives one passkey_not_found answer for every person or credential it cannot show', async () => {
  const consented = await consentedPerson();
  const { auth } = consented;
  const db = await id.db();
  const reference = await wire(await call(LOOKUP, { sub: 'no-such-person', audience: workit }, { auth }));
  expect(reference.status).toBe(404);
  expect(JSON.parse(reference.body)).toEqual({ error: 'passkey_not_found' });
  expect(reference.headers).toContainEqual(['cache-control', 'no-store']);
  // A passkey deleted on the account page is gone at once, by itself or in the list.
  const second = credentialOf(consented.second);
  expect((await call(LOOKUP, { sub: consented.sub, audience: workit, credentialId: second }, { auth })).status).toBe(200);
  const rowId = await db.prepare('SELECT id FROM passkey WHERE credentialID = ?').bind(second).first<string>('id');
  await jsonOK(await id.request('/api/auth/passkey/account/delete', { json: { id: rowId } }));
  expect(await wire(await call(LOOKUP, { sub: consented.sub, audience: workit, credentialId: second }, { auth })), 'deleted')
    .toEqual(reference);
  const remaining = await jsonOK<Lookup>(await call(LOOKUP, { sub: consented.sub, audience: workit }, { auth }));
  expect(remaining.credentials.map(credential => credential.credentialId)).toEqual([credentialOf(consented.authenticator)]);
  // Another person who has passkeys but never consented to Workit MCP; only to Workit CLI.
  const stranger = await newPerson();
  await id.code({ client_id: 'workit-cli', redirect_uri: 'http://127.0.0.1:54321/callback', scope: all, resource: workit });
  expect(await db.prepare('SELECT count(*) AS n FROM oauthConsent WHERE userId = ? AND clientId = ?')
    .bind(stranger.sub, 'workit-cli').first<number>('n')).toBe(1);
  const cases: [string, Body][] = [
    ['an unconsented person', { sub: stranger.sub, audience: workit }],
    ['an unconsented person credential', { sub: stranger.sub, audience: workit, credentialId: credentialOf(stranger.authenticator) }],
    ['another person credential', { sub: consented.sub, audience: workit, credentialId: credentialOf(stranger.authenticator) }],
    ['an unknown credential', { sub: consented.sub, audience: workit, credentialId: randomBytes(32).toString('base64url') }],
    ['an unknown longest credential', { sub: consented.sub, audience: workit, credentialId: randomBytes(1023).toString('base64url') }],
    ['an unknown person with a real credential', { sub: 'no-such-person', audience: workit,
      credentialId: credentialOf(consented.authenticator) }],
  ];
  for (const [label, body] of cases) expect(await wire(await call(LOOKUP, body, { auth })), label).toEqual(reference);
  // Withdrawing consent hides every passkey of the person.
  await db.prepare('DELETE FROM oauthConsent WHERE userId = ? AND clientId = ?').bind(consented.sub, 'workit-mcp').run();
  expect(await wire(await call(LOOKUP, { sub: consented.sub, audience: workit }, { auth })), 'withdrawn').toEqual(reference);
});

test('counter moves a credential forward from the value the caller saw', async () => {
  const { sub, auth, authenticator } = await consentedPerson();
  const credentialId = credentialOf(authenticator);
  expect(await storedCounter(credentialId)).toBe(0);
  const response = await call(COUNTER, { sub, credentialId, expectedCounter: 0, newCounter: 5 }, { auth });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await jsonOK(response)).toEqual({ counter: 5 });
  expect(await storedCounter(credentialId)).toBe(5);
  const listed = await jsonOK<Lookup>(await call(LOOKUP, { sub, audience: workit, credentialId }, { auth }));
  expect(listed.credentials[0].counter).toBe(5);
  // The largest counter WebAuthn allows.
  expect(await jsonOK(await call(COUNTER, { sub, credentialId, expectedCounter: 5, newCounter: 0xffffffff }, { auth })))
    .toEqual({ counter: 0xffffffff });
  expect(await storedCounter(credentialId)).toBe(0xffffffff);
});

test('counter refuses a stale or backward update with counter_conflict and changes nothing', async () => {
  const { sub, auth, authenticator, second } = await consentedPerson();
  const credentialId = credentialOf(authenticator);
  expect(await jsonOK(await call(COUNTER, { sub, credentialId, expectedCounter: 0, newCounter: 5 }, { auth })))
    .toEqual({ counter: 5 });
  for (const [label, expectedCounter, newCounter] of [
    ['stale expected value', 0, 9], ['stale and backward', 4, 3], ['the same value', 5, 5], ['backward', 5, 3],
    ['backward to one', 5, 1], ['ahead of the stored value', 6, 9],
  ] as const) {
    await refused(await call(COUNTER, { sub, credentialId, expectedCounter, newCounter }, { auth }), 409, 'counter_conflict', label);
    expect(await storedCounter(credentialId), label).toBe(5);
  }
  // Two writers that both saw 5: exactly one wins.
  const raced = await Promise.all([6, 7].map(newCounter =>
    call(COUNTER, { sub, credentialId, expectedCounter: 5, newCounter }, { auth })));
  expect(raced.map(response => response.status).sort()).toEqual([200, 409]);
  const winner = await raced.find(response => response.status === 200)!.json() as { counter: number };
  expect(await storedCounter(credentialId)).toBe(winner.counter);
  // The other credential was never touched.
  expect(await storedCounter(credentialOf(second))).toBe(0);
});

test('counter answers passkey_not_found for an unconsented person or a missing credential', async () => {
  const consented = await consentedPerson();
  const { auth } = consented;
  const stranger = await newPerson();
  const strangerCredential = credentialOf(stranger.authenticator);
  const own = credentialOf(consented.authenticator);
  const reference = await wire(await call(COUNTER,
    { sub: 'no-such-person', credentialId: own, expectedCounter: 0, newCounter: 1 }, { auth }));
  expect(reference.status).toBe(404);
  expect(JSON.parse(reference.body)).toEqual({ error: 'passkey_not_found' });
  for (const [label, body] of [
    ['an unconsented person', { sub: stranger.sub, credentialId: strangerCredential, expectedCounter: 0, newCounter: 1 }],
    ['an unconsented person, stale', { sub: stranger.sub, credentialId: strangerCredential, expectedCounter: 3, newCounter: 4 }],
    ['another person credential', { sub: consented.sub, credentialId: strangerCredential, expectedCounter: 0, newCounter: 1 }],
    ['an unknown credential', { sub: consented.sub, credentialId: randomBytes(32).toString('base64url'),
      expectedCounter: 0, newCounter: 1 }],
    ['an unknown longest credential', { sub: consented.sub, credentialId: randomBytes(1023).toString('base64url'),
      expectedCounter: 0, newCounter: 1 }],
  ] as const) {
    expect(await wire(await call(COUNTER, body, { auth })), label).toEqual(reference);
  }
  expect(await storedCounter(strangerCredential)).toBe(0);
  expect(await storedCounter(own)).toBe(0);
  // A deleted passkey, and a withdrawn consent, are refused the same way.
  const db = await id.db();
  await db.prepare('DELETE FROM passkey WHERE credentialID = ?').bind(credentialOf(consented.second)).run();
  expect(await wire(await call(COUNTER, { sub: consented.sub, credentialId: credentialOf(consented.second),
    expectedCounter: 0, newCounter: 1 }, { auth })), 'deleted').toEqual(reference);
  await db.prepare('DELETE FROM oauthConsent WHERE userId = ? AND clientId = ?').bind(consented.sub, 'workit-mcp').run();
  expect(await wire(await call(COUNTER, { sub: consented.sub, credentialId: own, expectedCounter: 0, newCounter: 1 },
    { auth })), 'withdrawn').toEqual(reference);
  expect(await storedCounter(own)).toBe(0);
});

test('counter refuses malformed requests and clients serving no enabled resource', async () => {
  const { sub, auth, authenticator } = await consentedPerson();
  const db = await id.db();
  const credentialId = credentialOf(authenticator);
  const good = { sub, credentialId, expectedCounter: 0, newCounter: 1 };
  for (const body of [
    '{', 'null', '[]', { ...good, extra: true }, { ...good, audience: workit }, { sub, credentialId, expectedCounter: 0 },
    { sub, credentialId, newCounter: 1 }, { sub, expectedCounter: 0, newCounter: 1 }, { credentialId, expectedCounter: 0, newCounter: 1 },
    { ...good, credentialId: '' }, { ...good, credentialId: 'abc=' }, { ...good, sub: 'two words' },
    ...badCredentialIds.map(credentialId => ({ ...good, credentialId })),
    { ...good, expectedCounter: -1 }, { ...good, expectedCounter: 1.5 }, { ...good, expectedCounter: '0' },
    { ...good, expectedCounter: null }, { ...good, expectedCounter: 2 ** 32 }, { ...good, newCounter: 0 },
    { ...good, newCounter: 2 ** 32 }, { ...good, newCounter: 1.5 }, { ...good, newCounter: '1' }, { ...good, newCounter: true },
  ] as (Body | string)[]) {
    const label = typeof body === 'string' ? body : JSON.stringify(body);
    await refused(await call(COUNTER, body, { auth }), 400, 'invalid_request', label);
  }
  await refused(await call(COUNTER, good, { auth, contentType: 'text/plain' }), 400, 'invalid_request', 'text/plain');
  expect(await storedCounter(credentialId)).toBe(0);
  // An enabled confidential client with consent but no enabled resource link may not write counters.
  const omniSecret = randomBytes(32).toString('base64url');
  const mcpHash = await db.prepare('SELECT clientSecret FROM oauthClient WHERE clientId = ?').bind('workit-mcp').first<string>('clientSecret');
  await seed({
    'workit-mcp': { redirectUris: [oauthCallback, vaultCallback], secretHash: mcpHash!, disabled: false },
    omni: { redirectUris: ['https://omni.example.com/callback'], secretHash: digest(omniSecret), disabled: false },
  });
  await db.prepare(`INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt)
    VALUES ('omni-consent', 'omni', ?, '["openid"]', ?2, ?2)`).bind(sub, new Date().toISOString()).run();
  await refused(await call(COUNTER, good, { auth: basic('omni', omniSecret) }), 403, 'access_denied', 'unlinked client');
  await db.prepare('UPDATE oauthResource SET disabled = 1 WHERE identifier = ?').bind(workit).run();
  await refused(await call(COUNTER, good, { auth }), 403, 'access_denied', 'disabled resource');
  expect(await storedCounter(credentialId)).toBe(0);
  await db.prepare('UPDATE oauthResource SET disabled = 0 WHERE identifier = ?').bind(workit).run();
  expect(await jsonOK(await call(COUNTER, good, { auth }))).toEqual({ counter: 1 });
});

test('a credential ID up to the 1023 bytes WebAuthn allows registers, is listed, looked up and counted', async () => {
  const secret = await enableMcp();
  const auth = basic('workit-mcp', secret);
  // 385 bytes is 514 characters, past the old 512 cap; 1023 bytes is 1364, the longest there is.
  const person = await newPerson(new SoftwareAuthenticator(385));
  const longest = await addPasskey(new SoftwareAuthenticator(1023));
  await consentToMcp();
  const ids = [credentialOf(person.authenticator), credentialOf(longest)];
  expect(ids.map(credentialId => credentialId.length)).toEqual([514, 1364]);
  const listed = await jsonOK<Lookup>(await call(LOOKUP, { sub: person.sub, audience: workit }, { auth }));
  expect(listed.credentials.map(credential => credential.credentialId)).toEqual(ids);
  for (const credentialId of ids) {
    const found = await jsonOK<Lookup>(await call(LOOKUP, { sub: person.sub, audience: workit, credentialId }, { auth }));
    expect(found.credentials.map(credential => credential.credentialId), String(credentialId.length)).toEqual([credentialId]);
    expect(await jsonOK(await call(COUNTER, { sub: person.sub, credentialId, expectedCounter: 0, newCounter: 1 }, { auth })))
      .toEqual({ counter: 1 });
    expect(await storedCounter(credentialId)).toBe(1);
  }
});

test('the lookup proof is signed with an EdDSA key even when the JWKS holds only another algorithm', async () => {
  const { sub, auth } = await consentedPerson();
  const db = await id.db();
  // A usable ES256 key and no EdDSA one: the only key Better Auth would otherwise fall back to.
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  await db.prepare('INSERT INTO jwks (id, publicKey, privateKey, createdAt, alg) VALUES (?1, ?2, ?3, ?4, ?5)').bind(
    'es256-only', JSON.stringify(await exportJWK(publicKey)),
    JSON.stringify(await symmetricEncrypt({ key: id.inboundSecret(), data: JSON.stringify(await exportJWK(privateKey)) })),
    new Date().toISOString(), 'ES256').run();
  const { proofJws } = await jsonOK<Lookup>(await call(LOOKUP, { sub, audience: workit }, { auth }));
  const header = decodeProtectedHeader(proofJws);
  expect(header).toEqual({ typ: PROOF_TYP, alg: 'EdDSA', kid: header.kid });
  expect(header.kid).not.toBe('es256-only');
  const keys = (await jsonOK<{ keys: { kid: string; alg?: string; crv?: string }[] }>(await id.request('/api/auth/jwks'))).keys;
  expect(keys.map(key => key.kid)).toContain(header.kid);
  expect(keys.find(key => key.kid === header.kid)).toMatchObject({ crv: 'Ed25519' });
  await jwtVerify(proofJws, await id.jwks(), { issuer, audience: workit, subject: sub, typ: PROOF_TYP, algorithms: ['EdDSA'] });
  // The EdDSA key was minted beside the ES256 one, which was not used.
  expect(await db.prepare('SELECT count(*) AS n FROM jwks').first<number>('n')).toBe(2);
});
