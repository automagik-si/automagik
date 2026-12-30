export const identityScopes = ['openid', 'profile', 'offline_access'];
export const protectedAlexScopes = ['llm:inference', 'llm:usage:read'];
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
/** PR 1 Read-Only scopes for per-instance Alex MCP resources (`op:alex:*`). */
export const alexMcpReadScopes = [
  'alex:chat:read',
  'alex:identity:read',
  'alex:jobs:read',
  'alex:mounts:read',
  'alex:telemetry:read',
  'alex:telemetry:voice:read',
  'alex:telemetry:waves:read',
];
/** PR 2 Execution & Training scopes for per-instance Alex MCP resources (`op:alex:*`). */
export const alexMcpExecutionScopes = [
  'alex:boletim:build',
  'alex:boletim:read',
  'alex:boletim:review',
  'alex:chat:cancel',
  'alex:chat:send',
  'alex:datasets:read',
  'alex:datasets:write',
  'alex:guard:propose',
  'alex:guard:read',
  'alex:identity:preview',
  'alex:jobs:cancel',
  'alex:judge:read',
  'alex:judge:run',
  'alex:labels:read',
  'alex:labels:write',
  'alex:ontology:read',
  'alex:ontology:write',
  'alex:simworld:read',
  'alex:simworld:run',
];
/** PR 3 Privileged / Fleet / Deploy scopes (never claimable by public CIMD clients). */
export const alexMcpPrivilegedScopes = [
  'alex:deploy:apply',
  'alex:deploy:plan',
  'alex:deploy:read',
  'alex:deploy:rollback',
  'alex:fleet:control',
  'alex:fleet:read',
  'alex:guard:write',
  'alex:identity:write',
  'alex:mounts:write',
];
/** Non-privileged Alex MCP scopes available to opted-in CIMD clients (`allowCimd: true`). */
export const alexMcpCimdScopes = [...alexMcpReadScopes, ...alexMcpExecutionScopes];
/** Exact 35-scope upper-bound allowlist for per-instance Alex MCP resources (`op:alex:*`). */
export const alexMcpScopes = [...alexMcpReadScopes, ...alexMcpExecutionScopes, ...alexMcpPrivilegedScopes];
export const oauthResourceOptions = {
  scopes: [
    ...identityScopes, ...brainScopes, ...workitScopes, ...omniConnectScopes, ...omniAttachmentScopes,
    ...alexMcpScopes, ...protectedAlexScopes,
  ],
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
 * RFC 8707 resources that accept the identity scopes, each with the reviewed clients
 * linked to it. A client not listed here is refused the resource (`enforcePerClientResources`).
 */
export const identityResources = [
  {
    identifier: 'https://llm.automagik.si', name: 'Automagik LLM Gateway', accessTokenTtl: 300,
    scopes: [...identityScopes, ...protectedAlexScopes], clientIds: ['alex-cli', 'automagik-desktop-alex', 'omni-device'],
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
/** Default scopes for a CIMD client that omits `scope`: Omni Cloud attachments only. */
export const cimdDefaultScopes = [...new Set(cimdResources.flatMap(resource => resource.scopes))];
/** The only scopes a Client ID Metadata Document client is ever registered for. */
export const cimdAllowedScopes = [...new Set([...cimdDefaultScopes, ...alexMcpCimdScopes])];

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

/** Clients allowed to be linked to operator-managed per-instance Alex MCP resources. */
export const alexMcpClientIds = ['alex-cli'];
/** Fixed lifetime in seconds for Alex MCP RFC 8707 JWT access tokens. */
export const alexMcpAccessTokenTtl = 300;
export const alexMcpResourceId = (resource: string) => `op:alex:${resource}`;
export const alexMcpResourceLinkId = (clientId: string, resource: string) => `op:alex:${clientId}:${resource}`;

const ALEX_MCP_SCOPE_SET: ReadonlySet<string> = new Set(alexMcpScopes);
const RESERVED_ALEX_TLDS: ReadonlySet<string> = new Set([
  'localhost', 'local', 'internal', 'localdomain', 'invalid', 'arpa', 'lan', 'corp', 'home', 'intranet',
  'test', 'onion', 'alt',
]);
const ALEX_DOT_SEGMENT = /\/\.{1,2}(?:\/|$)/;

/**
 * Validates and returns a canonical per-instance Alex MCP resource URI (`https://<instance>/mcp`)
 * with a public dotted DNS hostname, refusing non-canonical forms, loopback/IP/reserved hosts,
 * and collisions with Automagik ID or any managed, CIMD, or local-device resource.
 */
export function canonicalAlexMcpResource(input: string, idOrigin: string = DEFAULT_ID_ORIGIN): string | null {
  if (typeof input !== 'string' || !input || /[\s\x00-\x1f\x7f\\@#?%]/.test(input) ||
      ALEX_DOT_SEGMENT.test(input) || !URL.canParse(input)) {
    return null;
  }
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.port !== '' || url.pathname !== '/mcp' || input !== `${url.origin}/mcp`) {
    return null;
  }
  const host = url.hostname;
  if (host.length > 253 || !OMNI_DNS_HOSTNAME.test(host)) return null;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (/^\d+$/.test(tld) || RESERVED_ALEX_TLDS.has(tld)) return null;

  const reserved = [
    DEFAULT_ID_ORIGIN,
    ...(idOrigin ? [idOrigin] : []),
    ...managedResources.map(({ identifier }) => identifier),
    ...cimdResources.map(({ identifier }) => identifier),
    ...localDeviceResources.map(({ identifier }) => identifier),
  ];
  for (const entry of reserved) {
    if (entry === input) return null;
    if (URL.canParse(entry)) {
      const parsed = new URL(entry);
      if (parsed.origin === url.origin || (parsed.hostname && parsed.hostname === host)) return null;
    }
  }
  return input;
}

/** Validates a non-empty unique array of `alex:*` scopes within the 35-scope upper bound. */
export function validateAlexMcpScopes(scopes: unknown): string[] | null {
  if (!Array.isArray(scopes) || scopes.length === 0) return null;
  const seen = new Set<string>();
  for (const scope of scopes) {
    if (typeof scope !== 'string' || !ALEX_MCP_SCOPE_SET.has(scope) || seen.has(scope)) return null;
    seen.add(scope);
  }
  return [...seen];
}

/** Validates an explicit Alex MCP instance owner identifier (1..128 printable non-whitespace ASCII). */
export function validateAlexMcpOwner(owner: unknown): string | null {
  if (typeof owner !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(owner)) return null;
  return owner;
}
