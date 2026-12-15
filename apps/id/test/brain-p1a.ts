import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet } from 'jose';
import { migrate } from './migrations';
import { clientSeedSQL } from '../scripts/client-seed';
import { SoftwareAuthenticator } from './authenticator';
import { ADMISSION_HEADER, admissions, TEST_ISSUER, type Admissions } from './admission';

export const RACE_HOLD_HEADER = 'x-test-race-hold';
export const RACE_BARRIER_URL = 'https://race-barrier.invalid/hold';
export type RaceHoldStage = 'after-consume' | 'before-open' | 'after-open';

export const origin = 'https://id.automagik.si';
export const issuer = origin + '/api/auth';
export const cli = { client_id: 'brain-cli', redirect_uri: 'http://127.0.0.1:53001/callback' };
export const desktop = { client_id: 'automagik-desktop', redirect_uri: cli.redirect_uri };
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const verifier = randomBytes(48).toString('base64url');
export type WorkerResponse = Awaited<ReturnType<Miniflare['dispatchFetch']>>;

export function p1aWorker({ provisionCli = false, bindings = () => ({}), outbound }: {
  provisionCli?: boolean; bindings?: () => Record<string, string>;
  /** Answers the Worker's other outbound requests (a CIMD document); undefined still throws. */
  outbound?: (request: Request) => Promise<Response | undefined> | Response | undefined;
} = {}) {
  let root: string;
  let ticket: Admissions;
  let secret: string;
  let script: string;
  let raceScript: string | undefined;
  let state: string;
  let runtimes: Miniflare[];
  let cookie: string;
  let ip: number;

  function isolate(overrides: Record<string, string> = {}) {
    const runtime = new Miniflare({
      modules: [{ type: 'ESModule', path: 'worker-p1a.mjs', contents: script }],
      compatibilityDate: '2025-11-18', compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'brain-p1a-local' }, d1Persist: state,
      bindings: {
        BETTER_AUTH_URL: origin, PASSKEY_RP_ID: 'automagik.si', BETTER_AUTH_SECRET: secret,
        ADMISSION_KEYS: ticket.keys, ADMISSION_ISSUER: TEST_ISSUER,
        WHATSAPP_RECEIVING_NUMBER: '+15550001002', OMNI_INBOUND_TOKEN: secret,
        ...bindings(), ...overrides,
      },
      outboundService: async request => {
        if (request.method === 'GET' && request.url === issuer + '/jwks') return runtime.dispatchFetch(request.url);
        const answer = outbound ? await outbound(request as unknown as Request) : undefined;
        if (answer) return answer as never;
        throw new Error('Unexpected outbound HTTP request');
      },
    });
    runtimes.push(runtime);
    return runtime;
  }

  async function raceIsolate(onHold: (stage: string) => Promise<void>) {
    if (!raceScript) {
      const bundle = await build({
        entryPoints: ['test/p1a-race-worker.ts'], write: false, bundle: true, format: 'esm',
        platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker'], external: ['node:*', 'cloudflare:*'],
      });
      raceScript = bundle.outputFiles[0].text;
    }
    const runtime = new Miniflare({
      modules: [{ type: 'ESModule', path: 'worker-p1a-race.mjs', contents: raceScript }],
      compatibilityDate: '2025-11-18', compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'brain-p1a-local' }, d1Persist: state,
      bindings: {
        BETTER_AUTH_URL: origin, PASSKEY_RP_ID: 'automagik.si', BETTER_AUTH_SECRET: secret,
        ADMISSION_KEYS: ticket.keys, ADMISSION_ISSUER: TEST_ISSUER,
        WHATSAPP_RECEIVING_NUMBER: '+15550001002', OMNI_INBOUND_TOKEN: secret,
      },
      outboundService: async request => {
        if (request.method === 'GET' && request.url === issuer + '/jwks') return runtime.dispatchFetch(request.url);
        if (request.url.startsWith(RACE_BARRIER_URL)) {
          await onHold(new URL(request.url).searchParams.get('stage') ?? '');
          return new Response('ok');
        }
        throw new Error('Unexpected outbound HTTP request');
      },
    });
    runtimes.push(runtime);
    return runtime;
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'id-p1a-'));
    ticket = await admissions(origin);
    secret = randomBytes(32).toString('hex');
    const bundle = await build({
      entryPoints: ['src/index.ts'], write: false, bundle: true, format: 'esm',
      platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker'], external: ['node:*', 'cloudflare:*'],
    });
    script = bundle.outputFiles[0].text;
  });
  beforeEach(async () => {
    state = await mkdtemp(join(root, 'd1-'));
    runtimes = [];
    cookie = '';
    ip = 0;
    const db = await isolate().getD1Database('DB');
    await migrate(db);
    const seed = clientSeedSQL(digest(secret)).split(';').filter(sql => sql.trim());
    await db.batch(seed.map(sql => db.prepare(sql)));
    if (provisionCli) await enableCli();
  });
  afterEach(async () => { await Promise.all(runtimes.map(runtime => runtime.dispose())); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  async function request(path: string, options: {
    json?: Record<string, unknown>; form?: Record<string, string> | URLSearchParams;
    headers?: Record<string, string>; runtime?: Miniflare; session?: boolean;
    /** A raw body sent as given; the caller names its content type in `headers`. */
    body?: string; method?: string;
  } = {}) {
    const { form, json } = options;
    const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : options.body;
    const response = await (options.runtime ?? runtimes[0]).dispatchFetch(origin + path, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'), redirect: 'manual',
      headers: {
        accept: 'application/json', origin, 'cf-connecting-ip': `2001:db8::${(++ip).toString(16)}`,
        ...(options.session === false ? {} : { cookie }),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      }, body,
    });
    if (options.session !== false) {
      const jar = new Map(cookie.split('; ').filter(Boolean).map(pair => [pair.split('=')[0], pair]));
      for (const header of response.headers.getSetCookie()) {
        const pair = header.split(';')[0];
        jar.set(pair.split('=')[0], pair);
      }
      cookie = [...jar.values()].join('; ');
    }
    const empty = [204, 205, 304].includes(response.status);
    if (empty) await response.body?.cancel();
    return new Response(empty ? null : await response.arrayBuffer(), {
      status: response.status, statusText: response.statusText, headers: response.headers,
    }) as unknown as WorkerResponse;
  }

  async function redirect(response: WorkerResponse) {
    const location = response.headers.get('location');
    return new URL(location ?? (await jsonOK<{ url: string }>(response)).url, origin);
  }

  async function signup() {
    const authenticator = new SoftwareAuthenticator();
    const options = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0]>(
      await request('/api/auth/passkey/generate-register-options', { headers: { [ADMISSION_HEADER]: await ticket.mint() } }));
    await jsonOK(await request('/api/auth/passkey/verify-registration', {
      json: { response: authenticator.register(options, origin), createSession: true },
    }));
    return authenticator;
  }

  async function recover(userId: string) {
    const headers = { [ADMISSION_HEADER]: await ticket.mint({ use: 'recover', sub: userId }) };
    const started = await request('/api/auth/passkey/recover/generate-register-options', { session: false, headers });
    const jar = started.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ');
    const options = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0]>(started);
    const replacement = new SoftwareAuthenticator();
    const finished = await request('/api/auth/passkey/recover/verify-registration', {
      session: false,
      headers: { ...headers, cookie: jar },
      json: { response: replacement.register(options, origin) },
    });
    expect(await jsonOK(finished)).toEqual({ status: true });
    return replacement;
  }

  async function authorize(params: Record<string, string> = {}) {
    return request('/api/auth/oauth2/authorize?' + new URLSearchParams({
      ...cli, response_type: 'code', scope: 'brain:interactive offline_access', state: 'test-state',
      code_challenge: digest(verifier), code_challenge_method: 'S256', ...params,
    }));
  }

  async function code(params: Record<string, string> = {}) {
    let target = await redirect(await authorize(params));
    if (target.pathname === '/consent') {
      target = await redirect(await request('/api/auth/oauth2/consent', {
        json: { accept: true, oauth_query: target.search.slice(1) },
      }));
    }
    const code = target.searchParams.get('code');
    expect(code, target.searchParams.get('error') ?? target.pathname).toBeTruthy();
    return code!;
  }

  async function exchange(code: string, params: Record<string, string> = {}) {
    return request('/api/auth/oauth2/token', { session: false, form: {
      grant_type: 'authorization_code', ...cli, code, code_verifier: verifier, ...params,
    } });
  }

  const db = () => runtimes[0].getD1Database('DB');
  async function enableCli() {
    await (await db()).prepare('UPDATE oauthClient SET disabled = 0 WHERE clientId = ?').bind(cli.client_id).run();
  }
  const jwks = async () => createLocalJWKSet(await jsonOK(await request('/api/auth/jwks')));
  return { request, redirect, signup, recover, authorize, code, exchange, jwks, isolate, raceIsolate,
    db, enableCli, inboundSecret: () => secret, mintTicket: (claims?: Record<string, unknown>) => ticket.mint(claims) };
}

export async function jsonOK<T = unknown>(response: WorkerResponse): Promise<T> {
  const body = await response.text();
  expect(response.status, response.ok ? undefined : body).toBe(200);
  return JSON.parse(body) as T;
}

export type Tokens = { access_token: string; refresh_token?: string; id_token?: string; expires_in: number; scope: string };
