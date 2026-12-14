import { describe, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { SoftwareAuthenticator } from './authenticator';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import {
  admit, authorizationResult, cookie, deliver, exchange, instance, jsonOK, nextIp, origin,
  request, runtime, setCookie, signup, startWhatsApp, verifyIdToken, withTicket,
} from './service-harness';

const phoneJid = (digits: string) => `${digits}@s.whatsapp.net`;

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
    setCookie('');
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
      setCookie('');
      const started = await startWhatsApp(mf);
      expect((await deliver(mf, started.code, { from })).status).toBe(200);
      await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
      const session = await jsonOK(await request('/api/auth/get-session', undefined, { mf }));
      expect(session.user.phoneNumber).toBe(`+${from.split('@')[0]}`);
    }
    setCookie('');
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
    setCookie('');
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
      .toEqual({ phoneEnabled: false, whatsappEnabled: true, googleEnabled: false });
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

  test('robots.txt is served directly by the Worker for GET and HEAD and refuses other methods', async () => {
    const get = await request('/robots.txt');
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(get.headers.get('x-content-type-options')).toBe('nosniff');
    expect(get.headers.get('x-frame-options')).toBe('DENY');
    expect(get.headers.get('referrer-policy')).toBe('no-referrer');
    expect(get.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(get.headers.get('content-security-policy')).toContain("default-src 'none'");
    const body = await get.text();
    expect(body).toContain('User-agent: *\n');
    expect(body).toContain('Disallow: /api/\n');
    expect(body).toContain('Disallow: /oauth2/\n');
    expect(body).toContain('Disallow: /consent\n');
    expect(body).toContain('Disallow: /device\n');
    expect(body).toContain('Disallow: /account\n');
    expect(body).toContain('Disallow: /signed-in\n');
    expect(body).toContain('Disallow: /avatars/\n');
    expect(body).toContain('Allow: /sign-in\n');

    const head = await request('/robots.txt', undefined, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(head.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await head.text()).toBe('');

    const post = await request('/robots.txt', undefined, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    expect(post.headers.get('cache-control')).toBe('no-store');
    expect(post.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('pages are owner placeholders; phone routes are off without config', async () => {
    for (const path of ['/sign-in', '/consent']) {
      const response = await request(path);
      expect(response.status).toBe(501);
      expect(await response.text()).toBe('page not built yet');
    }
    expect(await jsonOK(await request('/api/id/config')))
      .toEqual({ phoneEnabled: false, whatsappEnabled: false, googleEnabled: false });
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
      headers: { origin: base, accept: 'application/json', 'cf-connecting-ip': nextIp(),
        ...(path.endsWith('/generate-register-options') ? await admit({ aud: base }) : {}) },
    });
  }

  test('registration and sign-in options carry the site name automagik.si, not the service host', async () => {
    const options = await jsonOK(await request('/api/auth/passkey/generate-register-options', undefined,
      await withTicket({})));
    expect(options.rp.id).toBe('automagik.si');
    const { authenticator } = await signup();
    setCookie('');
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
        '/api/id/config', '/sign-in', '/robots.txt', '/.well-known/openid-configuration']) {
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
