import { expect, test } from 'vitest';
import { jwtVerify } from 'jose';
import { identityResources, localDeviceResources, localDeviceClientIds } from '../src/oauth-resources';
import { desktop, issuer, jsonOK, p1aWorker, type Tokens } from './brain-p1a';

const id = p1aWorker();

test('seed installs the two local-device resources, both native links, and a closed Studio provisioning entry', async () => {
  const db = await id.db();
  const brain = "identifier LIKE 'urn:automagik:brain:%'";
  const resources = await db.prepare(`SELECT identifier, accessTokenTtl FROM oauthResource WHERE ${brain} ORDER BY identifier`).all();
  expect(resources.results).toEqual(localDeviceResources.map(({ identifier }) =>
    ({ identifier, accessTokenTtl: 300 })).reverse());
  const links = await db.prepare(`SELECT clientId, resourceId FROM oauthClientResource
    WHERE resourceId LIKE 'urn:automagik:brain:%' ORDER BY clientId, resourceId`).all();
  expect(links.results).toEqual([...localDeviceClientIds].sort().flatMap(clientId =>
    localDeviceResources.map(({ identifier: resourceId }) => ({ clientId, resourceId })).reverse()));
  // Every other resource is an identity-only one, linked to its own reviewed clients and no Brain client.
  const others = await db.prepare(`SELECT identifier, accessTokenTtl FROM oauthResource WHERE NOT ${brain} ORDER BY identifier`).all();
  expect(others.results).toEqual(identityResources.map(({ identifier, accessTokenTtl }) => ({ identifier, accessTokenTtl })));
  const otherLinks = await db.prepare(`SELECT clientId, resourceId FROM oauthClientResource
    WHERE resourceId NOT LIKE 'urn:automagik:brain:%' ORDER BY clientId, resourceId`).all();
  expect(otherLinks.results).toEqual(identityResources.flatMap(({ identifier: resourceId, clientIds }) =>
    clientIds.map(clientId => ({ clientId, resourceId }))));
  for (const { clientIds } of identityResources) {
    for (const clientId of clientIds) expect(localDeviceClientIds, clientId).not.toContain(clientId);
  }
  const studio = await db.prepare("SELECT tokenEndpointAuthMethod, disabled FROM oauthClient WHERE clientId = 'brain'").first();
  expect(studio).toEqual({ tokenEndpointAuthMethod: 'private_key_jwt', disabled: 1 });
});

test('the reviewed CLI seed remains disabled until provisioning', async () => {
  const db = await id.db();
  expect(await db.prepare("SELECT disabled FROM oauthClient WHERE clientId = 'brain-cli'").first())
    .toEqual({ disabled: 1 });
});

test.each(localDeviceResources)('CLI gets a five-minute token for $identifier only', async ({ identifier: resource }) => {
  await id.enableCli();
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
  for (const { identifier: resource } of localDeviceResources) {
    const unlinked = await id.redirect(await id.authorize({ ...desktop, scope: 'openid profile', resource }));
    expect(unlinked.searchParams.get('error'), resource).toBe('invalid_target');
  }
  await id.enableCli();
  const unknown = await id.redirect(await id.authorize({ resource: 'urn:automagik:brain:unknown:local-device' }));
  expect(unknown.searchParams.get('error')).toBe('invalid_target');
});
