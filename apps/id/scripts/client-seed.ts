import clients from '../clients.json';
import { seedClientId } from '../src/client-policy';
import {
  brainAccessTokenTtl, identityScopes, localDeviceClientIds, localDeviceResources, oauthResourceOptions,
} from '../src/oauth-resources';

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const reviewedClients: Array<(typeof clients)[number] & { jwks?: { keys: unknown[] } }> = clients;

/** Input is a SHA-256 base64url digest, matching the pinned provider's defaultHasher. */
export function clientSeedSQL(cloudSecretHash: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(cloudSecretHash)) throw new Error('Cloud secret hash required');
  const clientStatements = reviewedClients.map(({ refreshRevocationPolicy: _policy, ...client }) => {
    const fields = {
      id: seedClientId(client.clientId),
      ...client,
      // A confidential client remains disabled until its reviewed callback and static public
      // JWKS are in the seed. Keep any existing reviewed JWKS until explicitly provisioned.
      disabled: client.disabled || (client.tokenEndpointAuthMethod === 'private_key_jwt' &&
        (!client.redirectUris.length || !client.jwks?.keys.length)),
      skipConsent: client.skipConsent &&
        ['automagik-desktop', 'automagik-cloud'].includes(client.clientId),
      clientSecret: client.clientId === 'automagik-cloud' ? cloudSecretHash : null,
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
  const resources = localDeviceResources.flatMap(({ identifier, name }) => {
    const resource = sqlString(identifier);
    const scopes = sqlString(JSON.stringify(oauthResourceOptions.scopes));
    return [
      `INSERT INTO "oauthResource" (id, identifier, name, accessTokenTtl, allowedScopes, disabled)
       VALUES (${sqlString(`seed:${identifier}`)}, ${resource}, ${sqlString(name)}, ${brainAccessTokenTtl}, ${scopes}, 0)
       ON CONFLICT(identifier) DO UPDATE SET name = excluded.name, accessTokenTtl = excluded.accessTokenTtl,
         allowedScopes = excluded.allowedScopes, disabled = excluded.disabled;`,
      ...localDeviceClientIds.map(clientId => `INSERT INTO "oauthClientResource" (id, clientId, resourceId)
        VALUES (${sqlString(`seed:${clientId}:${identifier}`)}, ${sqlString(clientId)}, ${resource})
        ON CONFLICT(id) DO NOTHING;`),
    ];
  });
  return [...clientStatements, ...resources].join('\n');
}
