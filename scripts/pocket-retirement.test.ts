import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const source = (path: string) => readFileSync(resolve(root, path), 'utf8');

test('the phone app, desktop link, CLI copies and Bots listener stay retired', () => {
  for (const path of [
    'apps/pocket/android', 'herdr/mods/pocket-link', 'am/pocket/part.json',
    'am/pocket/link/bridge/bridge.mjs', 'apps/landing/mobile/index.html',
  ]) expect(existsSync(resolve(root, path))).toBe(false);
  for (const path of ['am/bin/am.mjs', 'am/copies.json', 'scripts/am-copies.mjs',
    'apps/bots-dsh/src/host/feed.js', 'server/smoke.mjs', 'server/in-image-smoke.mjs']) {
    expect(source(path)).not.toMatch(/pocket|chat\.sock|feedTap/i);
  }
  expect(source('server/in-image-smoke.mjs')).toContain('check(!dataSockets.length,');
  const gate = source('server/smoke.mjs');
  expect(gate).toContain("fs.writeFileSync('/data/bots/.smoke-dsh-only'");
  expect(gate).toContain("assert.throws(() => fs.lstatSync(root + '/bots/.smoke-dsh-only'), { code: 'ENOENT' })");
  expect(source('apps/landing/index.html')).not.toMatch(/href="[^"]*\/mobile\//);
});

test('the release stops building APKs and desktop rebuilds spare historical assets', () => {
  for (const workflow of ['ci', 'release', 'release-verify', 'server-image']) {
    expect(source(`.github/workflows/${workflow}.yml`)).not.toMatch(/pocket|\.apk\b/i);
  }
  expect(source('.github/workflows/desktop-build.yml')).toContain('automagik-pocket-*.apk|latest.json|');
});
