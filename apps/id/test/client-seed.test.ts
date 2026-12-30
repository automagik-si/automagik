import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  clientEnvKey, clientSeedSQL, parseClientSeedEnv, readOwnerSecretFile, type ClientSeedOverrides,
} from '../scripts/client-seed';
import { alexMcpScopes, identityScopes, omniConnectScopes } from '../src/oauth-resources';

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const cloudHash = hash(randomBytes(32).toString('base64url'));
const otherHash = hash(randomBytes(32).toString('base64url'));
const callback = 'https://app.example.com/v1/oidc/callback';
const adminCallback = 'https://admin.example.com/admin/oidc/callback';
const workitDelete = `DELETE FROM "oauthClientResource" WHERE resourceId = 'https://workit.automagik.si' ` +
  `AND clientId NOT IN ('workit-cli', 'workit-mcp');`;
const workitScopeList = '["openid","profile","offline_access","workit:read","workit:write"]';

test('seed environment parses reviewed client keys, callbacks, auth methods, digests and enable flags', () => {
  expect(clientEnvKey('automagik-cloud')).toBe('AUTOMAGIK_CLOUD');
  expect(clientEnvKey('llm-gateway')).toBe('LLM_GATEWAY');
  expect(clientEnvKey('realism-bench')).toBe('REALISM_BENCH');
  expect(clientEnvKey('workit-mcp')).toBe('WORKIT_MCP');
  const directory = mkdtempSync(join(tmpdir(), 'id-secrets-'));
  try {
    const cloudFile = join(directory, 'cloud');
    const otherFile = join(directory, 'client');
    const cloud = randomBytes(32).toString('base64url');
    const other = randomBytes(32).toString('base64url');
    writeFileSync(cloudFile, cloud, { mode: 0o600 });
    writeFileSync(otherFile, other, { mode: 0o600 });
    const result = parseClientSeedEnv({
      ID_CLIENT_REDIRECT_URIS_AUTOMAGIK_CLOUD: callback + ', \n' + adminCallback,
      ID_CLIENT_AUTH_METHOD_AUTOMAGIK_CLOUD: 'client_secret_post',
      ID_CLIENT_SECRET_FILE_AUTOMAGIK_CLOUD: cloudFile,
      ID_CLIENT_ENABLED_AUTOMAGIK_CLOUD: 'false',
      ID_CLIENT_REDIRECT_URIS_ARCA: callback + '\n' + adminCallback,
      ID_CLIENT_SECRET_FILE_ARCA: otherFile,
      ID_CLIENT_ENABLED_ARCA: 'true',
      ID_CLIENT_ENABLED_OMNI: '',
      ID_CLIENT_REDIRECT_URIS_LLM_GATEWAY: callback,
      ID_CLIENT_AUTH_METHOD_LLM_GATEWAY: 'client_secret_post',
      ID_CLIENT_SECRET_FILE_LLM_GATEWAY: otherFile,
      ID_CLIENT_ENABLED_LLM_GATEWAY: 'true',
    }, readOwnerSecretFile);
    expect(result).toEqual({
      cloudSecretHash: hash(cloud),
      overrides: {
        'automagik-cloud': {
          redirectUris: [callback, adminCallback], tokenEndpointAuthMethod: 'client_secret_post',
          secretHash: hash(cloud), disabled: true,
        },
        arca: { redirectUris: [callback, adminCallback], secretHash: hash(other), disabled: false },
        'llm-gateway': {
          redirectUris: [callback], tokenEndpointAuthMethod: 'client_secret_post',
          secretHash: hash(other), disabled: false,
        },
      },
    });
    const sql = clientSeedSQL(result.cloudSecretHash!, result.overrides);
    expect(sql).toContain(
      `VALUES ('seed:llm-gateway', 'llm-gateway', 'Automagik LLM Gateway', 'web', ` +
      `'client_secret_post', '["${callback}"]', 0, 0, '${hash(other)}'`,
    );
    expect(sql).not.toContain(cloud);
    expect(sql).not.toContain(other);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('seed SQL leaves the unconfigured LLM gateway disabled and requires consent', () => {
  expect(clientSeedSQL(cloudHash)).toContain(
    `VALUES ('seed:llm-gateway', 'llm-gateway', 'Automagik LLM Gateway', 'web', ` +
    `'client_secret_basic', '[]', 0, 1, NULL`,
  );
});

test.each([
  { ID_CLIENT_REDIRECT_URIS_LLM_GATEWAY: callback },
  { ID_CLIENT_SECRET_FILE_LLM_GATEWAY: 'secret-file' },
])('seed SQL refuses to enable the LLM gateway with only %j', env => {
  const { overrides } = parseClientSeedEnv({
    ...env, ID_CLIENT_ENABLED_LLM_GATEWAY: 'true',
  }, () => otherHash);
  expect(() => clientSeedSQL(cloudHash, overrides))
    .toThrow('Enabling llm-gateway requires callbacks and a secret hash');
});

test('realism-bench seed uses the owner secret file and keeps the reviewed scopes and grants', () => {
  const directory = mkdtempSync(join(tmpdir(), 'id-realism-bench-'));
  try {
    const file = join(directory, 'secret');
    const secret = randomBytes(32).toString('base64url');
    writeFileSync(file, secret, { mode: 0o600 });
    const { overrides } = parseClientSeedEnv({
      ID_CLIENT_REDIRECT_URIS_REALISM_BENCH: callback,
      ID_CLIENT_SECRET_FILE_REALISM_BENCH: file,
      ID_CLIENT_ENABLED_REALISM_BENCH: 'true',
    }, readOwnerSecretFile);
    const sql = clientSeedSQL(cloudHash, overrides);
    expect(sql).toContain(
      'INSERT INTO "oauthClient" ("id", "clientId", "name", "applicationType", "tokenEndpointAuthMethod", ' +
      '"redirectUris", "scopes", "grantTypes", "skipConsent", "disabled", "clientSecret", ' +
      '"requirePKCE", "enableEndSession", "responseTypes") ' +
      `VALUES ('seed:realism-bench', 'realism-bench', 'Realism Bench', 'web', 'client_secret_basic', ` +
      `'["${callback}"]', '["openid"]', '["authorization_code"]', 0, 0, '${hash(secret)}', 1, 1, '["code"]')`,
    );
    expect(sql).not.toContain(secret);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('seed SQL leaves unconfigured realism-bench disabled and requires consent', () => {
  expect(clientSeedSQL(cloudHash)).toContain(
    `VALUES ('seed:realism-bench', 'realism-bench', 'Realism Bench', 'web', 'client_secret_basic', ` +
    `'[]', '["openid"]', '["authorization_code"]', 0, 1, NULL, 1, 1, '["code"]')`,
  );
});

test('seed SQL installs Alex CLI as a public PKCE client with consent, and links it to the LLM gateway only', () => {
  const sql = clientSeedSQL(cloudHash);
  const alexScopes = JSON.stringify([...identityScopes, ...omniConnectScopes, ...alexMcpScopes]);
  expect(sql).toContain(
    `VALUES ('seed:alex-cli', 'alex-cli', 'Alex CLI', 'native', 'none', '["http://127.0.0.1:49152/callback"]', ` +
    `'${alexScopes}', ` +
    `'["authorization_code","urn:ietf:params:oauth:grant-type:device_code","refresh_token"]', 0, 0, NULL, 1, 1, '["code"]')`,
  );
  expect(sql).toContain(`VALUES ('seed:https://llm.automagik.si', 'https://llm.automagik.si', 'Automagik LLM Gateway', 300, ` +
    `'["openid","profile","offline_access","llm:inference","llm:usage:read"]', 0)`);
  expect(sql.match(/INSERT INTO "oauthClientResource"[^;]*'https:\/\/llm\.automagik\.si'\)/g)?.map(link => link.match(/'seed:([^:]+):/)?.[1]))
    .toEqual(['alex-cli', 'automagik-desktop-alex', 'omni-device']);
  // A link is its (clientId, resourceId) pair: one already there under another row id is kept, not an error,
  // and a missing one is written under a fresh row id when another row holds its seed id.
  const links = sql.match(/INSERT INTO "oauthClientResource"[^;]*;/g) ?? [];
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) {
    const id = link.match(/'seed:[^']*'/)![0];
    expect(link.replace(/\s+/g, ' ')).toContain(
      `VALUES (CASE WHEN EXISTS (SELECT 1 FROM "oauthClientResource" WHERE id = ${id}) ` +
      `THEN ${id} || ':' || lower(hex(randomblob(8))) ELSE ${id} END, `);
    expect(link).toMatch(/ON CONFLICT\(clientId, resourceId\) DO NOTHING;$/);
  }
  // A re-seed removes any other client's link to a managed resource (the gateway, Workit), whoever
  // added it, before the reviewed links are written; Brain's stay as they are.
  const gatewayDelete =
    `DELETE FROM "oauthClientResource" WHERE resourceId = 'https://llm.automagik.si' ` +
    `AND clientId NOT IN ('alex-cli', 'automagik-desktop-alex', 'omni-device');`;
  expect(sql.match(/DELETE FROM "oauthClientResource"[^;]*;/g)?.map(statement => statement.replace(/\s+/g, ' ')))
    .toEqual([gatewayDelete, workitDelete]);
  const statements = sql.split(';').map(statement => statement.replace(/\s+/g, ' ').trim());
  const alexGateway = statements.findIndex(statement => statement.startsWith('INSERT INTO "oauthClientResource"') &&
    statement.endsWith(`'alex-cli', 'https://llm.automagik.si') ON CONFLICT(clientId, resourceId) DO NOTHING`));
  expect(alexGateway).toBeGreaterThan(-1);
  expect(statements.indexOf(gatewayDelete.slice(0, -1))).toBe(alexGateway - 1);
  // Its row cannot be overridden from the seed environment: it is a public native client.
  expect(() => parseClientSeedEnv({ ID_CLIENT_ENABLED_ALEX_CLI: 'false' }, () => otherHash))
    .toThrow('secret-based confidential web clients');
});

test('seed SQL installs Workit CLI as a public PKCE client with consent, and the Workit resource for the Workit clients only', () => {
  const sql = clientSeedSQL(cloudHash);
  expect(sql).toContain(
    `VALUES ('seed:workit-cli', 'workit-cli', 'Workit CLI', 'native', 'none', '["http://127.0.0.1:49152/callback"]', ` +
    `'${workitScopeList}', ` +
    `'["authorization_code","urn:ietf:params:oauth:grant-type:device_code","refresh_token"]', 0, 0, NULL, 1, 1, '["code"]')`,
  );
  expect(sql).toContain(`VALUES ('seed:https://workit.automagik.si', 'https://workit.automagik.si', 'Workit MCP', 300, ` +
    `'${workitScopeList}', 0)`);
  // The Brain resources, the gateway and Omni Cloud MCP allow no Workit scope.
  const resources = sql.match(/INSERT INTO "oauthResource"[^;]*;/g) ?? [];
  expect(resources).toHaveLength(5);
  expect(resources.filter(statement => statement.includes('workit:'))).toHaveLength(1);
  // Omni Cloud MCP is seeded without clients and is not exclusive: CIMD clients' links survive a re-seed.
  expect(resources.filter(statement => statement.includes("'https://omni.automagik.si/mcp'"))).toHaveLength(1);
  expect(sql).not.toMatch(/DELETE FROM "oauthClientResource" WHERE resourceId = 'https:\/\/omni\.automagik\.si\/mcp'/);
  expect(sql).not.toMatch(/INSERT INTO "oauthClientResource"[^;]*'https:\/\/omni\.automagik\.si\/mcp'\)/);
  const statements = sql.split(';').map(statement => statement.replace(/\s+/g, ' ').trim());
  const link = (clientId: string) => statements.findIndex(statement => statement.startsWith('INSERT INTO "oauthClientResource"') &&
    statement.endsWith(`'${clientId}', 'https://workit.automagik.si') ON CONFLICT(clientId, resourceId) DO NOTHING`));
  // Exclusive: the stray links go first, then the two reviewed links, and no other client is linked.
  const cleared = statements.indexOf(workitDelete.slice(0, -1));
  expect(cleared).toBeGreaterThan(-1);
  expect([link('workit-cli'), link('workit-mcp')]).toEqual([cleared + 1, cleared + 2]);
  expect(sql.match(/INSERT INTO "oauthClientResource"[^;]*'https:\/\/workit\.automagik\.si'\)/g)
    ?.map(statement => statement.match(/'seed:([^:]+):/)?.[1])).toEqual(['workit-cli', 'workit-mcp']);
  // Its row cannot be overridden from the seed environment: it is a public native client.
  for (const variable of ['ID_CLIENT_ENABLED_WORKIT_CLI', 'ID_CLIENT_REDIRECT_URIS_WORKIT_CLI', 'ID_CLIENT_SECRET_FILE_WORKIT_CLI']) {
    expect(() => parseClientSeedEnv({ [variable]: variable.includes('ENABLED') ? 'false' : callback }, () => otherHash), variable)
      .toThrow('secret-based confidential web clients');
  }
  expect(() => clientSeedSQL(cloudHash, { 'workit-cli': { disabled: true } })).toThrow('secret-based confidential web clients');
});

test('seed SQL leaves unconfigured Workit MCP disabled, requires consent, and still links it to Workit', () => {
  const sql = clientSeedSQL(cloudHash);
  expect(sql).toContain(
    `VALUES ('seed:workit-mcp', 'workit-mcp', 'Workit MCP', 'web', 'client_secret_basic', ` +
    `'[]', '${workitScopeList}', '["authorization_code","refresh_token"]', 0, 1, NULL, 1, 1, '["code"]')`,
  );
  expect(sql.replace(/\s+/g, ' ')).toContain(workitDelete);
});

test('Workit MCP seed uses the owner secret file and its WORKIT_MCP environment overrides', () => {
  const directory = mkdtempSync(join(tmpdir(), 'id-workit-mcp-'));
  try {
    const file = join(directory, 'secret');
    const secret = randomBytes(32).toString('base64url');
    writeFileSync(file, secret, { mode: 0o600 });
    const { overrides } = parseClientSeedEnv({
      ID_CLIENT_REDIRECT_URIS_WORKIT_MCP: callback + ',' + adminCallback,
      ID_CLIENT_SECRET_FILE_WORKIT_MCP: file,
      ID_CLIENT_ENABLED_WORKIT_MCP: 'true',
    }, readOwnerSecretFile);
    expect(overrides).toEqual({
      'workit-mcp': { redirectUris: [callback, adminCallback], secretHash: hash(secret), disabled: false },
    });
    const sql = clientSeedSQL(cloudHash, overrides);
    expect(sql).toContain(
      'INSERT INTO "oauthClient" ("id", "clientId", "name", "applicationType", "tokenEndpointAuthMethod", ' +
      '"redirectUris", "scopes", "grantTypes", "skipConsent", "disabled", "clientSecret", ' +
      '"requirePKCE", "enableEndSession", "responseTypes") ' +
      `VALUES ('seed:workit-mcp', 'workit-mcp', 'Workit MCP', 'web', 'client_secret_basic', ` +
      `'["${callback}","${adminCallback}"]', '${workitScopeList}', '["authorization_code","refresh_token"]', ` +
      `0, 0, '${hash(secret)}', 1, 1, '["code"]')`,
    );
    expect(sql).not.toContain(secret);
    // Callbacks and a secret enable it without the flag; the flag alone can keep it off.
    expect(clientSeedSQL(cloudHash, { 'workit-mcp': { redirectUris: [callback], secretHash: otherHash } }))
      .toContain(`'["${callback}"]', '${workitScopeList}', '["authorization_code","refresh_token"]', 0, 0, '${otherHash}'`);
    const off = parseClientSeedEnv({
      ID_CLIENT_REDIRECT_URIS_WORKIT_MCP: callback, ID_CLIENT_SECRET_FILE_WORKIT_MCP: file, ID_CLIENT_ENABLED_WORKIT_MCP: 'false',
    }, readOwnerSecretFile).overrides;
    expect(clientSeedSQL(cloudHash, off))
      .toContain(`'["${callback}"]', '${workitScopeList}', '["authorization_code","refresh_token"]', 0, 1, '${hash(secret)}'`);
    // The Workit links do not depend on the overrides.
    expect(sql.match(/INSERT INTO "oauthClientResource"[^;]*'https:\/\/workit\.automagik\.si'\)/g)).toHaveLength(2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  { ID_CLIENT_REDIRECT_URIS_WORKIT_MCP: callback },
  { ID_CLIENT_SECRET_FILE_WORKIT_MCP: 'secret-file' },
])('seed SQL refuses to enable Workit MCP with only %j', env => {
  const { overrides } = parseClientSeedEnv({
    ...env, ID_CLIENT_ENABLED_WORKIT_MCP: 'true',
  }, () => otherHash);
  expect(() => clientSeedSQL(cloudHash, overrides))
    .toThrow('Enabling workit-mcp requires callbacks and a secret hash');
});

test.each([
  ['http://workit.example.com/oauth/callback', 'Invalid redirect URI'],
  ['http://127.0.0.1:49152/callback', 'Invalid redirect URI'],
  ['http://localhost/callback', 'Invalid redirect URI'],
  ['https://workit.example.com/oauth/callback#fragment', 'Invalid redirect URI'],
  ['https://user:password@workit.example.com/oauth/callback', 'Invalid redirect URI'],
  ['/oauth/callback', 'Invalid redirect URI'],
  [' ', 'At least one redirect URI'],
  [callback + ',' + callback, 'Duplicate redirect URI'],
])('Workit MCP accepts only unique HTTPS callbacks, not %j', (uris, error) => {
  expect(() => parseClientSeedEnv({ ID_CLIENT_REDIRECT_URIS_WORKIT_MCP: uris }, () => otherHash)).toThrow(error);
  const redirectUris = uris.split(',').map(uri => uri.trim()).filter(Boolean);
  expect(() => clientSeedSQL(cloudHash, { 'workit-mcp': { redirectUris, secretHash: otherHash } })).toThrow(error);
});

test.each([
  { ID_CLIENT_REDIRECT_URIS_REALISM_BENCH: callback },
  { ID_CLIENT_SECRET_FILE_REALISM_BENCH: 'secret-file' },
])('seed SQL refuses to enable realism-bench with only %j', env => {
  const { overrides } = parseClientSeedEnv({
    ...env, ID_CLIENT_ENABLED_REALISM_BENCH: 'true',
  }, () => otherHash);
  expect(() => clientSeedSQL(cloudHash, overrides))
    .toThrow('Enabling realism-bench requires callbacks and a secret hash');
});

test.each([
  ['ID_CLIENT_ENABLED_UNREVIEWED', '', 'Unknown client'],
  ['ID_CLIENT_SECRET_FILE_UNREVIEWED', '', 'Unknown client'],
  ['ID_CLIENT_AUTH_METHOD_UNREVIEWED', '', 'Unknown client'],
  ['ID_CLIENT_REDIRECT_URIS_UNREVIEWED', '', 'Unknown client'],
  ['ID_CLIENT_ENABLED_ARCA', 'yes', 'Invalid enabled value'],
  ['ID_CLIENT_AUTH_METHOD_ARCA', 'none', 'Invalid token endpoint auth method'],
  ['ID_CLIENT_AUTH_METHOD_AUTOMAGIK_DESKTOP', 'client_secret_basic', 'secret-based confidential web clients'],
  ['ID_CLIENT_REDIRECT_URIS_AUTOMAGIK_DESKTOP', callback, 'secret-based confidential web clients'],
  ['ID_CLIENT_ENABLED_BRAIN_CLI', 'true', 'secret-based confidential web clients'],
  ['ID_CLIENT_ENABLED_BRAIN_DEVICE', 'true', 'secret-based confidential web clients'],
  ['ID_CLIENT_ENABLED_BRAIN', 'true', 'secret-based confidential web clients'],
  ['ID_CLIENT_ENABLED_WORKIT_CLI', 'true', 'secret-based confidential web clients'],
  ['ID_CLIENT_AUTH_METHOD_WORKIT_MCP', 'none', 'Invalid token endpoint auth method'],
  ['ID_CLIENT_AUTH_METHOD_WORKIT_MCP', 'private_key_jwt', 'Invalid token endpoint auth method'],
  ['ID_CLIENT_ENABLED_WORKIT_MCP', 'yes', 'Invalid enabled value'],
  ['ID_CLIENT_SECRET_FILE_BRAIN', 'unused', 'secret-based confidential web clients'],
  ['ID_CLIENT_REDIRECT_URIS_ARCA', ' ', 'At least one redirect URI'],
  ['ID_CLIENT_REDIRECT_URIS_ARCA', 'http://app.example.com/v1/oidc/callback', 'Invalid redirect URI'],
])('seed environment rejects %s with value %j', (variable, value, error) => {
  expect(() => parseClientSeedEnv({ [variable]: value }, readOwnerSecretFile)).toThrow(error);
});

test('secret files require owner-only modes and refuse symlinks, oversized and short content', () => {
  const directory = mkdtempSync(join(tmpdir(), 'id-secret-file-'));
  try {
    const file = join(directory, 'secret');
    const link = join(directory, 'link');
    const secret = randomBytes(32).toString('base64url');
    writeFileSync(file, ' \n' + secret + '\r\n', { mode: 0o600 });
    expect(readOwnerSecretFile(file)).toBe(hash(secret));
    chmodSync(file, 0o400);
    expect(readOwnerSecretFile(file)).toBe(hash(secret));
    symlinkSync(file, link);
    expect(() => readOwnerSecretFile(link)).toThrow('regular file');
    expect(() => readOwnerSecretFile(directory)).toThrow('regular file');
    chmodSync(file, 0o644);
    expect(() => readOwnerSecretFile(file)).toThrow('mode 0400 or 0600');
    chmodSync(file, 0o640);
    expect(() => readOwnerSecretFile(file)).toThrow('mode 0400 or 0600');
    chmodSync(file, 0o600);
    writeFileSync(file, 'a'.repeat(5000));
    expect(() => readOwnerSecretFile(file)).toThrow('owner-readable regular file');
    const short = randomBytes(12).toString('base64url');
    writeFileSync(file, short);
    expect(() => readOwnerSecretFile(file)).toThrow(/^Client secret must be at least 32 characters$/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each<[ClientSeedOverrides, string]>([
  [{ unreviewed: { disabled: true } }, 'Unknown client'],
  [{ arca: { secretHash: 'short' } }, 'Invalid client secret hash'],
  [{ 'automagik-desktop': { secretHash: otherHash } }, 'secret-based confidential web clients'],
  [{ 'automagik-desktop': { redirectUris: [callback] } }, 'secret-based confidential web clients'],
  [{ brain: { secretHash: otherHash } }, 'secret-based confidential web clients'],
  [{ brain: { disabled: false } }, 'secret-based confidential web clients'],
  [{ 'brain-cli': { disabled: false } }, 'secret-based confidential web clients'],
  [{ 'automagik-desktop': { tokenEndpointAuthMethod: 'client_secret_post' } }, 'secret-based confidential web clients'],
  [{ brain: { tokenEndpointAuthMethod: 'client_secret_basic' } }, 'secret-based confidential web clients'],
  [{ arca: { disabled: false, redirectUris: [callback] } }, 'requires callbacks and a secret hash'],
  [{ arca: { disabled: false, secretHash: otherHash } }, 'requires callbacks and a secret hash'],
])('seed SQL rejects an invalid client override %#', (overrides, error) => {
  expect(() => clientSeedSQL(cloudHash, overrides)).toThrow(error);
});

test.each([
  'http://app.example.com/v1/oidc/callback',
  'http://127.0.0.1/callback',
  'https://app.example.com/v1/oidc/callback#fragment',
  'https://app.example.com/v1/oidc/callback#',
  'https://user:password@app.example.com/v1/oidc/callback',
  'https://@app.example.com/v1/oidc/callback',
  '/v1/oidc/callback',
])('web client rejects redirect URI %s', uri => {
  expect(() => clientSeedSQL(cloudHash, { arca: { redirectUris: [uri] } })).toThrow('Invalid redirect URI');
});

test('redirect overrides require a non-empty, unique list of HTTPS URIs', () => {
  expect(() => clientSeedSQL(cloudHash, { arca: { redirectUris: [] } })).toThrow('At least one redirect URI');
  expect(() => clientSeedSQL(cloudHash, { arca: { redirectUris: [callback, callback] } }))
    .toThrow('Duplicate redirect URI');
  expect(clientSeedSQL(cloudHash, {
    arca: { redirectUris: [callback, adminCallback], secretHash: otherHash },
  })).toContain(adminCallback);
});
