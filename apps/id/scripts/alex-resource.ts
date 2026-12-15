import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCimdClientId } from '../src/cimd';
import {
  alexMcpAccessTokenTtl, alexMcpClientIds, alexMcpResourceId, alexMcpResourceLinkId,
  canonicalAlexMcpResource, validateAlexMcpOwner, validateAlexMcpScopes,
} from '../src/oauth-resources';

const USAGE = 'Usage: bun scripts/alex-resource.ts (--local | --remote)' +
  ' (add <resource> --owner <userId> --scopes <comma-separated> [--client <clientId> | --no-client] [--allow-cimd]' +
  ' | update <resource> --scopes <comma-separated> [--owner <userId>] [--allow-cimd | --no-cimd]' +
  ' | retire <resource> | disable <resource> | unlink <resource> <clientId> | list)' +
  ' [--id-origin <origin>]';
const INVALID_RESOURCE = 'Enter a canonical HTTPS Alex MCP resource ending in /mcp';
const INVALID_SCOPES = 'Enter a non-empty unique list of allowed alex:* scopes';
const INVALID_OWNER = 'Enter a valid Alex MCP owner user ID';
const INVALID_CLIENT = 'Client is not allowed for Alex MCP resources';
const WRANGLER_FAILED = 'Wrangler could not run the Alex MCP resource command';
const INVALID_LIST = 'Invalid Wrangler list output';
const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

function parseOrigin(value: string | undefined): string | null {
  if (!value || !URL.canParse(value)) return null;
  const parsed = new URL(value);
  return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin !== 'null'
    ? parsed.origin : null;
}

function parseScopesCsv(raw: string): string[] | null {
  if (!raw) return null;
  return validateAlexMcpScopes(raw.split(','));
}

function isOwnedAlexResource(identifierSql: string): string {
  return `EXISTS (SELECT 1 FROM "oauthResource" WHERE identifier = ${identifierSql} AND id LIKE 'op:alex:%')`;
}

function jsonArrayContains(column: string, valueSql: string): string {
  return `json_valid(${column}) AND json_type(${column}) = 'array' AND ` +
    `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ${valueSql})`;
}

function verificationTargetsResource(identifierSql: string): string {
  const pathTargets = (path: string) =>
    `(json_type(value, '${path}') = 'array' AND EXISTS (SELECT 1 FROM json_each(value, '${path}') WHERE value = ${identifierSql}))` +
    ` OR json_extract(value, '${path}') = ${identifierSql}`;
  return `json_valid(value) AND json_extract(value, '$.type') = 'authorization_code' AND ` +
    `(${pathTargets('$.resource')} OR ${pathTargets('$.query.resource')})`;
}

function parseFlaggedArgs(tokens: string[]) {
  const positionals: string[] = [];
  const options = new Map<string, string | boolean>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    if (token === '--allow-cimd' || token === '--no-cimd' || token === '--no-client') {
      if (options.has(token)) throw new Error(USAGE);
      options.set(token, true);
      continue;
    }
    if (token === '--owner' || token === '--scopes' || token === '--client') {
      if (options.has(token) || i + 1 >= tokens.length || tokens[i + 1].startsWith('-')) throw new Error(USAGE);
      options.set(token, tokens[++i]);
      continue;
    }
    throw new Error(USAGE);
  }
  return { positionals, options };
}

export function alexResourceCommand(args: string[], env: Record<string, string | undefined> = process.env) {
  let idOriginArg: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--id-origin') {
      if (idOriginArg !== undefined || i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith('-')) {
        throw new Error(USAGE);
      }
      idOriginArg = args[++i];
    } else {
      rest.push(args[i]);
    }
  }
  let idOrigin: string | undefined;
  if (idOriginArg !== undefined) {
    const parsed = parseOrigin(idOriginArg);
    if (!parsed) throw new Error(USAGE);
    idOrigin = parsed;
  } else {
    idOrigin = parseOrigin(env.BETTER_AUTH_URL) ?? undefined;
  }

  const [rawMode, command, ...commandTokens] = rest;
  if (rawMode !== '--local' && rawMode !== '--remote') throw new Error(USAGE);
  const mode: AlexResourceMode = rawMode;

  if (command === 'list') {
    if (commandTokens.length !== 0) throw new Error(USAGE);
    const sql = `SELECT r.id, r.identifier, r.name, r.accessTokenTtl, r.allowedScopes, r.disabled, r.metadata,
      COALESCE(
        (SELECT json_group_array(l.clientId) FROM (
          SELECT clientId FROM "oauthClientResource"
          WHERE resourceId = r.identifier ORDER BY clientId
        ) l),
        '[]'
      ) AS clientIds
      FROM "oauthResource" r
      WHERE r.id LIKE 'op:alex:%'
      ORDER BY r.identifier;`;
    return { mode, command: 'list' as const, sql };
  }

  if (command === 'add') {
    const { positionals, options } = parseFlaggedArgs(commandTokens);
    if (positionals.length !== 1) throw new Error(USAGE);
    if (options.has('--no-cimd')) throw new Error(USAGE);
    if (options.has('--client') && options.has('--no-client')) throw new Error(USAGE);
    if (!options.has('--owner') || !options.has('--scopes')) throw new Error(USAGE);

    const resource = canonicalAlexMcpResource(positionals[0], idOrigin);
    if (!resource) throw new Error(INVALID_RESOURCE);
    const ownerUserId = validateAlexMcpOwner(options.get('--owner'));
    if (!ownerUserId) throw new Error(INVALID_OWNER);
    const scopes = parseScopesCsv(String(options.get('--scopes')));
    if (!scopes) throw new Error(INVALID_SCOPES);

    let clientId: string | null = alexMcpClientIds[0];
    if (options.has('--no-client')) {
      clientId = null;
    } else if (options.has('--client')) {
      clientId = String(options.get('--client'));
      if (!alexMcpClientIds.includes(clientId)) throw new Error(INVALID_CLIENT);
    }
    const allowCimd = options.has('--allow-cimd');

    const id = sqlString(alexMcpResourceId(resource));
    const identifier = sqlString(resource);
    const name = sqlString(`Alex MCP (${new URL(resource).host})`);
    const allowedScopes = sqlString(JSON.stringify(scopes));
    const metadata = sqlString(JSON.stringify({ kind: 'alex-mcp', ownerUserId, allowCimd }));

    const statements = [
      `INSERT INTO "oauthResource" (id, identifier, name, accessTokenTtl, allowedScopes, disabled, metadata)
        VALUES (${id}, ${identifier}, ${name}, ${alexMcpAccessTokenTtl}, ${allowedScopes}, 0, ${metadata})
        ON CONFLICT(identifier) DO UPDATE SET
          name = excluded.name,
          accessTokenTtl = excluded.accessTokenTtl,
          allowedScopes = excluded.allowedScopes,
          disabled = 0,
          metadata = excluded.metadata
        WHERE "oauthResource".id LIKE 'op:alex:%';`,
    ];
    if (clientId !== null) {
      const linkId = sqlString(alexMcpResourceLinkId(clientId, resource));
      statements.push(
        `INSERT INTO "oauthClientResource" (id, clientId, resourceId)
          SELECT ${linkId}, ${sqlString(clientId)}, ${identifier}
          WHERE ${isOwnedAlexResource(identifier)}
          ON CONFLICT(clientId, resourceId) DO NOTHING;`,
      );
    }
    return {
      mode, command: 'add' as const, resource, ownerUserId, scopes, clientId, allowCimd,
      sql: statements.join('\n'),
    };
  }

  if (command === 'update') {
    const { positionals, options } = parseFlaggedArgs(commandTokens);
    if (positionals.length !== 1) throw new Error(USAGE);
    if (options.has('--client') || options.has('--no-client')) throw new Error(USAGE);
    if (options.has('--allow-cimd') && options.has('--no-cimd')) throw new Error(USAGE);
    if (!options.has('--scopes')) throw new Error(USAGE);

    const resource = canonicalAlexMcpResource(positionals[0], idOrigin);
    if (!resource) throw new Error(INVALID_RESOURCE);
    const scopes = parseScopesCsv(String(options.get('--scopes')));
    if (!scopes) throw new Error(INVALID_SCOPES);

    let ownerUserId: string | undefined;
    if (options.has('--owner')) {
      const validated = validateAlexMcpOwner(options.get('--owner'));
      if (!validated) throw new Error(INVALID_OWNER);
      ownerUserId = validated;
    }
    const allowCimd = options.has('--allow-cimd') ? true : options.has('--no-cimd') ? false : undefined;

    const identifier = sqlString(resource);
    const assignments = [`allowedScopes = ${sqlString(JSON.stringify(scopes))}`];
    if (ownerUserId !== undefined || allowCimd !== undefined) {
      const metadataBase = `CASE WHEN json_valid(metadata) AND json_type(metadata) = 'object' THEN metadata ELSE '{}' END`;
      const jsonArgs = [`'$.kind'`, `'alex-mcp'`];
      if (ownerUserId !== undefined) jsonArgs.push(`'$.ownerUserId'`, sqlString(ownerUserId));
      if (allowCimd !== undefined) jsonArgs.push(`'$.allowCimd'`, `json(${allowCimd ? "'true'" : "'false'"})`);
      assignments.push(`metadata = json_set(${metadataBase}, ${jsonArgs.join(', ')})`);
    }
    const statements = [
      `UPDATE "oauthResource" SET ${assignments.join(', ')}
        WHERE identifier = ${identifier} AND id LIKE 'op:alex:%';`,
    ];
    if (allowCimd === false) {
      statements.push(
        `DELETE FROM "oauthClientResource"
          WHERE resourceId = ${identifier} AND id LIKE 'cimd:alex:%'
            AND ${isOwnedAlexResource(identifier)};`,
      );
    }
    return {
      mode, command: 'update' as const, resource, scopes, ownerUserId, allowCimd,
      sql: statements.join('\n'),
    };
  }

  if (command === 'retire' || command === 'disable') {
    if (commandTokens.length !== 1 || commandTokens[0].startsWith('--')) throw new Error(USAGE);
    const resource = canonicalAlexMcpResource(commandTokens[0], idOrigin);
    if (!resource) throw new Error(INVALID_RESOURCE);
    const identifier = sqlString(resource);
    const owned = isOwnedAlexResource(identifier);
    const sql = [
      `UPDATE "oauthResource" SET disabled = 1
        WHERE identifier = ${identifier} AND id LIKE 'op:alex:%';`,
      `DELETE FROM "oauthClientResource"
        WHERE resourceId = ${identifier} AND ${owned};`,
      `UPDATE "oauthAccessToken" SET revoked = ${DB_NOW}
        WHERE revoked IS NULL AND ${owned} AND ${jsonArrayContains('resources', identifier)};`,
      `UPDATE "oauthRefreshToken" SET revoked = ${DB_NOW}
        WHERE revoked IS NULL AND ${owned} AND ${jsonArrayContains('resources', identifier)};`,
      `DELETE FROM "deviceCode"
        WHERE status IN ('pending', 'approved') AND ${owned} AND ${jsonArrayContains('resources', identifier)};`,
      `DELETE FROM "verification"
        WHERE ${owned} AND ${verificationTargetsResource(identifier)};`,
    ].join('\n');
    return { mode, command: 'retire' as const, resource, sql };
  }

  if (command === 'unlink') {
    if (commandTokens.length !== 2 || commandTokens.some(token => token.startsWith('--'))) throw new Error(USAGE);
    const resource = canonicalAlexMcpResource(commandTokens[0], idOrigin);
    if (!resource) throw new Error(INVALID_RESOURCE);
    const clientId = commandTokens[1];
    if (!alexMcpClientIds.includes(clientId) && parseCimdClientId(clientId, idOrigin) !== clientId) {
      throw new Error(INVALID_CLIENT);
    }
    const identifier = sqlString(resource);
    const sql = `DELETE FROM "oauthClientResource"
      WHERE resourceId = ${identifier} AND clientId = ${sqlString(clientId)}
        AND (id LIKE 'op:alex:%' OR id LIKE 'cimd:alex:%')
        AND ${isOwnedAlexResource(identifier)};`;
    return { mode, command: 'unlink' as const, resource, clientId, sql };
  }

  throw new Error(USAGE);
}

export type AlexResourceMode = '--local' | '--remote';
export type AlexResourceAction = 'add' | 'update' | 'retire' | 'unlink' | 'list';
export type AlexResourceRow = {
  id: string;
  identifier: string;
  name: string;
  accessTokenTtl: number;
  allowedScopes: string;
  disabled: number;
  metadata: string | null;
  clientIds: string;
};

export function wranglerExecArgs(
  mode: AlexResourceMode,
  command: AlexResourceAction,
  sql: string,
  filePath?: string,
): string[] {
  const base = ['x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
    '--config', 'wrangler.local.toml', '--json'];
  if (command === 'list') return [...base, '--command', sql];
  if (!filePath) throw new Error('Alex MCP resource command requires a SQL file');
  return [...base, '--file', filePath];
}

function isAlexResourceRow(value: unknown): value is AlexResourceRow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && row.id.startsWith('op:alex:') &&
    typeof row.identifier === 'string' &&
    typeof row.name === 'string' &&
    typeof row.accessTokenTtl === 'number' && Number.isFinite(row.accessTokenTtl) &&
    typeof row.allowedScopes === 'string' &&
    typeof row.disabled === 'number' && (row.disabled === 0 || row.disabled === 1) &&
    (row.metadata === null || typeof row.metadata === 'string') &&
    typeof row.clientIds === 'string';
}

export function parseAlexResourceList(stdout: string): AlexResourceRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(INVALID_LIST);
  }
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0] || typeof parsed[0] !== 'object') {
    throw new Error(INVALID_LIST);
  }
  const results = (parsed[0] as { results?: unknown }).results;
  if (!Array.isArray(results) || !results.every(isAlexResourceRow)) {
    throw new Error(INVALID_LIST);
  }
  return results;
}

async function main(args: string[]) {
  const { mode, command, sql } = alexResourceCommand(args, process.env);
  await mkdir('.wrangler', { recursive: true });
  const directory = await mkdtemp('.wrangler/alex-resource-');
  try {
    let file: string | undefined;
    if (command !== 'list') {
      file = join(directory, 'alex-resource.sql');
      await writeFile(file, sql, { mode: 0o600 });
    }
    const log = join(directory, process.platform === 'win32' ? 'NUL.log' : 'wrangler.log');
    if (process.platform !== 'win32') await symlink(devNull, log);
    const result = spawnSync('bun', wranglerExecArgs(mode, command, sql, file), {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, WRANGLER_LOG_PATH: log },
    });
    if (result.status !== 0) throw new Error(WRANGLER_FAILED);
    if (command === 'list') {
      const results = parseAlexResourceList(result.stdout);
      process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    } else {
      process.stdout.write('Alex MCP resource command applied\n');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => {
    const message = error instanceof SyntaxError ? INVALID_LIST : error.message;
    // A database or filesystem error can carry command data. Print only our own messages.
    const safe = [
      USAGE, INVALID_RESOURCE, INVALID_SCOPES, INVALID_OWNER, INVALID_CLIENT, WRANGLER_FAILED, INVALID_LIST,
    ];
    const output = safe.includes(message) ? message : 'Alex MCP resource command failed';
    process.stderr.write(output + '\n');
    process.exitCode = 1;
  });
}
