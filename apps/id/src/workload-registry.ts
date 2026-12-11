import { base64url, importJWK } from 'jose';
import { localDeviceResources, managedResources } from './oauth-resources';

export const tenantId = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const keyId = /^[A-Za-z0-9_-]{1,128}$/;
export const workloadKeyId = /^wif-[A-Za-z0-9_-]{1,124}$/;
const scopeToken = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const privateFields = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
const protectedResources = [...managedResources, ...localDeviceResources].map(({ identifier }) => identifier);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function matches(value: unknown, pattern: RegExp): value is string {
  // Require consumption of the entire string even for patterns using JavaScript's "$".
  return typeof value === 'string' && pattern.exec(value)?.[0] === value;
}

export function httpsUrl(value: string): URL | null {
  if (!/^https:\/\/[^/?#]+/i.test(value) || /[\s\\\x00-\x1f\x7f#]/.test(value) ||
      /^https:\/\/[^/?#]*@/i.test(value) || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url : null;
}

export function validWorkloadIssuer(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && !value.includes('?') && !!httpsUrl(value);
}

function base64Bytes(value: unknown): Uint8Array {
  if (!matches(value, /^[A-Za-z0-9_-]+$/)) throw new Error('Invalid JWK encoding');
  const bytes = base64url.decode(value);
  if (base64url.encode(bytes) !== value) throw new Error('Invalid JWK encoding');
  return bytes;
}

export function rsaPublicJwk(key: Record<string, unknown>) {
  const n = base64Bytes(key.n);
  const e = base64Bytes(key.e);
  if (key.kty !== 'RSA' || key.alg !== 'RS256' || !n[0] || !(n[n.length - 1] & 1) ||
      (n.length - 1) * 8 + 32 - Math.clz32(n[0]) < 2048 ||
      !e[0] || !(e[e.length - 1] & 1) || (e.length === 1 && e[0] === 1)) {
    throw new Error('Invalid RSA public key');
  }
  return { kty: 'RSA', n: key.n as string, e: key.e as string, alg: 'RS256' } as const;
}

export function publicKeyOnly(key: unknown): key is Record<string, unknown> {
  return isRecord(key) && !privateFields.some(field => Object.hasOwn(key, field)) &&
    (key.use === undefined || key.use === 'sig') &&
    (key.key_ops === undefined ||
      (Array.isArray(key.key_ops) && key.key_ops.length === 1 && key.key_ops[0] === 'verify'));
}

export async function workloadIssuerKeys(jwks: unknown) {
  if (!isRecord(jwks) || !Array.isArray(jwks.keys) || jwks.keys.length < 1 || jwks.keys.length > 8) {
    throw new Error('Expected 1 to 8 public issuer keys');
  }
  const keys = new Map<string, { jwk: Awaited<ReturnType<typeof publicIssuerKey>>['jwk']; key: CryptoKey }>();
  for (const input of jwks.keys) {
    if (!publicKeyOnly(input) || !matches(input.kid, keyId) || keys.has(input.kid)) {
      throw new Error('Invalid or duplicate public issuer key');
    }
    keys.set(input.kid, await publicIssuerKey(input, input.kid));
  }
  return keys;
}

async function publicIssuerKey(input: Record<string, unknown>, kid: string) {
  const parameters = input.kty === 'OKP' && input.crv === 'Ed25519' && input.alg === 'EdDSA' &&
    base64Bytes(input.x).length === 32 ?
    { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', x: input.x as string } as const : rsaPublicJwk(input);
  const jwk = { ...parameters, kid, use: 'sig' };
  const key = await importJWK(jwk, jwk.alg);
  if (key instanceof Uint8Array) throw new Error('Expected an asymmetric issuer key');
  return { jwk, key };
}

export function externalWifAudience(value: string, origin: string): boolean {
  if (!value || /[\s*\\\x00-\x1f\x7f#]/.test(value)) return false;
  const urlLike = value.startsWith('//') ? 'https:' + value : value;
  const url = URL.canParse(urlLike) ? new URL(urlLike) : null;
  if (url?.username || url?.password) return false;
  return [origin, ...protectedResources].every(resource =>
    !value.startsWith(resource) && !url?.href.startsWith(resource) &&
    (!url?.hostname || url.hostname.replace(/\.$/, '') !== URL.parse(resource)?.hostname));
}

function allowlist(input: unknown, min: number, max: number, valid: (value: string) => boolean): string[] {
  if (!Array.isArray(input) || input.length < min || input.length > max ||
      input.some(value => typeof value !== 'string' || !valid(value)) ||
      new Set(input).size !== input.length) throw new Error('Invalid workload allowlist');
  return input;
}

export function workloadAllowlists(input: {
  tenants: unknown; resources: unknown; wifAudiences: unknown; scopes: unknown;
}, origin: string) {
  const tenants = allowlist(input.tenants, 1, 64, value => matches(value, tenantId));
  const resources = allowlist(input.resources, 0, 64, value =>
    !/[^A-Za-z0-9._~:/?\[\]@!$&'()+,;=%-]|%(?![0-9a-f]{2})/i.test(value) && !!httpsUrl(value));
  const wifAudiences = allowlist(input.wifAudiences, 0, 32, value => externalWifAudience(value, origin));
  if (wifAudiences.some(value => resources.includes(value))) throw new Error('Overlapping workload allowlists');
  const scopes = allowlist(input.scopes, 0, Infinity, value => value !== 'offline_access' && matches(value, scopeToken));
  return { tenants, resources, wifAudiences, scopes };
}
