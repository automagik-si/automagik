// Compile the installed plugin set's schema. The resulting SQL executes only on local D1.
import { Database } from 'bun:sqlite';
import { getMigrations } from 'better-auth/db/migration';
import { randomBytes } from 'node:crypto';
import { stockOptions } from './stock-options.ts';

const database = new Database(':memory:');
try {
  const migration = await getMigrations({ ...stockOptions(randomBytes(32).toString('hex')), database });
  process.stdout.write(await migration.compileMigrations());
} finally {
  database.close();
}
