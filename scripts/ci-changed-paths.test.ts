// CI decides what changed in one `changes` job and every heavy job reads its output in a
// job-level `if`, so an unchanged area is skipped instead of claiming a runner to check out and
// skip. This keeps that wiring honest: a job-level `if` naming an output the `changes` job does
// not write, a leftover `steps.changed` reference (it would skip every step of the job), or a
// detection rule that drifted would skip a check instead of running it (#895). It also pins
// fail-open: a failed `changes` job leaves its outputs empty, and a gated job must skip only an
// explicit `false`, so a red detector runs the area instead of hiding it behind a skipped check.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO = join(import.meta.dir, '..');
const ci = Bun.YAML.parse(
  readFileSync(join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8'),
) as any;

const changes = ci.jobs.changes;
const paths = changes.steps.find((step: any) => step.id === 'paths');

/** The gated job's id, and the `changes` output its job-level `if` reads. */
const GATED: Record<string, string> = {
  herdr: 'herdr',
  scheduler: 'scheduler',
  am: 'am',
  pocket: 'pocket',
  'pocket-link': 'link',
  meter: 'meter',
  usagemeter: 'usagemeter',
  'dsh-sandbox': 'sandbox',
  'runner-vm': 'runnervm',
  id: 'id',
  'brand-font': 'font',
  landing: 'landing',
  pets: 'pets',
  desktop: 'desktop',
  plugin: 'plugins',
  'herdr-macos-doctor': 'macdoctor',
  'reservations-macos': 'macreservations',
  'acp-image-read': 'plugins',
  'acp-windows': 'plugins',
  'vault-keychain-macos': 'mackeychain',
  'acp-macos': 'macacp',
  boot: 'boot',
};
const AREAS = [...new Set(Object.values(GATED)), 'scripts'];

/** The areas of the jobs that run only on a Mac: a push narrows these too. */
const MAC_AREAS = ['macdoctor', 'macreservations', 'mackeychain', 'macacp'];

const UNCHANGED = Object.fromEntries(AREAS.map((area) => [area, 'false']));

/**
 * The area the `changes` script records, and its rule: [variable, a path the rule matches, a
 * path another area owns].
 */
const RULES: Record<string, [string, string, string]> = {
  herdr: ['HERDR_CHANGED_PATHS', 'herdr/x', 'apps/x'],
  scheduler: ['SCHEDULER_CHANGED_PATHS', 'herdr/scheduler/x', 'herdr/x'],
  am: ['AM_CHANGED_PATHS', 'am/x', 'apps/x'],
  pocket: ['POCKET_CHANGED_PATHS', 'apps/pocket/x', 'apps/x'],
  link: ['POCKET_LINK_CHANGED_PATHS', 'herdr/mods/pocket-link/x', 'herdr/x'],
  meter: ['METER_CHANGED_PATHS', 'meter/statusline/x', 'meter/usagemeter/x'],
  usagemeter: ['USAGEMETER_CHANGED_PATHS', 'meter/usagemeter/x', 'meter/statusline/x'],
  sandbox: ['SANDBOX_CHANGED_PATHS', 'apps/dsh-sandbox/x', 'apps/x'],
  runnervm: ['RUNNER_VM_CHANGED_PATHS', 'am/runner/spawn.mjs', 'am/bin/am'],
  id: ['ID_CHANGED_PATHS', 'apps/id/x', 'apps/landing/x'],
  font: ['BRAND_FONT_CHANGED_PATHS', 'scripts/brand-font/rebuild.mjs', 'docs/brand/tokens/tokens.json'],
  landing: ['LANDING_CHANGED_PATHS', 'apps/landing/index.html', 'apps/id/src/index.ts'],
  pets: ['PETS_CHANGED_PATHS', 'apps/automagik-pets/src/bake.js', 'apps/desktop/src/dsh.js'],
  desktop: ['DESKTOP_CHANGED_PATHS', 'apps/desktop/src/dsh.js', 'am/bin/am'],
  plugins: ['PLUGINS_CHANGED_PATHS', 'apps/welcome-dsh/index.js', 'apps/landing/index.html'],
  macdoctor: ['MAC_DOCTOR_CHANGED_PATHS', 'herdr/x', '.github/workflows/release.yml'],
  macreservations: ['MAC_RESERVATIONS_CHANGED_PATHS', 'apps/bots-dsh/src/host/user-name.js', 'apps/bots-dsh/src/host/bot.js'],
  mackeychain: ['MAC_KEYCHAIN_CHANGED_PATHS', 'apps/vault-dsh/src/run.js', 'apps/vault-bitwarden-dsh/index.js'],
  macacp: ['MAC_ACP_CHANGED_PATHS', 'apps/acp-dsh/src/host/account.js', 'apps/bots-dsh/src/host/bot.js'],
  boot: ['BOOT_CHANGED_PATHS', 'scripts/boot-check.mjs', 'apps/desktop/src/dsh.js'],
  scripts: ['SCRIPTS_CHANGED_PATHS', 'scripts/lane.ts', 'docs/example.md'],
};

/** The inputs each rule carries beyond its own folder, which must still count as a change. */
const CROSS = [
  ['SCRIPTS_CHANGED_PATHS', 'package.json'],
  ['SCRIPTS_CHANGED_PATHS', 'bun.lock'],
  ['SCRIPTS_CHANGED_PATHS', '.automagik-toolchain.json'],
  ['SCRIPTS_CHANGED_PATHS', '.github/node-versions.json'],
  ['SCRIPTS_CHANGED_PATHS', '.claude/skills/automagik-brand/SKILL.md'],
  ['SCRIPTS_CHANGED_PATHS', 'docs/brand/logo/README.md'],
  ['SCRIPTS_CHANGED_PATHS', 'docs/rfcs/README.md'],
  ['SCRIPTS_CHANGED_PATHS', 'plugin-lane/keys.json'],
  ['SCRIPTS_CHANGED_PATHS', 'marketplace/index.json'],
  ['SCRIPTS_CHANGED_PATHS', 'apps/landing/styles.css'],
  ['SCRIPTS_CHANGED_PATHS', 'apps/desktop/scripts/after-sign.cjs'],
  ['SCRIPTS_CHANGED_PATHS', 'apps/bots-dsh/src/host/role-catalog.js'],
  ['SCRIPTS_CHANGED_PATHS', 'am/copies.json'],
  ['SCRIPTS_CHANGED_PATHS', 'herdr/test/parts-manifest.test.mjs'],
  ['SCRIPTS_CHANGED_PATHS', 'meter/schema/query/v1/envelope.schema.json'],
  ['SCRIPTS_CHANGED_PATHS', 'server/fetch-plugins.mjs'],
  ['HERDR_CHANGED_PATHS', 'herdr-layout/layouts/automagik.json'],
  ['HERDR_CHANGED_PATHS', 'scripts/lane.ts'],
  ['HERDR_CHANGED_PATHS', '.github/node-versions.json'],
  ['SCHEDULER_CHANGED_PATHS', '.github/workflows/ci.yml'],
  ['AM_CHANGED_PATHS', 'herdr/mods/am-sidebar/bin/run.sh'],
  ['AM_CHANGED_PATHS', '.github/node-versions.json'],
  ['POCKET_CHANGED_PATHS', 'package.json'],
  ['POCKET_LINK_CHANGED_PATHS', 'herdr/test/fixtures/transcript-folder-rule.json'],
  ['USAGEMETER_CHANGED_PATHS', 'meter/schema/query/v1/envelope.schema.json'],
  ['METER_CHANGED_PATHS', '.github/workflows/ci.yml'],
  ['SANDBOX_CHANGED_PATHS', '.github/workflows/ci.yml'],
  ['RUNNER_VM_CHANGED_PATHS', 'am/test/vm-run.sh'],
  ['RUNNER_VM_CHANGED_PATHS', 'apps/bots-dsh/src/host/runner-client.js'],
  ['RUNNER_VM_CHANGED_PATHS', 'apps/bots-dsh/src/host/bot-shell.js'],
  ['RUNNER_VM_CHANGED_PATHS', 'apps/bots-dsh/src/shared/registry.js'],
  ['RUNNER_VM_CHANGED_PATHS', 'apps/bots-dsh/test/member-wall-probe.test.js'],
  ['RUNNER_VM_CHANGED_PATHS', 'apps/bots-dsh/test/harness-resolve.mjs'],
  ['RUNNER_VM_CHANGED_PATHS', 'apps/bots-dsh/dev/harness/package.json'],
  ['RUNNER_VM_CHANGED_PATHS', '.github/scripts/apt-canonical-sources.sh'],
  ['RUNNER_VM_CHANGED_PATHS', '.github/workflows/ci.yml'],
  ['RUNNER_VM_CHANGED_PATHS', '.github/node-versions.json'],
  ['ID_CHANGED_PATHS', '.github/workflows/ci.yml'],
  ['ID_CHANGED_PATHS', '.github/scripts/apt-canonical-sources.sh'],
  ['BRAND_FONT_CHANGED_PATHS', 'docs/brand/fonts/fredoka-latin.woff2'],
  ['BRAND_FONT_CHANGED_PATHS', 'docs/brand/fonts/README.md'],
  ['BRAND_FONT_CHANGED_PATHS', '.github/workflows/ci.yml'],
  ['LANDING_CHANGED_PATHS', 'docs/brand/tokens/tokens.json'],
  ['LANDING_CHANGED_PATHS', 'herdr/scripts/privacy-check.mjs'],
  ['LANDING_CHANGED_PATHS', 'herdr/scripts/privacy-list.json'],
  ['LANDING_CHANGED_PATHS', 'apps/bots-dsh/src/client/stage.js'],
  ['LANDING_CHANGED_PATHS', 'apps/bots-dsh/src/client/art/inline.js'],
  ['LANDING_CHANGED_PATHS', 'apps/bots-dsh/src/client/art/lamp.webp'],
  ['LANDING_CHANGED_PATHS', 'apps/bots-dsh/src/client/art/genie-expressions.webp'],
  ['LANDING_CHANGED_PATHS', 'apps/bots-dsh/src/client/art/omni-expressions.webp'],
  ['LANDING_CHANGED_PATHS', 'apps/bots-dsh/src/host/pets/automagik/spritesheet.webp'],
  ['LANDING_CHANGED_PATHS', 'apps/desktop/assets/dmg-source/genie.png'],
  ['LANDING_CHANGED_PATHS', 'package.json'],
  ['LANDING_CHANGED_PATHS', 'bun.lock'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/client/characters.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/client/inks.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/client/pet-poses.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/pet-studio/validator.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/pet-studio/headless.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/pets/genie-clay/pet.json'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/approval-policy.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/attachment-text.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/constants.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/dirent-kind.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/folder-access.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/folders.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/pets.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/refusal.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/host/text.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/shared/folder-access.js'],
  ['PETS_CHANGED_PATHS', 'apps/bots-dsh/src/shared/windows-names.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/welcome-dsh/dev/harness/package.json'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/client/avatar-library.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/host/code-core.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/host/code-env.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/host/constants.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/host/core-probe.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/host/dirent-kind.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/bots-dsh/src/shared/attach-record.js'],
  ['DESKTOP_CHANGED_PATHS', 'apps/vault-onepassword-dsh/src/sdk-pin.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/dshTui.mjs'],
  ['DESKTOP_CHANGED_PATHS', 'am/approved.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/bin/dsh-sandbox.mjs'],
  ['DESKTOP_CHANGED_PATHS', 'am/bin/hc-socket-mask.mjs'],
  ['DESKTOP_CHANGED_PATHS', 'am/hermesPair.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/layoutSafe.mjs'],
  ['DESKTOP_CHANGED_PATHS', 'am/loginWords.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/logins.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/model.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/models.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/release.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/retired.js'],
  ['DESKTOP_CHANGED_PATHS', 'am/workers.js'],
  ['DESKTOP_CHANGED_PATHS', 'plugin-lane/keys.json'],
  ['DESKTOP_CHANGED_PATHS', 'package.json'],
  ['DESKTOP_CHANGED_PATHS', '.github/workflows/desktop-build.yml'],
  ['DESKTOP_CHANGED_PATHS', '.github/workflows/linux-image.yml'],
  ['DESKTOP_CHANGED_PATHS', '.github/workflows/follow-omni.yml'],
  ['DESKTOP_CHANGED_PATHS', '.github/workflows/boot-check.yml'],
  ['DESKTOP_CHANGED_PATHS', '.github/workflows/release.yml'],
  ['PLUGINS_CHANGED_PATHS', 'apps/desktop/omni.json'],
  ['PLUGINS_CHANGED_PATHS', 'server/gate.mjs'],
  ['PLUGINS_CHANGED_PATHS', 'plugin-lane/keys.json'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/accountsHere.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/accountsPlanRecord.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/accountsRows.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/accountsWrite.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/attach.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/hermesPair.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/loginProbe.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/loginRecord.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/loginWords.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/logins.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/model.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/models.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/am-sidebar/retired.js'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/mods/pocket-link/chat/package.json'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/test/fixtures/transcript-folder-rule.json'],
  ['PLUGINS_CHANGED_PATHS', 'herdr/scripts/privacy-list.json'],
  ['PLUGINS_CHANGED_PATHS', 'am/runner/proto.mjs'],
  ['PLUGINS_CHANGED_PATHS', 'docs/brand/tokens/tokens.json'],
  ['PLUGINS_CHANGED_PATHS', 'docs/rfcs/fixtures/0033-document-names.json'],
  ['PLUGINS_CHANGED_PATHS', 'docs/cloud/0024-reservations-setup.md'],
  ['PLUGINS_CHANGED_PATHS', 'package.json'],
  ['PLUGINS_CHANGED_PATHS', 'scripts/test-guard.mjs'],
  ['PLUGINS_CHANGED_PATHS', 'scripts/test-guard-flush.mjs'],
  ['PLUGINS_CHANGED_PATHS', 'scripts/test-guard-reporter.mjs'],
  ['PLUGINS_CHANGED_PATHS', 'scripts/integration-gate.mjs'],
  ['PLUGINS_CHANGED_PATHS', 'scripts/integration-groups.json'],
  ['PLUGINS_CHANGED_PATHS', 'scripts/integration-gate-reporter.mjs'],
  ['PLUGINS_CHANGED_PATHS', '.github/node-versions.json'],
  ['MAC_DOCTOR_CHANGED_PATHS', '.github/node-versions.json'],
  ['MAC_RESERVATIONS_CHANGED_PATHS', '.github/node-versions.json'],
  ['MAC_KEYCHAIN_CHANGED_PATHS', '.github/node-versions.json'],
  ['MAC_ACP_CHANGED_PATHS', '.github/node-versions.json'],
  ['BOOT_CHANGED_PATHS', 'apps/desktop/omni.json'],
  ['BOOT_CHANGED_PATHS', 'apps/desktop/profile/package.json'],
  ['BOOT_CHANGED_PATHS', 'apps/desktop/test/version.test.js'],
  ['BOOT_CHANGED_PATHS', 'package.json'],
  ['BOOT_CHANGED_PATHS', 'bun.lock'],
  ['BOOT_CHANGED_PATHS', '.github/workflows/boot-check.yml'],
];

/** Runs the `changes` job's real script the way the runner does, with an output file. */
function decide(
  { event = 'pull_request', base = '', head = '', cwd = REPO, rules = {}, allowFailure = false }:
    { event?: string; base?: string; head?: string; cwd?: string; rules?: Record<string, string>;
      allowFailure?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changed-paths-'));
  try {
    const output = join(dir, 'output');
    const summary = join(dir, 'summary');
    writeFileSync(output, '');
    writeFileSync(summary, '');
    const result = spawnSync('bash', ['-c', paths.run], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...ci.env,
        ...rules,
        BASE: base,
        EVENT: event,
        HEAD_SHA: head,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    if (!allowFailure && (result.status !== 0 || result.stdout.includes('::error::'))) {
      throw new Error(`the changes script failed: ${result.stdout}${result.stderr}`);
    }
    const lines = readFileSync(output, 'utf8').trim().split('\n').filter(Boolean);
    const outputs = Object.fromEntries(lines.map((line) => line.split('=')));
    return { ...result, outputs, summary: readFileSync(summary, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function git(dir: string, ...args: string[]) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=ci', '-c', 'user.email=ci@example.com', ...args],
    { cwd: dir, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** A throwaway repository: one commit per tree, so a base...head range is real. */
function scratchRepo(trees: Record<string, string>[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changed-paths-git-'));
  git(dir, 'init', '-q');
  const commits: string[] = [];
  for (const [index, tree] of trees.entries()) {
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `tree ${index}`);
    commits.push(git(dir, 'rev-parse', 'HEAD'));
  }
  return { dir, commits };
}

describe('the changes job', () => {
  test('publishes one output per area, including the repo job’s full script suite', () => {
    expect(Object.keys(changes.outputs).sort()).toEqual([...AREAS].sort());
    for (const area of AREAS) {
      expect(changes.outputs[area]).toBe(`\${{ steps.paths.outputs.${area} }}`);
    }
    // The old Linux-only Pocket Link detector is this job's `link` output now.
    expect(ci.jobs['pocket-link-changes']).toBeUndefined();
    // `git diff BASE...HEAD` needs the base commit locally, so the checkout keeps its history.
    expect(changes.steps[0].with['fetch-depth']).toBe(0);
  });

  test('is the first job, and merge queue, nightly and manual runs check every area', () => {
    expect(Object.keys(ci.jobs)[0]).toBe('changes');
    expect(ci.on.workflow_dispatch).toBeDefined();
    expect(ci.on.schedule).toHaveLength(1);
    // Only a push reads the base here, and one that cannot be compared checks every area too.
    for (const event of ['push', 'merge_group', 'workflow_dispatch', 'schedule']) {
      const result = decide({ event, base: 'not-a-commit' });
      expect(result.outputs).toEqual(Object.fromEntries(AREAS.map((area) => [area, 'true'])));
      expect(result.summary).toContain('| herdr | true |');
    }
  });

  test('a push checks every area, but a Mac-only job only when its code changed', () => {
    const { dir, commits } = scratchRepo([
      { 'README.md': 'first\n' },
      { '.github/workflows/release.yml': 'name: Release\n' },
      { 'apps/vault-dsh/src/run.js': 'export {};\n' },
    ]);
    try {
      const all = Object.fromEntries(AREAS.map((area) => [area, 'true']));
      const noMac = { ...all, ...Object.fromEntries(MAC_AREAS.map((area) => [area, 'false'])) };
      const push = (base: string, head: string, event = 'push') =>
        decide({ event, base, head, cwd: dir }).outputs;
      expect(push(commits[1], commits[2])).toEqual({ ...noMac, mackeychain: 'true' });
      expect(push(commits[0], commits[1])).toEqual(noMac);
      for (const event of ['schedule', 'workflow_dispatch', 'merge_group']) {
        expect(push(commits[1], commits[2], event)).toEqual(all);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a force push that drops a change to a Mac-only job still runs it', () => {
    const { dir, commits: [first, dropped] } = scratchRepo([
      { 'README.md': 'first\n' },
      { 'apps/acp-dsh/src/host/account.js': 'export {};\n' },
    ]);
    try {
      git(dir, 'branch', 'keeps-the-dropped-commit');
      const macs = (head: string) => {
        const { outputs } = decide({ event: 'push', base: dropped, head, cwd: dir });
        return MAC_AREAS.filter((area) => outputs[area] === 'true');
      };
      expect(macs(first)).toEqual(['macacp']);
      git(dir, 'checkout', '-q', '--detach', first);
      writeFileSync(join(dir, 'README.md'), 'second\n');
      git(dir, 'commit', '-q', '-am', 'another change');
      expect(macs(git(dir, 'rev-parse', 'HEAD'))).toEqual(['macacp']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('checks every area when the base this checkout has cannot be compared', () => {
    const base = '0'.repeat(40);
    const result = decide({ event: 'pull_request', base, head: git(REPO, 'rev-parse', 'HEAD') });
    expect(result.outputs).toEqual(Object.fromEntries(AREAS.map((area) => [area, 'true'])));
  });

  test('a CI workflow change checks every area', () => {
    const { dir, commits: [base, head] } = scratchRepo([
      { 'README.md': 'first\n' },
      { '.github/workflows/ci.yml': 'name: CI\n' },
    ]);
    try {
      const { outputs } = decide({ base, head, cwd: dir });
      expect(outputs).toEqual(Object.fromEntries(AREAS.map((area) => [area, 'true'])));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('on a pull request, only the areas whose rule matches the diff are true', () => {
    const { dir, commits } = scratchRepo([
      { 'README.md': 'first\n' },
      { 'docs/example.md': '# Example\n' },
      { 'meter/statusline/statusline.mjs': 'export {};\n' },
    ]);
    try {
      // Every rule reads the pull request's head (HEAD_SHA); the job also checks it out.
      git(dir, 'checkout', '-q', '--detach', commits[1]);
      const docsOnly = decide({ base: commits[0], head: commits[1], cwd: dir });
      expect(docsOnly.outputs).toEqual(UNCHANGED);

      git(dir, 'checkout', '-q', '--detach', commits[2]);
      const withMeter = decide({ base: commits[0], head: commits[2], cwd: dir });
      expect(withMeter.outputs).toEqual({ ...UNCHANGED, meter: 'true' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['apps/landing/index.html', ['landing']],
    ['apps/id/src/index.ts', ['id']],
    ['apps/bots-dsh/src/host/bot.js', ['plugins', 'boot']],
    ['apps/bots-dsh/src/host/user-name.js', ['plugins', 'boot', 'macreservations']],
    ['apps/acp-dsh/src/host/account.js', ['plugins', 'boot', 'macacp']],
    ['apps/vault-dsh/src/run.js', ['plugins', 'boot', 'mackeychain']],
    ['.github/workflows/desktop-build.yml', ['desktop', 'plugins']],
    ['apps/bots-dsh/src/host/pets.js', ['pets', 'plugins', 'boot']],
    ['apps/bots-dsh/package.json', ['desktop', 'plugins', 'boot', 'macreservations']],
    ['apps/bots-dsh/src/client/privacy.js', ['desktop', 'plugins', 'boot']],
    ['apps/bots-dsh/src/host/privacy.js', ['desktop', 'plugins', 'boot']],
    ['apps/bots-dsh/src/host/code-tree.js', ['desktop', 'plugins', 'boot']],
    ['apps/bots-dsh/src/shared/registry.js', ['desktop', 'plugins', 'boot', 'runnervm']],
  ] as const)('a PR changing %s selects the matching areas', (file, expected) => {
    const { dir, commits: [base, head] } = scratchRepo([
      { 'README.md': 'first\n' },
      { [file]: 'changed\n' },
    ]);
    try {
      const { status, outputs } = decide({ base, head, cwd: dir });
      expect(status).toBe(0);
      expect(outputs).toEqual({
        ...UNCHANGED,
        scripts: 'true',
        ...Object.fromEntries(expected.map((area) => [area, 'true'])),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a late grep failure publishes no area outputs', () => {
    const { dir, commits: [base, head] } = scratchRepo([
      { 'README.md': 'first\n' },
      { 'docs/example.md': '# Example\n' },
    ]);
    try {
      const result = decide({ base, head, cwd: dir, rules: { BOOT_CHANGED_PATHS: '[' }, allowFailure: true });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('::error::grep for boot over the changed paths failed');
      expect(result.outputs).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('moving a shared input away still checks the jobs that read it', () => {
    const { dir, commits: [base] } = scratchRepo([
      { 'docs/example.md': '# Example\n', 'apps/bots-dsh/src/client/stage.js': 'export {};\n' },
    ]);
    try {
      git(dir, 'mv', 'apps/bots-dsh/src/client/stage.js', 'docs/stage.js');
      git(dir, 'commit', '-q', '-m', 'move the Stage theme');
      const head = git(dir, 'rev-parse', 'HEAD');
      const { outputs } = decide({ base, head, cwd: dir });
      expect(outputs).toEqual({ ...UNCHANGED, landing: 'true', desktop: 'true', plugins: 'true', boot: 'true', scripts: 'true' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the ID job asserts the steps it gates', () => {
    const steps = ci.jobs.id.steps;
    // The second read of the diff (#895) needs the base commit, so the checkout keeps history.
    expect(steps[0].with['fetch-depth']).toBe(0);
    const assert = steps.find((step: any) => step.name === 'Assert the steps ran');
    expect(assert.if).toBe('always()');
    expect(assert.run).toContain('grep -E "${ID_CHANGED_PATHS}"');
    for (const id of ['check', 'test', 'mutations']) {
      expect(steps.some((step: any) => step.id === id)).toBe(true);
      expect(assert.env.OUTCOMES).toContain(`${id}=\${{ steps.${id}.outcome }}`);
    }
  });

  test('reads only the pull request, not base commits newer than its base.sha', () => {
    // GitHub checks out a merge with today's base, while the event's base.sha can be the
    // older base the pull request was opened on: a release bump on the base since then must
    // not mark herdr, am, Pocket or usagemeter as changed on a docs-only pull request.
    const { dir, commits: [base] } = scratchRepo([{ 'README.md': 'first\n' }]);
    try {
      git(dir, 'checkout', '-q', '-b', 'pr');
      mkdirSync(join(dir, 'docs'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'note.md'), 'docs only\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'docs only');
      const docsHead = git(dir, 'rev-parse', 'HEAD');
      git(dir, 'checkout', '-q', '--detach', base);
      for (const path of ['package.json', 'herdr/package.json', 'am/VERSION', 'meter/usagemeter/Cargo.toml']) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), '3.165.0\n');
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'release bump on the base');
      git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', docsHead);
      const docsOnly = decide({ base, head: docsHead, cwd: dir });
      for (const area of AREAS) expect(docsOnly.outputs[area]).toBe('false');

      // The same base move under a pull request that does touch herdr/ still checks herdr.
      git(dir, 'checkout', '-q', 'pr');
      writeFileSync(join(dir, 'README.md'), 'second\n');
      mkdirSync(join(dir, 'herdr'), { recursive: true });
      writeFileSync(join(dir, 'herdr', 'x.mjs'), 'export {};\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'herdr change');
      const herdrHead = git(dir, 'rev-parse', 'HEAD');
      const herdr = decide({ base, head: herdrHead, cwd: dir });
      expect(herdr.outputs.herdr).toBe('true');
      expect(herdr.outputs.pocket).toBe('false');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('moving the runner VM script away still checks the runner VM', () => {
    // Rename detection would list only the new name, which the rule does not match.
    const { dir, commits: [base] } = scratchRepo([
      { 'README.md': 'first\n', 'am/test/vm-run.sh': '#!/bin/sh\necho rows\n' },
    ]);
    try {
      git(dir, 'mv', 'am/test/vm-run.sh', 'am/test/rows.sh');
      git(dir, 'commit', '-q', '-m', 'move the VM script');
      const head = git(dir, 'rev-parse', 'HEAD');
      const { outputs } = decide({ base, head, cwd: dir });
      expect(outputs.runnervm).toBe('true');
      expect(outputs.herdr).toBe('false');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const assert = ci.jobs['runner-vm'].steps.find((step: any) => step.name === 'Assert the steps ran');
    expect(assert.run).toContain('git diff --no-renames --name-only');
  });

  test('a schema-only pull request checks Pocket and usagemeter', () => {
    const { dir, commits: [base, head] } = scratchRepo([
      { 'README.md': 'first\n' },
      { 'meter/schema/fixtures/full.json': '{}\n' },
    ]);
    try {
      const { outputs } = decide({ base, head, cwd: dir });
      expect(outputs.pocket).toBe('true');
      expect(outputs.usagemeter).toBe('true');
      expect(outputs.meter).toBe('false');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Evaluates a job-level `if` for the expression subset this workflow uses. */
function jobWouldRun(
  condition: string,
  { outputs = {}, cancelled = false }:
    { outputs?: Record<string, string>; cancelled?: boolean } = {},
) {
  const expression = condition.replace(/^\s*\$\{\{\s*/, '').replace(/\s*\}\}\s*$/, '');
  // `!cancelled()`, `&&`, `!=` and the output paths are valid JavaScript too; GitHub evaluates
  // this subset the same way, an empty output included (it is not the string 'false').
  const evaluate = new Function('needs', 'cancelled', `return (${expression});`);
  return Boolean(evaluate({ changes: { outputs } }, () => cancelled));
}

describe('a gated job', () => {
  test('is fail-open: only an explicit false output skips the area', () => {
    for (const [id, area] of Object.entries(GATED)) {
      const gated = ci.jobs[id];
      expect([gated.needs].flat()).toContain('changes');
      // A failed `changes` job leaves its outputs empty; that must run the area, not hide it.
      expect(jobWouldRun(gated.if, { outputs: {} })).toBe(true);
      // A successful detection still runs a changed area and skips an unchanged one.
      expect(jobWouldRun(gated.if, { outputs: { [area]: 'true' } })).toBe(true);
      expect(jobWouldRun(gated.if, { outputs: { [area]: 'false' } })).toBe(false);
      // A cancelled run is the one case that still stops every gated job.
      expect(jobWouldRun(gated.if, { outputs: {}, cancelled: true })).toBe(false);
      expect(gated.if).toBe(
        `\${{ !cancelled() && needs.changes.outputs.${area} != 'false' }}`,
      );
      // The detection step lives in `changes`: a leftover reference would skip every step.
      expect(JSON.stringify(gated.steps ?? [])).not.toContain('steps.changed');
    }
  });

  test('privacy and nodes run independently of the changed paths', () => {
    for (const id of ['privacy', 'nodes']) {
      expect(ci.jobs[id].needs).toBeUndefined();
      expect(ci.jobs[id].if).toBeUndefined();
    }
  });

  test('full-history checkouts filter blobs only when they read current files and trees', () => {
    const historical = ['am', 'desktop', 'herdr', 'repo'];
    const blobless = [
      'brand-font', 'changes', 'dsh-sandbox', 'id', 'landing', 'meter', 'pets',
      'plugin', 'pocket', 'runner-vm', 'scheduler', 'usagemeter',
    ];
    const fullHistory: string[] = [];
    for (const [id, job] of Object.entries<any>(ci.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith('actions/checkout@') || step.with?.['fetch-depth'] !== 0) {
          continue;
        }
        fullHistory.push(id);
        expect(step.with['persist-credentials'], id).toBe(false);
        expect(step.with.filter, id).toBe(blobless.includes(id) ? 'blob:none' : undefined);
      }
    }
    expect(fullHistory.sort()).toEqual([...historical, ...blobless].sort());
  });

  test.each([
    ['landing', 'LANDING_CHANGED_PATHS', ['test', 'browser']],
    ['pets', 'PETS_CHANGED_PATHS', ['test']],
    ['desktop', 'DESKTOP_CHANGED_PATHS', ['test', 'sharp']],
    ['plugin', 'PLUGINS_CHANGED_PATHS', ['generated', 'lint', 'test', 'test_shard']],
  ] as const)('%s independently asserts the expected step outcomes', (id, rule, ids) => {
    const { steps } = ci.jobs[id];
    const checkout = steps.find((step: any) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout.with['fetch-depth']).toBe(0);
    const assert = steps.find((step: any) => step.name === 'Assert the steps ran');
    expect(assert.if).toBe('always()');
    expect(assert.shell).toBe('bash');
    if (id !== 'landing') expect(assert['working-directory']).toBe('.');
    expect(assert.run).toContain(`grep -E "\${${rule}}"`);
    expect(assert.run).toContain('git diff --no-renames --name-only');
    for (const stepId of ids) {
      expect(steps.some((step: any) => step.id === stepId)).toBe(true);
      expect(assert.env.OUTCOMES).toContain(`steps.${stepId}.outcome`);
    }
  });

  test.each([
    [undefined, ['generated', 'lint', 'test']],
    ['1/4', ['generated', 'lint', 'test_shard']],
    ['2/4', ['test_shard']],
    ['3/4', ['test_shard']],
    ['4/4', ['test_shard']],
    ['1/2', ['generated', 'lint', 'test_shard']],
    ['2/2', ['test_shard']],
  ] as const)('the plugin assertion requires the checks for shard %s', (shard, required) => {
    const assert = ci.jobs.plugin.steps.find((step: any) => step.name === 'Assert the steps ran');
    const outcomes = Object.fromEntries(
      ['generated', 'lint', 'test', 'test_shard'].map((id) => [id, { outcome: 'skipped' }]),
    );
    // The expression uses the same operators as JavaScript and GitHub's numbered format slots.
    const format = (template: string, ...values: string[]) =>
      template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]);
    const startsWith = (value: string | undefined, prefix: string) => (value ?? '').startsWith(prefix);
    const evaluate = (expression: string) =>
      new Function('matrix', 'steps', 'format', 'startsWith', `return (${expression});`)(
        { shard }, outcomes, format, startsWith,
      );
    for (const id of ['generated', 'lint', 'test', 'test_shard'] as const) {
      const step = ci.jobs.plugin.steps.find((step: any) => step.id === id);
      const condition = step.if.replace(/^\$\{\{ (.*) \}\}$/, '$1');
      expect(Boolean(evaluate(condition)), id).toBe(required.some((requiredId) => requiredId === id));
    }
    const render = () => (assert.env.OUTCOMES as string)
      .replace(/\$\{\{ (.*?) \}\}/g, (_, expression) => evaluate(expression))
      .trim();
    expect(render()).toBe(required.map((id) => `${id}=skipped`).join(' '));
    const run = () => spawnSync('bash', ['-c', assert.run], {
      encoding: 'utf8',
      env: { ...process.env, EVENT: 'merge_group', OUTCOMES: render() },
    });
    const skipped = run();
    expect(skipped.status).toBe(1);
    expect(skipped.stdout).toContain('did not succeed: ' + required.join(' '));
    for (const id of required) outcomes[id].outcome = 'success';
    expect(run().status).toBe(0);
  });

  test('keeps recognizable names, including distinct Herdr shards', () => {
    for (const id of Object.keys(GATED)) expect(ci.jobs[id].name).toBeDefined();
    expect(ci.jobs.herdr.name).toBe(
      'herdr pack (Node ${{ matrix.node }}, shard ${{ matrix.shard }}/3)',
    );
    expect(ci.jobs.herdr.strategy.matrix.shard).toEqual([1, 2, 3]);
    expect(ci.jobs['pocket-link'].name).toBe('Pocket Link bridge (${{ matrix.os }})');
    expect(ci.jobs.usagemeter.name).toBe('usagemeter (${{ matrix.os }})');
    expect(ci.jobs.meter.name).toBe('Meter status line');
    expect(ci.jobs.id.name).toBe('Automagik ID (local Workers runtime)');
    expect(ci.jobs['brand-font'].name).toBe('Brand font rebuild');
    expect(ci.jobs['runner-vm'].name).toBe('Member runner on a throwaway VM');
  });

  test('reads a rule defined once, with the cross-area inputs each rule carries', () => {
    const defined = Object.keys(ci.env).filter((name) => name.endsWith('_CHANGED_PATHS'));
    expect(defined.sort()).toEqual(Object.values(RULES).map(([name]) => name).sort());
    for (const [id, body] of Object.entries<any>(ci.jobs)) {
      for (const name of defined) {
        expect(body.env?.[name], `${id} must not redefine ${name}`).toBeUndefined();
      }
    }
    for (const [area, [name, yes, no]] of Object.entries(RULES)) {
      const pattern = new RegExp(ci.env[name]);
      expect(pattern.test(yes)).toBe(true);
      expect(pattern.test(no)).toBe(false);
      expect(paths.run).toContain(`grep_area ${area} "\${${name}}"`);
    }
    for (const [name, path] of CROSS) {
      expect(new RegExp(ci.env[name]).test(path), `${name} must match ${path}`).toBe(true);
    }
  });

  // A Mac-only job is skipped unless its rule matches, so a rule that misses a file its tests
  // load would hide a break until the nightly run. Starting from the files the job's own
  // commands name, this follows relative and @automagik imports, files read through
  // new URL(..., import.meta.url), and each module's package.json. A computed path is not followed.
  test.each([
    ['reservations-macos', 'MAC_RESERVATIONS_CHANGED_PATHS', []],
    ['vault-keychain-macos', 'MAC_KEYCHAIN_CHANGED_PATHS', []],
    // `bun install` and `bun run harness` read these.
    ['acp-macos', 'MAC_ACP_CHANGED_PATHS', ['apps/acp-dsh/bun.lock', 'apps/acp-dsh/dev/harness/package.json']],
    ['herdr-macos-doctor', 'MAC_DOCTOR_CHANGED_PATHS', []],
  ] as const)('the %s rule covers every file its tests load', (id, rule, installs) => {
    const job = ci.jobs[id];
    const named = job.steps.flatMap((step: any) => {
      const cwd = step['working-directory'] ?? job.defaults?.run?.['working-directory'] ?? '.';
      return [...(step.run ?? '').matchAll(/(?:^|\s)(\.{0,2}\/?[\w-][\w./-]*\.(?:m?js|sh|sb))(?=\s|$)/gm)]
        .map(([, path]) => join(cwd, path));
    });
    expect(named.some((file: string) => /\.(test|native)\.m?js$/.test(file)), `${id} names a test`).toBe(true);
    const pattern = new RegExp(ci.env[rule]);
    const seen = new Set<string>();
    const queue: string[] = [...named, ...installs];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      // A folder is only a base for other paths.
      if (existsSync(join(REPO, file)) && statSync(join(REPO, file)).isDirectory()) continue;
      expect(pattern.test(file), `${rule} must match ${file}`).toBe(true);
      if (!/\.m?js$/.test(file)) continue;
      // The reservations job copies this one file out of its package, so no package.json is read.
      if (!file.endsWith('/reservation-evidence.js')) {
        let folder = dirname(file);
        while (!existsSync(join(REPO, folder, 'package.json'))) folder = dirname(folder);
        queue.push(join(folder, 'package.json'));
      }
      const source = readFileSync(join(REPO, file), 'utf8');
      const relative = [
        ...source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g),
        ...source.matchAll(/\bnew URL\(\s*['"](\.{1,2}\/[^'"]+)['"],\s*import\.meta\.url/g),
      ];
      for (const [, path] of relative) {
        // The job installs this driver at the root of a copy of apps/bots-dsh, beside ../acp.
        queue.push(file.endsWith('/reservation-driver.mjs')
          ? join('apps/bots-dsh', path.replace('../acp/', '../acp-dsh/'))
          : join(dirname(file), path));
      }
      for (const [, name, path] of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]@automagik\/([\w-]+)(\/[^'"]+)?['"]/g)) {
        const manifest = JSON.parse(readFileSync(join(REPO, 'apps', name, 'package.json'), 'utf8'));
        queue.push(join('apps', name, manifest.exports[`.${path ?? ''}`]));
      }
    }
    expect(seen.size).toBeGreaterThan(named.length + installs.length + 1);
  });

  test('the landing rule covers every derived-art source in the manifest', () => {
    const manifest = JSON.parse(
      readFileSync(join(REPO, 'apps/landing/assets/art/manifest.json'), 'utf8'),
    ) as { files: Record<string, { source: string }> };
    const sources = new Set(Object.values(manifest.files).map((entry) => entry.source));
    const pattern = new RegExp(ci.env.LANDING_CHANGED_PATHS);
    for (const source of sources) {
      expect(pattern.test(source), source).toBe(true);
    }
  });
});

describe('the repo job', () => {
  const repo = ci.jobs.repo;
  const full = repo.steps.find((step: any) => step.id === 'script_tests');
  const assertion = repo.steps.find((step: any) => step.name === 'Assert the steps ran');

  test('always runs the required checks and skips the full suite only on explicit false', () => {
    expect(repo.name).toBe('Versions and market index');
    expect(repo.needs).toBe('changes');
    expect(repo.if).toBe('${{ !cancelled() }}');
    const lint = repo.steps.find((step: any) => step.name === 'Lint release scripts');
    expect(lint.if).toBeUndefined();
    expect(lint.run).toContain('shellcheck scripts/release-gates.sh scripts/release-cut.sh');
    for (const run of [
      'bun scripts/version.ts check', 'bun scripts/marketplace.ts check', 'bun scripts/lane.ts check-roles',
      'bun test scripts/ci-changed-paths.test.ts scripts/ci-result.test.ts scripts/ci-runner.test.ts ' +
        'scripts/node-versions.test.ts scripts/pr-reviewer/group.test.ts',
    ]) {
      const step = repo.steps.find((step: any) => step.run?.trim() === run);
      expect(step).toBeDefined();
      expect(step.if).toBeUndefined();
    }
    expect(full.run).toBe('bun test scripts');
    expect(full.if).toBe("needs.changes.outputs.scripts != 'false'");
    expect(assertion.if).toBe('always()');
    expect(assertion.env.OUTCOME).toBe('${{ steps.script_tests.outcome }}');
  });

  test('independent assertion requires success for moved inputs and uncomparable or non-PR runs', () => {
    const { dir, commits: [base, docsOnly] } = scratchRepo([
      { 'scripts/example.ts': 'export {};\n' },
      { 'docs/example.md': '# Example\n' },
    ]);
    try {
      git(dir, 'mv', 'scripts/example.ts', 'docs/example.ts');
      git(dir, 'commit', '-q', '-m', 'move a script input');
      const moved = git(dir, 'rev-parse', 'HEAD');
      expect(decide({ base, head: moved, cwd: dir }).outputs.scripts).toBe('true');

      const run = (head: string, outcome = 'skipped', env = {}) =>
        spawnSync('bash', ['-c', assertion.run], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env, ...ci.env, BASE: base, HEAD_SHA: head, EVENT: 'pull_request',
            RUNNER_TEMP: dir, OUTCOME: outcome, ...env,
          },
        });
      expect(run(docsOnly).status).toBe(0);
      expect(run(moved).status).toBe(1);
      expect(run(moved, 'success').status).toBe(0);
      expect(run(docsOnly, 'skipped', { BASE: '0'.repeat(40) }).status).toBe(1);
      expect(run(docsOnly, 'skipped', { EVENT: 'merge_group' }).status).toBe(1);
      expect(run('missing-head', 'success').status).toBe(1);
      expect(run(moved, 'success', { SCRIPTS_CHANGED_PATHS: '[' }).status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the brand font gate', () => {
  test('a font-only pull request checks the font rebuild and its consumers', () => {
    const { dir, commits: [base, head] } = scratchRepo([
      { 'README.md': 'first\n' },
      { 'docs/brand/fonts/fredoka-latin.woff2': 'font\n' },
    ]);
    try {
      const { outputs } = decide({ base, head, cwd: dir });
      expect(outputs).toEqual({ ...UNCHANGED, font: 'true', landing: 'true', plugins: 'true', scripts: 'true' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const steps = ci.jobs['brand-font'].steps;
    // The second read of the diff (#895) needs the base commit, so the checkout keeps history.
    expect(steps[0].with['fetch-depth']).toBe(0);
    const assert = steps.find((step: any) => step.name === 'Assert the steps ran');
    expect(assert.if).toBe('always()');
    expect(assert.run).toContain('grep -E "${BRAND_FONT_CHANGED_PATHS}"');
    expect(steps.some((step: any) => step.id === 'rebuild')).toBe(true);
    expect(assert.env.OUTCOMES).toBe('rebuild=${{ steps.rebuild.outcome }}');
  });
});

test('Pocket CI runs the full Gradle gate with separate dependency and build caches', () => {
  const steps = ci.jobs.pocket.steps;
  const caches = steps.filter((step: any) => step.uses?.startsWith('actions/cache@'));
  expect(caches.map((step: any) => step.with.path.trim().split('\n'))).toEqual([
    ['~/.gradle/caches', '~/.gradle/wrapper'],
    ['${{ runner.temp }}/pocket-gradle-build-cache'],
  ]);
  expect(caches[1].with.key).toContain("hashFiles('apps/pocket/android/**', 'package.json',");
  expect(caches[1].with.key).not.toContain('github.sha');
  expect(caches[1].with['restore-keys'].trim()).toBe('pocket-gradle-build-v1-${{ runner.os }}-${{ runner.arch }}-');
  expect(steps.find((step: any) => step.uses?.startsWith('gradle/actions/setup-gradle@')).with['cache-disabled']).toBe(true);
  expect(steps.find((step: any) => step.id === 'debug_key').run).toContain('store="$RUNNER_TEMP/pocket-debug.keystore"');

  const build = steps.find((step: any) => step.id === 'build').run;
  expect(build.match(/\bargs=\(([^)]*)\)/)?.[1].trim().split(/\s+/)).toEqual([
    '--no-daemon', '--max-workers=4', '--build-cache', '--stacktrace',
    '--init-script', '"$RUNNER_TEMP/pocket-cache.init.gradle"',
    ':app:assembleGithubDebug', ':app:testGithubDebugUnitTest', ':app:lintGithubDebug',
    ':app:testPlayDebugUnitTest', ':app:lintPlayDebug',
  ]);
  expect(build).toContain("new File(System.getenv('RUNNER_TEMP'), 'pocket-gradle-build-cache')");
  expect(build).toContain("name.startsWith('signingConfigWriter')");
  expect(build).toContain('tasks.withType(Test).configureEach');
});

describe('the Pocket Link aggregate', () => {
  test('still fails when detection or coverage is missing, and still skips a safe skip', () => {
    const required = ci.jobs['pocket-link-required'];
    expect(required.needs).toEqual(['changes', 'pocket-link']);
    expect(required.if).toBe('always()');
    const step = required.steps[0];
    expect(step.env.DETECTION).toBe('${{ needs.changes.result }}');
    expect(step.env.CHANGED).toBe('${{ needs.changes.outputs.link }}');
    expect(step.env.TESTS).toBe('${{ needs.pocket-link.result }}');
    expect(step.run).toContain('false:skipped');
    expect(step.env.EVENT).toBe('${{ github.event_name }}');
    const status = (changed: string, result: string, detection = 'success', event = 'pull_request') => spawnSync('bash', ['-c', step.run], {
      env: { ...process.env, EVENT: event, DETECTION: detection, CHANGED: changed, TESTS: result },
    }).status;
    expect(status('true', 'success')).toBe(0);
    expect(status('false', 'skipped')).toBe(0);
    // A leg GitHub never gave a machine: CI result reads which one (scripts/ci-result.test.ts).
    for (const event of ['pull_request', 'push']) expect(status('true', 'abandoned', 'success', event)).toBe(0);
    for (const event of ['schedule', 'workflow_dispatch', 'merge_group']) {
      expect(status('true', 'abandoned', 'success', event)).toBe(1);
      expect(status('true', 'success', 'success', event)).toBe(0);
    }
    for (const event of ['pull_request', 'push']) {
      for (const result of ['failure', 'cancelled', 'skipped', '']) expect(status('true', result, 'success', event)).toBe(1);
    }
    expect(status('false', 'abandoned')).toBe(1);
    expect(status('true', 'abandoned', 'failure')).toBe(1);
  });
});

describe('the Herdr test shards', () => {
  const herdr = ci.jobs.herdr;
  const tests = herdr.steps.find((step: any) => step.id === 'tests');
  const PINNED = 'test/standalone-check.test.mjs';
  // The eight files #2479 split out: the cli and worker suites, on a runner of their own.
  const SLOW = [
    'cli', 'cli-restart', 'cli-handoff', 'cli-rate-limit', 'cli-grants-removal',
    'worker', 'worker-report', 'worker-reap-skills',
  ].map((name) => `test/${name}.test.mjs`);
  const APP_LEG = 'matrix.node == needs.nodes.outputs.release && matrix.shard == 1';

  /**
   * The Tests step's own script, run in `cwd` (a folder holding `test/`) with a stand-in `node`
   * first on PATH that prints the files `node --test` was given instead of running them.
   */
  function runShard(cwd: string, shard: string | number) {
    const bin = mkdtempSync(join(tmpdir(), 'ci-herdr-shard-bin-'));
    try {
      writeFileSync(
        join(bin, 'node'),
        '#!/bin/sh\n[ "$1" = --test ] || exit 64\nshift\nprintf \'ran %s\\n\' "$@"\n',
        { mode: 0o755 },
      );
      const result = spawnSync('bash', ['-c', tests.run], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SHARD: String(shard) },
      });
      const files = result.stdout.split('\n')
        .filter((line) => line.startsWith('ran '))
        .map((line) => line.slice('ran '.length));
      return { status: result.status, stdout: result.stdout, files };
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  /** A scratch pack folder whose `test/` holds the named files, each `bytes` long. */
  function scratchPack(files: Record<string, number>) {
    const dir = mkdtempSync(join(tmpdir(), 'ci-herdr-shard-pack-'));
    mkdirSync(join(dir, 'test'));
    for (const [file, bytes] of Object.entries(files)) writeFileSync(join(dir, file), 'x'.repeat(bytes));
    return dir;
  }

  const slowFiles = Object.fromEntries(SLOW.map((file) => [file, 10]));

  test('three shards, none empty, run every herdr test file exactly once', () => {
    const cwd = join(REPO, 'herdr');
    const all = readdirSync(join(cwd, 'test'))
      .filter((name) => name.endsWith('.test.mjs'))
      .map((name) => `test/${name}`);
    const shards = (herdr.strategy.matrix.shard as number[]).map((shard) => runShard(cwd, shard));
    expect(shards).toHaveLength(3);
    for (const shard of shards) {
      expect(shard.status).toBe(0);
      expect(shard.files.length).toBeGreaterThan(0);
    }
    const [rest1, slow, rest3] = shards.map((shard) => shard.files);
    // Sorted without deduplicating: a file in two shards or in none fails here.
    expect([...rest1, ...slow, ...rest3].sort()).toEqual([...all].sort());
    expect(new Set([...rest1, ...slow, ...rest3]).size).toBe(all.length);
    // The slow shard is still #2479's eight files and nothing else.
    expect(slow).toEqual(SLOW);
    // Only shard 1 has the real herdr-app, so the test that needs it is always there, first.
    expect(rest1[0]).toBe(PINNED);
    expect(rest3).not.toContain(PINNED);
    // Balanced by size: giving each file to the lighter shard leaves them at most one file apart.
    const size = (file: string) => statSync(join(cwd, file)).size;
    const total = (files: string[]) => files.reduce((sum, file) => sum + size(file), 0);
    const largest = Math.max(...[...rest1, ...rest3].map(size));
    expect(Math.abs(total(rest1) - total(rest3))).toBeLessThanOrEqual(largest);
  });

  test('the split is by size, largest first, with the name breaking a tie', () => {
    const dir = scratchPack({
      ...slowFiles,
      [PINNED]: 5,
      'test/a.test.mjs': 4,
      'test/b.test.mjs': 30,
      'test/c.test.mjs': 20,
      'test/d.test.mjs': 30,
    });
    try {
      // Largest first is b, d (the name breaks their tie), c, a. Shard 1 starts with the pinned
      // file (5): b (30) goes to 3, the lighter; d (30) to 1 (35); c (20) to 3 (50); a (4) to
      // 1 (39).
      expect(runShard(dir, 1).files).toEqual([PINNED, 'test/d.test.mjs', 'test/a.test.mjs']);
      expect(runShard(dir, 3).files).toEqual(['test/b.test.mjs', 'test/c.test.mjs']);
      expect(runShard(dir, 2).files).toEqual(SLOW);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['the herdr-app test is missing', { ...slowFiles, 'test/a.test.mjs': 3, 'test/b.test.mjs': 2 }],
    ['a slow file is missing', {
      ...Object.fromEntries(SLOW.slice(1).map((file) => [file, 10])),
      [PINNED]: 5,
      'test/a.test.mjs': 3,
    }],
    ['shard 3 would be empty', { ...slowFiles, [PINNED]: 5 }],
  ] as const)('fails every shard when %s', (_, files) => {
    const dir = scratchPack(files);
    try {
      for (const shard of [1, 2, 3]) {
        const result = runShard(dir, shard);
        expect(result.status).toBe(1);
        expect(result.files).toEqual([]);
        expect(result.stdout).toContain('must cover every test/*.test.mjs file once');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses a shard the matrix does not name', () => {
    const result = runShard(join(REPO, 'herdr'), 4);
    expect(result.status).toBe(1);
    expect(result.files).toEqual([]);
    expect(result.stdout).toContain('::error::Unknown Herdr test shard: 4');
  });

  test('the herdr-app steps run on the release Node leg of shard 1, never a literal version', () => {
    expect([herdr.needs].flat()).toContain('nodes');
    const gated = herdr.steps.filter((step: any) => String(step.if ?? '').includes('matrix.'));
    expect(gated.map((step: any) => step.name)).toEqual([
      'Prepare the apt archive cache',
      'Restore the herdr-app package cache',
      'Point apt at the canonical Ubuntu archive',
      'herdr-app system libraries',
      'Every pack mod loads in herdr-app',
    ]);
    for (const step of gated) expect(step.if).toBe(APP_LEG);
    // The real check in the Tests step is on that leg too, in the shard that holds its test.
    expect(tests.env.SHARD).toBe('${{ matrix.shard }}');
    expect(tests.env.AUTOMAGIK_HERDR_APP_CHECK).toContain(`\${{ ${APP_LEG} &&`);
    // A literal such as '24' stops matching when the versions file changes, and the check
    // would then skip on every leg with the job still green.
    expect(JSON.stringify(herdr)).not.toMatch(/matrix\.node\s*[!=]=\s*['"\\\d]/);
  });
});
