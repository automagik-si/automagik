import { mkdir, mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { clientEnvKey, clientSeedSQL, parseClientSeedEnv, readOwnerSecretFile } from './client-seed';

const mode = process.argv[2];
if (mode !== '--local' && mode !== '--remote') throw new Error('Choose --local or --remote');

async function cloudHashFromStdin(): Promise<string | undefined> {
  if (process.stdin.isTTY) return;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const secret = Buffer.concat(chunks).toString('utf8').trim();
  if (!secret) return;
  if (process.env['ID_CLIENT_SECRET_FILE_' + clientEnvKey('automagik-cloud')] !== undefined) {
    throw new Error('Choose either stdin or the Cloud client secret file');
  }
  if (secret.length < 32) throw new Error('Cloud client secret must be at least 32 characters');
  return createHash('sha256').update(secret).digest('base64url');
}

const stdinHash = await cloudHashFromStdin();
const { cloudSecretHash, overrides } = parseClientSeedEnv(process.env, readOwnerSecretFile);
const hash = stdinHash ?? cloudSecretHash;
if (!hash) throw new Error('Pipe the Cloud client secret or set ID_CLIENT_SECRET_FILE_AUTOMAGIK_CLOUD');
const sql = clientSeedSQL(hash, overrides);

await mkdir('.wrangler', { recursive: true });
const directory = await mkdtemp('.wrangler/seed-');
try {
  const file = join(directory, 'clients.sql');
  await writeFile(file, sql, { mode: 0o600 });
  // Wrangler can include SQL in diagnostics and treats only paths ending in .log as files.
  const log = join(directory, process.platform === 'win32' ? 'NUL.log' : 'wrangler.log');
  if (process.platform !== 'win32') await symlink(devNull, log);
  const result = spawnSync('bun', ['x', '--no-install', 'wrangler', 'd1', 'execute', 'DB', mode,
    '--config', 'wrangler.local.toml', '--file', file], {
    stdio: 'ignore',
    env: { ...process.env, WRANGLER_LOG_PATH: log },
  });
  if (result.status === 0) console.log('Reviewed clients seeded');
  else {
    console.error('Wrangler failed to apply the reviewed client seed');
    process.exitCode = result.status ?? 1;
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
