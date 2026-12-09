export const identityScopes = ['openid', 'profile', 'offline_access'];
export const brainScopes = ['brain:agent', 'brain:interactive', 'brain:admin', 'brain:diagnostics'];
export const workitScopes = ['workit:read', 'workit:write'];
export const oauthResourceOptions = {
  scopes: [...identityScopes, ...brainScopes, ...workitScopes],
  enforcePerClientResources: true,
};

export const localDeviceResources = [
  { identifier: 'urn:automagik:brain:personal:local-device', name: 'Brain personal org local device' },
  { identifier: 'urn:automagik:brain:khal:local-device', name: 'Brain Khal org local device' },
];
export const localDeviceClientIds = ['brain-device', 'brain-cli'];
/** What a Brain local-device resource allows: the identity and Brain scopes, no other product's. */
export const localDeviceScopes = [...identityScopes, ...brainScopes];
export const brainAccessTokenTtl = 300;

/**
 * RFC 8707 resources that carry only the identity scopes, each with the reviewed clients
 * linked to it. A client not listed here is refused the resource (`enforcePerClientResources`).
 */
export const identityResources = [
  {
    identifier: 'https://llm.automagik.si', name: 'Automagik LLM Gateway', accessTokenTtl: 300,
    scopes: identityScopes, clientIds: ['alex-cli', 'omni-device'],
  },
];

/**
 * RFC 8707 resources of a product, which also carry that product's own scopes. Only the reviewed
 * clients listed are linked to one, and only they are registered for its scopes (`clients.json`).
 */
export const productResources = [
  {
    identifier: 'https://workit.automagik.si', name: 'Workit MCP', accessTokenTtl: 300,
    scopes: [...identityScopes, ...workitScopes], clientIds: ['workit-cli', 'workit-mcp'],
  },
];

/**
 * Every resource the seed links to its reviewed clients only: a re-seed removes any other
 * client's link to one (`scripts/client-seed.ts`).
 */
export const managedResources = [...identityResources, ...productResources];
