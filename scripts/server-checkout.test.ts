import { afterEach, expect, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HELD } from './release-plugins';
import { packCheckout } from './server-checkout';
import { CHECKOUT_PACKAGES, CHECKOUT_REPOSITORY, CHILD, sha256, verifyCheckoutDirectory } from '../server/checkout-input.mjs';

const owned: string[] = [];
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const provider = '@automagik/vault-onepassword-dsh';
const providerFolder = 'apps/vault-onepassword-dsh';
const bundledFile = 'node_modules/@x/a/package.json';
const bundledIndex = 'node_modules/@x/a/index.js';
const indexBytes = 'module.exports = 42;\n';
const bundledBytes = '{"name":"@x/a","version":"1.0.0"}\n';

// Step 9b deletes this helper together with HELD.
function withProvider(run: () => void) {
  return () => {
    const held = HELD.splice(0);
    try {
      run();
    } finally {
      HELD.push(...held);
    }
  };
}

function fixture(optional: { pinName?: string } | undefined = undefined) {
  const root = mkdtempSync(join(tmpdir(), 'server-pack-test-')); owned.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'automagik', version: '1.2.3' }));
  for (const [name, folder] of Object.entries(CHECKOUT_PACKAGES)) {
    mkdirSync(join(root, folder, 'src/host/browser'), { recursive: true });
    writeFileSync(join(root, folder, 'package.json'), JSON.stringify({ name, version: '1.2.3', files: ['src/', 'index.js'], scripts: {
      prepack: 'touch hook-ran', prepare: 'touch hook-ran', postpack: 'touch hook-ran',
    } }, null, 2) + '\n');
    writeFileSync(join(root, folder, 'index.js'), 'export const plugin = true;\n');
    writeFileSync(join(root, folder, 'src/host/browser/script-child.js'), 'committed child\n');
    writeFileSync(join(root, folder, '.gitignore'), 'src/ignored.js\n');
    writeFileSync(join(root, folder, 'excluded.txt'), 'not selected by normal package files\n');
  }
  if (optional) {
    const folder = join(root, providerFolder);
    mkdirSync(join(folder, 'scripts'), { recursive: true });
    mkdirSync(join(folder, 'node_modules/@x/a'), { recursive: true });
    writeFileSync(join(folder, '.gitignore'), '/node_modules/\n');
    writeFileSync(join(folder, 'bunfig.toml'), '[install]\nlinker = "hoisted"\n');
    writeFileSync(join(folder, bundledFile), bundledBytes);
    writeFileSync(join(folder, bundledIndex), indexBytes);
    writeFileSync(join(folder, 'package.json'), JSON.stringify({
      name: provider, version: '1.2.3', files: ['scripts/', 'sdk-pin.json'],
      dependencies: { '@x/a': '1.0.0' }, bundleDependencies: ['@x/a'],
    }));
    writeFileSync(join(folder, 'sdk-pin.json'), JSON.stringify({
      packages: {
        [optional.pinName ?? '@x/a']: {
          version: '1.0.0', integrity: 'fixture', url: 'https://example.invalid/a.tgz',
          files: Object.fromEntries([[bundledFile, bundledBytes], [bundledIndex, indexBytes]].map(([file, bytes]) => [
            file.split('/').at(-1), createHash('sha256').update(bytes).digest('hex'),
          ])),
        },
      },
      prunable: ['*.map'],
    }));
    writeFileSync(join(folder, 'scripts/sdk-pin.mjs'), `
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
const [flag, dir] = process.argv.slice(2);
if (flag !== '--check-tree') process.exit(1);
const pin = JSON.parse(readFileSync(join(dir, 'sdk-pin.json'), 'utf8'));
for (const [name, pkg] of Object.entries(pin.packages)) {
  const folder = join(dir, 'node_modules', name);
  let verified = 0;
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { visit(path); continue; }
      if (!entry.isFile()) process.exit(1);
      const file = relative(folder, path);
      if (!Object.hasOwn(pkg.files, file) && pin.prunable.includes('*.map') && file.endsWith('.map')) continue;
      const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
      if (actual !== pkg.files[file]) process.exit(1);
      verified++;
    }
  }
  visit(folder);
  if (verified !== Object.keys(pkg.files).length) process.exit(1);
}
`);
  }
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const revision = git('rev-parse', 'HEAD');
  return { root, revision, git, event: 'pull_request' };
}

test('real Bun pack carries bundleDependencies from hoisted node_modules', () => {
  const f = fixture({});
  const output = mkdtempSync(join(tmpdir(), 'server-pack-bundle-')); owned.push(output);
  execFileSync(process.execPath, ['pm', 'pack', '--ignore-scripts', '--destination', output], {
    cwd: join(f.root, providerFolder), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const archive = join(output, 'automagik-vault-onepassword-dsh-1.2.3.tgz');
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
  expect(members.split('\n')).toContain(`package/${bundledFile}`);
  expect(members.split('\n')).toContain(`package/${bundledIndex}`);
  expect(execFileSync('tar', ['-xOzf', archive, `package/${bundledFile}`], { encoding: 'utf8' })).toBe(bundledBytes);
  expect(execFileSync('tar', ['-xOzf', archive, `package/${bundledIndex}`], { encoding: 'utf8' })).toBe(indexBytes);
  const committed = readFileSync(join(f.root, providerFolder, 'package.json'), 'utf8');
  const packed = execFileSync('tar', ['-xOzf', archive, 'package/package.json'], { encoding: 'utf8' });
  expect(packed).not.toBe(committed);
  expect(JSON.parse(packed)).toEqual(JSON.parse(committed));
});

test('packs and verifies all nine checkout plugins including the optional provider and its pinned bundle', withProvider(() => {
  const f = fixture({});
  const p = pack(f);
  const result = verifyCheckoutDirectory(p.dir, { kind: 'checkout', event: f.event, revision: p.revision,
    version: p.version, manifest: p.manifest, repository: CHECKOUT_REPOSITORY });
  const manifest = JSON.parse(readFileSync(join(p.dir, 'plugins.json'), 'utf8'));
  expect(Object.keys(manifest.packages)).toEqual([...Object.keys(CHECKOUT_PACKAGES), provider].sort());
  expect(result.plugins[provider]).toEqual(expect.objectContaining({ version: p.version }));
  const archive = join(p.dir, manifest.packages[provider].file);
  expect(execFileSync('tar', ['-xOzf', archive, `package/${bundledFile}`], { encoding: 'utf8' })).toBe(bundledBytes);
  expect(f.git('status', '--porcelain')).toBe('');
}));

test('refuses changed bundled bytes in the hoisted install', withProvider(() => {
  const f = fixture({});
  writeFileSync(join(f.root, providerFolder, bundledIndex), 'module.exports = 43;\n');
  expect(() => pack(f)).toThrow(/bundled bytes are not the pin/);
}));

test('refuses an archived bundled source map absent from the HEAD pin', withProvider(() => {
  const f = fixture({});
  writeFileSync(join(f.root, providerFolder, 'node_modules/@x/a/extra.map'), '{}\n');
  expect(() => pack(f)).toThrow('unlisted bundled file: node_modules/@x/a/extra.map');
}));

test('refuses a bundleDependencies name missing from the committed pin', withProvider(() => {
  expect(() => pack(fixture({ pinName: '@x/other' }))).toThrow(/bundled set differs from pin/);
}));

test('refuses a changed field in the packed bundle manifest', withProvider(() => {
  const f = fixture({});
  expect(() => pack(f)).not.toThrow();
  const run = execFileSync;
  let changed = false;
  const extract = spyOn(childProcess, 'execFileSync').mockImplementation((file, args, options) => {
    const result = run(file, args, options);
    if (file === 'tar' && args?.[0] === '-xzf' && args[3].endsWith('/automagik-vault-onepassword-dsh')) {
      const manifest = join(args[3], 'package/package.json');
      const original = readFileSync(manifest, 'utf8');
      const modified = original.replace('"1.0.0"', '"2.0.0"');
      changed = modified !== original;
      writeFileSync(manifest, modified);
    }
    return result;
  });
  try {
    expect(() => pack(f)).toThrow('packed bytes are not HEAD: apps/vault-onepassword-dsh/package.json');
    expect(changed).toBe(true);
  } finally {
    extract.mockRestore();
  }
}));

function pack(input: ReturnType<typeof fixture>) {
  const result = packCheckout(input); owned.push(result.staging); return result;
}

test('real normal Bun pack needs no plugin dependencies, skips hooks, binds child and normal manifest/SRI/SHA', () => {
  const f = fixture(); const p = pack(f);
  const result = verifyCheckoutDirectory(p.dir, { kind: 'checkout', event: f.event, revision: p.revision,
    version: p.version, manifest: p.manifest, repository: CHECKOUT_REPOSITORY });
  expect(Object.keys(result.plugins).sort()).toEqual(['@automagik/acp-dsh', '@automagik/bots-dsh', '@automagik/multiuser-dsh', '@automagik/vault-bitwarden-dsh', '@automagik/vault-bitwarden-secrets-dsh', '@automagik/vault-dsh', '@automagik/welcome-dsh']);
  const manifest = JSON.parse(readFileSync(join(p.dir, 'plugins.json'), 'utf8'));
  expect(Object.keys(manifest.packages)).toEqual(Object.keys(CHECKOUT_PACKAGES));
  expect(manifest.commit).toBe(f.revision);
  expect(p.child).toBe(sha256(readFileSync(join(f.root, CHILD))));
  for (const folder of Object.values(CHECKOUT_PACKAGES)) {
    expect(existsSync(join(f.root, folder, 'hook-ran'))).toBe(false);
    expect(existsSync(join(f.root, folder, 'node_modules'))).toBe(false);
  }
  const archive = join(p.dir, manifest.packages['@automagik/bots-dsh'].file);
  const members = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
  expect(members).not.toContain('excluded.txt');
  expect(execFileSync('tar', ['-xOzf', archive, 'package/src/host/browser/script-child.js']).equals(readFileSync(join(f.root, CHILD)))).toBe(true);
  expect(f.git('status', '--porcelain')).toBe('');
});

test('wrong events/revisions fail before packing', () => {
  const f = fixture();
  for (const event of ['push', 'release', 'workflow_dispatch', '', 'unknown']) expect(() => pack({ ...f, event })).toThrow(/pull_request/);
  for (const revision of ['main', 'a'.repeat(40)]) expect(() => pack({ ...f, revision })).toThrow(/revision|HEAD/);
});

for (const change of ['unstaged', 'staged', 'untracked', 'ignored', 'symlink', 'wrong-name', 'wrong-version', 'extra-package']) {
  test(`refuses ${change} source without changing HEAD or the source`, () => {
    const f = fixture();
    if (change === 'unstaged' || change === 'staged') {
      writeFileSync(join(f.root, CHILD), 'changed\n');
      if (change === 'staged') f.git('add', CHILD);
    } else if (change === 'untracked' || change === 'ignored') {
      writeFileSync(join(f.root, 'apps/bots-dsh/src', change === 'ignored' ? 'ignored.js' : 'untracked.js'), 'not committed');
    } else if (change === 'symlink') {
      rmSync(join(f.root, CHILD)); symlinkSync(join(f.root, 'package.json'), join(f.root, CHILD));
    } else if (change === 'extra-package') {
      mkdirSync(join(f.root, 'apps/extra-dsh')); writeFileSync(join(f.root, 'apps/extra-dsh/package.json'), '{"name":"@automagik/extra-dsh"}');
    } else {
      const file = join(f.root, 'apps/bots-dsh/package.json'); const pkg = JSON.parse(readFileSync(file, 'utf8'));
      pkg[change === 'wrong-name' ? 'name' : 'version'] = change === 'wrong-name' ? '@automagik/imposter' : '2.0.0';
      writeFileSync(file, JSON.stringify(pkg));
      f.git('add', '.'); f.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'mismatch');
      f.revision = f.git('rev-parse', 'HEAD');
    }
    const before = f.git('status', '--porcelain');
    const error = ['unstaged', 'staged', 'symlink'].includes(change) ? /dirty checkout source/
      : ['untracked', 'ignored'].includes(change) ? /packed bytes are not HEAD/
      : change === 'wrong-version' ? /name\/folder\/version mismatch/ : /unexpected plugin identities/;
    expect(() => pack(f)).toThrow(error);
    expect(f.git('status', '--porcelain')).toBe(before);
    expect(f.git('rev-parse', 'HEAD')).toBe(f.revision);
  });
}
