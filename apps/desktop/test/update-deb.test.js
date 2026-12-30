// A copy installed from the deb updates itself (update.js mode 'deb'): electron-updater's own
// DebUpdater downloads the release's .deb from latest-linux.yml and checks its sha512, and the
// person's Restart installs it through one pkexec prompt while the app is still open. A package
// that fails its checksum, a prompt the person cancels, a missing polkit agent and a failed
// install all leave the running app as it was and ask for nothing again.
// The feed is a loopback server and the app, pkexec, apt-get and dpkg are fakes: no privileged
// command ever runs. The root step itself does run, as this user, with a PATH that holds only the
// fakes and the few tools it needs.
import assert from 'node:assert/strict'
import { execFileSync, spawn as realSpawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import updaterModule from 'electron-updater'
import executorModule from 'electron-updater/out/electronHttpExecutor.js'
import { forceUpdate } from '../src/force-update.js'
import { updatePresentation, versionsAnswer } from '../src/frame.js'
import { startUpdates, updateMode, updatesEnabled, versionFromArtifact } from '../src/update.js'

const { AppImageUpdater, DebUpdater } = updaterModule
process.env.TEST_UPDATER_ARCH = 'x64' // read by electron-updater only; see debUpdater()
const CURRENT = '3.203.0'
const NEXT = '3.204.0'
const LATER = '3.205.0'
const debName = version => `Automagik-${version}-linux-amd64.deb`
const pageOf = version => `https://github.com/automagik-si/automagik/releases/tag/v${version}`
const notice = { version: NEXT, state: 'available', page: pageOf(NEXT) }
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const noTimers = { setTimeout: () => 0, setInterval: () => 0, clearTimeout() {}, clearInterval() {} }
const release = tag => ({ tag_name: tag, draft: false, assets: [{ name: 'latest-linux.yml' }] })
const sha512 = bytes => createHash('sha512').update(bytes).digest('base64')
const bytesOf = version => Buffer.from(`the ${version} package`)
const linux = { skip: process.platform === 'linux' ? false : 'the deb is Linux only' }

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'automagik-deb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// electron-updater's own download and checksum, over Node's http instead of Electron's net.
class NodeExecutor extends executorModule.ElectronHttpExecutor {
  createRequest(options, callback) { return http.request({ ...options, agent: false }, callback) }
  addRedirectHandlers() {}
}

// The release's files as electron-builder writes them: the feed's path is the AppImage, and the
// deb is one of its files. `served` may differ from what the feed says, `names` is
// a version the feed names in place of its release's own, `packs` the version of its package, and
// `also` one more file, listed before it.
async function feedServer(t, { served = bytesOf, names, packs, also, hold, imageOnly } = {}) {
  const requests = []
  const server = http.createServer(async (request, response) => {
    const path = new URL(request.url, 'http://x').pathname
    requests.push(path)
    const [, tag, file] = path.split('/')
    const version = names?.() ?? tag.slice(1)
    const pack = packs?.() ?? tag.slice(1)
    await hold?.(file)
    if (file === 'latest-linux.yml') {
      const image = sha512(Buffer.from('image'))
      const bytes = bytesOf(pack)
      return response.end(`version: ${version}\nfiles:\n  - url: Automagik-${tag.slice(1)}-linux-x86_64.AppImage\n    sha512: ${image}\n    size: 5\n${also?.() ? `  - url: ${also()}\n    sha512: ${sha512(bytesOf(NEXT))}\n    size: ${bytesOf(NEXT).length}\n` : ''}${imageOnly ? '' : `  - url: ${debName(pack)}\n    sha512: ${sha512(bytes)}\n    size: ${bytes.length}\n`}path: Automagik-${tag.slice(1)}-linux-x86_64.AppImage\nsha512: ${image}\nreleaseDate: '2026-12-14T00:00:00.000Z'\n`)
    }
    if (file === debName(pack)) return response.end(served(pack))
    response.statusCode = 404
    response.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { requests, url: `http://127.0.0.1:${server.address().port}/` }
}

// electron-updater's DebUpdater over a fake app, reading `feed` for GitHub's download host.
function debUpdater(dir, feed) {
  const app = {
    version: CURRENT, name: 'automagik', isPackaged: true, appUpdateConfigPath: join(dir, 'app-update.yml'),
    userDataPath: join(dir, 'data'), baseCachePath: join(dir, 'cache'), whenReady: () => Promise.resolve(),
    own: [], relaunch() { this.own.push('relaunch') }, quit() { this.own.push('quit') }, onQuit() { this.own.push('onQuit') },
  }
  writeFileSync(app.appUpdateConfigPath, "updaterCacheDirName: 'automagik-updater'\n")
  const updater = new DebUpdater(null, app)
  // The computer simulated here is Linux on x64 (the only deb there is) wherever the tests run:
  // electron-updater names the feed file after the real one otherwise (latest.yml on Windows,
  // latest-linux-arm64.yml on ARM). Its download and checksum stay the real ones.
  updater._testOnlyOptions = { platform: 'linux', isUseDifferentialDownload: true }
  updater.httpExecutor = new NodeExecutor()
  updater.feeds = []
  const setFeedURL = updater.setFeedURL.bind(updater)
  updater.setFeedURL = (options) => {
    updater.feeds.push(options.url)
    setFeedURL({ ...options, url: options.url.replace('https://github.com/automagik-si/automagik/releases/download/', feed.url) })
  }
  const start = updater.downloadUpdate.bind(updater)
  updater.downloadUpdate = (...args) => (download = start(...args))
  // Taken up only when a test asks: a failed download the app itself leaves unhandled fails the test.
  let download
  Object.defineProperty(updater, 'settled', { get: () => Promise.resolve(download).then(() => 'downloaded', error => error.code) })
  // Its own install would ask through gksudo first, then ask again for apt-get.
  updater.spawnSyncLog = cmd => assert.fail(`electron-updater's own install ran ${cmd}`)
  return { updater, app }
}

// pkexec as a fake: `run` answers each prompt with an exit code, an Error, or a child of its own.
function fakePkexec(run = () => 0) {
  const prompts = []
  const spawn = (cmd, args, options) => {
    prompts.push({ cmd, args, options })
    const answer = run(args, options)
    if (answer instanceof EventEmitter) return answer
    const child = new EventEmitter()
    setImmediate(() => (answer instanceof Error ? child.emit('error', answer) : child.emit('exit', answer, null)))
    return child
  }
  return { prompts, spawn }
}

// The app's resources folder: electron-builder writes `package-type` into a deb's, and none into an AppImage's.
function resourcesOf(t, type = 'deb') {
  const dir = folder(t)
  if (type) writeFileSync(join(dir, 'package-type'), type)
  return dir
}

async function start(t, { pkexec = fakePkexec(), served, names, packs, also, hold, imageOnly, env = {}, releases = () => [NEXT, CURRENT] } = {}) {
  const dir = folder(t)
  const feed = await feedServer(t, { served, names, packs, also, hold, imageOnly })
  const { updater, app } = debUpdater(dir, feed)
  const states = []
  const closed = []
  const processEnv = { HOME: dir, AUTOMAGIK_PRELOAD: 'omni' }
  const mode = updateMode({ packaged: true, platform: 'linux', env: {}, resources: resourcesOf(t) })
  assert.equal(mode, 'deb', 'the copy installed from the deb downloads its update')
  const updates = startUpdates({
    updater, current: CURRENT, platform: 'linux', env, log: quiet, timers: noTimers, mode,
    onState: state => states.push(state),
    releases: async () => releases().map(version => release(`v${version}`)),
    argv: ['/opt/Automagik/automagik.bin', '--no-sandbox', 'automagik://work/1'], processEnv,
    relaunch: options => closed.push(['relaunch', options]), quit: () => closed.push('quit'),
    spawn: pkexec.spawn,
  })
  t.after(() => updates.stop())
  return { dir, feed, updater, app, updates, states, closed, processEnv, prompts: pkexec.prompts }
}

async function downloaded(h, version = NEXT) {
  assert.deepEqual(await h.updates.check(), { result: 'found', version })
  assert.equal(await h.updater.settled, 'downloaded')
  assert.equal(h.updates.ready, version)
}

test('a packaged deb downloads its update (deb); the AppImage, macOS and Windows stay auto, and off stays off', (t) => {
  const resources = resourcesOf(t)
  assert.equal(updateMode({ packaged: true, platform: 'linux', env: {}, resources }), 'deb')
  assert.equal(updatesEnabled({ packaged: true, platform: 'linux', env: {}, resources }), true)
  assert.equal(updateMode({ packaged: true, platform: 'linux', env: { APPIMAGE: '/x.AppImage' } }), 'auto')
  assert.equal(updateMode({ packaged: true, platform: 'linux', env: { APPIMAGE: '/x.AppImage' }, resources: resourcesOf(t, null) }), 'auto')
  // An AppImage that opens the deb hands its own APPIMAGE on.
  assert.equal(updateMode({ packaged: true, platform: 'linux', env: { APPIMAGE: '/other.AppImage' }, resources }), 'deb')
  assert.equal(updateMode({ packaged: true, platform: 'darwin', env: {} }), 'auto')
  assert.equal(updateMode({ packaged: true, platform: 'win32', env: {} }), 'auto')
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(updateMode({ packaged: true, platform, env: { OMNI_DESKTOP_UPDATES: 'off' }, resources }), null)
    assert.equal(updateMode({ packaged: false, platform, env: {}, resources }), null)
  }
})

// `omni desktop` and `genie desktop` unpack the AppImage and run its AppRun, which exports no APPIMAGE.
// electron-updater turns itself off there, so only the notice can tell the person.
test('an unpacked AppImage is no deb: it says a release is out and links its page', async (t) => {
  const copy = { packaged: true, platform: 'linux', env: {} }
  for (const resources of [resourcesOf(t, null), resourcesOf(t, 'rpm'), join(folder(t), 'gone'), undefined]) {
    assert.equal(updateMode({ ...copy, resources }), 'notify')
    assert.equal(updatesEnabled({ ...copy, resources }), false)
  }
  const states = []
  const updates = startUpdates({
    updater: new AppImageUpdater(null, { version: CURRENT, isPackaged: true, whenReady: () => Promise.resolve() }),
    current: CURRENT, platform: 'linux', env: {}, log: quiet, timers: noTimers, mode: updateMode({ ...copy, resources: resourcesOf(t, null) }),
    onState: state => states.push(state), releases: async () => [release(`v${NEXT}`)],
  })
  t.after(() => updates.stop())
  assert.deepEqual(await updates.check(), { result: 'found', version: NEXT })
  assert.deepEqual(states, [notice])
  assert.equal(updates.mode, 'notify')
  // The app asks with its own resources folder, the one electron-updater reads too.
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  assert.equal(main.match(/updateMode\(/g).length, 1)
  assert.match(main, /updateMode\(\{[^}]*resources: process\.resourcesPath \}\)/)
})

test("a deb in the updater's cache has a version, so an installed one is never offered again", () => {
  assert.equal(versionFromArtifact(debName(NEXT)), NEXT)
})

test('the AppImage, macOS and Windows keep installing on quit and never reach pkexec', async () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const updater = new EventEmitter()
    if (platform === 'darwin') updater.nativeUpdater = new EventEmitter()
    const { prompts, spawn } = fakePkexec()
    const updates = startUpdates({ updater, current: CURRENT, platform, env: {}, log: quiet, timers: noTimers, onState() {}, spawn })
    assert.equal(updater.autoInstallOnAppQuit, true, platform)
    assert.equal(updater.autoDownload, true, platform)
    updater.emit('update-downloaded', { version: NEXT })
    updater.nativeUpdater?.emit('update-downloaded')
    assert.equal(updates.ready, NEXT, platform)
    const installs = []
    updater.quitAndInstall = (...args) => installs.push(args)
    updates.install()
    assert.deepEqual(installs, [[false, true]], platform)
    assert.deepEqual(prompts, [], platform)
  }
})

test('the deb is downloaded in the background and checked, and a plain quit neither installs nor prompts', async (t) => {
  const h = await start(t)
  await downloaded(h)
  assert.deepEqual(h.updater.feeds, [`https://github.com/automagik-si/automagik/releases/download/v${NEXT}/`])
  assert.deepEqual(h.feed.requests, [`/v${NEXT}/latest-linux.yml`, `/v${NEXT}/${debName(NEXT)}`], 'the deb, not the AppImage')
  assert.equal(readFileSync(h.updater.downloadedUpdateHelper.file, 'utf8'), `the ${NEXT} package`)
  assert.deepEqual(h.states.at(-1), { version: NEXT, state: 'ready' })
  assert.equal(h.updater.autoInstallOnAppQuit, false)
  assert.deepEqual(h.app.own, [], 'electron-updater took no quit handler')
  assert.deepEqual(h.prompts, [])
  assert.deepEqual(h.closed, [])
})

test('Restart asks once, installs while the app is open, and only then closes and reopens it', async (t) => {
  const h = await start(t)
  await downloaded(h)
  const first = h.updates.installPackage()
  const second = h.updates.installPackage()
  assert.deepEqual(await Promise.all([first, second]), [true, true])
  assert.equal(h.prompts.length, 1, 'one privileged command, so one password prompt, for a double press too')
  const [{ cmd, args }] = h.prompts
  assert.equal(cmd, '/usr/bin/pkexec')
  assert.equal(args[0], '--disable-internal-agent')
  assert.ok(args.includes(h.updater.downloadedUpdateHelper.file))
  assert.deepEqual(h.closed, [], 'the app is still open: its caller stops the sessions next')
  h.updates.install()
  assert.deepEqual(h.closed, [['relaunch', { args: ['--no-sandbox'] }], 'quit'])
  assert.equal(h.processEnv.AUTOMAGIK_PRELOAD, undefined)
  assert.deepEqual(h.app.own, [], "electron-updater's own install and relaunch are not used")
})

test('without an installed package, install() neither closes nor reopens the app', async (t) => {
  const h = await start(t)
  await downloaded(h)
  h.updates.install()
  assert.deepEqual(h.closed, [])
})

test('a deb that is not the one latest-linux.yml names is refused: nothing installs and the version stays', async (t) => {
  const h = await start(t, { served: () => Buffer.from('another package') })
  const unhandled = []
  const hear = error => unhandled.push(error)
  process.on('unhandledRejection', hear)
  t.after(() => process.off('unhandledRejection', hear))
  assert.deepEqual(await h.updates.check(), { result: 'found', version: NEXT })
  // The download is asked for its end only after the app had to deal with it.
  for (let i = 0; i < 500 && h.states.at(-1)?.state !== 'failed'; i++) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(unhandled, [])
  assert.equal(await h.updater.settled, 'ERR_CHECKSUM_MISMATCH')
  assert.equal(h.updates.ready, null)
  assert.deepEqual(h.states.at(-1), { version: NEXT, state: 'failed', failure: 'verify' })
  assert.equal(await h.updates.installPackage(), false)
  h.updates.install()
  assert.deepEqual(h.prompts, [])
  assert.deepEqual(h.closed, [])
})

for (const [why, answer] of [
  ['the password prompt is cancelled (pkexec 126)', 126],
  ['no polkit agent answers (pkexec 127)', 127],
  ['the package does not install (apt-get 100)', 100],
  ['pkexec is killed', null],
  ['pkexec is not there', Object.assign(new Error('spawn /usr/bin/pkexec ENOENT'), { code: 'ENOENT' })],
]) {
  test(`when ${why}, the app stays open, back on the notice, and asks nothing again`, async (t) => {
    const h = await start(t, { pkexec: fakePkexec(() => answer) })
    await downloaded(h)
    assert.equal(await h.updates.installPackage(), false)
    assert.equal(h.prompts.length, 1)
    assert.equal(h.updates.ready, null)
    assert.equal(h.updates.mode, 'notify')
    assert.deepEqual(h.states.at(-1), notice)
    h.updates.install()
    assert.deepEqual(h.closed, [])
    assert.equal(h.processEnv.AUTOMAGIK_PRELOAD, 'omni')
    // No loop: another press and the next checks neither prompt nor make it ready again.
    assert.equal(await h.updates.installPackage(), false)
    assert.deepEqual(await h.updates.check(), { result: 'found', version: NEXT })
    assert.equal(h.updater.feeds.length, 1)
    assert.equal(h.prompts.length, 1)
    assert.equal(h.updates.ready, null)
    assert.deepEqual(h.states.at(-1), notice)
  })
}

test('a release after the one that did not install is downloaded again', async (t) => {
  let list = [NEXT, CURRENT]
  const h = await start(t, { pkexec: fakePkexec(() => 126), releases: () => list })
  await downloaded(h)
  assert.equal(await h.updates.installPackage(), false)
  list = [LATER, NEXT, CURRENT]
  await downloaded(h, LATER)
  assert.equal(h.updates.mode, 'deb')
  assert.deepEqual(h.states.at(-1), { version: LATER, state: 'ready' })
  assert.equal(h.prompts.length, 1)
})

test('a release that did not install is never offered again, also when a later one fails and is withdrawn', async (t) => {
  let list = [NEXT, CURRENT]
  const h = await start(t, { pkexec: fakePkexec(() => 126), releases: () => list, served: version => version === LATER ? Buffer.from('another') : bytesOf(version) })
  await downloaded(h)
  assert.equal(await h.updates.installPackage(), false)
  list = [LATER, NEXT, CURRENT]
  await h.updates.check()
  assert.equal(await h.updater.settled, 'ERR_CHECKSUM_MISMATCH')
  list = [NEXT, CURRENT]
  assert.deepEqual(await h.updates.check(), { result: 'found', version: NEXT })
  assert.deepEqual([h.updates.ready, h.updates.mode, h.states.at(-1)], [null, 'notify', notice])
  assert.equal(await h.updates.installPackage(), false)
  assert.equal(h.prompts.length, 1)
})

test('every refused release stays refused: after two, the older one is not offered again', async (t) => {
  let list = [NEXT, CURRENT]
  const h = await start(t, { pkexec: fakePkexec(() => 126), releases: () => list })
  await downloaded(h)
  assert.equal(await h.updates.installPackage(), false)
  list = [LATER, NEXT, CURRENT]
  await downloaded(h, LATER)
  assert.equal(await h.updates.installPackage(), false)
  list = [NEXT, CURRENT]
  await h.updates.check()
  assert.deepEqual([h.updates.ready, h.updates.mode, h.prompts.length], [null, 'notify', 2])
})

for (const [what, odd] of [['names', NEXT], ['names', `v${LATER}`], ['packs', NEXT],
  // The updater reads the path of each address, in any case; it would take each of these first.
  ...[debName(NEXT), `${debName(NEXT)}?download=1`, debName(NEXT).replace('.deb', '.DEB'), `Automagik-${LATER}-linux-/../${debName(NEXT)}#x`].map(url => ['also', url]),
]) test(`a release whose file ${what} ${odd} is not downloaded, and nobody waits for it`, async (t) => {
  let list = [NEXT, CURRENT]
  let wrong
  const h = await start(t, { pkexec: fakePkexec(() => 126), releases: () => list, [what]: () => wrong })
  await downloaded(h)
  assert.equal(await h.updates.installPackage(), false)
  list = [LATER, NEXT, CURRENT]
  wrong = odd
  const debs = () => h.feed.requests.filter(path => /\.deb$/i.test(path)).length
  const before = debs()
  assert.equal((await h.updates.check()).result, 'error')
  assert.deepEqual([debs(), h.updates.ready, h.prompts.length], [before, null, 1])
  assert.equal(await h.updates.installPackage(), false)
  assert.equal(h.prompts.length, 1)
  // The release's file is put right: the next look takes it.
  wrong = undefined
  await downloaded(h, LATER)
  assert.equal(h.updates.ready, LATER)
})

test('the deb takes no feed of its own: it reads the releases, as before', async (t) => {
  const h = await start(t, { env: { OMNI_DESKTOP_UPDATE_FEED: 'http://127.0.0.1:1/' } })
  await downloaded(h)
  assert.deepEqual(h.feed.requests, [`/v${NEXT}/latest-linux.yml`, `/v${NEXT}/${debName(NEXT)}`])
})

test('one package at a time: a look during a download starts no other, and the prompt gets the one on screen', async (t) => {
  let out = NEXT
  let arrive
  const held = new Promise((resolve) => { arrive = resolve })
  const h = await start(t, { pkexec: fakePkexec(() => 126), releases: () => [out, CURRENT],
    hold: file => file === debName(NEXT) && held })
  const looks = () => h.feed.requests.filter(path => path.endsWith('.yml')).length
  await h.updates.check()
  out = LATER
  assert.equal((await h.updates.check()).result, 'found')
  assert.equal(looks(), 1)
  arrive()
  assert.equal(await h.updater.settled, 'downloaded')
  assert.deepEqual([h.updates.ready, h.states.at(-1).state], [NEXT, 'ready'])
  assert.equal(await h.updates.installPackage(), false)
  // The person refused that one; the next is found, downloaded and handed over in its turn.
  await h.updates.check()
  assert.equal(await h.updater.settled, 'downloaded')
  assert.deepEqual([h.updates.ready, h.updates.mode, h.states.at(-1).state], [LATER, 'deb', 'ready'])
  assert.equal(await h.updates.installPackage(), false)
  assert.deepEqual(h.prompts.map(({ args }) => args.filter(arg => arg.endsWith('.deb')).map(file => basename(file))), [[debName(NEXT)], [debName(LATER)]])
})

test('a feed with no deb in it fails at once: Force update does not wait for a download that never starts', async (t) => {
  const h = await start(t, { imageOnly: true })
  const waits = []
  const answer = await forceUpdate({
    check: () => h.updates.check(), appReady: () => h.updates.ready !== null, appMode: () => h.updates.mode,
    waitAppReady: async options => { waits.push(await h.updates.whenReady(options)); return waits.at(-1) }, downloadTimeoutMs: 5_000,
    installApp: () => assert.fail('nothing to install'), lookLanes: async () => {}, laneStaged: () => false, applyLane: async () => 'good',
    restartDsh: async () => {}, publish() {},
  })
  assert.deepEqual([answer, waits], [{ phase: 'done', code: 'app-download-failed' }, []])
  assert.equal(h.updates.ready, null)
  assert.deepEqual(h.feed.requests, [`/v${NEXT}/latest-linux.yml`])
})

test('a look after a download that failed starts it again', async (t) => {
  let bytes = Buffer.from('another package')
  const h = await start(t, { served: version => bytes ?? bytesOf(version) })
  await h.updates.check()
  assert.equal(await h.updater.settled, 'ERR_CHECKSUM_MISMATCH')
  bytes = undefined
  await downloaded(h)
})

test('a feed that names nothing newer says so: Force update waits for no download', async (t) => {
  for (const joined of [false, true]) {
    const h = await start(t, { names: () => CURRENT })
    const calls = []
    const first = joined ? h.updates.check() : null
    const answer = await forceUpdate({
      check: () => h.updates.check(), appReady: () => h.updates.ready !== null, appMode: () => h.updates.mode,
      waitAppReady: () => assert.fail('nothing downloads'), installApp: () => assert.fail('nothing to install'),
      lookLanes: async () => {}, laneStaged: () => false, applyLane: async () => 'good',
      restartDsh: async () => { calls.push('restart') }, publish() {},
    })
    assert.deepEqual([answer, calls], [{ phase: 'done', code: 'up-to-date' }, ['restart']])
    if (joined) assert.deepEqual(await first, { result: 'latest' })
    assert.equal(h.feed.requests.length, 1, 'one look at the feed, joined or not')
    assert.equal(h.updates.appUpdate.latest, true)
    assert.deepEqual(await h.updates.check(), { result: 'latest' }, 'a later look is a new one')
    assert.equal(h.feed.requests.length, 2)
  }
})

// The root step, run for real as this user: PATH holds only the fakes and the tools it needs.
function rootStep(t, managers) {
  const dir = folder(t)
  const bin = join(dir, 'bin')
  const scratch = join(dir, 'scratch')
  const calls = join(dir, 'calls')
  mkdirSync(bin)
  mkdirSync(scratch)
  for (const tool of ['chmod', 'cp', 'dd', 'mktemp', 'rm', 'sha512sum', 'stat']) {
    symlinkSync(['/usr/bin', '/bin'].map(root => join(root, tool)).find(existsSync), join(bin, tool))
  }
  // What others may do with root's copy, while it is checked and when it is installed.
  const modes = join(dir, 'modes')
  const checksum = realpathSync(join(bin, 'sha512sum'))
  rmSync(join(bin, 'sha512sum'))
  writeFileSync(join(bin, 'sha512sum'), `#!/bin/sh\nstat -c %a '${scratch}'/automagik-update.* >> '${modes}'\nexec '${checksum}' "$@"\n`, { mode: 0o755 })
  for (const [name, code] of Object.entries(managers)) {
    writeFileSync(join(bin, name), `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "${name} $*" >> '${calls}'\nstat -c %a "\${last%/*}" "$last" >> '${modes}'\ncp "$last" '${join(dir, 'installed')}'\nexit ${code}\n`, { mode: 0o755 })
  }
  return {
    scratch,
    modes: () => (existsSync(modes) ? readFileSync(modes, 'utf8').trim().split('\n') : []),
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    installed: () => (existsSync(join(dir, 'installed')) ? readFileSync(join(dir, 'installed'), 'utf8') : null),
    pkexec: fakePkexec(([, program, ...args]) => realSpawn(program, args, { stdio: 'ignore', env: { PATH: bin, TMPDIR: scratch } })),
  }
}

for (const [managers, command] of [[{ 'apt-get': 0, dpkg: 0 }, /^apt-get .*\binstall\b.* --no-remove \/.+\.deb$/], [{ dpkg: 0 }, /^dpkg -i \/.+\.deb$/]]) {
  test(`the one privileged step installs the checked package with ${Object.keys(managers)[0]} alone`, linux, async (t) => {
    const root = rootStep(t, managers)
    const h = await start(t, { pkexec: root.pkexec })
    await downloaded(h)
    assert.equal(await h.updates.installPackage(), true)
    assert.equal(root.calls().length, 1)
    assert.match(root.calls()[0], command)
    assert.ok(!root.calls()[0].includes(h.dir), "the package is installed from root's own copy, not the person's cache")
    assert.equal(root.installed(), `the ${NEXT} package`)
    assert.deepEqual(root.modes(), ['700', '755', '644'], "root's alone until it is checked, then readable and never writable by others")
    assert.deepEqual(readdirSync(root.scratch), [], 'the copy is gone')
    assert.equal(h.prompts.length, 1)
  })
}

test('a package manager that fails is not tried again another way', linux, async (t) => {
  const root = rootStep(t, { 'apt-get': 100, dpkg: 0 })
  const h = await start(t, { pkexec: root.pkexec })
  await downloaded(h)
  assert.equal(await h.updates.installPackage(), false)
  assert.equal(root.calls().length, 1)
  assert.equal(h.prompts.length, 1)
  assert.deepEqual(readdirSync(root.scratch), [])
  assert.deepEqual(h.states.at(-1), notice)
})

test('a package changed after the download was checked is refused before anything installs', linux, async (t) => {
  const root = rootStep(t, { 'apt-get': 0, dpkg: 0 })
  const h = await start(t, { pkexec: root.pkexec })
  await downloaded(h)
  writeFileSync(h.updater.downloadedUpdateHelper.file, 'another package')
  assert.equal(await h.updates.installPackage(), false)
  assert.deepEqual(root.calls(), [])
  assert.deepEqual(readdirSync(root.scratch), [])
  assert.deepEqual(h.states.at(-1), notice)
})

for (const [what, put] of [
  ['a link', (file, dir) => { renameSync(file, join(dir, 'kept')); symlinkSync(join(dir, 'kept'), file) }],
  ['a pipe', (file) => { rmSync(file); execFileSync('mkfifo', [file]) }],
]) {
  test(`${what} where the download was is refused: root never reads through it`, linux, async (t) => {
    const root = rootStep(t, { 'apt-get': 0, dpkg: 0 })
    const h = await start(t, { pkexec: root.pkexec })
    await downloaded(h)
    put(h.updater.downloadedUpdateHelper.file, folder(t))
    assert.equal(await h.updates.installPackage(), false)
    assert.deepEqual([root.calls(), root.modes()], [[], []], 'nothing was copied, checked or installed')
    assert.deepEqual(readdirSync(root.scratch), [])
  })
}

// main.js is the Electron entry and cannot be imported under node --test: its restart runs here
// from source, over fakes.
const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
function restartOf({ mode, installs, applyingLane = null }) {
  const events = []
  const source = main.slice(main.indexOf('const RESTART_NOTICE_MS'), main.indexOf('const WINDOW_PREFERENCES'))
  const updates = {
    ready: NEXT, mode,
    installPackage: async () => { events.push('prompt'); return installs() },
    install: () => events.push('install'),
  }
  const context = {
    updates, applyingLane, process: { platform: 'linux' }, home: '/h', PRODUCT: 'Automagik', window: {}, nativeTheme: {},
    Notification: { isSupported: () => false }, app: { getVersion: () => CURRENT }, desktopLock: { release() {} },
    leave: () => ({ mark() {} }), publishUpdate() { events.push('publish') }, showUpdateSplash: () => false, markSplashStep() {},
    fade: async () => { events.push('window gone') }, lessMotion: () => true,
    prepareAndStop: async () => { events.push('dsh stopped') }, noteRestart() {}, RESTART_NOTE: () => '/h/r',
    setTimeout: run => setImmediate(run),
  }
  const run = new Function(...Object.keys(context), `let quitting = false, update = { version: '${NEXT}', state: 'ready' }\n${source}\nreturn { installUpdate, quitting: () => quitting, quit: () => { quitting = true }, update: () => update }`)
  return { ...run(...Object.values(context)), events }
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate) }

test("the deb's window and sessions stay until the package is installed", async () => {
  let done
  const h = restartOf({ mode: 'deb', installs: () => new Promise((resolve) => { done = resolve }) })
  const work = h.installUpdate()
  await settle()
  assert.deepEqual(h.events, ['publish', 'prompt'])
  assert.equal(h.update().state, 'restarting', 'the sidebar says Installing')
  assert.equal(h.quitting(), false)
  done(true)
  await work
  await settle()
  assert.deepEqual(h.events.filter(event => event !== 'publish'), ['prompt', 'window gone', 'dsh stopped', 'install'])
})

test('plugins already going in finish before the password prompt', async () => {
  for (const quits of [false, true]) {
    let applied
    const h = restartOf({ mode: 'deb', installs: () => true, applyingLane: new Promise((resolve) => { applied = resolve }) })
    const work = h.installUpdate()
    await settle()
    assert.deepEqual(h.events, ['publish'], 'no prompt while DSH restarts')
    assert.equal(h.update().state, 'restarting', 'no other plugins start meanwhile')
    if (quits) h.quit()
    applied()
    await work
    await settle()
    assert.equal(h.events.includes('prompt'), !quits)
  }
})

test('a package that did not install closes nothing', async () => {
  const h = restartOf({ mode: 'deb', installs: () => false })
  assert.equal(await h.installUpdate(), false)
  await settle()
  assert.deepEqual(h.events, ['publish', 'prompt'])
  assert.equal(h.quitting(), false)
})

test('a quit while the package installs stays a quit: the app is not reopened', async () => {
  let done
  const h = restartOf({ mode: 'deb', installs: () => new Promise((resolve) => { done = resolve }) })
  const work = h.installUpdate()
  await settle()
  h.quit()
  done(true)
  await work
  await settle()
  assert.deepEqual(h.events, ['publish', 'prompt'])
})

test('the AppImage, macOS and Windows restart at once, as before', async () => {
  const h = restartOf({ mode: 'auto', installs: () => assert.fail('no package to install') })
  h.installUpdate()
  assert.equal(h.quitting(), true)
  await settle()
  assert.deepEqual(h.events, ['publish', 'window gone', 'dsh stopped', 'install'])
})

test('About and the sidebar do not call the deb manual while it updates itself', () => {
  assert.equal(versionsAnswer({ app: CURRENT, mode: 'deb' }).updates, true)
  const out = { ...notice }
  const waiting = { reason: 'app-line', line: '3.204' }
  assert.equal(updatePresentation(out, { mode: 'deb', waiting, appVersion: CURRENT }).notice, undefined)
  // After an install that failed, the copy is on the notice again, with its reason.
  assert.equal(updatePresentation(out, { mode: 'notify', waiting, appVersion: CURRENT }).notice?.code, 'app-line')
  for (const name of ['const presentUpdate = () =>', 'const forceDeps = {', "ipcMain.handle('automagik-updates-versions'"]) {
    const from = main.indexOf(name)
    assert.match(main.slice(from, from + 1800), /\b(?:mode|appMode): (?:\(\) => )?modeNow\(\)|\bappMode: modeNow\b/, `${name} reads the mode as it is now`)
  }
})

test('Force update installs a ready deb, and stops without touching the sessions when it does not install', async () => {
  const run = async (overrides) => {
    const calls = []
    const deps = {
      appReady: () => false, appMode: () => 'deb', check: async () => ({ result: 'found' }), waitAppReady: async () => true,
      installApp: async () => { calls.push('install') }, lookLanes: async () => {}, laneStaged: () => false,
      applyLane: async () => { calls.push('apply') }, restartDsh: async () => { calls.push('restart') }, publish() {}, ...overrides,
    }
    return { answer: await forceUpdate(deps), calls }
  }
  assert.deepEqual((await run({})).calls, ['install'])
  for (const appReady of [() => true, () => false]) {
    const { answer, calls } = await run({ appReady, installApp: async () => false })
    assert.deepEqual(answer, { phase: 'failed', code: 'app-manual' })
    assert.deepEqual(calls, [])
  }
})
