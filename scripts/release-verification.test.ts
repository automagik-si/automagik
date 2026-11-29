import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { herdrFiles, passed, verificationPlan } from './release-verification.mjs';

const root = join(import.meta.dir, '..');
const workflow = (name: string) => Bun.YAML.parse(readFileSync(join(root, '.github/workflows', name + '.yml'), 'utf8'));

test('the parallel gates cover every Herdr test exactly once, including a new file', () => {
  const files = readdirSync(join(root, 'herdr/test')).filter(n => n.endsWith('.test.mjs')).concat('future.test.mjs');
  const plan = verificationPlan({ ships: 'yes', herdr: 'yes', meter: 'yes', pocket: 'yes' }, 'full', 'scope');
  const checks = ['base', 'am', 'herdr-static', 'meter', 'pocket'];
  const assignments = plan.filter(({ gate }) => !checks.includes(gate));
  expect(assignments.flatMap(({ gate }) => herdrFiles(files, gate)).sort()).toEqual(files.sort());
  expect(plan.filter(({ key }) => key === 'scope').map(({ gate }) => gate)).toEqual(['accounts-fleet', 'restart', 'revive', 'worker']);
  expect(plan.filter(({ gate }) => checks.includes(gate)).map(({ gate }) => gate).sort()).toEqual(checks.sort());
  expect(verificationPlan({ ships: 'yes' }, 'full', '').map(({ gate }) => gate)).toEqual(['base', 'am']);
  expect(verificationPlan({ ships: 'no' }, 'full', '')).toEqual([]);
});

test('the archived tree carries shared verification inputs across a Bot-only merge', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verification-tree-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const tree = () => execFileSync(process.execPath, ['--eval',
    `import { scopedTree } from ${JSON.stringify(join(root, 'scripts/release-verification.mjs'))}; console.log(scopedTree())`],
    { cwd: dir, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '.');
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-qm', 'fixture');
  };
  try {
    git('init', '-q');
    for (const path of ['herdr', 'apps/bots-dsh', '.github/workflows', 'scripts']) mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, 'herdr/source.js'), 'source');
    writeFileSync(join(dir, 'apps/bots-dsh/package.json'), '{}');
    commit();
    const initial = tree();
    writeFileSync(join(dir, 'apps/bots-dsh/package.json'), '{"change":true}');
    commit();
    expect(tree()).toBe(initial);
    expect(git('ls-tree', '-r', '--name-only', initial)).toBe('herdr/source.js');
    let prior = initial;
    for (const file of ['.github/workflows/release.yml', '.github/node-versions.json', 'scripts/release-gates.sh', 'herdr/source.js']) {
      writeFileSync(join(dir, file), 'changed');
      commit();
      const current = tree();
      expect(current).not.toBe(prior);
      prior = current;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only a successful, executed verification on the same runner image can be reused', () => {
  const job = { name: 'Verify worker key', conclusion: 'success', steps: [{ name: 'Verified on image', conclusion: 'success' }] };
  expect(passed([job], job.name, 'image')).toBe(true);
  expect(passed([job], job.name, 'new-image')).toBe(false);
  expect(passed([job], 'Verify worker different', 'image')).toBe(false);
  expect(passed([{ ...job, conclusion: 'cancelled' }], job.name, 'image')).toBe(false);
  expect(passed([{ ...job, steps: [{ ...job.steps[0], conclusion: 'skipped' }] }], job.name, 'image')).toBe(false);
});

test('only the publisher locks release-cut and its checkout is pinned to successful verification', () => {
  const { jobs } = workflow('release');
  const verify = workflow('release-verify').jobs.verify;
  expect(jobs.cut.needs).toBe('preflight');
  expect(jobs.cut.if).toBe("needs.preflight.outputs.release == 'true'");
  expect(jobs.preflight.uses).toBe('./.github/workflows/release-verify.yml');
  expect(jobs.cut.concurrency).toMatchObject({ group: 'release-cut', queue: 'max' });
  expect(jobs.cut.steps.find(s => s.uses?.includes('checkout@')).with.ref).toBe('${{ needs.preflight.outputs.sha }}');
  expect(verify.steps.find(s => s.uses?.includes('checkout@')).with.ref).toBe('${{ needs.plan.outputs.sha }}');
  expect(verify.permissions).toEqual({ contents: 'read', actions: 'read' });
  expect(verify.concurrency.group).not.toBe('release-cut');
  expect(jobs.cut.steps.find(s => s.id === 'cut').env.RELEASE_CUT_ATTEMPTS).toBe(1);
});

test('publication summary distinguishes the feed, release alone, tagged failure, and successor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publication-summary-'));
  try {
    const file = join(dir, 'summary');
    const dispatched = join(dir, 'dispatch.json');
    writeFileSync(join(dir, 'gh'), [
      '#!/bin/sh', 'case "$*" in',
      '  *head_sha=*) cat "$RUNS";;',
      '  *"/dispatches "*) cat > "$DISPATCH"; echo "$NEW_ID";;',
      '  *) exit 1;;', 'esac', '',
    ].join('\n'));
    chmodSync(join(dir, 'gh'), 0o755);
    function summary(env: Record<string, string>) {
      writeFileSync(file, '');
      execFileSync('bash', [join(root, 'scripts/release-summary.sh')], { env: {
        PATH: dir + ':' + process.env.PATH, GITHUB_REPOSITORY: 'example/repo', GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_STEP_SUMMARY: file, GITHUB_RUN_ID: '1', RUNS: join(dir, 'runs'), DISPATCH: dispatched, NEW_ID: '43', RESULT: 'success', ...env,
      } });
      return readFileSync(file, 'utf8');
    }
    expect(summary({})).toContain('No changes to publish');
    expect(summary({ RESULT: 'failure' })).toContain('did not reach publication');
    expect(summary({ VERSION: '3.4.1', PUBLISHED: 'failure' })).toContain('publication was not confirmed');
    expect(summary({ VERSION: '3.4.1', PUBLISHED: 'success', FEED: 'success' })).toContain('plugin-lane/lane.json.sig');
    expect(summary({ VERSION: '3.4.1', PUBLISHED: 'success', FEED: 'failure' })).toContain('feed publication was not confirmed');
    expect(summary({ VERSION: '3.4.1', PUBLISHED: 'success', PLUGINS: 'true', FEED: 'skipped' })).toContain('signed plugin feed was not posted');
    expect(summary({ VERSION: '3.4.1', PUBLISHED: 'success', FEED: 'skipped' })).toContain('did not include plugins');
    const successor = { SUCCESSOR: 'a'.repeat(40) };
    const active = { id: 42, event: 'push', status: 'in_progress' };
    const runs = (...workflow_runs: object[]) => writeFileSync(join(dir, 'runs'), JSON.stringify({ workflow_runs }));
    runs(active);
    expect(summary(successor)).toContain('Successor release run](https://github.com/example/repo/actions/runs/42)');
    expect(readdirSync(dir)).not.toContain('dispatch.json');
    // A workflow-token index push starts no run. Neither this run nor a cancelled
    // verification is a successor. Starting a new release must return its actual ID.
    runs({ ...active, id: 1 }, { ...active, status: 'completed', conclusion: 'cancelled' });
    expect(summary({ ...successor, PRERELEASE: 'true', DESKTOP: 'false' })).toContain('actions/runs/43)');
    expect(JSON.parse(readFileSync(dispatched, 'utf8'))).toEqual({
      ref: 'dev', return_run_details: true, inputs: { prerelease: 'true', desktop: 'false' },
    });
    rmSync(dispatched);
    runs({ ...active, event: 'workflow_dispatch', id: 43 });
    expect(summary(successor)).toContain('actions/runs/43)');
    expect(readdirSync(dir)).not.toContain('dispatch.json');
    runs();
    expect(() => summary({ ...successor, NEW_ID: '' })).toThrow();
    expect(readFileSync(file, 'utf8')).toContain('Could not confirm a successor');
    const { cut, handoff } = workflow('release').jobs;
    expect(cut.outputs.successor).toContain('steps.cut.outputs.successor');
    expect(handoff.if).toBe("needs.cut.outputs.successor != ''");
    expect(handoff.permissions).toEqual({ actions: 'write', contents: 'read' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('release-verify.yml runs all plugin suites, desktop suite, and boot-check before release cut (F8)', () => {
  const verify = workflow('release-verify') as any;
  const plugins = verify.jobs.plugins;
  expect(plugins).toBeDefined();
  expect(plugins.needs).toBe('plan');
  expect(plugins.if).toBe("needs.plan.outputs.release == 'true'");
  expect(plugins.strategy.matrix.app).toEqual([
    'acp-dsh', 'bots-dsh', 'locale-pt-br-dsh', 'multiuser-dsh', 'vault-dsh', 'welcome-dsh',
  ]);
  const pluginRun = plugins.steps.map((s: any) => s.run ?? '').join('\n');
  expect(pluginRun).toContain('scripts/release-gates.sh plugin');
  expect(pluginRun).toContain('CHROME_BIN');
  expect(pluginRun).toContain('MEMBER_WALL_CASEFOLD_DIR');
  expect(pluginRun).toContain('ELECTRON_BIN');
  expect(pluginRun).toContain('RESERVATION_TWO_USERS');
  expect(pluginRun).toContain('OMNI_CHECKOUT');

  const desktop = verify.jobs.desktop;
  expect(desktop).toBeDefined();
  expect(desktop.needs).toBe('plan');
  expect(desktop.if).toBe("needs.plan.outputs.release == 'true'");
  expect(desktop.steps.map((s: any) => s.run ?? '').join('\n')).toContain('scripts/release-gates.sh desktop');

  const boot = verify.jobs.boot;
  expect(boot).toBeDefined();
  expect(boot.needs).toBe('plan');
  expect(boot.if).toBe("needs.plan.outputs.release == 'true'");
  expect(boot.uses).toBe('./.github/workflows/boot-check.yml');
  expect(boot.with?.ref).toBe('${{ needs.plan.outputs.sha }}');
});

test('boot-check.yml runs full welcome-dsh, bots-dsh, sibling plugins, and desktop suites on candidate Omni (F8)', () => {
  const boot = workflow('boot-check') as any;
  const candidateSteps = (boot.jobs.boot.steps as any[])
    .filter(s => String(s.if ?? '').includes("inputs.omni_version != ''"))
    .map(s => s.run ?? '')
    .join('\n');
  expect(candidateSteps).toContain('scripts/release-gates.sh plugin');
  expect(candidateSteps).toContain('scripts/release-gates.sh desktop');
  for (const app of ['acp-dsh', 'bots-dsh', 'locale-pt-br-dsh', 'multiuser-dsh', 'vault-dsh', 'welcome-dsh']) {
    expect(candidateSteps).toContain(app);
  }
  expect(candidateSteps).toContain('CHROME_BIN');
  expect(candidateSteps).toContain('RESERVATION_TWO_USERS');
});

test('scripts/release-gates.sh plugin and desktop subcommands run lint, tests, and smoke-sharp (F8)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-gates-f8-'));
  try {
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'apps', 'welcome-dsh', 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'apps', 'welcome-dsh', 'dev', 'harness', 'node_modules'), { recursive: true });
    mkdirSync(join(dir, 'apps', 'desktop'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'welcome-dsh', 'scripts', 'build-client.mjs'), '');
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'scripts', 'release-gates.sh'), readFileSync(join(root, 'scripts', 'release-gates.sh'), 'utf8'));
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    const stub = (cmd: string) => {
      writeFileSync(join(dir, 'bin', cmd), `#!/bin/sh\necho "${cmd} $*" >> "${log}"\n`, { mode: 0o755 });
    };
    stub('bun');
    stub('node');
    stub('npm');
    const env = { ...process.env, PATH: `${join(dir, 'bin')}:/usr/bin:/bin` };
    execFileSync('bash', [join(dir, 'scripts', 'release-gates.sh'), 'plugin', 'welcome-dsh'], { cwd: dir, env });
    execFileSync('bash', [join(dir, 'scripts', 'release-gates.sh'), 'desktop'], { cwd: dir, env });
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toEqual([
      'bun install --frozen-lockfile',
      'node scripts/build-client.mjs --check',
      'bun run lint',
      'bun run test',
      'npm ci --no-fund --no-audit',
      'npm test',
      'node scripts/smoke-sharp.mjs --fixture',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
