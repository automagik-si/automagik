import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createHash, randomUUID } from 'node:crypto';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { issuer, localResource, otherOrgResource, remoteResource, methodClaim, schema, scope,
  type Binding } from './p0/store';

const origin = 'https://issuer.example.test';
const epoch = 1_800_000_000;
const client = 'brain-device-fixture';
const subject = 'fixture-owner';
let bundle: string;
let runtime: Miniflare;
let db: Awaited<ReturnType<Miniflare['getD1Database']>>;
let signer: Awaited<ReturnType<typeof generateKeyPair>>;
let publicJwk: string;
let privateJwk: string;

beforeAll(async () => {
  const result = await build({
    entryPoints: ['test/p0/worker.ts'], bundle: true, write: false, format: 'esm',
    platform: 'browser', target: 'es2022', conditions: ['workerd', 'worker'],
    external: ['node:*', 'cloudflare:*'],
  });
  bundle = result.outputFiles[0].text;
  signer = await generateKeyPair('ES256', { extractable: true });
  publicJwk = JSON.stringify(await exportJWK(signer.publicKey));
  privateJwk = JSON.stringify(await exportJWK(signer.privateKey));
});

beforeEach(async () => {
  runtime = new Miniflare({
    script: bundle, modules: true,
    compatibilityDate: '2025-11-18', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'p0-grant-database' }, outboundService: () => { throw new Error('Offline fixture'); },
    bindings: { SIGNING_PRIVATE: privateJwk, SIGNING_PUBLIC: publicJwk },
  });
  db = await runtime.getD1Database('DB');
  await db.batch(schema.map(sql => db.prepare(sql)));
  await db.batch([
    db.prepare('INSERT INTO resource VALUES (?, ?), (?, ?), (?, ?)')
      .bind(localResource, 'personal', otherOrgResource, 'other', remoteResource, 'personal'),
    ...[client, 'brain-cli-fixture'].map(id => db.prepare('INSERT INTO client_resource VALUES (?, ?), (?, ?)')
      .bind(id, localResource, id, otherOrgResource)),
    db.prepare('INSERT INTO membership VALUES (?, ?, 1)').bind(subject, 'personal'),
  ]);
});
afterEach(async () => { await runtime?.dispose(); });
afterAll(() => { publicJwk = ''; privateJwk = ''; });

async function device() {
  const pair = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  return { pair, jwk, binding: { client, aud: localResource, org: 'personal', scope,
    jkt: await calculateJwkThumbprint(jwk) }, installation: randomUUID() };
}
type Device = Awaited<ReturnType<typeof device>>;
type Grant = { grant: { id: string; generation: number; sub: string; org: string; installation: string; jkt: string; aud: string; scope: string }; token: string; access: string };
type Input = { id?: string; token?: string; installation?: string; proof?: string; sub?: string;
  action?: string; nonce?: string; peer?: string; instance?: string; lane?: string };

async function proof(dev: Device, path: string, fields: Input, binding: Binding, now: number) {
  return new SignJWT({ operation: path, reference: fields.id ?? fields.token ?? '', resource: binding.aud,
    client: binding.client, org: binding.org, scope: binding.scope })
    .setProtectedHeader({ alg: 'ES256', jwk: dev.jwk }).setAudience(issuer)
    .setIssuedAt(now).setExpirationTime(now + 60).setJti(randomUUID()).sign(dev.pair.privateKey);
}

async function send(path: string, dev: Device, fields: Input = {}, binding = dev.binding, now = epoch) {
  return runtime.dispatchFetch(origin + path, {
    method: 'POST', body: JSON.stringify({ ...fields, binding, now,
      proof: fields.proof ?? await proof(dev, path, fields, binding, now) }),
    headers: { 'content-type': 'application/json' },
  });
}

async function expectStatus(response: Awaited<ReturnType<typeof send>>, status: number) {
  expect(response.status, await response.clone().text()).toBe(status);
  return response;
}

async function code(dev: Device, now = epoch) {
  return (await (await expectStatus(await send('/code', dev, {}, dev.binding, now), 200)).json() as { code: string }).code;
}
const approval = (dev: Device, id: string) => ({ id, sub: subject, installation: dev.installation });
async function approve(dev: Device, id: string) {
  return expectStatus(await send('/approve', dev, approval(dev, id)), 204);
}
async function enroll(dev: Device) {
  const id = await code(dev);
  await approve(dev, id);
  return await (await expectStatus(await send('/exchange', dev, { id }), 200)).json() as Grant;
}
const rotate = (dev: Device, token: string, now = epoch) => send('/oauth2/token', dev, { token }, dev.binding, now);
const revoke = (dev: Device, token: string) => send('/oauth2/revoke', dev, { token });
const row = (id: string) => db.prepare('SELECT generation, revoked FROM grant_state WHERE id = ?').bind(id).first();
async function count(table: 'device_code' | 'grant_state' | 'refresh' | 'resource' | 'client_resource') {
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).first('n');
}
const peer = { peer: 'uid-1001', instance: 'fixture-serve', lane: 'brain-test/agent' };
async function enrollSocket(dev: Device) {
  await db.prepare('INSERT INTO enrolled VALUES (?,?,?,?,?,?,?,?)')
    .bind(dev.installation, dev.binding.org, localResource, subject, dev.binding.jkt, peer.peer, peer.instance, peer.lane).run();
}
const local = (dev: Device, token: string, overrides: Input = {}) => send('/local', dev, { token, ...peer, ...overrides });

test('device approval pins key, organization, scope and resource, and one concurrent exchange consumes the code', async () => {
  const dev = await device(), other = await device();
  await expectStatus(await send('/code', dev, { proof: '' }), 400);
  const id = await code(dev);
  await expectStatus(await send('/exchange', dev, { id }), 400);
  await expectStatus(await send('/approve', dev, approval(dev, id), { ...dev.binding, jkt: other.binding.jkt }), 400);
  await expectStatus(await send('/approve', dev, { ...approval(dev, id), sub: 'nonmember' }), 400);
  const approvals = await Promise.all([send('/approve', dev, approval(dev, id)), send('/approve', dev, approval(dev, id))]);
  expect(approvals.map(result => result.status).sort()).toEqual([204, 400]);
  await expectStatus(await send('/exchange', dev, { id, proof: '' }), 400);
  await expectStatus(await send('/exchange', other, { id }, dev.binding), 400);
  for (const change of [{ jkt: other.binding.jkt }, { aud: remoteResource }, { scope: 'brain:admin' }, { org: 'other' }]) {
    await expectStatus(await send('/exchange', change.jkt ? other : dev, { id }, { ...dev.binding, ...change }), 400);
  }
  expect(await count('device_code')).toBe(1);
  const calls = await Promise.all([send('/exchange', dev, { id }), send('/exchange', dev, { id })]);
  expect(calls.map(result => result.status).sort()).toEqual([200, 400]);
  const issued = await calls.find(result => result.status === 200)!.json() as Grant;
  expect(issued.grant).toMatchObject({ ...dev.binding, sub: subject, installation: dev.installation });
  expect(await count('device_code')).toBe(0);
  await expectStatus(await send('/oauth2/token', other, { token: issued.token }, dev.binding), 400);
  await expectStatus(await send('/oauth2/token', dev, { token: issued.token, proof: '' }), 400);
  for (const change of [{ jkt: other.binding.jkt }, { aud: remoteResource }, { scope: 'brain:admin' }, { org: 'other' }]) {
    await expectStatus(await send('/oauth2/token', change.jkt ? other : dev, { token: issued.token }, { ...dev.binding, ...change }), 400);
  }
  const next = await (await expectStatus(await rotate(dev, issued.token), 200)).json() as Grant;
  expect(next.grant).toMatchObject({ ...dev.binding, generation: 1 });
  expect(next.token).not.toBe(issued.token);
});

test('expired codes are refused and cleanup removes expired pending and approved rows', async () => {
  const dev = await device();
  const pending = await code(dev);
  const approved = await code(dev);
  await approve(dev, approved);
  await code(dev, epoch + 1);
  const now = epoch + 600;
  await expectStatus(await send('/approve', dev, approval(dev, pending), dev.binding, now), 400);
  await expectStatus(await send('/exchange', dev, { id: approved }, dev.binding, now), 400);
  expect(await (await send('/cleanup', dev, {}, dev.binding, now)).json()).toMatchObject({ codes: 2 });
  expect(await count('device_code')).toBe(1);
});

test('duplicate refresh revokes its winning successor and signed access immediately; another installation survives', async () => {
  const a = await device(), b = await device();
  const first = await enroll(a), second = await enroll(b);
  await enrollSocket(a);
  await expectStatus(await local(a, first.access), 204);
  const calls = await Promise.all([rotate(a, first.token), rotate(a, first.token)]);
  expect(calls.map(result => result.status).sort()).toEqual([200, 400]);
  const winner = await calls.find(result => result.status === 200)!.json() as Grant;
  expect(winner.grant.generation).toBe(1);
  expect(await row(first.grant.id)).toEqual({ generation: 1, revoked: 1 });
  await jwtVerify(winner.access, signer.publicKey, { issuer, audience: localResource, currentDate: new Date(epoch * 1000) });
  await expectStatus(await local(a, winner.access), 401);
  await expectStatus(await rotate(a, winner.token), 400);
  expect(await row(second.grant.id)).toEqual({ generation: 0, revoked: 0 });
  await expectStatus(await rotate(b, second.token), 200);
});

test('a response lost at commit followed by an immediate retry fails closed', async () => {
  const dev = await device();
  const first = await enroll(dev);
  await expectStatus(await rotate(dev, first.token), 200);
  // The client retains only the old handle after losing the first response.
  await expectStatus(await rotate(dev, first.token), 400);
  expect(await row(first.grant.id)).toEqual({ generation: 1, revoked: 1 });
});

test('logout handles both refresh orderings, including the spent token, without revoking the sibling grant', async () => {
  const dev = await device(), sibling = await device();
  const first = await enroll(dev), other = await enroll(sibling);
  await enrollSocket(dev);
  await expectStatus(await revoke(sibling, first.token), 400);
  const winner = await (await expectStatus(await rotate(dev, first.token), 200)).json() as Grant;
  await expectStatus(await local(dev, winner.access), 204);
  await expectStatus(await revoke(dev, first.token), 204);
  await expectStatus(await local(dev, winner.access), 401);
  await expectStatus(await rotate(dev, winner.token), 400);

  const second = await enroll(dev);
  await expectStatus(await revoke(dev, second.token), 204);
  await expectStatus(await rotate(dev, second.token), 400);
  expect(await row(second.grant.id)).toEqual({ generation: 0, revoked: 1 });

  const concurrent = await enroll(dev);
  const [rotation, logout] = await Promise.all([rotate(dev, concurrent.token), revoke(dev, concurrent.token)]);
  expect(logout.status).toBe(204);
  if (rotation.status === 200) {
    const result = await rotation.json() as Grant;
    await expectStatus(await rotate(dev, result.token), 400);
  } else {
    expect(rotation.status).toBe(400);
  }
  expect(await row(concurrent.grant.id)).toEqual({ generation: rotation.status === 200 ? 1 : 0, revoked: 1 });
  await expectStatus(await rotate(sibling, other.token), 200);
});

test('a failed successor or device cleanup write rolls back the complete D1 batch and retry works', async () => {
  const dev = await device();
  const id = await code(dev);
  await approve(dev, id);
  await db.prepare(`CREATE TRIGGER fail_code_cleanup BEFORE DELETE ON device_code
    BEGIN SELECT RAISE(ABORT,'fixture write fault'); END`).run();
  await expectStatus(await send('/exchange', dev, { id }), 503);
  expect(await count('grant_state')).toBe(0);
  expect(await count('refresh')).toBe(0);
  expect(await count('device_code')).toBe(1);
  await db.prepare('DROP TRIGGER fail_code_cleanup').run();
  const first = await (await expectStatus(await send('/exchange', dev, { id }), 200)).json() as Grant;

  await db.prepare(`CREATE TRIGGER fail_successor BEFORE INSERT ON refresh
    BEGIN SELECT RAISE(ABORT,'fixture write fault'); END`).run();
  await expectStatus(await rotate(dev, first.token), 503);
  expect(await row(first.grant.id)).toEqual({ generation: 0, revoked: 0 });
  expect(await count('refresh')).toBe(1);
  await db.prepare('DROP TRIGGER fail_successor').run();
  await expectStatus(await rotate(dev, first.token), 200);
});

test('active membership and the reviewed grant client govern refresh and revoke', async () => {
  const dev = await device();
  const first = await enroll(dev);
  await enrollSocket(dev);
  await db.prepare('UPDATE membership SET enabled = 0').run();
  await expectStatus(await rotate(dev, first.token), 400);
  await expectStatus(await local(dev, first.access), 401);
  expect(await row(first.grant.id)).toEqual({ generation: 0, revoked: 0 });

  const legacy = randomUUID();
  const digest = createHash('sha256').update(legacy).digest('hex');
  await db.batch([
    db.prepare(`INSERT INTO grant_state (id,client,org,aud,scope,jkt,sub,installation,idle)
      VALUES ('legacy','automagik-desktop','personal',?,?,?,?,?,?)`)
      .bind(localResource, scope, dev.binding.jkt, subject, dev.installation, epoch + 600),
    db.prepare("INSERT INTO refresh VALUES (?, 'legacy', 0)").bind(digest),
  ]);
  for (const path of ['/oauth2/token', '/oauth2/revoke']) {
    await expectStatus(await send(path, dev, { token: legacy }), 400);
    const result = await send(path, dev, { token: legacy }, { ...dev.binding, client: 'automagik-desktop' });
    expect(await result.json()).toEqual({ path: 'rfc0032' });
  }
  expect(await row('legacy')).toEqual({ generation: 0, revoked: 0 });
});

test('two installations share one org seed and only their enrolled local channel accepts the audience', async () => {
  const a = await device(), b = await device();
  const before = await db.prepare('SELECT * FROM client_resource ORDER BY client,aud').all();
  const [first, second] = await Promise.all([enroll(a), enroll(b)]);
  expect(first.grant.aud).toBe(second.grant.aud);
  expect(first.grant.jkt).not.toBe(second.grant.jkt);
  expect(first.grant.id).not.toBe(second.grant.id);
  expect((await db.prepare('SELECT * FROM client_resource ORDER BY client,aud').all()).results).toEqual(before.results);
  await expectStatus(await send('/code', a, {}, { ...a.binding, org: 'other' }), 400);
  for (const [dev, grant] of [[a, first], [b, second]] as const) {
    await expectStatus(await local(dev, grant.access), 401);
    await enrollSocket(dev);
    await expectStatus(await local(dev, grant.access, { peer: 'wrong-peer' }), 401);
    await expectStatus(await local(dev, grant.access, { instance: 'wrong-instance' }), 401);
    await expectStatus(await local(dev, grant.access, { lane: 'wrong-lane' }), 401);
    const proofForRemote = await proof(dev, '/remote', { token: grant.access }, dev.binding, epoch);
    const verified = await jwtVerify(proofForRemote, dev.pair.publicKey, { audience: issuer,
      currentDate: new Date(epoch * 1000) });
    expect(verified.payload.reference).toBe(grant.access);
    await expectStatus(await send('/remote', dev, { token: grant.access, proof: proofForRemote }), 401);
    await expectStatus(await local(dev, grant.access), 204);
  }
  await expectStatus(await local(b, first.access), 401);
});

test('step-up verifies whole-second freshness, the exact action and single nonce consumption', async () => {
  const dev = await device();
  const action = 'approve:brain-test/agent';
  async function challenge(issued = epoch) {
    const nonce = randomUUID();
    await db.prepare('INSERT INTO local_nonce (nonce,sub,installation,action,issued) VALUES (?,?,?,?,?)')
      .bind(nonce, subject, dev.installation, action, issued).run();
    return nonce;
  }
  async function idToken(nonce: string, authTime: number, claims: Record<string, unknown> = {}, sub = subject) {
    return new SignJWT({ [methodClaim]: 'passkey', flow: 'authorization_code', auth_time: authTime, nonce, ...claims })
      .setProtectedHeader({ alg: 'ES256' }).setAudience('brain-cli-fixture').setIssuer(issuer)
      .setSubject(sub).setIssuedAt(epoch).setExpirationTime(epoch + 900).sign(signer.privateKey);
  }
  const check = (nonce: string, token: string, now = epoch, override: Input = {}) =>
    send('/step-up', dev, { nonce, token, action, installation: dev.installation, ...override }, dev.binding, now);
  const nonce = await challenge();
  await expectStatus(await check(nonce, await idToken(nonce, epoch - 6)), 401);
  await expectStatus(await check(nonce, await idToken(nonce, epoch, { [methodClaim]: 'whatsapp' })), 401);
  await expectStatus(await check(nonce, await idToken(nonce, epoch, { flow: 'device_code' })), 401);
  await expectStatus(await check(nonce, await idToken(nonce, epoch, { flow: 'refresh_token' })), 401);
  await expectStatus(await check(nonce, await idToken(nonce, epoch, {}, 'wrong-subject')), 401);
  await expectStatus(await check(nonce, await idToken('wrong-nonce', epoch)), 401);
  const fresh = await idToken(nonce, epoch - 5);
  await expectStatus(await check(nonce, fresh, epoch, { action: 'changed' }), 401);
  const results = await Promise.all([check(nonce, fresh), check(nonce, fresh)]);
  expect(results.map(result => result.status).sort()).toEqual([204, 401]);
  await expectStatus(await check(nonce, fresh), 401);
  const expired = await challenge();
  await expectStatus(await check(expired, await idToken(expired, epoch), epoch + 300), 401);
  const within = await challenge();
  await expectStatus(await check(within, await idToken(within, epoch), epoch + 299), 204);
});
