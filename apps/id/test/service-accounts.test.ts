import { describe, expect, test, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFile } from 'node:fs/promises';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { SoftwareAuthenticator } from './authenticator';
import { ADMISSION_HEADER } from './admission';
import { cleanupExpiredStrictAccess, ORPHAN_BATCH_LIMIT, ORPHAN_MIN_AGE_MS,
  STRICT_ACCESS_BATCH_LIMIT, STRICT_ACCESS_SWEEP_GRACE_MS } from '../src/cleanup';
import { setPendingSignupName } from '../src/gate';
import worker from '../src/index';
import { MAX_AVATAR_BYTES, toUint8Array } from '../src/avatar';
import { animatedWebp, avatarUploads } from './avatar-fixtures';
import {
  authorization, authorizationResult, cloudSecret, code, cookie, deliver, exchange, expectError, instance,
  jsonOK, nextIp, origin, request, runtime, setCookie, signup, siteName, startWhatsApp, tickets,
  verifyIdToken, withTicket,
} from './service-harness';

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
    setCookie('');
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
      setCookie('');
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
    setCookie('');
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
    setCookie('');
    const two = await startWhatsApp(mf, undefined, ticket);
    const twoCookie = cookie;
    expect((await deliver(mf, one.code, { from: '15555550160' })).status).toBe(200);
    expect((await deliver(mf, two.code, { from: '15555550161' })).status).toBe(200);
    expect((await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: oneCookie }))).status)
      .toBe('verified');
    expect(await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: twoCookie })))
      .toEqual({ status: 'invitation_used' });
    expect(await count('user', mf)).toBe(1);
    setCookie('');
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
    setCookie('');
    const second = await startWhatsApp(mf, undefined, await tickets.mint({ name: 'Other Name' }));
    const secondCookie = cookie;
    expect((await deliver(mf, second.code, { from: '15555550162' })).status).toBe(200);
    const signedInAgain = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf, cookie: secondCookie }));
    expect(signedInAgain).toMatchObject({ status: 'verified', user: { id: verified.user.id, name: 'Ada Lovelace' } });
  });
});

describe('scheduled cleanup', () => {
  const hour = 60 * 60 * 1000;
  const iso = (age: number) => new Date(Date.now() - age).toISOString();
  async function cleanup() {
    const service = await runtime.getWorker();
    return service.scheduled({ cron: '17 * * * *', scheduledTime: new Date() });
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

  type Receipt = { digest: string; grantId: string; expiresAt: number };
  async function seedGrants(db: D1Database, nowSeconds: number) {
    await insertUser('grant-owner', 0);
    await db.batch([
      db.prepare("UPDATE oauthClient SET disabled = 0 WHERE clientId = 'brain-cli'"),
      db.prepare(`INSERT INTO strictOAuthGrant (id, clientId, userId, idleExpiresAt, revokedAt) VALUES
        ('active-grant', 'brain-cli', 'grant-owner', ?1, NULL),
        ('revoked-grant', 'brain-cli', 'grant-owner', ?1, ?2)`).bind(nowSeconds + 3600, nowSeconds - 1800),
    ]);
  }

  async function seedReceipts(db: D1Database, receipts: Receipt[]) {
    await db.batch(receipts.map(({ digest, grantId, expiresAt }) =>
      db.prepare('INSERT INTO strictOAuthAccess (digest, grantId, expiresAt) VALUES (?, ?, ?)')
        .bind(digest, grantId, expiresAt)));
  }

  async function readReceipts(db: D1Database) {
    return (await db.prepare('SELECT * FROM strictOAuthAccess ORDER BY digest').all<Receipt>()).results;
  }

  test('the scheduled handler sweeps expired strict access receipts and preserves grant history', async () => {
    const db = await runtime.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    await seedGrants(db, now);
    const keep = [
      { digest: 'future', grantId: 'active-grant', expiresAt: now + 3600 },
      { digest: 'grace', grantId: 'revoked-grant', expiresAt: now - 60 },
    ];
    await seedReceipts(db, [
      ...keep,
      { digest: 'expired-active', grantId: 'active-grant', expiresAt: now - 600 },
      { digest: 'expired-revoked', grantId: 'revoked-grant', expiresAt: now - 600 },
    ]);
    const grants = () => db.prepare('SELECT * FROM strictOAuthGrant ORDER BY id').all();
    const before = (await grants()).results;
    expect(await cleanup()).toMatchObject({ outcome: 'ok' });
    expect(await readReceipts(db)).toEqual(keep);
    expect((await grants()).results).toEqual(before);
  });

  test('the strict access sweep includes the cutoff second and preserves the grace window', async () => {
    const db = await runtime.getD1Database('DB');
    const now = 1_800_000_000_999;
    const nowSeconds = 1_800_000_000;
    const cutoff = nowSeconds - 300;
    expect(STRICT_ACCESS_SWEEP_GRACE_MS).toBe(300_000);
    await seedGrants(db, nowSeconds);
    const keep = [
      { digest: 'expires-now', grantId: 'active-grant', expiresAt: nowSeconds },
      { digest: 'future', grantId: 'active-grant', expiresAt: nowSeconds + 1 },
      { digest: 'grace', grantId: 'active-grant', expiresAt: cutoff + 1 },
    ];
    await seedReceipts(db, [
      ...keep,
      { digest: 'at-cutoff', grantId: 'active-grant', expiresAt: cutoff },
      { digest: 'older', grantId: 'active-grant', expiresAt: cutoff - 1 },
    ]);
    expect(await cleanupExpiredStrictAccess(db, now)).toBe(2);
    expect(await readReceipts(db)).toEqual(keep);
    expect(await cleanupExpiredStrictAccess(db, now)).toBe(0);
  });

  test('the strict access sweep caps each batch, ordering by expiry and then digest', async () => {
    const db = await runtime.getD1Database('DB');
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    expect(STRICT_ACCESS_BATCH_LIMIT).toBe(500);
    await seedGrants(db, nowSeconds);
    const receipt = (digest: string, age: number): Receipt =>
      ({ digest, grantId: 'active-grant', expiresAt: nowSeconds - age });
    const newer = receipt('a-newer', 600);
    const lastTied = receipt('z-tied', 900);
    await seedReceipts(db, [
      newer, lastTied, receipt('b-tied', 900),
      ...Array.from({ length: STRICT_ACCESS_BATCH_LIMIT - 1 }, (_, i) => receipt(`old-${i}`, 1200)),
    ]);
    expect(await cleanupExpiredStrictAccess(db, now)).toBe(STRICT_ACCESS_BATCH_LIMIT);
    expect(await readReceipts(db)).toEqual([newer, lastTied]);
    expect(await cleanupExpiredStrictAccess(db, now)).toBe(2);
    expect(await readReceipts(db)).toEqual([]);
  });

  test.each([
    { table: 'user', failed: 'orphan', survivingLog: 'strict access' },
    { table: 'strictOAuthAccess', failed: 'strict access', survivingLog: 'orphan' },
  ])('a $table cleanup failure is sanitized and the other cleanup still runs', async ({
    table, failed, survivingLog,
  }) => {
    const db = await runtime.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    await seedGrants(db, now);
    await insertUser('orphan', ORPHAN_MIN_AGE_MS + hour);
    const expired = { digest: 'expired', grantId: 'active-grant', expiresAt: now - 600 };
    await seedReceipts(db, [expired]);
    await db.prepare(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON "${table}"
      BEGIN SELECT RAISE(ABORT, 'test cleanup storage fault'); END`).run();

    // Workerd exposes only the cron outcome, so invoke the handler directly to inspect its error.
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failure = worker.scheduled({} as ScheduledController, {
        DB: db, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: cloudSecret, PASSKEY_RP_ID: siteName,
      }, {} as ExecutionContext);
      await expect(failure).rejects.toThrow(new RegExp(`^Automagik ID ${failed} cleanup failed$`));
      await expect(failure).rejects.not.toHaveProperty('cause');
      expect(info.mock.calls).toEqual([[`Automagik ID ${survivingLog} cleanup`, { removed: 1 }]]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
    expect(await count('SELECT count(*) AS n FROM "user" WHERE id = ?', 'orphan')).toBe(table === 'user' ? 1 : 0);
    expect(await readReceipts(db)).toEqual(table === 'strictOAuthAccess' ? [expired] : []);
  });
});

describe('profile pictures', () => {
  const endpoint = '/api/id/avatar';
  const png = () => readFile('test/fixtures/avatar.png');
  const avatarId = (picture: string) => new URL(picture).pathname.split('/').at(-1)!;
  const pictureUrl = /^https:\/\/id\.automagik\.si\/avatars\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  async function change(method: string, body?: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
    const response = await runtime.dispatchFetch(origin + endpoint, {
      method, body, headers: { origin, cookie, 'cf-connecting-ip': nextIp(),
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
