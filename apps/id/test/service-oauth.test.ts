import { describe, expect, test } from 'vitest';
import { randomBytes } from 'node:crypto';
import { text as readStream } from 'node:stream/consumers';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { clientSeedSQL } from '../scripts/client-seed';
import { SoftwareAuthenticator } from './authenticator';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import {
  authorization, authorizationResult, cloudSecret, code, cookie, digest, disposeInstance, exchange,
  instance, jsonOK, origin, request, runtime, setCookie, signup, verifier, verifyIdToken, withTicket,
} from './service-harness';

describe('Worker + D1 identity', () => {
  test('Arca Local uses the existing passkey and explicit consent on a loopback callback', async () => {
    const client = { client_id: 'arca-local', redirect_uri: 'http://127.0.0.1:17700/api/local/identity/callback' };
    const { authenticator, userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const seed = await db.prepare('SELECT requirePKCE, clientSecret, scopes, grantTypes FROM oauthClient WHERE clientId = ?')
      .bind(client.client_id).first();
    expect(seed).toEqual({
      requirePKCE: 1, clientSecret: null, scopes: '["openid","profile"]', grantTypes: '["authorization_code"]',
    });
    const login = await authorizationResult({ ...client, prompt: 'login' });
    const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
    const after = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
      response: authenticator.authenticate(options, origin), oauth_query: login.url.search.slice(1),
    }));
    const consent = new URL(after.url, origin);
    expect(consent.pathname).toBe('/consent');
    const accepted = await jsonOK(await request('/api/auth/oauth2/consent', {
      accept: true, oauth_query: consent.search.slice(1),
    }));
    const callback = new URL(accepted.url);
    expect(callback.origin + callback.pathname).toBe(client.redirect_uri);
    expect(callback.searchParams.get('state')).toBe('test-state');
    const issued = await jsonOK(await exchange(callback.searchParams.get('code')!, client));
    expect(issued.refresh_token).toBeUndefined();
    expect(await verifyIdToken(issued.id_token, client.client_id)).toMatchObject({
      sub: userId, nonce: 'test-nonce', [SIGN_IN_METHOD_CLAIM]: 'passkey',
    });
  });

  test('Alex Local uses passkey + explicit consent on dynamic 127.0.0.1 and exact localhost callbacks', async () => {
    const { authenticator, userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const seed = await db.prepare(
      'SELECT applicationType, tokenEndpointAuthMethod, requirePKCE, clientSecret, skipConsent, disabled, scopes, grantTypes ' +
      'FROM oauthClient WHERE clientId = ?',
    ).bind('alex-local').first();
    expect(seed).toEqual({
      applicationType: 'native', tokenEndpointAuthMethod: 'none', requirePKCE: 1, clientSecret: null,
      skipConsent: 0, disabled: 0, scopes: '["openid","profile"]', grantTypes: '["authorization_code"]',
    });
    expect(await jsonOK(await request('/api/id/app?client_id=alex-local'))).toEqual({
      client_id: 'alex-local', client_name: 'Alex Local',
    });

    const allowedRedirects = [
      'http://127.0.0.1:18089/_alex/auth/oidc/callback',
      'http://alex.localhost:18088/_alex/auth/oidc/callback',
      'http://alex-hands.localhost:18088/_alex/auth/oidc/callback',
      'http://localhost:18088/_alex/auth/oidc/callback',
    ];
    for (const [index, redirect_uri] of allowedRedirects.entries()) {
      const client = { client_id: 'alex-local', redirect_uri };
      const login = await authorizationResult({ ...client, prompt: 'login' });
      const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
      const after = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
        response: authenticator.authenticate(options, origin), oauth_query: login.url.search.slice(1),
      }));
      let next = new URL(after.url, origin);
      if (index === 0) {
        expect(next.pathname).toBe('/consent');
        const accepted = await jsonOK(await request('/api/auth/oauth2/consent', {
          accept: true, oauth_query: next.search.slice(1),
        }));
        next = new URL(accepted.url);
      }
      expect(next.origin + next.pathname).toBe(redirect_uri);
      expect(next.searchParams.get('state')).toBe('test-state');
      const authCode = next.searchParams.get('code')!;
      if (index === 0) {
        const wrongRedirect = await exchange(authCode, {
          client_id: 'alex-local', redirect_uri: 'http://127.0.0.1:18088/_alex/auth/oidc/callback',
        });
        expect(wrongRedirect.status).toBe(400);
        continue;
      }
      const issued = await jsonOK(await exchange(authCode, client));
      expect(issued.refresh_token).toBeUndefined();
      expect(await verifyIdToken(issued.id_token, client.client_id)).toMatchObject({
        sub: userId, nonce: 'test-nonce', amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey',
      });
    }

    // Also confirm a fresh code on a dynamic 127.0.0.1 port exchanges cleanly when redirect_uri matches.
    const dynamicClient = { client_id: 'alex-local', redirect_uri: 'http://127.0.0.1:54321/_alex/auth/oidc/callback' };
    const dynamicResult = await authorizationResult(dynamicClient);
    expect(dynamicResult.url.origin + dynamicResult.url.pathname).toBe(dynamicClient.redirect_uri);
    const dynamicIssued = await jsonOK(await exchange(dynamicResult.url.searchParams.get('code')!, dynamicClient));
    expect(dynamicIssued.refresh_token).toBeUndefined();
    expect(await verifyIdToken(dynamicIssued.id_token, dynamicClient.client_id)).toMatchObject({
      sub: userId, nonce: 'test-nonce', [SIGN_IN_METHOD_CLAIM]: 'passkey',
    });

    // RFC 8252 changing-port exception applies only to IP literals, never DNS names (localhost / *.localhost).
    for (const uri of [
      'http://localhost:18089/_alex/auth/oidc/callback',
      'http://alex.localhost:18089/_alex/auth/oidc/callback',
      'http://alex-hands.localhost:18089/_alex/auth/oidc/callback',
      'http://other.localhost:18088/_alex/auth/oidc/callback',
      'http://127.0.0.1:18088/callback',
      'http://example.com:18088/_alex/auth/oidc/callback',
    ]) {
      const response = await request(authorization({ client_id: 'alex-local', redirect_uri: uri }));
      const body = await response.text();
      if (response.status === 200) {
        const errorURL = new URL(JSON.parse(body).url);
        expect(errorURL.origin).toBe(origin);
        expect(errorURL.searchParams.has('error')).toBe(true);
        expect(errorURL.searchParams.has('code')).toBe(false);
      } else {
        expect(response.status, body).toBeGreaterThanOrEqual(400);
      }
      expect(response.headers.get('location')).toBeNull();
    }
  });

  test('Void uses passkey + explicit consent on dynamic 127.0.0.1 and exact localhost callbacks', async () => {
    const { authenticator, userId } = await signup();
    const db = await runtime.getD1Database('DB');
    const seed = await db.prepare(
      'SELECT applicationType, tokenEndpointAuthMethod, requirePKCE, clientSecret, skipConsent, disabled, scopes, grantTypes ' +
      'FROM oauthClient WHERE clientId = ?',
    ).bind('void').first();
    expect(seed).toEqual({
      applicationType: 'native', tokenEndpointAuthMethod: 'none', requirePKCE: 1, clientSecret: null,
      skipConsent: 0, disabled: 0, scopes: '["openid","profile"]', grantTypes: '["authorization_code"]',
    });
    expect(await jsonOK(await request('/api/id/app?client_id=void'))).toEqual({
      client_id: 'void', client_name: 'Void',
    });

    const allowedRedirects = [
      'http://127.0.0.1:7777/auth/oidc/callback',
      'http://localhost:7777/auth/oidc/callback',
    ];
    for (const [index, redirect_uri] of allowedRedirects.entries()) {
      const client = { client_id: 'void', redirect_uri };
      const login = await authorizationResult({ ...client, prompt: 'login' });
      const options = await jsonOK(await request('/api/auth/passkey/generate-authenticate-options'));
      const after = await jsonOK(await request('/api/auth/passkey/verify-authentication', {
        response: authenticator.authenticate(options, origin), oauth_query: login.url.search.slice(1),
      }));
      let next = new URL(after.url, origin);
      if (index === 0) {
        expect(next.pathname).toBe('/consent');
        const accepted = await jsonOK(await request('/api/auth/oauth2/consent', {
          accept: true, oauth_query: next.search.slice(1),
        }));
        next = new URL(accepted.url);
      }
      expect(next.origin + next.pathname).toBe(redirect_uri);
      expect(next.searchParams.get('state')).toBe('test-state');
      const authCode = next.searchParams.get('code')!;
      expect(authCode).toBeTruthy();
      if (index === 0) {
        const wrongRedirect = await exchange(authCode, {
          client_id: 'void', redirect_uri: 'http://127.0.0.1:7778/auth/oidc/callback',
        });
        expect(wrongRedirect.status).toBe(400);
        // A missing or unknown code is a 400 too: only this reason proves the address was compared.
        expect(await wrongRedirect.json()).toEqual({
          error: 'invalid_grant', error_description: 'redirect_uri mismatch',
        });
        continue;
      }
      const issued = await jsonOK(await exchange(authCode, client));
      expect(issued.refresh_token).toBeUndefined();
      expect(await verifyIdToken(issued.id_token, client.client_id)).toMatchObject({
        sub: userId, nonce: 'test-nonce', amr: ['webauthn'], [SIGN_IN_METHOD_CLAIM]: 'passkey',
      });
    }

    const dynamicClient = { client_id: 'void', redirect_uri: 'http://127.0.0.1:54321/auth/oidc/callback' };
    const dynamicResult = await authorizationResult(dynamicClient);
    expect(dynamicResult.url.origin + dynamicResult.url.pathname).toBe(dynamicClient.redirect_uri);
    const dynamicIssued = await jsonOK(await exchange(dynamicResult.url.searchParams.get('code')!, dynamicClient));
    expect(dynamicIssued.refresh_token).toBeUndefined();
    expect(await verifyIdToken(dynamicIssued.id_token, dynamicClient.client_id)).toMatchObject({
      sub: userId, nonce: 'test-nonce', [SIGN_IN_METHOD_CLAIM]: 'passkey',
    });

    for (const [uri, error] of [
      ['http://localhost:7778/auth/oidc/callback', 'invalid_redirect'],
      ['http://127.0.0.1:7777/callback', 'invalid_redirect'],
      ['http://example.com:7777/auth/oidc/callback', 'invalid_request'],
    ]) {
      const response = await request(authorization({ client_id: 'void', redirect_uri: uri }));
      const body = await response.text();
      // The refusal is a 200 that names the service's own error page; a crash is not a refusal.
      expect(response.status, body).toBe(200);
      const errorURL = new URL(JSON.parse(body).url);
      expect(errorURL.origin + errorURL.pathname).toBe(origin + '/api/auth/error');
      expect(errorURL.searchParams.get('error')).toBe(error);
      expect(errorURL.searchParams.has('code')).toBe(false);
      expect(response.headers.get('location')).toBeNull();
    }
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
    setCookie('');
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
    setCookie('');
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
    setCookie('');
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
});
