import { describe, expect, test, vi } from 'vitest';
import { parseUserInput } from 'better-auth/db';
import { createAuth, type Env } from '../src/auth';
import { detectLocale, localeClaim, pageInLanguage, rememberDetectedLocale } from '../src/locale';
import { SoftwareAuthenticator } from './authenticator';
import {
  code, cookie, exchange, expectError, jsonOK, nextIp, origin, request, runtime, setCookie, signup,
  verifyIdToken, withTicket,
} from './service-harness';

const ENDPOINT = '/api/id/locale';
const SESSION = '/api/auth/get-session';
const LOCALES = ['en', 'pt-BR', 'es'];

async function change(body: unknown, headers: Record<string, string> = {}, method = 'PUT') {
  const response = await runtime.dispatchFetch(origin + ENDPOINT, {
    method, body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: { origin, cookie, 'cf-connecting-ip': nextIp(), 'content-type': 'application/json', ...headers },
  });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  return response;
}
const choose = async (locale: string | null) => jsonOK(await change({ locale }));

async function stored(userId: string) {
  return (await runtime.getD1Database('DB')).prepare('SELECT locale, detectedLocale FROM "user" WHERE id = ?')
    .bind(userId).first<{ locale: string | null; detectedLocale: string | null }>();
}
async function setDetected(userId: string, value: string | null) {
  await (await runtime.getD1Database('DB')).prepare('UPDATE "user" SET detectedLocale = ? WHERE id = ?')
    .bind(value, userId).run();
}
async function signIn(authenticator: SoftwareAuthenticator, headers: Record<string, string> = {}) {
  const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
  return jsonOK(await request('/api/auth/passkey/verify-authentication',
    { response: authenticator.authenticate(options, origin) }, { headers }));
}
async function claims(overrides?: Record<string, string>) {
  const token = await jsonOK(await exchange(await code(overrides)));
  return {
    signed: await verifyIdToken(token.id_token, 'automagik-desktop'),
    info: await jsonOK(await request('/api/auth/oauth2/userinfo', undefined, {
      headers: { authorization: `Bearer ${token.access_token}` }, cookie: '',
    })),
    token,
  };
}

describe('language preference', () => {
  test('locale is stored, returned by the session and cleared with null', async () => {
    const { userId } = await signup();
    expect((await jsonOK(await request(SESSION))).user).toMatchObject({ locale: null, detectedLocale: null });
    for (const locale of [...LOCALES, null]) {
      expect(await choose(locale)).toEqual({ locale });
      const { user } = await jsonOK(await request(SESSION));
      expect(user.locale).toBe(locale);
      expect(new Date(user.updatedAt).toISOString()).toBe(user.updatedAt);
      expect(await stored(userId)).toEqual({ locale, detectedLocale: null });
    }
  });

  test('locale refuses every other value and body, and keeps the choice', async () => {
    const { userId } = await signup();
    await choose('es');
    const bodies = [
      { locale: 'pt' }, { locale: 'EN' }, { locale: 'pt-br' }, { locale: 'fr' }, { locale: '' }, { locale: 1 },
      { locale: ['en'] }, { locale: { en: 1 } }, {}, { language: 'en' }, { locale: 'en', name: 'Other' },
      ['en'], 'en', '', 'null', '{"locale":',
    ];
    for (const body of bodies) await expectError(await change(body), 400, 'INVALID_LOCALE');
    expect(await stored(userId)).toEqual({ locale: 'es', detectedLocale: null });
    // The database holds the same line, whatever writes to it.
    const db = await runtime.getD1Database('DB');
    for (const column of ['locale', 'detectedLocale']) {
      await expect(db.prepare(`UPDATE "user" SET ${column} = 'fr' WHERE id = ?`).bind(userId).run())
        .rejects.toThrow('CHECK constraint failed');
    }
  });

  test('locale refuses missing sessions, other origins and other methods before any write', async () => {
    await expectError(await change({ locale: 'en' }), 401, 'UNAUTHORIZED');
    const { userId } = await signup();
    const crossOriginHeaders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
      { origin: 'https://evil.example' }, { referer: 'https://evil.example/x' },
    ];
    for (const headers of crossOriginHeaders) {
      await expectError(await change({ locale: 'en' }, headers), 403, 'FORBIDDEN');
    }
    for (const method of ['GET', 'POST', 'DELETE']) {
      const response = await change({ locale: 'en' }, {}, method);
      expect(response.headers.get('allow')).toBe('PUT');
      await expectError(response, 405, 'METHOD_NOT_ALLOWED');
    }
    expect(await stored(userId)).toEqual({ locale: null, detectedLocale: null });
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT count FROM rateLimit WHERE key = ?').bind(`locale:${userId}`).first()).toBeNull();
  });

  test('locale changes have their own per-account rate limit', async () => {
    const { userId } = await signup();
    const results = await Promise.all(Array.from({ length: 21 }, () => change({ locale: 'en' })));
    expect(results.filter(response => response.status === 200)).toHaveLength(20);
    const refused = results.find(response => response.status === 429)!;
    expect(refused.headers.get('x-retry-after')).toMatch(/^[1-9]\d*$/);
    expect(refused.headers.get('retry-after')).toBe(refused.headers.get('x-retry-after'));
    await expectError(refused, 429, 'RATE_LIMITED');
    const db = await runtime.getD1Database('DB');
    expect(await db.prepare('SELECT key FROM rateLimit WHERE key = ?').bind(`avatar:${userId}`).first()).toBeNull();
  });

  test('locale cannot be set through generic sign-up or update-user input', async () => {
    const authenticator = new SoftwareAuthenticator();
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options?locale=es', undefined,
      await withTicket({})));
    await jsonOK(await request('/api/auth/passkey/verify-registration', {
      response: authenticator.register(options, origin), createSession: true, locale: 'es', detectedLocale: 'es',
    }));
    const { user } = await jsonOK(await request(SESSION));
    expect((await request('/api/auth/update-user', { locale: 'es', detectedLocale: 'es' })).status).toBe(404);
    expect(await stored(user.id)).toEqual({ locale: null, detectedLocale: null });
    // Were the stock routes ever offered, Better Auth itself refuses both fields.
    const auth = createAuth({
      BETTER_AUTH_URL: origin, PASSKEY_RP_ID: 'automagik.si',
      BETTER_AUTH_SECRET: 'test-only-auth-secret-placeholder-never-deployed',
    } as Env, { waitUntil() {} });
    for (const field of ['locale', 'detectedLocale']) {
      for (const action of ['create', 'update'] as const) {
        expect(() => parseUserInput(auth.options, { [field]: 'es' }, action), `${action} ${field}`)
          .toThrow(`${field} is not allowed to be set`);
      }
    }
  });
});

describe('detected language', () => {
  test('Accept-Language picks the first supported language by quality', () => {
    for (const [header, expected] of [
      ['pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7', 'pt-BR'], ['pt-PT', 'pt-BR'], ['PT', 'pt-BR'],
      ['es-419,es;q=0.9', 'es'], ['es-MX', 'es'], ['en-GB', 'en'],
      ['fr-FR,fr;q=0.9,es;q=0.5,en;q=0.4', 'es'], ['en;q=0.2, es;q=0.8, pt;q=0.8', 'es'],
      ['en;q=0, pt;q=0.1', 'pt-BR'], ['en ; q=0.3 , pt ; q=0.4', 'pt-BR'],
      ['fr,de;q=0.8', null], ['*', null], ['en;q=0', null], ['en;q=x', null], ['en;q=', null], ['en;q=5', null],
      ['est,ptx,eng', null], ['', null], [null, null], [`${'fr,'.repeat(400)}en`, null],
    ]) expect(detectLocale(header), String(header)).toBe(expected);
  });

  test('each sign-in remembers the browser language, and only a supported one', async () => {
    const { authenticator, userId } = await signup();
    const { updatedAt } = (await jsonOK(await request(SESSION))).user;
    for (const [header, expected] of [
      ['pt-PT,pt;q=0.9,en;q=0.8', 'pt-BR'], ['es-AR', 'es'],
    ]) {
      await signIn(authenticator, { 'accept-language': header });
      await expect.poll(async () => (await stored(userId))?.detectedLocale).toBe(expected);
    }
    // No later request can still be writing: the last sign-in names no supported language.
    await signIn(authenticator, { 'accept-language': 'fr-FR,fr;q=0.9' });
    await signIn(authenticator);
    const { user } = await jsonOK(await request(SESSION, undefined, { headers: { 'accept-language': 'en' } }));
    expect(user).toMatchObject({ locale: null, detectedLocale: 'es', updatedAt });
    await choose('en');
    await signIn(authenticator, { 'accept-language': 'pt-BR' });
    await expect.poll(async () => stored(userId)).toEqual({ locale: 'en', detectedLocale: 'pt-BR' });
  });

  test('a detection that cannot be stored never fails the sign-in', async () => {
    const { authenticator, userId } = await signup();
    const db = await runtime.getD1Database('DB');
    await db.prepare(`CREATE TRIGGER refused_detection BEFORE UPDATE OF detectedLocale ON "user"
      BEGIN SELECT RAISE(ABORT, 'test refused the detection'); END`).run();
    const result = await signIn(authenticator, { 'accept-language': 'es' });
    expect(result.session.userId).toBe(userId);
    expect(await stored(userId)).toEqual({ locale: null, detectedLocale: null });
    const prepare = vi.fn(() => { throw new Error('offline'); });
    await expect(rememberDetectedLocale({ prepare } as unknown as D1Database, userId,
      new Headers({ 'accept-language': 'es' }))).resolves.toBeUndefined();
    expect(prepare).toHaveBeenCalledOnce();
  });

  test('sign-in does not wait for the detection', async () => {
    const pending: Promise<unknown>[] = [];
    const auth = createAuth({
      BETTER_AUTH_URL: origin, PASSKEY_RP_ID: 'automagik.si',
      BETTER_AUTH_SECRET: 'test-only-auth-secret-placeholder-never-deployed',
      DB: { batch() {}, exec() {}, prepare: () => ({ bind: () => ({ run: () => new Promise(() => {}) }) }) },
    } as unknown as Env, { waitUntil: promise => { pending.push(promise); } });
    const after = auth.options.databaseHooks.session.create.after as unknown as
      (session: object, endpoint: object | null) => Promise<void>;
    const endpoint = { headers: new Headers({ 'accept-language': 'es' }) };
    await after({ userId: 'person', signInMethod: 'passkey' }, endpoint);
    expect(pending).toHaveLength(1);
    // A session no browser ceremony started (none exists today) detects nothing.
    await after({ userId: 'person', signInMethod: null }, endpoint);
    expect(pending).toHaveLength(1);
  });
});

describe('locale claim', () => {
  test('locale claim is the choice, else the detected language, else absent', async () => {
    expect(localeClaim({ locale: 'fr', detectedLocale: 'es' })).toBe('es');
    expect(localeClaim({ locale: 'en', detectedLocale: 'es' })).toBe('en');
    for (const user of [null, undefined, {}, { locale: null, detectedLocale: 'pt' }]) {
      expect(localeClaim(user)).toBeUndefined();
    }
    const { userId } = await signup();
    const unknown = await claims();
    expect(unknown.signed.name).toBe('Automagik user');
    expect(unknown.signed).not.toHaveProperty('locale');
    expect(unknown.info).not.toHaveProperty('locale');
    await setDetected(userId, 'pt-BR');
    const detected = await claims();
    expect([detected.signed.locale, detected.info.locale]).toEqual(['pt-BR', 'pt-BR']);
    await choose('es');
    const chosen = await claims();
    expect([chosen.signed.locale, chosen.info.locale]).toEqual(['es', 'es']);
    for (const answer of [chosen.signed, chosen.info]) expect(answer).not.toHaveProperty('detectedLocale');
    await choose(null);
    expect((await claims()).signed.locale).toBe('pt-BR');
  });

  test('locale claim needs the profile scope or an explicit UserInfo request', async () => {
    await signup();
    await choose('pt-BR');
    const metadata = await jsonOK(await request('/.well-known/openid-configuration'));
    expect(metadata.claims_supported).toEqual(['sub', 'iss', 'aud', 'exp', 'iat', 'sid', 'scope', 'azp',
      'name', 'picture', 'given_name', 'family_name', 'locale', 'auth_time', 'amr']);
    const minimal = await claims({ scope: 'openid' });
    expect(minimal.signed).not.toHaveProperty('locale');
    expect(minimal.info).not.toHaveProperty('locale');
    const explicit = await claims({ scope: 'openid', claims: JSON.stringify({ userinfo: { locale: null } }) });
    expect(explicit.signed).not.toHaveProperty('locale');
    expect(explicit.info).toMatchObject({ locale: 'pt-BR' });
    expect(explicit.info).not.toHaveProperty('name');
  });

  test('a refreshed ID token follows a language change exactly as it follows a name change', async () => {
    const { userId } = await signup();
    await choose('en');
    const { signed, token } = await claims({ scope: 'openid profile offline_access' });
    expect(signed).toMatchObject({ name: 'Automagik user', locale: 'en' });
    const db = await runtime.getD1Database('DB');
    await db.prepare('UPDATE "user" SET name = ? WHERE id = ?').bind('Ada Lovelace', userId).run();
    await choose('es');
    let refreshToken = token.refresh_token;
    const refresh = async () => {
      const next = await jsonOK(await request('/api/auth/oauth2/token', {
        grant_type: 'refresh_token', client_id: 'automagik-desktop', refresh_token: refreshToken,
      }, { form: true, cookie: '', headers: { 'accept-language': 'pt-BR' } }));
      refreshToken = next.refresh_token;
      return verifyIdToken(next.id_token, 'automagik-desktop');
    };
    expect(await refresh()).toMatchObject({ name: 'Ada Lovelace', locale: 'es' });
    await choose(null);
    // Neither the token calls above nor their headers detected anything.
    expect(await refresh()).not.toHaveProperty('locale');
    expect(await stored(userId)).toEqual({ locale: null, detectedLocale: null });
  });

  test('signing out and in again keeps the choice', async () => {
    const { authenticator } = await signup();
    await choose('es');
    setCookie('');
    await signIn(authenticator, { 'accept-language': 'en' });
    expect((await jsonOK(await request(SESSION))).user.locale).toBe('es');
  });
});

test('a page is served in the chosen language, else the browser\'s, and survives a failed lookup', async () => {
  const html = '<!doctype html>\n<html lang="en">\n<p lang="en">x</p>';
  const page = () => new Response(html, { headers: { etag: '"file"', 'content-type': 'text/html' } });
  const lang = async (headers: Record<string, string>, preference: () => Promise<unknown>) => {
    const answer = await pageInLanguage(page(), new Headers(headers), preference);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(answer.headers.get('etag')).toBe(null);
    expect(answer.headers.get('content-type')).toBe('text/html');
    const text = await answer.text();
    expect(text).toContain('<p lang="en">x</p>');
    return /<html lang="([^"]+)">/.exec(text)![1];
  };
  const spanish = { cookie: 'a=b', 'accept-language': 'es-MX' };
  expect(await lang(spanish, async () => 'pt-BR')).toBe('pt-BR');
  expect(await lang(spanish, async () => 'en')).toBe('en');
  expect(await lang(spanish, async () => null)).toBe('es');
  expect(await lang(spanish, async () => '"><script>')).toBe('es');
  await expect(lang(spanish, async () => { throw new Error('database'); })).resolves.toBe('es');
  expect(await lang({ cookie: 'a=b', 'accept-language': 'fr' }, async () => undefined)).toBe('en');
  // Nobody signed in: nothing is looked up.
  const lookup = vi.fn(async () => 'es');
  expect(await lang({ 'accept-language': 'pt-PT' }, lookup)).toBe('pt-BR');
  expect(lookup).not.toHaveBeenCalled();
});
