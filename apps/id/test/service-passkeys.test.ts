import { describe, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { text as readStream } from 'node:stream/consumers';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { migrate } from './migrations';
import { SoftwareAuthenticator } from './authenticator';
import {
  admit, code, cookie, createQueryLog, deliver, disposeInstance, exchange, expectError, freshDatabase, instance,
  jsonOK, origin, request, runtime, setCookie, signup, siteName, startWhatsApp, tickets,
} from './service-harness';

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
    setCookie('');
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
    await freshDatabase('legacy-db-', { makeCurrent: true });
    const db = await runtime.getD1Database('DB');
    await migrate(db, ['0001_auth.sql', '0002_whatsapp.sql', '0004_session_sign_in_method.sql']);
    for (const table of ['user', 'passkey']) {
      const record = (await source.prepare(`SELECT * FROM "${table}"`).first<Record<string, string | number | null>>())!;
      // Columns a later migration adds.
      delete record.locale;
      delete record.detectedLocale;
      const columns = Object.keys(record);
      await db.prepare(`INSERT INTO "${table}" (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
        .bind(...Object.values(record)).run();
    }
    await migrate(db, [
      '0003_admission.sql', '0005_staff_recovery.sql', '0006_strict_oauth_grants.sql',
      '0007_whatsapp_admission_name.sql', '0008_user_avatar.sql', '0009_device_authorization.sql',
      '0010_google_enterprise_domain.sql', '0013_user_locale.sql',
    ]);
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
    const old = await freshDatabase('legacy-duplicates-');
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
      setCookie(jar);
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
    setCookie('');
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
    setCookie('');
    await signup();
    expect(await jsonOK(await request('/api/auth/passkey/account/list'))).toHaveLength(1);
    await expectError(await request('/api/auth/passkey/account/rename', { id: added.id, name: 'Mine' }),
      404, 'PASSKEY_NOT_FOUND');
    setCookie('');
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

    setCookie('');
    const started = await startWhatsApp(mf);
    expect((await deliver(mf, started.code, { from: '15555550160' })).status).toBe(200);
    const signedIn = await jsonOK(await request('/api/auth/whatsapp/status', undefined, { mf }));
    expect(signedIn.user.id).toBe(userId);
  });

  test("someone else's passkey cannot be deleted and answers like a missing one", async () => {
    const victim = await signup();
    await addPasskey();
    const victimPasskey = (await jsonOK(await request('/api/auth/passkey/account/list')))[0].id;
    setCookie('');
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
    setCookie('');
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
    setCookie('');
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
      await disposeInstance(mf);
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

describe('session management', () => {
  // Signs in again with an existing passkey, returning the new session's cookie jar.
  async function signIn(authenticator: SoftwareAuthenticator) {
    setCookie('');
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
    setCookie('');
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
    setCookie('');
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
    setCookie('');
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
    setCookie('');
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
