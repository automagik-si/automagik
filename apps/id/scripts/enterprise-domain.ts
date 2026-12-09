import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enterpriseDomain } from '../src/enterprise-domain';

const USAGE = 'Usage: bun scripts/enterprise-domain.ts (--local | --remote)' +
  ' (add <domain> | disable <domain> | list)';

export function enterpriseDomainCommand(args: string[]) {
  const [mode, command, input] = args;
  if (mode !== '--local' && mode !== '--remote') throw new Error(USAGE);
  if (command === 'list' && args.length === 2) {
    const sql = 'SELECT domain, enabled, createdAt, updatedAt' +
      ' FROM enterprise_domain ORDER BY domain;';
    return { mode, command, sql };
  }
  if ((command !== 'add' && command !== 'disable') || args.length !== 3) throw new Error(USAGE);
  const domain = enterpriseDomain(input);
  if (!domain || domain !== input) throw new Error('Enter a lowercase Workspace DNS domain');
  const now = 'unixepoch() * 1000';
  const sql = command === 'add' ? `INSERT INTO enterprise_domain
    (domain, enabled, createdAt, updatedAt)
    VALUES ('${domain}', 1, ${now}, ${now})
    ON CONFLICT(domain) DO UPDATE SET enabled = 1, updatedAt = excluded.updatedAt;` :
    `UPDATE enterprise_domain SET enabled = 0, updatedAt = ${now} WHERE domain = '${domain}';`;
  return { mode, command, sql };
}

async function main(args: string[]) {
  const { mode, command, sql } = enterpriseDomainCommand(args);
  await mkdir('.wrangler', { recursive: true });
  const directory = await mkdtemp('.wrangler/enterprise-domain-');
  try {
    const file = join(directory, 'domains.sql');
    await writeFile(file, sql, { mode: 0o600 });
    const log = join(directory, process.platform === 'win32' ? 'NUL.log' : 'wrangler.log');
    if (process.platform !== 'win32') await symlink(devNull, log);
    const result = spawnSync('bun', ['x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
      '--config', 'wrangler.local.toml', '--json', '--file', file], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, WRANGLER_LOG_PATH: log },
    });
    if (result.status !== 0) {
      throw new Error('Wrangler could not run the enterprise domain command');
    }
    if (command === 'list') {
      const [{ results }] = JSON.parse(result.stdout);
      if (!Array.isArray(results)) throw new Error('Invalid Wrangler list output');
      process.stdout.write(JSON.stringify(results, null, 2) + '\n');
    } else {
      process.stdout.write('Enterprise domain command applied\n');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(error => {
    const message = error instanceof SyntaxError ? 'Invalid Wrangler list output' : error.message;
    // A database or filesystem error can carry command data. Print only our own messages.
    const safe = [USAGE, 'Enter a lowercase Workspace DNS domain',
      'Wrangler could not run the enterprise domain command', 'Invalid Wrangler list output'];
    const output = safe.includes(message) ? message : 'Enterprise domain command failed';
    process.stderr.write(output + '\n');
    process.exitCode = 1;
  });
}
