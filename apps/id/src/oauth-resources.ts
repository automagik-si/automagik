export const identityScopes = ['openid', 'profile', 'offline_access'];
export const oauthResourceOptions = {
  scopes: [...identityScopes, 'brain:agent', 'brain:interactive', 'brain:admin', 'brain:diagnostics'],
  enforcePerClientResources: true,
};

export const localDeviceResources = [
  { identifier: 'urn:automagik:brain:personal:local-device', name: 'Brain personal org local device' },
  { identifier: 'urn:automagik:brain:khal:local-device', name: 'Brain Khal org local device' },
];
export const localDeviceClientIds = ['brain-device', 'brain-cli'];
export const brainAccessTokenTtl = 300;

/**
 * RFC 8707 resources that carry only the identity scopes, each with the reviewed clients
 * linked to it. A client not listed here is refused the resource (`enforcePerClientResources`).
 */
export const identityResources = [
  {
    identifier: 'https://llm.automagik.si', name: 'Automagik LLM Gateway', accessTokenTtl: 300,
    scopes: identityScopes, clientIds: ['alex-cli'],
  },
];
