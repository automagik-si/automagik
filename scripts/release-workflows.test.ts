// The release workflows' shell, run as written with a fake gh: the desktop build keeps the cut's
// signed lane on the release, the cut retries the lane's upload to its versioned release, the cut
// publishes with flags that add up (a prerelease plugin or herdr patch stays a prerelease), the
// cut's decision to release at all is the diff's rather than the subjects' (#767), and the cut
// posts the herdr lane and the am lane blind only when nothing is posted yet, and every release
// packs am and checks am's key before it tags.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import * as amLane from './am-lane';
import * as meterLane from './meter-lane';
import { KEY_ID } from './lane';
import { pluginNames } from './release-plugins';

const workflow = (name: string) => readFileSync(join(import.meta.dir, '..', '.github', 'workflows', name), 'utf8').split('\n');
// The cut's lane decision and gates moved into scripts/ (#668), so the cut can re-run them on a
// moved dev; the shell is still tested as written.
const script = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8').split('\n');

function bash(script: string, args: string[] = [], env: Record<string, string> = {}, cwd = process.cwd()) {
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`, 'bash', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } });
  return { status: run.status, out: run.stdout, err: run.stderr };
}

// The `run: |` block of the step named `name`, dedented.
function runOf(lines: string[], name: string): string {
  const at = lines.findIndex(line => line.trim() === `- name: ${name}`);
  if (at < 0) return '';
  const run = lines.findIndex((line, i) => i > at && line.trim() === 'run: |');
  if (run < 0) return '';
  const base = lines[run].length - lines[run].trimStart().length;
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && line.length - line.trimStart().length <= base) break;
    body.push(line);
  }
  const by = Math.min(...body.filter(line => line.trim() !== '').map(line => line.length - line.trimStart().length));
  return body.map(line => line.slice(by)).join('\n');
}

// A fake gh: `release view` answers the release's assets (or says it is missing), the publish
// calls are logged, and every call is recorded.
function fakeGh(options: { feeds?: string[]; assets?: string[]; missing?: boolean; failView?: string; failDispatch?: boolean; failIssue?: boolean; latest?: string; failLatest?: number; failEdit?: number; jobs?: object[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-retry-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'assets', 'Automagik-9.9.9-mac-arm64.dmg'), 'dmg');
  writeFileSync(join(dir, 'assets', 'latest-mac.yml'), 'feed');
  const log = join(dir, 'gh.log');
  const published = join(dir, 'published');
  writeFileSync(log, '');
  writeFileSync(published, (options.assets ?? options.feeds ?? []).map(name => `${name}\n`).join(''));
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `echo "\${*//$'\\n'/ }" >> "${log}"`,
    'case "$*" in',
    options.failIssue ? "  'issue create '*) exit 1 ;;" : "  'issue create '*) : ;;",
    '  *"release view v9.9.9"*)',
    options.missing || options.failView ? `    echo ${JSON.stringify(options.failView ?? 'release not found')} >&2; exit 1` : '    :',
    '    case "$*" in',
    `      *"--json assets"*) cat "${published}" ;;`,
    '    esac',
    '    ;;',
    '  *"workflow run desktop-build.yml"*)',
    options.failDispatch ? '    exit 1' : '    :',
    '    ;;',
    '  *"release download v9.9.9"*) : ;;',
    '  *"release delete-asset v9.9.9"*) : ;;',
    '  *"release upload v9.9.9"*) : ;;',
    `  *"release edit v9.9.9"*) (( $(grep -c 'release edit' "${log}") > ${options.failEdit ?? 0} )) || { echo 'HTTP 502' >&2; exit 1; } ;;`,
    // The jobs of a run, read through the workflow's own jq filter.
    '  "api repos/owner/repo/actions/runs/7/attempts/1/jobs?per_page=100 --jq "*)',
    options.jobs ? `    jq -r "$4" <<< '${JSON.stringify({ jobs: options.jobs })}' ;;` : "    echo 'gh: Server Error (HTTP 502)' >&2; exit 1 ;;",
    '  "api repos/owner/repo/releases/latest --jq .tag_name")',
    `    (( $(grep -c 'releases/latest' "${log}") > ${options.failLatest ?? 0} )) || { echo 'gh: Server Error (HTTP 502)' >&2; exit 1; }`,
    options.latest === '' ? "    echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;" : `    echo ${options.latest ?? 'v9.9.8'} ;;`,
    '  *"release create v9.9.9"*) : ;;',
    '  *) echo "unexpected gh: $*" >&2; exit 64 ;;',
    'esac',
  ].join('\n');
  writeFileSync(join(bin, 'gh'), script);
  chmodSync(join(bin, 'gh'), 0o755);
  // No test waits: a step's sleep goes to the log.
  writeFileSync(join(bin, 'sleep'), `#!/usr/bin/env bash\necho "sleep $*" >> "${log}"\n`, { mode: 0o755 });
  return {
    output: () => { try { return readFileSync(join(dir, 'output'), 'utf8'); } catch { return ''; } },
    run: (script: string, env: Record<string, string> = {}) => bash(script, [], { GITHUB_OUTPUT: join(dir, 'output'), PATH: `${bin}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo', VERSION: '9.9.9', TAG: 'v9.9.9', SHA: '0123456789012345678901234567890123456789', PRERELEASE: 'false', WINDOWS: 'false', ...env }, dir),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// What GitHub's API says of the desktop builds of a run: v3.207.0's Mac build, that no runner took,
// one that ran and failed, and one stopped while it ran (its own time limit).
const steps = [{ name: 'Set up job' }];
const linuxBuilt = { name: 'Release / Desktop / Build (linux)', conclusion: 'success', steps };
const macUntaken = { name: 'Release / Desktop / Build (mac)', conclusion: 'cancelled', steps: [] };
const macFailed = { ...macUntaken, conclusion: 'failure', steps };
const macStopped = { ...macUntaken, steps };
const linuxFailed = { ...linuxBuilt, conclusion: 'failure' };
const windowsUntaken = { ...macUntaken, name: 'Release / Desktop / Build (windows)' };
const publishRefused = { name: 'Release / Desktop / Publish v9.9.9', conclusion: 'failure', steps: [...steps, { name: 'Every download is there', conclusion: 'failure' }] };
const inRun = { GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1' };

// A job's `if`, answered for given results. The ones tested here use only operators JavaScript shares.
function jobRuns(condition: string, { cancelled = false, needs = {}, inputs = {}, event = 'push', steps = {} }: { cancelled?: boolean; needs?: object; inputs?: object; event?: string; steps?: object }): boolean {
  const source = condition.replace(/^\$\{\{|\}\}$/g, '');
  return Boolean(new Function('cancelled', 'always', 'needs', 'inputs', 'github', 'steps', `return (${source})`)(() => cancelled, () => true, needs, inputs, { event_name: event }, steps));
}

describe('the desktop build adding its files to an existing release', () => {
  const lines = workflow('desktop-build.yml');
  const step = lines.findIndex(line => line.includes('name: Add the builds to the release'));
  const keep = lines.slice(step).find(line => /^\s*case "\$\{name\}" in .*\) continue ;; esac$/.test(line));

  test('keeps the cut\'s own files and its signed lane, and lets the rest go', () => {
    expect(step).toBeGreaterThan(-1);
    expect(keep).toBeDefined();
    const names = ['lane.json', 'lane.json.sig', 'automagik-bots-dsh-9.9.9.tgz', 'plugins.json', 'PLUGINS.SHA256SUMS', 'Automagik-9.9.9-arm64.dmg', 'lane.json.old',
      'usagemeter-darwin-arm64', 'usagemeter-darwin-x86_64', 'usagemeter-linux-x86_64', 'usagemeter-linux-aarch64', 'usagemeter.SHA256SUMS', 'meter.json', 'meter.json.sig', 'SHA256SUMS'];
    const run = bash(`for name in "$@"; do\n${keep}\necho "\${name}"\ndone`, names);
    expect(run.status).toBe(0);
    // The meter's binaries, their sums and signed pointer are the meter jobs' own (release.yml): spared.
    expect(run.out.trim().split('\n')).toEqual(['Automagik-9.9.9-arm64.dmg', 'lane.json.old', 'SHA256SUMS']);
  });
});

describe('the desktop publish refusing a second feed', () => {
  const lines = workflow('desktop-build.yml');
  const parsed = Bun.YAML.parse(lines.join('\n')) as any;
  const publish = runOf(lines, 'Add the builds to the release');

  test('reads the release and checks its feed immediately before the upload', () => {
    expect(publish).toContain('already carries');
    expect(publish).toContain('replace=true');
    expect(publish.indexOf('latest(-mac|-linux)')).toBeGreaterThan(-1);
    expect(publish.indexOf('latest(-mac|-linux)')).toBeLessThan(publish.indexOf('gh release upload'));
    const step = lines.findIndex(line => line.trim() === '- name: Add the builds to the release');
    expect(lines.slice(step, step + 8).map(line => line.trim())).toContain('REPLACE: ${{ inputs.replace }}');
    expect(parsed.jobs.release.concurrency).toEqual({ group: 'desktop-publish', queue: 'max', 'cancel-in-progress': false });
    expect(parsed.on.workflow_call.inputs.replace.default).toBe(false);
    expect(parsed.on.workflow_dispatch.inputs.replace.default).toBe(false);
  });

  test('a release that already carries a feed is refused before any upload', () => {
    const gh = fakeGh({ assets: ['latest-mac.yml'] });
    try {
      const run = gh.run(publish, { REPLACE: 'false' });
      expect(run.status).toBe(1);
      expect(run.out).toContain('v9.9.9 already carries latest-mac.yml');
      expect(run.out).toContain('replace=true');
      expect(gh.calls().some(call => call.startsWith('release upload'))).toBe(false);
      expect(gh.calls().some(call => call.startsWith('release create'))).toBe(false);
    } finally {
      gh.cleanup();
    }
  });

  test('no feed publishes, and a release that does not exist yet is created', () => {
    const clean = fakeGh({ assets: [] });
    try {
      const run = clean.run(publish, { REPLACE: 'false' });
      expect(run.status).toBe(0);
      expect(clean.calls()).toContain('release upload v9.9.9 assets/Automagik-9.9.9-mac-arm64.dmg assets/latest-mac.yml --clobber --repo owner/repo');
    } finally {
      clean.cleanup();
    }
    const missing = fakeGh({ missing: true });
    try {
      const run = missing.run(publish, { REPLACE: 'false' });
      expect(run.status).toBe(0);
      expect(missing.calls().some(call => call.startsWith('release create v9.9.9'))).toBe(true);
      expect(missing.calls().some(call => call.startsWith('release upload'))).toBe(false);
    } finally {
      missing.cleanup();
    }
  });

  test('a retry never brings back a release that was withdrawn', () => {
    const step = (Bun.YAML.parse(workflow('desktop-build.yml').join('\n')) as any).jobs.release.steps.find((step: { name?: string }) => step.name === 'Add the builds to the release');
    expect(step.env.ATTEMPT).toBe('${{ inputs.attempt }}');
    for (const prerelease of ['false', 'true']) {
      const gh = fakeGh({ missing: true });
      try {
        const run = gh.run(publish, { REPLACE: 'false', ATTEMPT: '1', PRERELEASE: prerelease });
        expect(run.status).toBe(1);
        expect(run.out).toContain('::error ::v9.9.9 is gone, and this build is a retry');
        expect(gh.calls().length).toBe(1);
      } finally {
        gh.cleanup();
      }
    }
    const first = fakeGh({ missing: true }), there = fakeGh({ assets: [] });
    try {
      expect(first.run(publish, { REPLACE: 'false', ATTEMPT: '0' }).status).toBe(0);
      expect(there.run(publish, { REPLACE: 'false', ATTEMPT: '1' }).status).toBe(0);
      expect(there.calls().some(call => call.startsWith('release upload v9.9.9'))).toBe(true);
    } finally {
      first.cleanup();
      there.cleanup();
    }
  });

  test('any other failed read stops the publish: no feed is assumed from an API error', () => {
    const gh = fakeGh({ failView: 'HTTP 500: server error' });
    try {
      const run = gh.run(publish, { REPLACE: 'false' });
      expect(run.status).toBe(1);
      expect(run.out).toContain('::error ::could not read v9.9.9: HTTP 500: server error');
      expect(gh.calls().some(call => call.startsWith('release upload'))).toBe(false);
    } finally {
      gh.cleanup();
    }
  });

  test('a deliberate replace=true rebuild uploads over the feed', () => {
    const gh = fakeGh({ assets: ['latest-mac.yml'] });
    try {
      const run = gh.run(publish, { REPLACE: 'true' });
      expect(run.status).toBe(0);
      expect(gh.calls()).toContain('release upload v9.9.9 assets/Automagik-9.9.9-mac-arm64.dmg assets/latest-mac.yml --clobber --repo owner/repo');
    } finally {
      gh.cleanup();
    }
  });
});

describe('the desktop publish marking the release Latest', () => {
  const publish = runOf(workflow('desktop-build.yml'), 'Add the builds to the release');
  const edit = (flag: string) => `release edit v9.9.9 --prerelease=false ${flag} --repo owner/repo`;
  const published = (options: Parameters<typeof fakeGh>[0], env: Record<string, string> = {}) => {
    const gh = fakeGh(options);
    try {
      const run = gh.run(publish, { REPLACE: 'false', ...env });
      return { ...run, calls: gh.calls() };
    } finally {
      gh.cleanup();
    }
  };

  test('after the upload, over an older Latest, itself or none', () => {
    for (const latest of ['v9.9.8', 'v9.9.9', 'v9.8.10', '']) {
      const { status, calls } = published({ assets: [], latest });
      expect(status).toBe(0);
      expect(calls.at(-1)).toBe(edit('--latest'));
      expect(calls.findIndex(call => call.startsWith('release upload'))).toBeLessThan(calls.length - 1);
    }
  });

  test('never over a newer one: a late retry leaves Latest where it is', () => {
    for (const latest of ['v9.9.10', 'v9.10.0', 'v10.0.0']) {
      expect(published({ assets: [], latest }).calls.at(-1)).toBe(edit('--latest=false'));
      const created = published({ missing: true, latest }).calls.at(-1)!;
      expect(created).toStartWith('release create v9.9.9');
      expect(created).toContain(' --latest=false ');
    }
  });

  test('an unreadable Latest creates no release', () => {
    const { status, calls } = published({ missing: true, failLatest: 1 });
    expect(status).not.toBe(0);
    expect(calls.some(call => call.startsWith('release create'))).toBe(false);
  });

  test('a prerelease is never Latest', () => {
    const { calls } = published({ assets: [] }, { PRERELEASE: 'true' });
    expect(calls.at(-1)).toBe('release edit v9.9.9 --prerelease --repo owner/repo');
  });

  test('a passing GitHub error is tried again, and a lasting one fails, saying what to run', () => {
    for (const fail of [{ failEdit: 2 }, { failLatest: 2 }]) {
      const { status, calls } = published({ assets: [], ...fail });
      expect(status).toBe(0);
      expect(calls.at(-1)).toBe(edit('--latest'));
      expect(calls.filter(call => call.startsWith('sleep'))).toEqual(['sleep 10', 'sleep 20']);
    }
    for (const fail of [{ failEdit: 3 }, { failLatest: 3 }]) {
      const { status, out } = published({ assets: [], ...fail });
      expect(status).toBe(1);
      expect(out).toContain('::error ::v9.9.9 has its downloads but is not marked Latest');
    }
  });
});

describe('repeating a build no runner took', () => {
  const lines = workflow('desktop-build.yml');
  const parsed = Bun.YAML.parse(lines.join('\n')) as any;
  const job = parsed.jobs.repeat;
  const repeat = runOf(lines, 'Wait, then dispatch the next attempt');
  const next = (attempt: number) =>
    `workflow run desktop-build.yml --repo owner/repo --ref dev -f ref=v9.9.9 -f publish=true -f replace=false -f prerelease=false -f attempt=${attempt}`;

  test('only after an automatic retry whose build did not succeed', () => {
    const runs = ({ attempt = 1, build = 'cancelled', release = 'failure', publish = true, replace = false, windows = false, cancelled = false } = {}) =>
      jobRuns(job.if, { cancelled, inputs: { attempt, publish, replace, windows }, needs: { version: { result: 'success' }, build: { result: build }, release: { result: release } } });
    expect(runs()).toBe(true);
    expect(runs({ attempt: 0 })).toBe(false); // A person's dispatch, or release.yml's own call.
    expect(runs({ build: 'failure' })).toBe(true); // The step reads the jobs to tell why.
    expect(runs({ build: 'success' })).toBe(false);
    expect(runs({ release: 'success' })).toBe(false);
    expect(runs({ publish: false })).toBe(false);
    expect(runs({ replace: true })).toBe(false); // By hand only: the next attempt would drop them.
    expect(runs({ windows: true })).toBe(false);
    expect(runs({ cancelled: true })).toBe(false);
    for (const trigger of ['workflow_call', 'workflow_dispatch']) expect(parsed.on[trigger].inputs.attempt.default).toBe(0);
  });

  test('its caller grants what it asks for: GitHub starts no run otherwise', () => {
    const caller = Bun.YAML.parse(workflow('release.yml').join('\n')) as any;
    for (const { permissions } of Object.values(parsed.jobs) as any[]) {
      for (const [scope, access] of Object.entries(permissions)) {
        expect(['write', access]).toContain(caller.jobs.desktop.permissions[scope]);
      }
    }
    const daily = Bun.YAML.parse(workflow('follow-omni.yml').join('\n')) as any;
    expect(daily.jobs.release.permissions).toMatchObject(caller.jobs.desktop.permissions);
  });

  test('a build that ran is not repeated, whatever it ended as; unreadable jobs fail', () => {
    for (const [jobs, status] of [[[linuxBuilt, macFailed], 0], [[linuxBuilt, macStopped], 0], [[linuxFailed, macUntaken], 0],
      [[linuxBuilt, { ...macUntaken, conclusion: 'skipped' }], 0], [[linuxBuilt, macFailed, windowsUntaken], 0], [undefined, 1]] as const) {
      const gh = fakeGh({ feeds: [], jobs: jobs as object[] | undefined });
      try {
        const run = gh.run(repeat, { ATTEMPT: '1', ...inRun });
        expect(run.status).toBe(status);
        if (jobs) expect(run.out).toContain('::warning ::a build of v9.9.9 ran and did not succeed');
        expect(gh.calls()).toHaveLength(1);
      } finally {
        gh.cleanup();
      }
    }
  });

  test('waits longer, eight attempts at most over about a day, inside the job\'s own limit', () => {
    const waits: number[] = [];
    for (const attempt of [1, 2, 3, 4, 5, 6, 7]) {
      const gh = fakeGh({ feeds: [], jobs: [linuxBuilt, macUntaken] });
      try {
        expect(gh.run(repeat, { ATTEMPT: String(attempt), ...inRun }).status).toBe(0);
        waits.push(Number(gh.calls()[1].replace('sleep ', '')) / 3600);
        expect(gh.calls().at(-1)).toBe(next(attempt + 1));
      } finally {
        gh.cleanup();
      }
    }
    expect(waits).toEqual([1, 2, 4, 4, 4, 4, 4]);
    expect(job['timeout-minutes']).toBeGreaterThan(Math.max(...waits) * 60);
    expect(job['timeout-minutes']).toBeLessThan(360); // GitHub stops a hosted job at 6 hours.
    const last = fakeGh({ feeds: [], jobs: [linuxBuilt, macUntaken] });
    try {
      const run = last.run(repeat, { ATTEMPT: '8', ...inRun });
      expect(run.status).toBe(1);
      expect(run.out).toContain('gh workflow run desktop-build.yml --ref dev -f ref=v9.9.9 -f prerelease=false -f attempt=1');
      expect(run.out).toContain('::error ::giving up on v9.9.9');
      expect(last.calls()).toHaveLength(1);
    } finally {
      last.cleanup();
    }
  });

  test('a prerelease stays one', () => {
    const gh = fakeGh({ feeds: [], jobs: [linuxBuilt, macUntaken] });
    try {
      expect(gh.run(repeat, { ATTEMPT: '1', PRERELEASE: 'true', ...inRun }).status).toBe(0);
      expect(gh.calls().at(-1)).toContain('-f prerelease=true -f attempt=2');
    } finally {
      gh.cleanup();
    }
  });

  test('a feed that came meanwhile, or a failed read, dispatches nothing', () => {
    for (const [options, status] of [[{ feeds: ['latest-mac.yml'] }, 0], [{ failView: 'HTTP 500: server error' }, 1]] as const) {
      const gh = fakeGh({ ...options, jobs: [linuxBuilt, macUntaken] } as Parameters<typeof fakeGh>[0]);
      try {
        expect(gh.run(repeat, { ATTEMPT: '1', ...inRun }).status).toBe(status);
        expect(gh.calls().some(call => call.startsWith('workflow run'))).toBe(false);
      } finally {
        gh.cleanup();
      }
    }
  });
});

// v3.207.0, replayed through the workflows' own shell and conditions against one made-up GitHub that
// remembers its releases: the cut, a desktop build whose Mac leg no runner took, its retries, and
// the build that succeeds at last.
describe('a full release whose Mac build gets no runner', () => {
  test('leaves the last complete release as Latest, is retried, and becomes Latest once its downloads are there', () => {
    const release = workflow('release.yml'), desktop = workflow('desktop-build.yml');
    const jobs = (Bun.YAML.parse(release.join('\n')) as any).jobs, desktopJobs = (Bun.YAML.parse(desktop.join('\n')) as any).jobs;
    const dir = mkdtempSync(join(tmpdir(), 'release-replay-'));
    try {
      for (const folder of ['bin', 'release', 'v9.8.0', 'assets']) mkdirSync(join(dir, folder));
      writeFileSync(join(dir, 'release/plugins.json'), '{}');
      writeFileSync(join(dir, 'v9.8.0/Automagik-Mac.dmg'), 'dmg');
      writeFileSync(join(dir, 'latest'), 'v9.8.0\n');
      writeFileSync(join(dir, 'dispatched'), '');
      writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs: [linuxBuilt, macUntaken, publishRefused] }));
      // A release is a folder of its files. Without --latest=false, GitHub makes a new one Latest.
      writeFileSync(join(dir, 'bin/gh'), `#!/usr/bin/env bash
set -euo pipefail
cd "${dir}"
case "$1 $2" in
  "release create"|"release upload"|"release edit")
    mkdir -p "$3"
    for arg in "\${@:4}"; do if [[ -f "$arg" ]]; then cp "$arg" "$3/"; fi; done
    if [[ "$2" != upload && " $* " != *" --latest=false "* ]]; then echo "$3" > latest; fi ;;
  "release view") ls "$3" ;;
  "release download") : ;;
  "api repos/owner/repo/releases/latest") cat latest ;;
  "api repos/owner/repo/actions/runs/7/attempts/1/jobs?per_page=100") jq -r "$4" jobs.json ;;
  "workflow run") echo "$*" >> dispatched ;;
  "issue create") echo "$*" >> issues ;;
  *) echo "unexpected gh: $*" >&2; exit 64 ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(dir, 'bin/sleep'), '#!/usr/bin/env bash\n', { mode: 0o755 });
      const run = (script: string, env: Record<string, string> = {}, cwd = dir) => bash(script, [], {
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo', GITHUB_OUTPUT: join(dir, 'output'),
        GITHUB_STEP_SUMMARY: join(dir, 'summary'), VERSION: '9.9.0', SHA: 'abc', PRERELEASE: 'false', WINDOWS: 'false', REPLACE: 'false', SIGNED: 'true', ...env,
      }, cwd).status;
      const latest = () => readFileSync(join(dir, 'latest'), 'utf8').trim();
      const dispatched = () => readFileSync(join(dir, 'dispatched'), 'utf8').trim().split('\n').filter(Boolean);
      const complete = () => run(runOf(desktop, 'Every download is there'), {}, join(dir, 'assets'));

      expect(run(runOf(release, 'Publish the release'), { KIND: 'full', HERDR: 'no', POCKET: 'no', METER: 'no' })).toBe(0);
      expect(existsSync(join(dir, 'v9.9.0/plugins.json'))).toBe(true);
      expect(latest()).toBe('v9.8.0');

      // Linux built. No runner took the Mac build, so Publish refuses and the desktop job ends cancelled.
      for (const file of ['Automagik-9.9.0-linux-x86_64.AppImage', 'Automagik-9.9.0-linux-amd64.deb', 'latest-linux.yml']) writeFileSync(join(dir, 'assets', file), 'x');
      expect(complete()).toBe(1);
      expect(latest()).toBe('v9.8.0');
      expect(jobRuns(jobs['desktop-retry'].if, { needs: { cut: { outputs: { version: '9.9.0', lane: 'full' } }, desktop: { result: 'cancelled' } } })).toBe(true);
      expect(run(runOf(release, 'Open an issue when the release has no feed'), { DESKTOP: 'cancelled', RUN_URL: 'https://run', ...inRun })).toBe(0);
      expect(readFileSync(join(dir, 'output'), 'utf8')).toContain('rebuild=true');
      expect(run(runOf(release, 'Dispatch one rebuild when the publish ran and refused'), inRun)).toBe(0);
      expect(readFileSync(join(dir, 'issues'), 'utf8')).toContain('Release v9.9.0 has no desktop app');

      // The retry gets no runner either, and is repeated.
      const needs = { version: { result: 'success' }, build: { result: 'cancelled' }, release: { result: 'failure' } };
      expect(jobRuns(desktopJobs.repeat.if, { needs, inputs: { attempt: 1, publish: true } })).toBe(true);
      expect(run(runOf(desktop, 'Wait, then dispatch the next attempt'), { ATTEMPT: '1', ...inRun })).toBe(0);
      expect(dispatched().map(call => call.replace(/.* -f ref=(\S+) .*attempt=/, '$1 '))).toEqual(['v9.9.0 1', 'v9.9.0 2']);
      expect(latest()).toBe('v9.8.0');

      // This one gets its runner.
      for (const file of ['Automagik-9.9.0-mac-arm64.dmg', 'Automagik-9.9.0-mac-arm64.zip', 'latest-mac.yml']) writeFileSync(join(dir, 'assets', file), 'x');
      expect(complete()).toBe(0);
      expect(run(runOf(desktop, 'Stable download names'), {}, join(dir, 'assets'))).toBe(0);
      expect(run(runOf(desktop, 'Add the builds to the release'))).toBe(0);
      expect(latest()).toBe('v9.9.0');
      for (const name of ['Automagik-Mac.dmg', 'Automagik-Linux.deb', 'Automagik-Linux.AppImage']) expect(existsSync(join(dir, 'v9.9.0', name))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the desktop publish retry', () => {
  const lines = workflow('release.yml');
  const parsed = Bun.YAML.parse(lines.join('\n')) as any;
  const retry = parsed.jobs['desktop-retry'], rebuild = parsed.jobs['desktop-rebuild'];
  const [look] = retry.steps as { name: string; id: string }[];
  // The two jobs as GitHub runs them: the look, then the build when its own condition holds.
  function runRetry(gh: ReturnType<typeof fakeGh>, env: Record<string, string>, { cancelled = false } = {}) {
    const first = gh.run(runOf(lines, look.name), env);
    const outputs = { rebuild: /^rebuild=true$/m.test(gh.output()) ? 'true' : '' };
    // JavaScript reads the dash in a job's name as a minus.
    const condition = rebuild.if.replace('needs.desktop-retry.', "needs['desktop-retry'].");
    if (!jobRuns(condition, { cancelled, needs: { 'desktop-retry': { outputs } } })) return first;
    const second = gh.run(runOf(lines, rebuild.steps[0].name), env);
    return { status: first.status || second.status, out: first.out + second.out, err: first.err + second.err };
  }
  const dispatch = 'workflow run desktop-build.yml --repo owner/repo --ref dev -f ref=v9.9.9 -f publish=true -f replace=false -f prerelease=false -f attempt=1';

  const failed = { DESKTOP: 'failure', RUN_URL: 'https://run', ...inRun };
  const untaken = [linuxBuilt, macUntaken, publishRefused];

  test('looks at every full release that was to have an app, whatever its desktop job ended as', () => {
    expect(parsed.jobs['desktop-retry'].needs).toEqual(['cut', 'desktop']);
    // Without a status function GitHub adds success(), and the job is skipped whenever the desktop failed.
    expect(parsed.jobs['desktop-retry'].if).toContain('always()');
    expect(parsed.jobs['desktop-retry'].env.PRERELEASE).toBe("${{ inputs.prerelease == true && 'true' || 'false' }}");
    const runs = (result: string, { version = '9.9.9', lane = 'full', ...rest }: { version?: string; lane?: string; cancelled?: boolean; event?: string; inputs?: object } = {}) =>
      jobRuns(parsed.jobs['desktop-retry'].if, { ...rest, needs: { cut: { outputs: { version, lane } }, desktop: { result } } });
    for (const result of ['failure', 'cancelled', 'skipped', 'success']) expect(runs(result)).toBe(true);
    // GitHub skipped it for five releases while !cancelled() was in its condition (v3.214.0).
    expect(runs('cancelled', { cancelled: true })).toBe(true);
    expect(runs('success', { version: '' })).toBe(false);
    for (const lane of ['plugins', 'herdr', 'pocket', 'am', 'meter']) expect(runs('skipped', { lane })).toBe(false);
    expect(runs('skipped', { event: 'workflow_dispatch', inputs: { desktop: false } })).toBe(false);
    // Follow Omni's release, with the input's default: it names none, and a missing one is false on GitHub.
    const { desktop } = parsed.on.workflow_call.inputs;
    expect(desktop.default).toBe(true);
    expect(runs('failure', { event: 'repository_dispatch', inputs: { desktop: desktop.default } })).toBe(true);
    expect(retry.permissions).toEqual({ actions: 'read', contents: 'read', issues: 'write' });
    // A look with a condition, or a second step, could be skipped in a cancelled run: the build is not here.
    expect(retry.steps.map((step: { if?: string }) => step.if)).toEqual([undefined]);
    const daily = Bun.YAML.parse(workflow('follow-omni.yml').join('\n')) as any;
    expect(daily.jobs.release.permissions).toMatchObject({ actions: 'write', contents: 'write', issues: 'write' });
  });

  // In a step, cancelled() asks about its own job, which an always() job never is: the run's end is a job's to ask.
  test('the build is a job of its own, which a cancelled run stops and a failed issue does not', () => {
    expect(retry.outputs).toEqual({ rebuild: `\${{ steps.${look.id}.outputs.rebuild }}` });
    expect(rebuild.needs).toEqual(['cut', 'desktop-retry']);
    expect(rebuild.if).toBe("${{ !cancelled() && needs.desktop-retry.outputs.rebuild == 'true' }}");
    expect(rebuild.permissions).toEqual({ actions: 'write', contents: 'read' });
    expect(rebuild.steps.map((step: { if?: string }) => step.if)).toEqual([undefined]);
    for (const name of ['GH_TOKEN', 'VERSION', 'PRERELEASE']) expect(rebuild.env[name]).toBe(retry.env[name]);
    expect(rebuild.env.VERSION).toBe('${{ needs.cut.outputs.version }}');
  });

  test('no feed: an issue, whether or not a build is dispatched or the issue can be opened', () => {
    const issue = 'issue create --repo owner/repo --title Release v9.9.9 has no desktop app --label bug --label priority:p1';
    // A person cancelled the run (the publish job did not run), a publish job that no step of ran, and jobs GitHub does not give.
    for (const [jobs, status, dispatches] of [[untaken, 0, 1], [[linuxBuilt, macUntaken, { ...publishRefused, steps: [] }], 0, 0], [[linuxBuilt, macUntaken, { ...publishRefused, conclusion: 'skipped' }], 0, 0], [[linuxBuilt, macUntaken], 0, 0], [undefined, 1, 0]] as const) {
      const gh = fakeGh({ feeds: [], jobs: jobs as object[] | undefined });
      try {
        const run = runRetry(gh, failed);
        expect(run.status).toBe(status);
        expect(run.out).toContain('::error ::v9.9.9 has no desktop app');
        expect(gh.calls().filter(call => call.startsWith(issue)).length).toBe(1);
        expect(gh.calls().filter(call => call.startsWith('workflow run')).length).toBe(dispatches);
      } finally {
        gh.cleanup();
      }
    }
    const mute = fakeGh({ feeds: [], jobs: untaken, failIssue: true });
    try {
      expect(runRetry(mute, failed).status).toBe(1);
      expect(mute.calls().at(-1)).toBe(dispatch);
    } finally {
      mute.cleanup();
    }
  });

  test('a run cancelled after the publish refused: the issue, and no build', () => {
    const gh = fakeGh({ feeds: [], jobs: untaken });
    try {
      expect(runRetry(gh, failed, { cancelled: true }).status).toBe(0);
      expect(gh.output()).toContain('rebuild=true');
      expect(gh.calls().some(call => call.startsWith('issue create'))).toBe(true);
      expect(gh.calls().some(call => call.startsWith('workflow run'))).toBe(false);
    } finally {
      gh.cleanup();
    }
  });

  test('the build job run again by hand looks at the release once more', () => {
    for (const [release, status, said] of [[{ missing: true }, 1, 'could not read v9.9.9: release not found'], [{ failView: 'HTTP 500' }, 1, 'could not read v9.9.9: HTTP 500'],
      [{ feeds: ['latest-mac.yml'] }, 0, 'has a desktop feed by now'], [{ feeds: [] }, 0, 'dispatched desktop-build.yml']] as const) {
      const gh = fakeGh(release as Parameters<typeof fakeGh>[0]);
      try {
        const run = gh.run(runOf(lines, rebuild.steps[0].name), failed);
        expect(run.status).toBe(status);
        expect(run.out).toContain(said);
        expect(gh.calls()[0]).toStartWith('release view v9.9.9 --repo owner/repo --json assets '); // No checkout names the repository.
        expect(gh.calls().filter(call => call.startsWith('workflow run')).length).toBe(said.startsWith('dispatched') ? 1 : 0);
      } finally {
        gh.cleanup();
      }
    }
  });

  test('the command it prints builds that tag and keeps a prerelease a prerelease', () => {
    for (const prerelease of ['false', 'true']) {
      // Once dispatched (the issue names it), once not (the warning names it too).
      for (const jobs of [untaken, [linuxBuilt, macUntaken]]) {
        const gh = fakeGh({ feeds: [], jobs });
        try {
          const run = runRetry(gh, { ...failed, PRERELEASE: prerelease });
          const command = `gh workflow run desktop-build.yml --ref dev -f ref=v9.9.9 -f prerelease=${prerelease} -f attempt=1`;
          expect(gh.calls().find(call => call.startsWith('issue create'))).toContain(`To build it by hand: ${command}`);
          if (jobs !== untaken) expect(run.out).toContain(`To build it: ${command}`);
        } finally {
          gh.cleanup();
        }
      }
    }
  });

  test('a release cut by a direct push names its publish job without the caller: dispatched too', () => {
    const gh = fakeGh({ feeds: [], jobs: [linuxBuilt, macUntaken, publishRefused].map(job => ({ ...job, name: job.name.replace('Release / ', '') })) });
    try {
      expect(runRetry(gh, failed).status).toBe(0);
      expect(gh.calls().at(-1)).toBe(dispatch);
    } finally {
      gh.cleanup();
    }
  });

  test('no feed: one dispatch for the same tag, with replace=false', () => {
    const gh = fakeGh({ feeds: [], jobs: untaken });
    try {
      const run = runRetry(gh, failed);
      expect(run.status).toBe(0);
      expect(gh.calls().at(-1)).toBe(dispatch);
      expect(run.out).toContain('dispatched desktop-build.yml for v9.9.9');
      expect(runRetry(gh, { ...failed, PRERELEASE: 'true' }).status).toBe(0);
      expect(gh.calls().at(-1)).toContain('-f prerelease=true -f attempt=1');
    } finally {
      gh.cleanup();
    }
  });

  test('a feed already there: no second build', () => {
    const gh = fakeGh({ feeds: ['latest-linux.yml'] });
    try {
      const run = runRetry(gh, failed);
      expect(run.status).toBe(0);
      expect(gh.calls().some(call => call.startsWith('workflow run'))).toBe(false);
      expect(run.out).toContain('already carries a desktop feed');
      expect(gh.calls().some(call => call.startsWith('issue'))).toBe(false);
      expect(runRetry(gh, { ...failed, DESKTOP: 'success' }).out).toBe(''); // The usual release: not a word.
    } finally {
      gh.cleanup();
    }
  });

  test('a missing release or a refused dispatch fails the retry, never a silent skip', () => {
    const missing = fakeGh({ missing: true });
    try {
      const run = runRetry(missing, failed);
      expect(run.status).toBe(1);
      expect(run.out).toContain('::error ::could not read v9.9.9: release not found');
      expect(missing.calls().some(call => call.startsWith('workflow run'))).toBe(false);
    } finally {
      missing.cleanup();
    }
    const refused = fakeGh({ feeds: [], jobs: untaken, failDispatch: true });
    try {
      expect(runRetry(refused, failed).status).toBe(1);
    } finally {
      refused.cleanup();
    }
    const unreadable = fakeGh({ failView: 'HTTP 500: server error' });
    try {
      const run = runRetry(unreadable, failed);
      expect(run.status).toBe(1);
      expect(run.out).toContain('::error ::could not read v9.9.9: HTTP 500: server error');
      expect(unreadable.calls().some(call => call.startsWith('workflow run'))).toBe(false);
    } finally {
      unreadable.cleanup();
    }
  });
});

describe('the cut uploading its signed lane to the versioned release', () => {
  const lines = workflow('release.yml');
  const upload = lines.findIndex(line => line.includes('until gh release upload "v${VERSION}" lane/lane.json lane/lane.json.sig'));
  const end = lines.findIndex((line, i) => i > upload && line.trim() === 'done');
  const block = upload > 0 && lines[upload - 1].trim() === 'tries=0' ? lines.slice(upload - 1, end + 1).join('\n') : '';

  // gh fails its first `fails` calls; gh and sleep each log their arguments.
  function cut(fails: number) {
    const dir = mkdtempSync(join(tmpdir(), 'release-upload-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.log"\nn=$(wc -l < "${dir}/gh.log")\n(( n > ${fails} ))\n`);
    writeFileSync(join(bin, 'sleep'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/sleep.log"\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    chmodSync(join(bin, 'sleep'), 0o755);
    const run = bash(block, [], { PATH: `${bin}:${process.env.PATH ?? ''}`, VERSION: '9.9.9', GITHUB_REPOSITORY: 'owner/repo' });
    const log = (name: string) => { try { return readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const result = { ...run, gh: log('gh.log'), sleeps: log('sleep.log') };
    rmSync(dir, { recursive: true, force: true });
    return result;
  }
  const call = 'release upload v9.9.9 lane/lane.json lane/lane.json.sig --repo owner/repo';

  test('is found as the step writes it', () => {
    expect(block).not.toBe('');
  });

  test('one good upload: no wait, never --clobber', () => {
    const run = cut(0);
    expect(run.status).toBe(0);
    expect(run.gh).toEqual([call]);
    expect(run.sleeps).toEqual([]);
  });

  test('two transient errors: the third try goes up, 10 s and then 20 s later', () => {
    const run = cut(2);
    expect(run.status).toBe(0);
    expect(run.gh).toEqual([call, call, call]);
    expect(run.sleeps).toEqual(['10', '20']);
  });

  test('three errors: the cut fails loudly, naming the tag and both files', () => {
    const run = cut(3);
    expect(run.status).toBe(1);
    expect(run.gh).toEqual([call, call, call]);
    expect(run.sleeps).toEqual(['10', '20']);
    expect(run.out).toContain('::error::lane/lane.json and lane/lane.json.sig did not reach v9.9.9 after 3 tries');
  });
});

describe('commitlint over a pull request that imports a repository with its history', () => {
  const lines = workflow('commitlint.yml');
  const start = lines.findIndex(line => line.trim() === 'run: |');
  const script = start > 0 ? lines.slice(start + 1).map(line => line.replace(/^ {10}/, '')).join('\n') : '';
  const long = (what: string) => `${what} ${'x'.repeat(90)}`;

  // A repository whose dev is `base`; `steps` builds a pull request branch `pr` on it. `upstream`
  // is the imported repository's history (an orphan, as filter-repo leaves it), which the steps
  // grow and merge in as scripts/import-herdr.sh does.
  function lint(steps: (git: (...args: string[]) => string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'commitlint-'));
    const git = (...args: string[]) => {
      const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
      if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
      return run.stdout.trim();
    };
    try {
      git('init', '-q', '-b', 'dev');
      git('commit', '-q', '--allow-empty', '-m', 'chore: the base');
      git('checkout', '-q', '--orphan', 'upstream');
      git('commit', '-q', '--allow-empty', '-m', long('docs(old): a line the old repository allowed'));
      git('commit', '-q', '--allow-empty', '-m', 'An old subject that is not conventional');
      git('checkout', '-q', '-b', 'pr', 'dev');
      steps(git);
      const run = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', BASE: git('rev-parse', 'dev'), HEAD: git('rev-parse', 'pr') } });
      return { status: run.status, out: run.stdout + run.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const importIt = (git: (...args: string[]) => string) => git('merge', '-q', '--no-ff', '--allow-unrelated-histories', '-m', 'feat(herdr): import it', 'upstream');
  const commit = (git: (...args: string[]) => string, subject: string) => git('commit', '-q', '--allow-empty', '-m', subject);

  test('the script skips only what an import merge\'s second parent brought', () => {
    expect(script).toContain('git merge-base --is-ancestor "${root}" "${merge}^2"');
    expect(script).toContain('git rev-list --no-merges "${merge}^2" --not "${merge}^1" "${BASE}"');
  });

  test('the first import: its history is skipped; the pull request\'s own commits are checked', () => {
    const ok = lint(git => { commit(git, 'chore(herdr): add the import script'); importIt(git); commit(git, 'ci(herdr): run the pack here'); });
    expect(ok.out).toContain('2 imported commit(s) skipped');
    expect(ok.status).toBe(0);
    const bad = lint(git => { importIt(git); commit(git, long('fix: a commit of this pull request')); });
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('has a line over 100 characters');
    expect(bad.out).not.toContain('is not conventional');
  });

  test('the final re-run adds a second import merge: only its new upstream commits are skipped', () => {
    const rerun = (own: string) => lint(git => {
      importIt(git);
      commit(git, 'feat(herdr): point the pack here');
      git('checkout', '-q', 'upstream');
      commit(git, long('fix(old): a newer upstream commit'));
      git('checkout', '-q', 'pr');
      git('merge', '-q', '--no-ff', '-m', 'feat(herdr): import it again', 'upstream');
      commit(git, own);
    });
    const ok = rerun('fix(herdr): resolve the re-import');
    expect(ok.out).toContain('3 imported commit(s) skipped');
    expect(ok.status).toBe(0);
    const bad = rerun('fixed the re-import');
    expect(bad.status).toBe(1);
    expect(bad.out).toContain('is not conventional: fixed the re-import');
  });

  test('other merges skip nothing: dev merged in, or a branch of this repository merged with --no-ff', () => {
    const devMoves = lint(git => {
      importIt(git);
      commit(git, long('fix: a commit of this pull request'));
      git('checkout', '-q', 'dev');
      commit(git, 'chore(release): v9.9.9');
      git('checkout', '-q', 'pr');
      git('merge', '-q', '--no-ff', '-m', 'chore: merge dev', 'dev');
    });
    expect(devMoves.status).toBe(1);
    expect(devMoves.out).toContain('has a line over 100 characters');
    expect(devMoves.out).toContain('2 imported commit(s) skipped');
    const side = lint(git => {
      git('checkout', '-q', '-b', 'side', 'dev');
      commit(git, 'wip on a side branch');
      git('checkout', '-q', 'pr');
      git('merge', '-q', '--no-ff', '-m', 'chore: merge side', 'side');
    });
    expect(side.status).toBe(1);
    expect(side.out).toContain('is not conventional: wip on a side branch');
    expect(side.out).not.toContain('skipped');
  });
});

describe('the cut choosing how to publish its release', () => {
  const lines = workflow('release.yml');
  const step = lines.findIndex(line => line.includes('name: Publish the release'));
  const start = lines.findIndex((line, i) => i > step && line.trim() === 'flags=()');
  const end = lines.findIndex((line, i) => i > start && line.trim().startsWith('gh release create "v${VERSION}"'));
  const block = step > -1 && start > step && end > start ? lines.slice(start, end).join('\n') : '';

  const flags = (env: { PRERELEASE: string; KIND: string }) => {
    const run = bash(`${block}\nprintf '%s\\n' "\${flags[@]}"`, [], env);
    expect(run.status).toBe(0);
    return run.out.trim().split('\n');
  };

  test('is found as the step writes it', () => {
    expect(block).not.toBe('');
  });

  test('a full stable release is not Latest yet: it has no download', () => {
    expect(flags({ PRERELEASE: 'false', KIND: 'full' })).toEqual(['--latest=false']);
  });

  test('nor is a push-triggered one (no prerelease input)', () => {
    expect(flags({ PRERELEASE: '', KIND: 'full' })).toEqual(['--latest=false']);
  });

  test('a full prerelease is a prerelease, not Latest', () => {
    expect(flags({ PRERELEASE: 'true', KIND: 'full' })).toEqual(['--prerelease', '--latest=false']);
  });

  test('a plugin patch is not Latest', () => {
    expect(flags({ PRERELEASE: 'false', KIND: 'plugins' })).toEqual(['--latest=false']);
  });

  test('a prerelease plugin patch stays a prerelease', () => {
    expect(flags({ PRERELEASE: 'true', KIND: 'plugins' })).toEqual(['--prerelease', '--latest=false']);
  });

  test('a herdr patch is not Latest', () => {
    expect(flags({ PRERELEASE: 'false', KIND: 'herdr' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: '', KIND: 'herdr' })).toEqual(['--latest=false']);
  });

  test('a prerelease herdr patch stays a prerelease', () => {
    expect(flags({ PRERELEASE: 'true', KIND: 'herdr' })).toEqual(['--prerelease', '--latest=false']);
  });

  test('a pocket patch is not Latest, and a prerelease one stays a prerelease', () => {
    expect(flags({ PRERELEASE: 'false', KIND: 'pocket' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: '', KIND: 'pocket' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: 'true', KIND: 'pocket' })).toEqual(['--prerelease', '--latest=false']);
  });

  test('an am patch is not Latest, and a prerelease one stays a prerelease', () => {
    expect(flags({ PRERELEASE: 'false', KIND: 'am' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: '', KIND: 'am' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: 'true', KIND: 'am' })).toEqual(['--prerelease', '--latest=false']);
  });

  test('a meter patch is not Latest, and a prerelease one stays a prerelease', () => {
    expect(flags({ PRERELEASE: 'false', KIND: 'meter' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: '', KIND: 'meter' })).toEqual(['--latest=false']);
    expect(flags({ PRERELEASE: 'true', KIND: 'meter' })).toEqual(['--prerelease', '--latest=false']);
  });
});

describe('the cut reading the posted herdr-lane pointer before it posts its own', () => {
  const lines = workflow('release.yml');
  const start = lines.findIndex(line => line.trim() === 'mkdir -p herdr-lane/posted');
  const end = lines.findIndex((line, i) => i > start && line.trim().startsWith('bun scripts/herdr-lane.ts posted '));
  const block = start > -1 && end > start ? lines.slice(start, end + 1).join('\n') : '';

  // gh exits `status` after printing `stderr`; bun logs its arguments (the downgrade check ran).
  function read(status: number, stderr = '') {
    const dir = mkdtempSync(join(tmpdir(), 'herdr-lane-posted-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.log"\nprintf '%s\\n' '${stderr}' >&2\nexit ${status}\n`);
    writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/bun.log"\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    chmodSync(join(bin, 'bun'), 0o755);
    const run = bash(`cd "${dir}"\n${block}`, [], { PATH: `${bin}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo' });
    const log = (name: string) => { try { return readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const result = { ...run, gh: log('gh.log'), bun: log('bun.log') };
    rmSync(dir, { recursive: true, force: true });
    return result;
  }
  const checked = ['scripts/herdr-lane.ts posted herdr-lane/pack.json herdr-lane/posted'];

  test('is found as the step writes it, with no error swallowed', () => {
    expect(block).not.toBe('');
    expect(block).not.toContain('|| true');
    expect(block).not.toContain('2>/dev/null');
  });

  test('a posted pointer downloads: the downgrade check runs on it', () => {
    const run = read(0);
    expect(run.status).toBe(0);
    expect(run.gh).toEqual(['release download herdr-lane --repo owner/repo -p pack.json -p pack.json.sig -D herdr-lane/posted --clobber']);
    expect(run.bun).toEqual(checked);
  });

  test('no pointer posted yet (the first post): the run goes on to post', () => {
    for (const message of ['no assets match the file pattern', 'no assets to download', 'release not found']) {
      const run = read(1, message);
      expect(run.status).toBe(0);
      expect(run.out).toContain('herdr lane: nothing posted on herdr-lane yet');
      expect(run.bun).toEqual(checked);
    }
  });

  test('any other error reading it (a transient GitHub error, auth, the network) stops the run', () => {
    for (const message of ['HTTP 502: Bad Gateway (https://api.github.com/repos/owner/repo/releases/tags/herdr-lane)', 'HTTP 401: Bad credentials', 'error connecting to api.github.com']) {
      const run = read(1, message);
      expect(run.status).toBe(1);
      expect(run.err).toContain(message);
      expect(run.out).toContain('::error::herdr lane: could not read the posted pointer; refusing to post blind');
      expect(run.bun).toEqual([]);
    }
  });
});

describe('the am-lane job reading the posted pointer, then posting its own', () => {
  const lines = workflow('release.yml');
  const start = lines.findIndex(line => line.trim() === 'mkdir -p am-lane/posted');
  const check = lines.findIndex((line, i) => i > start && line.trim().startsWith('bun scripts/am-lane.ts posted '));
  const end = lines.findIndex((line, i) => i > check && line.trim() === '');
  const block = start > -1 && check > start && end > check ? lines.slice(start, end).join('\n') : '';
  const DOWNLOAD = 'release download am-lane --repo owner/repo -p am.json -p am.json.sig -D am-lane/posted --clobber';
  const UPLOADS = ['release upload am-lane am-lane/am.json --clobber --repo owner/repo', 'release upload am-lane am-lane/am.json.sig --clobber --repo owner/repo'];

  // gh's calls in order: each takes the next `plan` entry (its stderr; '' is success) and exits 1
  // on any text; calls past the plan succeed. bun logs its arguments (the downgrade check ran) and
  // exits `posted`; sleep logs its seconds and returns at once.
  function post(plan: string[] = [], posted = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'am-lane-post-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    mkdirSync(join(dir, 'plan'));
    plan.forEach((stderr, i) => writeFileSync(join(dir, 'plan', String(i + 1)), stderr));
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
echo "$*" >> "${dir}/gh.log"
n=$(wc -l < "${dir}/gh.log")
if [ -s "${dir}/plan/$((n))" ]; then cat "${dir}/plan/$((n))" >&2; echo >&2; exit 1; fi
exit 0
`);
    writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/bun.log"\nexit ${posted}\n`);
    writeFileSync(join(bin, 'sleep'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/sleep.log"\n`);
    for (const name of ['gh', 'bun', 'sleep']) chmodSync(join(bin, name), 0o755);
    const run = bash(`cd "${dir}"\nmkdir -p am-lane\n${block}`, [], { PATH: `${bin}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo' });
    const log = (name: string) => { try { return readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const result = { ...run, gh: log('gh.log'), bun: log('bun.log'), sleep: log('sleep.log') };
    rmSync(dir, { recursive: true, force: true });
    return result;
  }
  const checked = ['scripts/am-lane.ts posted am-lane/am.json am-lane/posted'];
  const HTTP_500 = 'HTTP 500 (https://api.github.com/repos/owner/repo/releases/assets/123456)';

  test('is found as the step writes it, with no error swallowed', () => {
    expect(block).not.toBe('');
    expect(block).toContain('gh_retry am-lane/upload.err release upload am-lane');
    // The one `|| true` guards the asset id's grep, which finds nothing in most errors.
    expect(block.split('\n').filter(line => line.includes('|| true')).map(line => line.trim().split('=')[0])).toEqual(['asset']);
    expect(block).not.toContain('2>/dev/null');
  });

  test('a posted pointer downloads: the downgrade check runs on it, then am.json and its signature go up, one at a time', () => {
    const run = post();
    expect(run.status).toBe(0);
    expect(run.gh).toEqual([DOWNLOAD, ...UPLOADS]);
    expect(run.bun).toEqual(checked);
    expect(run.sleep).toEqual([]);
  });

  test('no pointer posted yet (the first post): the run goes on to post', () => {
    for (const message of ['no assets match the file pattern', 'no assets to download', 'release not found']) {
      const run = post([message]);
      expect(run.status).toBe(0);
      expect(run.out).toContain('am lane: nothing posted on am-lane yet');
      expect(run.bun).toEqual(checked);
      expect(run.gh).toEqual([DOWNLOAD, ...UPLOADS]);
    }
  });

  test('any other error reading it stops the run at once: no retry, no check, no upload', () => {
    for (const message of ['HTTP 401: Bad credentials', 'error connecting to api.github.com', 'HTTP 404: Not Found']) {
      const run = post([message]);
      expect(run.status).toBe(1);
      expect(run.err).toContain(message);
      expect(run.out).toContain('::error::am lane: could not read the posted pointer (the am-lane release of owner/repo); refusing to post blind');
      expect(run.gh).toEqual([DOWNLOAD]);
      expect(run.bun).toEqual([]);
      expect(run.sleep).toEqual([]);
    }
  });

  // #768, the read path: run 42563550141's HTTP 500 on the download of the posted am.json.
  test('a server error reading it is tried again, three times in all; one that passes lets the post go on', () => {
    for (const plan of [[HTTP_500], ['HTTP 502: Bad Gateway', HTTP_500]]) {
      const run = post(plan);
      expect(run.status).toBe(0);
      expect(run.gh).toEqual([...plan.map(() => DOWNLOAD), DOWNLOAD, ...UPLOADS]);
      expect(run.sleep).toEqual(['10', '20'].slice(0, plan.length));
      expect(run.bun).toEqual(checked);
    }
  });

  test('a server error on every read leaves the pointer untouched and refuses to post blind, naming the asset and the release', () => {
    const run = post([HTTP_500, HTTP_500, HTTP_500]);
    expect(run.status).toBe(1);
    expect(run.gh).toEqual([DOWNLOAD, DOWNLOAD, DOWNLOAD]);
    expect(run.sleep).toEqual(['10', '20']);
    expect(run.bun).toEqual([]);
    expect(run.err).toContain(HTTP_500);
    expect(run.out).toContain('::error::am lane: could not read the posted pointer (the am-lane release of owner/repo, asset 123456); refusing to post blind. Nothing was changed: re-run the job');
  });

  test('a refusal from the downgrade check uploads nothing', () => {
    const run = post([], 1);
    expect(run.status).toBe(1);
    expect(run.gh).toEqual([DOWNLOAD]);
  });

  // #768, the upload path: run 42539380273's HTTP 500 on the am.json asset.
  test('a server error on an upload is tried again, each file on its own count', () => {
    const run = post(['', HTTP_500, '', 'HTTP 503: Service Unavailable', HTTP_500]);
    expect(run.status).toBe(0);
    expect(run.gh).toEqual([DOWNLOAD, UPLOADS[0], UPLOADS[0], UPLOADS[1], UPLOADS[1], UPLOADS[1]]);
    expect(run.sleep).toEqual(['10', '10', '20']);
  });

  test('an upload that fails three times, or with any other error, stops the job and says the pointer may be half-written', () => {
    const json = post(['', HTTP_500, HTTP_500, HTTP_500]);
    expect(json.status).toBe(1);
    expect(json.gh).toEqual([DOWNLOAD, UPLOADS[0], UPLOADS[0], UPLOADS[0]]);
    expect(json.out).toContain('::error::am lane: could not upload am.json to the am-lane release of owner/repo; the posted pointer may be half-written');
    const sig = post(['', '', 'HTTP 422: Validation Failed']);
    expect(sig.status).toBe(1);
    expect(sig.gh).toEqual([DOWNLOAD, ...UPLOADS]);
    expect(sig.sleep).toEqual([]);
    expect(sig.err).toContain('HTTP 422: Validation Failed');
    expect(sig.out).toContain('::error::am lane: could not upload am.json.sig to the am-lane release of owner/repo');
  });
});

describe('every release carries am (RFC 0012)', () => {
  const lines = workflow('release.yml');
  const at = (name: string) => lines.findIndex(line => line.trim() === `- name: ${name}`);
  const ifOf = (name: string) => lines[at(name) + 1]?.trim() ?? '';

  test('am\'s gates and key check run on every release kind, before the tag', () => {
    for (const name of ['The am lane\'s signing key']) {
      expect(at(name)).toBeGreaterThan(-1);
      expect(at(name)).toBeLessThan(at('Version, commit and tag'));
    }
    expect(lines[at('The am lane\'s signing key') + 1].trim()).toBe('id: amkey');
    expect(lines[at('The am lane\'s signing key') + 2].trim()).toBe("if: steps.new.outputs.release == 'true'");
  });

  test('am is packed on every kind, before the plugins\' PLUGINS.SHA256SUMS and the publish', () => {
    expect(ifOf('Pack am')).toBe("if: steps.cut.outputs.version != ''");
    expect(at('Pack am')).toBeGreaterThan(at('Version, commit and tag'));
    expect(at('Pack am')).toBeLessThan(at('Pack the plugins'));
    expect(at('Pack am')).toBeLessThan(at('Publish the release'));
  });

  test('am-lane is posted in a job of its own, after the cut, only when check-key said sign=yes', () => {
    // A refusal there (it fails closed) must not skip the plugin lane or any job that needs the cut.
    const jobAt = (name: string) => lines.findIndex(line => line === `  ${name}:`);
    const job = jobAt('am-lane');
    const cutEnds = lines.findIndex((line, i) => i > jobAt('cut') && /^  [a-z-]+:$/.test(line));
    expect(job).toBeGreaterThan(-1);
    expect(at('Sign and post the am lane')).toBeGreaterThan(job);
    expect(at('Sign and post the am lane')).toBeGreaterThan(cutEnds);
    const header = lines.slice(job, at('Sign and post the am lane')).map(line => line.trim());
    expect(header).toContain('needs: cut');
    expect(header).toContain("if: needs.cut.outputs.version != '' && needs.cut.outputs.am_sign == 'yes'");
    expect(lines.slice(jobAt('cut'), cutEnds).map(line => line.trim())).toContain('am_sign: ${{ steps.amkey.outputs.sign }}');
    // No job waits on it: nothing else stops when it does.
    expect(lines.filter(line => /needs: .*am-lane/.test(line))).toEqual([]);
    // It signs the tarball the release published, checked against its .sha256 first.
    const step = lines.slice(at('Sign and post the am lane')).join('\n');
    expect(step.indexOf('sha256sum -c "automagik-am-${VERSION}.tgz.sha256"')).toBeGreaterThan(-1);
    expect(step.indexOf('sha256sum -c')).toBeLessThan(step.indexOf('bun scripts/am-lane.ts manifest'));
  });

  test('an am patch packs no plugins, posts no plugin lane, builds no app and lists nothing', () => {
    const text = lines.join('\n');
    for (const name of ['Pack the add-ons the lane carries', 'Pack the plugins', 'Sign and post the plugin lane']) expect(ifOf(name)).toContain("steps.lane.outputs.kind != 'am'");
    expect(text).toContain("needs.cut.outputs.lane != 'am'");
    expect(text).toContain("if: env.LANE != 'herdr' && env.LANE != 'pocket' && env.LANE != 'am'");
    // Wherever a herdr patch is told apart, an am patch is too.
    const herdrOnly = lines.filter(line => /kind != 'herdr'|lane != 'herdr'|LANE != 'herdr'/.test(line));
    for (const line of herdrOnly) expect(line).toMatch(/!= 'am'/);
  });

  test('the pack step, run on a tag: am/ without its tests, VERSION the release\'s, and its sha256', () => {
    const start = lines.findIndex((line, i) => i > at('Pack am') && line.trim() === 'mkdir -p release');
    const end = lines.findIndex((line, i) => i > start && line.trim() === 'cat "release/${tgz}.sha256"');
    const block = lines.slice(start, end + 1).join('\n');
    expect(start).toBeGreaterThan(at('Pack am'));
    const dir = mkdtempSync(join(tmpdir(), 'am-pack-'));
    try {
      const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      mkdirSync(join(dir, 'am', 'test'), { recursive: true });
      mkdirSync(join(dir, 'am', 'bin'));
      writeFileSync(join(dir, 'am', 'VERSION'), '3.70.1\n');
      writeFileSync(join(dir, 'am', 'bin', 'am'), '#!/bin/sh\n');
      writeFileSync(join(dir, 'am', 'test', 'am.test.mjs'), '');
      git('add', '.');
      git('commit', '-qm', 'am');
      git('tag', 'v3.70.1');
      const run = bash(`cd "${dir}"\n${block}`, [], { VERSION: '3.70.1' });
      expect(run.status).toBe(0);
      const names = spawnSync('tar', ['-tzf', join(dir, 'release', 'automagik-am-3.70.1.tgz')], { encoding: 'utf8' }).stdout.trim().split('\n').sort();
      expect(names).toEqual(['VERSION', 'bin/', 'bin/am']);
      expect(existsSync(join(dir, 'release', 'automagik-am-3.70.1.tgz.sha256'))).toBe(true);
      // A tag whose am/VERSION is not the release's stops it.
      git('tag', 'v3.70.2');
      const wrong = bash(`cd "${dir}"\nrm -rf release\n${block}`, [], { VERSION: '3.70.2' });
      expect(wrong.status).toBe(1);
      expect(wrong.out).toContain("::error::am's VERSION in automagik-am-3.70.2.tgz is not 3.70.2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('the meter lane posting its signed pointer', () => {
  const lines = workflow('release.yml');
  const start = lines.findIndex(line => line.trim() === 'mkdir -p meter-lane/posted');
  const end = lines.findIndex((line, i) => i > start && line.trim().startsWith('bun scripts/meter-lane.ts posted '));
  const block = start > -1 && end > start ? lines.slice(start, end + 1).join('\n') : '';

  function read(status: number, stderr = '') {
    const dir = mkdtempSync(join(tmpdir(), 'meter-lane-posted-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.log"\nprintf '%s\\n' '${stderr}' >&2\nexit ${status}\n`);
    writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/bun.log"\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    chmodSync(join(bin, 'bun'), 0o755);
    const run = bash(`cd "${dir}"\n${block}`, [], { PATH: `${bin}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo' });
    const log = (name: string) => { try { return readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
    const result = { ...run, gh: log('gh.log'), bun: log('bun.log') };
    rmSync(dir, { recursive: true, force: true });
    return result;
  }
  const checked = ['scripts/meter-lane.ts posted meter-lane/meter.json meter-lane/posted'];

  test('is found as the step writes it, with no error swallowed', () => {
    expect(block).not.toBe('');
    expect(block).not.toContain('|| true');
    expect(block).not.toContain('2>/dev/null');
  });

  test('a posted pointer downloads: the downgrade check runs on it', () => {
    const run = read(0);
    expect(run.status).toBe(0);
    expect(run.gh).toEqual(['release download meter-lane --repo owner/repo -p meter.json -p meter.json.sig -D meter-lane/posted --clobber']);
    expect(run.bun).toEqual(checked);
  }, 30_000);

  test('no pointer posted yet (the first post): the run goes on to post', () => {
    for (const message of ['no assets match the file pattern', 'no assets to download', 'release not found']) {
      const run = read(1, message);
      expect(run.status).toBe(0);
      expect(run.out).toContain('meter lane: nothing posted on meter-lane yet');
      expect(run.bun).toEqual(checked);
    }
  }, 30_000);

  test('any other error reading it stops the run', () => {
    for (const message of ['HTTP 502: Bad Gateway', 'HTTP 401: Bad credentials', 'error connecting to api.github.com']) {
      const run = read(1, message);
      expect(run.status).toBe(1);
      expect(run.err).toContain(message);
      expect(run.out).toContain('::error::meter lane: could not read the posted pointer; refusing to post blind');
      expect(run.bun).toEqual([]);
    }
  }, 30_000);
});

describe('the meter lane (RFC 0017 delivery 4)', () => {
  const lines = workflow('release.yml');
  const text = lines.join('\n');
  const at = (name: string) => lines.findIndex(line => line.trim() === `- name: ${name}`);
  const jobAt = (name: string) => lines.findIndex(line => line === `  ${name}:`);
  const jobEnds = (name: string) => { const i = lines.findIndex((line, n) => n > jobAt(name) && /^  [a-z-]+:$/.test(line)); return i < 0 ? lines.length : i; };
  const job = (name: string) => lines.slice(jobAt(name), jobEnds(name));
  const ROOT = join(import.meta.dir, '..');
  const ARTIFACTS: Record<string, string> = JSON.parse(readFileSync(join(ROOT, 'meter', 'usagemeter', 'part.json'), 'utf8')).artifact;

  test('the build matrix builds exactly the four assets part.json names, Intel Mac included, on CI runners', () => {
    const built = job('meter').map(line => /asset: (usagemeter-[a-z0-9_-]+)/.exec(line)?.[1]).filter(Boolean).sort();
    expect(built).toEqual(Object.values(ARTIFACTS).sort());
    expect(built).toContain('usagemeter-darwin-x86_64');
    const header = job('meter').map(line => line.trim());
    expect(header).toContain('needs: cut');
    // Never without the key: check-key said sign=yes, which it says only for a listed key and its secret.
    expect(header).toContain("if: needs.cut.outputs.version != '' && needs.cut.outputs.meter == 'yes' && needs.cut.outputs.meter_sign == 'yes'");
    expect(header).toContain('ref: v${{ needs.cut.outputs.version }}');
    expect(header).toContain('run: cargo build --release --locked --target "${TARGET}"');
    // Linux builds are checked to be static, and a runnable one to say the tag's version.
    const check = job('meter').join('\n');
    expect(check).toContain("grep -Eq 'statically linked|static-pie linked'");
    expect(check).toContain('[[ "${said}" == "usagemeter ${VERSION}" ]]');
  });

  test('the meter\'s gates and key check run before the tag, only when the release builds the meter', () => {
    for (const name of ['The meter lane\'s signing key']) {
      expect(at(name)).toBeGreaterThan(-1);
      expect(at(name)).toBeLessThan(at('Version, commit and tag'));
      expect(at(name)).toBeGreaterThan(at('Which lane'));
    }
    expect(lines[at('The meter lane\'s signing key') + 1].trim()).toBe('id: meterkey');
    expect(lines[at('The meter lane\'s signing key') + 2].trim()).toBe("if: steps.new.outputs.release == 'true' && steps.lane.outputs.meter == 'yes'");
    const key = lines.slice(at('The meter lane\'s signing key'), at('The meter lane\'s signing key') + 6).join('\n');
    expect(key).toContain("METER_LANE_KEY: ${{ vars.METER_LANE_SIGNER == 'METER_LANE_KEY_NEXT' && secrets.METER_LANE_KEY_NEXT || vars.METER_LANE_SIGNER != 'METER_LANE_KEY_NEXT' && secrets.METER_LANE_KEY || '' }}");
    expect(key).toContain('run: bash scripts/release-gates.sh meter-key');
    // The gate script holds the command, so a re-cut on a moved dev runs it again (#1653).
    expect(script('release-gates.sh').join('\n')).toContain('bun scripts/meter-lane.ts check-key');
    const cut = job('cut').map(line => line.trim());
    expect(cut).toContain('meter: ${{ steps.cut.outputs.meter }}');
    expect(cut).toContain('meter_sign: ${{ steps.meterkey.outputs.sign }}');
  });

  test('the meter is signed with its own key alone, in two places only; the posting job holds no key', () => {
    const attach = job('meter-attach').join('\n');
    expect(attach).toContain('METER_LANE_KEY:');
    for (const other of ['PLUGIN_LANE_KEY', 'HERDR_PACK_KEY', 'AM_LANE_KEY']) expect(attach).not.toContain(other);
    expect(job('meter-lane').join('\n')).not.toMatch(/LANE_KEY|PACK_KEY/);
    // Only the admission check and the signing job receive this key.
    const named = lines.map((line, i) => [line, i] as const).filter(([line]) => /secrets\.METER_LANE_KEY/.test(line)).map(([, i]) => i);
    expect(named.length).toBe(2);
    expect(named[0]).toBeGreaterThan(at('The meter lane\'s signing key'));
    expect(named[0]).toBeLessThan(at('The meter lane\'s signing key') + 5);
    expect(named[1]).toBeGreaterThan(at('Attach the binaries, usagemeter.SHA256SUMS and the signed pointer'));
    expect(named[1]).toBeLessThan(jobEnds('meter-attach'));
    // The attach job is gated on the key too, and signs before anything goes up.
    expect(job('meter-attach').map(line => line.trim())).toContain("if: needs.cut.outputs.version != '' && needs.cut.outputs.meter == 'yes' && needs.cut.outputs.meter_sign == 'yes'");
    expect(attach.indexOf('bun scripts/meter-lane.ts verify')).toBeLessThan(attach.indexOf('gh release upload'));
  });

  // The Reviewer's L2: the prerelease list is read (never guessed) and passed to meter-since.
  test('meter-since is told which releases are prereleases, and a failure to list them stops the run', () => {
    // The lane decision is release-gates.sh's now, so the cut can re-run it on a new dev (#668).
    expect(lines.join('\n')).toContain('run: bash scripts/release-gates.sh lane');
    const gates = script('release-gates.sh');
    const first = gates.findIndex(line => line.trim().startsWith('prerelease_tags=$(gh release list'));
    const call = gates.findIndex(line => line.trim().startsWith('meter_since=$(bun scripts/lane.ts meter-since'));
    expect(first).toBeGreaterThan(-1);
    expect(call).toBe(first + 2);
    expect(gates[first]).toContain('select(.isPrerelease)');
    const block = gates.slice(first, call + 1).join('\n');
    expect(block).not.toContain('|| true');
    const run = (gh: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'meter-since-'));
      mkdirSync(join(dir, 'bin'));
      writeFileSync(join(dir, 'bin', 'gh'), `#!/usr/bin/env bash\n${gh}\n`);
      writeFileSync(join(dir, 'bin', 'bun'), `#!/usr/bin/env bash\nprintf '[%s]' "$@"\n`);
      chmodSync(join(dir, 'bin', 'gh'), 0o755);
      chmodSync(join(dir, 'bin', 'bun'), 0o755);
      const result = bash(`${block}\necho "\${meter_since}"`, [], { PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, GITHUB_REPOSITORY: 'owner/repo', last: 'v3.110.2', meter_version: '' });
      rmSync(dir, { recursive: true, force: true });
      return result;
    };
    expect(run("printf 'v3.110.2\\nv3.110.1\\n'").out.trim()).toBe('[scripts/lane.ts][meter-since][v3.110.2][][v3.110.2][v3.110.1]');
    // None a prerelease: one empty argument, which matches no tag.
    expect(run('true').out.trim()).toBe('[scripts/lane.ts][meter-since][v3.110.2][][]');
    // gh fails: the run stops, it never guesses a base.
    const failed = run('echo "HTTP 502" >&2; exit 1');
    expect(failed.status).not.toBe(0);
    expect(failed.out).toBe('');
  });

  test('meter-lane is posted in a job of its own after the binaries, never on a prerelease, and nothing waits on it', () => {
    const header = job('meter-lane').map(line => line.trim());
    expect(header).toContain('needs: [cut, meter-attach]');
    expect(header).toContain("if: needs.cut.outputs.version != '' && needs.cut.outputs.meter == 'yes' && needs.cut.outputs.meter_sign == 'yes' && inputs.prerelease != true");
    expect(header).toContain('group: meter-lane');
    expect(header).toContain('METER_LANE_REPLACE_UNVERIFIED: ${{ inputs.replace_unverified_meter_pointer }}');
    expect(lines.filter(line => /needs: .*meter-lane/.test(line))).toEqual([]);
    // It posts the pointer the release holds, checked against its key list and its binaries first.
    const step = job('meter-lane').join('\n');
    expect(step.indexOf('sha256sum -c usagemeter.SHA256SUMS')).toBeGreaterThan(-1);
    for (const check of ['sha256sum -c', 'bun scripts/meter-lane.ts verify release/meter.json', 'bun scripts/meter-lane.ts matches release/meter.json release', 'bun scripts/meter-lane.ts posted']) {
      expect(step.indexOf(check)).toBeGreaterThan(-1);
      expect(step.indexOf(check)).toBeLessThan(step.indexOf('gh release upload meter-lane'));
    }
    // Both entry points take the dispatch input.
    expect(text.match(/^      replace_unverified_meter_pointer:$/gm)?.length).toBe(2);
  });

  test('a meter patch packs no plugins, posts no plugin lane, builds no app and lists nothing', () => {
    const ifOf = (name: string) => lines[at(name) + 1]?.trim() ?? '';
    for (const name of ['Pack the add-ons the lane carries', 'Pack the plugins', 'Sign and post the plugin lane']) expect(ifOf(name)).toContain("steps.lane.outputs.kind != 'meter'");
    expect(text).toContain("needs.cut.outputs.lane != 'meter'");
    expect(text).toContain("if: env.LANE != 'herdr' && env.LANE != 'pocket' && env.LANE != 'am' && env.LANE != 'meter'");
    // Wherever a herdr patch is told apart, a meter patch is too.
    const herdrOnly = lines.filter(line => /kind != 'herdr'|lane != 'herdr'|LANE != 'herdr'/.test(line));
    for (const line of herdrOnly) expect(line).toMatch(/!= 'meter'/);
    // And it is a patch: 3.N.P on the newest 3.N (release-cut.sh, where the cut decides).
    const cut = script('release-cut.sh').join('\n');
    expect(cut).toContain('" plugins " | " herdr " | " pocket " | " am " | " meter ") bun scripts/lane.ts next-patch');
    expect(cut).toContain('*) bun scripts/version.ts next');
  });

  // The dry run: the attach step as written, with the four binaries the matrix uploads, part.json and
  // meter-keys.json from the tag, and a fake gh and bun. The first meter release carries all four,
  // usagemeter.SHA256SUMS and the signed pointer; with no key listed it attaches nothing.
  describe('a dry run of the attach step', () => {
    const step = at('Attach the binaries, usagemeter.SHA256SUMS and the signed pointer');
    const start = lines.findIndex((line, i) => i > step && line.trim() === 'set -euo pipefail');
    const end = lines.findIndex((line, i) => i > start && line.trim().startsWith('gh release upload "v${VERSION}"'));
    const block = step > -1 && start > step && end > start ? lines.slice(start, end + 1).join('\n') : '';
    const LISTED = '{"keys":[{"keyId":"meter-test","publicKey":"x"}]}';

    function attach(names: string[], keys = LISTED) {
      const dir = mkdtempSync(join(tmpdir(), 'meter-attach-'));
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      mkdirSync(join(dir, 'meter', 'usagemeter'), { recursive: true });
      mkdirSync(join(dir, 'meter-assets'));
      writeFileSync(join(dir, 'meter', 'usagemeter', 'part.json'), readFileSync(join(ROOT, 'meter', 'usagemeter', 'part.json')));
      writeFileSync(join(dir, 'meter', 'usagemeter', 'meter-keys.json'), keys);
      for (const name of names) writeFileSync(join(dir, 'meter-assets', name), `${name} binary`);
      writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/gh.log"\n`);
      writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\necho "$*" >> "${dir}/bun.log"\n`);
      chmodSync(join(bin, 'gh'), 0o755);
      chmodSync(join(bin, 'bun'), 0o755);
      const run = bash(`cd "${dir}"\n${block}`, [], { PATH: `${bin}:${process.env.PATH ?? ''}`, VERSION: '3.109.1', SHA: 'a'.repeat(40), GITHUB_REPOSITORY: 'owner/repo' });
      const read = (name: string) => { try { return readFileSync(join(dir, name), 'utf8'); } catch { return ''; } };
      const result = { ...run, gh: read('gh.log').trim().split('\n').filter(Boolean), bun: read('bun.log').trim().split('\n').filter(Boolean), sums: read('meter-assets/usagemeter.SHA256SUMS') };
      rmSync(dir, { recursive: true, force: true });
      return result;
    }
    const four = Object.values(ARTIFACTS);

    test('is found as the step writes it', () => {
      expect(block).not.toBe('');
      expect(lines[step + 1]?.trim()).toBe('env:');
    });

    test('the first meter release carries the four binaries, darwin-x86_64 included, their sums and the signed pointer', () => {
      const run = attach(four);
      expect(run.status).toBe(0);
      // One upload, --clobber: a re-run after a partial upload completes it (the Reviewer's L3).
      expect(run.gh).toEqual([
        `release upload v3.109.1 ${four.map(name => `meter-assets/${name}`).join(' ')} meter-assets/usagemeter.SHA256SUMS meter-assets/meter.json.sig meter-assets/meter.json --clobber --repo owner/repo`,
      ]);
      expect(run.gh[0]).toContain('meter-assets/usagemeter-darwin-x86_64');
      // Signed and verified before the upload.
      expect(run.bun.map(line => line.split(' ').slice(0, 2).join(' '))).toEqual(['scripts/meter-lane.ts manifest', 'scripts/meter-lane.ts sign', 'scripts/meter-lane.ts verify']);
      const listed = run.sums.trim().split('\n').map(line => line.split(/\s+/)[1]).sort();
      expect(listed).toEqual([...four].sort());
      for (const line of run.sums.trim().split('\n')) expect(line).toMatch(/^[0-9a-f]{64}  usagemeter-[a-z0-9_-]+$/);
    });

    test('no key listed in the tag\'s meter-keys.json: nothing signed, nothing attached', () => {
      for (const keys of ['{"keys":[]}', '{}']) {
        const run = attach(four, keys);
        expect(run.status).toBe(1);
        expect(run.out).toContain('::error::meter/usagemeter/meter-keys.json lists no key: the meter lane is held, nothing is attached');
        expect(run.gh).toEqual([]);
        expect(run.bun).toEqual([]);
      }
    });

    test('a binary missing, or one more than part.json names, attaches nothing', () => {
      for (const names of [four.filter(name => name !== 'usagemeter-darwin-x86_64'), [...four, 'usagemeter-windows-x86_64'], []]) {
        const run = attach(names);
        expect(run.status).toBe(1);
        expect(run.out).toContain('::error::the meter jobs built');
        expect(run.gh).toEqual([]);
      }
    });
  });
});

describe("the plan's 'Anything new since the last release' step", () => {
  const lines = workflow('release-verify.yml');
  const step = lines.findIndex(line => line.trim() === '- name: Anything new since the last release');
  const runLine = lines.findIndex((line, i) => i > step && line.trim() === 'run: |');
  const indent = runLine > -1 ? (/^ */.exec(lines[runLine])?.[0].length ?? 0) + 2 : 0;
  const body: string[] = [];
  for (let i = runLine + 1; step > -1 && runLine > -1 && i < lines.length; i++) {
    if (lines[i].trim() !== '' && (/^ */.exec(lines[i])?.[0].length ?? 0) < indent) break;
    body.push(lines[i].slice(indent));
  }
  const script = body.join('\n');

  // scripts/lane.ts ships <last>, answered from the repository's real diff: yes when a changed path
  // reaches an install; no for the never-shipped ones (docs, scripts, .github, tests, markdown) and
  // a release's own version-only bump of the root package.json. Each call is logged for the tests.
  const FAKE = `#!/usr/bin/env bash
[[ "$1" == scripts/lane.ts && "$2" == ships ]] || { echo "unexpected lane.ts call: $*" >&2; exit 2; }
printf '%s\\n' "$*" >> .lane-calls.log
ships=no
while IFS= read -r path; do
  [ -n "$path" ] || continue
  case "$path" in
    docs/*|scripts/*|.github/*|*/test/*|*.md) continue ;;
    package.json)
      if diff -q <(git show "$3:package.json" | grep -v '"version"') <(grep -v '"version"' package.json) > /dev/null; then continue; fi ;;
  esac
  ships=yes
done <<< "$(git diff --name-only "$3"..HEAD)"
printf '%s\\n' "$ships"
`;

  // A repository whose base is tagged v3.0.0; each commit writes its files and lands with its
  // subject. The step runs as written against it with the fake bun on PATH, its `release=true` going
  // to a temp GITHUB_OUTPUT.
  function cut(commits: { subject: string; files?: Record<string, string> }[], options: { tag?: string | null; bun?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'release-new-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const output = join(dir, 'github-output');
    writeFileSync(output, '');
    const git = (...args: string[]) => {
      const done = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
      if (done.status !== 0) throw new Error(`git ${args.join(' ')}: ${done.stderr}`);
      return done.stdout.trim();
    };
    try {
      git('init', '-q', '-b', 'dev');
      writeFileSync(join(dir, 'package.json'), '{"version":"3.0.0"}\n');
      writeFileSync(join(dir, 'README.md'), '# base\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'chore: the base');
      if (options.tag !== null) git('tag', options.tag ?? 'v3.0.0');
      for (const { subject, files = {} } of commits) {
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), text);
        }
        git('add', '-A');
        git('commit', '-q', '-m', subject);
      }
      writeFileSync(join(bin, 'bun'), options.bun ?? FAKE);
      chmodSync(join(bin, 'bun'), 0o755);
      const done = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GITHUB_OUTPUT: output } });
      let calls: string[] = [];
      try { calls = readFileSync(join(dir, '.lane-calls.log'), 'utf8').trim().split('\n').filter(Boolean); } catch { /* never asked */ }
      return { status: done.status, out: done.stdout, err: done.stderr, output: readFileSync(output, 'utf8'), calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const pocket = 'apps/pocket/android/app/src/main/java/ai/namastex/automagik/PocketViewModel.kt';
  const pocketTest = 'apps/pocket/android/app/src/test/java/ai/namastex/automagik/PocketViewModelChatTest.kt';
  const shipped = 'apps/bots-dsh/src/host/agents.js';

  test('is found as the step writes it, with the ships decision before the subjects', () => {
    expect(script).not.toBe('');
    expect(script).toContain('bun scripts/lane.ts ships "${last}"');
    expect(script).toContain('dev has nothing since ${last}: no release');
    expect(script).toContain('nothing since ${last} reaches an install: no release');
    // The path decision comes first: it alone may release.
    expect(script.indexOf('ships=$(bun scripts/lane.ts ships')).toBeLessThan(script.indexOf('git log --no-merges'));
  });

  test('the #759 shape: a test(pocket) or a docs(...) subject whose diff ships Pocket source releases', () => {
    for (const subject of ['test(pocket): unit-test the view-model chat wiring (#754) (#759)', 'docs(pocket): describe the view-model chat wiring']) {
      const run = cut([{ subject, files: { [pocket]: 'package ai.namastex.automagik\n' } }]);
      expect(run.status).toBe(0);
      expect(run.calls).toEqual(['scripts/lane.ts ships v3.0.0']);
      expect(run.output).toBe('release=true\n');
      expect(run.out).toBe('');
    }
  });

  test('a docs-only or a test-only diff under a never-shipped path is skipped', () => {
    const cases = [
      { subject: 'docs(pocket): explain the wiring', files: { 'docs/pocket/wiring.md': '# wiring\n' } },
      { subject: 'test(pocket): cover the wiring', files: { [pocketTest]: 'class PocketViewModelChatTest\n' } },
    ];
    for (const commit of cases) {
      const run = cut([commit]);
      expect(run.status).toBe(0);
      expect(run.calls).toEqual(['scripts/lane.ts ships v3.0.0']);
      expect(run.output).toBe('');
      expect(run.out).toContain('dev has nothing since v3.0.0: no release');
    }
  });

  test('a chore(release) version-only commit is skipped', () => {
    const run = cut([{ subject: 'chore(release): 3.0.1', files: { 'package.json': '{"version":"3.0.1"}\n' } }]);
    expect(run.status).toBe(0);
    expect(run.calls).toEqual(['scripts/lane.ts ships v3.0.0']);
    expect(run.output).toBe('');
    expect(run.out).toContain('dev has nothing since v3.0.0: no release');
  });

  test('a non-inert subject whose change reaches no install is still skipped by the path decision', () => {
    const cases = [
      { subject: 'feat(tooling): teach the release test to read subjects', files: { 'scripts/release-workflows.test.ts': '// test\n' } },
      { subject: 'chore(ci): let the matrix name its runner', files: { '.github/workflows/ci.yml': 'name: CI\n' } },
    ];
    for (const commit of cases) {
      const run = cut([commit]);
      expect(run.status).toBe(0);
      expect(run.calls).toEqual(['scripts/lane.ts ships v3.0.0']);
      expect(run.output).toBe('');
      expect(run.out).toContain('nothing since v3.0.0 reaches an install: no release');
      expect(run.out).not.toContain('dev has nothing');
    }
  });

  test('a normal subject with a shipped path releases', () => {
    const run = cut([{ subject: 'fix(bots): stop dropping the first message', files: { [shipped]: 'export {};\n' } }]);
    expect(run.status).toBe(0);
    expect(run.calls).toEqual(['scripts/lane.ts ships v3.0.0']);
    expect(run.output).toBe('release=true\n');
  });

  test('the first release, with no tag to measure from, releases without asking ships', () => {
    const run = cut([{ subject: 'feat(bots): the first cut', files: { [shipped]: 'export {};\n' } }], { tag: null });
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([]);
    expect(run.output).toBe('release=true\n');
  });

  test('a failed ships call stops the run instead of reading as nothing to release', () => {
    const run = cut([{ subject: 'test(pocket): cover the wiring', files: { [pocketTest]: 'class T\n' } }], { bun: '#!/usr/bin/env bash\nexit 3\n' });
    expect(run.status).toBe(3);
    expect(run.output).toBe('');
    expect(run.out).toBe('');
  });

  test('an answer that is neither yes nor no stops the run', () => {
    const run = cut([{ subject: 'fix(bots): stop dropping the first message', files: { [shipped]: 'export {};\n' } }], { bun: '#!/usr/bin/env bash\necho maybe\n' });
    expect(run.status).toBe(1);
    expect(run.output).toBe('');
    expect(run.out).toContain("::error::scripts/lane.ts ships v3.0.0 printed 'maybe', not yes or no");
  });
});

describe("the release's plugin set", () => {
  // The tarballs the cut packs and the names plugins.json carries must be one set: an app packed
  // again but filtered out of pluginNames() would publish an asset nothing verified, and a name
  // with no tarball fails releasePlugins() only after the tag.
  test('the pack loop packs exactly the plugins plugins.json names', () => {
    const text = readFileSync(join(import.meta.dir, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    const match = /for app in ([\w- ]+); do\n\s+\(cd "apps\/\$\{app\}" && npm pack/.exec(text);
    expect(match).not.toBeNull();
    const packed = match![1].trim().split(/\s+/).sort();
    const named = pluginNames().map((name) => `${name.replace('@automagik/', '').replace(/-dsh$/, '')}-dsh`).sort();
    expect(packed).toEqual(named);
    // No release asset names an Unfold plugin (they left with RFC 0020).
    expect(packed.filter((name) => name.startsWith('unfold-'))).toEqual([]);
  });
});

// #1703: an empty selected signing slot never falls back to the other one. The am and meter keys
// reach their three steps through one expression each; GitHub evaluates it, so this file holds a
// small model of the expression semantics those bindings use (==, !=, &&, ||, string literals,
// vars.* and secrets.*), applied to the text release.yml carries. It is a model, not GitHub.
type ExprValue = string | boolean | null;
interface ExprContext { vars: Record<string, string>; secrets: Record<string, string> }

function evaluateExpression(source: string, context: ExprContext): ExprValue {
  const tokens: string[] = [];
  const lexer = /\s*(==|!=|&&|\|\||'(?:[^']|'')*'|[A-Za-z_][\w.-]*)/y;
  while (lexer.lastIndex < source.trimEnd().length) {
    const match = lexer.exec(source);
    if (!match) throw new Error(`expression: cannot read ${source.slice(lexer.lastIndex)}`);
    tokens.push(match[1]);
  }
  let at = 0;
  const truthy = (value: ExprValue) => value !== '' && value !== false && value !== null;
  const number = (value: ExprValue) => value === null ? 0 : typeof value === 'boolean' ? Number(value) : value.trim() === '' ? 0 : Number(value);
  const equal = (a: ExprValue, b: ExprValue) => {
    if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
    if (a === null && b === null) return true;
    return number(a) === number(b);
  };
  const primary = (): ExprValue => {
    const token = tokens[at++];
    if (token === undefined) throw new Error('expression: ends early');
    if (token.startsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
    if (token === 'true' || token === 'false') return token === 'true';
    if (token === 'null') return null;
    const [scope, name, ...rest] = token.split('.');
    if (rest.length > 0 || !name || (scope !== 'vars' && scope !== 'secrets')) throw new Error(`expression: the model does not read ${token}`);
    // An unset variable or secret reads as the empty string.
    return context[scope][name] ?? '';
  };
  const comparison = (): ExprValue => {
    const left = primary();
    const op = tokens[at];
    if (op !== '==' && op !== '!=') return left;
    at++;
    const same = equal(left, primary());
    return op === '==' ? same : !same;
  };
  const conjunction = (): ExprValue => {
    let value = comparison();
    while (tokens[at] === '&&') { at++; const right = comparison(); value = truthy(value) ? right : value; }
    return value;
  };
  const disjunction = (): ExprValue => {
    let value = conjunction();
    while (tokens[at] === '||') { at++; const right = conjunction(); value = truthy(value) ? value : right; }
    return value;
  };
  const value = disjunction();
  if (at !== tokens.length) throw new Error(`expression: left over ${tokens.slice(at).join(' ')}`);
  return value;
}

// What an `env:` value becomes: null is empty, a boolean its word.
const asEnv = (value: ExprValue) => value === null ? '' : String(value);

describe('an empty selected signing slot never falls back to the other one (#1703)', () => {
  const lines = workflow('release.yml');
  const text = lines.join('\n');
  const at = (name: string) => lines.findIndex(line => line.trim() === `- name: ${name}`);
  // The expression a step binds `name` to, from that step's own lines.
  const binding = (step: string, name: string) => {
    const start = at(step);
    expect(start).toBeGreaterThan(-1);
    for (const line of lines.slice(start + 1)) {
      if (line.trim().startsWith('- name:') || /^  [a-z-]+:$/.test(line)) break;
      const match = new RegExp(`^\\s+${name}: \\$\\{\\{ (.*) \\}\\}$`).exec(line);
      if (match) return match[1];
    }
    throw new Error(`${step} binds no ${name}`);
  };
  // Throwaway keys, made for this run only: no private key is ever committed.
  const pair = () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return { pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  };
  const lanes = [
    { secret: 'AM_LANE_KEY', signer: 'AM_LANE_SIGNER', steps: ['The am lane\'s signing key', 'Sign and post the am lane'] },
    { secret: 'METER_LANE_KEY', signer: 'METER_LANE_SIGNER', steps: ['The meter lane\'s signing key', 'Attach the binaries, usagemeter.SHA256SUMS and the signed pointer'] },
  ] as const;
  const strict = (secret: string, signer: string) => `vars.${signer} == '${secret}_NEXT' && secrets.${secret}_NEXT || vars.${signer} != '${secret}_NEXT' && secrets.${secret} || ''`;
  const fallback = (secret: string, signer: string) => `vars.${signer} == '${secret}_NEXT' && secrets.${secret}_NEXT || secrets.${secret}`;
  const run = (expression: string, lane: (typeof lanes)[number], selector: string | undefined, primary: string, next: string) =>
    asEnv(evaluateExpression(expression, {
      vars: selector === undefined ? {} : { [lane.signer]: selector },
      secrets: { [lane.secret]: primary, [`${lane.secret}_NEXT`]: next },
    }));

  test('each lane\'s signing steps bind its key with the same strict expression, and the old fallback is gone', () => {
    for (const lane of lanes) {
      const bound = lane.steps.map(step => binding(step, lane.secret));
      expect(bound).toEqual(lane.steps.map(() => strict(lane.secret, lane.signer)));
      expect(lines.filter(line => new RegExp(`^\\s+${lane.secret}: \\$\\{\\{`).test(line)).length).toBe(2);
      expect(text).not.toContain(`|| secrets.${lane.secret} }}`);
    }
    expect(() => binding('Version, commit and tag', 'HERDR_PACK_KEY')).toThrow();
  });

  test('the selector picks one slot, whether or not either secret is filled', () => {
    for (const lane of lanes) {
      for (const step of lane.steps) {
        const expression = binding(step, lane.secret);
        for (const selector of [undefined, '', lane.secret, `${lane.secret}_NEXT`]) {
          for (const primary of ['primary-pem', '']) {
            for (const next of ['next-pem', '']) {
              const want = selector === `${lane.secret}_NEXT` ? next : primary;
              const label = `${step} [${selector}] [${primary}] [${next}]`;
              expect(`${label}: ${run(expression, lane, selector, primary, next)}`).toBe(`${label}: ${want}`);
            }
          }
        }
      }
    }
  });

  test('the issue\'s case: NEXT selected and empty, the primary listed and filled, gives an empty key, which am skips and the meter refuses', () => {
    const primary = pair();
    const amKeys = [{ keyId: amLane.KEY_ID, publicKey: primary.pub }];
    const meterKeys = [{ keyId: meterLane.KEY_ID, publicKey: primary.pub }];
    // The control: the primary itself is a key each lane would sign with.
    expect(amLane.keyVerdict(primary.priv, amKeys).verdict).toBe('sign');
    expect(meterLane.keyVerdict(primary.priv, meterKeys).verdict).toBe('sign');
    for (const lane of lanes) {
      for (const step of lane.steps) {
        const got = run(binding(step, lane.secret), lane, `${lane.secret}_NEXT`, primary.priv, '');
        expect(got).toBe('');
        expect(got).not.toBe('false');
        expect(got).not.toBe(primary.priv);
        // No signature comes from an empty key.
        expect(() => amLane.signPointer(Buffer.from('{}'), got)).toThrow();
        expect(() => meterLane.signPointer(Buffer.from('{}'), got)).toThrow();
      }
      // The old expression fell back to the primary here: the case this test tells apart.
      expect(run(fallback(lane.secret, lane.signer), lane, `${lane.secret}_NEXT`, primary.priv, '')).toBe(primary.priv);
    }
    expect(amLane.keyVerdict('', amKeys)).toEqual({ verdict: 'skip', message: 'AM_LANE_KEY is not set: this release attaches automagik-am-<v>.tgz but posts no am-lane pointer, so installed ams do not update to it. Add the key (bun scripts/am-lane.ts keygen; RFC 0012)' });
    expect(meterLane.keyVerdict('', meterKeys)).toEqual({ verdict: 'fail', message: 'METER_LANE_KEY is not set (the slot METER_LANE_SIGNER names): a meter build is never attached unsigned' });
  });

  test('NEXT selected and filled signs with NEXT: its public key verifies the pointer and the primary\'s does not', () => {
    const primary = pair();
    const next = pair();
    const dir = mkdtempSync(join(tmpdir(), 'signing-slot-'));
    try {
      const commit = 'a'.repeat(40);
      const tgz = join(dir, 'automagik-am-3.109.1.tgz');
      writeFileSync(tgz, 'the am');
      const meterDir = join(dir, 'meter');
      mkdirSync(meterDir);
      const sums = Object.values(meterLane.ARTIFACTS).map(name => {
        writeFileSync(join(meterDir, name), `the ${name}`);
        return `${createHash('sha256').update(`the ${name}`).digest('hex')}  ${name}\n`;
      });
      writeFileSync(join(meterDir, meterLane.SUMS), sums.join(''));
      const pointers = {
        AM_LANE_KEY: { keyId: amLane.KEY_ID, bytes: Buffer.from(JSON.stringify(amLane.pointer(tgz, { version: '3.109.1', commit, issuedAt: 'x' }))), sign: amLane.signPointer, verify: amLane.verify, keyVerdict: amLane.keyVerdict },
        METER_LANE_KEY: { keyId: meterLane.KEY_ID, bytes: Buffer.from(JSON.stringify(meterLane.pointer(meterDir, { version: '3.109.1', commit, issuedAt: 'x' }))), sign: meterLane.signPointer, verify: meterLane.verify, keyVerdict: meterLane.keyVerdict },
      };
      for (const lane of lanes) {
        const p = pointers[lane.secret];
        // During a rotation both public keys are listed; the pointer names the keyId it is signed under.
        const listed = [{ keyId: 'old-slot', publicKey: primary.pub }, { keyId: p.keyId, publicKey: next.pub }];
        for (const step of lane.steps) {
          const got = run(binding(step, lane.secret), lane, `${lane.secret}_NEXT`, primary.priv, next.priv);
          expect(got).toBe(next.priv);
          expect(p.keyVerdict(got, listed).verdict).toBe('sign');
          const sig = p.sign(p.bytes, got);
          expect(p.verify(p.bytes, sig, listed).version).toBe('3.109.1');
          expect(() => p.verify(p.bytes, sig, [{ keyId: p.keyId, publicKey: primary.pub }])).toThrow(/signature does not match/);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no selector, or the primary named, signs with the primary', () => {
    const primary = pair();
    const next = pair();
    for (const lane of lanes) {
      for (const step of lane.steps) {
        for (const selector of [undefined, lane.secret]) {
          expect(run(binding(step, lane.secret), lane, selector, primary.priv, next.priv)).toBe(primary.priv);
          expect(run(binding(step, lane.secret), lane, selector, primary.priv, '')).toBe(primary.priv);
        }
      }
    }
  });

  test('before any key is listed, am skips and the meter stays held, whatever the slot gives', () => {
    const primary = pair();
    const next = pair();
    for (const lane of lanes) {
      for (const step of lane.steps) {
        for (const selector of [undefined, lane.secret, `${lane.secret}_NEXT`]) {
          for (const [p, n] of [[primary.priv, next.priv], [primary.priv, ''], ['', next.priv], ['', '']]) {
            const got = run(binding(step, lane.secret), lane, selector, p, n);
            if (lane.secret === 'AM_LANE_KEY') expect(amLane.keyVerdict(got, []).verdict).toBe('skip');
            else expect(meterLane.keyVerdict(got, []).verdict).toBe('fail');
          }
        }
      }
    }
  });
});

describe('the cut publishing a signed role catalog', () => {
  const lines = workflow('release.yml');
  const { jobs: { cut: { steps } } } = Bun.YAML.parse(lines.join('\n')) as {
    jobs: { cut: { steps: { name?: string; if?: string; env?: Record<string, string>; run?: string }[] } };
  };
  const write = 'Write the role catalog';
  const sign = 'Sign the role catalog';
  const check = 'Check the role catalog';
  const publish = 'Publish the release';
  const notes = '`roles.json` (signed, `roles.json.sig`) lists the official role packages.';

  test('derives stable issuedAt bytes from the selected cut commit in UTC', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-roles-time-'));
    try {
      mkdirSync(join(dir, 'bin'));
      mkdirSync(join(dir, 'release'));
      writeFileSync(join(dir, 'bin/git'), [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        '[[ "$TZ" == UTC ]]',
        '[[ "$1 $2 $3 $4" == "show -s --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=%cd" ]]',
        'case "$5" in',
        '  cut-one) printf "%s\\n" 2026-11-20T03:00:00Z ;;',
        '  cut-two) printf "%s\\n" 2026-11-21T04:05:06Z ;;',
        '  *) exit 64 ;;',
        'esac',
      ].join('\n'), { mode: 0o755 });
      writeFileSync(join(dir, 'bin/bun'), [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        '[[ "$1 $2" == "scripts/lane.ts roles-manifest" ]]',
        'exec "$BUN_BIN" "$LANE_CLI" "$2" "$3" "$4"',
      ].join('\n'), { mode: 0o755 });
      const env = {
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
        BUN_BIN: process.execPath,
        LANE_CLI: join(import.meta.dir, 'lane.ts'),
        VERSION: '9.9.9',
      };
      const run = (sha: string, tz: string) => {
        const result = bash(runOf(lines, write), [], { ...env, SHA: sha, TZ: tz }, dir);
        expect(result.status).toBe(0);
        return readFileSync(join(dir, 'release/roles.json'), 'utf8');
      };
      const first = run('cut-one', 'Pacific/Honolulu');
      expect(run('cut-one', 'Asia/Tokyo')).toBe(first);
      expect(JSON.parse(first).issuedAt).toBe('2026-11-20T03:00:00Z');
      expect(JSON.parse(run('cut-two', 'Pacific/Honolulu')).issuedAt).toBe('2026-11-21T04:05:06Z');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('writes, signs and checks the catalog in order with the same guard as packing', () => {
    const names = ['Pack the plugins', write, sign, check, publish];
    expect(steps.map(step => step.name).filter(name => name && names.includes(name))).toEqual(names);
    const step = (name: string) => steps.find(step => step.name === name)!;
    for (const name of [write, sign, check]) expect(step(name).if).toBe(step('Pack the plugins').if);
    expect(step(write).env).toEqual({ VERSION: '${{ steps.cut.outputs.version }}', SHA: '${{ steps.cut.outputs.sha }}' });
    expect(step(sign).env).toEqual({ PLUGIN_LANE_KEY: '${{ secrets.PLUGIN_LANE_KEY }}' });
    expect(step(sign).run?.trim()).toBe('bun scripts/lane.ts sign release/roles.json > release/roles.json.sig');
    expect(step(check).env).toEqual({ VERSION: '${{ steps.cut.outputs.version }}' });
    expect(step(publish).env).not.toHaveProperty('PLUGIN_LANE_KEY');
  });

  test('keeps plugin checksums and the rolling lane separate from the catalog pair', () => {
    const pack = steps.find(step => step.name === 'Pack the plugins')!;
    const lane = steps.find(step => step.name === 'Sign and post the plugin lane')!;
    expect(pack.run).toContain('(cd release && sha256sum -- * > PLUGINS.SHA256SUMS)');
    expect(pack.run).not.toContain('roles.json');
    expect(steps.indexOf(pack)).toBeLessThan(steps.findIndex(step => step.name === write));
    expect(lane.if).toBe(pack.if);
    expect(lane.run).toContain('gh release upload plugin-lane lane/lane.json lane/lane.json.sig --clobber');
    expect(lane.run).not.toContain('roles.json');
  });

  test('creates the release with both assets only after verification', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-roles-'));
    try {
      for (const folder of ['bin', 'plugin-lane', 'release']) mkdirSync(join(dir, folder));
      for (const file of ['scripts/lane.ts', 'scripts/version.ts', 'am/part.json', 'meter/usagemeter/part.json']) {
        const dest = join(dir, file);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(join(import.meta.dir, '..', file), dest);
      }
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const key = { keyId: KEY_ID, publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
      writeFileSync(join(dir, 'plugin-lane/keys.json'), JSON.stringify({ keys: [key] }));
      writeFileSync(join(dir, 'release/plugins.json'), '{}');
      const sha = '0123456789012345678901234567890123456789';
      const issuedAt = '2026-11-20T03:00:00Z';
      const fake = (command: string, body: string) => writeFileSync(join(dir, 'bin', command), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
      fake('git', [
        '[[ ! -v PLUGIN_LANE_KEY && "$TZ" == UTC ]]',
        `[[ "$*" == 'show -s --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=%cd ${sha}' ]]`,
        `printf '%s\\n' '${issuedAt}'`,
      ].join('\n'));
      fake('bun', 'if [[ "$2" != sign ]]; then [[ ! -v PLUGIN_LANE_KEY ]]; fi\nexec "$BUN_BIN" "$@"');
      fake('gh', `[[ ! -v PLUGIN_LANE_KEY && "$1 $2" == "release create" ]]
printf '%s\\n' "$@" > gh.log`);
      const env = {
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, BUN_BIN: process.execPath,
        VERSION: '9.9.9', SHA: sha, KIND: 'plugins', PRERELEASE: 'true', HERDR: 'no', POCKET: 'no', METER: 'no',
        GITHUB_REPOSITORY: 'owner/repo', GITHUB_OUTPUT: join(dir, 'output'),
      };
      const run = (step: string, overrides: Record<string, string> = {}) => bash(step, [], { ...env, ...overrides }, dir);
      const written = run(runOf(lines, write));
      expect(written.err).toBe('');
      expect(written.status).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, 'release/roles.json'), 'utf8')).issuedAt).toBe(issuedAt);
      expect(run(runOf(lines, sign), { PLUGIN_LANE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }).status).toBe(0);
      const checkThenPublish = `${runOf(lines, check)}\n${runOf(lines, publish)}`;
      const refused = run(checkThenPublish, { VERSION: '9.9.8' });
      expect(refused.status).toBe(1);
      expect(refused.err).toContain('catalog version does not match 9.9.8');
      expect(existsSync(join(dir, 'gh.log'))).toBe(false);

      const published = run(checkThenPublish);
      expect(published.status).toBe(0);
      expect(published.out).toContain(`roles.json for 9.9.9 is signed by ${KEY_ID}`);
      const args = readFileSync(join(dir, 'gh.log'), 'utf8').trimEnd().split('\n');
      expect(args.slice(0, 8)).toEqual([
        'release', 'create', 'v9.9.9', 'release/plugins.json', 'release/roles.json', 'release/roles.json.sig', '--prerelease', '--latest=false',
      ]);
      expect(args[args.indexOf('--notes') + 1]).toContain(notes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a patch without plugins has no role catalog in its release notes', () => {
    const gh = fakeGh();
    try {
      const run = gh.run(runOf(lines, publish), { KIND: 'am', HERDR: 'no', POCKET: 'no', METER: 'no' });
      expect(run.status).toBe(0);
      expect(gh.calls()).toHaveLength(1);
      expect(gh.calls()[0]).not.toContain(notes);
    } finally {
      gh.cleanup();
    }
  });
});

describe('the versioned role catalog release contract', () => {
  test('documents both assets on plugin releases and keeps the rolling lane limited to its own pair', () => {
    const releaseHeader = workflow('release.yml').slice(0, 120).join('\n');
    const parts = readFileSync(join(import.meta.dir, '../docs/rfcs/0011-monorepo-parts-and-releases.md'), 'utf8');
    const laneReadme = readFileSync(join(import.meta.dir, '../plugin-lane/README.md'), 'utf8');
    expect(releaseHeader).toContain('Every versioned release that packs bots-dsh, including prereleases, also carries roles.json and roles.json.sig.');
    expect(parts).toMatch(/\| Plugins \|[^\n]*Every versioned release that packs `bots-dsh`, including prereleases, also carries `roles\.json` and `roles\.json\.sig`\./);
    expect(laneReadme).toContain('Every versioned release that packs `bots-dsh`, including prereleases, also carries the official\nrole catalog `roles.json` and its detached signature `roles.json.sig`, signed with the same key.');
    expect(laneReadme).toContain('The rolling `plugin-lane` release holds only `lane.json` and `lane.json.sig`.');
  });
});

describe('the desktop asset sweep preserving a release\'s role catalog', () => {
  test('adds the catalog exception immediately after the original cut asset exception', () => {
    const lines = workflow('desktop-build.yml');
    const original = 'case "${name}" in automagik-*.tgz|plugins.json|PLUGINS.SHA256SUMS|lane.json|lane.json.sig|automagik-pocket-*.apk|latest.json|usagemeter-*|usagemeter.SHA256SUMS|meter.json|meter.json.sig|server-image.json) continue ;; esac';
    const at = lines.findIndex(line => line.trim() === original);
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1].trim()).toBe('case "${name}" in roles.json|roles.json.sig) continue ;; esac');
  });

  test('keeps the catalog and its signature and deletes a stale catalog backup', () => {
    const gh = fakeGh({ assets: ['lane.json', 'roles.json', 'roles.json.sig', 'roles.json.old'] });
    try {
      expect(gh.run(runOf(workflow('desktop-build.yml'), 'Add the builds to the release'), { REPLACE: 'true' }).status).toBe(0);
      expect(gh.calls().filter(call => call.startsWith('release delete-asset'))).toEqual([
        'release delete-asset v9.9.9 roles.json.old --yes --repo owner/repo',
      ]);
    } finally {
      gh.cleanup();
    }
  });
});
