import { afterAll, beforeAll, expect, test } from 'vitest';
import { Miniflare } from 'miniflare';
import { createHash } from 'node:crypto';
import { clientSeedSQL } from '../scripts/client-seed';
import { refreshRevocationPolicy } from '../src/client-policy';
import { migrate } from './migrations';

const runtime = new Miniflare({
  modules: true, script: 'export default { fetch: () => new Response() };',
  compatibilityDate: '2025-11-18', d1Databases: ['DB'],
});
const db = () => runtime.getD1Database('DB');
type Client = { id: string; clientId: string; metadata: string | null };

beforeAll(async () => {
  const database = await db();
  await migrate(database);
  const hash = createHash('sha256').update(crypto.randomUUID()).digest('base64url');
  for (const sql of clientSeedSQL(hash).split(';').filter(Boolean)) await database.prepare(sql).run();
});
afterAll(() => runtime.dispose());

test('the reviewed seed alone selects strict per-grant refresh and revoke', async () => {
  const database = await db();
  const lookup = (id: string) => database.prepare('SELECT id, clientId, metadata FROM oauthClient WHERE clientId = ?')
    .bind(id).first<Client>();
  for (const id of ['brain', 'brain-device', 'brain-cli', 'omni-device', 'automagik-desktop-alex']) {
    expect(refreshRevocationPolicy((await lookup(id))!)).toBe('strict-per-grant');
  }
  for (const id of ['arca', 'omni', 'llm-gateway', 'realism-bench', 'automagik-desktop', 'automagik-cloud', 'alex-cli',
    'workit-cli', 'workit-mcp']) {
    expect(refreshRevocationPolicy((await lookup(id))!)).toBe('rfc0032');
  }

  const requestedPolicy = JSON.stringify({ refreshRevocationPolicy: 'strict-per-grant' });
  await database.prepare('INSERT INTO oauthClient (id, clientId, redirectUris, metadata) VALUES (?, ?, ?, ?)')
    .bind('seed:unlisted', 'unlisted', '[]', requestedPolicy).run();
  expect(refreshRevocationPolicy((await lookup('unlisted'))!)).toBe('rfc0032');

  // Simulate a dynamically generated row occupying a reviewed ID before first seeding.
  await database.prepare("UPDATE oauthClient SET id = 'generated-id', metadata = ? WHERE clientId = 'brain'")
    .bind(requestedPolicy).run();
  expect(refreshRevocationPolicy((await lookup('brain'))!)).toBe('rfc0032');
});
