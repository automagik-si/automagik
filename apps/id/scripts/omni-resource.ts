import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalOmniOrigin, identityScopes, omniAccessTokenTtl, omniConnectClientIds,
  omniConnectScopes, omniResourceId, omniResourceLinkId,
} from '../src/oauth-resources';

const USAGE = 'Usage: bun scripts/omni-resource.ts (--local | --remote)' +
  ' (add <origin> [--client <clientId>] | disable <origin> | unlink <origin> <clientId> | list)';
const INVALID_ORIGIN = 'Enter a canonical HTTPS Omni origin';
const INVALID_CLIENT = 'Client is not allowed for Omni resources';
const WRANGLER_FAILED = 'Wrangler could not run the Omni resource command';
const INVALID_LIST = 'Invalid Wrangler list output';

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function omniResourceCommand(args: string[]) {
  const [mode, command, input] = args;
  if (mode !== '--local' && mode !== '--remote') throw new Error(USAGE);
  if (command === 'list' && args.length === 2) {
    const sql = `SELECT r.id, r.identifier, r.name, r.accessTokenTtl, r.allowedScopes, r.disabled,
      COALESCE(
        (SELECT json_group_array(l.clientId) FROM (
          SELECT clientId FROM "oauthClientResource"
          WHERE resourceId = r.identifier ORDER BY clientId
        ) l),
        '[]'
      ) AS clientIds
      FROM "oauthResource" r
      WHERE r.id LIKE 'op:omni:%'
      ORDER BY r.identifier;`;
    return { mode, command, sql };
  }
  if (command === 'add') {
    if (args.length !== 3 && !(args.length === 5 && args[3] === '--client')) throw new Error(USAGE);
    const origin = canonicalOmniOrigin(input);
    if (!origin) throw new Error(INVALID_ORIGIN);
    const clientId = args.length === 5 ? args[4] : omniConnectClientIds[0];
    if (!omniConnectClientIds.includes(clientId)) throw new Error(INVALID_CLIENT);
    const id = sqlString(omniResourceId(origin));
    const identifier = sqlString(origin);
    const name = sqlString(`Omni (${new URL(origin).host})`);
    const allowedScopes = sqlString(JSON.stringify([...identityScopes, ...omniConnectScopes]));
    const linkId = sqlString(omniResourceLinkId(clientId, origin));
    const client = sqlString(clientId);
    const sql = [
      `INSERT INTO "oauthResource" (id, identifier, name, accessTokenTtl, allowedScopes, disabled)
        VALUES (${id}, ${identifier}, ${name}, ${omniAccessTokenTtl}, ${allowedScopes}, 0)
        ON CONFLICT(identifier) DO UPDATE SET
          name = excluded.name,
          accessTokenTtl = excluded.accessTokenTtl,
          allowedScopes = excluded.allowedScopes,
          disabled = 0
        WHERE "oauthResource".id LIKE 'op:omni:%';`,
      `INSERT INTO "oauthClientResource" (id, clientId, resourceId)
        SELECT ${linkId}, ${client}, ${identifier}
        WHERE EXISTS (
          SELECT 1 FROM "oauthResource"
          WHERE identifier = ${identifier} AND id LIKE 'op:omni:%'
        )
        ON CONFLICT(clientId, resourceId) DO NOTHING;`,
    ].join('\n');
    return { mode, command, origin, clientId, sql };
  }
  if (command === 'disable' && args.length === 3) {
    const origin = canonicalOmniOrigin(input);
    if (!origin) throw new Error(INVALID_ORIGIN);
    const sql = `UPDATE "oauthResource" SET disabled = 1` +
      ` WHERE identifier = ${sqlString(origin)} AND id LIKE 'op:omni:%';`;
    return { mode, command, origin, sql };
  }
  if (command === 'unlink' && args.length === 4) {
    const origin = canonicalOmniOrigin(input);
    if (!origin) throw new Error(INVALID_ORIGIN);
    const clientId = args[3];
    if (!omniConnectClientIds.includes(clientId)) throw new Error(INVALID_CLIENT);
    const sql = `DELETE FROM "oauthClientResource"` +
      ` WHERE resourceId = ${sqlString(origin)} AND clientId = ${sqlString(clientId)}` +
      ` AND id LIKE 'op:omni:%';`;
    return { mode, command, origin, clientId, sql };
  }
  throw new Error(USAGE);
}

async function main(args: string[]) {
  const { mode, command, sql } = omniResourceCommand(args);
  await mkdir('.wrangler', { recursive: true });
  const directory = await mkdtemp('.wrangler/omni-resource-');
  try {
    const file = join(directory, 'omni-resource.sql');
    await writeFile(file, sql, { mode: 0o600 });
    const log = join(directory, process.platform === 'win32' ? 'NUL.log' : 'wrangler.log');
    if (process.platform !== 'win32') await symlink(devNull, log);
    const result = spawnSync('bun', ['x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
      '--config', 'wrangler.local.toml', '--json', '--file', file], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, WRANGLER_LOG_PATH: log },
    });
    if (result.status !== 0) throw new Error(WRANGLER_FAILED);
    if (command === 'list') {
      const [{ results }] = JSON.parse(result.stdout);
      if (!Array.isArray(results)) throw new Error(INVALID_LIST);
      process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    } else {
      process.stdout.write('Omni resource command applied\n');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => {
    const message = error instanceof SyntaxError ? INVALID_LIST : error.message;
    // A database or filesystem error can carry command data. Print only our own messages.
    const safe = [USAGE, INVALID_ORIGIN, INVALID_CLIENT, WRANGLER_FAILED, INVALID_LIST];
    const output = safe.includes(message) ? message : 'Omni resource command failed';
    process.stderr.write(output + '\n');
    process.exitCode = 1;
  });
}
