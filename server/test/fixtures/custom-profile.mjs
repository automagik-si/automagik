// A server whose owner customised its profile, on an image with DSH 0.2.2-rc.2, and the image
// with DSH 0.3.0-rc.2 it updates to.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, stringify } from 'yaml'
import { profileDirOf } from '../../lib.mjs'
import { checkProfile } from '../../profile-check.mjs'
import { followImage } from '../../profile-follow.mjs'
import { PLUGINS } from '../../plugin-payload.mjs'

const manifest = JSON.parse(readFileSync(new URL('../../profile/package.json', import.meta.url), 'utf8'))
export const OLD_DSH = '>=0.2.2-rc.2 <0.3.0-0'
const NEW_DSH = '>=0.3.0-rc.2 <0.4.0-0'
export const LOCAL = '@example/local-dsh', RELEASE = '@example/release-dsh', HOSTED = '@example/hosted-dsh'

export const installAnchor = process.env.DSH_READINESS_TEST_ANCHOR ??
  fileURLToPath(new URL('../../../apps/bots-dsh/dev/harness/node_modules/@deepseek-ai/dsh/package.json', import.meta.url))
export const skip = !existsSync(installAnchor) && '0.3 DSH test harness is absent'
export const loadAppBoot = () => import(pathToFileURL(createRequire(installAnchor).resolve('@deepseek-ai/dsh-app-boot')))

export const write = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content) }
export const json = path => JSON.parse(readFileSync(path, 'utf8'))

const base = `# The image's rows.
- id: web-fetch-http
  disabled: false
- id: fs-observation-policy
  disabled: false
- insert:
    - id: multiuser-dsh
      name: '@automagik/multiuser-dsh'
`
// The four presets as the two images ship them.
const presets = dsh => {
  const text = readFileSync(new URL(`../../../apps/desktop/test/fixtures/preset-upgrade/dsh-${dsh}.patch.yml`, import.meta.url), 'utf8')
  return text.slice(text.indexOf('- id: preset-standard\n'))
}
const OLD_PRESETS = presets('0.2.2-rc.2'), NEW_PRESETS = presets('0.3.0-rc.2')
/** A preset of the owner's own: no image ships it, so no merge may rewrite it. */
export const OWNER_PRESET = `- insert:
    - id: preset-team
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: team
        order: 9
        plugins:
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
          - id: tool-office
            name: '@deepseek-ai/dsh-tool-office'
`
export const CUSTOM_ROWS = `# The owner's rows.
- insert:
    - id: omni-ai
      name: '${HOSTED}/ai'
- insert:
    - id: omni-ui
      name: '${LOCAL}/ui' # keep
- insert:
    - id: llm-pi-ai
      name: '${LOCAL}/llm'
      config:
        baseUrl: http://models.example.invalid/v1
`

function image(root, release, range, presets) {
  const source = join(root, 'profile'), store = join(root, 'offline-store')
  mkdirSync(store, { recursive: true })
  const build = { automagik: release, revision: 'a'.repeat(40), plugins: Object.fromEntries(PLUGINS.map(name => [name, release])) }
  const pkg = structuredClone(manifest)
  const lock = { lockfileVersion: '9.0', importers: { '.': { dependencies: {} } }, packages: {}, snapshots: {} }
  for (const name of PLUGINS) {
    const spec = `file:vendor/automagik-${name.split('/')[1]}-${release}.tgz`
    pkg.dependencies[name] = spec
    plugin(source, name, release, range, name === '@automagik/bots-dsh' && {
      './read-scope-files': './main.js', './read-scope-search': './main.js',
    })
    lock.importers['.'].dependencies[name] = { specifier: spec, version: spec }
    lock.packages[`${name}@${spec}`] = { resolution: { integrity: 'sha512-AAAA', tarball: spec }, version: release }
    lock.snapshots[`${name}@${spec}`] = {}
  }
  write(join(source, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  write(join(source, 'pnpm-lock.yaml'), stringify(lock))
  write(join(source, 'cordis.patch.yml'), base + presets)
  write(join(source, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  write(join(root, 'versions.json'), JSON.stringify(build))
  return { root, source, build, store }
}

const plugin = (profile, name, ...rest) => pluginFolder(join(profile, 'node_modules', name), name, ...rest)
export function pluginFolder(dir, name, version, dsh, exports) {
  write(join(dir, 'package.json'), JSON.stringify({ name, version, engines: { dsh },
    dsh: { bundle: { patch: './cordis.patch.yml' } }, ...(exports ? { exports } : {}) }))
  write(join(dir, 'cordis.patch.yml'), '[]\n')
  write(join(dir, 'main.js'), '')
}

export function addPlugin(profile, name, { version, spec, dsh, bundle = true, resolution = { tarball: spec, integrity: 'sha512-EXTRA' } }) {
  const path = join(profile, 'package.json'), pkg = json(path)
  pkg.dependencies[name] = spec
  if (bundle) pkg.dsh.profile.bundles.push(name)
  write(path, `${JSON.stringify(pkg, null, 2)}\n`)
  plugin(profile, name, version, dsh)
  const lockPath = join(profile, 'pnpm-lock.yaml'), lock = parse(readFileSync(lockPath, 'utf8'))
  lock.importers['.'].dependencies[name] = { specifier: spec, version: spec }
  lock.packages[`${name}@${spec}`] = { resolution, version }
  lock.snapshots[`${name}@${spec}`] = {}
  write(lockPath, stringify(lock, { lineWidth: 0 }))
}

const link = (profile, name, folder) => {
  const at = join(profile, 'node_modules', name)
  rmSync(at, { recursive: true, force: true })
  mkdirSync(dirname(at), { recursive: true })
  symlinkSync(relative(dirname(at), folder), at)
}

/** A plugin folder outside the profile, as `dsh plugin install <folder>` records it: locked relative to the profile. */
export function linkPlugin(profile, name, folder) {
  const path = join(profile, 'package.json'), pkg = json(path), lockPath = join(profile, 'pnpm-lock.yaml')
  const lock = parse(readFileSync(lockPath, 'utf8'))
  pkg.dependencies[name] = `link:${folder}`
  lock.importers['.'].dependencies[name] = { specifier: `link:${folder}`, version: `link:${relative(profile, folder)}` }
  write(path, `${JSON.stringify(pkg, null, 2)}\n`)
  write(lockPath, stringify(lock, { lineWidth: 0 }))
  link(profile, name, folder)
}

/** The owner's patch: the old image's rows, then their own. */
export const live = base + OLD_PRESETS + CUSTOM_ROWS
/** The same with the new image's presets. */
export const upgraded = base + NEW_PRESETS + CUSTOM_ROWS

/** The volume before the update. `patch` is what the owner's profile holds; `remote: false` has only the local plugin. */
export async function customServer(t, { patch = live, releaseDsh = OLD_DSH, remote = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-custom-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dshHome = join(dir, 'data', 'dsh')
  mkdirSync(dshHome, { recursive: true })
  const old = image(join(dir, 'old'), '3.193.2', OLD_DSH, OLD_PRESETS)
  const next = image(join(dir, 'next'), '3.207.2', NEW_DSH, NEW_PRESETS)
  const target = profileDirOf(dshHome)
  await followImage({ dshHome, ...old })
  const local = join(dir, 'data', 'workspace', 'local-dsh')
  pluginFolder(local, LOCAL, '1.0.0', '>=0.2.2-rc.2')
  linkPlugin(target, LOCAL, local)
  if (remote) addPlugin(target, RELEASE, { version: '1.2.3', spec: 'https://releases.example.invalid/release-dsh-1.2.3.tgz', dsh: releaseDsh })
  if (remote) addPlugin(target, HOSTED, { version: '2.0.0', spec: 'https://codeload.github.com/example/hosted-dsh/tar.gz/abc123', dsh: '>=0.2.2-rc.2' })
  write(join(target, 'cordis.patch.yml'), patch)
  return { dir, dshHome, target, old, next, local }
}

/** An installer that leaves what pnpm would: the new image's plugins beside the added ones, local ones read from where the lock says. */
export const installs = img => ({ profile }) => {
  cpSync(join(img.source, 'node_modules'), join(profile, 'node_modules'), { recursive: true })
  const lock = parse(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'))
  for (const [name, { version }] of Object.entries(lock.importers['.'].dependencies)) {
    // pnpm joins a copied folder's path to the profile's, even when it is a full path.
    const { directory } = lock.packages[`${name}@${version}`]?.resolution ?? {}
    if (directory !== undefined) {
      rmSync(join(profile, 'node_modules', name), { recursive: true, force: true })
      cpSync(join(profile, directory), join(profile, 'node_modules', name), { recursive: true })
      continue
    }
    const [, kind, path] = /^(link|file):(\.\.\/.*|\/.*)$/.exec(version) ?? []
    if (!kind) continue
    if (!existsSync(resolve(profile, path))) throw new Error(`ENOENT: ${resolve(profile, path)}`)
    if (kind === 'link') link(profile, name, resolve(profile, path))
  }
}

/** DSH's own preset registry with two presets: one whole, one that names a package nobody installed. */
export async function presetRegistry(dir) {
  const load = name => import(pathToFileURL(createRequire(installAnchor).resolve(`@deepseek-ai/${name}`)))
  const [{ Context }, { Loader }, { AgentPresetRegistry }] = await Promise.all(
    ['cordis', 'cordis-plugin-loader', 'dsh-agent-preset-registry'].map(load))
  write(join(dir, 'node_modules/@example/tool/package.json'), '{"name":"@example/tool","version":"1.0.0","type":"module","exports":"./main.js"}')
  write(join(dir, 'node_modules/@example/tool/main.js'), 'export const name = "tool"; export function apply() {}')
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(`${dir}/`).href
  await ctx.plugin(Loader, {})
  for (const [name, value] of Object.entries({ sessionProjections: { register: async () => ({ stateOf: () => null }) }, agents: {} })) {
    ctx.provide(name)
    ctx.set(name, value)
  }
  await ctx.plugin(AgentPresetRegistry, { default: 'whole' })
  const presets = ctx.get('agentPresets')
  for (const [id, name] of [['broken', '@example/never-installed'], ['whole', '@example/tool']]) {
    await presets.register({ id, plugins: [{ id: 'tool', name }] })
  }
  return presets
}

/** One container start on this volume, checked by the DSH the image carries; `check: null` is an image that has no check. */
export async function start(f, img = f.next, { install = installs(img), check } = {}) {
  const appBoot = check === undefined ? await loadAppBoot() : undefined
  return followImage({ dshHome: f.dshHome, ...img, install,
    check: check !== undefined ? check : (({ profile }) => checkProfile({ appBoot, installAnchor, profile, dshHome: f.dshHome, cwd: f.dir, env: {} })) })
}
