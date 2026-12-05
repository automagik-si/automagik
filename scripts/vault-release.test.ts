import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { kindOf, manifest } from './lane';
import { releasePlugins, tarballOf } from './release-plugins';
import { CHECKOUT_PACKAGES, CHECKOUT_REPOSITORY, sha256, verifyCheckoutDirectory } from '../server/checkout-input.mjs';
import { DEFAULT_PACKAGES } from '../server/fetch-plugins.mjs';

const root = resolve(import.meta.dir, '..');
const vault = '@automagik/vault-dsh';
const revision = 'a'.repeat(40);

test('the provider matrix borrows the Vault harness and prepares the real SDK for the Bot team cards test', () => {
  const workflow = Bun.YAML.parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) as {
    jobs: { plugin: {
      strategy: { matrix: { app: string[]; include: { app: string; harness: string }[] } };
      steps: { name?: string; if?: string; 'working-directory'?: string; run?: string }[];
    } };
  };
  const job = workflow.jobs.plugin;
  expect(job.strategy.matrix.app).toContain('vault-onepassword-dsh');
  expect(job.strategy.matrix.include).toContainEqual({ app: 'vault-onepassword-dsh', harness: 'vault-dsh' });
  const setup = job.steps.find(step => step.name === 'Prepare the 1Password SDK for the provider cards test');
  expect(setup).toMatchObject({
    if: "matrix.app == 'bots-dsh'",
    'working-directory': 'apps/vault-onepassword-dsh',
    run: 'bun install --frozen-lockfile --ignore-scripts && node scripts/sdk-pin.mjs --check',
  });
  const testStep = job.steps.findIndex(step => step.name === 'Test');
  expect(testStep).toBeGreaterThan(0);
  expect(job.steps.indexOf(setup!)).toBeLessThan(testStep);
});

test('the release verifies the installed bundles and the packed tarballs before writing checksums', () => {
  const workflow = Bun.YAML.parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')) as {
    jobs: { cut: { steps: { name?: string; run?: string }[] } };
  };
  const run = workflow.jobs.cut.steps.find(step => step.name === 'Pack the plugins')?.run ?? '';
  const commands = [
    'pluginNames()',
    '"bundleDependencies"',
    'bun install --frozen-lockfile --ignore-scripts',
    'node scripts/sdk-pin.mjs --check)',
    'npm pack --silent --ignore-scripts',
    'node scripts/sdk-pin.mjs --check-tarball "../../release/automagik-${app}-${VERSION}.tgz"',
    'bun scripts/release-plugins.ts release',
    'sha256sum -- * > PLUGINS.SHA256SUMS',
  ];
  let previous = -1;
  for (const command of commands) {
    const at = run.indexOf(command);
    expect(at, command).toBeGreaterThan(previous);
    previous = at;
  }
});

test('Vault ships an archive, appears in the desktop lane and is installed OFF among the server defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-release-'));
  try {
    const folder = CHECKOUT_PACKAGES[vault];
    const pkg = JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8'));
    const version = pkg.version;
    const file = tarballOf(vault, version);
    execFileSync(process.execPath, ['pm', 'pack', '--destination', dir], { cwd: join(root, folder), stdio: 'pipe' });
    const archive = readFileSync(join(dir, file));
    const packed = execFileSync('tar', ['-tzf', join(dir, file)], { encoding: 'utf8' });
    expect(packed).toContain('package/icon.svg');
    expect(packed).toContain('package/src/scratch.js');
    expect(packed).toContain('package/src/run.js');
    expect(packed).not.toContain('package/providers/');
    expect(packed).not.toContain('package/src/bw/');
    expect(packed).not.toContain('package/src/bws/');
    expect(packed).not.toContain('package/test/');
    expect(kindOf([folder + '/package.json'], () => true)).toBe('full');
    const names = Object.keys(CHECKOUT_PACKAGES);
    for (const name of names) if (name !== vault) copyFileSync(join(dir, file), join(dir, tarballOf(name, version)));
    const plugins = releasePlugins(version, revision, dir, names);
    const lane = manifest(plugins, { base: version, issuedAt: '2026-11-19T00:00:00Z', dir, engines: () => pkg.engines.dsh });
    expect(lane.plugins.find(entry => entry.name === vault)).toMatchObject({
      sha256: sha256(archive), size: archive.length, engines: { dsh: pkg.engines.dsh },
    });
    const raw = JSON.stringify(plugins, null, 2) + '\n';
    const digest = sha256(raw);
    writeFileSync(join(dir, 'plugins.json'), raw);
    writeFileSync(join(dir, 'PLUGINS.SHA256SUMS'), [
      `${digest}  plugins.json`,
      ...names.map(name => `${sha256(archive)}  ${tarballOf(name, version)}`),
    ].join('\n') + '\n');
    const options = { kind: 'checkout', event: 'pull_request', revision, version, manifest: digest, repository: CHECKOUT_REPOSITORY };
    const verified = verifyCheckoutDirectory(dir, options);
    expect(verified.assets.has(file)).toBe(true);
    expect(Object.keys(verified.plugins).sort()).toEqual(
      [...DEFAULT_PACKAGES, '@automagik/locale-pt-br-dsh'].sort(),
    );
    expect(Object.keys(verified.plugins)).toHaveLength(8);
    expect(verified.plugins).toHaveProperty(vault);
    expect(JSON.parse(readFileSync(join(root, 'server/profile/package.json'), 'utf8')).dsh.profile.bundles).not.toContain(vault);
    writeFileSync(join(dir, file), Buffer.alloc(archive.length));
    expect(() => verifyCheckoutDirectory(dir, options)).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the Bitwarden provider ships its own entry and sources, and no tests or scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-bitwarden-release-'));
  try {
    const name = '@automagik/vault-bitwarden-dsh';
    const folder = CHECKOUT_PACKAGES[name];
    const { version } = JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8'));
    execFileSync(process.execPath, ['pm', 'pack', '--destination', dir], { cwd: join(root, folder), stdio: 'pipe' });
    const packed = execFileSync('tar', ['-tzf', join(dir, tarballOf(name, version))], { encoding: 'utf8' });
    for (const file of ['package/index.js', 'package/icon.svg', 'package/src/adapter.js', 'package/src/provider.js']) expect(packed).toContain(file);
    expect(packed).not.toContain('package/carrier.js');
    expect(packed).not.toContain('package/test/');
    expect(packed).not.toContain('package/scripts/');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the Secrets Manager provider ships its own entry and sources, and no tests or scripts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-bitwarden-secrets-release-'));
  try {
    const name = '@automagik/vault-bitwarden-secrets-dsh';
    const folder = CHECKOUT_PACKAGES[name];
    const { version } = JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8'));
    execFileSync(process.execPath, ['pm', 'pack', '--destination', dir], { cwd: join(root, folder), stdio: 'pipe' });
    const packed = execFileSync('tar', ['-tzf', join(dir, tarballOf(name, version))], { encoding: 'utf8' });
    for (const file of ['package/index.js', 'package/icon.svg', 'package/src/adapter.js', 'package/src/provider.js', 'package/src/run.js']) expect(packed).toContain(file);
    expect(packed).not.toContain('package/carrier.js');
    expect(packed).not.toContain('package/test/');
    expect(packed).not.toContain('package/scripts/');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
