import { base64url, compactVerify, decodeJwt, decodeProtectedHeader, importJWK, SignJWT } from 'jose';
import clients from '../clients.json';
import type { Env } from './auth';
import { seedClientId } from './client-policy';
import {
  externalWifAudience, isRecord, keyId, matches, publicKeyOnly, rsaPublicJwk, tenantId,
  validWorkloadIssuer, workloadAllowlists, workloadIssuerKeys, workloadKeyId,
} from './workload-registry';

const GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const TOKEN_PATH = '/api/auth/oauth2/token';
const FORM_LIMIT = 16 * 1024;
const ASSERTION_LIMIT = 8192;
const MAX_LIFETIME = 300;
const CLOCK_SKEW = 30;
const CLAIM = 'https://id.automagik.si/';
const WAG = 'oauth-wag+jwt';
const ID_JAG = 'oauth-id-jag+jwt';
const HEADERS = ['jwk', 'jku', 'x5c', 'x5u', 'crit'];
const reviewedClients = new Set(clients.map(client => client.clientId));
const seconds = () => Math.floor(Date.now() / 1000);

function projectedRsa(jwk: Record<string, unknown>) {
  if (!matches(jwk.kid, workloadKeyId) || jwk.use !== 'sig') throw new Error('Invalid workload signing key');
  return { ...rsaPublicJwk(jwk), kid: jwk.kid, use: 'sig' };
}

type PublicRsa = ReturnType<typeof projectedRsa>;
type ActiveKey = { jwk: PublicRsa; key: CryptoKey };
async function loadSigningKey(secret: string): Promise<ActiveKey | null> {
  try {
    const privateJwk = JSON.parse(secret) as unknown;
    if (!isRecord(privateJwk) || typeof privateJwk.d !== 'string' || Object.hasOwn(privateJwk, 'oth') ||
        Object.hasOwn(privateJwk, 'k')) return null;
    const jwk = projectedRsa(privateJwk);
    const key = await importJWK(privateJwk, 'RS256');
    if (key instanceof Uint8Array || key.type !== 'private') return null;
    const verifier = await importJWK(jwk, 'RS256');
    if (verifier instanceof Uint8Array) return null;
    // Some runtimes import inconsistent RSA parameters. Check that the advertised key verifies.
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, challenge);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', verifier, signature, challenge) ? { jwk, key } : null;
  } catch {
    return null;
  }
}

let cachedSigningKey: { secret: string; active: Promise<ActiveKey | null> } | undefined;
function activeSigningKey(env: Env) {
  const secret = env.WORKLOAD_SIGNING_KEY;
  if (!secret) return Promise.resolve(null);
  if (cachedSigningKey?.secret !== secret) cachedSigningKey = { secret, active: loadSigningKey(secret) };
  return cachedSigningKey.active;
}

export async function publicWorkloadJwks(env: Env): Promise<PublicRsa[]> {
  const active = await activeSigningKey(env);
  if (!active) return [];
  const { jwk } = active;
  if (!env.WORKLOAD_VERIFY_KEYS) return [jwk];
  try {
    const set: unknown = JSON.parse(env.WORKLOAD_VERIFY_KEYS);
    if (!isRecord(set) || !Array.isArray(set.keys)) return [jwk];
    const seen = new Set<string>();
    const grace: PublicRsa[] = [];
    for (const input of set.keys) {
      if (!publicKeyOnly(input)) return [jwk];
      const candidate = projectedRsa(input);
      if (seen.has(candidate.kid)) return [jwk];
      seen.add(candidate.kid);
      if (candidate.kid === jwk.kid) {
        if (candidate.n !== jwk.n || candidate.e !== jwk.e) return [jwk];
      } else {
        await importJWK(candidate, 'RS256');
        grace.push(candidate);
      }
    }
    return [jwk, ...grace];
  } catch {
    return [jwk];
  }
}

function rewrittenJson(response: Response, data: unknown): Response {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('etag');
  return Response.json(data, { status: response.status, statusText: response.statusText, headers });
}

export async function withWorkloadJwks(response: Response, env: Env): Promise<Response> {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return response;
  const workloadKeys = await publicWorkloadJwks(env);
  if (!workloadKeys.length) return response;
  const jwks = await response.json() as { keys: unknown[] };
  return rewrittenJson(response, { ...jwks, keys: [...jwks.keys, ...workloadKeys] });
}

export async function withWorkloadMetadata(response: Response, env: Env): Promise<Response> {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json') ||
      !await activeSigningKey(env)) return response;
  const metadata = await response.json() as Record<string, unknown>;
  const append = (field: string, value: string, defaults: string[] = []) => {
    const previous = metadata[field];
    metadata[field] = [...new Set([...(Array.isArray(previous) ? previous : defaults), value])];
  };
  append('id_token_signing_alg_values_supported', 'RS256', ['EdDSA']);
  if (metadata.token_endpoint_auth_signing_alg_values_supported !== undefined) {
    append('token_endpoint_auth_signing_alg_values_supported', 'RS256');
  }
  append('grant_types_supported', GRANT);
  return rewrittenJson(response, metadata);
}

function error(code: string, status = 400, retryAfter?: number): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (retryAfter !== undefined) headers.set('retry-after', String(retryAfter));
  return Response.json({ error: code }, { status, headers });
}

// Only inspect a bounded prefix. Keep the original stream intact when that prefix cannot
// identify a JWT bearer grant. Better Auth has no handler for an unrecognized JWT bearer grant.
async function probeForm(request: Request) {
  const reader = request.clone().body?.getReader();
  const bytes = new Uint8Array(FORM_LIMIT);
  if (!reader) return { bytes: bytes.subarray(0, 0), overflow: false, boundary: true };
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return { bytes: bytes.subarray(0, size), overflow: false, boundary: true };
      const remaining = FORM_LIMIT - size;
      bytes.set(chunk.value.subarray(0, remaining), size);
      if (chunk.value.length > remaining) {
        return { bytes, overflow: true, boundary: chunk.value[remaining] === 0x26 };
      }
      size += chunk.value.length;
    }
  } finally {
    // Cancel just the inspection branch. Waiting for a tee cancellation can block on its peer.
    void reader.cancel().catch(() => {});
  }
}

function parseExchangeForm(bytes: Uint8Array): URLSearchParams | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // URLSearchParams silently replaces malformed escape sequences with replacement text.
    decodeURIComponent(text);
    const form = new URLSearchParams('&' + text);
    return ['grant_type', 'assertion', 'resource', 'scope'].some(key => form.getAll(key).length > 1) ? null : form;
  } catch {
    return null;
  }
}

export async function handleWorkloadTokenExchange(request: Request, env: Env): Promise<Request | Response> {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !==
      'application/x-www-form-urlencoded') return request;
  const { bytes, overflow, boundary } = await probeForm(request);
  const text = new TextDecoder().decode(bytes);
  const fields = overflow && !boundary ? text.slice(0, text.lastIndexOf('&') + 1) : text;
  // Unlike a URL query string, a form body can have a literal leading "?" in its first key.
  if (!new URLSearchParams('&' + fields).getAll('grant_type').includes(GRANT)) {
    if (overflow || !request.body) return request;
    const buffered = new Request(request, { body: bytes });
    void request.body.cancel().catch(() => {});
    return buffered;
  }
  void request.body?.cancel().catch(() => {});
  if (overflow) return error('invalid_request', 413);

  const active = await activeSigningKey(env);
  if (!active) return error('unsupported_grant_type');
  const form = parseExchangeForm(bytes);
  const assertion = form?.get('assertion');
  const resource = form?.get('resource');
  if (!form || !assertion || new TextEncoder().encode(assertion).length > ASSERTION_LIMIT || !resource) {
    return error('invalid_request');
  }
  return exchange(env, request.headers.get('cf-connecting-ip'), active, assertion, resource, form.get('scope'));
}

async function rateLimit(db: D1Database, bucket: string, limit: number, window: number) {
  const now = seconds();
  const expires = now - now % window + window;
  try {
    const result = await db.prepare(`INSERT INTO workload_rate_limit (bucketKey, count, expiresAt)
      VALUES (?1, 1, ?2) ON CONFLICT (bucketKey) DO UPDATE SET count = count + 1 WHERE count < ?3`)
      .bind(`${bucket}:${expires}`, expires, limit).run();
    if (result.success && result.meta.changes === 1) return null;
  } catch {
    // A counter outage must never turn the quota off.
  }
  return error('temporarily_unavailable', 429, expires - now);
}

interface IssuerRow {
  jwksJson: string;
  allowedTenantsJson: string;
  allowedResourcesJson: string;
  allowedWifAudiencesJson: string;
  allowedScopesJson: string;
  allowWag: number;
  allowIdJag: number;
  allowWifRs256: number;
}

async function verifyAssertion(db: D1Database, assertion: string) {
  try {
    const { alg, kid, typ, ...rest } = decodeProtectedHeader(assertion);
    if ((typ !== WAG && typ !== ID_JAG) || (alg !== 'EdDSA' && alg !== 'RS256') ||
        !matches(kid, keyId) || HEADERS.some(field => Object.hasOwn(rest, field))) return null;
    const claims = decodeJwt(assertion);
    if (!isRecord(claims) || !validWorkloadIssuer(claims.iss)) return null;
    const issuer = claims.iss;
    const row = await db.prepare(`SELECT jwksJson, allowedTenantsJson, allowedResourcesJson,
      allowedWifAudiencesJson, allowedScopesJson, allowWag, allowIdJag, allowWifRs256
      FROM workload_issuer WHERE issuer = ?1 AND enabled = 1`).bind(issuer).first<IssuerRow>();
    if (!row) return null;
    const keys = await workloadIssuerKeys(JSON.parse(row.jwksJson));
    const registered = keys.get(kid);
    if (!registered || registered.jwk.alg !== alg) return null;
    await compactVerify(assertion, registered.key, { algorithms: [alg] });
    return { issuer, claims, row, typ };
  } catch {
    return null;
  }
}

type Subject =
  | { tokenClass: 'wag' | 'wif'; sub: string; workloadId: string }
  | { tokenClass: 'id_jag'; sub: string; actorSub: string };

async function workloadSubject(db: D1Database, typ: string, claims: Record<string, unknown>,
  row: IssuerRow, tenant: string): Promise<Subject | null> {
  const { token_class: tokenClass, sub, act, client_id: clientId, azp } = claims;
  if (typ === WAG) {
    if (row.allowWag !== 1 || !matches(sub, /^[a-z0-9][a-z0-9._-]{0,63}$/) ||
        (tokenClass !== undefined && tokenClass !== 'wag' && tokenClass !== 'wif') ||
        (tokenClass === 'wif' && row.allowWifRs256 !== 1)) return null;
    return { tokenClass: tokenClass === 'wif' ? 'wif' : 'wag', sub: `workload:${tenant}:${sub}`, workloadId: sub };
  }

  if (row.allowIdJag !== 1 || (tokenClass !== undefined && tokenClass !== 'id_jag') ||
      typeof sub !== 'string' || !sub || !isRecord(act) ||
      !matches(act.sub, /^[a-z0-9][a-z0-9._:/-]{0,127}$/)) return null;
  if (!await db.prepare('SELECT 1 FROM "user" WHERE id = ?1').bind(sub).first()) return null;
  for (const client of new Set([clientId, azp])) {
    if (client === undefined) continue;
    if (typeof client !== 'string' || !reviewedClients.has(client) ||
        !await db.prepare('SELECT 1 FROM oauthClient WHERE clientId = ?1 AND id = ?2 AND disabled = 0')
          .bind(client, seedClientId(client)).first()) return null;
  }
  return { tokenClass: 'id_jag', sub, actorSub: act.sub };
}

function workloadTtl(value: string | undefined) {
  if (value === undefined) return MAX_LIFETIME;
  return matches(value, /^[1-9][0-9]*$/) ? Math.min(MAX_LIFETIME, Number(value)) : 0;
}

async function exchange(env: Env, ip: string | null, active: ActiveKey, assertion: string,
  resource: string, scope: string | null): Promise<Response> {
  const db = env.DB;
  const ipHash = base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip ?? ''))));
  const ipLimit = await rateLimit(db, `ip:${ipHash}`, 60, 60);
  if (ipLimit) return ipLimit;
  const verified = await verifyAssertion(db, assertion);
  if (!verified) return error('invalid_grant');
  const { issuer, claims, row, typ } = verified;
  const issuerLimit = await rateLimit(db, `issuer:${issuer}`, 30, 60);
  if (issuerLimit) return issuerLimit;

  const origin = new URL(env.BETTER_AUTH_URL).origin;
  const now = seconds();
  const { aud, iat, exp, nbf, jti, tenant_id: tenant } = claims;
  if (aud !== origin + TOKEN_PATH ||
      typeof iat !== 'number' || !Number.isSafeInteger(iat) ||
      typeof exp !== 'number' || !Number.isSafeInteger(exp) ||
      exp <= iat || exp - iat > MAX_LIFETIME || iat > now + CLOCK_SKEW || exp <= now - CLOCK_SKEW ||
      (nbf !== undefined && (typeof nbf !== 'number' || !Number.isSafeInteger(nbf) || nbf > now + CLOCK_SKEW)) ||
      !matches(jti, /^[A-Za-z0-9_-]{16,128}$/) || !matches(tenant, tenantId)) return error('invalid_grant');

  const requestedScopes = (scope ?? '').split(' ').filter(Boolean);
  if (requestedScopes.includes('offline_access')) return error('invalid_scope');
  let allowed: ReturnType<typeof workloadAllowlists>;
  try {
    allowed = workloadAllowlists({
      tenants: JSON.parse(row.allowedTenantsJson), resources: JSON.parse(row.allowedResourcesJson),
      wifAudiences: JSON.parse(row.allowedWifAudiencesJson), scopes: JSON.parse(row.allowedScopesJson),
    }, origin);
  } catch {
    if (typ === WAG && claims.token_class === 'wif' && !externalWifAudience(resource, origin)) {
      return error('invalid_target');
    }
    return error('invalid_grant');
  }
  if (!allowed.tenants.includes(tenant)) return error('invalid_grant');
  if (claims.resource !== undefined && claims.resource !== resource) return error('invalid_target');
  if (requestedScopes.some(value => !allowed.scopes.includes(value))) return error('invalid_scope');

  const subject = await workloadSubject(db, typ, claims, row, tenant);
  if (!subject) return error('invalid_grant');
  const isWif = subject.tokenClass === 'wif';
  const isApiResource = allowed.resources.includes(resource);
  const isWifAudience = allowed.wifAudiences.includes(resource);
  const targetAllowed = isWif ? isWifAudience && !isApiResource && externalWifAudience(resource, origin) :
    isApiResource && !isWifAudience;
  if (!targetAllowed) return error('invalid_target');

  const replayLimit = await rateLimit(db, 'replay', 400, 3600);
  if (replayLimit) return replayLimit;
  const consumedAt = seconds();
  const ttl = workloadTtl(env.WORKLOAD_TOKEN_TTL_SECONDS);
  if (Math.min(MAX_LIFETIME, exp - consumedAt, ttl) <= 0) return error('invalid_grant');
  const receipt = await db.prepare(`INSERT INTO workload_jti_replay (issuer, jti, expiresAt, consumedAt)
    VALUES (?1, ?2, ?3, ?4) ON CONFLICT(issuer, jti) DO NOTHING`)
    .bind(issuer, jti, exp + CLOCK_SKEW, consumedAt).run();
  if (!receipt.success || receipt.meta.changes !== 1) return error('invalid_grant');

  const issuedAt = seconds();
  const expiresIn = Math.min(MAX_LIFETIME, exp - issuedAt, ttl);
  if (expiresIn <= 0) return error('invalid_grant');
  const grantedScope = requestedScopes.join(' ');
  const accessToken = await new SignJWT({
    iss: `${origin}/api/auth`, sub: subject.sub, aud: resource, iat: issuedAt, nbf: issuedAt,
    exp: issuedAt + expiresIn, jti: base64url.encode(crypto.getRandomValues(new Uint8Array(16))),
    [CLAIM + 'tenant_id']: tenant, [CLAIM + 'token_class']: subject.tokenClass,
    [CLAIM + 'workload_issuer']: issuer,
    ...('actorSub' in subject ? { act: { sub: subject.actorSub } } : { [CLAIM + 'workload_id']: subject.workloadId }),
    ...(grantedScope ? { scope: grantedScope } : {}),
  }).setProtectedHeader({
    alg: 'RS256', kid: active.jwk.kid, typ: isWif ? 'JWT' : typ,
  }).sign(active.key);

  return Response.json({
    access_token: accessToken, token_type: 'Bearer', expires_in: expiresIn,
    issued_token_type: `urn:ietf:params:oauth:token-type:${isWif ? 'jwt' : 'access_token'}`,
    ...(grantedScope ? { scope: grantedScope } : {}),
  }, { headers: { 'cache-control': 'no-store', pragma: 'no-cache' } });
}
