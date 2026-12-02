import { expect, test } from 'vitest';
import { jwtVerify } from 'jose';
import { localDeviceResources, localDeviceClientIds } from '../src/oauth-resources';
import { desktop, issuer, jsonOK, p1aWorker, type Tokens } from './brain-p1a';

const id = p1aWorker();

test('seed installs the two local-device resources, both native links, and a closed Studio provisioning entry', async () => {
  const db = await id.db();
  const resources = await db.prepare('SELECT identifier, accessTokenTtl FROM oauthResource ORDER BY identifier').all();
  expect(resources.results).toEqual(localDeviceResources.map(({ identifier }) =>
    ({ identifier, accessTokenTtl: 300 })).reverse());
  const links = await db.prepare('SELECT clientId, resourceId FROM oauthClientResource ORDER BY clientId, resourceId').all();
  expect(links.results).toEqual([...localDeviceClientIds].sort().flatMap(clientId =>
    localDeviceResources.map(({ identifier: resourceId }) => ({ clientId, resourceId })).reverse()));
  const studio = await db.prepare("SELECT tokenEndpointAuthMethod, disabled FROM oauthClient WHERE clientId = 'brain'").first();
  expect(studio).toEqual({ tokenEndpointAuthMethod: 'private_key_jwt', disabled: 1 });
});

test.each(localDeviceResources)('CLI gets a five-minute token for $identifier only', async ({ identifier: resource }) => {
  await id.signup();
  const code = await id.code({ resource });
  const tokens = await jsonOK<Tokens>(await id.exchange(code, { resource }));
  const verified = await jwtVerify(tokens.access_token, await id.jwks(), { issuer, audience: resource, typ: 'at+jwt' });
  expect(verified.payload.aud).toBe(resource);
  expect(verified.payload.exp! - verified.payload.iat!).toBe(300);
  expect(tokens.expires_in).toBe(300);
});

test('unlinked Desktop and an unknown resource are refused', async () => {
  await id.signup();
  const unlinked = await id.redirect(await id.authorize({
    ...desktop, scope: 'openid profile', resource: localDeviceResources[0].identifier,
  }));
  expect(unlinked.searchParams.get('error')).toBe('invalid_target');
  const unknown = await id.redirect(await id.authorize({ resource: 'urn:automagik:brain:unknown:local-device' }));
  expect(unknown.searchParams.get('error')).toBe('invalid_target');
});
