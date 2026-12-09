import { beforeAll, afterAll, beforeEach, afterEach, expect } from 'vitest';
import { build } from 'esbuild';
import { Miniflare, type MiniflareOptions } from 'miniflare';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { migrate } from './migrations';
import { clientSeedSQL } from '../scripts/client-seed';
import { SoftwareAuthenticator } from './authenticator';
import { ADMISSION_HEADER, admissions, TEST_ISSUER, type Admissions } from './admission';

// The service runs on a subdomain of the passkey site name, as it does for real.
export const origin = 'https://id.automagik.si';
export const siteName = 'automagik.si';
export const cloudSecret = 'test-only-cloud-client-secret-never-deployed';
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const verifier = 'a'.repeat(64);
export const inboundToken = 'test-only-inbound-token-placeholder-not-deployed';
let bundle: string;
let root: string;
let state: string;
let runtimes: Miniflare[];
export let runtime: Miniflare;
export let cookie: string;
let ip: number;
export let tickets: Admissions;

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

// Vitest isolates this module per test file. Each file builds once, and each test gets its own D1 state.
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

export async function instance(whatsapp = false, _unused?: undefined, pages = false, config: Record<string, string> = {},
  handleRuntimeStdio?: MiniflareOptions['handleRuntimeStdio'],
  external?: (request: Pick<Request, 'method' | 'url' | 'text'>) => Promise<Response>) {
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
      if (external) return external(request);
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

export async function freshDatabase(prefix: string, { makeCurrent = false } = {}) {
  state = resolve(await mkdtemp(`${root}/${prefix}`));
  const mf = await instance();
  if (makeCurrent) runtime = mf;
  return mf;
}

export async function disposeInstance(mf: Miniflare) {
  await mf.dispose();
  runtimes = runtimes.filter(instance => instance !== mf);
}

export async function createQueryLog(db: Awaited<ReturnType<Miniflare['getD1Database']>>) {
  // The instrumented binding writes every SELECT here; the suite clears it before a route.
  await db.prepare('CREATE TABLE query_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'sql TEXT NOT NULL, token_hashes TEXT NOT NULL)').run();
}

beforeEach(async () => {
  runtimes = [];
  await freshDatabase('db-', { makeCurrent: true });
  const db = await runtime.getD1Database('DB');
  await migrate(db);
  const seed = clientSeedSQL(digest(cloudSecret)).split(';').filter(Boolean);
  await db.batch(seed.map(sql => db.prepare(sql)));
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

export function setCookie(value: string) {
  cookie = value;
}

export function nextIp() {
  return `192.0.2.${ip++}`;
}

export async function request(path: string, body?: unknown, options: {
  mf?: Miniflare; method?: string; form?: boolean; cookie?: string; ip?: string;
  headers?: Record<string, string>;
} = {}) {
  const headers = {
    ...(options.form ? {} : { origin }), 'cf-connecting-ip': options.ip ?? nextIp(),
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

export async function jsonOK(response: Awaited<ReturnType<typeof request>>) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  try { return JSON.parse(text); } catch { throw new Error(`Invalid JSON response: ${text}`); }
}

export async function verifyIdToken(token: string, audience: string) {
  const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
  const jwks = createLocalJWKSet(await jsonOK(await request(new URL(metadata.jwks_uri).pathname)));
  return (await jwtVerify(token, jwks, { issuer: metadata.issuer, audience })).payload;
}

export async function expectError(response: Awaited<ReturnType<typeof request>>, status: number, code: string) {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  expect(JSON.parse(text).code).toBe(code);
  return text;
}

/** The header that carries a fresh admission ticket: account creation is invite only. */
export async function admit(claims?: Record<string, unknown>) {
  return { [ADMISSION_HEADER]: await tickets.mint(claims) };
}
export async function withTicket(options: { cookie?: string; headers?: Record<string, string> }) {
  return { ...options, headers: { ...options.headers, ...(await admit()) } };
}

export async function signup(oauth_query?: string) {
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

export function authorization(overrides: Record<string, string> = {}) {
  const query = new URLSearchParams({
    client_id: 'automagik-desktop', redirect_uri: 'http://127.0.0.1:53001/callback',
    response_type: 'code', scope: 'openid profile', state: 'test-state', nonce: 'test-nonce',
    code_challenge: digest(verifier), code_challenge_method: 'S256', ...overrides,
  });
  for (const [key, value] of [...query]) if (value === '') query.delete(key);
  return '/api/auth/oauth2/authorize?' + query;
}

export async function authorizationResult(overrides: Record<string, string> = {}) {
  const response = await request(authorization(overrides));
  const body = await response.text();
  const target = response.headers.get('location') ?? JSON.parse(body).url;
  return { response, url: new URL(target, origin), body };
}

export async function code(overrides?: Record<string, string>) {
  const result = await authorizationResult(overrides);
  expect(result.url.origin).toBe('http://127.0.0.1:53001');
  expect(result.url.searchParams.get('state')).toBe('test-state');
  expect(result.url.searchParams.has('error'), result.body).toBe(false);
  return result.url.searchParams.get('code')!;
}

export function exchange(authorizationCode: string, extra: Record<string, string> = {}) {
  const body: Record<string, string> = {
    grant_type: 'authorization_code', client_id: 'automagik-desktop', code: authorizationCode,
    redirect_uri: 'http://127.0.0.1:53001/callback', code_verifier: verifier, ...extra,
  };
  for (const [key, value] of Object.entries(body)) if (value === '') delete body[key];
  return request('/api/auth/oauth2/token', body, { form: true, cookie: '' });
}

export async function startWhatsApp(mf: Miniflare, oauth_query?: string, ticket: string | null | 'mint' = 'mint') {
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

export function deliver(mf: Miniflare, code: string, options: {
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
