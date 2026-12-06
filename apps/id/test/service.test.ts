import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, test } from 'vitest';
import { build } from 'esbuild';
import { Miniflare, type MiniflareOptions } from 'miniflare';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { text as readStream } from 'node:stream/consumers';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { migrate } from './migrations';
import { clientSeedSQL } from '../scripts/client-seed';
import { SoftwareAuthenticator } from './authenticator';
import { ADMISSION_HEADER, admissions, TEST_ISSUER, type Admissions } from './admission';
import { ORPHAN_BATCH_LIMIT, ORPHAN_MIN_AGE_MS } from '../src/cleanup';
import { setPendingSignupName } from '../src/gate';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { MAX_AVATAR_BYTES, toUint8Array } from '../src/avatar';
import { animatedWebp, avatarUploads } from './avatar-fixtures';

// The service runs on a subdomain of the passkey site name, as it does for real.
const origin = 'https://id.automagik.si';
const siteName = 'automagik.si';
const cloudSecret = 'test-only-cloud-client-secret-never-deployed';
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const verifier = 'a'.repeat(64);
const phoneJid = (digits: string) => `${digits}@s.whatsapp.net`;
const inboundToken = 'test-only-inbound-token-placeholder-not-deployed';
let bundle: string;
let root: string;
let state: string;
let runtimes: Miniflare[];
let runtime: Miniflare;
let cookie: string;
let ip: number;
let tickets: Admissions;

// The Worker under test, with its D1 binding wrapped so the suite can see every read it runs.
// Each SELECT is appended to `query_log` with the SHA-256 of any session token the statement
// returned, so a test proves that a refused route never read a particular row instead of only
// trusting its status code. The wrapper is compiled into the bundle, outside the Worker source.
const INSTRUMENTED_ENTRY = `
import worker from './src/index';

const originals = new WeakMap();

function instrument(db) {
  const digest = async (value) => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  };
  const tokenHashes = async (result) => {
    const rows = Array.isArray(result) ? result : result ? [result] : [];
    const found = [];
    for (const row of rows) {
      if (row && typeof row === 'object' && typeof row.token === 'string') found.push(await digest(row.token));
    }
    return found.sort().join(',');
  };
  const log = async (sql, result) => {
    if (!/^\\s*(SELECT|WITH)\\b/i.test(sql)) return;
    await db.prepare('INSERT INTO query_log (sql, token_hashes) VALUES (?, ?)')
      .bind(sql, await tokenHashes(result)).run();
  };
  const wrap = (statement, sql) => {
    const wrapped = new Proxy(statement, {
      get(target, prop) {
        if (prop === 'first' || prop === 'all') {
          return async (...args) => {
            const result = await target[prop](...args);
            await log(sql, result);
            return result;
          };
        }
        if (prop === 'run') {
          return async (...args) => { await log(sql, null); return target[prop](...args); };
        }
        if (prop === 'bind') return (...args) => wrap(target.bind(...args), sql);
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    originals.set(wrapped, statement);
    return wrapped;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql) => wrap(target.prepare(sql), sql);
      if (prop === 'batch') return (list) => target.batch(list.map(entry => originals.get(entry) ?? entry));
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    return worker.fetch(request, { ...env, DB: instrument(env.DB) }, ctx);
  },
  async scheduled(controller, env, ctx) {
    return worker.scheduled(controller, { ...env, DB: instrument(env.DB) }, ctx);
  },
};
`;

beforeAll(async () => {
  await mkdir('.wrangler', { recursive: true });
  root = await mkdtemp('.wrangler/test-');
  bundle = resolve(root, 'worker.mjs');
  await build({
    stdin: { contents: INSTRUMENTED_ENTRY, resolveDir: process.cwd(), sourcefile: 'instrumented.ts', loader: 'ts' },
    outfile: bundle, bundle: true, format: 'esm',
    platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker'],
    external: ['node:*', 'cloudflare:*'], logLevel: 'silent',
  });
  // Admission tickets are signed with a key made for this run.
  tickets = await admissions(origin);
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

async function instance(whatsapp = false, _unused?: undefined, pages = false, config: Record<string, string> = {},
  handleRuntimeStdio?: MiniflareOptions['handleRuntimeStdio']) {
  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: bundle }],
    compatibilityDate: '2025-11-18', compatibilityFlags: ['nodejs_compat'],
    handleRuntimeStdio,
    d1Databases: { DB: 'test-identity-database' }, d1Persist: state,
    outboundService: async request => {
      // Better Auth validates RP logout hints by fetching its own published JWKS.
      // Dispatch that back into this local runtime; never contact the public origin.
      if (request.method === 'GET' && request.url === `${origin}/api/auth/jwks`) {
        return mf.dispatchFetch(request.url);
      }
      throw new Error('Unexpected outbound network request');
    },
    serviceBindings: pages ? {
      PAGES: async request => {
        const path = new URL(request.url).pathname;
        if (path === '/sign-in.html') return new Response('owner page fixture');
        if (path === '/style.css') return new Response('owner asset fixture');
        return new Response('Not found', { status: 404 });
      },
    } : undefined,
    bindings: {
      BETTER_AUTH_URL: origin,
      PASSKEY_RP_ID: siteName,
      BETTER_AUTH_SECRET: 'test-only-auth-secret-placeholder-never-deployed',
      ADMISSION_KEYS: tickets.keys,
      ADMISSION_ISSUER: TEST_ISSUER,
      ...(whatsapp ? { WHATSAPP_RECEIVING_NUMBER: '15555550100', OMNI_INBOUND_TOKEN: inboundToken } : {}),
      ...config,
    },
  });
  runtimes.push(mf);
  return mf;
}

async function createQueryLog(db: Awaited<ReturnType<Miniflare['getD1Database']>>) {
  // The instrumented binding writes every SELECT here; the suite clears it before a route.
  await db.prepare('CREATE TABLE query_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'sql TEXT NOT NULL, token_hashes TEXT NOT NULL)').run();
}

beforeEach(async () => {
  state = resolve(await mkdtemp(`${root}/db-`));
  runtimes = [];
  runtime = await instance();
  const db = await runtime.getD1Database('DB');
  await migrate(db);
  for (const sql of clientSeedSQL(digest(cloudSecret)).split(';').filter(Boolean)) {
    await db.prepare(sql).run();
  }
  await createQueryLog(db);
  cookie = '';
  ip = 1;
});
afterEach(async () => { await Promise.all(runtimes.map(mf => mf.dispose())); });

function expectNoInternalEmail(value: string) {
  expect(value).not.toContain('@id.invalid');
  // A signed JWT still discloses its payload. Check encoded header/body tokens too.
  for (const match of value.matchAll(/[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g)) {
    let payload: unknown;
    try { payload = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')); }
    catch { continue; }
    expect(JSON.stringify(payload)).not.toContain('@id.invalid');
  }
}

async function request(path: string, body?: unknown, options: {
  mf?: Miniflare; method?: string; form?: boolean; cookie?: string; ip?: string;
  headers?: Record<string, string>;
} = {}) {
  const headers = {
    ...(options.form ? {} : { origin }), 'cf-connecting-ip': options.ip ?? `192.0.2.${ip++}`,
    cookie: options.cookie ?? cookie, accept: 'application/json', ...options.headers,
    ...(body === undefined ? {} : {
      'content-type': options.form ? 'application/x-www-form-urlencoded' : 'application/json',
    }),
  };
  const response = await (options.mf ?? runtime).dispatchFetch(`${origin}${path}`, {
    method: options.method ?? (body === undefined ? 'GET' : 'POST'), headers,
    body: body === undefined ? undefined : options.form ?
      new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
    redirect: 'manual',
  });
  // Every route exercised by this suite checks both the wire body and all response headers.
  for (const [name, value] of response.headers) {
    expectNoInternalEmail(name);
    expectNoInternalEmail(value);
  }
  expectNoInternalEmail(await response.clone().text());
  const cookies = response.headers.getSetCookie();
  const jar = new Map(cookie.split('; ').filter(Boolean).map(entry => {
    const at = entry.indexOf('=');
    return [entry.slice(0, at), entry.slice(at + 1)];
  }));
  for (const entry of cookies) {
    const [pair] = entry.split(';');
    const at = pair.indexOf('=');
    jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
  return response;
}

async function jsonOK(response: Awaited<ReturnType<typeof request>>) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  try { return JSON.parse(text); } catch { throw new Error(`Invalid JSON response: ${text}`); }
}

async function verifyIdToken(token: string, audience: string) {
  const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
  const jwks = createLocalJWKSet(await jsonOK(await request(new URL(metadata.jwks_uri).pathname)));
  return (await jwtVerify(token, jwks, { issuer: metadata.issuer, audience })).payload;
}

async function expectError(response: Awaited<ReturnType<typeof request>>, status: number, code: string) {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  expect(JSON.parse(text).code).toBe(code);
  return text;
}

/** The header that carries a fresh admission ticket: account creation is invite only. */
async function admit(claims?: Record<string, unknown>) {
  return { [ADMISSION_HEADER]: await tickets.mint(claims) };
}
async function withTicket(options: { cookie?: string; headers?: Record<string, string> }) {
  return { ...options, headers: { ...options.headers, ...(await admit()) } };
}

async function signup(oauth_query?: string) {
  const authenticator = new SoftwareAuthenticator();
  const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
    await withTicket({})));
  expect(options.authenticatorSelection.residentKey).toBe('required');
  const response = await request('/api/auth/passkey/verify-registration', {
    response: authenticator.register(options, origin), createSession: true,
    ...(oauth_query ? { oauth_query } : {}),
  });
  const result = await jsonOK(response);
  expect(JSON.stringify(result)).not.toContain('@id.invalid');
  const session = result.redirect ? await jsonOK(await request('/api/auth/get-session')) : result;
  expect(session.session.userId).toBeTruthy();
  return { authenticator, userId: session.session.userId, redirect: result.url };
}

function authorization(overrides: Record<string, string> = {}) {
  const query = new URLSearchParams({
    client_id: 'automagik-desktop', redirect_uri: 'http://127.0.0.1:53001/callback',
    response_type: 'code', scope: 'openid profile', state: 'test-state', nonce: 'test-nonce',
    code_challenge: digest(verifier), code_challenge_method: 'S256', ...overrides,
  });
  for (const [key, value] of [...query]) if (value === '') query.delete(key);
  return '/api/auth/oauth2/authorize?' + query;
}

async function authorizationResult(overrides: Record<string, string> = {}) {
  const response = await request(authorization(overrides));
  const body = await response.text();
  const target = response.headers.get('location') ?? JSON.parse(body).url;
  return { response, url: new URL(target, origin), body };
}

async function code(overrides?: Record<string, string>) {
  const result = await authorizationResult(overrides);
  expect(result.url.origin).toBe('http://127.0.0.1:53001');
  expect(result.url.searchParams.get('state')).toBe('test-state');
  expect(result.url.searchParams.has('error'), result.body).toBe(false);
  return result.url.searchParams.get('code')!;
}

function exchange(authorizationCode: string, extra: Record<string, string> = {}) {
  const body: Record<string, string> = {
    grant_type: 'authorization_code', client_id: 'automagik-desktop', code: authorizationCode,
    redirect_uri: 'http://127.0.0.1:53001/callback', code_verifier: verifier, ...extra,
  };
  for (const [key, value] of Object.entries(body)) if (value === '') delete body[key];
  return request('/api/auth/oauth2/token', body, { form: true, cookie: '' });
}

async function startWhatsApp(mf: Miniflare, oauth_query?: string, ticket: string | null | 'mint' = 'mint') {
  // A number with no account needs an admission ticket; a fresh one comes by default.
  const token = ticket === 'mint' ? await tickets.mint() : ticket;
  const response = await request('/api/auth/whatsapp/start', oauth_query ? { oauth_query } : {}, {
    mf, headers: token ? { [ADMISSION_HEADER]: token } : {},
  });
  const challengeCookie = response.headers.get('set-cookie') ?? '';
  for (const attribute of ['__Host-automagik-id-whatsapp=', 'HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=300']) {
    expect(challengeCookie).toContain(attribute);
  }
  expect(challengeCookie).not.toContain('Domain=');
  return jsonOK(response);
}

function deliver(mf: Miniflare, code: string, options: {
  eventId?: string; externalId?: string; from?: string; timestamp?: number; token?: string;
} = {}) {
  return request('/api/omni/inbound', {
    timestamp: options.timestamp ?? Date.now(),
    payload: { from: options.from ?? '15555550127', externalId: options.externalId ?? crypto.randomUUID(),
      content: { text: `Sign in to Automagik: ${code}` } },
  }, { mf, headers: {
    authorization: `Bearer ${options.token ?? inboundToken}`,
    'x-omni-event-id': options.eventId ?? crypto.randomUUID(),
  } });
}

describe('Worker + D1 identity', () => {
  test('WhatsApp full inbound flow creates a phone account and resumes signed authorization', async () => {
    const mf = await instance(true);
    const login = await authorizationResult({ prompt: 'login' });
    const started = await startWhatsApp(mf, login.url.search.slice(1));
    expect(started.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    const link = new URL(started.url);
    expect(link.origin).toBe('https://wa.me');
    expect(link.pathname).toBe('/15555550100');
    expect(link.searchParams.get('text')).toBe(`Sign in to Automagik: ${started.code}`);
    expect(started.expiresAt - Date.now()).toBeGreaterThan(290_000);
    const boundCookie = cookie;
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf })))
      .toEqual({ status: 'pending' });
    expect(await jsonOK(await deliver(mf, started.code))).toEqual({
      reply: 'Done. Go back to your browser to finish signing in to Automagik desktop.',
    });
    const status = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(status.redirect).toBe(true);
    const authorizationCode = new URL(status.url).searchParams.get('code')!;
    const tokens = await jsonOK(await exchange(authorizationCode));
    expect(tokens.id_token).toBeTruthy();
    const claims = await verifyIdToken(tokens.id_token, 'automagik-desktop');
    expect(claims[SIGN_IN_METHOD_CLAIM]).toBe('whatsapp');
    expect(claims).not.toHaveProperty('amr');
    // Requesting amr via OIDC claims parameter from a WhatsApp session must never forge passkey proof.
    const forged = await authorizationResult({
      claims: JSON.stringify({ id_token: { amr: { essential: true, values: ['webauthn'] } } }),
    });
    const forgedCode = forged.url.searchParams.get('code');
    expect(Boolean(forgedCode) || forged.url.searchParams.has('error')).toBe(true);
    if (forgedCode) {
      const forgedTokens = await jsonOK(await exchange(forgedCode));
      const forgedClaims = await verifyIdToken(forgedTokens.id_token, 'automagik-desktop');
      expect(forgedClaims[SIGN_IN_METHOD_CLAIM]).toBe('whatsapp');
      expect(forgedClaims).not.toHaveProperty('amr');
    }
    const db = await mf.getD1Database('DB');
    // A legacy session with signInMethod = NULL must emit neither amr nor sign_in_method.
    await db.prepare('UPDATE session SET signInMethod = NULL').run();
    const legacyCode = (await authorizationResult()).url.searchParams.get('code')!;
    expect(legacyCode).toBeTruthy();
    const legacyTokens = await jsonOK(await exchange(legacyCode));
    const legacyClaims = await verifyIdToken(legacyTokens.id_token, 'automagik-desktop');
    expect(legacyClaims).not.toHaveProperty('amr');
    expect(legacyClaims[SIGN_IN_METHOD_CLAIM]).toBeUndefined();
    const session = await jsonOK(await request('/api/auth/get-session', undefined, { mf }));
    expect(session.user.phoneNumber).toBe('+15555550127');
    expect(session.user.phoneNumberVerified).toBe(true);
    const replay = await request('/api/auth/whatsapp/status', undefined, { mf, cookie: boundCookie });
    expect(await jsonOK(replay)).toEqual({ status: 'expired' });
    expect(replay.headers.get('set-cookie')).toBeNull();
    const stored = await db.prepare('SELECT * FROM whatsapp_challenge').first<any>();
    expect(stored.state).toBe('used');
    expect(stored.codeHash).toHaveLength(64);
    expect(stored.cookieHash).toHaveLength(64);
    expect(JSON.stringify(stored)).not.toContain(started.code);
  });

  test('WhatsApp bearer check refuses a wrong token without consuming the proof', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    expect((await deliver(mf, started.code, { token: 'wrong-token' })).status).toBe(401);
    expect((await deliver(mf, started.code)).status).toBe(200);
  });

  test('WhatsApp timestamp window rejects history, future messages and post-life timestamps', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    const db = await mf.getD1Database('DB');
    const row = await db.prepare('SELECT createdAt, expiresAt FROM whatsapp_challenge').first<any>();
    for (const timestamp of [row.createdAt - 1, row.expiresAt + 1, Date.now() + 60_000]) {
      expect((await deliver(mf, started.code, { timestamp })).status).toBe(204);
    }
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf })))
      .toEqual({ status: 'pending' });
    expect((await deliver(mf, started.code)).status).toBe(200);
  });

  test('WhatsApp expired proof gives the expiry reply for a delayed in-window message', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    const db = await mf.getD1Database('DB');
    const row = await db.prepare('SELECT createdAt FROM whatsapp_challenge').first<any>();
    await db.prepare('UPDATE whatsapp_challenge SET expiresAt = createdAt').run();
    expect(await jsonOK(await deliver(mf, started.code, { timestamp: row.createdAt })))
      .toEqual({ reply: 'That code expired. Start again on the sign-in page.' });
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf })))
      .toEqual({ status: 'expired' });
  });

  test('WhatsApp event and external IDs are independently idempotent and code cannot be reused', async () => {
    const mf = await instance(true);
    const first = await startWhatsApp(mf);
    const originalCookie = cookie;
    const eventId = crypto.randomUUID();
    const externalId = crypto.randomUUID();
    expect((await deliver(mf, first.code, { eventId, externalId })).status).toBe(200);
    const firstUser = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    cookie = '';
    const second = await startWhatsApp(mf);
    expect((await deliver(mf, second.code, { eventId })).status).toBe(204);
    expect((await deliver(mf, second.code, { externalId })).status).toBe(204);
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf })))
      .toEqual({ status: 'pending' });
    expect((await deliver(mf, first.code, { from: '15555550128' })).status).toBe(204);
    const replay = await request('/api/auth/whatsapp/status', undefined, { mf, cookie: originalCookie });
    expect(await jsonOK(replay)).toEqual({ status: 'expired' });
    expect(replay.headers.get('set-cookie')).toBeNull();
    expect(firstUser.user.id).toBeTruthy();
  });

  test('WhatsApp accepts numeric sender IDs and phone JIDs, refusing all privacy and non-phone IDs', async () => {
    const mf = await instance(true);
    for (const from of ['15555550129', phoneJid('15555550130')]) {
      cookie = '';
      const started = await startWhatsApp(mf);
      expect((await deliver(mf, started.code, { from })).status).toBe(200);
      await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
      const session = await jsonOK(await request('/api/auth/get-session', undefined, { mf }));
      expect(session.user.phoneNumber).toBe(`+${from.split('@')[0]}`);
    }
    cookie = '';
    const started = await startWhatsApp(mf);
    for (const from of ['15555550129@lid', '15555550129@other.example.com', 'opaque@lid',
      'not-a-number', phoneJid('abc'), '+15555550129', phoneJid('15555550129:2'), '0123456789']) {
      const response = await deliver(mf, started.code, { from });
      expect(response.status, from).toBe(204);
      expect(await response.text()).toBe('');
    }
  });

  test('WhatsApp per-sender rate limit persists across isolated runtimes sharing D1', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    const unknown = started.code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
    for (let i = 0; i < 10; i++) expect((await deliver(mf, unknown)).status).toBe(204);
    const peer = await instance(true);
    expect((await deliver(peer, started.code)).status).toBe(204);
    expect((await deliver(peer, started.code, { from: '15555550131' })).status).toBe(200);
  });

  test('WhatsApp per-challenge rate limit suppresses repeated expiry replies', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    const db = await mf.getD1Database('DB');
    const row = await db.prepare('SELECT createdAt FROM whatsapp_challenge').first<any>();
    await db.prepare('UPDATE whatsapp_challenge SET expiresAt = createdAt').run();
    for (let i = 0; i < 3; i++) {
      expect((await deliver(mf, started.code, { timestamp: row.createdAt, from: `1555555014${i}` })).status).toBe(200);
    }
    expect((await deliver(mf, started.code, { timestamp: row.createdAt, from: '15555550149' })).status).toBe(204);
  });

  test('WhatsApp concurrent inbound proofs consume a challenge only once', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    const responses = await Promise.all([
      deliver(mf, started.code, { from: '15555550150' }),
      deliver(mf, started.code, { from: '15555550151' }),
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 204]);
    const signedIn = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(signedIn.user.id).toBeTruthy();
    const replay = await request('/api/auth/whatsapp/status', undefined, { mf });
    expect(await jsonOK(replay)).toEqual({ status: 'expired' });
    expect(replay.headers.get('set-cookie')).toBeNull();
  });

  test('WhatsApp proof signs in its phone account and never links the current passkey account', async () => {
    const { userId } = await signup();
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    expect((await deliver(mf, started.code)).status).toBe(200);
    const phone = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(phone.user.id).not.toBe(userId);
    const db = await mf.getD1Database('DB');
    expect(await db.prepare('SELECT phoneNumber FROM user WHERE id = ?').bind(userId).first())
      .toEqual({ phoneNumber: null });
    await db.prepare('UPDATE user SET phoneNumberVerified = 0 WHERE id = ?').bind(phone.user.id).run();
    cookie = '';
    const again = await startWhatsApp(mf);
    expect((await deliver(mf, again.code)).status).toBe(200);
    const existing = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(existing.user.id).toBe(phone.user.id);
    const verified = await jsonOK(await request('/api/auth/get-session', undefined, { mf }));
    expect(verified.user.phoneNumberVerified).toBe(true);
    expect((await db.prepare('SELECT count(*) AS n FROM user WHERE phoneNumber IS NOT NULL').first<any>()).n).toBe(1);
  });

  test('phone linking flags cannot select an account through WhatsApp start', async () => {
    await signup();
    const mf = await instance(true);
    for (const body of [{ phoneNumber: '+15555550127' }, { updatePhoneNumber: true },
      { userId: 'chosen-user' }, { linkAccount: true }]) {
      const response = await request('/api/auth/whatsapp/start', body, { mf });
      expect(response.status).toBe(400);
      expect((await response.json() as any).code).toBe('INVALID_REQUEST');
    }
  });

  test('WhatsApp status needs the challenge cookie, blocks cross-site polls and forbids public POST', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    expect((await deliver(mf, started.code)).status).toBe(200);
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: '' })))
      .toEqual({ status: 'expired' });
    expect((await request('/api/auth/whatsapp/status', undefined, {
      mf, headers: { 'sec-fetch-site': 'cross-site' },
    })).status).toBe(403);
    expect((await request('/api/auth/whatsapp/status', {}, { mf })).status).toBe(404);
    expect((await request('/api/auth/whatsapp/status', undefined, { mf })).status).toBe(200);
  });

  test('WhatsApp is off unless both config values exist and outbound phone routes stay absent', async () => {
    for (const config of [{ OMNI_INBOUND_TOKEN: '' }, { WHATSAPP_RECEIVING_NUMBER: '' }] as Record<string, string>[]) {
      const mf = await instance(true, undefined, false, config);
      expect((await request('/api/auth/whatsapp/start', {}, { mf })).status).toBe(404);
      expect((await request('/api/auth/whatsapp/status', undefined, { mf })).status).toBe(404);
      expect((await deliver(mf, 'AAAAAA')).status).toBe(404);
    }
    const mf = await instance(true);
    expect(await jsonOK(await request('/api/id/config', undefined, { mf })))
      .toEqual({ phoneEnabled: false, whatsappEnabled: true });
    for (const path of ['/phone-number/send-otp', '/phone-number/verify', '/sign-in/phone-number']) {
      expect((await request(`/api/auth${path}`, {}, { mf })).status).toBe(404);
    }
    expect((await request('/api/auth/whatsapp/start', { oauth_query: 'invalid' }, { mf })).status).toBe(400);
  });
  test('registering with a session creates a fresh user and preserves the original passkey owner', async () => {
    const first = await signup();
    const second = await signup(); // Deliberately keep the first session cookie in both requests.
    expect(second.userId).not.toBe(first.userId);
    const db = await runtime.getD1Database('DB');
    const owners = await db.prepare('SELECT userId, count(*) AS n FROM passkey GROUP BY userId').all<{
      userId: string; n: number;
    }>();
    expect(owners.results).toHaveLength(2);
    expect(owners.results.find(owner => owner.userId === first.userId)?.n).toBe(1);
    expect(owners.results.find(owner => owner.userId === second.userId)?.n).toBe(1);
    const current = await jsonOK(await request('/api/auth/get-session'));
    expect(current.user.id).toBe(second.userId);
  });

  test.each([
    ['leading space', ' ', ''], ['trailing space', '', ' '], ['spaces around name', ' ', ' '],
    ['leading tab', '\t', ''], ['trailing tab', '', '\t'], ['tabs around name', '\t', '\t'],
  ].flatMap(([label, before, after]) => ['options', 'verification', 'both'].map(step => ({
    label, before, after, step,
  }))))('registration ignores whitespace session cookies: $label in $step', async ({ before, after, step }) => {
    const first = await signup();
    const originalCookie = cookie;
    const spaced = (value: string) => value.split(';').map(pair => {
      const at = pair.indexOf('=');
      return `${before}${pair.slice(0, at).trim()}${after}${pair.slice(at)}`;
    }).join(';');
    // Prove that the same spelling authenticates on a route which accepts sessions.
    expect((await jsonOK(await request('/api/auth/get-session', undefined, {
      cookie: spaced(originalCookie),
    }))).user.id).toBe(first.userId);
    const headers = { aUtHoRiZaTiOn: '\t Bearer unused-session-header \t' };
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined, {
      cookie: step === 'verification' ? originalCookie : spaced(originalCookie),
      headers: { ...headers, ...(await admit()) },
    }));
    const second = await jsonOK(await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
    }, { cookie: step === 'options' ? cookie : spaced(cookie), headers }));
    expect(second.session.userId).not.toBe(first.userId);
    const db = await runtime.getD1Database('DB');
    expect((await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?')
      .bind(first.userId).first<{ n: number }>())!.n).toBe(1);
    expect((await db.prepare('SELECT count(*) AS n FROM user').first<{ n: number }>())!.n).toBe(2);
  });

  test.each(['first', 'second'])('registration strips a session on the $0 Cookie header line', async position => {
    const first = await signup();
    const originalCookie = cookie;
    const duplicateCookie = (value: string) => position === 'first'
      ? { cookie: value, headers: { Cookie: 'unrelated=kept' } }
      : { cookie: 'unrelated=kept', headers: { Cookie: value } };
    expect((await jsonOK(await request('/api/auth/get-session', undefined,
      duplicateCookie(originalCookie)))).user.id).toBe(first.userId);
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket(duplicateCookie(originalCookie))));
    const second = await jsonOK(await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
    }, duplicateCookie(cookie)));
    expect(second.session.userId).not.toBe(first.userId);
  });

  test('session cookie names are case-sensitive in Better Call', async () => {
    const first = await signup();
    const differentCase = cookie.replace(/session_token/g, 'SESSION_TOKEN');
    expect(await jsonOK(await request('/api/auth/get-session', undefined, { cookie: differentCase }))).toBeNull();
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket({ cookie: differentCase })));
    const second = await jsonOK(await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
    }, { cookie: cookie.replace(/session_token/g, 'SESSION_TOKEN') }));
    expect(second.session.userId).not.toBe(first.userId);
  });

  test('internal email stays out of response headers and bodies, including encoded JWTs', async () => {
    const { userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const stored = await db.prepare('SELECT email FROM user WHERE id = ?').bind(userId)
      .first<{ email: string }>();
    expect(stored!.email).toMatch(/@id\.invalid$/);
    const session = await request('/api/auth/get-session');
    expect(session.status).toBe(200);
    expect(session.headers.get('set-auth-jwt')).toBeNull();
    expect(session.headers.get('access-control-expose-headers') ?? '').not.toContain('set-auth-jwt');
    expect((await session.json() as any).user.email).toBeUndefined();
    // Existing-account registration options must not use the internal email as a display name.
    await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined, await withTicket({})));
  });

  test.each([
    '/.well-known/openid-configuration',
    '/api/auth/.well-known/openid-configuration',
    '/.well-known/oauth-authorization-server/api/auth',
  ])('OpenID discovery advertises step-up claims at %s', async path => {
      const response = await request(path);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toContain('public, max-age=15');
      const metadata = await jsonOK(response);
      expect(metadata.claims_supported).toEqual(expect.arrayContaining(['sub', 'auth_time', 'amr']));
      expect(metadata.claims_supported).toEqual([...new Set(metadata.claims_supported)]);
    });

  test('software passkey signup, sign-in, native S256 code flow, JWKS, ID token and userinfo', async () => {
    const { authenticator, userId } = await signup();
    cookie = '';
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    expect(options.allowCredentials ?? []).toEqual([]); // discoverable credentials / conditional UI
    await jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(options, origin),
    }));
    const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
    // The issuer every product stores with the subject; DEPLOY.md's check names this string.
    expect(metadata.issuer).toBe('https://id.automagik.si/api/auth');
    expect(metadata.code_challenge_methods_supported).toEqual(['S256']);
    expect(metadata.registration_endpoint).toBeUndefined();
    for (const field of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint',
      'revocation_endpoint', 'end_session_endpoint', 'jwks_uri']) expect(metadata[field]).toBeTruthy();
    const tokens = await jsonOK(await exchange(await code()));
    const jwks = await jsonOK(await request(new URL(metadata.jwks_uri).pathname));
    const verified = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: metadata.issuer, audience: 'automagik-desktop',
    });
    expect(verified.payload.sub).toBe(userId);
    expect(verified.payload.nonce).toBe('test-nonce');
    expect(verified.payload.exp! * 1000).toBeGreaterThan(Date.now());
    expect(verified.payload.email).toBeUndefined();
    await expect(jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: 'https://wrong.example.com', audience: 'automagik-desktop',
    })).rejects.toThrow();
    await expect(jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: metadata.issuer, audience: 'another-client',
    })).rejects.toThrow();
    await expect(jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: metadata.issuer, audience: 'automagik-desktop',
      currentDate: new Date(verified.payload.exp! * 1000 + 1000),
    })).rejects.toThrow();
    const user = await jsonOK(await request('/api/auth/oauth2/userinfo', undefined, {
      headers: { authorization: `Bearer ${tokens.access_token}` }, cookie: '',
    }));
    expect(user.sub).toBe(userId);
    expect(user.email).toBeUndefined();
    expect((await request('/api/auth/oauth2/revoke', {
      client_id: 'automagik-desktop', token: tokens.access_token,
    }, { form: true, cookie: '' })).status).toBe(200);
    const db = await runtime.getD1Database('DB');
    expect((await db.prepare('SELECT count(*) AS n FROM session').first<{ n: number }>())!.n)
      .toBeGreaterThan(0);
    expect((await db.prepare('SELECT count(*) AS n FROM passkey').first<{ n: number }>())!.n).toBe(1);
    const logout = await request('/api/auth/oauth2/end-session', {
      id_token_hint: tokens.id_token, client_id: 'automagik-desktop',
    });
    expect(logout.status).toBe(200);
    expect(await jsonOK(await request('/api/auth/get-session'))).toBeNull();
  });

  test('registered native loopback accepts arbitrary port; localhost, non-loopback and unregistered paths fail', async () => {
    await signup();
    expect((await authorizationResult()).url.searchParams.get('code')).toBeTruthy();
    for (const uri of ['http://localhost:53001/callback', 'http://example.com:53001/callback',
      'http://127.0.0.1:53001/unregistered', 'https://attacker.example.com/callback']) {
      const response = await request(authorization({ redirect_uri: uri }));
      const body = await response.text();
      if (response.status === 200) {
        const errorURL = new URL(JSON.parse(body).url);
        expect(errorURL.origin).toBe(origin);
        expect(errorURL.searchParams.has('error')).toBe(true);
        expect(errorURL.searchParams.has('code')).toBe(false);
      } else expect(response.status, body).toBeGreaterThanOrEqual(400);
      expect(response.headers.get('location')).toBeNull();
    }
    // A registered localhost URI still does not receive the IP-literal port exception.
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE oauthClient SET redirectUris = ? WHERE clientId = ?')
      .bind(JSON.stringify(['http://localhost:49152/callback']), 'automagik-desktop').run();
    const localhost = await authorizationResult({ redirect_uri: 'http://localhost:53001/callback' });
    expect(localhost.url.origin).toBe(origin);
    expect(localhost.url.searchParams.has('error')).toBe(true);
  });

  test('plain and missing PKCE fail for native and confidential clients', async () => {
    await signup();
    for (const client of [
      { client_id: 'automagik-desktop', redirect_uri: 'http://127.0.0.1:53001/callback' },
      { client_id: 'automagik-cloud', redirect_uri: 'https://cloud.example.com/auth/callback' },
    ]) {
      const plain = await authorizationResult({ ...client, code_challenge_method: 'plain' });
      expect(plain.url.searchParams.has('error')).toBe(true);
      expect(plain.url.searchParams.has('code')).toBe(false);
      const missing = await authorizationResult({ ...client, code_challenge: '', code_challenge_method: '' });
      expect(missing.url.searchParams.get('error')).toBe('invalid_request');
      expect(missing.url.searchParams.get('error_description')).toContain('pkce');
      expect(missing.url.searchParams.has('code')).toBe(false);
    }
  });

  test('Cloud confidential client requires its secret and completes S256 exchange', async () => {
    await signup();
    const result = await authorizationResult({
      client_id: 'automagik-cloud', redirect_uri: 'https://cloud.example.com/auth/callback',
    });
    expect(result.url.searchParams.has('error'), result.url.searchParams.get('error_description') ?? '')
      .toBe(false);
    const authorizationCode = result.url.searchParams.get('code')!;
    expect(authorizationCode).toBeTruthy();
    const body = {
      grant_type: 'authorization_code', client_id: 'automagik-cloud', code: authorizationCode,
      redirect_uri: 'https://cloud.example.com/auth/callback', code_verifier: verifier,
    };
    const unauthenticated = await request('/api/auth/oauth2/token', body, { form: true, cookie: '' });
    // extractClientCredentials selects method none; validateClientCredentials rejects the mismatch.
    // throwInvalidClient returns 400 without an attempted Basic authentication challenge.
    expect(unauthenticated.status).toBe(400);
    expect(await unauthenticated.json()).toEqual({
      error: 'invalid_client',
      error_description: 'client registered for client_secret_basic cannot use none',
    });
    const tokens = await jsonOK(await request('/api/auth/oauth2/token', body, {
      form: true, cookie: '', headers: {
        authorization: `Basic ${Buffer.from(`automagik-cloud:${cloudSecret}`).toString('base64')}`,
      },
    }));
    expect(tokens.id_token).toBeTruthy();
  });

  test('missing verifier, wrong verifier, replayed code and expired code fail', async () => {
    await signup();
    expect((await exchange(await code(), { code_verifier: '' })).status).toBe(400);
    expect((await exchange(await code(), { code_verifier: 'b'.repeat(64) })).status).toBe(400);
    const once = await code();
    await jsonOK(await exchange(once));
    expect((await exchange(once)).status).toBe(400);
    const expired = await code();
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE verification SET expiresAt = ?').bind(0).run();
    expect((await exchange(expired)).status).toBe(400);
  });

  test('P0 authorization code permits one concurrent exchange', async () => {
    await signup();
    const once = await code();
    const answers = await Promise.all([exchange(once), exchange(once)]);
    expect(answers.map(answer => answer.status).sort()).toEqual([200, 400]);
    const denied = await answers.find(answer => answer.status === 400)!.json() as { error: string };
    expect(denied.error).toBe('invalid_grant');
  });

  test('P0 passkey sign-in challenge permits one concurrent verification', async () => {
    const { authenticator } = await signup();
    cookie = '';
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    const assertion = authenticator.authenticate(options, origin);
    // Both requests carry the exact cookie that issued the challenge.
    const signInCookie = cookie;
    const answers = await Promise.all([1, 2].map(() => request('/api/auth/passkey/verify-authentication',
      { response: assertion }, { cookie: signInCookie })));
    expect(answers.map(answer => answer.status).sort()[0]).toBe(200);
    expect(answers.filter(answer => answer.status === 200)).toHaveLength(1);
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT count(*) AS n FROM session').first('n')).toBe(2);
  });

  test('passkey wrong origin and challenge replay fail', async () => {
    const authenticator = new SoftwareAuthenticator();
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket({})));
    const registration = authenticator.register(options, 'https://wrong.example.com');
    expect((await request('/api/auth/passkey/verify-registration', { response: registration })).status).toBe(400);
    expect((await request('/api/auth/passkey/verify-registration', {
      response: authenticator.register(options, origin),
    })).status).toBe(400);
  });

  test('unsupported sign-in, sign-up, password reset, social and public registration routes are absent', async () => {
    for (const path of ['/sign-up/email', '/sign-in/email', '/sign-in/social', '/request-password-reset',
      '/oauth2/register', '/oauth2/create-client', '/sign-in/phone-number',
      '/organization/create', '/organization/accept-invitation', '/device/token', '/oauth2/introspect']) {
      expect((await request(`/api/auth${path}`, {})).status).toBe(404);
    }
    expect((await request('/api/auth/oauth2/register', {
      client_name: 'Unreviewed client', application_type: 'web',
      redirect_uris: ['https://unreviewed.example.com/callback'],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code'],
    })).status).toBe(404);
  });

  test('login redirects carry a signed query; continue resumes it after signup', async () => {
    const login = await authorizationResult();
    expect(login.url.pathname).toBe('/sign-in');
    for (const key of ['client_id', 'scope', 'state', 'nonce', 'exp', 'sig']) {
      expect(login.url.searchParams.get(key)).toBeTruthy();
    }
    const oauth_query = login.url.search.slice(1);
    const client = await jsonOK(await request('/api/auth/oauth2/public-client-prelogin', {
      client_id: 'automagik-desktop', oauth_query,
    }));
    expect(client.client_name).toBe('Automagik desktop');
    await signup();
    const continued = await jsonOK(await request('/api/auth/oauth2/continue', { oauth_query, selected: true }));
    expect(new URL(continued.url).searchParams.get('code')).toBeTruthy();
    expect((await request('/api/auth/oauth2/continue', {
      oauth_query: oauth_query.replace('test-state', 'tampered-state'),
      selected: true,
    })).status).toBe(400);
  });

  test('fresh passkey signup resumes a signed prompt=login query', async () => {
    const login = await authorizationResult({ prompt: 'login' });
    expect(login.url.pathname).toBe('/sign-in');
    const registration = await signup(login.url.search.slice(1));
    expect(registration.redirect).toBeTruthy();
    expect(new URL(registration.redirect).searchParams.get('code')).toBeTruthy();
  });

  test('an auth endpoint D1 fault returns a generic 500 without console output', async () => {
    const login = await authorizationResult({ prompt: 'login' });
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket({})));
    const db = await runtime.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER fail_authorization_code BEFORE INSERT ON verification
      WHEN json_valid(NEW.value) AND json_extract(NEW.value, '$.type') = 'authorization_code'
      BEGIN SELECT RAISE(ABORT, 'test storage unavailable'); END`).run();

    let output!: Promise<string[]>;
    const mf = await instance(false, undefined, false, {}, (stdout, stderr) => {
      output = Promise.all([readStream(stdout), readStream(stderr)]);
    });
    const response = await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
      oauth_query: login.url.search.slice(1),
    }, { mf });
    await mf.dispose();
    runtimes.pop();
    expect(await output).toEqual(['', '']);
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(await response.text()).toBe('Internal Server Error');
    expect(await db.prepare('SELECT state FROM admission_ticket').first('state')).toBe('used');
    // The credential was saved before OAuth failed. The diagnostic must keep a 500 for this case.
    const reads = await db.prepare("SELECT count(*) AS n FROM query_log WHERE sql LIKE '%AS saved%'").first('n');
    expect(reads).toBe(2); // Before registration and again after the fault.
  });

  test('account creation can resume prompt=create with an explicit created continuation', async () => {
    const login = await authorizationResult({ prompt: 'create' });
    expect(login.url.pathname).toBe('/sign-in');
    await signup();
    const continued = await jsonOK(await request('/api/auth/oauth2/continue', {
      created: true, oauth_query: login.url.search.slice(1),
    }));
    expect(new URL(continued.url).searchParams.get('code')).toBeTruthy();
  });

  test('third-party consent shows verified client metadata and requires acceptance', async () => {
    await signup();
    const db = await runtime.getD1Database('DB');
    await db.prepare(`INSERT INTO oauthClient
      (id, clientId, name, applicationType, tokenEndpointAuthMethod, redirectUris,
       scopes, grantTypes, responseTypes, skipConsent, requirePKCE)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      'test-third-party', 'test-third-party', 'Example third party', 'web', 'none',
      JSON.stringify(['https://third.example.com/callback']),
      JSON.stringify(['openid', 'profile']), JSON.stringify(['authorization_code']),
      JSON.stringify(['code']), 0, 1,
    ).run();
    const consent = await authorizationResult({
      client_id: 'test-third-party', redirect_uri: 'https://third.example.com/callback',
    });
    expect(consent.url.pathname).toBe('/consent');
    expect(consent.url.searchParams.get('scope')).toBe('openid profile');
    expect(consent.url.searchParams.has('code')).toBe(false);
    const oauth_query = consent.url.search.slice(1);
    const client = await jsonOK(await request('/api/auth/oauth2/public-client-prelogin', {
      client_id: 'test-third-party', oauth_query,
    }));
    expect(client.client_name).toBe('Example third party');
    const accepted = await jsonOK(await request('/api/auth/oauth2/consent', { accept: true, oauth_query }));
    expect(new URL(accepted.url).searchParams.get('code')).toBeTruthy();
    const next = await authorizationResult({
      client_id: 'test-third-party', redirect_uri: 'https://third.example.com/callback', prompt: 'consent',
    });
    const denied = await jsonOK(await request('/api/auth/oauth2/consent', {
      accept: false, oauth_query: next.url.search.slice(1),
    }));
    expect(new URL(denied.url).searchParams.get('error')).toBe('access_denied');
    expect((await request('/api/auth/oauth2/consent', { accept: true, oauth_query }, { cookie: '' })).status)
      .toBe(401);
  });

  test.each([true, false])('P0 prompt=login max_age=0 requires a fresh passkey with skipConsent=%s',
    async skip => {
      const { authenticator, userId } = await signup();
      const db = await runtime.getD1Database('DB');
      if (!skip) {
        await db.prepare('UPDATE oauthClient SET skipConsent = 0 WHERE clientId = ?').bind('automagik-desktop').run();
        const consent = await authorizationResult();
        expect(consent.url.pathname).toBe('/consent');
        await jsonOK(await request('/api/auth/oauth2/consent', {
          accept: true, oauth_query: consent.url.search.slice(1),
        }));
        expect(await db.prepare('SELECT count(*) AS n FROM oauthConsent').first('n')).toBe(1);
      }
      expect((await authorizationResult()).url.searchParams.get('code')).toBeTruthy();
      const started = Math.floor(Date.now() / 1000);
      await db.prepare('UPDATE session SET createdAt = ?').bind((started - 60) * 1000).run();
      const nonce = crypto.randomUUID();
      const login = await authorizationResult({ prompt: 'login', max_age: '0', nonce });
      expect(login.url.pathname).toBe('/sign-in');
      expect(login.url.searchParams.has('code')).toBe(false);
      const oauth_query = login.url.search.slice(1);
      const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
      const after = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
        response: authenticator.authenticate(options, origin), oauth_query,
      }));
      const callback = new URL(after.url);
      expect(callback.origin).toBe('http://127.0.0.1:53001');
      const issued = await jsonOK(await exchange(callback.searchParams.get('code')!));
      const claims = await verifyIdToken(issued.id_token, 'automagik-desktop');
      expect(claims).toMatchObject({
        sub: userId, nonce, auth_time: expect.any(Number), amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey',
      });
      expect(claims.auth_time).toBeGreaterThanOrEqual(started);
    });

  test.each([
    { clientId: 'arca', method: 'client_secret_basic' },
    { clientId: 'automagik-cloud', method: 'client_secret_post' },
  ] as const)('$clientId step-up with $method and multiple reviewed callbacks', async ({ clientId, method }) => {
    const secret = randomBytes(32).toString('base64url');
    const wrongSecret = randomBytes(32).toString('base64url');
    const redirectUris = ['https://app.example.com/v1/oidc/callback', 'https://admin.example.com/admin/oidc/callback'];
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare("SELECT disabled, clientSecret FROM oauthClient WHERE clientId = 'arca'").first())
      .toEqual({ disabled: 1, clientSecret: null });
    const seed = clientSeedSQL(digest(cloudSecret), {
      [clientId]: { redirectUris, secretHash: digest(secret), tokenEndpointAuthMethod: method },
    });
    await db.batch(seed.split(';').filter(sql => sql.trim()).map(sql => db.prepare(sql)));
    expect(await db.prepare('SELECT disabled, skipConsent, tokenEndpointAuthMethod, redirectUris ' +
      'FROM oauthClient WHERE clientId = ?').bind(clientId).first()).toEqual({
      disabled: 0, skipConsent: Number(clientId === 'automagik-cloud'),
      tokenEndpointAuthMethod: method, redirectUris: JSON.stringify(redirectUris),
    });

    const { authenticator, userId } = await signup();
    const basic = (value: string) => ({ authorization: 'Basic ' + Buffer.from(clientId + ':' + value).toString('base64') });
    const post = method === 'client_secret_post';
    const formToken = (form: Record<string, string>, headers?: Record<string, string>) =>
      request('/api/auth/oauth2/token', { client_id: clientId, ...form }, { form: true, cookie: '', headers });
    const authenticatedToken = (form: Record<string, string>) => post
      ? formToken({ ...form, client_secret: secret })
      : formToken(form, basic(secret));
    const assertInvalidClient = async (response: Awaited<ReturnType<typeof request>>, status: number) => {
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: 'invalid_client' });
    };

    for (const redirectUri of redirectUris) {
      const started = Math.floor(Date.now() / 1000);
      await db.prepare('UPDATE session SET createdAt = ?').bind((started - 60) * 1000).run();
      const nonce = crypto.randomUUID();
      const login = await authorizationResult({
        client_id: clientId, redirect_uri: redirectUri, scope: 'openid profile offline_access',
        prompt: 'login', max_age: '0', nonce,
      });
      expect(login.url.pathname).toBe('/sign-in');
      expect(login.url.searchParams.has('code')).toBe(false);
      const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
      const after = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
        response: authenticator.authenticate(options, origin), oauth_query: login.url.search.slice(1),
      }));
      let callback = new URL(after.url, origin);
      if (redirectUri === redirectUris[0] && clientId === 'arca') {
        expect(callback.pathname).toBe('/consent');
        const accepted = await jsonOK(await request('/api/auth/oauth2/consent', {
          accept: true, oauth_query: callback.search.slice(1),
        }));
        callback = new URL(accepted.url);
      }
      expect(callback.origin + callback.pathname).toBe(redirectUri);
      expect(callback.searchParams.get('state')).toBe('test-state');
      const authorizationCode = callback.searchParams.get('code');
      expect(authorizationCode).toBeTruthy();
      const form = {
        grant_type: 'authorization_code', code: authorizationCode!, redirect_uri: redirectUri, code_verifier: verifier,
      };
      await assertInvalidClient(await formToken(form), 400);
      if (post) {
        await assertInvalidClient(await formToken({ ...form, client_secret: wrongSecret }), 400);
        await assertInvalidClient(await formToken(form, basic(secret)), 401);
      } else {
        await assertInvalidClient(await formToken(form, basic(wrongSecret)), 401);
      }

      const issued = await jsonOK(await authenticatedToken(form));
      const claims = await verifyIdToken(issued.id_token, clientId);
      expect(claims).toMatchObject({ sub: userId, nonce, amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey' });
      expect(claims.auth_time).toBeGreaterThanOrEqual(started);

      expect(issued.refresh_token).toBeTruthy();
      const renewed = await jsonOK(await authenticatedToken({
        grant_type: 'refresh_token', refresh_token: issued.refresh_token,
      }));
      const refreshed = await verifyIdToken(renewed.id_token, clientId);
      expect(refreshed).not.toHaveProperty('amr');
      expect(refreshed[SIGN_IN_METHOD_CLAIM]).toBeUndefined();
    }
  });

  test('realism-bench exchanges a passkey code for openid only and refuses refresh grants', async () => {
    const clientId = 'realism-bench';
    const redirectUri = 'https://bench.example.com/oidc/callback';
    const secret = randomBytes(32).toString('base64url');
    const db = await runtime.getD1Database('DB');
    const seed = clientSeedSQL(digest(cloudSecret), {
      [clientId]: { redirectUris: [redirectUri], secretHash: digest(secret), disabled: false },
    });
    await db.batch(seed.split(';').filter(sql => sql.trim()).map(sql => db.prepare(sql)));

    const { authenticator, userId } = await signup();
    cookie = '';
    const auth = { client_id: clientId, redirect_uri: redirectUri, scope: 'openid' };
    const login = await authorizationResult(auth);
    expect(login.url.pathname).toBe('/sign-in');
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    const signedIn = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(options, origin), oauth_query: login.url.search.slice(1),
    }));
    const consent = new URL(signedIn.url, origin);
    expect(consent.pathname).toBe('/consent');
    expect(consent.searchParams.get('scope')).toBe('openid');
    expect(consent.searchParams.has('code')).toBe(false);
    const accepted = await jsonOK(await request('/api/auth/oauth2/consent', {
      accept: true, oauth_query: consent.search.slice(1),
    }));
    const callback = new URL(accepted.url);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get('state')).toBe('test-state');
    const authorizationCode = callback.searchParams.get('code');
    expect(authorizationCode).toBeTruthy();

    const headers = { authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64') };
    const token = (body: Record<string, string>) =>
      request('/api/auth/oauth2/token', body, { form: true, cookie: '', headers });
    const issued = await jsonOK(await token({
      grant_type: 'authorization_code', code: authorizationCode!, redirect_uri: redirectUri, code_verifier: verifier,
    }));
    expect(issued).toMatchObject({ scope: 'openid', access_token: expect.any(String) });
    expect(issued).not.toHaveProperty('refresh_token');
    const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
    const jwks = createLocalJWKSet(await jsonOK(await request(new URL(metadata.jwks_uri).pathname)));
    const { payload } = await jwtVerify(issued.id_token, jwks, {
      algorithms: ['EdDSA'], issuer: metadata.issuer, audience: clientId,
    });
    expect(payload).toMatchObject({
      sub: userId, nonce: 'test-nonce', amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey',
    });
    for (const claim of ['name', 'email', 'email_verified', 'phone', 'phone_number', 'phone_number_verified']) {
      expect(payload).not.toHaveProperty(claim);
    }

    for (const scope of ['profile', 'offline_access']) {
      const denied = await authorizationResult({ ...auth, scope: 'openid ' + scope });
      expect(denied.url.origin + denied.url.pathname).toBe(redirectUri);
      expect(denied.url.searchParams.get('error')).toBe('invalid_scope');
      expect(denied.url.searchParams.has('code')).toBe(false);
    }
    const denied = await token({ grant_type: 'refresh_token', refresh_token: issued.access_token });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: 'unauthorized_client' });
  });

  test('D1 challenges and sessions work in a separate runtime', async () => {
    const authenticator = new SoftwareAuthenticator();
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket({})));
    const db = await runtime.getD1Database('DB');
    expect((await db.prepare('SELECT count(*) AS n FROM verification').first<{ n: number }>())!.n)
      .toBeGreaterThan(0);
    const peer = await instance();
    const registration = await jsonOK(await request('/api/auth/passkey/verify-registration', {
      response: authenticator.register(options, origin), createSession: true,
    }, { mf: peer }));
    const session = await jsonOK(await request('/api/auth/get-session'));
    expect(session.user.id).toBe(registration.session.userId);
    expect(session.user.email).toBeUndefined();
  });

  test('pages are owner placeholders; phone routes are off without config', async () => {
    for (const path of ['/sign-in', '/consent']) {
      const response = await request(path);
      expect(response.status).toBe(501);
      expect(await response.text()).toBe('page not built yet');
    }
    expect(await jsonOK(await request('/api/id/config'))).toEqual({ phoneEnabled: false, whatsappEnabled: false });
    for (const path of ['/phone-number/send-otp', '/phone-number/verify']) {
      expect((await request(`/api/auth${path}`, {})).status).toBe(404);
    }
  });

  test('owner pages and supporting assets are served while an absent page stays 501', async () => {
    const pages = await instance(false, undefined, true);
    const response = await request('/sign-in?state=opaque', undefined, { mf: pages });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('owner page fixture');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect((await request('/consent', undefined, { mf: pages })).status).toBe(501);
    expect(await (await request('/style.css', undefined, { mf: pages })).text()).toBe('owner asset fixture');
  });

  test('direct .html paths answer 404, so a page is only ever served with its headers', async () => {
    const pages = await instance(false, undefined, true);
    for (const path of ['/sign-in.html', '/consent.html', '/sign-in.html?state=opaque', '/sign-in.html/',
      '/SIGN-IN.HTML', '/sign-in%2Ehtml', '/sign-in.htm', '/assets/other.html', '/%ff.html']) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = await request(path, undefined, { mf: pages, method });
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(await response.text(), `${method} ${path}`).not.toContain('owner page fixture');
      }
    }
    // The page's own address and its files are untouched.
    const page = await request('/sign-in', undefined, { mf: pages });
    expect(page.status).toBe(200);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect((await request('/style.css', undefined, { mf: pages })).status).toBe(200);
  });

  test('D1 rate limit survives a second isolated runtime sharing the database', async () => {
    for (let i = 0; i < 60; i++) {
      expect((await request('/api/auth/get-session', undefined, { ip: '192.0.2.201' })).status).toBe(200);
    }
    const peer = await instance();
    const limited = await request('/api/auth/get-session', undefined, { mf: peer, ip: '192.0.2.201' });
    expect(limited.status).toBe(429);
    const independent = await request('/api/auth/get-session', undefined, { mf: peer, ip: '192.0.2.202' });
    expect(independent.status).toBe(200);
    const db = await peer.getD1Database('DB');
    const counts = await db.prepare('SELECT count FROM rateLimit ORDER BY count').all<{ count: number }>();
    expect(counts.results.map(row => row.count)).toEqual([1, 60]);
  });
});

describe('passkey site name', () => {
  async function at(mf: Miniflare, base: string, path: string) {
    return mf.dispatchFetch(`${base}${path}`, {
      headers: { origin: base, accept: 'application/json', 'cf-connecting-ip': `192.0.2.${ip++}`,
        ...(path.endsWith('/generate-register-options') ? await admit({ aud: base }) : {}) },
    });
  }

  test('registration and sign-in options carry the site name automagik.si, not the service host', async () => {
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket({})));
    expect(options.rp.id).toBe('automagik.si');
    const { authenticator } = await signup();
    cookie = '';
    const sign = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    expect(sign.rpId).toBe('automagik.si');
    await jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(sign, origin),
    }));
  });

  test('the value comes from PASSKEY_RP_ID', async () => {
    const mf = await instance(false, undefined, false, { PASSKEY_RP_ID: 'id.automagik.si' });
    const options = await (await at(mf, origin, '/api/auth/passkey/generate-register-options')).json() as {
      rp: { id: string };
    };
    expect(options.rp.id).toBe('id.automagik.si');
  });

  test('the site name itself and a subdomain of it are accepted', async () => {
    for (const base of ['https://automagik.si', 'https://id.automagik.si']) {
      const mf = await instance(false, undefined, false, { BETTER_AUTH_URL: base });
      const response = await at(mf, base, '/api/auth/passkey/generate-register-options');
      expect(response.status, base).toBe(200);
      expect((await response.json() as { rp: { id: string } }).rp.id).toBe('automagik.si');
    }
  });

  test('a host outside the site name is refused on every route with a plain error', async () => {
    for (const base of ['https://automagik-id.placeholder.workers.dev', 'https://id.example.com',
      'https://notautomagik.si', 'https://automagik.si.example.com']) {
      const mf = await instance(false, undefined, true, { BETTER_AUTH_URL: base });
      for (const path of ['/api/auth/get-session', '/api/auth/passkey/generate-register-options',
        '/api/id/config', '/sign-in', '/.well-known/openid-configuration']) {
        const response = await at(mf, base, path);
        expect(response.status, `${base}${path}`).toBe(500);
        expect(response.headers.get('content-type')).toContain('text/plain');
        expect(await response.text()).toContain(
          `host ${new URL(base).hostname} is not automagik.si or a subdomain of it`);
      }
    }
  });

  test('a missing or malformed site name is refused', async () => {
    for (const [value, message] of [['', 'PASSKEY_RP_ID is not set'],
      ['https://automagik.si', 'PASSKEY_RP_ID must be a lower-case domain name'],
      ['Automagik.si', 'PASSKEY_RP_ID must be a lower-case domain name']]) {
      const mf = await instance(false, undefined, false, { PASSKEY_RP_ID: value });
      const response = await at(mf, origin, '/api/id/config');
      expect(response.status, value).toBe(500);
      expect(await response.text()).toContain(message);
    }
  });

  test('a missing auth secret returns a generic 500 with security headers', async () => {
    const mf = await instance(false, undefined, false, { BETTER_AUTH_SECRET: '' });
    const response = await at(mf, origin, '/api/auth/get-session');
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe('Internal Server Error');
  });
});

// Passkeys on an existing account: add behind a fresh sign-in, list, delete.
describe('passkeys on an existing account', () => {
  const PUBLIC_FIELDS = ['backedUp', 'createdAt', 'deviceType', 'id', 'name'];

  async function count(sql: string, ...values: string[]) {
    const db = await runtime.getD1Database('DB');
    return (await db.prepare(sql).bind(...values).first<{ n: number }>())!.n;
  }

  async function addPasskey(name = 'Second key') {
    const authenticator = new SoftwareAuthenticator();
    const options = await jsonOK(await request('/api/auth/passkey/add/generate-register-options'));
    const added = await jsonOK(await request('/api/auth/passkey/add/verify-registration', {
      response: authenticator.register(options, origin), name, createSession: true,
    }));
    return { authenticator, options, added };
  }

  async function signIn(authenticator: SoftwareAuthenticator) {
    cookie = '';
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    return jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(options, origin),
    }));
  }

  async function idTokenSubject() {
    const tokens = await jsonOK(await exchange(await code()));
    const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
    const jwks = await jsonOK(await request(new URL(metadata.jwks_uri).pathname));
    const verified = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: metadata.issuer, audience: 'automagik-desktop',
    });
    return verified.payload.sub;
  }

  async function ageSessions(ms: number) {
    const db = await runtime.getD1Database('DB');
    const row = await db.prepare('SELECT createdAt FROM session LIMIT 1').first<{ createdAt: string | number }>();
    const past = Date.now() - ms;
    await db.prepare('UPDATE session SET createdAt = ?')
      .bind(typeof row!.createdAt === 'number' ? past : new Date(past).toISOString()).run();
  }

  function jarWith(jar: string, overrides: Record<string, string>) {
    const entries = new Map(jar.split('; ').filter(Boolean).map(entry => {
      const at = entry.indexOf('=');
      return [entry.slice(0, at), entry.slice(at + 1)] as [string, string];
    }));
    for (const [name, value] of Object.entries(overrides)) entries.set(name, value);
    return [...entries].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  const sessionCookie = (jar: string) => jar.split('; ')
    .find(entry => entry.startsWith('__Secure-better-auth.session_token='))!.split('=').slice(1).join('=');

  test('a second passkey added after a fresh sign-in signs in to the same account and sub', async () => {
    const { authenticator: first, userId } = await signup();
    const before = await jsonOK(await request('/api/auth/get-session'));
    expect(before.session.signInMethod).toBe('passkey');
    const { authenticator: second, options, added } = await addPasskey();
    expect(options.user.name).toBe('Automagik user');
    expect(Object.keys(added).sort()).toEqual(PUBLIC_FIELDS);
    expect(added.name).toBe('Second key');
    // Adding keeps the current session and never starts another one.
    expect((await jsonOK(await request('/api/auth/get-session'))).session.id).toBe(before.session.id);
    expect(await count('SELECT count(*) AS n FROM session')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM user')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', userId)).toBe(2);
    expect(await count("SELECT count(*) AS n FROM admission_ticket WHERE userId = ? AND state = 'used'", userId)).toBe(1);
    expect(await count('SELECT count(*) AS n FROM passkey_write_authorization')).toBe(0);
    for (const authenticator of [first, second]) {
      const signedIn = await signIn(authenticator);
      expect(signedIn.user.id).toBe(userId);
      expect(await idTokenSubject()).toBe(userId);
    }
  });

  test('a pre-admission account can add a second passkey after the admission migration', async () => {
    const { authenticator, userId } = await signup();
    const source = await runtime.getD1Database('DB');
    // Restore only the historical account and its authenticator into a fresh pre-admission
    // schema. The database has never seen an invitation or the new write authorization.
    state = resolve(await mkdtemp(`${root}/legacy-db-`));
    runtime = await instance();
    const db = await runtime.getD1Database('DB');
    await migrate(db, ['0001_auth.sql', '0002_whatsapp.sql', '0004_session_sign_in_method.sql']);
    for (const table of ['user', 'passkey']) {
      const record = (await source.prepare(`SELECT * FROM "${table}"`).first<Record<string, string | number | null>>())!;
      const columns = Object.keys(record);
      await db.prepare(`INSERT INTO "${table}" (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
        .bind(...Object.values(record)).run();
    }
    // The device grant's table, which the current Worker needs on every request, follows the
    // admission migrations as it does on every database: its recovery trigger is on their tickets.
    await migrate(db, ['0003_admission.sql', '0005_staff_recovery.sql', '0009_device_authorization.sql']);
    await createQueryLog(db);
    expect((await signIn(authenticator)).user.id).toBe(userId);
    const { authenticator: second } = await addPasskey();
    expect((await signIn(second)).user.id).toBe(userId);
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', userId)).toBe(2);
    expect(await count('SELECT count(*) AS n FROM admission_ticket')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM passkey_write_authorization')).toBe(0);
  });

  test('saving an already stored credential again refuses the duplicate and preserves the original', async () => {
    const { userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const original = await db.prepare('SELECT * FROM passkey WHERE userId = ?').bind(userId).first();
    const retry = db.prepare(`INSERT INTO passkey (id, userId, credentialID, publicKey, counter, deviceType, backedUp)
      SELECT ?, userId, credentialID, publicKey, counter, deviceType, backedUp FROM passkey WHERE userId = ?`);
    await expect(retry.bind('duplicate-write-fixture', userId).run()).rejects.toThrow('passkey registration refused');
    const stored = await db.prepare('SELECT * FROM passkey').all();
    expect(stored.results).toEqual([original]);
    expect(await count('SELECT count(*) AS n FROM passkey_write_authorization')).toBe(0);
  });

  test('admission migration preserves historical duplicate credential records and refuses another insert', async () => {
    state = resolve(await mkdtemp(`${root}/legacy-duplicates-`));
    const old = await instance();
    const db = await old.getD1Database('DB');
    await migrate(db, ['0001_auth.sql', '0002_whatsapp.sql', '0004_session_sign_in_method.sql']);
    const insertUser = db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt)
      VALUES (?, 'Test user', ?, 0, '2025-01-01', '2025-01-01')`);
    const insertRecord = db.prepare(`INSERT INTO passkey (id, userId, credentialID, publicKey, counter, deviceType, backedUp)
      VALUES (?, ?, 'legacy-credential-fixture', 'inert-storage-fixture', 0, 'singleDevice', 0)`);
    for (const owner of ['legacy-one', 'legacy-two']) {
      await insertUser.bind(owner, `${owner}@example.invalid`).run();
      await insertRecord.bind(`${owner}-row`, owner).run();
    }
    const records = db.prepare('SELECT * FROM passkey ORDER BY id');
    const before = (await records.all()).results;
    await migrate(db, ['0003_admission.sql', '0005_staff_recovery.sql']);
    expect(before).toHaveLength(2);
    expect((await records.all()).results).toEqual(before);
    await expect(insertRecord.bind('repeated-import', 'legacy-one').run()).rejects.toThrow('passkey registration refused');
    expect((await records.all()).results).toEqual(before);
  });

  test('adding a passkey without a session is refused and creates no account', async () => {
    for (const jar of ['', '__Secure-better-auth.session_token=not-a-session.fixture']) {
      cookie = jar;
      await expectError(await request('/api/auth/passkey/add/generate-register-options'), 401, 'UNAUTHORIZED');
      await expectError(await request('/api/auth/passkey/add/verify-registration', {
        response: new SoftwareAuthenticator().register({
          challenge: 'unused', rp: { id: siteName }, user: { id: 'unused' },
        }, origin),
      }), 401, 'UNAUTHORIZED');
    }
    expect(await count('SELECT count(*) AS n FROM user')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM passkey')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM verification')).toBe(0);
  });

  test('a stale session cannot add or delete a passkey', async () => {
    const { userId } = await signup();
    const { added } = await addPasskey();
    const pending = await jsonOK(await request('/api/auth/passkey/add/generate-register-options'));
    await ageSessions(5 * 60_000 + 1_000);
    await expectError(await request('/api/auth/passkey/add/generate-register-options'), 403, 'SESSION_NOT_FRESH');
    await expectError(await request('/api/auth/passkey/add/verify-registration', {
      response: new SoftwareAuthenticator().register(pending, origin),
    }), 403, 'SESSION_NOT_FRESH');
    await expectError(await request('/api/auth/passkey/account/delete', { id: added.id }), 403, 'SESSION_NOT_FRESH');
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', userId)).toBe(2);
    // The session still works for everything else, listing included.
    expect(await jsonOK(await request('/api/auth/passkey/account/list'))).toHaveLength(2);
  });

  test('a WhatsApp sign-in session cannot add a passkey', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf);
    expect((await deliver(mf, started.code)).status).toBe(200);
    await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    const session = await jsonOK(await request('/api/auth/get-session', undefined, { mf }));
    expect(session.session.signInMethod).toBe('whatsapp');
    await expectError(await request('/api/auth/passkey/add/generate-register-options', undefined, { mf }),
      403, 'SESSION_NOT_FRESH');
    expect(await count('SELECT count(*) AS n FROM passkey')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM user')).toBe(1);
  });

  test('the add ceremony is bound to the session that started it', async () => {
    const first = await signup();
    const options = await jsonOK(await request('/api/auth/passkey/add/generate-register-options'));
    const firstJar = cookie;
    cookie = '';
    const second = await signup();
    const otherSession = jarWith(firstJar, { '__Secure-better-auth.session_token': sessionCookie(cookie) });
    const refused = await request('/api/auth/passkey/add/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin),
    }, { cookie: otherSession });
    expect(refused.status).toBe(401);
    for (const userId of [first.userId, second.userId]) {
      expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', userId)).toBe(1);
    }
  });

  test('the list shows only your own passkeys, without secret material, and rename', async () => {
    const { authenticator, userId } = await signup();
    await signIn(authenticator); // A passkey sign-in session is as fresh as a new account's.
    const { added } = await addPasskey('Laptop');
    const listed = await jsonOK(await request('/api/auth/passkey/account/list'));
    expect(listed).toHaveLength(2);
    for (const entry of listed) expect(Object.keys(entry).sort()).toEqual(PUBLIC_FIELDS);
    expect(listed.map((entry: { name: string | null }) => entry.name)).toEqual([null, 'Laptop']);
    const db = await runtime.getD1Database('DB');
    const stored = await db.prepare('SELECT * FROM passkey WHERE userId = ?').bind(userId).all<any>();
    const text = JSON.stringify(listed);
    for (const row of stored.results) {
      for (const secret of [row.publicKey, row.credentialID, row.userId]) expect(text).not.toContain(secret);
    }
    const renamed = await jsonOK(await request('/api/auth/passkey/account/rename', { id: added.id, name: ' Work ' }));
    expect(renamed.passkey).toEqual({ ...added, name: 'Work' });
    await expectError(await request('/api/auth/passkey/account/rename', { id: added.id, name: ' ' }),
      400, 'INVALID_REQUEST');
    cookie = '';
    await signup();
    expect(await jsonOK(await request('/api/auth/passkey/account/list'))).toHaveLength(1);
    await expectError(await request('/api/auth/passkey/account/rename', { id: added.id, name: 'Mine' }),
      404, 'PASSKEY_NOT_FOUND');
    cookie = '';
    await expectError(await request('/api/auth/passkey/account/list'), 401, 'UNAUTHORIZED');
  });

  test('deleting one of two passkeys works; the last one is refused without a phone number', async () => {
    const { userId } = await signup();
    const { added } = await addPasskey();
    expect(await jsonOK(await request('/api/auth/passkey/account/delete', { id: added.id })))
      .toEqual({ status: true });
    const [last] = await jsonOK(await request('/api/auth/passkey/account/list'));
    await expectError(await request('/api/auth/passkey/account/delete', { id: last.id }), 409, 'LAST_PASSKEY');
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', userId)).toBe(1);
  });

  test.each([
    { scenario: 'WhatsApp disabled', enabled: false, phone: '+15555550160', verified: 1 },
    { scenario: 'an unverified phone', enabled: true, phone: '+15555550160', verified: 0 },
    { scenario: 'an unusable phone', enabled: true, phone: '+1555bad0160', verified: 1 },
  ])('keeps the last passkey with $scenario', async ({ enabled, phone, verified }) => {
    const { userId } = await signup();
    const [last] = await jsonOK(await request('/api/auth/passkey/account/list'));
    const mf = enabled ? await instance(true) : runtime;
    const db = await mf.getD1Database('DB');
    await db.prepare('UPDATE user SET phoneNumber = ?, phoneNumberVerified = ? WHERE id = ?')
      .bind(phone, verified, userId).run();
    await expectError(await request('/api/auth/passkey/account/delete', { id: last.id }, { mf }),
      409, 'LAST_PASSKEY');
    expect(await jsonOK(await request('/api/auth/passkey/account/list', undefined, { mf }))).toEqual([last]);
  });

  test('the owner can sign in with WhatsApp after deleting the last passkey', async () => {
    const { userId } = await signup();
    const [last] = await jsonOK(await request('/api/auth/passkey/account/list'));
    const mf = await instance(true);
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE user SET phoneNumber = ?, phoneNumberVerified = 1 WHERE id = ?')
      .bind('+15555550160', userId).run();
    expect(await jsonOK(await request('/api/auth/passkey/account/delete', { id: last.id }, { mf })))
      .toEqual({ status: true });
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', userId)).toBe(0);

    cookie = '';
    const started = await startWhatsApp(mf);
    expect((await deliver(mf, started.code, { from: '15555550160' })).status).toBe(200);
    const signedIn = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(signedIn.user.id).toBe(userId);
  });

  test("someone else's passkey cannot be deleted and answers like a missing one", async () => {
    const victim = await signup();
    await addPasskey();
    const victimPasskey = (await jsonOK(await request('/api/auth/passkey/account/list')))[0].id;
    cookie = '';
    await signup();
    await addPasskey(); // Two passkeys, so the last-passkey guard cannot be what refuses.
    const foreign = await request('/api/auth/passkey/account/delete', { id: victimPasskey });
    const missing = await request('/api/auth/passkey/account/delete', { id: 'no-such-passkey' });
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).toBe(await missing.text());
    expect(missing.status).toBe(404);
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', victim.userId)).toBe(2);
  });

  test('an add request never creates an account, even past the session check', async () => {
    const { passkeyAccountPlugin, ADD_PASSKEY_HEADER } = await import('../src/passkeys');
    const plugin = passkeyAccountPlugin({} as never);
    const hooks = (plugin.init!({} as never) as any).options.databaseHooks;
    const create = (headers: Record<string, string>) => hooks.user.create.before({}, { headers: new Headers(headers) });
    await expect(create({ [ADD_PASSKEY_HEADER]: '1' })).rejects.toThrow('Unauthorized');
    await expect(create({})).resolves.toBeUndefined();
  });
});

describe('staff recovery', () => {
  const signupOptions = '/api/auth/passkey/generate-register-options';
  const signupVerify = '/api/auth/passkey/verify-registration';
  const recoveryOptions = '/api/auth/passkey/recover/generate-register-options';
  const recoveryVerify = '/api/auth/passkey/recover/verify-registration';

  async function start(headers: Record<string, string>, browser = '') {
    const response = await request(recoveryOptions, undefined, { headers, cookie: browser });
    const jar = response.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ');
    return { options: await jsonOK(response), jar };
  }

  function finish(ceremony: Awaited<ReturnType<typeof start>>, headers: Record<string, string>,
    authenticator = new SoftwareAuthenticator()) {
    return request(recoveryVerify, {
      response: authenticator.register(ceremony.options, origin),
      createSession: true, oauth_query: 'unsigned',
    }, { headers, cookie: ceremony.jar });
  }

  async function signIn(authenticator: SoftwareAuthenticator) {
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options', undefined, { cookie: '' }));
    return jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(options, origin),
    }));
  }

  async function recoveryRows() {
    const db = await runtime.getD1Database('DB');
    const names = ['user', 'admission_ticket', 'verification', 'passkey', 'session',
      'passkey_write_authorization', 'oauthRefreshToken', 'rateLimit'];
    return Promise.all(names.map(name => db.prepare(`SELECT count(*) AS n FROM "${name}"`).first('n')));
  }

  test('recovery enrolls for the named subject and ends all of its sessions', async () => {
    const owner = await signup();
    const firstSession = cookie;
    await signIn(owner.authenticator);
    const secondSession = cookie;
    cookie = '';
    const other = await signup();
    const otherSession = cookie;
    const headers = await admit({ use: 'recover', sub: owner.userId });
    const ceremony = await start(headers, otherSession);
    expect(ceremony.options.authenticatorSelection).toMatchObject({
      residentKey: 'required', userVerification: 'required',
    });
    expect(ceremony.options.excludeCredentials.map((item: { id: string }) => item.id))
      .toEqual([owner.authenticator.id.toString('base64url')]);

    const replacement = new SoftwareAuthenticator();
    const result = await finish({ ...ceremony, jar: `${ceremony.jar}; ${otherSession}` }, headers, replacement);
    expect(await jsonOK(result)).toEqual({ status: true });
    expect(result.headers.getSetCookie().some(entry => entry.includes('session_token='))).toBe(false);
    for (const browser of [firstSession, secondSession]) {
      expect(await jsonOK(await request('/api/auth/get-session', undefined, { cookie: browser }))).toBeNull();
    }
    expect((await jsonOK(await request('/api/auth/get-session', undefined, { cookie: otherSession }))).user.id)
      .toBe(other.userId);
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT count(*) AS n FROM "user"').first('n')).toBe(2);
    expect(await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?').bind(owner.userId).first('n')).toBe(2);
    expect(await db.prepare('SELECT count(*) AS n FROM session WHERE userId = ?').bind(owner.userId).first('n')).toBe(0);
    expect((await signIn(replacement)).user.id).toBe(owner.userId);
    const tokens = await jsonOK(await exchange(await code()));
    const jwks = await jsonOK(await request('/api/auth/jwks'));
    const id = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: `${origin}/api/auth`, audience: 'automagik-desktop',
    });
    expect(id.payload.sub).toBe(owner.userId);
    expect((await signIn(owner.authenticator)).user.id).toBe(owner.userId);
  });

  test('recovery refuses missing, unknown and deleted subjects before any write', async () => {
    const owner = await signup();
    const headers = await admit({ use: 'recover', sub: owner.userId });
    const ceremony = await start(headers);
    const db = await runtime.getD1Database('DB');
    await db.prepare('DELETE FROM "user" WHERE id = ?').bind(owner.userId).run();
    await signup();
    const before = await recoveryRows();
    await expectError(await request(recoveryOptions), 403, 'RECOVERY_REQUIRED');
    for (const sub of [undefined, null, '', 'unknown-account', owner.userId]) {
      await expectError(await request(recoveryOptions, undefined, {
        headers: await admit({ use: 'recover', sub }),
      }), 403, 'RECOVERY_INVALID');
    }
    await expectError(await finish(ceremony, headers), 403, 'RECOVERY_INVALID');
    expect(await recoveryRows()).toEqual(before);
  });

  test('recovery refuses expired tickets at start and finish', async () => {
    const { userId: sub } = await signup();
    const now = Math.floor(Date.now() / 1000);
    const expired = await admit({ use: 'recover', sub, iat: now - 600, exp: now - 60 });
    await expectError(await request(recoveryOptions, undefined, { headers: expired }), 403, 'RECOVERY_INVALID');
    const ceremony = await start(await admit({ use: 'recover', sub }));
    const before = await recoveryRows();
    await expectError(await finish(ceremony, expired), 403, 'RECOVERY_INVALID');
    expect(await recoveryRows()).toEqual(before);
  });

  test('signup and recovery tickets cannot cross purposes at either step', async () => {
    const { userId: sub } = await signup();
    const invitation = await admit();
    const recovery = await admit({ use: 'recover', sub });
    await expectError(await request(recoveryOptions, undefined, { headers: invitation }), 403, 'RECOVERY_INVALID');
    await expectError(await request(signupOptions, undefined, { headers: recovery }), 403, 'INVITATION_INVALID');
    await expectError(await request(recoveryOptions, undefined, { headers: await admit({ sub }) }), 403, 'RECOVERY_INVALID');
    await expectError(await request(signupOptions, undefined, { headers: await admit({ use: 'recover' }) }),
      403, 'INVITATION_INVALID');

    const recoveryCeremony = await start(recovery);
    await expectError(await finish(recoveryCeremony, invitation), 403, 'RECOVERY_INVALID');
    const options = await jsonOK(await request(signupOptions, undefined, { headers: invitation }));
    const body = { response: new SoftwareAuthenticator().register(options, origin) };
    await expectError(await request(signupVerify, body, { headers: recovery }), 403, 'INVITATION_INVALID');
    expect((await request(signupVerify, body)).status).toBe(200);
  });

  test('recovery binds verification to the exact ticket and subject', async () => {
    const first = await signup();
    cookie = '';
    const second = await signup();
    const jti = tickets.jti();
    const headers = await admit({ use: 'recover', sub: first.userId, jti });
    await expectError(await finish(await start(headers), await admit({ use: 'recover', sub: first.userId })),
      403, 'RECOVERY_INVALID');
    await expectError(await finish(await start(headers), await admit({ use: 'recover', sub: second.userId, jti })),
      403, 'RECOVERY_INVALID');
    expect(await jsonOK(await finish(await start(headers), headers))).toEqual({ status: true });
  });

  test('registration purpose stays bound even if a caller renames the ceremony cookie', async () => {
    const jti = tickets.jti();
    const invitation = await admit();
    const ordinary = await request(`${signupOptions}?context=recovery:${jti}`, undefined,
      { headers: invitation, cookie: '' });
    const signupJar = ordinary.headers.getSetCookie()[0].split(';')[0];
    const signupName = signupJar.split('=')[0];
    const options = await jsonOK(ordinary);
    const db = await runtime.getD1Database('DB');
    const sub = await db.prepare('SELECT userId FROM admission_ticket').first<string>('userId');
    const headers = await admit({ use: 'recover', sub, jti });
    const recovery = await start(headers);
    const recoveryName = recovery.jar.split('=')[0];
    await expectError(await finish({ options, jar: signupJar.replace(signupName, recoveryName) }, headers),
      403, 'RECOVERY_INVALID');
    await expectError(await request(signupVerify, { response: new SoftwareAuthenticator().register(recovery.options, origin) },
      { cookie: recovery.jar.replace(recoveryName, signupName) }), 403, 'INVITATION_INVALID');
  });

  test('recovery and signup share one ticket claim', async () => {
    const { userId: sub } = await signup();
    const jti = tickets.jti();
    const headers = await admit({ use: 'recover', sub, jti });
    const ceremony = await start(headers);
    // The signup reservation arrives after recovery options were issued.
    expect((await request(signupOptions, undefined, { headers: await admit({ jti }) })).status).toBe(200);
    await expectError(await finish(ceremony, headers), 403, 'RECOVERY_USED');
    const secondJti = tickets.jti();
    const recovery = await admit({ use: 'recover', sub, jti: secondJti });
    expect((await finish(await start(recovery), recovery)).status).toBe(200);
    await expectError(await request(signupOptions, undefined, { headers: await admit({ jti: secondJti }) }),
      403, 'INVITATION_USED');
  });

  test('recovery accepts one concurrent redemption and refuses reuse', async () => {
    const { userId: sub } = await signup();
    const headers = await admit({ use: 'recover', sub });
    const first = await start(headers);
    const second = await start(headers);
    const results = await Promise.all([finish(first, headers), finish(second, headers)]);
    expect(results.map(response => response.status).sort()).toEqual([200, 403]);
    await expectError(results.find(response => response.status === 403)!, 403, 'RECOVERY_USED');
    await expectError(await request(recoveryOptions, undefined, { headers }), 403, 'RECOVERY_USED');
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?').bind(sub).first('n')).toBe(2);
    expect(await db.prepare("SELECT count(*) AS n FROM admission_ticket WHERE purpose = 'recover'").first('n')).toBe(1);
  });

  test('recovery credential insert refuses a ticket claimed after preflight', async () => {
    const { userId: sub } = await signup();
    const oldSession = cookie;
    const headers = await admit({ use: 'recover', sub });
    const ceremony = await start(headers);
    const db = await runtime.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER claim_before_credential BEFORE INSERT ON passkey BEGIN
      INSERT INTO admission_ticket (jti, userId, state, ceremonies, expiresAt, createdAt, purpose)
        SELECT recoveryJti, userId, 'used', 0, recoveryExpiresAt, unixepoch() * 1000, 'recover'
        FROM passkey_write_authorization WHERE purpose = 'recover';
    END`).run();
    expect((await finish(ceremony, headers)).ok).toBe(false);
    expect((await jsonOK(await request('/api/auth/get-session', undefined, { cookie: oldSession }))).user.id).toBe(sub);
    expect(await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?').bind(sub).first('n')).toBe(1);
  });

  test.each([[30, false], [15, true]])('recovery commit checks ticket expiry with %d seconds of skew',
    async (seconds, accepted) => {
      const { userId: sub } = await signup();
      const headers = await admit({ use: 'recover', sub });
      const ceremony = await start(headers);
      const db = await runtime.getD1Database('DB');
      await db.prepare(`CREATE TRIGGER age_recovery BEFORE INSERT ON passkey BEGIN
        UPDATE passkey_write_authorization SET recoveryExpiresAt = (unixepoch() - ${seconds}) * 1000
        WHERE purpose = 'recover';
      END`).run();
      const response = await finish(ceremony, headers);
      expect(response.ok, await response.text()).toBe(accepted);
      expect(await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?').bind(sub).first('n'))
        .toBe(accepted ? 2 : 1);
      expect(await db.prepare("SELECT count(*) AS n FROM admission_ticket WHERE purpose = 'recover'").first('n'))
        .toBe(Number(accepted));
    });

  test.each(['verification', 'session'])('recovery returns a generic 500 and preserves state when a %s delete fails',
    async table => {
      const { userId: sub } = await signup();
      const oldSession = cookie;
      const headers = await admit({ use: 'recover', sub });
      const ceremony = await start(headers);
      const db = await runtime.getD1Database('DB');
      await db.prepare(`CREATE TRIGGER fail_recovery_delete BEFORE DELETE ON ${table} BEGIN
        SELECT RAISE(ABORT, 'test storage unavailable');
      END`).run();

      let output!: Promise<string[]>;
      const mf = await instance(false, undefined, false, {}, (stdout, stderr) => {
        output = Promise.all([readStream(stdout), readStream(stderr)]);
      });
      const response = await request(recoveryVerify, {
        response: new SoftwareAuthenticator().register(ceremony.options, origin),
      }, { headers, cookie: ceremony.jar, mf });
      await mf.dispose();
      runtimes.pop();
      expect(await output).toEqual(['', '']);
      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(await response.text()).toBe('Internal Server Error');
      expect((await jsonOK(await request('/api/auth/get-session', undefined, { cookie: oldSession }))).user.id).toBe(sub);
      expect(await db.prepare("SELECT count(*) AS n FROM admission_ticket WHERE purpose = 'recover'").first('n')).toBe(0);
      expect(await db.prepare('SELECT count(*) AS n FROM passkey WHERE userId = ?').bind(sub).first('n')).toBe(1);
      await db.prepare('DROP TRIGGER fail_recovery_delete').run();
      expect((await finish(await start(headers), headers)).status).toBe(200);
    });
});

describe('invite gate', () => {
  const REGISTER = '/api/auth/passkey/generate-register-options';
  type Answer = Awaited<ReturnType<typeof request>>;
  const count = async (table: string, mf: Miniflare = runtime) =>
    (await (await mf.getD1Database('DB')).prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())!.n;
  async function refusedWith(response: Answer, code: string) {
    const text = await response.text();
    expect(response.status, text).toBe(403);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(text).code).toBe(code);
  }
  // One ceremony in its own cookie jar, so two can run side by side.
  async function begin(ticket: string | null, mf: Miniflare = runtime) {
    const response = await request(REGISTER, undefined, {
      mf, cookie: '', headers: ticket ? { [ADMISSION_HEADER]: ticket } : {},
    });
    const jar = response.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ');
    return { response, jar };
  }
  async function finish(started: { response: Answer; jar: string }, mf: Miniflare = runtime) {
    const options = await jsonOK(started.response);
    return request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
    }, { mf, cookie: started.jar });
  }

  test('sign-up without a ticket is refused before any row is written', async () => {
    await refusedWith(await request(REGISTER), 'INVITATION_REQUIRED');
    // A ticket in the query is not a ticket: it travels in the header only.
    await refusedWith(await request(`${REGISTER}?ticket=${await tickets.mint()}`), 'INVITATION_REQUIRED');
    for (const table of ['user', 'admission_ticket', 'verification', 'passkey']) expect(await count(table), table).toBe(0);
  });

  test.each([
    ['truncated signature', async () => (await tickets.mint()).slice(0, -4)],
    ['wrong aud', () => tickets.mint({ aud: 'https://other.automagik.si' })],
    ['wrong iss', () => tickets.mint({ iss: 'https://cloud.example.org' })],
    ['expired', () => tickets.mint({ iat: Math.floor(Date.now() / 1000) - 700, exp: Math.floor(Date.now() / 1000) - 100 })],
    ['life over 15 minutes', () => tickets.mint({ exp: Math.floor(Date.now() / 1000) + 901 })],
    ['use not signup', () => tickets.mint({ use: 'recover' })],
    ['use missing', () => tickets.mint({ use: undefined })],
    ['jti missing', () => tickets.mint({ jti: undefined })],
    ['issued in the future', () => tickets.mint({ iat: Math.floor(Date.now() / 1000) + 120 })],
    ['unknown kid', () => tickets.mint({}, { kid: 'not-listed' })],
    ['names an account', () => tickets.mint({ sub: 'some-user' })],
    ['empty display name', () => tickets.mint({ name: '' })],
    ['whitespace display name', () => tickets.mint({ name: '   ' })],
    ['non-string display name', () => tickets.mint({ name: 42 })],
    ['overlong display name', () => tickets.mint({ name: 'a'.repeat(65) })],
    ['quoted display name', () => tickets.mint({ name: 'Ada "Test" Lovelace' })],
    ['control character in display name', () => tickets.mint({ name: 'Ada\nLovelace' })],
    ['leading newline in display name', () => tickets.mint({ name: '\nAda' })],
    ['trailing carriage return in display name', () => tickets.mint({ name: 'Ada\r\n' })],
    ['leading BOM in display name', () => tickets.mint({ name: '\uFEFFAda' })],
    ['leading line separator in display name', () => tickets.mint({ name: '\u2028Ada' })],
    ['bidi format character in display name', () => tickets.mint({ name: 'Ada\u202ELovelace' })],
    ['invisible-only display name', () => tickets.mint({ name: '\u2800' })],
    ['synthetic email as display name', () => tickets.mint({ name: 'someone@id.invalid' })],
    ['embedded synthetic email in display name', () => tickets.mint({ name: 'alice@id.invalid Smith' })],
    ['not a JWS', async () => 'not-a-ticket'],
  ] as [string, () => Promise<string>][])('a bad ticket is refused with no row: %s', async (_label, make) => {
    await refusedWith(await request(REGISTER, undefined, { headers: { [ADMISSION_HEADER]: await make() } }),
      'INVITATION_INVALID');
    for (const table of ['user', 'admission_ticket', 'verification']) expect(await count(table), table).toBe(0);
  });

  test('a good ticket within the clock skew is accepted', async () => {
    const now = Math.floor(Date.now() / 1000);
    const response = await request(REGISTER, undefined, {
      headers: { [ADMISSION_HEADER]: await tickets.mint({ iat: now + 20, exp: now + 20 + 900 }) },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await count('user')).toBe(1);
  });

  test('a used ticket is refused', async () => {
    const ticket = await tickets.mint();
    expect((await finish(await begin(ticket))).status).toBe(200);
    await refusedWith((await begin(ticket)).response, 'INVITATION_USED');
    expect(await count('user')).toBe(1);
    expect(await count('passkey')).toBe(1);
  });

  test('an abandoned ceremony can be retried on its ticket, reusing its one user row', async () => {
    const ticket = await tickets.mint();
    await jsonOK((await begin(ticket)).response); // the authenticator prompt was cancelled
    const retry = await begin(ticket);
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT state, ceremonies FROM admission_ticket').first())
      .toEqual({ state: 'pending', ceremonies: 2 });
    expect(await count('user')).toBe(1);
    const created = await jsonOK(await finish(retry));
    const reserved = await db.prepare('SELECT userId, state FROM admission_ticket').first<any>();
    expect(reserved).toEqual({ userId: created.session.userId, state: 'used' });
    expect(await count('user')).toBe(1);
  });

  test('a signup ticket display name flows into passkey options, OIDC ID token and userinfo', async () => {
    const ticket = await tickets.mint({ name: '  Jos\u0065\u0301 Silva  ' });
    const started = await begin(ticket);
    const options = await jsonOK(started.response);
    expect(options.user.name).toBe('José Silva');
    expect(options.user.displayName).toBe('José Silva');
    const created = await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
    }, { cookie: started.jar });
    expect(created.status).toBe(200);
    const session = await jsonOK(await request('/api/auth/get-session'));
    expect(session.user.name).toBe('José Silva');
    const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
    const jwks = await jsonOK(await request(new URL(metadata.jwks_uri).pathname));
    const tokens = await jsonOK(await exchange(await code()));
    const verified = await jwtVerify(tokens.id_token, createLocalJWKSet(jwks), {
      issuer: metadata.issuer, audience: 'automagik-desktop',
    });
    expect(verified.payload.name).toBe('José Silva');
    expect(verified.payload.email).toBeUndefined();
    const userinfo = await jsonOK(await request('/api/auth/oauth2/userinfo', undefined, {
      headers: { authorization: `Bearer ${tokens.access_token}` }, cookie: '',
    }));
    expect(userinfo.name).toBe('José Silva');
    const openidAuth = await authorizationResult({ scope: 'openid' });
    const openidOnly = await jsonOK(await exchange(openidAuth.url.searchParams.get('code')!));
    const minimal = await jwtVerify(openidOnly.id_token, createLocalJWKSet(jwks), {
      issuer: metadata.issuer, audience: 'automagik-desktop',
    });
    expect(minimal.payload.name).toBeUndefined();
  });

  test('retrying a pending signup ticket adopts a later display name and keeps it on a nameless retry', async () => {
    const jti = tickets.jti();
    const first = await jsonOK((await begin(await tickets.mint({ jti }))).response);
    expect(first.user.name).toBe('Automagik user');
    const named = await jsonOK((await begin(await tickets.mint({ jti, name: 'Ada Lovelace' }))).response);
    expect(named.user.name).toBe('Ada Lovelace');
    expect(named.user.displayName).toBe('Ada Lovelace');
    const namelessRetry = await begin(await tickets.mint({ jti }));
    const retryOptions = await jsonOK(namelessRetry.response);
    expect(retryOptions.user.name).toBe('Ada Lovelace');
    const finished = await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(retryOptions, origin), createSession: true,
    }, { cookie: namelessRetry.jar });
    expect(finished.status).toBe(200);
    expect((await jsonOK(await request('/api/auth/get-session'))).user.name).toBe('Ada Lovelace');
    expect(await count('user')).toBe(1);
    const db = await runtime.getD1Database('DB');
    const saved = await db.prepare('SELECT id, name FROM "user"').first<{ id: string; name: string }>();
    await expect(setPendingSignupName(db, saved!.id, jti, 'Mutated Name'))
      .rejects.toMatchObject({ statusCode: 403, body: { code: 'INVITATION_USED' } });
    expect((await db.prepare('SELECT name FROM "user" WHERE id = ?').bind(saved!.id)
      .first<{ name: string }>())?.name).toBe('Ada Lovelace');
  });

  test('a recovery ticket carrying a name claim is refused, while recovery keeps the stored user name', async () => {
    const started = await begin(await tickets.mint({ name: 'Ada Lovelace' }));
    const options = await jsonOK(started.response);
    const created = await jsonOK(await request('/api/auth/passkey/verify-registration', {
      response: new SoftwareAuthenticator().register(options, origin), createSession: true,
    }, { cookie: started.jar }));
    const userId = created.session.userId as string;
    const badRecovery = await tickets.mint({ use: 'recover', sub: userId, name: 'Other Name' });
    await refusedWith(await request('/api/auth/passkey/recover/generate-register-options', undefined, {
      cookie: '', headers: { [ADMISSION_HEADER]: badRecovery },
    }), 'RECOVERY_INVALID');
    const goodRecovery = await tickets.mint({ use: 'recover', sub: userId });
    const recoveryOptions = await jsonOK(await request('/api/auth/passkey/recover/generate-register-options', undefined, {
      cookie: '', headers: { [ADMISSION_HEADER]: goodRecovery },
    }));
    expect(recoveryOptions.user.name).toBe('Ada Lovelace');
    expect(recoveryOptions.user.displayName).toBe('Ada Lovelace');
  });

  test.each([[30, 403], [15, 200]])('a passkey finishes %d seconds after invitation expiry', async (age, status) => {
    const ceremony = await begin(await tickets.mint());
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE admission_ticket SET expiresAt = (unixepoch() - ?) * 1000').bind(age).run();
    const finished = await finish(ceremony);
    if (status === 403) await refusedWith(finished, 'INVITATION_INVALID');
    else expect(finished.status).toBe(200);
    expect(await count('passkey')).toBe(status === 200 ? 1 : 0);
    expect(await count('session')).toBe(status === 200 ? 1 : 0);
  });

  test('a credential write failure leaves the invitation available for a fresh ceremony', async () => {
    const ticket = await tickets.mint();
    const ceremony = await begin(ticket);
    const db = await runtime.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER simulate_storage_failure AFTER INSERT ON passkey
      BEGIN SELECT RAISE(ABORT, 'test storage unavailable'); END`).run();
    expect((await finish(ceremony)).status).toBe(500);
    expect(await db.prepare('SELECT state FROM admission_ticket').first('state')).toBe('pending');
    expect(await count('passkey')).toBe(0);
    expect(await count('session')).toBe(0);
    await db.prepare('DROP TRIGGER simulate_storage_failure').run();
    expect((await finish(await begin(ticket))).status).toBe(200);
    expect(await count('user')).toBe(1);
    expect(await count('passkey')).toBe(1);
  });

  test('P0 session write failure leaves committed passkey admission recoverable by sign-in', async () => {
    const ticket = await tickets.mint();
    const ceremony = await begin(ticket);
    const auth = new SoftwareAuthenticator();
    const options = await jsonOK(ceremony.response);
    const db = await runtime.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER p0_fail_session BEFORE INSERT ON session
      BEGIN SELECT RAISE(ABORT, 'fixture storage unavailable'); END`).run();
    const failed = await request('/api/auth/passkey/verify-registration', {
      response: auth.register(options, origin), createSession: true,
    }, { cookie: ceremony.jar });
    expect(failed.status).toBe(500);
    expect(await db.prepare('SELECT state FROM admission_ticket').first('state')).toBe('used');
    expect(await count('passkey')).toBe(1);
    expect(await count('session')).toBe(0);
    await db.prepare('DROP TRIGGER p0_fail_session').run();
    await refusedWith((await begin(ticket)).response, 'INVITATION_USED');
    cookie = '';
    const login = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    await jsonOK(await request('/api/auth/passkey/verify-authentication', { response: auth.authenticate(login, origin) }));
    expect(await count('user')).toBe(1);
    expect(await count('passkey')).toBe(1);
    expect(await count('session')).toBe(1);
  });

  test('one ticket starts at most ten ceremonies', async () => {
    const ticket = await tickets.mint();
    for (let i = 0; i < 10; i++) await jsonOK((await begin(ticket)).response);
    await refusedWith((await begin(ticket)).response, 'INVITATION_USED');
    expect(await count('user')).toBe(1);
  });

  test("a ticket's second ceremony cannot finish after its first", async () => {
    const ticket = await tickets.mint();
    const first = await begin(ticket);
    const second = await begin(ticket);
    expect((await finish(first)).status).toBe(200);
    await refusedWith(await finish(second), 'INVITATION_USED');
    expect(await count('user')).toBe(1);
    expect(await count('passkey')).toBe(1);
  });

  test('two concurrent registrations with one ticket create at most one account', async () => {
    // Both requests run at once in one runtime, interleaving at every D1 call. (Miniflare's
    // local D1 answers an internal error to simultaneous writes from two runtimes, so the
    // two-runtime case below interleaves the steps instead.)
    for (let round = 0; round < 3; round++) {
      const ticket = await tickets.mint();
      const started = await Promise.all([begin(ticket), begin(ticket)]);
      const statuses = (await Promise.all(started.map(ceremony => finish(ceremony))))
        .map(response => response.status);
      expect(statuses.sort()).toEqual([200, 403]);
      expect(await count('user')).toBe(round + 1);
      expect(await count('passkey')).toBe(round + 1);
    }
    // Two isolated runtimes sharing D1: either one's ceremony takes the ticket for both.
    const peer = await instance();
    const ticket = await tickets.mint();
    const here = await begin(ticket);
    const there = await begin(ticket, peer);
    expect((await finish(there, peer)).status).toBe(200);
    await refusedWith(await finish(here), 'INVITATION_USED');
    await refusedWith((await begin(ticket, peer)).response, 'INVITATION_USED');
    expect(await count('user')).toBe(4);
    expect(await count('passkey')).toBe(4);
    expect(await count('admission_ticket')).toBe(4);
  });

  test('no ADMISSION_KEYS: sign-up is refused while sign-in and OIDC keep working', async () => {
    const { authenticator, userId } = await signup();
    for (const config of [{ ADMISSION_KEYS: '' }, { ADMISSION_ISSUER: '' }] as Record<string, string>[]) {
      const closed = await instance(false, undefined, false, config);
      await refusedWith((await begin(await tickets.mint(), closed)).response, 'INVITATION_INVALID');
      await refusedWith((await begin(null, closed)).response, 'INVITATION_REQUIRED');
      expect(await count('user')).toBe(1);
      cookie = '';
      const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options', undefined, { mf: closed }));
      const signedIn = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
        response: authenticator.authenticate(options, origin),
      }, { mf: closed }));
      expect(signedIn.user.id).toBe(userId);
      expect((await request('/.well-known/openid-configuration', undefined, { mf: closed })).status).toBe(200);
      const result = await request(authorization(), undefined, { mf: closed });
      const target = new URL(result.headers.get('location') ?? JSON.parse(await result.text()).url);
      expect(target.searchParams.get('code')).toBeTruthy();
    }
  });

  test('malformed ADMISSION_KEYS refuse sign-up', async () => {
    const [listed] = JSON.parse(tickets.keys).keys;
    for (const value of ['not json', '[]', '{}', '{"keys":[]}', JSON.stringify(listed),
      JSON.stringify({ keys: [{ ...listed, d: listed.x }] }),
      JSON.stringify({ keys: [{ ...listed, kid: undefined }] }),
      JSON.stringify({ keys: [listed, listed] }),
      JSON.stringify({ keys: [{ ...listed, alg: 'RS256' }] }),
      JSON.stringify({ keys: [{ ...listed, crv: 'X25519' }] }),
      JSON.stringify({ keys: [{ kty: 'RSA', kid: listed.kid, n: 'AQAB', e: 'AQAB' }] })]) {
      const broken = await instance(false, undefined, false, { ADMISSION_KEYS: value });
      await refusedWith((await begin(await tickets.mint(), broken)).response, 'INVITATION_INVALID');
    }
    expect(await count('user')).toBe(0);
  });

  test('WhatsApp: a first proof for an unknown number without a ticket creates no account', async () => {
    const mf = await instance(true);
    const started = await startWhatsApp(mf, undefined, null);
    expect((await deliver(mf, started.code)).status).toBe(200);
    const status = await request('/api/auth/whatsapp/status', undefined, { mf });
    expect(await jsonOK(status)).toEqual({ status: 'invitation_required' });
    expect(status.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await count('user', mf)).toBe(0);
    expect(await jsonOK(await request('/api/auth/get-session', undefined, { mf }))).toBeNull();
  });

  test('WhatsApp: an existing phone account signs in without a ticket', async () => {
    const mf = await instance(true);
    const first = await startWhatsApp(mf);
    expect((await deliver(mf, first.code)).status).toBe(200);
    const created = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    cookie = '';
    const again = await startWhatsApp(mf, undefined, null);
    expect((await deliver(mf, again.code)).status).toBe(200);
    const signedIn = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(signedIn.status).toBe('verified');
    expect(signedIn.user.id).toBe(created.user.id);
    expect(await count('user', mf)).toBe(1);
  });

  test.each([[30, 403], [15, 200]])('WhatsApp finishes %d seconds after invitation expiry', async (age, status) => {
    const mf = await instance(true);
    const first = await startWhatsApp(mf);
    expect((await deliver(mf, first.code)).status).toBe(200);
    const db = await mf.getD1Database('DB');
    await db.prepare('UPDATE whatsapp_challenge SET admissionExpiresAt = (unixepoch() - ?) * 1000').bind(age).run();
    const finished = await request('/api/auth/whatsapp/status', undefined, { mf });
    if (status === 403) {
      await refusedWith(finished, 'INVITATION_INVALID');
      expect(finished.headers.get('set-cookie')).toContain('Max-Age=0');
    } else expect((await jsonOK(finished)).status).toBe('verified');
    for (const table of ['user', 'admission_ticket', 'session']) expect(await count(table, mf)).toBe(status === 200 ? 1 : 0);
  });

  test('a phone user write failure leaves the invitation available for a fresh proof', async () => {
    const mf = await instance(true);
    const ticket = await tickets.mint();
    const first = await startWhatsApp(mf, undefined, ticket);
    expect((await deliver(mf, first.code)).status).toBe(200);
    const db = await mf.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER simulate_storage_failure AFTER INSERT ON "user"
      BEGIN SELECT RAISE(ABORT, 'test storage unavailable'); END`).run();
    expect((await request('/api/auth/whatsapp/status', undefined, { mf })).status).toBe(500);
    for (const table of ['user', 'admission_ticket', 'session']) expect(await count(table, mf)).toBe(0);
    await db.prepare('DROP TRIGGER simulate_storage_failure').run();
    const retry = await startWhatsApp(mf, undefined, ticket);
    expect((await deliver(mf, retry.code)).status).toBe(200);
    expect((await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }))).status).toBe('verified');
    for (const table of ['user', 'admission_ticket', 'session']) expect(await count(table, mf)).toBe(1);
  });

  test('P0 inbound batch fault rolls back deduplication, both rate buckets and verification', async () => {
    const mf = await instance(true);
    const first = await startWhatsApp(mf);
    const db = await mf.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER p0_fail_inbound BEFORE UPDATE OF state ON whatsapp_challenge
      BEGIN SELECT RAISE(ABORT, 'fixture storage unavailable'); END`).run();
    const failed = await deliver(mf, first.code, { eventId: 'p0-event', externalId: 'p0-external' });
    expect(failed.status).toBe(500);
    expect(await count('whatsapp_event', mf)).toBe(0);
    expect(await count('whatsapp_rate', mf)).toBe(0);
    expect(await db.prepare('SELECT state FROM whatsapp_challenge').first('state')).toBe('pending');
    await db.prepare('DROP TRIGGER p0_fail_inbound').run();
    const retried = await deliver(mf, first.code, { eventId: 'p0-event', externalId: 'p0-external' });
    expect(retried.status).toBe(200);
    expect(await count('whatsapp_event', mf)).toBe(1);
    expect(await count('whatsapp_rate', mf)).toBe(2);
    expect(await db.prepare('SELECT state FROM whatsapp_challenge').first('state')).toBe('verified');
    expect((await deliver(mf, first.code, { eventId: 'p0-event', externalId: 'p0-external' })).status).toBe(204);
  });

  test('P0 phone session fault leaves one admitted account and a fresh phone proof restores sign-in', async () => {
    const mf = await instance(true);
    const first = await startWhatsApp(mf);
    expect((await deliver(mf, first.code)).status).toBe(200);
    const db = await mf.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER p0_phone_session BEFORE INSERT ON session
      BEGIN SELECT RAISE(ABORT, 'fixture storage unavailable'); END`).run();
    expect((await request('/api/auth/whatsapp/status', undefined, { mf })).status).toBe(500);
    expect(await count('user', mf)).toBe(1);
    expect(await count('admission_ticket', mf)).toBe(1);
    expect(await count('session', mf)).toBe(0);
    expect(await db.prepare('SELECT state FROM whatsapp_challenge').first('state')).toBe('used');
    await db.prepare('DROP TRIGGER p0_phone_session').run();
    const retry = await startWhatsApp(mf, undefined, null);
    expect((await deliver(mf, retry.code)).status).toBe(200);
    expect((await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }))).status).toBe('verified');
    expect(await count('user', mf)).toBe(1);
    expect(await count('session', mf)).toBe(1);
  });

  test('WhatsApp: one ticket creates one phone account, and a used or bad ticket is refused at start', async () => {
    const mf = await instance(true);
    const ticket = await tickets.mint();
    const one = await startWhatsApp(mf, undefined, ticket);
    const oneCookie = cookie;
    cookie = '';
    const two = await startWhatsApp(mf, undefined, ticket);
    const twoCookie = cookie;
    expect((await deliver(mf, one.code, { from: '15555550160' })).status).toBe(200);
    expect((await deliver(mf, two.code, { from: '15555550161' })).status).toBe(200);
    expect((await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: oneCookie }))).status)
      .toBe('verified');
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: twoCookie })))
      .toEqual({ status: 'invitation_used' });
    expect(await count('user', mf)).toBe(1);
    cookie = '';
    await refusedWith(await request('/api/auth/whatsapp/start', {}, { mf, headers: { [ADMISSION_HEADER]: ticket } }),
      'INVITATION_USED');
    await refusedWith(await request('/api/auth/whatsapp/start', {}, {
      mf, headers: { [ADMISSION_HEADER]: 'invalid-ticket' },
    }), 'INVITATION_INVALID');
    expect(await count('whatsapp_challenge', mf)).toBe(2);
  });

  test('WhatsApp: a signup ticket display name is saved on the new phone account', async () => {
    const mf = await instance(true);
    const ticket = await tickets.mint({ name: 'Ada Lovelace' });
    const started = await startWhatsApp(mf, undefined, ticket);
    const challengeCookie = cookie;
    expect((await deliver(mf, started.code, { from: '15555550162' })).status).toBe(200);
    const verified = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: challengeCookie }));
    expect(verified).toMatchObject({ status: 'verified', user: { name: 'Ada Lovelace' } });
    const db = await mf.getD1Database('DB');
    const stored = await db.prepare('SELECT name FROM "user" WHERE id = ?').bind(verified.user.id)
      .first<{ name: string }>();
    expect(stored?.name).toBe('Ada Lovelace');
    // An existing phone account signing in again with a different named ticket keeps its name.
    cookie = '';
    const second = await startWhatsApp(mf, undefined, await tickets.mint({ name: 'Other Name' }));
    const secondCookie = cookie;
    expect((await deliver(mf, second.code, { from: '15555550162' })).status).toBe(200);
    const signedInAgain = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: secondCookie }));
    expect(signedInAgain).toMatchObject({ status: 'verified', user: { id: verified.user.id, name: 'Ada Lovelace' } });
  });
});

describe('session management', () => {
  // Signs in again with an existing passkey, returning the new session's cookie jar.
  async function signIn(authenticator: SoftwareAuthenticator) {
    cookie = '';
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    await jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(options, origin),
    }));
    return cookie;
  }
  async function sessionOf(jar: string) {
    return jsonOK(await request('/api/auth/get-session', undefined, { cookie: jar }));
  }
  async function tokens() {
    const db = await runtime.getD1Database('DB');
    return (await db.prepare('SELECT id, token, userId FROM session').all<{
      id: string; token: string; userId: string;
    }>()).results;
  }
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
  async function clearReads() {
    const db = await runtime.getD1Database('DB');
    await db.prepare('DELETE FROM query_log').run();
  }
  async function sessionReads() {
    const db = await runtime.getD1Database('DB');
    const rows = (await db.prepare('SELECT sql, token_hashes FROM query_log ORDER BY seq').all<{
      sql: string; token_hashes: string;
    }>()).results;
    return rows.filter(row => /\bFROM\s+"?session"?\b/i.test(row.sql));
  }

  test('list sessions shows only the caller\'s own sessions, without any token', async () => {
    const a = await signup();
    const a1 = cookie;
    const a2 = await signIn(a.authenticator);
    cookie = '';
    const b = await signup();
    expect((await request('/api/auth/list-sessions', undefined, { cookie: '' })).status).toBe(401);
    const response = await request('/api/auth/list-sessions', undefined, { cookie: a2 });
    const text = await response.clone().text();
    const listed = await jsonOK(response) as Array<Record<string, unknown>>;
    const stored = await tokens();
    expect(listed.map(session => session.id).sort()).toEqual(
      stored.filter(row => row.userId === a.userId).map(row => row.id).sort());
    expect(listed).toHaveLength(2);
    for (const session of listed) {
      expect(session.userId).toBe(a.userId);
      expect(session).not.toHaveProperty('token');
      expect(session.ipAddress).toBeTruthy();
    }
    expect(stored.some(row => row.userId === b.userId)).toBe(true);
    for (const row of stored) expect(text).not.toContain(row.token);
    expect((await sessionOf(a1)).user.id).toBe(a.userId);
  });

  test('an unauthenticated list-sessions reads no session row', async () => {
    await signup();
    await clearReads();
    expect((await request('/api/auth/list-sessions', undefined, { cookie: '' })).status).toBe(401);
    expect(await sessionReads()).toEqual([]);
  });

  test('revoking one session by id ends it and keeps the others', async () => {
    const a = await signup();
    const a1 = cookie;
    const a2 = await signIn(a.authenticator);
    const first = (await sessionOf(a1)).session.id;
    expect(await jsonOK(await request('/api/auth/revoke-session', { id: first }, { cookie: a2 })))
      .toEqual({ status: true });
    expect(await sessionOf(a1)).toBeNull();
    expect((await sessionOf(a2)).user.id).toBe(a.userId);
    const left = await jsonOK(await request('/api/auth/list-sessions', undefined, { cookie: a2 }));
    expect(left.map((session: { id: string }) => session.id)).not.toContain(first);
    expect(left).toHaveLength(1);
  });

  test('an unauthenticated revoke-session fails before any session read', async () => {
    const a = await signup();
    const a1 = cookie;
    const target = (await sessionOf(a1)).session.id;
    await clearReads();
    expect((await request('/api/auth/revoke-session', { id: target }, { cookie: '' })).status).toBe(401);
    // Authenticating first means the refusal happens before the Worker looks up any session row.
    expect(await sessionReads()).toEqual([]);
    expect((await sessionOf(a1)).user.id).toBe(a.userId);
  });

  test('another account\'s id never has its token read', async () => {
    const a = await signup();
    const a1 = cookie;
    const target = (await sessionOf(a1)).session.id;
    const targetToken = (await tokens()).find(row => row.id === target)!.token;
    cookie = '';
    await signup();
    const b1 = cookie;
    await clearReads();
    const response = await request('/api/auth/revoke-session', { id: target }, { cookie: b1 });
    // Better Auth answers the same for a session it will not touch; the session must survive.
    expect(response.status).toBe(200);
    expect(await jsonOK(response)).toEqual({ status: true });
    const reads = await sessionReads();
    // The caller's own session is read to authenticate; the target's token never is.
    expect(reads.some(row => row.token_hashes.split(',').includes(sha256(targetToken)))).toBe(false);
    // Every session lookup by id is scoped to the authenticated caller.
    for (const row of reads.filter(row => /\bid\s*=/i.test(row.sql))) {
      expect(row.sql, row.sql).toMatch(/\buserId\s*=/i);
    }
    expect((await sessionOf(a1)).user.id).toBe(a.userId);
  });

  test('revoke-sessions ends every session of the caller and no one else\'s', async () => {
    const a = await signup();
    const a1 = cookie;
    const a2 = await signIn(a.authenticator);
    cookie = '';
    await signup();
    const b1 = cookie;
    expect(await jsonOK(await request('/api/auth/revoke-sessions', {}, { cookie: a1 })))
      .toEqual({ status: true });
    expect(await sessionOf(a1)).toBeNull();
    expect(await sessionOf(a2)).toBeNull();
    expect((await tokens()).some(row => row.userId === a.userId)).toBe(false);
    expect((await sessionOf(b1)).user).toBeTruthy();
    expect((await request('/api/auth/revoke-sessions', {}, { cookie: '' })).status).toBe(401);
  });

  test('an unauthenticated revoke-sessions reads no session row', async () => {
    await signup();
    await clearReads();
    expect((await request('/api/auth/revoke-sessions', {}, { cookie: '' })).status).toBe(401);
    expect(await sessionReads()).toEqual([]);
  });

  test('another user\'s session cannot be revoked, by id or by token', async () => {
    const a = await signup();
    const a1 = cookie;
    const target = (await sessionOf(a1)).session.id;
    const token = (await tokens()).find(row => row.id === target)!.token;
    cookie = '';
    await signup();
    const b1 = cookie;
    // Better Auth answers the same for a session it will not touch; the session must survive.
    expect((await request('/api/auth/revoke-session', { id: target }, { cookie: b1 })).status).toBe(200);
    expect((await request('/api/auth/revoke-session', { id: target, token }, { cookie: b1 })).status)
      .toBe(200);
    expect((await request('/api/auth/revoke-session', { token }, { cookie: b1 })).status).toBe(400);
    expect((await request('/api/auth/revoke-session', { id: target }, { cookie: '' })).status).toBe(401);
    expect((await request('/api/auth/revoke-session', { id: 'unknown' }, { cookie: '' })).status).toBe(401);
    expect((await sessionOf(a1)).user.id).toBe(a.userId);
    expect((await sessionOf(b1)).user).toBeTruthy();
  });
});

describe('orphan account cleanup', () => {
  const hour = 60 * 60 * 1000;
  const iso = (age: number) => new Date(Date.now() - age).toISOString();
  async function cleanup() {
    const worker = await runtime.getWorker();
    await worker.scheduled({ cron: '17 * * * *', scheduledTime: new Date() });
  }
  async function insertUser(id: string, age: number, phoneNumber: string | null = null) {
    const db = await runtime.getD1Database('DB');
    await db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt,
      phoneNumber) VALUES (?, 'Automagik user', ?, 0, ?, ?, ?)`)
      .bind(id, `${id}@id.invalid`, iso(age), iso(age), phoneNumber).run();
  }
  async function count(sql: string, ...values: unknown[]) {
    const db = await runtime.getD1Database('DB');
    return (await db.prepare(sql).bind(...values).first<{ n: number }>())!.n;
  }
  async function age(userId: string, by: number) {
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE "user" SET createdAt = ? WHERE id = ?').bind(iso(by), userId).run();
  }

  test('cleanup removes an old passkeyless user with its sessions, accounts and challenges', async () => {
    // A real abandoned ceremony: an invited user requested options and never verified a passkey.
    await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined, await withTicket({})));
    const db = await runtime.getD1Database('DB');
    const user = (await db.prepare('SELECT id, createdAt FROM "user"').first<{
      id: string; createdAt: string;
    }>())!;
    expect(user.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(await count(`SELECT count(*) AS n FROM verification
      WHERE json_extract(value, '$.userData.id') = ?`, user.id)).toBe(1);
    await age(user.id, ORPHAN_MIN_AGE_MS + hour);
    const now = iso(0);
    // An expired session row goes with the user; a live one keeps the account (next test).
    await db.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId)
      VALUES ('s-orphan', ?, 't-orphan', ?, ?, ?)`).bind(iso(hour), now, now, user.id).run();
    await db.prepare(`INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt)
      VALUES ('a-orphan', ?, 'passkey', ?, ?, ?)`).bind(user.id, user.id, now, now).run();
    await db.prepare(`INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
      VALUES ('v-other', 'other', 'not json', ?, ?, ?)`).bind(now, now, now).run();
    await cleanup();
    expect(await count('SELECT count(*) AS n FROM "user" WHERE id = ?', user.id)).toBe(0);
    expect(await count('SELECT count(*) AS n FROM session WHERE userId = ?', user.id)).toBe(0);
    expect(await count('SELECT count(*) AS n FROM account WHERE userId = ?', user.id)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM verification
      WHERE json_valid(value) AND json_extract(value, '$.userData.id') = ?`, user.id)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM verification WHERE id = 'v-other'")).toBe(1);
  });

  test('cleanup keeps an old user that still has a live session', async () => {
    // A passkeyless account should not have a live session, but the guard is explicit rather
    // than relying on that: a live session row means the account is in use.
    await insertUser('live', ORPHAN_MIN_AGE_MS * 30);
    const now = iso(0);
    const later = new Date(Date.now() + hour).toISOString();
    const db = await runtime.getD1Database('DB');
    await db.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId)
      VALUES ('s-live', ?, 't-live', ?, ?, 'live')`).bind(later, now, now).run();
    await cleanup();
    expect(await count('SELECT count(*) AS n FROM "user" WHERE id = ?', 'live')).toBe(1);
    expect(await count("SELECT count(*) AS n FROM session WHERE id = 's-live'")).toBe(1);
  });

  test('cleanup keeps young passkeyless users, old users with a passkey and old phone accounts', async () => {
    const owner = await signup();
    await age(owner.userId, ORPHAN_MIN_AGE_MS * 30);
    // Expire the owner's session so the passkey condition, not the live-session guard, is what
    // keeps it; the guard has its own test below.
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE session SET expiresAt = ? WHERE userId = ?')
      .bind(iso(ORPHAN_MIN_AGE_MS * 2), owner.userId).run();
    await insertUser('young', ORPHAN_MIN_AGE_MS - hour);
    await insertUser('phone', ORPHAN_MIN_AGE_MS * 30, '+15555550127');
    await cleanup();
    for (const id of [owner.userId, 'young', 'phone']) {
      expect(await count('SELECT count(*) AS n FROM "user" WHERE id = ?', id), id).toBe(1);
    }
    expect(await count('SELECT count(*) AS n FROM passkey WHERE userId = ?', owner.userId)).toBe(1);
  });

  test('cleanup is bounded per run, leaves other accounts alone and finishes the backlog', async () => {
    // A real old account with a passkey must survive runs that are deleting orphans.
    const keeper = await signup();
    await age(keeper.userId, ORPHAN_MIN_AGE_MS * 30);
    for (let index = 0; index < ORPHAN_BATCH_LIMIT + 5; index++) {
      await insertUser(`orphan-${String(index).padStart(4, '0')}`, ORPHAN_MIN_AGE_MS + hour + index);
    }
    await cleanup();
    expect(await count('SELECT count(*) AS n FROM "user"')).toBe(6);
    expect(await count('SELECT count(*) AS n FROM "user" WHERE id = ?', keeper.userId)).toBe(1);
    await cleanup();
    expect(await count('SELECT count(*) AS n FROM "user"')).toBe(1);
    expect(await count('SELECT count(*) AS n FROM "user" WHERE id = ?', keeper.userId)).toBe(1);
    expect((await jsonOK(await request('/api/auth/get-session'))).user.id).toBe(keeper.userId);
  });
});

describe('profile pictures', () => {
  const endpoint = '/api/id/avatar';
  const png = () => readFile('test/fixtures/avatar.png');
  const avatarId = (picture: string) => new URL(picture).pathname.split('/').at(-1)!;
  const pictureUrl = /^https:\/\/id\.automagik\.si\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  async function change(method: string, body?: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
    const response = await runtime.dispatchFetch(origin + endpoint, {
      method, body, headers: { origin, cookie, 'cf-connecting-ip': `192.0.2.${ip++}`,
        'content-type': 'image/png', ...headers },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    return response;
  }

  const upload = async () => (await jsonOK(await change('PUT', await png()))).picture as string;

  test('avatar storage strips PNG, JPEG and WebP metadata and retains orientation 6', async () => {
    const { userId } = await signup();
    const db = await runtime.getD1Database('DB');
    let previous: string | undefined;
    for (const { name, type, image, expected, privateBytes, exifMarker } of await avatarUploads()) {
      const { picture } = await jsonOK(await change('PUT', image,
        { 'content-type': `${type}; param=test` }));
      expect(picture).toMatch(pictureUrl);
      expect(picture).not.toContain(userId);
      expect(picture).not.toBe(previous);
      if (previous) {
        const obsolete = await runtime.dispatchFetch(previous);
        expect(obsolete.status).toBe(404);
        expect(obsolete.headers.get('cache-control')).toBe('no-store');
      }
      const row = await db.prepare('SELECT data, contentType, id FROM user_avatar WHERE userId = ?')
        .bind(userId).first<{ data: unknown; contentType: string; id: string }>();
      expect(row?.id).toBe(avatarId(picture));
      expect(row?.contentType).toBe(type);
      expect(toUint8Array(row?.data), name).toEqual(Uint8Array.from(expected));
      const account = await jsonOK(await request('/api/auth/get-session'));
      expect(account.user.image).toBe(picture);
      expect(account.user).not.toHaveProperty('email');
      let published: Buffer<ArrayBuffer> | undefined;
      for (const method of ['GET', 'HEAD']) {
        const served = await runtime.dispatchFetch(picture, { method });
        expect(served.status).toBe(200);
        expect(served.headers.get('content-type')).toBe(type);
        expect(served.headers.get('content-length')).toBe(String(expected.length));
        expect(served.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(served.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
        expect(served.headers.get('content-disposition')).toBe('inline');
        expect(served.headers.get('x-content-type-options')).toBe('nosniff');
        expect(served.headers.get('content-security-policy')).toBe(
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
          "connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
        expect(served.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
        expect(served.headers.get('referrer-policy')).toBe('no-referrer');
        expect(served.headers.get('x-frame-options')).toBe('DENY');
        const body = Buffer.from(await served.arrayBuffer());
        expect(body, name).toEqual(method === 'GET' ? expected : Buffer.alloc(0));
        if (method === 'GET') published = body;
      }
      previous = picture;
      if (exifMarker) {
        const start = published!.indexOf(exifMarker);
        expect(start, name).toBeGreaterThanOrEqual(0);
        const offset = start + exifMarker.length + (type === 'image/webp' ? 4 : 0);
        expect(published!.subarray(offset, offset + 26).toString('hex'), name)
          .toBe('4d4d002a00000008000101120003000000010006000000000000');
      }
      if (privateBytes.length) {
        for (const marker of privateBytes) {
          expect(image.includes(marker), `${name} fixture ${marker}`).toBe(true);
          expect(published!.includes(marker), `${name} served ${marker}`).toBe(false);
        }
        // A second upload validates the bytes we actually published.
        const replay = await jsonOK(await change('PUT', published, { 'content-type': type }));
        expect(replay.picture).toMatch(pictureUrl);
        expect(Buffer.from(await (await runtime.dispatchFetch(replay.picture)).arrayBuffer())).toEqual(published);
        previous = replay.picture;
      }
    }

    for (const path of ['/avatars/', '/avatars/not-a-uuid', '/avatars/..%2Fsign-in',
      `${new URL(previous!).pathname}.svg`, new URL(previous!).pathname.toUpperCase().replace('/AVATARS', '/avatars')]) {
      const malformed = await runtime.dispatchFetch(origin + path);
      expect(malformed.status, path).toBe(404);
      expect(malformed.headers.get('cache-control')).toBe('no-store');
    }
    const invalidMethod = await runtime.dispatchFetch(previous!, { method: 'POST' });
    expect(invalidMethod.status).toBe(405);
    expect(invalidMethod.headers.get('allow')).toBe('GET, HEAD');
    expect(invalidMethod.headers.get('cache-control')).toBe('no-store');

    for (const length of [0, MAX_AVATAR_BYTES + 1]) {
      await expect(db.prepare('UPDATE user_avatar SET data = zeroblob(?) WHERE userId = ?')
        .bind(length, userId).run()).rejects.toThrow('CHECK constraint failed');
    }

    // A real account deletion cascades through the new foreign key.
    await db.prepare('DELETE FROM "user" WHERE id = ?').bind(userId).run();
    expect(await db.prepare('SELECT id FROM user_avatar WHERE userId = ?').bind(userId).first()).toBeNull();
    expect((await runtime.dispatchFetch(previous!)).status).toBe(404);
  });

  test('avatar storage omits EXIF when orientation is 1', async () => {
    await signup();
    for (const { image, type, expected, exifMarker } of await avatarUploads(1)) {
      if (!exifMarker) continue;
      expect(image.includes(exifMarker), type).toBe(true);
      const { picture } = await jsonOK(await change('PUT', image, { 'content-type': type }));
      const served = Buffer.from(await (await runtime.dispatchFetch(picture)).arrayBuffer());
      expect(served, type).toEqual(expected);
      expect(served.includes(exifMarker), type).toBe(false);
    }
  });

  test('avatar uploads reject metadata inside an animated WebP frame', async () => {
    await signup();
    const headers = { 'content-type': 'image/webp' };
    await jsonOK(await change('PUT', await animatedWebp(false), headers));
    const invalid = await change('PUT', await animatedWebp(true), headers);
    await expectError(invalid, 400, 'INVALID_AVATAR');
  });

  test('avatar upload and removal keep the user updatedAt an ISO timestamp in D1 and the session', async () => {
    const { userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const image = await png();
    for (const method of ['PUT', 'DELETE']) {
      await jsonOK(await change(method, method === 'PUT' ? image : undefined));
      const session = await jsonOK(await request('/api/auth/get-session'));
      const updatedAt = session.user.updatedAt;
      const row = await db.prepare('SELECT typeof("updatedAt") AS kind FROM "user" WHERE id = ?')
        .bind(userId).first();
      expect(row?.kind, method).toBe('text');
      expect(typeof updatedAt, method).toBe('string');
      expect(new Date(updatedAt).toISOString(), method).toBe(updatedAt);
      if (method === 'PUT') {
        const stored = await db.prepare('SELECT updatedAt FROM user_avatar WHERE userId = ?')
          .bind(userId).first('updatedAt');
        expect(stored).toBe(Date.parse(updatedAt));
      }
    }
  });

  test('avatar mutation rejects missing sessions and cross-origin requests before database writes', async () => {
    const image = await png();
    await expectError(await change('PUT', image), 401, 'UNAUTHORIZED');
    await expectError(await change('DELETE'), 401, 'UNAUTHORIZED');
    const method = await change('POST');
    expect(method.status).toBe(405);
    expect(method.headers.get('allow')).toBe('PUT, DELETE');

    const { userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const crossOriginHeaders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
      { origin: 'https://evil.example' }, { referer: 'https://evil.example/x' }, { referer: 'invalid' },
    ];
    for (const headers of crossOriginHeaders) {
      await expectError(await change('PUT', image, headers), 403, 'FORBIDDEN');
      await expectError(await change('DELETE', undefined, headers), 403, 'FORBIDDEN');
    }
    expect(await db.prepare('SELECT id FROM user_avatar').first()).toBeNull();
    expect(await db.prepare('SELECT count FROM rateLimit WHERE key = ?').bind(`avatar:${userId}`).first()).toBeNull();
    expect((await change('PUT', image, { 'sec-fetch-site': 'same-origin', referer: `${origin}/account` })).status)
      .toBe(200);
    expect((await change('DELETE', undefined, { 'sec-fetch-site': 'none' })).status).toBe(200);
  });

  test('avatar upload rejects spoofed, truncated, oversized and non-image payloads', async () => {
    await signup();
    const image = await png();
    const jpeg = await readFile('test/fixtures/avatar.jpg');
    const webp = await readFile('test/fixtures/avatar.webp');
    const svg = Buffer.from('<svg onload="alert(1)">');
    const html = Buffer.from('<!DOCTYPE html><script>alert(1)</script>');
    const hugePng = Buffer.from(image);
    hugePng.writeUInt32BE(4097, 16);
    const badWebp = Buffer.from(webp);
    badWebp.writeUInt32LE(webp.length, 4);

    await expectError(await change('PUT', svg, { 'content-type': 'image/svg+xml' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
    for (const [bytes, type] of [
      [svg, 'image/png'], [html, 'image/png'], [html, 'image/jpeg'],
      [Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), html, Buffer.from([0xff, 0xd9])]), 'image/jpeg'],
      [image, 'image/jpeg'], [jpeg, 'image/png'], [image.subarray(0, 24), 'image/png'],
      [jpeg.subarray(0, jpeg.length - 2), 'image/jpeg'], [webp.subarray(0, 20), 'image/webp'],
      [hugePng, 'image/png'], [badWebp, 'image/webp'], [Buffer.concat([image, html]), 'image/png'],
      [Buffer.concat([jpeg, html, Buffer.from([0xff, 0xd9])]), 'image/jpeg'],
      [Buffer.concat([webp, html]), 'image/webp'],
      [Buffer.from('GIF89a'), 'image/png'], [Buffer.from('%PDF-1.5'), 'image/png'],
    ] as const) {
      await expectError(await change('PUT', bytes, { 'content-type': type }), 400, 'INVALID_AVATAR');
    }
    await expectError(await change('PUT', new Uint8Array()), 400, 'AVATAR_EMPTY');
    await expectError(await change('PUT', new Uint8Array(MAX_AVATAR_BYTES + 1)), 413, 'AVATAR_TOO_LARGE');

    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT id FROM user_avatar').first()).toBeNull();
    expect((await jsonOK(await request('/api/auth/get-session'))).user.image).toBeNull();
  });

  test('avatar uploads and deletes share an atomic per-account rate limit', async () => {
    const { userId } = await signup();
    const image = await png();
    const results = await Promise.all(Array.from({ length: 22 }, (_, index) =>
      index % 2 === 0 ? change('PUT', image) : change('DELETE')));
    expect(results.filter(response => response.status === 200)).toHaveLength(20);
    const refused = results.filter(response => response.status === 429);
    expect(refused).toHaveLength(2);
    for (const response of refused) {
      const wait = response.headers.get('x-retry-after');
      expect(wait).toMatch(/^[1-9]\d*$/);
      expect(Number(wait)).toBeLessThanOrEqual(60);
      expect(response.headers.get('retry-after')).toBe(wait);
      await expectError(response, 429, 'RATE_LIMITED');
    }
    const db = await runtime.getD1Database('DB');
    const session = await jsonOK(await request('/api/auth/get-session'));
    const current = await db.prepare('SELECT id FROM user_avatar WHERE userId = ?').bind(userId).first<{ id: string }>();
    expect(session.user.image).toBe(current ? `${origin}/avatars/${current.id}` : null);

    await db.prepare('UPDATE rateLimit SET lastRequest = ? WHERE key = ?').bind(Date.now() - 61_000, `avatar:${userId}`).run();
    expect((await change('DELETE')).status).toBe(200);
  });

  test('avatar mutation rolls back both sides if updating the user fails', async () => {
    const { userId } = await signup();
    const picture = await upload();
    const db = await runtime.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER refused_avatar_update BEFORE UPDATE OF image ON "user"
      BEGIN SELECT RAISE(ABORT, 'test refused the user update'); END`).run();
    for (const response of [await change('PUT', await png()), await change('DELETE')]) {
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('Internal Server Error');
    }
    expect(await db.prepare('SELECT image FROM "user" WHERE id = ?').bind(userId).first('image')).toBe(picture);
    expect((await runtime.dispatchFetch(picture)).status).toBe(200);
  });

  test('avatar claims honor profile and explicit UserInfo requests, and omit deleted or untrusted pictures', async () => {
    const { userId } = await signup();
    const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
    expect(metadata.claims_supported).toContain('picture');
    const picture = await upload();

    async function claims(overrides?: Record<string, string>) {
      const token = await jsonOK(await exchange(await code(overrides)));
      const signed = await verifyIdToken(token.id_token, 'automagik-desktop');
      const info = await jsonOK(await request('/api/auth/oauth2/userinfo', undefined, {
        headers: { authorization: `Bearer ${token.access_token}` }, cookie: '',
      }));
      expect(signed.sub).toBe(userId);
      expect(info.sub).toBe(userId);
      return { signed, info };
    }

    const profile = await claims();
    expect(profile.signed).toMatchObject({ name: 'Automagik user', picture });
    expect(profile.info.picture).toBe(picture);
    const minimal = await claims({ scope: 'openid' });
    expect(minimal.signed).not.toHaveProperty('name');
    expect(minimal.signed).not.toHaveProperty('picture');
    expect(minimal.info).not.toHaveProperty('picture');
    const explicit = await claims({ scope: 'openid', claims: JSON.stringify({ userinfo: { picture: null } }) });
    expect(explicit.signed).not.toHaveProperty('picture');
    expect(explicit.info.picture).toBe(picture);

    expect(await jsonOK(await change('DELETE'))).toEqual({ picture: null });
    expect((await runtime.dispatchFetch(picture)).status).toBe(404);
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT image FROM "user" WHERE id = ?').bind(userId).first('image')).toBeNull();
    for (const value of [null, 'https://evil.example/x.png', 'javascript:alert(1)', picture + '?spoof=1']) {
      if (value) await db.prepare('UPDATE "user" SET image = ? WHERE id = ?').bind(value, userId).run();
      const state = await claims();
      expect(state.signed).not.toHaveProperty('picture');
      expect(state.info).not.toHaveProperty('picture');
      const session = await jsonOK(await request('/api/auth/get-session'));
      expect(session.user.image).toBeNull();
      expect(session.user).not.toHaveProperty('email');
    }
  });
});
