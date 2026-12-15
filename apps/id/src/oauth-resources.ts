export const identityScopes = ['openid', 'profile', 'offline_access'];
export const brainScopes = ['brain:agent', 'brain:interactive', 'brain:admin', 'brain:diagnostics'];
export const workitScopes = ['workit:read', 'workit:write'];
export const omniConnectScopes = [
  'omni:connect',
  'omni:instances:read',
  'omni:messages:send',
  'omni:webhooks:write',
];
/** What a public MCP client (a Client ID Metadata Document) may ask of Omni Cloud: attachments only. */
export const omniAttachmentScopes = ['omni:attachments:read', 'omni:attachments:write'];
export const oauthResourceOptions = {
  scopes: [...identityScopes, ...brainScopes, ...workitScopes, ...omniConnectScopes, ...omniAttachmentScopes],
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

/**
 * RFC 8707 resources open to public MCP clients that identify themselves with a Client ID Metadata
 * Document (`src/cimd.ts`). Kept apart from `managedResources`: no reviewed client is linked to one,
 * each CIMD client is linked when its document is first fetched, and a re-seed updates the resource
 * without removing those links (`scripts/client-seed.ts`). They carry no identity scope, so their
 * tokens are never ID tokens and never refresh past the user's consent.
 */
export const cimdResources = [
  {
    identifier: 'https://omni.automagik.si/mcp', name: 'Omni Cloud MCP', accessTokenTtl: 300,
    scopes: omniAttachmentScopes, clientIds: [] as readonly string[],
  },
];
/** The only scopes a Client ID Metadata Document client is ever registered for. */
export const cimdAllowedScopes = [...new Set(cimdResources.flatMap(resource => resource.scopes))];

/** Clients allowed to be linked to operator-managed per-origin Omni resources. */
export const omniConnectClientIds = ['alex-cli'];
/** Fixed lifetime in seconds for Omni Connect RFC 8707 JWT access tokens. */
export const omniAccessTokenTtl = 300;
export const omniResourceId = (origin: string) => `op:omni:${origin}`;
export const omniResourceLinkId = (clientId: string, origin: string) => `op:omni:${clientId}:${origin}`;

const DEFAULT_ID_ORIGIN = 'https://id.automagik.si';
const OMNI_DNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?![\s\S])/;
const RESERVED_OMNI_TLDS: ReadonlySet<string> = new Set(['localhost', 'local', 'invalid', 'localdomain']);

/**
 * Validates and returns a canonical HTTPS Omni origin (`scheme://host[:port]`) with a real dotted
 * DNS hostname, refusing non-canonical forms, loopback/IP/reserved hosts, and collisions with
 * Automagik ID or any managed/local-device resource.
 */
export function canonicalOmniOrigin(input: string, idOrigin: string = DEFAULT_ID_ORIGIN): string | null {
  if (typeof input !== 'string' || !input || /[\s\x00-\x1f\x7f@]/.test(input) || !URL.canParse(input)) {
    return null;
  }
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || input !== url.origin || url.port === '0') {
    return null;
  }
  const host = url.hostname;
  if (host.length > 253 || !OMNI_DNS_HOSTNAME.test(host)) return null;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (/^\d+$/.test(tld) || RESERVED_OMNI_TLDS.has(tld)) return null;

  const reservedOrigins = new Set<string>([
    DEFAULT_ID_ORIGIN,
    ...managedResources.map(({ identifier }) => identifier),
    ...localDeviceResources.map(({ identifier }) => identifier),
  ]);
  if (idOrigin) {
    reservedOrigins.add(URL.canParse(idOrigin) ? new URL(idOrigin).origin : idOrigin);
  }
  if (reservedOrigins.has(url.origin)) return null;
  for (const reserved of reservedOrigins) {
    if (URL.canParse(reserved)) {
      const parsed = new URL(reserved);
      if (parsed.hostname && parsed.hostname === host) return null;
    }
  }
  return url.origin;
}
