import { expect, test } from 'vitest';
import { localDeviceResources } from '../src/oauth-resources';
import { GRANT_INVALIDATIONS, GRANT_RATE_LIMIT, GRANT_STATUS } from '../src/strict-oauth-grants';
import { jsonOK, p1aWorker, type Tokens } from './brain-p1a';

const id = p1aWorker({ provisionCli: true });
const resource = localDeviceResources[0].identifier;

test('grant route quotas are atomic, share D1 across isolates, and separate IPs and routes', async () => {
  await id.signup();
  const issued = await jsonOK<Tokens & { grant_id: string }>(
    await id.exchange(await id.code({ resource }), { resource }),
  );
  const ip = '203.0.113.12';
  const peer = id.isolate();
  const request = (path: string, address = ip, runtime?: typeof peer) =>
    id.request('/api/auth' + path + '?grant_id=' + issued.grant_id, {
      runtime, session: false, headers: {
        'cf-connecting-ip': address,
        authorization: 'Bearer ' + issued.access_token,
      },
    });
  const { max, window } = GRANT_RATE_LIMIT;

  const burst = await Promise.all(Array.from({ length: max + 5 }, () => request(GRANT_STATUS)));
  expect(burst.filter(response => response.status === 200)).toHaveLength(max);
  expect(burst.filter(response => response.status === 429)).toHaveLength(5);

  const refused = await request(GRANT_STATUS, ip, peer);
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('x-retry-after'))).toBeGreaterThan(0);
  expect(Number(refused.headers.get('x-retry-after'))).toBeLessThanOrEqual(window);
  expect((await request(GRANT_STATUS, '203.0.113.13', peer)).status).toBe(200);
  expect((await request(GRANT_INVALIDATIONS, ip, peer)).status).toBe(200);

  const db = await id.db();
  const rows = await db.prepare('SELECT key, count FROM rateLimit WHERE key LIKE ? OR key LIKE ? ORDER BY count')
    .bind('%' + GRANT_STATUS + '%', '%' + GRANT_INVALIDATIONS + '%').all<{ key: string; count: number }>();
  expect(rows.results.map(row => row.count)).toEqual([1, 1, max]);
  await db.prepare('UPDATE rateLimit SET lastRequest = 0 WHERE key = ?').bind(rows.results[2].key).run();
  expect((await request(GRANT_STATUS, ip, peer)).status).toBe(200);
});
