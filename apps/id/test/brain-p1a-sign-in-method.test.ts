import { expect, test } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, jwtVerify } from 'jose';
import { localDeviceResources } from '../src/oauth-resources';
import { SIGN_IN_METHOD_CLAIM } from '../src/sign-in-method';
import { ADMISSION_HEADER } from './admission';
import { SoftwareAuthenticator } from './authenticator';
import { cli, issuer, jsonOK, origin, p1aWorker, type Tokens } from './brain-p1a';

const id = p1aWorker({ provisionCli: true });
const resource = localDeviceResources[0].identifier;
const assertionType = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

test('Studio private_key_jwt code exchange signs the authorizing session method and original auth_time', async () => {
  const studio = { client_id: 'brain', redirect_uri: 'https://studio.example.test/auth/callback' };
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...await exportJWK(publicKey), kid: 'studio-local-test', alg: 'ES256' };
  const assertion = async (endpoint: string) => new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: jwk.kid })
    .setIssuer(studio.client_id).setSubject(studio.client_id).setAudience(issuer + endpoint)
    .setIssuedAt().setExpirationTime('60s').setJti(crypto.randomUUID()).sign(privateKey);

  const db = await id.db();
  // The reviewed production callback and public key are supplied at the provisioning stop.
  await db.prepare("UPDATE oauthClient SET disabled = 0, redirectUris = ?, jwks = ? WHERE clientId = 'brain'")
    .bind(JSON.stringify([studio.redirect_uri]), JSON.stringify({ keys: [jwk] })).run();
  await id.signup();
  const original = Math.floor(Date.now() / 1000) - 45;
  await db.prepare('UPDATE session SET createdAt = ?').bind(original * 1000).run();
  const nonce = crypto.randomUUID();
  const requested = { ...studio, scope: 'openid profile offline_access', max_age: '600', nonce };
  const code = await id.code(requested);
  const issued = await jsonOK<Tokens>(await id.exchange(code, {
    ...studio, client_assertion: await assertion('/oauth2/token'), client_assertion_type: assertionType,
  }));
  const verified = await jwtVerify(issued.id_token!, await id.jwks(), { issuer, audience: studio.client_id });
  expect(verified.payload).toMatchObject({ auth_time: original, nonce, [SIGN_IN_METHOD_CLAIM]: 'passkey' });
  expect(verified.payload.exp! - verified.payload.iat!).toBe(900);
  for (const claim of ['org', 'roles', 'groups', 'email']) expect(verified.payload).not.toHaveProperty(claim);

  const renewed = await jsonOK<Tokens>(await id.request('/api/auth/oauth2/token', { session: false, form: {
    grant_type: 'refresh_token', client_id: studio.client_id, refresh_token: issued.refresh_token!,
    client_assertion: await assertion('/oauth2/token'), client_assertion_type: assertionType,
  } }));
  const refreshed = await jwtVerify(renewed.id_token!, await id.jwks(), { issuer, audience: studio.client_id });
  expect(refreshed.payload.auth_time).toBe(original);
  expect(refreshed.payload[SIGN_IN_METHOD_CLAIM]).toBeUndefined();
  expect(refreshed.payload.nonce).toBeUndefined();

  await db.prepare('UPDATE session SET createdAt = ?').bind((original - 600) * 1000).run();
  const target = await id.redirect(await id.authorize(requested));
  expect(target.pathname).toBe('/sign-in');
  expect(target.searchParams.has('code')).toBe(false);
});

test('passkey registration without user verification creates neither a passkey nor a session', async () => {
  const authenticator = new SoftwareAuthenticator();
  const options = await jsonOK<Parameters<SoftwareAuthenticator['register']>[0]>(
    await id.request('/api/auth/passkey/generate-register-options', { headers: { [ADMISSION_HEADER]: await id.mintTicket() } }));
  const response = await id.request('/api/auth/passkey/verify-registration', {
    json: { response: authenticator.register(options, origin, false), createSession: true },
  });
  expect(response.status).toBe(400);
  const db = await id.db();
  expect(await db.prepare('SELECT count(*) AS n FROM passkey').first()).toEqual({ n: 0 });
  expect(await db.prepare('SELECT count(*) AS n FROM session').first()).toEqual({ n: 0 });
});

test.each([false, true])('foreground CLI step-up starts a verified passkey session with skipConsent=%s', async skipConsent => {
  const authenticator = await id.signup();
  const db = await id.db();
  const scope = 'openid brain:interactive';
  const nonce = crypto.randomUUID();
  if (skipConsent) await db.prepare("UPDATE oauthClient SET skipConsent = 1 WHERE clientId = 'brain-cli'").run();
  else await id.code({ scope, resource }); // Persist reviewed consent without consuming a fresh proof.
  const before = Math.floor(Date.now() / 1000);
  await db.prepare('UPDATE session SET createdAt = ?').bind((before - 60) * 1000).run();
  const target = await id.redirect(await id.authorize({
    scope, resource, nonce, prompt: 'login', max_age: '0',
  }));
  expect(target.pathname).toBe('/sign-in');
  expect(target.searchParams.has('code')).toBe(false);

  const challenge = () => id.request('/api/auth/passkey/generate-authenticate-options')
    .then(jsonOK<{ challenge: string; rpId: string }>);
  const authenticate = async (uv: boolean) => id.request('/api/auth/passkey/verify-authentication', {
    json: { response: authenticator.authenticate(await challenge(), origin, uv), oauth_query: target.search.slice(1) },
  });
  const refused = await authenticate(false);
  expect(refused.status).toBe(400);
  expect(await db.prepare('SELECT count(*) AS n FROM session').first()).toEqual({ n: 1 });

  const callback = await id.redirect(await authenticate(true));
  expect(callback.origin).toBe(new URL(cli.redirect_uri).origin);
  expect(callback.searchParams.has('code')).toBe(true);
  const issued = await jsonOK<Tokens>(await id.exchange(callback.searchParams.get('code')!, { resource }));
  const { payload } = await jwtVerify(issued.id_token!, await id.jwks(), { issuer, audience: cli.client_id });
  expect(payload).toMatchObject({ nonce, [SIGN_IN_METHOD_CLAIM]: 'passkey' });
  expect(payload.auth_time).toBeGreaterThanOrEqual(before);
  expect((await id.exchange(callback.searchParams.get('code')!, { resource })).status).toBe(400);
});

test('a WhatsApp-only session never claims passkey verification', async () => {
  const { code } = await jsonOK<{ code: string }>(await id.request('/api/auth/whatsapp/start', {
    json: {}, headers: { [ADMISSION_HEADER]: await id.mintTicket() },
  }));
  const inbound = await id.request('/api/omni/inbound', {
    json: { timestamp: Date.now(), payload: {
      from: '15555550127', externalId: crypto.randomUUID(), content: { text: 'Sign in to Automagik: ' + code },
    } },
    headers: { authorization: 'Bearer ' + id.inboundSecret(), 'x-omni-event-id': crypto.randomUUID() },
  });
  expect(await jsonOK(inbound)).toMatchObject({ reply: expect.stringContaining('Done.') });
  const phone = await jsonOK<{ status: string; user: { id: string } }>(await id.request('/api/auth/whatsapp/status'));
  expect(phone.status).toBe('verified');

  const nonce = crypto.randomUUID();
  const issued = await jsonOK<Tokens>(await id.exchange(await id.code({ scope: 'openid', nonce })));
  const { payload } = await jwtVerify(issued.id_token!, await id.jwks(), { issuer, audience: cli.client_id });
  expect(payload).toMatchObject({ sub: phone.user.id, nonce, [SIGN_IN_METHOD_CLAIM]: 'whatsapp' });
});
