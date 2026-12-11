import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair } from 'jose';
import { unstable_readConfig as readConfig } from 'wrangler';
import { httpsUrl, isRecord, validWorkloadIssuer, workloadAllowlists, workloadIssuerKeys } from '../src/workload-registry';

const CONFIG = 'wrangler.local.toml';
const USAGE = 'Usage: bun scripts/workload-issuer.ts (keygen --out <file> |' +
  ' (--local | --remote) (add <registry.json> | list | enable <issuer> | disable <issuer>))';
const sqlString = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const now = 'unixepoch() * 1000';
const flags = ['allowWag', 'allowIdJag', 'allowWifRs256'] as const;
const fields = new Set(['issuer', 'jwks', 'allowedTenants', 'allowedResources',
  'allowedWifAudiences', 'allowedScopes', ...flags]);

export async function workloadIssuerSql(command: string, input?: unknown, origin?: string): Promise<string> {
  if (command === 'list' && input === undefined) {
    return 'SELECT issuer, enabled, allowWag, allowIdJag, allowWifRs256, createdAt, updatedAt' +
      ' FROM workload_issuer ORDER BY issuer;';
  }
  if (command === 'enable' || command === 'disable') {
    if (!validWorkloadIssuer(input)) throw new Error('Invalid workload issuer URL');
    return `UPDATE workload_issuer SET enabled = ${Number(command === 'enable')}, updatedAt = ${now}
      WHERE issuer = ${sqlString(input)};`;
  }
  if (command !== 'add') throw new Error(USAGE);
  if (!isRecord(input) || Object.keys(input).some(key => !fields.has(key))) throw new Error('Invalid issuer definition');
  if (!validWorkloadIssuer(input.issuer)) throw new Error('Invalid workload issuer URL');
  if (!origin) throw new Error('Configure the HTTPS ID origin before adding an issuer');
  if (flags.some(flag => input[flag] !== undefined && typeof input[flag] !== 'boolean')) {
    throw new Error('Workload grant flags must be booleans');
  }

  const keys = await workloadIssuerKeys(input.jwks);
  const allowed = workloadAllowlists({
    tenants: input.allowedTenants, resources: input.allowedResources,
    wifAudiences: input.allowedWifAudiences === undefined ? [] : input.allowedWifAudiences,
    scopes: input.allowedScopes === undefined ? [] : input.allowedScopes,
  }, origin);
  const [wag, jag, wif] = flags.map(flag => Number(input[flag] ?? (flag === 'allowWag')));
  const values = [input.issuer, ...[
    { keys: [...keys.values()].map(({ jwk }) => jwk) }, allowed.tenants, allowed.resources,
    allowed.wifAudiences, allowed.scopes,
  ].map(value => JSON.stringify(value))].map(sqlString);
  return `INSERT INTO workload_issuer
    (id, issuer, jwksJson, allowedTenantsJson, allowedResourcesJson, allowedWifAudiencesJson,
     allowedScopesJson, allowWag, allowIdJag, allowWifRs256, createdAt, updatedAt)
    VALUES (lower(hex(randomblob(16))), ${values.join(', ')}, ${wag}, ${jag}, ${wif}, ${now}, ${now})
    ON CONFLICT(issuer) DO UPDATE SET jwksJson = excluded.jwksJson,
      allowedTenantsJson = excluded.allowedTenantsJson, allowedResourcesJson = excluded.allowedResourcesJson,
      allowedWifAudiencesJson = excluded.allowedWifAudiencesJson, allowedScopesJson = excluded.allowedScopesJson,
      allowWag = excluded.allowWag, allowIdJag = excluded.allowIdJag, allowWifRs256 = excluded.allowWifRs256,
      updatedAt = excluded.updatedAt;`;
}

async function keygen(file: string) {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
  const fields = { kid: 'wif-' + randomBytes(8).toString('hex'), alg: 'RS256', use: 'sig' };
  await writeFile(file, JSON.stringify({ ...await exportJWK(privateKey), ...fields }) + '\n',
    { mode: 0o600, flag: 'wx' });
  process.stdout.write(JSON.stringify({ ...await exportJWK(publicKey), ...fields }) + '\n');
}

async function main(args: string[]) {
  const [mode, command, input] = args;
  if (mode === 'keygen' && command === '--out' && input && args.length === 3) return keygen(input);
  if (mode !== '--local' && mode !== '--remote') throw new Error(USAGE);
  if (!((command === 'list' && args.length === 2) ||
      (['add', 'enable', 'disable'].includes(command) && input && args.length === 3))) throw new Error(USAGE);
  const configuredUrl = command === 'add' ? readConfig({ config: CONFIG }).vars.BETTER_AUTH_URL : undefined;
  const origin = typeof configuredUrl === 'string' ? httpsUrl(configuredUrl)?.origin : undefined;
  const definition = command === 'add' ? JSON.parse(await readFile(input, 'utf8')) as unknown : input;
  const sql = await workloadIssuerSql(command, definition, origin);

  await mkdir('.wrangler', { recursive: true });
  const directory = await mkdtemp('.wrangler/workload-issuer-');
  try {
    const file = join(directory, 'issuers.sql');
    await writeFile(file, sql, { mode: 0o600 });
    const log = join(directory, 'wrangler.log');
    if (process.platform !== 'win32') await symlink(devNull, log);
    const result = spawnSync('bun', ['x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
      '--config', CONFIG, '--json', '--file', file], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, WRANGLER_LOG_PATH: log },
    });
    if (result.status !== 0) throw new Error('Wrangler could not run the workload issuer command');
    if (command === 'list') {
      const [{ results }] = JSON.parse(result.stdout);
      if (!Array.isArray(results)) throw new Error('Invalid Wrangler issuer list output');
      process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    } else {
      process.stdout.write('Workload issuer command applied\n');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => {
    const safe = [USAGE, 'Invalid workload issuer URL', 'Invalid issuer definition',
      'Configure the HTTPS ID origin before adding an issuer', 'Workload grant flags must be booleans',
      'Expected 1 to 8 public issuer keys', 'Invalid or duplicate public issuer key',
      'Invalid JWK encoding', 'Invalid RSA public key', 'Invalid workload allowlist', 'Overlapping workload allowlists',
      'Wrangler could not run the workload issuer command', 'Invalid Wrangler issuer list output'];
    process.stderr.write((safe.includes(error?.message) ? error.message : 'Workload issuer command failed') + '\n');
    process.exitCode = 1;
  });
}
