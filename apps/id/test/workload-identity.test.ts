import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  base64url, createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair, jwtVerify, SignJWT,
  type JWK, type JWTPayload, type JWTHeaderParameters,
} from 'jose';
import { beforeAll, beforeEach, expect, test } from 'vitest';
import { workloadIssuerSql } from '../scripts/workload-issuer';
import { managedResources } from '../src/oauth-resources';
import { desktop, issuer, jsonOK, origin, p1aWorker, type Tokens, type WorkerResponse } from './brain-p1a';

const grant = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code';
const tokenPath = '/api/auth/oauth2/token';
const audience = origin + tokenPath;
const jwksPath = '/api/auth/jwks';
const source = 'https://issuer.example.test/workloads';
const resource = 'https://api.example.test/v1';
const cloud = 'sts.amazonaws.com';
const tenant = 'example';
const user = 'test-user-id';
const prefix = 'https://id.automagik.si/';
const wag = 'oauth-wag+jwt';
const idJag = 'oauth-id-jag+jwt';
const discoveryPaths = [
  '/.well-known/openid-configuration', '/api/auth/.well-known/openid-configuration',
  '/.well-known/oauth-authorization-server/api/auth',
];
const sec = () => Math.floor(Date.now() / 1000);

let rsa: Awaited<ReturnType<typeof rsaKey>>;
let nextRsa: Awaited<ReturnType<typeof rsaKey>>;
let weakRsa: { jwk: JWK; privateJwk: JWK };
let inbound: { key: CryptoKey; jwk: JWK };
beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  inbound = { key: pair.privateKey, jwk: { ...await exportJWK(pair.publicKey), kid: 'issuer-ed', alg: 'EdDSA' } };
  [rsa, nextRsa] = await Promise.all([rsaKey(), rsaKey()]);
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const fields = { kid: 'wif-weak', alg: 'RS256', use: 'sig' };
  weakRsa = { jwk: { ...weak.publicKey.export({ format: 'jwk' }), ...fields },
    privateJwk: { ...weak.privateKey.export({ format: 'jwk' }), ...fields } };
});

async function rsaKey() {
  const pair = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
  const fields = { kid: 'wif-' + randomUUID().slice(0, 8), alg: 'RS256', use: 'sig' };
  return {
    key: pair.privateKey, privateJwk: { ...await exportJWK(pair.privateKey), ...fields },
    jwk: { ...await exportJWK(pair.publicKey), ...fields },
  };
}

const id = p1aWorker({ bindings: () => ({ WORKLOAD_SIGNING_KEY: JSON.stringify(rsa.privateJwk) }) });
type Runtime = ReturnType<typeof id.isolate>;

function definition(issuerUrl = source) {
  return {
    issuer: issuerUrl, jwks: { keys: [inbound.jwk, nextRsa.jwk] },
    allowedTenants: [tenant], allowedResources: [resource], allowedWifAudiences: [cloud],
    allowedScopes: ['api:read', 'api:write'], allowWag: true, allowIdJag: true, allowWifRs256: true,
  };
}

beforeEach(async () => {
  const db = await id.db();
  await db.prepare(await workloadIssuerSql('add', definition(), origin)).run();
  await db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
    VALUES (?, 'Test', 'test@example.test', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).bind(user).run();
});

const jagClaims = { sub: user, act: { sub: 'app:deploy/worker-1' } };
function claims(params: Record<string, unknown> = {}): JWTPayload {
  const now = sec();
  return { iss: source, sub: 'deploy', aud: audience, iat: now, exp: now + 120,
    jti: randomUUID(), tenant_id: tenant, ...params };
}

function assertion(params: Record<string, unknown> = {}, typ = wag, headers: Partial<JWTHeaderParameters> = {}) {
  const alg = headers.alg ?? 'EdDSA';
  const signer = alg === 'RS256' ? nextRsa : inbound;
  return new SignJWT(claims(params)).setProtectedHeader({ alg, kid: signer.jwk.kid, typ, ...headers }).sign(signer.key);
}

const form = (proof: string, target = resource, scope?: string) => new URLSearchParams({
  grant_type: grant, assertion: proof, resource: target, ...(scope === undefined ? {} : { scope }),
});
const exchange = (proof: string, options: { runtime?: Runtime; resource?: string; scope?: string } = {}) =>
  id.request(tokenPath, { form: form(proof, options.resource, options.scope), runtime: options.runtime, session: false });

async function refuses(response: WorkerResponse, code = 'invalid_grant', status = 400) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ error: code });
}

async function receiptCount() {
  return (await id.db()).prepare('SELECT count(*) AS n FROM workload_jti_replay').first<number>('n');
}

async function workloadToken(response: WorkerResponse, typ: string, target: string, runtime?: Runtime, kid = rsa.jwk.kid) {
  const tokens = await jsonOK<Tokens & { issued_token_type: string; token_type: string }>(response);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('pragma')).toBe('no-cache');
  expect(tokens).toMatchObject({
    token_type: 'Bearer', issued_token_type: 'urn:ietf:params:oauth:token-type:' + (typ === 'JWT' ? 'jwt' : 'access_token'),
  });
  expect(tokens).not.toHaveProperty('refresh_token');
  const jwks = createLocalJWKSet(await jsonOK(await id.request(jwksPath, { runtime })));
  const { payload, protectedHeader } = await jwtVerify(tokens.access_token, jwks, {
    algorithms: ['RS256'], issuer, audience: target, typ,
  });
  expect(protectedHeader).toEqual({ alg: 'RS256', typ, kid });
  expect(payload).toMatchObject({ iss: issuer, aud: target, nbf: payload.iat, exp: payload.iat! + tokens.expires_in,
    [prefix + 'tenant_id']: tenant, [prefix + 'workload_issuer']: source });
  expect(tokens.expires_in).toBeGreaterThan(0);
  expect(tokens.expires_in).toBeLessThanOrEqual(300);
  expect(payload.jti).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(base64url.decode(payload.jti!)).toHaveLength(16);
  for (const key of ['amr', 'auth_time', prefix + 'sign_in_method']) expect(payload).not.toHaveProperty([key]);
  await expect(jwtVerify(tokens.access_token, jwks, { algorithms: ['EdDSA'], typ: 'at+jwt' })).rejects.toThrow();
  return { payload, tokens };
}

test('disabled and invalid signing keys preserve discovery and JWKS byte parity with public grace configured', async () => {
  const disabled = id.isolate({ WORKLOAD_SIGNING_KEY: '' });
  const grace = JSON.stringify({ keys: [nextRsa.jwk] });
  const alternatives = [
    id.isolate({ WORKLOAD_SIGNING_KEY: '', WORKLOAD_VERIFY_KEYS: grace }),
    id.isolate({ WORKLOAD_SIGNING_KEY: 'invalid', WORKLOAD_VERIFY_KEYS: grace }),
    id.isolate({ WORKLOAD_SIGNING_KEY: JSON.stringify(rsa.jwk), WORKLOAD_VERIFY_KEYS: grace }),
    id.isolate({ WORKLOAD_SIGNING_KEY: JSON.stringify(weakRsa.privateJwk), WORKLOAD_VERIFY_KEYS: grace }),
    id.isolate({ WORKLOAD_SIGNING_KEY: JSON.stringify({ ...rsa.privateJwk, n: nextRsa.jwk.n }),
      WORKLOAD_VERIFY_KEYS: grace }),
  ];
  const proof = await assertion();
  for (const path of [...discoveryPaths, jwksPath]) {
    const baseline = await id.request(path, { runtime: disabled });
    const body = await baseline.text();
    expect(baseline.status).toBe(200);
    if (path === jwksPath) expect(JSON.parse(body).keys.every((key: JWK) => key.kty === 'OKP')).toBe(true);
    else expect(JSON.parse(body).id_token_signing_alg_values_supported ?? ['EdDSA']).toEqual(['EdDSA']);
    expect(body).not.toContain(grant);
    for (const runtime of alternatives) {
      const result = await id.request(path, { runtime });
      expect(result.status).toBe(baseline.status);
      expect([...result.headers].filter(([key]) => key !== 'date')).toEqual(
        [...baseline.headers].filter(([key]) => key !== 'date'));
      expect(await result.text()).toBe(body);
    }
  }
  for (const runtime of [disabled, ...alternatives]) {
    await refuses(await exchange(proof, { runtime }), 'unsupported_grant_type');
    await refuses(await id.request(tokenPath, { runtime, form: { grant_type: grant } }), 'unsupported_grant_type');
  }
  expect(await receiptCount()).toBe(0);
});

test('discovery augments existing metadata and keeps its issuer, claims, grants and headers', async () => {
  const disabled = id.isolate({ WORKLOAD_SIGNING_KEY: '' });
  for (const path of discoveryPaths) {
    const before = await id.request(path, { runtime: disabled });
    const after = await id.request(path);
    const base = await jsonOK<Record<string, unknown>>(before);
    const updated = await jsonOK<Record<string, unknown>>(after);
    expect(after.headers.get('cache-control')).toBe(before.headers.get('cache-control'));
    expect(after.headers.has('etag')).toBe(false);
    expect(updated).toMatchObject({ issuer, jwks_uri: origin + jwksPath, token_endpoint: audience,
      claims_supported: base.claims_supported, id_token_signing_alg_values_supported: ['EdDSA', 'RS256'],
      grant_types_supported: [...base.grant_types_supported as string[], grant] });
    if (Array.isArray(base.token_endpoint_auth_signing_alg_values_supported)) {
      expect(updated.token_endpoint_auth_signing_alg_values_supported).toEqual(
        [...new Set([...base.token_endpoint_auth_signing_alg_values_supported, 'RS256'])]);
    }
  }
});

test('JWKS publishes only public RSA fields alongside the live Ed25519 key', async () => {
  const runtime = id.isolate({ WORKLOAD_VERIFY_KEYS: JSON.stringify({ keys: [rsa.jwk, {
    ...nextRsa.jwk, key_ops: ['verify'], ext: true,
  }] }) });
  const body = await jsonOK<{ keys: JWK[] }>(await id.request(jwksPath, { runtime }));
  expect(body.keys.filter(key => key.kty === 'RSA')).toEqual([rsa.jwk, nextRsa.jwk]);
  expect(body.keys).toContainEqual(expect.objectContaining({ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA' }));
});

test('one malformed grace key rejects the entire optional JWKS', async () => {
  for (const bad of [
    nextRsa.privateJwk, weakRsa.jwk, { ...nextRsa.jwk, kid: 'unexpected-prefix' },
    { ...nextRsa.jwk, kid: rsa.jwk.kid }, { ...rsa.jwk, d: null }, { ...rsa.jwk, oth: [] },
    { ...rsa.jwk, e: 'AQ' }, { ...rsa.jwk, alg: 'PS256' }, nextRsa.jwk,
  ]) {
    const runtime = id.isolate({ WORKLOAD_VERIFY_KEYS: JSON.stringify({ keys: [nextRsa.jwk, bad] }) });
    const keys = (await jsonOK<{ keys: JWK[] }>(await id.request(jwksPath, { runtime }))).keys;
    expect(keys.filter(key => key.kty === 'RSA')).toEqual([rsa.jwk]);
  }
});

test('rotation publishes the new key before signing and retains verification for pre-rotation tokens', async () => {
  const prepublished = id.isolate({ WORKLOAD_VERIFY_KEYS: JSON.stringify({ keys: [nextRsa.jwk] }) });
  const old = await workloadToken(await exchange(await assertion(), { runtime: prepublished }), wag, resource);
  const rotated = id.isolate({ WORKLOAD_SIGNING_KEY: JSON.stringify(nextRsa.privateJwk),
    WORKLOAD_VERIFY_KEYS: JSON.stringify({ keys: [rsa.jwk] }) });
  const updated = await workloadToken(await exchange(await assertion(), { runtime: rotated }),
    wag, resource, rotated, nextRsa.jwk.kid);
  const jwks = createLocalJWKSet(await jsonOK(await id.request(jwksPath, { runtime: rotated })));
  expect((await jwtVerify(old.tokens.access_token, jwks)).protectedHeader.kid).toBe(rsa.jwk.kid);
  expect(updated.payload.jti).not.toBe(old.payload.jti);
});

test('WAG verifies a registered Ed25519 assertion and emits a short-lived scoped RS256 token', async () => {
  const proof = await assertion({ resource, amr: ['webauthn'], auth_time: sec(), [prefix + 'sign_in_method']: 'passkey' });
  const { payload, tokens } = await workloadToken(await exchange(proof, { scope: 'api:read api:write' }), wag, resource);
  expect(payload).toMatchObject({
    sub: 'workload:example:deploy', scope: 'api:read api:write', [prefix + 'token_class']: 'wag',
    [prefix + 'workload_id']: 'deploy',
  });
  expect(tokens.scope).toBe('api:read api:write');
  expect(payload.exp).toBe(decodeJwt(proof).exp);
  expect(payload.jti).not.toBe(decodeJwt(proof).jti);
  const receipt = await (await id.db()).prepare('SELECT * FROM workload_jti_replay').first();
  expect(receipt).toMatchObject({ issuer: source, jti: decodeJwt(proof).jti, expiresAt: decodeJwt(proof).exp! + 30 });
  expect(receipt?.consumedAt).toBeLessThanOrEqual(payload.iat!);
});

test('WIF verifies a registered RS256 assertion and emits only its external audience', async () => {
  const proof = await assertion({ token_class: 'wif', resource: cloud }, wag, { alg: 'RS256' });
  const { payload, tokens } = await workloadToken(await exchange(proof, { resource: cloud }), 'JWT', cloud);
  expect(payload).toMatchObject({ sub: 'workload:example:deploy',
    [prefix + 'token_class']: 'wif', [prefix + 'workload_id']: 'deploy' });
  expect(payload).not.toHaveProperty('act');
  expect(payload).not.toHaveProperty('scope');
  expect(tokens).not.toHaveProperty('scope');
});

test('ID-JAG emits the verified user and actor and checks both reviewed client claims', async () => {
  const proof = await assertion({ ...jagClaims, act: { ...jagClaims.act, nested: 'ignored' },
    client_id: 'automagik-desktop', azp: 'alex-cli' }, idJag);
  const { payload } = await workloadToken(await exchange(proof), idJag, resource);
  expect(payload).toMatchObject({ ...jagClaims, [prefix + 'token_class']: 'id_jag' });
  expect(payload.act).toEqual(jagClaims.act);
  expect(payload).not.toHaveProperty([prefix + 'workload_id']);
  expect(payload).not.toHaveProperty('client_id');
  expect(payload).not.toHaveProperty('azp');
});

test('replay guard allows one concurrent exchange across isolates and refuses later retries across types', async () => {
  const jti = randomUUID();
  const proof = await assertion({ jti });
  const runtime = id.isolate();
  const results = await Promise.all([exchange(proof), exchange(proof, { runtime }), exchange(proof, { runtime })]);
  expect(results.map(result => result.status).sort()).toEqual([200, 400, 400]);
  for (const result of results) if (!result.ok) await refuses(result);
  await refuses(await exchange(proof));
  await refuses(await exchange(await assertion({ ...jagClaims, jti }, idJag)));
  expect(await receiptCount()).toBe(1);
  const another = 'https://other-issuer.example.test/workloads';
  await (await id.db()).prepare(await workloadIssuerSql('add', definition(another), origin)).run();
  expect((await exchange(await assertion({ iss: another, jti }))).status).toBe(200);
});

test('tenant allowlist refuses a verified assertion for a different tenant', async () => {
  await refuses(await exchange(await assertion({ tenant_id: 'other-tenant' })));
  expect(await receiptCount()).toBe(0);
});

test('assertion lifetime cap refuses a valid signature over more than 300 seconds', async () => {
  const now = sec();
  await refuses(await exchange(await assertion({ iat: now, exp: now + 301 })));
  expect(await receiptCount()).toBe(0);
});

test('offline_access is explicitly refused even if a registered row includes it', async () => {
  await (await id.db()).prepare("UPDATE workload_issuer SET allowedScopesJson = '[\"offline_access\"]'").run();
  await refuses(await exchange(await assertion(), { scope: 'offline_access' }), 'invalid_scope');
  expect(await receiptCount()).toBe(0);
});

test('ID-JAG refuses a signed WIF class even for a valid user, actor and API target', async () => {
  await refuses(await exchange(await assertion({ ...jagClaims, token_class: 'wif' }, idJag)));
  expect(await receiptCount()).toBe(0);
});

test('API and Cloud WIF audience allowlists are disjoint at exchange', async () => {
  await refuses(await exchange(await assertion(), { resource: cloud }), 'invalid_target');
  await refuses(await exchange(await assertion(jagClaims, idJag), { resource: cloud }), 'invalid_target');
  await refuses(await exchange(await assertion({ token_class: 'wif' }), { resource }), 'invalid_target');
  await (await id.db()).prepare('UPDATE workload_issuer SET allowedWifAudiencesJson = ?').bind(JSON.stringify([resource])).run();
  for (const proof of [await assertion(), await assertion(jagClaims, idJag), await assertion({ token_class: 'wif' })]) {
    await refuses(await exchange(proof));
  }
  const anotherApi = 'https://api.example.test/another';
  await (await id.db()).prepare('UPDATE workload_issuer SET allowedResourcesJson = ?')
    .bind(JSON.stringify([resource, anotherApi])).run();
  await refuses(await exchange(await assertion(), { resource: anotherApi }));
  expect(await receiptCount()).toBe(0);
});

test('WIF refuses ID origin and managed resource audience collisions in stored rows', async () => {
  for (const target of [origin + '/api/auth', ...managedResources.map(({ identifier }) => identifier + '/child'),
    'https://ID.AUTOMAGIK.SI:443']) {
    await (await id.db()).prepare('UPDATE workload_issuer SET allowedWifAudiencesJson = ?').bind(JSON.stringify([target])).run();
    await refuses(await exchange(await assertion({ token_class: 'wif' }), { resource: target }), 'invalid_target');
  }
  expect(await receiptCount()).toBe(0);
});

test('strict claims refuse invalid targets, scopes, clocks, audiences and identifiers before consuming replay', async () => {
  const now = sec();
  for (const change of [
    { resource: resource + '/' }, { resource: [resource] }, { resource: null },
  ]) await refuses(await exchange(await assertion(change)), 'invalid_target');
  await refuses(await exchange(await assertion(), { resource: resource + '/' }), 'invalid_target');
  await refuses(await exchange(await assertion(), { scope: 'api:read api:admin' }), 'invalid_scope');
  await refuses(await exchange(await assertion(), { scope: 'api:read\tapi:write' }), 'invalid_scope');
  for (const change of [
    { aud: [audience] }, { aud: audience + '/' }, { tenant_id: 'Example' }, { tenant_id: tenant + '\n' },
    { jti: 'short' }, { jti: randomUUID() + '\n' }, { iat: now + 45 }, { nbf: now + 45 },
    { nbf: now + 0.5 }, { nbf: null }, { iat: String(now) }, { exp: now + 120.5 },
    { iat: now - 100, exp: now - 31 }, { iat: now - 120, exp: now - 1 }, { exp: now },
    { sub: 'illegal:separator' }, { token_class: null }, { token_class: 'id_jag' },
  ]) await refuses(await exchange(await assertion(change)));
  expect(await receiptCount()).toBe(0);
});

test('expiry never exceeds the configured TTL or the original assertion expiry even within skew', async () => {
  const runtime = id.isolate({ WORKLOAD_TOKEN_TTL_SECONDS: '45' });
  const { tokens } = await workloadToken(await exchange(await assertion({ iat: sec() + 20 }), { runtime }), wag, resource);
  expect(tokens.expires_in).toBe(45);
  const proof = await assertion({ exp: sec() + 15 });
  const { payload } = await workloadToken(await exchange(proof, { runtime }), wag, resource);
  expect(payload.exp).toBe(decodeJwt(proof).exp);
});

test('ID-JAG refuses unknown users, malformed actors and unreviewed or disabled OAuth clients', async () => {
  const db = await id.db();
  await db.prepare(`INSERT INTO oauthClient (id, clientId, disabled, redirectUris)
    VALUES ('unreviewed', 'unreviewed', 0, '[]')`).run();
  await db.prepare("UPDATE oauthClient SET disabled = 1 WHERE clientId = 'alex-cli'").run();
  for (const params of [
    { sub: 'absent' }, { sub: '' }, { act: undefined }, { act: [] }, { act: { sub: 'Bad' } },
    { act: { sub: 'valid\n' } }, { client_id: null }, { client_id: 'unreviewed' },
    { client_id: 'automagik-desktop', azp: 'alex-cli' }, { azp: 'unknown' }, { token_class: 'wag' },
  ]) await refuses(await exchange(await assertion({ ...jagClaims, ...params }, idJag)));
  await db.prepare('DELETE FROM "user" WHERE id = ?').bind(user).run();
  await refuses(await exchange(await assertion(jagClaims, idJag)));
  expect(await receiptCount()).toBe(0);
});

test('issuer flags and disabled, malformed or unregistered issuers fail closed', async () => {
  const db = await id.db();
  for (const iss of ['http://issuer.example.test', source + '?', source + '#', source + '/',
    'https://user@issuer.example.test/workloads', 'https://unknown.example.test', source + '\n']) {
    await refuses(await exchange(await assertion({ iss })));
  }
  const proof = await assertion();
  await db.prepare(await workloadIssuerSql('disable', source)).run();
  await refuses(await exchange(proof));
  await db.prepare(await workloadIssuerSql('enable', source)).run();
  await db.prepare('UPDATE workload_issuer SET allowWag = 0, allowIdJag = 0').run();
  await refuses(await exchange(proof));
  await refuses(await exchange(await assertion(jagClaims, idJag)));
  await db.prepare('UPDATE workload_issuer SET allowWag = 1, allowWifRs256 = 0').run();
  await refuses(await exchange(await assertion({ token_class: 'wif' }), { resource: cloud }));
  for (const keys of [[inbound.jwk, inbound.jwk], [inbound.jwk, rsa.privateJwk],
    [inbound.jwk, weakRsa.jwk], [], [inbound.jwk, { ...nextRsa.jwk, d: null }]]) {
    await db.prepare('UPDATE workload_issuer SET jwksJson = ?').bind(JSON.stringify({ keys })).run();
    await refuses(await exchange(proof));
  }
  expect(await receiptCount()).toBe(0);
});

test('unregistered key IDs, wrong signatures, wrong algorithms and embedded key headers are refused', async () => {
  const proof = await assertion();
  const [header, payload, signature] = proof.split('.');
  for (const headerValue of [{ alg: 'none' }, { alg: 'HS256' }, { alg: 'RS256' }, { typ: 'JWT' }]) {
    const forged = base64url.encode(JSON.stringify({ alg: 'EdDSA', kid: inbound.jwk.kid, typ: wag, ...headerValue }));
    await refuses(await exchange([forged, payload, headerValue.alg === 'none' ? '' : signature].join('.')));
  }
  const changed = base64url.encode(JSON.stringify(claims()));
  await refuses(await exchange([header, changed, signature].join('.')));
  for (const headers of [
    { kid: 'unknown' }, { kid: inbound.jwk.kid + '\n' }, { jwk: inbound.jwk },
    { jku: 'https://issuer.example.test/jwks' }, { x5c: [] }, { x5u: 'https://issuer.example.test/cert' },
  ]) await refuses(await exchange(await assertion({}, wag, headers)));
  const enc = (value: unknown) => base64url.encode(JSON.stringify(value));
  const critical = enc({ alg: 'EdDSA', kid: inbound.jwk.kid, typ: wag, crit: ['test'], test: true });
  const input = critical + '.' + payload;
  const signed = await crypto.subtle.sign('Ed25519', inbound.key, new TextEncoder().encode(input));
  await refuses(await exchange(input + '.' + base64url.encode(new Uint8Array(signed))));
  expect(await receiptCount()).toBe(0);
});

test('form rejects malformed, missing, duplicate and oversize exchange fields', async () => {
  const proof = await assertion();
  for (const [key, value] of [['grant_type', grant], ['assertion', proof], ['scope', ''], ['resource', resource]]) {
    const fields = form(proof, resource, 'api:read');
    fields.append(key, value);
    await refuses(await id.request(tokenPath, { form: fields }), 'invalid_request');
  }
  const mixed = form(proof);
  mixed.set('grant_type', 'refresh_token');
  mixed.append('grant_type', grant);
  await refuses(await id.request(tokenPath, { form: mixed }), 'invalid_request');
  await refuses(await id.request(tokenPath, { form: { grant_type: grant, resource } }), 'invalid_request');
  await refuses(await id.request(tokenPath, { form: { grant_type: grant, assertion: proof } }), 'invalid_request');
  await refuses(await exchange('é'.repeat(4097)), 'invalid_request', 413);
  await refuses(await exchange('x'.repeat(8193)), 'invalid_request');
  const runtime = id.isolate();
  const headers = { origin, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' };
  const send = async (body: string | ReadableStream<Uint8Array>) => runtime.dispatchFetch(audience, {
    method: 'POST', headers, body, duplex: 'half',
  });
  await refuses(await send(form(proof) + '&scope=%FF'), 'invalid_request');
  // Streams provide neither a length header nor advance notice of the second chunk.
  const text = form(proof).toString();
  const chunks = [text.slice(0, 31), text.slice(31) + '&padding=' + 'x'.repeat(15_000), 'x'.repeat(2000)];
  const streamed = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk === undefined) controller.close();
      else controller.enqueue(new TextEncoder().encode(chunk));
    },
  });
  await refuses(await send(streamed), 'invalid_request', 413);
  const fill = (raw: string) => raw + '&padding=' + 'x'.repeat(16_384 - raw.length - 9);
  expect((await send(fill(text))).status).toBe(200);
  const human = new URLSearchParams({ grant_type: 'authorization_code', client_id: 'automagik-desktop',
    code: 'unused', redirect_uri: desktop.redirect_uri, code_verifier: 'x'.repeat(43) }).toString();
  const baseline = await send(human);
  const oversizedHuman = await send(fill(human) + 'x');
  expect(baseline.status).toBe(400);
  expect(oversizedHuman.status).toBe(baseline.status);
  expect(await oversizedHuman.text()).toBe(await baseline.text());
  const lateWorkloadGrant = await send('padding=' + 'x'.repeat(16_384) + '&' + form(await assertion()));
  expect(lateWorkloadGrant.status).toBe(400);
  expect((await send('?' + form(await assertion()))).status).toBe(400);
  expect(await receiptCount()).toBe(1);
});

test('Passkey code, refresh and device-code grants keep issuing human tokens when workload signing is enabled', async () => {
  const alex = { client_id: 'alex-cli', redirect_uri: 'http://127.0.0.1:54321/callback' };
  const llm = managedResources[0].identifier;
  const scope = 'openid profile offline_access';
  await id.signup();
  const code = await id.code({ ...alex, scope, resource: llm });
  const codeTokens = await jsonOK<Tokens>(await id.exchange(code, { ...alex, resource: llm }));
  const refreshTokens = await jsonOK<Tokens>(await id.request(tokenPath, {
    form: { grant_type: 'refresh_token', client_id: alex.client_id, refresh_token: codeTokens.refresh_token!,
      resource: llm, scope },
  }));
  const device = await jsonOK<{ device_code: string; user_code: string }>(await id.request('/api/auth/device/code', {
    form: { client_id: alex.client_id, scope, resource: llm },
  }));
  await jsonOK(await id.request('/api/id/device/claim', { json: { user_code: device.user_code } }));
  await jsonOK(await id.request('/api/id/device/approve', { json: { user_code: device.user_code } }));
  const deviceTokens = await jsonOK<Tokens>(await id.request(tokenPath, {
    form: { grant_type: deviceGrant, client_id: alex.client_id, device_code: device.device_code },
  }));
  const jwks = await id.jwks();
  for (const tokens of [codeTokens, deviceTokens]) {
    const { payload } = await jwtVerify(tokens.access_token, jwks,
      { algorithms: ['EdDSA'], typ: 'at+jwt', issuer, audience: llm });
    expect(payload).toMatchObject({ amr: ['webauthn'], [prefix + 'sign_in_method']: 'passkey' });
  }
  const refreshed = await jwtVerify(refreshTokens.access_token, jwks,
    { algorithms: ['EdDSA'], typ: 'at+jwt', issuer, audience: llm });
  expect(refreshed.payload).not.toHaveProperty('amr');
  expect(refreshed.payload).not.toHaveProperty([prefix + 'sign_in_method']);
  for (const tokens of [codeTokens, deviceTokens]) {
    const { payload } = await jwtVerify(tokens.id_token!, jwks, { algorithms: ['EdDSA'], issuer, audience: alex.client_id });
    expect(payload).toMatchObject({ amr: ['webauthn'] });
  }
  expect(await receiptCount()).toBe(0);
});

async function seedQuota(prefix: string, count: number, window: number) {
  const db = await id.db();
  const now = sec();
  const expires = now - now % window + window;
  await db.batch([expires, expires + window].map(end => db.prepare(`INSERT INTO workload_rate_limit
    (bucketKey, count, expiresAt) VALUES (?, ?, ?)
    ON CONFLICT (bucketKey) DO UPDATE SET count = excluded.count`).bind(`${prefix}:${end}`, count, end)));
}

async function limited(result: WorkerResponse, window = 60) {
  await refuses(result, 'temporarily_unavailable', 429);
  const after = Number(result.headers.get('retry-after'));
  expect(after).toBeGreaterThan(0);
  expect(after).toBeLessThanOrEqual(window);
}

test('atomic IP quota runs before issuer verification with a stable fallback bucket', async () => {
  const proof = await assertion({ iss: 'https://unregistered.example.test' });
  const runtime = id.isolate();
  const request = (worker: Runtime) => worker.dispatchFetch(audience, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form(proof).toString(),
  });
  await refuses(await request(runtime));
  const bucket = await (await id.db()).prepare("SELECT bucketKey FROM workload_rate_limit WHERE bucketKey LIKE 'ip:%'")
    .first<string>('bucketKey');
  expect(bucket).toBeTruthy();
  await seedQuota(bucket!.slice(0, bucket!.lastIndexOf(':')), 59, 60);
  const second = id.isolate();
  const responses = await Promise.all([request(runtime), request(second), request(second)]);
  expect(responses.map(response => response.status).sort()).toEqual([400, 429, 429]);
  for (const response of responses.filter(response => response.status === 429)) await limited(response);
  expect(await receiptCount()).toBe(0);
});

test('only verified attempts count toward the atomic issuer quota', async () => {
  await seedQuota('issuer:' + source, 29, 60);
  const runtime = id.isolate();
  await refuses(await exchange(await assertion({}, wag, { kid: 'unknown' })));
  const responses = await Promise.all([exchange(await assertion()), exchange(await assertion(), { runtime }),
    exchange(await assertion(), { runtime })]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 429, 429]);
  for (const response of responses.filter(response => response.status === 429)) await limited(response);
  expect(await receiptCount()).toBe(1);
});

test('global replay quota is atomic across issuers and the Worker fails closed when quota storage fails', async () => {
  await seedQuota('replay', 399, 3600);
  const second = 'https://other-issuer.example.test';
  const db = await id.db();
  await db.prepare(await workloadIssuerSql('add', definition(second), origin)).run();
  const results = await Promise.all([exchange(await assertion()), exchange(await assertion({ iss: second }))]);
  expect(results.map(response => response.status).sort()).toEqual([200, 429]);
  await limited(results.find(response => response.status === 429)!, 3600);
  await db.prepare('DROP TABLE workload_rate_limit').run();
  await limited(await exchange(await assertion()));
  expect(await receiptCount()).toBe(1);
});

test('replay write failure emits no token', async () => {
  const db = await id.db();
  await db.prepare('DROP TABLE workload_jti_replay').run();
  const response = await exchange(await assertion());
  expect(response.status).toBe(500);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe('Internal Server Error');
});

test('scheduled cleanup bounds both sweeps by 500 and isolates failures', async () => {
  const db = await id.db();
  const now = sec();
  await db.batch([
    db.prepare(`WITH RECURSIVE count(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM count WHERE n < 501)
      INSERT INTO workload_jti_replay SELECT ?, printf('test-replay-%04d', n), ?, ? FROM count`)
      .bind(source, now - 300, now - 700),
    db.prepare(`WITH RECURSIVE count(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM count WHERE n < 501)
      INSERT INTO workload_rate_limit SELECT printf('test-quota-%04d', n), 1, ? FROM count`).bind(now),
    db.prepare('INSERT INTO workload_jti_replay VALUES (?, ?, ?, ?)').bind(source, 'still-in-grace', now - 200, now - 400),
    db.prepare('INSERT INTO workload_jti_replay VALUES (?, ?, ?, ?)').bind(source, 'unexpired', now + 500, now),
    db.prepare('INSERT INTO workload_rate_limit VALUES (?, ?, ?)').bind('unexpired', 1, now + 500),
  ]);
  const runtime = id.isolate();
  const worker = await runtime.getWorker();
  const run = () => worker.scheduled({ cron: '17 * * * *', scheduledTime: new Date() });
  await run();
  expect((await db.prepare('SELECT jti FROM workload_jti_replay ORDER BY expiresAt, jti').all()).results)
    .toEqual([{ jti: 'test-replay-0501' }, { jti: 'still-in-grace' }, { jti: 'unexpired' }]);
  expect((await db.prepare('SELECT bucketKey FROM workload_rate_limit ORDER BY expiresAt, bucketKey').all()).results)
    .toEqual([{ bucketKey: 'test-quota-0501' }, { bucketKey: 'unexpired' }]);
  await db.prepare('DROP TABLE workload_jti_replay').run();
  expect((await run()).outcome).toBe('exception');
  expect((await db.prepare('SELECT bucketKey FROM workload_rate_limit').all()).results).toEqual([{ bucketKey: 'unexpired' }]);
});

test('issuer CLI validates the registry policy before generating SQL and preserves disabled status on updates', async () => {
  const definitionWith = (fields: Record<string, unknown>) => ({ ...definition(), ...fields });
  for (const issuerUrl of ['http://issuer.example.test', source + '?q=1', source + '#section',
    'https://name@example.test', source + 'x'.repeat(260)]) {
    await expect(workloadIssuerSql('add', definitionWith({ issuer: issuerUrl }), origin)).rejects.toThrow('issuer URL');
  }
  for (const jwks of [{ keys: [inbound.jwk, rsa.privateJwk] }, { keys: [{ ...inbound.jwk, d: null }] },
    { keys: [weakRsa.jwk] }, { keys: [inbound.jwk, inbound.jwk] }, { keys: [] }]) {
    await expect(workloadIssuerSql('add', definitionWith({ jwks }), origin)).rejects.toThrow();
  }
  for (const changes of [
    { allowedTenants: ['*'] }, { allowedTenants: [] }, { allowedTenants: Array.from({ length: 65 }, (_, i) => 'x' + i) },
    { allowedResources: [cloud] }, { allowedResources: [resource + '/*'] }, { allowedResources: [resource + '/%xz'] },
    { allowedScopes: ['offline_access'] }, { allowedScopes: ['api:one api:two'] },
    { allowedWifAudiences: [origin + '/api/auth'] }, { allowedWifAudiences: [managedResources[0].identifier] },
    { allowedWifAudiences: ['//ID.AUTOMAGIK.SI/path'] }, { allowWag: 1 },
  ]) await expect(workloadIssuerSql('add', definitionWith(changes), origin)).rejects.toThrow();
  await expect(workloadIssuerSql('add', definitionWith({ allowedWifAudiences: [resource] }), origin))
    .rejects.toThrow('Overlapping workload allowlists');
  const db = await id.db();
  await db.prepare(await workloadIssuerSql('disable', source)).run();
  await db.prepare(await workloadIssuerSql('add', definitionWith({ allowWifRs256: false }), origin)).run();
  const listed = (await db.prepare(await workloadIssuerSql('list')).all()).results;
  expect(listed).toEqual([expect.objectContaining({ issuer: source, enabled: 0, allowWifRs256: 0 })]);
  expect(listed[0]).not.toHaveProperty('jwksJson');
  await db.prepare(await workloadIssuerSql('enable', source)).run();
  expect(await db.prepare('SELECT enabled FROM workload_issuer').first('enabled')).toBe(1);
});

test('operator keygen writes an exclusive owner-only RS256 key and prints public fields only', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'id-workload-key-'));
  try {
    const file = join(folder, 'key.json');
    const args = ['scripts/workload-issuer.ts', 'keygen', '--out', file];
    const publicKey = JSON.parse(execFileSync('bun', args, { encoding: 'utf8' }));
    expect(Object.keys(publicKey).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
    expect(publicKey).toMatchObject({ alg: 'RS256', use: 'sig', kty: 'RSA', kid: /^wif-[a-f0-9]{16}$/ });
    expect(base64url.decode(publicKey.n)).toHaveLength(256);
    const content = await readFile(file, 'utf8');
    expect(JSON.parse(content)).toMatchObject({ ...publicKey, d: expect.any(String), p: expect.any(String) });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const repeat = spawnSync('bun', args, { encoding: 'utf8' });
    expect(repeat.status).toBe(1);
    expect(repeat.stdout).toBe('');
    expect(await readFile(file, 'utf8')).toBe(content);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
