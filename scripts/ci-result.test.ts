// Run the workflow's actual scripts so the required check cannot silently accept a missing job
// or let a skipped check through without an explicit unchanged-area output from `changes`.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..');
const ci = Bun.YAML.parse(
  readFileSync(join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8'),
) as any;
const aggregate = ci.jobs['ci-result'];
const step = aggregate.steps.find((step: any) => step.name === 'Every job passed');
const paths = ci.jobs.changes.steps.find((step: any) => step.id === 'paths');
const JOBS = Object.keys(ci.jobs).filter((id) => id !== 'ci-result');
const AREAS = Object.keys(ci.jobs.changes.outputs);
const GATED = Object.fromEntries(Object.entries<any>(ci.jobs).flatMap(([id, job]) => {
  const area = job.if?.match(/needs\.changes\.outputs\.(\w+)/)?.[1];
  return area ? [[id, area]] : [];
}));

type Needs = Record<string, { result: string; outputs?: Record<string, string | boolean> }>;

function areaOutputs(value: string) {
  return Object.fromEntries(AREAS.map((area) => [area, value]));
}

// `pages`: what the stand-in `gh` prints for the run's jobs; null makes it fail.
function runResult(event: string, needs: Needs | string, pages: unknown = null) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-result-'));
  try {
    const summary = join(dir, 'summary');
    writeFileSync(summary, '');
    writeFileSync(join(dir, 'pages'), typeof pages === 'string' ? pages : JSON.stringify(pages));
    writeFileSync(join(dir, 'gh'), pages === null ? '#!/bin/sh\nexit 1\n'
      : '#!/bin/sh\n[ "$*" = "api --paginate --slurp the-jobs" ] || exit 64\ncat "$RUNNER_TEMP/pages"\n');
    chmodSync(join(dir, 'gh'), 0o755);
    const result = spawnSync('bash', ['-c', step.run], {
      cwd: REPO,
      encoding: 'utf8',
      env: {
        ...process.env,
        EVENT: event,
        RESULTS: typeof needs === 'string' ? needs : JSON.stringify(needs),
        PATH: `${dir}:${process.env.PATH}`,
        RUN_JOBS: 'the-jobs',
        RUNNER_TEMP: dir,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    return { ...result, summary: readFileSync(summary, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the CI workflow', () => {
  test('requests checks for dev merge groups and keeps the PR and push triggers', () => {
    expect(ci.on.merge_group).toEqual({ branches: ['dev'], types: ['checks_requested'] });
    expect(ci.on.pull_request === null || ci.on.pull_request === '').toBe(true);
    expect(ci.on.push.branches).toEqual(['dev', 'main']);
    expect(ci.concurrency).toEqual({
      group: "ci-${{ github.event_name == 'schedule' && 'nightly-' || '' }}${{ github.ref }}",
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
  });

  test.each([['bots-dsh', 4], ['acp-dsh', 2]] as const)(
    'runs every %s shard once without an unsharded matrix entry',
    (plugin, count) => {
      const { app, include } = ci.jobs.plugin.strategy.matrix;
      const entries = include as { app: string; shard?: string }[];
      const shards = entries.filter((entry) => entry.app === plugin).map((entry) => entry.shard);
      expect(app).not.toContain(plugin);
      expect(shards.sort()).toEqual(Array.from({ length: count }, (_, i) => `${i + 1}/${count}`));
    },
  );

  test('passes each shard to the guarded Node runner before the test glob', () => {
    const step = ci.jobs.plugin.steps.find((step: any) => step.id === 'test_shard');
    expect(step.env.TEST_SHARD).toBe('${{ matrix.shard }}');
    expect(step.env.TEST_TIMEOUT).toBe("${{ matrix.app == 'bots-dsh' && '120000' || '' }}");
    expect(step.run).toContain('args=(--import ./test/harness-resolve.mjs --test --test-shard="${TEST_SHARD}")');
    expect(step.run).toContain('node ../../scripts/test-guard.mjs "${args[@]}" "test/*.test.js"');
  });

  test('uses the default Pocket debug key on merge groups', () => {
    const debugKey = ci.jobs.pocket.steps.find((step: any) => step.id === 'debug_key');
    expect(debugKey.name).toBe('Materialize the shared debug keystore');
    expect(debugKey.if).toBe("github.event_name != 'merge_group'");
  });
});

describe('the CI result job', () => {
  test('runs last, always reads every other job, and knows which jobs can skip', () => {
    expect(aggregate.name).toBe('CI result');
    expect(aggregate.if).toBe('always()');
    expect(Object.keys(ci.jobs).at(-1)).toBe('ci-result');
    expect(new Set(aggregate.needs).size).toBe(aggregate.needs.length);
    expect(aggregate.needs).toEqual(JOBS);
    expect(step.env.EVENT).toBe('${{ github.event_name }}');
    expect(step.env.RESULTS).toBe('${{ toJSON(needs) }}');
    const gated = [...step.run.matchAll(/^\s*\[([\w-]+)\]=([\w-]+)$/gm)];
    expect(gated).toHaveLength(Object.keys(GATED).length);
    expect(Object.fromEntries(gated.map(([, id, area]) => [id, area]))).toEqual(GATED);
  });

  for (const event of ['pull_request', 'push', 'workflow_dispatch', 'merge_group']) {
    test(`passes when every job succeeds on ${event}`, () => {
      const needs = Object.fromEntries(JOBS.map((id) => [id, { result: 'success' }]));
      const result = runResult(event, needs);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('| job | result |');
      expect(result.stdout).toContain('| boot | success |');
      expect(result.summary).toBe(result.stdout);
    });
  }

  test('passes a pull request that skips an unchanged area', () => {
    const result = runResult('pull_request', {
      changes: { result: 'success', outputs: { link: 'false' } },
      'pocket-link': { result: 'skipped' },
      'pocket-link-required': { result: 'success' },
    });
    expect(result.status).toBe(0);
    expect(result.summary).toContain('| pocket-link | skipped |');
  });

  test('passes a docs-only pull request with all gated jobs skipped', () => {
    const needs = Object.fromEntries(JOBS.map((id) => [
      id, { result: Object.hasOwn(GATED, id) ? 'skipped' : 'success' },
    ]));
    const result = runResult('pull_request', {
      ...needs,
      changes: { result: 'success', outputs: areaOutputs('false') },
    });
    expect(result.status).toBe(0);
  });

  for (const event of ['pull_request', 'push', 'workflow_dispatch', 'merge_group']) {
    test(`accepts a skip for unchanged Boot only on pull_request (event: ${event})`, () => {
      const needs = Object.fromEntries(JOBS.map((id) => [id, { result: 'success' }]));
      const result = runResult(event, {
        ...needs,
        changes: { result: 'success', outputs: { boot: 'false' } },
        boot: { result: 'skipped' },
      });
      expect(result.status).toBe(event === 'pull_request' ? 0 : 1);
      expect(result.stdout).toContain('| boot | skipped |');
      if (event !== 'pull_request') expect(result.stdout).toMatch(/::error::.*boot \(skipped\)/);
    });
  }

  const MAC_ONLY = Object.keys(GATED).filter((id) => String(ci.jobs[id]['runs-on']).startsWith('macos'));
  test('every Mac-only job has an area of its own', () => {
    expect(MAC_ONLY).toHaveLength(4);
    expect(new Set(MAC_ONLY.map((id) => GATED[id])).size).toBe(4);
  });

  for (const event of ['pull_request', 'push', 'schedule', 'workflow_dispatch', 'merge_group']) {
    test.each(MAC_ONLY)(`accepts a skip of unchanged %s only on a pull request or push (event: ${event})`, (id) => {
      const needs = Object.fromEntries(JOBS.map((job) => [job, { result: 'success' }]));
      const skip = (output: string) => runResult(event, {
        ...needs,
        changes: { result: 'success', outputs: { [GATED[id]]: output } },
        [id]: { result: 'skipped' },
      });
      expect(skip('false').status).toBe(event === 'pull_request' || event === 'push' ? 0 : 1);
      const changed = skip('true');
      expect(changed.status).toBe(1);
      expect(changed.stdout).toContain(`${id} (skipped)`);
    });
  }

  test('fails a skipped ungated job on a pull request', () => {
    const result = runResult('pull_request', {
      changes: { result: 'success', outputs: areaOutputs('false') },
      repo: { result: 'skipped' },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/::error::.*repo \(skipped\)/);
  });

  test('fails a skipped area on a pull request without the string false', () => {
    for (const outputs of [{ pocket: 'true' }, { pocket: false }, { herdr: 'false' }]) {
      const result = runResult('pull_request', {
        changes: { result: 'success', outputs },
        pocket: { result: 'skipped' },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(/::error::.*pocket \(skipped\)/);
    }
  });

  for (const status of ['failure', 'cancelled', 'unknown']) {
    test(`fails and names the plugin matrix with result ${status}`, () => {
      const result = runResult('pull_request', { plugin: { result: status } });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::');
      expect(result.stdout).toContain(`plugin (${status})`);
      expect(result.summary).toContain(`| plugin | ${status} |`);
    });
  }

  describe('a job GitHub never gave a machine (abandoned)', () => {
    // As the API lists them: run 49586954350's Mac jobs, and a passed one.
    const mac = (extra = {}) => ({
      name: 'usagemeter (macos-latest)', conclusion: 'cancelled', runner_id: 0, steps: [], labels: ['macos-latest'], ...extra,
    });
    const passed = { name: 'usagemeter (ubuntu-24.04)', conclusion: 'success', runner_id: 7, steps: [{}], labels: ['ubuntu-24.04'] };
    const self = { name: 'CI result', conclusion: null, runner_id: 9, steps: [{}], labels: ['ubuntu-24.04'] };
    const needs = { changes: { result: 'success' }, usagemeter: { result: 'abandoned' } };
    // Two pages, each with the count of the whole list, as GitHub sends them.
    const list = (...jobs: object[]) => {
      const all = [passed, self, ...jobs].map((job, id) => ({ id, ...job }));
      return [all.slice(0, 2), all.slice(2)].map(page => ({ total_count: all.length, jobs: page }));
    };
    const run = (event: string, ...jobs: object[]) => runResult(event, needs, list(...jobs));

    test('may read the run\'s jobs, and nothing else', () => {
      expect(aggregate.permissions).toEqual({ actions: 'read' });
      expect(step.env.RUN_JOBS).toBe('repos/${{ github.repository }}/actions/runs/${{ github.run_id }}/attempts/${{ github.run_attempt }}/jobs?per_page=100');
      expect(step.env.GH_TOKEN).toBe('${{ github.token }}');
    });

    for (const event of ['pull_request', 'push', 'schedule', 'workflow_dispatch', 'merge_group']) {
      test(`a missing Mac is reported as not run on a pull request or push, and fails elsewhere (event: ${event})`, () => {
        const result = run(event, mac());
        const allowed = event === 'pull_request' || event === 'push';
        expect(result.status).toBe(allowed ? 0 : 1);
        if (!allowed) return void expect(result.stdout).toContain('usagemeter (abandoned)');
        expect(result.stdout).toContain('::warning::Not run, GitHub had no Mac for it: usagemeter (macos-latest)');
        expect(result.summary).toContain('| usagemeter (macos-latest) | not run: GitHub had no Mac for it |');
      });
    }

    test.each([
      ['its Linux leg failed', { ...passed, conclusion: 'failure' }],
      ['a Mac leg ran and failed', mac({ conclusion: 'failure', runner_id: 5, steps: [{}] })],
      ['a Mac leg was cancelled after it started', mac({ runner_id: 5, steps: [{}] })],
      ['a Mac job without a machine failed', mac({ conclusion: 'failure' })],
      ['a Mac job was cancelled on its machine', mac({ runner_id: 5 })],
      ['a Mac job was cancelled after a step', mac({ steps: [{}] })],
      ['a Linux job never got a machine', mac({ name: 'usagemeter (ubuntu-24.04)', labels: ['ubuntu-24.04'] })],
      ['a job names no machine', mac({ labels: [] })],
      ['a job asked for more than a macOS label', mac({ labels: ['macos-15', 'self-hosted'] })],
      ['a job ended neutral', { ...passed, conclusion: 'neutral' }],
      ['a job with a similar name failed', { ...passed, name: 'CI results page', conclusion: 'failure' }],
      ['another job took this one\'s name and failed', { ...self, conclusion: 'failure' }],
      ['a job timed out', { ...passed, conclusion: 'timed_out' }],
      ['a job has no result', { ...passed, conclusion: null }],
    ])('still fails beside a missing Mac when %s', (_, job: any) => {
      const result = run('pull_request', mac({ name: 'missing one' }), job);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`::error::CI jobs did not pass: ${job.name}`);
    });

    test('still fails a push for a job that was cancelled or failed', () => {
      for (const result of ['cancelled', 'failure']) {
        expect(runResult('push', { ...needs, usagemeter: { result } }, list(mac())).status).toBe(1);
      }
    });

    test('still fails for another job\'s own failure', () => {
      const result = runResult('pull_request', { ...needs, repo: { result: 'failure' } }, list(mac()));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('repo (failure)');
    });

    const [first, second] = list(mac());
    test.each([
      ['cannot be read', null],
      ['are empty', ''],
      ['are not JSON', 'not json'],
      ['have no page', []],
      ['have a page without jobs', [{}]],
      ['show none unfinished', list()],
      ['miss a page', [{ ...first, jobs: [...first.jobs, ...second.jobs], total_count: 4 }]],
      ['have no count', [{ jobs: [...first.jobs, ...second.jobs] }]],
      ['repeat a job in place of another', [{ total_count: 4, jobs: [...first.jobs, ...second.jobs, ...second.jobs] }]],
      ['repeat a job beside a count that agrees', [{ total_count: 3, jobs: [...first.jobs, ...second.jobs, ...second.jobs] }]],
      ['change count between pages', [first, { ...second, total_count: 4 }]],
      ['do not show this job', [{ total_count: 2, jobs: [{ id: 0, ...passed }, { id: 1, ...mac() }] }]],
      ['show this job twice', list(mac(), self)],
    ])('fails when the run\'s jobs %s', (_, pages: unknown) => {
      const result = runResult('pull_request', needs, pages);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('usagemeter (abandoned, and the run\'s jobs could not be read in full)');
    });

    test('fails when two jobs never got a machine and the list shows one', () => {
      const result = runResult('push', { ...needs, 'acp-macos': { result: 'abandoned' } }, list(mac()));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('usagemeter acp-macos (abandoned, and the run\'s jobs could not be read in full)');
      expect(runResult('push', { ...needs, 'acp-macos': { result: 'abandoned' } }, list(mac(), mac({ name: 'acp' }))).status).toBe(0);
    });

    test('names a Linux job that never got a machine when no Mac is missing', () => {
      const result = run('pull_request', mac({ name: 'usagemeter (ubuntu-24.04)', labels: ['ubuntu-24.04'] }));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::CI jobs did not pass: usagemeter (ubuntu-24.04)');
    });

    test('is the only job with its name', () => {
      expect(Object.values(ci.jobs as Record<string, any>).filter((job) => job.name === 'CI result')).toHaveLength(1);
    });
  });

  test('fails a prerequisite failure and a skipped dependent', () => {
    const result = runResult('pull_request', {
      changes: { result: 'failure' },
      pocket: { result: 'skipped' },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/::error::.*changes \(failure\).*pocket \(skipped\)/);
  });

  test('fails on absent, empty or invalid results', () => {
    for (const needs of ['', '{}', 'not json']) {
      const result = runResult('pull_request', needs);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::');
    }
  });
});

function git(dir: string, ...args: string[]) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=ci', '-c', 'user.email=ci@example.com', ...args],
    { cwd: dir, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function changedAreas(dir: string, event: string, base: string, head: string) {
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-c', paths.run], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...ci.env,
      BASE: base,
      EVENT: event,
      HEAD_SHA: head,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    },
  });
  if (result.status !== 0 || result.stdout.includes('::error::')) {
    throw new Error(`the changes script failed: ${result.stdout}${result.stderr}`);
  }
  const lines = readFileSync(output, 'utf8').trim().split('\n').filter(Boolean);
  return Object.fromEntries(lines.map((line) => line.split('=')));
}

test('a docs-only diff skips all areas on a pull request and checks all on a merge group', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-result-git-'));
  try {
    git(dir, 'init', '-q');
    mkdirSync(join(dir, 'docs'));
    const doc = join(dir, 'docs', 'example.md');
    writeFileSync(doc, '# Example\n');
    git(dir, 'add', 'docs/example.md');
    git(dir, 'commit', '-q', '-m', 'base');
    const base = git(dir, 'rev-parse', 'HEAD');
    writeFileSync(doc, '# Updated example\n');
    git(dir, 'commit', '-q', '-am', 'docs only');
    const head = git(dir, 'rev-parse', 'HEAD');

    expect(changedAreas(dir, 'pull_request', base, head)).toEqual(areaOutputs('false'));
    expect(changedAreas(dir, 'merge_group', base, head)).toEqual(areaOutputs('true'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
