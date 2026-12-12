import { expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostAssets, KEY_ID, kindOf, manifest, ships, verifyArchives, verifyLane } from './lane';
import { pluginNames, releasePlugins, tarballOf } from './release-plugins';

test('a gate change cuts plugins, while image-only changes still ship independently', () => {
  for (const path of ['server/gate.mjs', 'server/gate-cloud.mjs', 'server/bun.lock']) {
    expect(ships([path], () => false)).toBe(true);
    expect(kindOf([path], () => false)).toBe('plugins');
  }
  const workflow = readFileSync(join(import.meta.dir, '../.github/workflows/release.yml'), 'utf8');
  expect(workflow).toMatch(/node scripts\/pack-host.mjs release "\$\{VERSION\}"\s+\(cd release && sha256sum -- \* > PLUGINS.SHA256SUMS\)/);
});

test('host signatures cover every release plugin, gate and runtime independently of sums', () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-lane-'));
  try {
    const version = '3.202.1';
    const names = pluginNames();
    const files = [...names.map(name => tarballOf(name, version)),
      `automagik-gate-${version}.tgz`, `automagik-dsh-runtime-${version}.tgz`];
    for (const file of files) writeFileSync(join(dir, file), file);
    const index = releasePlugins(version, 'a'.repeat(40), dir, names);
    const engines = (name: string) => JSON.parse(readFileSync(join(import.meta.dir,
      '../apps', name.split('/')[1], 'package.json'), 'utf8')).engines.dsh;
    const lane = manifest(index, { base: version, issuedAt: new Date().toISOString(), dir, engines });
    lane.host = hostAssets(index, dir, engines);
    const bytes = Buffer.from(JSON.stringify(lane));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const keys = [{ keyId: KEY_ID, publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }];
    const signature = sign(null, bytes, privateKey).toString('base64');
    const verified = verifyLane(bytes, signature, keys);
    verifyArchives(verified, dir);
    for (const file of files) {
      const changed = Buffer.from(file);
      changed[0] ^= 1;
      writeFileSync(join(dir, file), changed);
      const sum = createHash('sha256').update(changed).digest('hex');
      writeFileSync(join(dir, 'PLUGINS.SHA256SUMS'), `${sum}  ${file}\n`);
      expect(() => verifyArchives(verified, dir)).toThrow(/signed archive mismatch/);
      writeFileSync(join(dir, file), file);
    }
    lane.host.runtime.engines.dsh = '0.0.1';
    expect(() => verifyArchives(lane, dir)).toThrow(/needs DSH/);
    expect(() => verifyLane(Buffer.from(JSON.stringify(lane)), signature, keys)).toThrow(/signature/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline consumers need a trusted key refresh after missing the overlap release', () => {
  const makeKey = (keyId: string) => {
    const pair = generateKeyPairSync('ed25519');
    const entry = { keyId, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, keyId }));
    const signature = sign(null, bytes, pair.privateKey).toString('base64');
    return { entry, verify: (keys: typeof entry[]) => verifyLane(bytes, signature, keys) };
  };
  const previous = makeKey('old');
  const next = makeKey('new');
  const overlap = [previous.entry, next.entry];
  expect(previous.verify([previous.entry]).keyId).toBe('old');
  expect(previous.verify(overlap).keyId).toBe('old');
  expect(next.verify(overlap).keyId).toBe('new');
  expect(() => next.verify([previous.entry])).toThrow(/no key/);
  expect(next.verify([next.entry]).keyId).toBe('new');
  expect(() => previous.verify([next.entry])).toThrow(/no key/);
});
