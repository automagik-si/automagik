// OAuth Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document), the way MCP
// clients identify themselves to an OAuth 2.1 authorization server without registering first.
//
// A CIMD client_id is an HTTPS URL; the document it serves is the client's metadata. Fetching a URL
// a stranger typed is a server-side request, so every step fails closed:
// - the client_id must be a canonical public HTTPS URL with a public DNS name (no IP literal, port,
//   query, fragment, userinfo, dot segment, percent escape or internal suffix, and never this
//   service's own host);
// - one GET, no redirect followed, 3 s, 32 KiB, application/json, status 200 only;
// - the document grants nothing it names: its scope is cut to the CIMD resources' scopes, every
//   privileged field is refused, PKCE is required, consent is never skipped, and the client is
//   linked only to the CIMD resources (`cimdResources`), never to a reviewed resource;
// - the name a page shows is bound to the client_id's host, so a document cannot pose as Automagik.
//
// Cloudflare Workers' fetch reaches only the public internet; the host checks here are the
// application's own boundary, not the only one.
import type { GenericEndpointContext } from 'better-auth';
import type { ClientDiscovery, OAuthClient, OAuthOptions, SchemaClient, Scope } from '@better-auth/oauth-provider';
import {
  isForbiddenCimdClientMetadataField, registerClientMetadataDocument,
} from '@better-auth/oauth-provider/internal';
import { cimdAllowedScopes, cimdDefaultScopes, cimdResources } from './oauth-resources';

export const CIMD_DISCOVERY_ID = 'cimd';
export const CIMD_USER_AGENT = 'Automagik-ID-CIMD/1.0';
export const CIMD_FETCH_TIMEOUT_MS = 3000;
export const CIMD_MAX_DOCUMENT_BYTES = 32_768;
export const CIMD_MAX_URL_LENGTH = 2048;
export const CIMD_MAX_REDIRECT_URIS = 16;
export const CIMD_MAX_NAME_LENGTH = 80;
/** Cache lifetime bounds in seconds: the floor keeps one client from making us fetch on every request. */
export const CIMD_MIN_TTL = 60;
export const CIMD_MAX_TTL = 3600;
export const CIMD_DEFAULT_TTL = 300;

const DEFAULT_ID_HOST = 'id.automagik.si';
const DNS_HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?![\s\S])/;
// Special-use and private-network names. RFC 2606's `example` stays usable for test documents.
const RESERVED_TLDS: ReadonlySet<string> = new Set([
  'localhost', 'local', 'internal', 'localdomain', 'invalid', 'arpa', 'lan', 'corp', 'home', 'intranet',
  'test', 'onion', 'alt',
]);
const UNSAFE_URL_CHARACTERS = /[\s\x00-\x1f\x7f\\]/;
const DOT_SEGMENT = /\/\.{1,2}(?:\/|$)/;
const ALLOWED_GRANT_TYPES: ReadonlySet<string> = new Set(['authorization_code', 'refresh_token']);
// Draft-03 §4.1 and §6.2: a metadata document is public, so it can hold no shared secret, and a
// client that says it authenticates with one is refused even when it also offers `none`.
const FORBIDDEN_SHARED_SECRET_AUTH_METHODS: ReadonlySet<string> = new Set([
  'client_secret_basic', 'client_secret_post', 'client_secret_jwt',
]);
// Fields a document may never set, on top of the provider's own list: secrets, server-owned flags,
// keys (a second fetch), logout targets, and anything that widens what the client may reach.
const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'client_secret', 'client_secret_expires_at', 'backchannel_logout_uri', 'backchannel_logout_session_required',
  'jwks', 'jwks_uri', 'skip_consent', 'skipConsent', 'disabled', 'require_pkce', 'requirePKCE', 'resources',
  'client_credentials_scopes', 'user_id', 'reference_id', 'subject_type', 'dpop_bound_access_tokens',
  'software_statement',
]);

export class CimdError extends Error {
  constructor(readonly code: string) {
    super(`Client ID Metadata Document refused: ${code}`);
    this.name = 'CimdError';
  }
}

export type CimdFetch = (input: string, init: RequestInit) => Promise<Response>;

function idHost(idOrigin: string | undefined): string | null {
  return idOrigin && URL.canParse(idOrigin) ? new URL(idOrigin).hostname : null;
}

/**
 * A public dotted DNS name: lowercase RFC 1123 labels, a non-numeric top-level label (so no IPv4,
 * octal, hex or decimal address; an IPv6 literal fails the label pattern), no internal suffix, and
 * not this service's own host.
 */
export function isPublicDnsHost(host: string, idOrigin?: string): boolean {
  if (typeof host !== 'string' || host.length > 253 || !DNS_HOSTNAME.test(host)) return false;
  const labels = host.split('.');
  const tld = labels[labels.length - 1];
  if (/^\d+$/.test(tld) || RESERVED_TLDS.has(tld)) return false;
  return host !== DEFAULT_ID_HOST && host !== idHost(idOrigin);
}

/** A public HTTPS URL (any path) on a public DNS host, for the document's informational links. */
function publicHttpsUrl(value: string, idOrigin: string | undefined): boolean {
  if (value.length > CIMD_MAX_URL_LENGTH || UNSAFE_URL_CHARACTERS.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !value.includes('#') && !url.username && !url.password &&
    isPublicDnsHost(url.hostname, idOrigin);
}

/**
 * The canonical CIMD client_id, or null. It must already be in canonical form: the input is
 * compared with `${origin}${pathname}`, so case, a default port, an empty path or any other
 * normalisation never names a second document.
 */
export function parseCimdClientId(input: unknown, idOrigin?: string): string | null {
  if (typeof input !== 'string' || !input.startsWith('https://') || input.length > CIMD_MAX_URL_LENGTH) return null;
  if (UNSAFE_URL_CHARACTERS.test(input) || /[?#@%]/.test(input) || DOT_SEGMENT.test(input)) return null;
  if (!URL.canParse(input)) return null;
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.port !== '' || url.search || url.hash || url.username || url.password) {
    return null;
  }
  if (url.pathname === '/' || !url.pathname) return null;
  if (input !== `${url.origin}${url.pathname}`) return null;
  return isPublicDnsHost(url.hostname, idOrigin) ? input : null;
}

/** The cache lifetime in seconds a response asks for, held to [60, 3600]; 300 when it names none. */
export function cimdCacheTtl(cacheControl: string | null): number {
  const match = cacheControl ? /(?:^|[\s,])max-age\s*=\s*"?(\d+)"?(?:$|[\s,;])/i.exec(cacheControl) : null;
  if (!match) return CIMD_DEFAULT_TTL;
  return Math.min(CIMD_MAX_TTL, Math.max(CIMD_MIN_TTL, Number(match[1])));
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CimdError('timeout'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CimdError('timeout'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(value => {
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    });
  });
}

async function readLimitedText(response: Response, signal: AbortSignal): Promise<string> {
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > CIMD_MAX_DOCUMENT_BYTES)) {
    throw new CimdError('too_large');
  }
  if (!response.body) throw new CimdError('empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > CIMD_MAX_DOCUMENT_BYTES) throw new CimdError('too_large');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CimdError('encoding');
  }
}

/**
 * Fetches a CIMD document: one GET, no redirect, a 3 s deadline over the whole exchange, a 32 KiB
 * body read in chunks, `application/json` only. Returns the parsed JSON and its cache lifetime.
 */
export async function fetchCimdDocument(clientId: string, fetcher: CimdFetch): Promise<{ document: unknown; ttl: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CIMD_FETCH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await abortable(Promise.resolve().then(() => fetcher(clientId, {
        method: 'GET', redirect: 'manual', signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': CIMD_USER_AGENT },
      })), controller.signal);
    } catch (error) {
      throw error instanceof CimdError ? error : new CimdError('fetch');
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new CimdError('status');
    }
    const mediaType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      await response.body?.cancel().catch(() => undefined);
      throw new CimdError('content_type');
    }
    let text: string;
    try {
      text = await readLimitedText(response, controller.signal);
    } catch (error) {
      await response.body?.cancel().catch(() => undefined);
      throw error instanceof CimdError ? error : new CimdError('read');
    }
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      throw new CimdError('json');
    }
    return { document, ttl: cimdCacheTtl(response.headers.get('cache-control')) };
  } finally {
    clearTimeout(timer);
  }
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

function validRedirectUri(uri: string, idOrigin: string | undefined): boolean {
  if (!uri || uri.length > CIMD_MAX_URL_LENGTH || UNSAFE_URL_CHARACTERS.test(uri) || uri.includes('#') ||
      !URL.canParse(uri)) {
    return false;
  }
  const authority = /^https?:\/\/([^/?#]*)/i.exec(uri)?.[1];
  if (!authority || authority.includes('@')) return false;
  const url = new URL(uri);
  if (url.username || url.password) return false;
  // RFC 8252 §7.3 and §8.3: loopback IP literals only, never `localhost`.
  if (url.protocol === 'http:') return url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  return url.protocol === 'https:' && isPublicDnsHost(url.hostname, idOrigin);
}

/** The name pages show: the document's own name, if any, always with the client_id's host. */
export function cimdDisplayName(rawName: string | undefined, host: string): string {
  return rawName && rawName.toLowerCase() !== host ? `${rawName} (${host})` : host;
}

function cleanName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new CimdError('client_name');
  // Control, bidirectional-override and zero-width characters could disguise the host after it.
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').trim();
  return Array.from(cleaned).slice(0, CIMD_MAX_NAME_LENGTH).join('').trim() || undefined;
}

/**
 * Checks a fetched document against its client_id and returns the only metadata ever persisted
 * for it. Throws CimdError on anything outside the profile.
 */
export function validateCimdDocument(document: unknown, clientId: string, idOrigin?: string): OAuthClient {
  if (!document || typeof document !== 'object' || Array.isArray(document) ||
      Object.getPrototypeOf(document) !== Object.prototype) {
    throw new CimdError('not_object');
  }
  const doc = document as Record<string, unknown>;
  if (doc.client_id !== clientId || parseCimdClientId(clientId, idOrigin) !== clientId) {
    throw new CimdError('client_id');
  }
  for (const field of Object.keys(doc)) {
    if (FORBIDDEN_FIELDS.has(field) || isForbiddenCimdClientMetadataField(field)) throw new CimdError('forbidden_field');
  }
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none') {
    throw new CimdError('token_endpoint_auth_method');
  }
  // Draft-03 §5 lets a document list the methods it supports. This profile takes public PKCE
  // clients only, so the list must offer `none`, may name no shared-secret method, and a single
  // method beside it must agree.
  const supportedMethods = doc.token_endpoint_auth_methods_supported;
  if (supportedMethods !== undefined && (!stringArray(supportedMethods) || !supportedMethods.length ||
      supportedMethods.some(method => !method) || !supportedMethods.includes('none') ||
      supportedMethods.some(method => FORBIDDEN_SHARED_SECRET_AUTH_METHODS.has(method)))) {
    throw new CimdError('token_endpoint_auth_methods_supported');
  }

  let grantTypes = ['authorization_code'];
  if (doc.grant_types !== undefined) {
    if (!stringArray(doc.grant_types) || !doc.grant_types.length || !doc.grant_types.includes('authorization_code') ||
        doc.grant_types.some(grant => !ALLOWED_GRANT_TYPES.has(grant))) {
      throw new CimdError('grant_types');
    }
    grantTypes = [...new Set(doc.grant_types)];
  }
  if (doc.response_types !== undefined &&
      !(stringArray(doc.response_types) && doc.response_types.length === 1 && doc.response_types[0] === 'code')) {
    throw new CimdError('response_types');
  }

  const redirectUris = doc.redirect_uris;
  if (!stringArray(redirectUris) || !redirectUris.length || redirectUris.length > CIMD_MAX_REDIRECT_URIS ||
      new Set(redirectUris).size !== redirectUris.length ||
      !redirectUris.every(uri => validRedirectUri(uri, idOrigin))) {
    throw new CimdError('redirect_uris');
  }

  const links: Pick<OAuthClient, 'client_uri' | 'tos_uri' | 'policy_uri'> = {};
  for (const field of ['client_uri', 'tos_uri', 'policy_uri'] as const) {
    const value = doc[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !publicHttpsUrl(value, idOrigin)) throw new CimdError(field);
    links[field] = value;
  }

  let scope = cimdDefaultScopes.join(' ');
  if (doc.scope !== undefined) {
    if (typeof doc.scope !== 'string') throw new CimdError('scope');
    const asked = new Set(doc.scope.split(/\s+/).filter(Boolean));
    const granted = cimdAllowedScopes.filter(allowed => asked.has(allowed));
    if (!granted.length) throw new CimdError('scope');
    scope = granted.join(' ');
  }

  const host = new URL(clientId).hostname;
  return {
    client_id: clientId,
    client_name: cimdDisplayName(cleanName(doc.client_name), host),
    redirect_uris: [...redirectUris],
    token_endpoint_auth_method: 'none',
    grant_types: grantTypes,
    response_types: ['code'],
    scope,
    require_pkce: true,
    skip_consent: false,
    ...links,
  };
}

type StoredClient = SchemaClient<Scope[]> & { metadata?: unknown };

/** When a stored CIMD client's document must be fetched again, in epoch milliseconds (0: now). */
export function cimdExpiresAt(client: StoredClient): number {
  let metadata = client.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { return 0; }
  }
  const value = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).cimdExpiresAt : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Links a CIMD client to every CIMD resource that exists; never to any other resource. */
async function linkCimdResources(db: D1Database, clientId: string) {
  const now = new Date().toISOString();
  await db.batch(cimdResources.map(({ identifier }) => db.prepare(
    `INSERT INTO "oauthClientResource" (id, clientId, resourceId, createdAt)
      SELECT ?, ?, identifier, ? FROM "oauthResource" WHERE identifier = ?
      ON CONFLICT(clientId, resourceId) DO NOTHING`,
  ).bind(`cimd:${crypto.randomUUID()}`, clientId, now, identifier)));
}

export interface CimdDiscoveryOptions {
  db: D1Database;
  idOrigin: string;
  fetch?: CimdFetch;
  now?: () => number;
}

export type CimdDiscovery = ClientDiscovery & {
  /** Fetches (or refreshes) and stores the client; null when it cannot be used. */
  resolve: (ctx: GenericEndpointContext, clientId: string, existing: SchemaClient<Scope[]> | null) =>
    Promise<SchemaClient<Scope[]> | null>;
};

export function cimdDiscovery(options: CimdDiscoveryOptions): CimdDiscovery {
  const fetcher: CimdFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  return {
    id: CIMD_DISCOVERY_ID,
    discoveryMetadata: { client_id_metadata_document_supported: true },
    matches: clientId => parseCimdClientId(clientId, options.idOrigin) !== null,
    async resolve(ctx, clientId, existing) {
      // A row another source owns (a seeded or operator client) is never taken over.
      if (existing && existing.clientDiscoveryId !== CIMD_DISCOVERY_ID) return null;
      if (parseCimdClientId(clientId, options.idOrigin) !== clientId) return null;
      // A disabled CIMD client stays disabled: the provider refuses it, nothing re-enables it.
      if (existing?.disabled) return existing;
      const started = now();
      try {
        if (existing && started < cimdExpiresAt(existing)) {
          // A fresh client keeps its document; a link a late seed or an interrupted write left
          // missing is added here, with no fetch.
          await linkCimdResources(options.db, clientId);
          return existing;
        }
        const { document, ttl } = await fetchCimdDocument(clientId, fetcher);
        const metadata = validateCimdDocument(document, clientId, options.idOrigin);
        const provider = (ctx.context as unknown as {
          getPlugin: (id: string) => { options?: OAuthOptions<Scope[]> } | null;
        }).getPlugin('oauth-provider');
        if (!provider?.options) return null;
        // The provider stores its registration scopes, not the document's: hand it the
        // document's own (already cut to the CIMD scopes) so the row keeps exactly those.
        const documentScopes = (metadata.scope ?? '').split(' ').filter(Boolean);
        const scopedOptions: OAuthOptions<Scope[]> = {
          ...provider.options,
          clientRegistrationDefaultScopes: documentScopes,
          clientRegistrationAllowedScopes: documentScopes,
        };
        const { client } = await registerClientMetadataDocument(ctx, scopedOptions, {
          metadata: { ...metadata, metadata: { cimdExpiresAt: started + ttl * 1000 } } as OAuthClient,
          clientId,
          clientDiscoveryId: CIMD_DISCOVERY_ID,
          ...(existing ? { existingClient: existing } : {}),
        });
        await linkCimdResources(options.db, clientId);
        return client;
      } catch {
        // Fetch, validation, storage and link failures all end the same way: no client.
        return null;
      }
    },
  };
}
