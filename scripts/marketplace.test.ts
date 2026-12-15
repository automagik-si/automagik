import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { INDEX_PATH, LEGACY_REPO_URL, REPO_URL, REPO_URLS, VETTED, checkIndex, pinIndex, unlisted } from './marketplace';
import { pluginNames } from './release-plugins';

const providers = ['@automagik/vault-bitwarden-dsh', '@automagik/vault-bitwarden-secrets-dsh', '@automagik/vault-onepassword-dsh'];
const repoDir = join(import.meta.dir, '..');
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
const team = JSON.parse(readFileSync(join(repoDir, 'apps/bots-dsh/package.json'), 'utf8'));
const indexWith = (source: Record<string, unknown>, version = team.version, engines = team.engines) => ({
  format: 1,
  title: { en: 'Test' },
  plugins: [{ name: team.name, versions: [{ version, publishTimestamp: 1, source, ...(engines ? { engines } : {}) }] }],
});

type IndexPlugin = { name: string; versions: { source: { url: string; path?: string } }[] };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function withGitRepo(testRepo: (repo: string, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'marketplace-test-'));
  try {
    const repo = join(root, 'repo');
    git(root, 'init', '--object-format=sha1', '--initial-branch=main', repo);
    testRepo(repo, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('market index', () => {
  test('checks the complete published index', () => {
    expect(checkIndex(JSON.parse(readFileSync(INDEX_PATH, 'utf8')), repoDir)).toEqual([]);
  });

  test('accepts an ancestor but rejects an existing commit outside HEAD and a shallow boundary', () => {
    withGitRepo((repo, root) => {
      writeFileSync(join(repo, 'package.json'), JSON.stringify(team));
      git(repo, 'add', 'package.json');
      git(repo, 'commit', '-m', 'Add package');
      const ancestor = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'commit', '--allow-empty', '-m', 'Move HEAD forward');
      const tip = git(repo, 'rev-parse', 'HEAD');
      const unrelated = git(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'Unrelated commit');
      const indexAt = (commit: string) => indexWith({ type: 'git', url: REPO_URL, commit });
      const unreachable = (commit: string) => `${team.name}@${team.version}: commit ${commit} is not reachable from HEAD`;
      expect(checkIndex(indexAt(ancestor), repo)).toEqual([]);
      expect(checkIndex(indexAt(unrelated), repo)).toEqual([unreachable(unrelated)]);

      const shallow = join(root, 'shallow');
      git(root, 'clone', '--depth=1', pathToFileURL(repo).href, shallow);
      expect(checkIndex(indexAt(tip), shallow)).toEqual([]);
      expect(checkIndex(indexAt(ancestor), shallow)).toEqual([`${unreachable(ancestor)} (this clone is shallow)`]);
    });
  });

  test('checks shared manifests per entry and preserves the order of manifest errors', () => {
    withGitRepo((repo) => {
      const manifest = { name: team.name, version: '1.0.0', engines: { dsh: '^1.0.0' }, description: 'Olá' };
      for (const folder of ['valid', 'broken', 'tree/package.json', 'link']) {
        mkdirSync(join(repo, folder), { recursive: true });
      }
      writeFileSync(join(repo, 'valid/package.json'), JSON.stringify(manifest, null, 2) + '\n');
      writeFileSync(join(repo, 'broken/package.json'), '{"name":\n');
      writeFileSync(join(repo, 'tree/package.json/child'), 'a file in the tree');
      // Even a symlink whose blob bytes are valid manifest JSON must fail the file-mode check.
      symlinkSync(JSON.stringify(manifest), join(repo, 'link/package.json'));
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'Add manifest fixtures');
      const commit = git(repo, 'rev-parse', 'HEAD');
      const versionAt = (path: string, version: string, dsh = '^1.0.0') => ({
        version, publishTimestamp: 1, engines: { dsh }, source: { type: 'git', url: REPO_URL, commit, path },
      });
      const index = {
        format: 1,
        title: { en: 'Test' },
        plugins: [{
          name: team.name,
          versions: [
            versionAt('missing', '1.0.1'),
            versionAt('valid', '1.0.0', '^2.0.0'),
            versionAt('broken', '1.0.2'),
            versionAt('valid', '1.0.3'),
            versionAt('tree', '1.0.4'),
          ],
        }, {
          name: '@automagik/other-dsh',
          versions: [versionAt('valid', '1.0.0')],
        }],
      };
      expect(checkIndex(index, repo)).toEqual([
        `${team.name}@1.0.1: ${commit} has no missing/package.json`,
        `${team.name}@1.0.0: lists dsh ^2.0.0 but its package.json declares ^1.0.0`,
        `${team.name}@1.0.2: ${commit} has no broken/package.json`,
        `${team.name}@1.0.3: ${commit.slice(0, 9)}:valid/package.json is ${team.name}@1.0.0`,
        `${team.name}@1.0.4: ${commit} has no tree/package.json`,
        `@automagik/other-dsh@1.0.0: ${commit.slice(0, 9)}:valid/package.json is ${team.name}@1.0.0`,
      ]);
      const link = { ...index, plugins: [{ name: team.name, versions: [versionAt('link', '1.0.0')] }] };
      expect(checkIndex(link, repo)).toEqual([`${team.name}@1.0.0: ${commit} has no link/package.json`]);
    });
  });

  test('lists every plugin of this repository, by its folder, and otherwise only vetted forks', () => {
    const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
    const ours = index.plugins.filter((plugin: IndexPlugin) => REPO_URLS.includes(plugin.versions[0]?.source.url));
    const listed = ours.map((plugin: IndexPlugin) => plugin.name);
    // A plugin not released yet is listed by its first release's pin, from its automagik.market.
    for (const name of pluginNames().filter((name) => !listed.includes(name))) {
      const manifest = JSON.parse(readFileSync(join(repoDir, 'apps', name.replace('@automagik/', ''), 'package.json'), 'utf8'));
      if (!manifest.dsh || providers.includes(name)) {
        expect(manifest.automagik?.market).toBeUndefined();
        continue;
      }
      const market = manifest.automagik?.market;
      expect(typeof market?.title?.en).toBe('string');
      expect(typeof market?.description?.en).toBe('string');
      expect(Object.keys(index.metadata.categories)).toContain(market.category);
    }
    expect(listed.filter((name: string) => !pluginNames().includes(name))).toEqual([]);
    for (const name of providers) {
      expect(unlisted(name)).toBe(true);
      expect(index.plugins.some((plugin: IndexPlugin) => plugin.name === name)).toBe(false);
    }
    for (const plugin of ours) {
      for (const entry of plugin.versions) {
        expect(REPO_URLS).toContain(entry.source.url);
        expect(entry.source.path).toBe(`apps/${plugin.name.replace('@automagik/', '')}`);
      }
    }
    for (const plugin of index.plugins.filter((plugin: IndexPlugin) => !ours.includes(plugin))) {
      for (const entry of plugin.versions) expect(VETTED).toContain(entry.source.url);
    }
  });

  test('no Unfold plugin is listed: they come with Unfold\'s own instance, and a release never adds one', () => {
    const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
    expect(index.plugins.filter((plugin: { name: string }) => plugin.name.startsWith('@automagik/unfold-'))).toEqual([]);
    // None is left here (RFC 0020), and the name guard keeps one out of the release set.
    expect(pluginNames().filter(unlisted)).toEqual(providers);
    // A listing of an Unfold name is dropped at the next release, and the check refuses one,
    // whatever source it points at (no Unfold folder is left to point at).
    const listed = { ...index, plugins: [{ name: '@automagik/unfold-bridge-dsh', versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: REPO_URL, commit: head, path: 'apps/bots-dsh' } }] }] };
    expect(checkIndex(structuredClone(listed), repoDir)).toContain('@automagik/unfold-bridge-dsh: is unlisted, so the index must not carry it');
    expect(pinIndex(structuredClone(listed), repoDir, 'HEAD').plugins.filter((plugin) => unlisted(plugin.name))).toEqual([]);
  });

  test('a commit that holds the package passes', () => {
    expect(checkIndex(indexWith({ type: 'git', url: REPO_URL, commit: head, path: 'apps/bots-dsh' }), repoDir)).toEqual([]);
    // An entry pinned before its part moved still passes: the old name redirects.
    expect(checkIndex(indexWith({ type: 'git', url: LEGACY_REPO_URL, commit: head, path: 'apps/bots-dsh' }), repoDir)).toEqual([]);
  });

  test('an entry lists the DSH range its package.json declares, which covers the DSH its tests run on', () => {
    const source = { type: 'git', url: REPO_URL, commit: head, path: 'apps/bots-dsh' };
    expect(checkIndex(indexWith(source, team.version, { dsh: '>=0.2.1-rc.2 <0.3.0' }), repoDir)[0]).toMatch(/lists dsh >=0\.2\.1-rc\.2 <0\.3\.0 but its package\.json declares/);
    expect(checkIndex(indexWith(source, team.version, null), repoDir)[0]).toMatch(/lists dsh \(none\)/);
    // Each plugin of ours declares a tested range, and the DSH its tests run on is in it.
    for (const name of pluginNames()) {
      const folder = join(repoDir, 'apps', name.replace('@automagik/', ''));
      const range = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).engines?.dsh;
      expect(typeof range).toBe('string');
      if (providers.includes(name)) continue;
      const tested = JSON.parse(readFileSync(join(folder, 'dev/harness/package.json'), 'utf8')).dependencies['@deepseek-ai/dsh'];
      expect(Bun.semver.satisfies(tested, range)).toBe(true);
    }
  });

  test('a wrong version, a missing folder, another repository or an unknown commit fail', () => {
    expect(checkIndex(indexWith({ type: 'git', url: REPO_URL, commit: head, path: 'apps/bots-dsh' }, '9.9.9'), repoDir)[0]).toMatch(/is @automagik\/bots-dsh@/);
    expect(checkIndex(indexWith({ type: 'git', url: REPO_URL, commit: head, path: 'apps/nothing' }), repoDir)[0]).toMatch(/has no apps\/nothing\/package\.json/);
    expect(checkIndex(indexWith({ type: 'git', url: 'https://github.com/automagik-dev/omni', commit: head, path: 'apps/bots-dsh' }), repoDir)[0]).toMatch(/every source is a commit of/);
    expect(checkIndex(indexWith({ type: 'git', url: REPO_URL, commit: 'f'.repeat(40), path: 'apps/bots-dsh' }), repoDir)[0]).toMatch(/not reachable/);
  });

  test('lists Genie at the commit the welcome installs it from', () => {
    const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
    const genie = JSON.parse(readFileSync(join(repoDir, 'apps/welcome-dsh/package.json'), 'utf8')).automagik.genie;
    const listed = index.plugins.find((plugin: IndexPlugin) => plugin.name === '@automagik/genie-dsh');
    expect(listed.versions[0]).toMatchObject({
      version: genie.version,
      source: { type: 'git', url: genie.repository.replace(/\.git$/, ''), commit: genie.commit, path: genie.path },
    });
  });

  test('a release lists a plugin of ours that is not listed yet, from its package.json automagik.market', () => {
    const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
    const pinned = pinIndex({ ...index, plugins: [] }, repoDir, 'HEAD');
    const pack = pinned.plugins.find((plugin) => plugin.name === '@automagik/locale-pt-br-dsh');
    const manifest = JSON.parse(execFileSync('git', ['show', 'HEAD:apps/locale-pt-br-dsh/package.json'], { cwd: repoDir, encoding: 'utf8' }));
    expect(pack).toMatchObject({
      title: manifest.automagik.market.title,
      description: manifest.automagik.market.description,
      author: 'Automagik',
      homepage: `${REPO_URL}/tree/dev/apps/locale-pt-br-dsh#readme`,
      repository: { url: REPO_URL, directory: 'apps/locale-pt-br-dsh' },
      metadata: { category: manifest.automagik.market.category, keywords: manifest.automagik.market.keywords, labels: ['official'] },
      versions: [{ version: manifest.version, source: { type: 'git', url: REPO_URL, commit: head, path: 'apps/locale-pt-br-dsh' }, engines: { dsh: manifest.engines.dsh } }],
    });
    // only plugins with a market block join (ACP agents, the pt-BR pack); the Bot team and the
    // welcome are listed by hand
    expect(pinned.plugins.map((plugin) => plugin.name)).toEqual(['@automagik/acp-dsh', '@automagik/alex-dsh', '@automagik/locale-pt-br-dsh', '@automagik/vault-dsh']);
    expect(checkIndex(pinned, repoDir)).toEqual([]);
  });

  test('a release lists a plugin still under the old name (automagik-dev) under this one', () => {
    // locale-pt-br-dsh and acp-dsh kept automagik-dev from release to release (automagik-si/dsh-marketplace#15).
    const old = { type: 'git', url: LEGACY_REPO_URL, commit: head, path: 'apps/bots-dsh' };
    const pinned = pinIndex(indexWith(old), repoDir, 'HEAD');
    const [latest, ...rest] = pinned.plugins.find((plugin) => plugin.name === team.name).versions;
    expect(latest.source).toEqual({ type: 'git', url: REPO_URL, commit: head, path: 'apps/bots-dsh' });
    expect(rest).toEqual([]);
  });

  test('a vetted fork passes at its commit, proven by dsh-marketplace', () => {
    expect(checkIndex(indexWith({ type: 'git', url: VETTED[0], commit: 'a'.repeat(40) }, '1.0.0'), repoDir)).toEqual([]);
  });

  test('alex repository is a vetted git source while unfold plugins remain unlisted', () => {
    const alexUrl = 'https://github.com/automagik-si/alex';
    expect(VETTED).toContain(alexUrl);
    const alexIndex = {
      format: 1,
      title: { en: 'Test' },
      plugins: [{
        name: '@automagik/alex-harness-dsh',
        versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: alexUrl, commit: 'a'.repeat(40) } }],
      }],
    };
    expect(checkIndex(alexIndex, repoDir)).toEqual([]);
    const unfoldFromAlex = {
      format: 1,
      title: { en: 'Test' },
      plugins: [{
        name: '@automagik/unfold-bot-dsh',
        versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: alexUrl, commit: 'a'.repeat(40) } }],
      }],
    };
    expect(unlisted('@automagik/unfold-bot-dsh')).toBe(true);
    expect(checkIndex(unfoldFromAlex, repoDir)).toContain('@automagik/unfold-bot-dsh: is unlisted, so the index must not carry it');
  });

  test('lists @automagik/workit-dsh from the vetted workit repository', () => {
    const workitUrl = 'https://github.com/automagik-si/workit';
    expect(VETTED).toContain(workitUrl);
    const index = JSON.parse(readFileSync(INDEX_PATH, 'utf8'));
    const listed = index.plugins.find((plugin: IndexPlugin) => plugin.name === '@automagik/workit-dsh');
    expect(listed).toMatchObject({
      name: '@automagik/workit-dsh',
      versions: [{
        version: '0.1.0',
        publishTimestamp: 1797377267,
        source: {
          type: 'git',
          url: workitUrl,
          commit: '0302d38cb9933342ada4d8f578a527b0ce944ce6',
          path: 'plugins/workit-dsh',
        },
        engines: {
          dsh: '>=0.3.0-rc.2 <0.4.0-0',
        },
      }],
    });
    expect(checkIndex(index, repoDir)).toEqual([]);
  });
});
