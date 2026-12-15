import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import clients from '../clients.json';
import { seedClientId } from '../src/client-policy';
import {
  brainAccessTokenTtl, cimdResources, identityScopes, localDeviceClientIds, localDeviceResources,
  localDeviceScopes, managedResources,
} from '../src/oauth-resources';

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const reviewedClients: Array<(typeof clients)[number] & { jwks?: { keys: unknown[] } }> = clients;
const reviewedById = new Map(reviewedClients.map(client => [client.clientId, client]));
const reviewedByEnvKey = new Map<string, (typeof reviewedClients)[number]>();
for (const client of reviewedClients) {
  const key = clientEnvKey(client.clientId);
  if (reviewedByEnvKey.has(key)) throw new Error('Duplicate seed environment key');
  reviewedByEnvKey.set(key, client);
}
const secretHashPattern = /^[A-Za-z0-9_-]{43}$/;
const cloudClientId = 'automagik-cloud';
const maxSecretFileBytes = 4096;

export type ConfidentialSecretAuthMethod = 'client_secret_basic' | 'client_secret_post';
export interface ClientSeedOverride {
  redirectUris?: readonly string[];
  secretHash?: string;
  tokenEndpointAuthMethod?: ConfidentialSecretAuthMethod;
  disabled?: boolean;
}
export type ClientSeedOverrides = Readonly<Record<string, ClientSeedOverride>>;

export function clientEnvKey(clientId: string): string {
  return clientId.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function isSecretAuthMethod(value: unknown): value is ConfidentialSecretAuthMethod {
  return value === 'client_secret_basic' || value === 'client_secret_post';
}

function isOverridableConfidentialWebClient(client: (typeof reviewedClients)[number]): boolean {
  return client.applicationType === 'web' && isSecretAuthMethod(client.tokenEndpointAuthMethod);
}

function validateRedirectUris(uris: readonly string[], client: (typeof reviewedClients)[number]) {
  if (!Array.isArray(uris) || !uris.length) throw new Error('At least one redirect URI is required');
  const seen = new Set<string>();
  for (const uri of uris) {
    const authority = typeof uri === 'string' ? /^https?:\/\/([^/?#]+)/i.exec(uri)?.[1] : undefined;
    if (!authority || /[\s\\#]/.test(uri) || authority.includes('@') || !URL.canParse(uri)) {
      throw new Error('Invalid redirect URI for ' + client.clientId);
    }
    const url = new URL(uri);
    if (url.protocol !== 'https:') {
      throw new Error('Invalid redirect URI for ' + client.clientId);
    }
    if (seen.has(url.href)) throw new Error('Duplicate redirect URI for ' + client.clientId);
    seen.add(url.href);
  }
}

function validateOverride(client: (typeof reviewedClients)[number], override: ClientSeedOverride) {
  if (!isOverridableConfidentialWebClient(client)) {
    throw new Error('Seed overrides are only allowed for secret-based confidential web clients: ' + client.clientId);
  }
  if (override.secretHash !== undefined &&
      (typeof override.secretHash !== 'string' || !secretHashPattern.test(override.secretHash))) {
    throw new Error('Invalid client secret hash for ' + client.clientId);
  }
  if (override.tokenEndpointAuthMethod !== undefined && !isSecretAuthMethod(override.tokenEndpointAuthMethod)) {
    throw new Error('Invalid token endpoint auth method for ' + client.clientId);
  }
  if (override.disabled !== undefined && typeof override.disabled !== 'boolean') {
    throw new Error('Invalid disabled value for ' + client.clientId);
  }
  if (override.redirectUris !== undefined) validateRedirectUris(override.redirectUris, client);
}

/** The file reader returns a SHA-256 base64url digest. */
export function parseClientSeedEnv(
  env: Readonly<Record<string, string | undefined>>,
  readSecretFile: (path: string) => string,
): { cloudSecretHash?: string; overrides: ClientSeedOverrides } {
  const overrides: Record<string, ClientSeedOverride> = {};
  for (const [name, value] of Object.entries(env)) {
    const match = /^ID_CLIENT_(REDIRECT_URIS|AUTH_METHOD|SECRET_FILE|ENABLED)_(.+)$/.exec(name);
    if (!match) continue;
    const [, field, key] = match;
    const client = reviewedByEnvKey.get(key);
    if (!client) throw new Error('Unknown client in seed environment');
    if (value === undefined || (field === 'ENABLED' && value === '')) continue;
    if (!isOverridableConfidentialWebClient(client)) {
      throw new Error('Seed overrides are only allowed for secret-based confidential web clients: ' + client.clientId);
    }
    const override = overrides[client.clientId] ??= {};
    switch (field) {
      case 'REDIRECT_URIS':
        override.redirectUris = value.split(/[,\n]/).map(uri => uri.trim()).filter(Boolean);
        break;
      case 'AUTH_METHOD':
        if (!isSecretAuthMethod(value)) throw new Error('Invalid token endpoint auth method for ' + client.clientId);
        override.tokenEndpointAuthMethod = value;
        break;
      case 'SECRET_FILE':
        override.secretHash = readSecretFile(value);
        break;
      case 'ENABLED':
        if (value !== 'true' && value !== 'false') throw new Error('Invalid enabled value for ' + client.clientId);
        override.disabled = value === 'false';
        break;
    }
  }
  for (const [clientId, override] of Object.entries(overrides)) {
    validateOverride(reviewedById.get(clientId)!, override);
  }
  return { cloudSecretHash: overrides[cloudClientId]?.secretHash, overrides };
}

export function readOwnerSecretFile(path: string): string {
  const posix = process.platform !== 'win32';
  const expectedUid = posix && typeof process.geteuid === 'function' ? process.geteuid() : undefined;
  const allowed = (stat: Stats) => stat.isFile() && stat.size <= maxSecretFileBytes &&
    (!posix || ([0o400, 0o600].includes(stat.mode & 0o7777) &&
      (expectedUid === undefined || stat.uid === expectedUid)));
  let secret: string;
  try {
    const before = lstatSync(path);
    if (!allowed(before)) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | (posix ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0));
    try {
      const opened = fstatSync(fd);
      if (!allowed(opened) || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error();
      secret = readFileSync(fd, 'utf8').trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('Client secret file must be an owner-readable regular file with mode 0400 or 0600 on POSIX');
  }
  if (secret.length < 32) throw new Error('Client secret must be at least 32 characters');
  return createHash('sha256').update(secret).digest('base64url');
}

/** Input is a SHA-256 base64url digest, matching the pinned provider's defaultHasher. */
export function clientSeedSQL(cloudSecretHash: string, overrides: ClientSeedOverrides = {}): string {
  if (!secretHashPattern.test(cloudSecretHash)) throw new Error('Cloud secret hash required');
  for (const [clientId, override] of Object.entries(overrides)) {
    const client = reviewedById.get(clientId);
    if (!client) throw new Error('Unknown client in seed overrides');
    validateOverride(client, override);
  }
  const clientStatements = reviewedClients.map(({ refreshRevocationPolicy: _policy, ...client }) => {
    const override = Object.hasOwn(overrides, client.clientId) ? overrides[client.clientId] : undefined;
    const tokenEndpointAuthMethod = override?.tokenEndpointAuthMethod ?? client.tokenEndpointAuthMethod;
    const redirectUris = override?.redirectUris ?? client.redirectUris;
    const secretBased = isSecretAuthMethod(tokenEndpointAuthMethod);
    const clientSecret = secretBased
      ? override?.secretHash ?? (client.clientId === cloudClientId ? cloudSecretHash : null)
      : null;
    let disabled = override?.disabled ?? client.disabled;
    if (secretBased && (!redirectUris.length || !clientSecret)) {
      if (override?.disabled === false) throw new Error('Enabling ' + client.clientId + ' requires callbacks and a secret hash');
      disabled = true;
    } else if (secretBased && override?.redirectUris && override.secretHash && override.disabled !== true) {
      disabled = false;
    }
    if (tokenEndpointAuthMethod === 'private_key_jwt') {
      disabled ||= client.disabled || !redirectUris.length || !client.jwks?.keys.length;
    }
    const fields = {
      id: seedClientId(client.clientId),
      ...client,
      redirectUris,
      tokenEndpointAuthMethod,
      disabled,
      skipConsent: client.skipConsent &&
        ['automagik-desktop', 'automagik-cloud'].includes(client.clientId),
      clientSecret,
      requirePKCE: true,
      enableEndSession: true,
      scopes: client.scopes ?? identityScopes,
      grantTypes: client.grantTypes ?? ['authorization_code', 'refresh_token'],
      responseTypes: !client.grantTypes || client.grantTypes.includes('authorization_code') ? ['code'] : [],
    };
    const keys = Object.keys(fields);
    const values = Object.values(fields).map(value => value === null ? 'NULL' :
      typeof value === 'boolean' ? String(Number(value)) :
      sqlString(typeof value === 'string' ? value : JSON.stringify(value)));
    return `INSERT INTO "oauthClient" (${keys.map(key => `"${key}"`).join(', ')}) ` +
      `VALUES (${values.join(', ')}) ON CONFLICT("clientId") DO UPDATE SET ` +
      keys.filter(key => key !== 'id' && key !== 'clientId')
        .map(key => `"${key}" = excluded."${key}"`).join(', ') + ';';
  });
  const resource = (identifier: string, name: string, accessTokenTtl: number, allowedScopes: readonly string[],
    clientIds: readonly string[], exclusive = false) => {
    const target = sqlString(identifier);
    const scopes = sqlString(JSON.stringify(allowedScopes));
    // A managed resource is linked to its reviewed clients only: a re-seed removes any other link,
    // so a link added by hand or by an older seed never keeps a client on it. It runs before the
    // links are written, so a stray row holding a reviewed link's seed id frees that id first.
    const clearStray = exclusive ? [`DELETE FROM "oauthClientResource" WHERE resourceId = ${target}
        AND clientId NOT IN (${clientIds.map(sqlString).join(', ')});`] : [];
    // A link is the pair (clientId, resourceId): one already there under any row id is kept as it is.
    // A missing pair is always written, under a fresh row id when another row holds its seed id.
    const link = (clientId: string) => {
      const id = sqlString(`seed:${clientId}:${identifier}`);
      return `INSERT INTO "oauthClientResource" (id, clientId, resourceId)
        VALUES (CASE WHEN EXISTS (SELECT 1 FROM "oauthClientResource" WHERE id = ${id})
          THEN ${id} || ':' || lower(hex(randomblob(8))) ELSE ${id} END, ${sqlString(clientId)}, ${target})
        ON CONFLICT(clientId, resourceId) DO NOTHING;`;
    };
    return [
      `INSERT INTO "oauthResource" (id, identifier, name, accessTokenTtl, allowedScopes, disabled)
       VALUES (${sqlString(`seed:${identifier}`)}, ${target}, ${sqlString(name)}, ${accessTokenTtl}, ${scopes}, 0)
       ON CONFLICT(identifier) DO UPDATE SET name = excluded.name, accessTokenTtl = excluded.accessTokenTtl,
         allowedScopes = excluded.allowedScopes, disabled = excluded.disabled;`,
      ...clearStray, ...clientIds.map(link),
    ];
  };
  const resources = [
    ...localDeviceResources.flatMap(({ identifier, name }) =>
      resource(identifier, name, brainAccessTokenTtl, localDeviceScopes, localDeviceClientIds)),
    ...managedResources.flatMap(({ identifier, name, accessTokenTtl, scopes, clientIds }) =>
      resource(identifier, name, accessTokenTtl, scopes, clientIds, true)),
    // Public CIMD resources: each CIMD client links itself when its document is fetched, so a
    // re-seed updates the resource and re-enables it, and never removes those links.
    ...cimdResources.flatMap(({ identifier, name, accessTokenTtl, scopes, clientIds }) =>
      resource(identifier, name, accessTokenTtl, scopes, clientIds, false)),
  ];
  return [...clientStatements, ...resources].join('\n');
}
