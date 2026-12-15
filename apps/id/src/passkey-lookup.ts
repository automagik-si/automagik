import { timingSafeEqual } from 'node:crypto';
import type { GenericEndpointContext } from 'better-auth';
import { decodeBasicCredentials } from 'better-auth/oauth2';
import { signJWT, type JwtOptions } from 'better-auth/plugins';
import type { createAuth, Env } from './auth';
import { passkeySiteName } from './site';

// Two server-to-server endpoints for a confidential client that verifies passkey assertions
// itself: read a person's active passkey public keys, and move a credential's signature counter
// forward. Which client may ask, for which audience and for which person is decided by D1 alone:
// the client row and its secret, its resource links, and the person's consent to that client.
// No client or product is named here.

export const PASSKEY_LOOKUP_PATH = '/api/id/passkeys/v1/lookup';
export const PASSKEY_COUNTER_PATH = '/api/id/passkeys/v1/counter';
/** The proof's media type: never an access token (`at+jwt`) or an ID token. */
export const PASSKEY_LOOKUP_TYP = 'id-passkey-lookup+jwt';
/** Seconds a lookup proof stays valid. */
export const PASSKEY_LOOKUP_TTL = 60;
export const MAX_PASSKEY_REQUEST_BYTES = 4096;
const MAX_AUTHORIZATION_LENGTH = 2048;
const MAX_COUNTER = 0xffffffff;

const SUBJECT = /^[\x21-\x7e]{1,128}$/;
const NONCE = /^[A-Za-z0-9_-]{22,43}$/;
const AUDIENCE = /^[\x21-\x7e]{1,512}$/;
const LOOKUP_KEYS = new Set(['sub', 'audience', 'credentialId', 'nonce']);
const COUNTER_KEYS = new Set(['sub', 'credentialId', 'expectedCounter', 'newCounter']);
const STORED_SECRET_DIGEST = /^[A-Za-z0-9_-]{43}$/;

type Auth = ReturnType<typeof createAuth>;

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
}
const invalidRequest = () => answer(400, { error: 'invalid_request' });
const invalidClient = () => answer(401, { error: 'invalid_client' },
  { 'www-authenticate': 'Basic realm="Automagik ID"' });
const accessDenied = () => answer(403, { error: 'access_denied' });
// One answer for an unknown person, an unconsented one, an unknown or deleted credential.
const passkeyNotFound = () => answer(404, { error: 'passkey_not_found' });
const counterConflict = () => answer(409, { error: 'counter_conflict' });

function methodNotAllowed(request: Request) {
  return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'method_not_allowed' }), {
    status: 405,
    headers: { allow: 'POST', 'cache-control': 'no-store', 'content-type': 'application/json' },
  });
}

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** WebAuthn Level 3, 6.5.1: a credential ID is 1 to 1023 bytes. */
const MAX_CREDENTIAL_ID_BYTES = 1023;

/**
 * The decoded bytes of an unpadded base64url string in its one canonical spelling, from
 * `minBytes` to `maxBytes` long, else null.
 */
function canonicalBase64url(text: string, minBytes: number, maxBytes: number): Uint8Array | null {
  if (text.length % 4 === 1 || text.length > Math.ceil(maxBytes * 4 / 3)) return null;
  let binary: string;
  try { binary = atob(text.replace(/-/g, '+').replace(/_/g, '/')); } catch { return null; }
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  return bytes.length >= minBytes && bytes.length <= maxBytes && base64url(bytes) === text ? bytes : null;
}

function isNonce(value: unknown): value is string {
  if (typeof value !== 'string' || !NONCE.test(value)) return false;
  return canonicalBase64url(value, 16, 32) !== null;
}

function isCredentialId(value: unknown): value is string {
  return typeof value === 'string' && canonicalBase64url(value, 1, MAX_CREDENTIAL_ID_BYTES) !== null;
}

/** An absolute HTTPS resource identifier, spelled exactly as its URL serializes. */
function isAudience(value: unknown): value is string {
  if (typeof value !== 'string' || !AUDIENCE.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !value.includes('#') &&
    (value === url.href || value === url.origin);
}

const isCounter = (value: unknown, minimum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= MAX_COUNTER;

/** The JSON object body, at most MAX_PASSKEY_REQUEST_BYTES, holding only `allowed` keys; else null. */
async function readBody(request: Request, allowed: ReadonlySet<string>): Promise<Record<string, unknown> | null> {
  const type = request.headers.get('content-type');
  if (type?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return null;
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d{1,6}$/.test(declared) || Number(declared) > MAX_PASSKEY_REQUEST_BYTES)) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PASSKEY_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return null; }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
    return null;
  }
  if (Object.keys(body).some(key => !allowed.has(key))) return null;
  return body as Record<string, unknown>;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/**
 * The client ID of an enabled `client_secret_basic` client whose secret matches, else null.
 * The secret is checked as the seed stores it (`scripts/client-seed.ts`): the SHA-256 base64url
 * digest, compared in constant time whether or not the client exists.
 */
async function authenticateClient(request: Request, db: D1Database): Promise<string | null> {
  const authorization = request.headers.get('authorization');
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) return null;
  let clientId: string;
  let clientSecret: string;
  try { ({ clientId, clientSecret } = decodeBasicCredentials(authorization)); } catch { return null; }
  if (!clientId || !clientSecret) return null;
  const row = await db.prepare(`SELECT clientSecret FROM oauthClient WHERE clientId = ?
    AND (disabled IS NULL OR disabled = 0) AND tokenEndpointAuthMethod = 'client_secret_basic'`)
    .bind(clientId).first<{ clientSecret: string | null }>();
  const stored = typeof row?.clientSecret === 'string' && STORED_SECRET_DIGEST.test(row.clientSecret)
    ? row.clientSecret : null;
  const encoder = new TextEncoder();
  const presented = encoder.encode(base64url(await sha256(clientSecret)));
  const expected = encoder.encode(stored ?? base64url(new Uint8Array(32)));
  const matches = timingSafeEqual(presented, expected);
  return stored !== null && matches ? clientId : null;
}

interface PasskeyRow {
  credentialID: string; publicKey: string; counter: number | string; deviceType: string;
  backedUp: number | boolean; transports: string | null;
}

async function lookup(request: Request, env: Env, auth: () => Auth): Promise<Response> {
  const body = await readBody(request, LOOKUP_KEYS);
  if (!body) return invalidRequest();
  const { sub, audience, credentialId, nonce } = body;
  if (typeof sub !== 'string' || !SUBJECT.test(sub) || !isAudience(audience) ||
      (credentialId !== undefined && !isCredentialId(credentialId)) ||
      (nonce !== undefined && !isNonce(nonce))) {
    return invalidRequest();
  }
  const clientId = await authenticateClient(request, env.DB);
  if (!clientId) return invalidClient();
  // The audience must be an enabled resource this client is linked to.
  const linked = await env.DB.prepare(`SELECT 1 FROM oauthResource AS resource
    JOIN oauthClientResource AS link ON link.resourceId = resource.identifier
    WHERE resource.identifier = ?1 AND (resource.disabled IS NULL OR resource.disabled = 0)
      AND link.clientId = ?2`).bind(audience, clientId).first();
  if (!linked) return accessDenied();
  // Only a person who consented to this client; deleted passkeys are gone from D1.
  const rows = await env.DB.prepare(`SELECT credentialID, publicKey, counter, deviceType, backedUp, transports
    FROM passkey WHERE userId = ?1 AND (?2 IS NULL OR credentialID = ?2)
      AND EXISTS (SELECT 1 FROM oauthConsent WHERE clientId = ?3 AND userId = ?1)
    ORDER BY createdAt ASC, id ASC`).bind(sub, credentialId ?? null, clientId).all<PasskeyRow>();
  if (!rows.results.length) return passkeyNotFound();
  const credentials = rows.results.map(row => ({
    credentialId: row.credentialID,
    active: true,
    publicKeyCoseB64: row.publicKey,
    counter: Number(row.counter),
    deviceType: row.deviceType,
    backedUp: Boolean(row.backedUp),
    transports: row.transports ? row.transports.split(',').filter(Boolean) : [],
    // Whether the credential supports PRF is not recorded.
    prfEnabled: null,
  }));
  const iss = `${new URL(env.BETTER_AUTH_URL).origin}/api/auth`;
  const rpId = passkeySiteName(env);
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + PASSKEY_LOOKUP_TTL;
  const claims = {
    iss, aud: audience, sub, rpId,
    // The passkey plugin never keeps the WebAuthn user handle; ownership is passkey.userId.
    userHandleB64Url: null, nonce: nonce ?? null,
  };
  // Signed with the service's own JWKS key, published at /api/auth/jwks (minted on first use).
  const context = await auth().$context;
  const jwtOptions = (context.getPlugin('jwt') as { options?: JwtOptions } | null)?.options;
  const proofJws = await signJWT({ context } as unknown as GenericEndpointContext, {
    options: jwtOptions,
    // Never whatever key the JWKS happens to hold: a proof is always EdDSA.
    signingAlgorithm: 'EdDSA',
    header: { typ: PASSKEY_LOOKUP_TYP },
    payload: { ...claims, iat: issuedAt, exp: expiresAt, credentials },
  });
  return answer(200, { ...claims, issuedAt, expiresAt, credentials, proofJws });
}

async function counter(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request, COUNTER_KEYS);
  if (!body) return invalidRequest();
  const { sub, credentialId, expectedCounter, newCounter } = body;
  if (typeof sub !== 'string' || !SUBJECT.test(sub) ||
      !isCredentialId(credentialId) ||
      !isCounter(expectedCounter, 0) || !isCounter(newCounter, 1)) {
    return invalidRequest();
  }
  const clientId = await authenticateClient(request, env.DB);
  if (!clientId) return invalidClient();
  // Only a client serving at least one enabled resource writes counters.
  const eligible = await env.DB.prepare(`SELECT 1 FROM oauthClientResource AS link
    JOIN oauthResource AS resource ON resource.identifier = link.resourceId
    WHERE link.clientId = ? AND (resource.disabled IS NULL OR resource.disabled = 0) LIMIT 1`)
    .bind(clientId).first();
  if (!eligible) return accessDenied();
  // One statement: the counter moves only from the value the caller saw, and only forward.
  const updated = await env.DB.prepare(`UPDATE passkey SET counter = ?1
    WHERE userId = ?2 AND credentialID = ?3 AND counter = ?4 AND ?1 > counter
      AND EXISTS (SELECT 1 FROM oauthConsent WHERE clientId = ?5 AND userId = ?2)
    RETURNING counter`).bind(newCounter, sub, credentialId, expectedCounter, clientId)
    .first<{ counter: number | string }>();
  if (updated) return answer(200, { counter: Number(updated.counter) });
  const live = await env.DB.prepare(`SELECT
      EXISTS (SELECT 1 FROM passkey WHERE userId = ?1 AND credentialID = ?2)
      AND EXISTS (SELECT 1 FROM oauthConsent WHERE clientId = ?3 AND userId = ?1) AS live`)
    .bind(sub, credentialId, clientId).first<{ live: number }>();
  return live?.live ? counterConflict() : passkeyNotFound();
}

/** Answers the two passkey service routes; `auth` builds Better Auth only to sign a lookup proof. */
export async function passkeyService(request: Request, env: Env, auth: () => Auth): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed(request);
  const { pathname } = new URL(request.url);
  return pathname === PASSKEY_LOOKUP_PATH ? lookup(request, env, auth) : counter(request, env);
}
