import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { link, lstat, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LocalAttachmentStore, { prepareImageFile } from '@deepseek-ai/dsh-attachment-local'
import { install as uploads } from '../src/host/shared-uploads.js'
import { install as tools } from '../src/host/tools.js'
import { install as delivery } from '../src/host/delivery.js'
import { install as requests } from '../src/host/requests.js'
import { install as privacy } from '../src/host/private-bots.js'
import { install as imagegen } from '../src/host/imagegen.js'
import { install as turns } from '../src/host/turns.js'
import { install as folders, teamHomeOf } from '../src/host/folders.js'
import { fakeApproval } from './fake-ctx.js'
import { createEditInput } from '../src/host/image-input.js'
import { install as reviewMark } from '../src/host/review-mark.js'
import { resultSnapshot } from '../src/host/solver-progress.js'

async function fixture(t, { withTools = true, standalone = false, sessionHeaders = false } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'upload-access-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const bots = Object.fromEntries(['a', 'b', 'test-private-bot', 'outside'].map(id => [id, { id, sessionId: id, name: `the test Bot ${id}`, createdAt: 1, ...(id === 'test-private-bot' ? { private: true, workDir: join(folder, 'private') } : {}) }]))
  await mkdir(bots['test-private-bot'].workDir)
  const rooms = { g: { id: 'g', name: 'test group', members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' } } }
  const state = { bots, rooms, works: {}, exchanges: [], requests: {}, prefs: {} }
  const histories = new Map(), agents = new Map(), listeners = new Map(), books = new Map()
  const data = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const second = Buffer.concat([data, Buffer.from('another')])
  const refFor = (bytes, name) => ({ attachmentId: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, bytes: bytes.length, mediaType: 'image/png', width: 1, height: 1, name })
  const ref = refFor(data, 'picture.png'), other = refFor(second, 'other.png')
  const bytes = new Map([[ref.attachmentId, data], [other.attachmentId, second]])
  const saves = []
  const attachments = {
    async readImage(typed) { assert.equal(typed.name, undefined); return { ref: typed, data: bytes.get(typed.attachmentId) } },
    async saveImage(image) {
      const ref = refFor(image.data, image.name)
      assert.equal(image.mediaType, ref.mediaType)
      bytes.set(ref.attachmentId, image.data)
      saves.push(ref)
      return ref
    },
    imageHostPath: ref => storePath(ref),
  }
  const storePath = ref => join(folder, 'store/objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7))
  const append = (id, row) => { const all = histories.get(id) ?? []; all.push(row); histories.set(id, all) }
  const agentOf = id => {
    if (!agents.has(id)) {
      const inbox = { nextStep: [], nextTurn: [], remove(key) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const i = list.findIndex(row => row.id === key)
          if (i >= 0) { list.splice(i, 1); return true }
        }
        return false
      } }
      const session = { id }
      if (sessionHeaders) session.header = { cwd: bots[id]?.workDir ?? folder }
      agents.set(id, { id, session, inbox, ctx: { tools: { restrict: () => () => {} } },
        steer: row => { append(id, row); inbox.nextStep.push(row) }, followup: row => { append(id, row); inbox.nextTurn.push(row) } })
    }
    return agents.get(id)
  }
  const approval = fakeApproval()
  const opened = []
  let edits = 0
  const ctx = { on: (event, fn) => listeners.set(event, [...listeners.get(event) ?? [], fn]), effect() {}, inject() {},
    tools: { guard() {}, schemas: () => [] }, sessions: { flush: async () => {}, get: id => agents.get(id)?.session },
    sessionController: { resolveAgent: async id => ({ agent: agentOf(id) }) },
    get: name => ({
      attachments,
      fs: { processPathFromHostPath: path => path },
      credentials: { readRecord: async () => undefined, resolve: async () => undefined },
      acpAgents: { imageAccess: async () => ({ ready: true }), generateImage: () => assert.fail('no draw'), editImage: async () => { edits++; return { base64: data.toString('base64') } } },
      approval,
    })[name] }
  const owners = new Map([['ga', { roomId: 'g', botId: 'a' }], ['gb', { roomId: 'g', botId: 'b' }]])
  // The real path of the deepest part that exists, with the rest after it, as folders.js does.
  const realBeyond = async path => {
    const rest = []
    for (let at = resolve(path); ; at = dirname(at)) {
      const found = await realpath(at).catch(() => undefined)
      if (found !== undefined) return join(found, ...rest)
      if (dirname(at) === at) return resolve(path)
      rest.unshift(basename(at))
    }
  }
  const home = standalone ? teamHomeOf({ AUTOMAGIK_HOME: join(folder, '.automagik') }) : join(folder, 'home')
  const rt = { ctx, state, home, dshHome: join(folder, 'dsh'), statePath: join(folder, 'state.json'), teamTools: [], live: new Map(), groupOwners: owners,
    botOf: id => bots[id], selfOf: id => bots[id]?.id ?? owners.get(id)?.botId,
    botOfSession: id => bots[id] ?? bots[owners.get(id)?.botId], chatOf: id => bots[id]?.sessionId,
    roomOf: id => rooms[id], findBot: name => Object.values(bots).find(bot => bot.name === name),
    workDirOf: ({ botId }) => bots[botId]?.workDir, teamFolder: () => folder, defaultTeamFolder: () => folder,
    sessionFolder: session => bots[session?.id]?.workDir ?? folder, realBeyond,
    groupSessionsOf: id => id === 'a' ? ['ga'] : id === 'b' ? ['gb'] : [], isMain: () => false, chiefOf: () => null,
    own: (value, key) => Object.hasOwn(value, key) ? value[key] : undefined,
    load: async () => {}, save: async () => {}, readOnly: () => undefined, warn() {},
    partsOf: id => typeof id === 'string' && bots[id] ? [{ sessionId: id }] : [],
    async *eventsBackwards(id, _signal, _pages, exhausted) {
      for (const row of [...histories.get(id) ?? []].reverse()) yield { type: 'user/message', data: row }
      exhausted?.()
    },
    ledger: { importer() {}, records: key => books.get(key) ?? [], append(key, row) { books.set(key, [...books.get(key) ?? [], row]) }, written: async () => {} },
    ensureCapabilities: async () => {}, statusOf: () => 'idle', workOf: () => undefined, upstreamOf: () => new Set(),
    sameWork: () => true, openWork: (...args) => opened.push(args), ownsWork: () => false, activeSessions: () => ({ running: [] }),
  }
  delivery(rt); requests(rt); privacy(rt)
  if (withTools) tools(rt)
  rt.hideBotUnusedTools = () => {} // Tool visibility is outside this forwarding fixture.
  uploads(rt); imagegen(rt)
  const guard = async (id, name, args, next = async () => 'ran', signal) => {
    const exec = { agent: agentOf(id), name, arguments: args, callId: 'test-call', signal }
    const handlers = listeners.get('tools/execute')
    const dispatch = i => i < handlers.length ? handlers[i](exec, () => dispatch(i + 1)) : next(exec)
    return dispatch(0)
  }
  const call = (id, name, args, signal) => guard(id, name, args, exec => rt.teamTools.find(tool => tool.name === name).execute(args, exec), signal)
  const rows = id => (histories.get(id) ?? []).map(row => ({ ...row, role: 'user' }))
  const person = (id, ref) => append(id, { source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] })
  const show = id => rt.sharedUploads.withPaths(rows(id), id, 'native')
  return { rt, bots, ref, other, folder, books, approval, opened, person, show, rows, guard, call, agentOf, append, storePath,
    saves, data, bytes, edits: () => edits }
}

function filePaths(folder, hex, name) {
  return {
    storeFile: join(folder, 'dsh/attachments/file-objects', hex.slice(0, 2), hex),
    acpCopy: join(folder, '.automagik/uploads', hex, name),
  }
}

async function fileUpload(folder, data = Buffer.from('# Notes\nThe code word is HERON.\n'), name = 'notes.md', mediaType = 'text/markdown') {
  const hex = createHash('sha256').update(data).digest('hex')
  const attachment = { attachmentId: `sha256:${hex}`, name, mediaType, bytes: data.length }
  const fileRow = { source: { kind: 'user' }, content: [{ type: 'text', text: 'read this' }, { type: 'file', attachment }] }
  const paths = filePaths(folder, hex, name)
  for (const path of Object.values(paths)) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, data)
  }
  return { hex, fileRow, ...paths }
}

const fileFixture = t => fixture(t, { withTools: false, sessionHeaders: true })

async function resultFixture(t, { solver = 'a', rootParts = ['result'], normalization, standalone = false, mountedLookup = false } = {}) {
  const f = await fixture(t, { standalone })
  f.data = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4AWOUs4n6b8NwhAEADDUCtSU1IikAAAAASUVORK5CYII=',
    'base64',
  )
  const bot = f.bots[solver]
  bot.role = 'Solver'
  bot.reviewerId = 'b'
  let workspace
  if (standalone) {
    const path = join(f.rt.home, 'workspace')
    workspace = { id: 'registered-workspace', path }
    f.rt.config = { workspace: path }
    f.rt.state.workspaceId = workspace.id
    f.rt.ctx.workspaceRegistry = new Map([[workspace.id, workspace]])
    folders(f.rt)
  }
  const root = bot.workDir ?? join(workspace?.path ?? f.folder, ...rootParts)
  await mkdir(root, { recursive: true })
  if (root !== workspace?.path) bot.workDir = root
  const findBot = f.rt.findBot
  f.rt.findBot = ref => f.bots[ref] ?? findBot(ref)
  f.rt.ownChatLineage = (id, _agent, member) => id === member.id
  f.rt.resolveAgent = async id => f.agentOf(id)
  f.agentOf(solver).session.requestHeader = () => ({ config: { provider: 'test', model: 'solver' } })
  f.rt.saveCopy = async (apply, write) => {
    const draft = structuredClone(f.rt.state)
    apply(draft)
    write.beforeCommit()
    write.afterWrite()
  }
  f.rt.readsImagesStrict = async () => true
  f.rt.dropWork = exchange => { delete f.rt.state.works[exchange] }
  const storeCtx = new Context()
  t.after(() => storeCtx.fiber.dispose())
  const mountStore = async (dshHome, policy) => {
    const fiber = storeCtx.plugin(LocalAttachmentStore, { dshHome, ...policy })
    await fiber
    return { fiber, store: storeCtx.get('attachments') }
  }
  const first = await mountStore(f.rt.dshHome, normalization)
  const get = f.rt.ctx.get
  function recordStore(store) {
    const readImage = store.readImage.bind(store)
    const saveImage = store.saveImage.bind(store)
    store.readImage = (ref, signal) => f.bytes.has(ref.attachmentId) ? get('attachments').readImage(ref) : readImage(ref, signal)
    store.saveImage = async input => {
      const ref = await saveImage(input)
      f.bytes.set(ref.attachmentId, Buffer.from((await readImage(ref)).data))
      f.saves.push(ref)
      return ref
    }
  }
  recordStore(first.store)
  f.rt.ctx.get = name => name === 'attachments' ? (mountedLookup ? storeCtx.get(name) : first.store) : get(name)
  const replaceStore = async () => {
    await first.fiber.dispose()
    const replacement = await mountStore(join(f.folder, 'replacement-store'), normalization)
    recordStore(replacement.store)
  }
  reviewMark(f.rt)
  f.rt.reviewCreated(bot, 'Check this result')
  const request = bot.reviewTrack.solver.request
  const markPassed = () => Object.assign(bot.reviewTrack.solver, {
    plan: { revision: 0, accepted: true, checks: ['check'] }, passed: ['check'], passRuns: { check: 'run' },
    snapshot: resultSnapshot(root),
  })
  const send = (images, signal) => f.call(solver, 'message_bot', {
    to: 'b', message: 'Review the result.', solver_review: 'result', solver_request: request, images,
  }, signal)
  return { ...f, bot, root, markPassed, send, replaceStore }
}

async function observeResultRead(t, f, { portable = true, change, target = join(f.root, 'sub', 'visual.png') } = {}) {
  const stat = fs.lstatSync, fstat = fs.fstatSync, open = fs.openSync, read = fs.readSync
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const file = join(f.root, 'sub', 'visual.png')
  const dir = dirname(file)
  const opened = []
  const handles = new Set()
  let reads = 0, heads = 0, linkChecks = 0, readerLinkChecks = 0, secondStats = 0
  const identity = stat(target, { bigint: true })
  const different = (sample, overrides) => Object.assign(Object.create(sample), overrides)
  const mocks = []
  if (portable) {
    // Load the host's raster decoder before selecting the portable filesystem branch.
    const { imageLimits, normalizationPolicy } = f.rt.ctx.get('attachments')
    await prepareImageFile({ data: f.data, mediaType: 'image/png' }, imageLimits, normalizationPolicy)
    Object.defineProperty(process, 'platform', { value: 'darwin' })
  }
  mocks.push(t.mock.method(fs, 'openSync', (path, ...args) => {
    const fd = open(path, ...args)
    const sample = fstat(fd, { bigint: true })
    if (sample.dev === identity.dev && sample.ino === identity.ino) {
      opened.push(path)
      handles.add(fd)
    } else handles.delete(fd)
    return fd
  }))
  mocks.push(t.mock.method(fs, 'fstatSync', (fd, ...args) => {
    const sample = fstat(fd, ...args)
    if (handles.has(fd)) {
      if (change === 'before') return different(sample, { ino: sample.ino + 1n })
      if (reads > 0) {
        secondStats++
        if (change === 'version') return different(sample, { ctimeNs: sample.ctimeNs + 1n })
        if (change === 'link count') return different(sample, { nlink: 2n })
      }
    }
    return sample
  }))
  mocks.push(t.mock.method(fs, 'lstatSync', (path, ...args) => {
    const sample = stat(path, ...args)
    if ((path === file || path === dir) && sample.isSymbolicLink()) {
      linkChecks++
      if (new Error().stack.includes('at readResultFile ')) readerLinkChecks++
    }
    if (reads > 0 && ((change === 'parent' && path === dir) || (change === 'leaf' && path === file)
      || (change === 'root' && path === f.root))) return different(sample, { ino: sample.ino + 1n })
    return sample
  }))
  mocks.push(t.mock.method(fs, 'readSync', (fd, buffer, offset, length, ...args) => {
    const count = read(fd, buffer, offset, length, ...args)
    if (handles.has(fd)) {
      if (buffer.length === f.data.length) reads++
      else heads++
    }
    return count
  }))
  syncBuiltinESMExports()
  let error, receipt
  try { receipt = await f.send([file]) } catch (problem) { error = problem }
  finally {
    for (const mock of mocks) mock.mock.restore()
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
  }
  return { error, receipt, opened, reads, heads, linkChecks, readerLinkChecks, secondStats }
}

for (const [label, change] of [['P1', 'before'], ['P2 leaf', 'leaf-link'], ['P2 parent', 'parent-link'],
  ['P3', undefined], ['P4 parent', 'parent'], ['P4 leaf', 'leaf'], ['P4 file version', 'version'],
  ['P4 link count', 'link count'], ['P4 root', 'root']]) {
  test(`2133 ${label} portable reader in the actual review send`, async t => {
    const f = await resultFixture(t)
    const local = join(f.root, 'sub')
    const other = join(f.folder, 'fixture')
    if (change === 'leaf-link' || change === 'parent-link') {
      await mkdir(other)
      await writeFile(join(other, 'visual.png'), f.data)
      if (change === 'parent-link') await symlink(other, local, 'dir')
      else {
        await mkdir(local)
        await symlink(join(other, 'visual.png'), join(local, 'visual.png'), 'file')
      }
    } else {
      await mkdir(local)
      await writeFile(join(local, 'visual.png'), f.data)
    }
    f.markPassed()
    const seen = await observeResultRead(t, f, { change,
      ...(change?.endsWith('link') ? { target: join(other, 'visual.png') } : {}) })
    if (change === undefined) {
      assert.match(seen.receipt, /with 1 picture/)
      assert.equal(seen.reads, 1)
      assert.equal(seen.opened.at(-1), join(f.root, 'sub', 'visual.png'))
      assert.equal(f.saves.length, 1)
      const attachment = f.rows('b')[0].content.find(block => block.type === 'image').attachment
      assert.deepEqual(f.bytes.get(attachment.attachmentId), f.data)
    } else {
      assert.match(seen.error?.message ?? seen.receipt?.text ?? '', change.endsWith('link') ? /symbolic link/ : /changed while it was read/)
      assert.equal(f.saves.length, 0)
      assert.equal(f.rows('b').length, 0)
      assert.equal(seen.reads, label.startsWith('P4') ? 1 : 0)
      if (label.startsWith('P4')) assert.ok(seen.secondStats > 0)
      if (label.startsWith('P2')) {
        assert.equal(seen.opened.length, 0)
        assert.ok(seen.linkChecks > 0)
        assert.equal(seen.readerLinkChecks, 1)
      }
      if (label === 'P1') {
        assert.equal(seen.opened.length, 1)
        assert.equal(seen.heads, 0)
      }
    }
  })
}

test('2133 Test 1 and P3 Linux reviewer receives a picture from the held parent', { skip: process.platform !== 'linux' }, async t => {
  const f = await resultFixture(t)
  await mkdir(join(f.root, 'sub'))
  await writeFile(join(f.root, 'sub', 'visual.png'), f.data)
  f.markPassed()
  const seen = await observeResultRead(t, f, { portable: false })
  assert.ifError(seen.error)
  assert.match(seen.receipt, /with 1 picture/)
  assert.match(seen.opened.at(-1), /^\/proc\/self\/fd\/\d+\/visual\.png$/)
  assert.equal(seen.reads, 1)
  assert.equal(f.saves.length, 1)
  const ref = f.rows('b')[0].content.find(block => block.type === 'image').attachment
  assert.deepEqual(f.bytes.get(ref.attachmentId), f.data)
})

// #2271: a sibling created next to a folder above the result root changes only that
// folder's ctime. The read keeps going there, but a new entry in the root or in a
// folder below it still refuses the read.
for (const [label, where] of [['a folder above the result root', 'ancestor'],
  ['the result root', 'root'], ['a folder below the result root', 'below']]) {
  test(`2271 Linux reader with a new entry in ${label} during the read`, { skip: process.platform !== 'linux' }, async t => {
    const f = await resultFixture(t)
    await mkdir(join(f.root, 'sub'))
    await writeFile(join(f.root, 'sub', 'visual.png'), f.data)
    f.markPassed()
    const target = { ancestor: f.folder, root: f.root, below: join(f.root, 'sub') }[where]
    const stat = fs.lstatSync
    let touched = 0
    const mock = t.mock.method(fs, 'lstatSync', (path, ...args) => {
      const sample = stat(path, ...args)
      if (touched === 0 && typeof path === 'string' && path.startsWith('/proc/self/fd/')
        && basename(path) === basename(target) && new Error().stack.includes('at readResultFile ')) {
        // Create entries between the reader's lstat and its open until the ctime moves.
        do fs.mkdirSync(join(target, `sibling-${touched++}`))
        while (stat(target, { bigint: true }).ctimeNs === sample.ctimeNs)
      }
      return sample
    })
    syncBuiltinESMExports()
    let seen
    try { seen = await observeResultRead(t, f, { portable: false }) } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(touched > 0)
    if (where === 'ancestor') {
      assert.ifError(seen.error)
      assert.match(seen.receipt, /with 1 picture/)
      assert.equal(seen.reads, 1)
      assert.equal(f.saves.length, 1)
    } else {
      assert.match(seen.error?.message ?? seen.receipt?.text ?? '', /changed while it was read/)
      assert.equal(seen.reads, 0)
      assert.equal(f.saves.length, 0)
      assert.equal(f.rows('b').length, 0)
    }
  })
}

test('2133 P3 a portable result root can be reached through an ancestor alias', async t => {
  const f = await resultFixture(t)
  await mkdir(join(f.root, 'sub'))
  await writeFile(join(f.root, 'sub', 'visual.png'), f.data)
  const alias = join(f.folder, 'ancestor-alias')
  await symlink(f.folder, alias, 'dir')
  const selected = join(alias, basename(f.root))
  f.bot.workDir = selected
  f.markPassed()
  f.bot.reviewTrack.solver.snapshot = resultSnapshot(selected)
  const seen = await observeResultRead(t, f)
  assert.match(seen.receipt, /with 1 picture/)
  assert.equal(seen.reads, 1)
  assert.equal(seen.opened.at(-1), join(f.root, 'sub', 'visual.png'))
  assert.equal(f.saves.length, 1)
})

async function reviewRefusal(run) {
  try { return (await run())?.text ?? '' } catch (error) { return error.message }
}

test('2133 Test 3 ordinary forwarding still refuses a local path with review guidance', async t => {
  const f = await fixture(t)
  const path = join(f.folder, 'result.png')
  await writeFile(path, f.data)
  const result = await f.call('a', 'message_bot', { to: f.bots.b.name, message: 'Look', images: [path] })
  assert.match(result.text, /No picture the user attached.*only in a designated RESULT review/)
  assert.equal(f.rows('b').length, 0)
})

for (const condition of ['inactive', 'waiting', 'changed checks']) {
  test(`2133 T4a ${condition} refuses before local reads and storage`, async t => {
    const f = await resultFixture(t)
    const path = join(f.root, 'result.png')
    await writeFile(path, f.data)
    f.markPassed()
    if (condition === 'inactive') f.bot.reviewTrack.requested = false
    if (condition === 'waiting') {
      f.bot.reviewTrack.solver.review = { exchangeId: 'waiting', reviewerId: 'b', revision: 0,
        solverModel: 'test/solver', images: { v: 1 } }
      f.rt.deliveryNote = () => ({})
    }
    if (condition === 'changed checks') await writeFile(path, Buffer.concat([f.data, f.data]))
    const read = fs.readSync
    let reads = 0
    const mock = t.mock.method(fs, 'readSync', (...args) => { reads++; return read(...args) })
    syncBuiltinESMExports()
    try {
      const refusal = await reviewRefusal(() => f.send([path]))
      assert.match(refusal, { inactive: /active Solver request/, waiting: /already waiting/, 'changed checks': /current passing runs/ }[condition])
      assert.equal(reads, 0)
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(f.saves.length, 0)
    assert.equal(f.rows('b').length, 0)
  })
}

test('2133 T4b a changed snapshot after bytes are read prevents save and delivery', async t => {
  const f = await resultFixture(t)
  const path = join(f.root, 'result.png'), note = join(f.root, 'report.txt')
  await writeFile(path, f.data)
  await writeFile(note, 'checked')
  f.markPassed()
  const read = fs.readSync
  let changed = false
  const mock = t.mock.method(fs, 'readSync', (fd, buffer, ...args) => {
    const count = read(fd, buffer, ...args)
    if (!changed && buffer.length === f.data.length) {
      changed = true
      fs.writeFileSync(note, 'changed')
    }
    return count
  })
  syncBuiltinESMExports()
  try {
    assert.match(await reviewRefusal(() => f.send([path])), /result changed/)
    assert.equal(changed, true)
    assert.equal(f.saves.length, 0)
    assert.equal(f.rows('b').length, 0)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('2133 T4c ambiguity, read failure, cancellation and truncated history never fall back', async t => {
  const f = await resultFixture(t)
  const path = join(f.root, 'result.png')
  await writeFile(path, f.data)
  f.markPassed()
  f.person('a', { ...f.ref, name: 'result.png' })
  f.person('a', { ...f.other, name: 'result.png' })
  assert.match(await reviewRefusal(() => f.send(['result.png'])), /More than one picture matches/)
  const history = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* () { throw new Error('fixture unavailable') }
  assert.match(await reviewRefusal(() => f.send([path])), /uploaded picture could not be read/)
  f.rt.eventsBackwards = async function* () {}
  assert.match(await reviewRefusal(() => f.send([path])), /history could not be searched completely/)
  f.rt.eventsBackwards = history
  assert.match(await reviewRefusal(() => f.send([path], AbortSignal.abort(new Error('Stopped')))), /stopped/i)
  assert.equal(f.saves.length, 0)
  assert.equal(f.rows('b').length, 0)
  assert.match(await f.send([path]), /with 1 picture/)
})

for (const [label, relative, pattern] of [
  ['outside result', '../outside.png', /inside the result folder/],
  ['outside absolute', undefined, /inside the result folder/],
  ['other Bot', '.automagik/bots/b/result.png', /another Bot's own folder/],
  ['Solver uploads', '.automagik/bots/a/uploads/result.png', /protected folder/],
  ['Git', '.git/result.png', /protected folder/],
  ['multiple links', 'hard.png', /one link/],
  ['not an image', 'not.png', /Convert the result picture/],
  ['too large', 'large.png', /12 MiB/],
]) {
  test(`2133 Test 2 and T4d prohibit ${label}`, async t => {
    const f = await resultFixture(t)
    const selector = relative ?? join(f.folder, 'outside.png')
    const path = resolve(f.root, selector)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, label === 'not an image' ? 'text' : f.data)
    if (label === 'multiple links') await link(path, join(f.root, 'second.png'))
    if (label === 'too large') await truncate(path, 12 * 1024 * 1024 + 1)
    f.markPassed()
    assert.match(await reviewRefusal(() => f.send([selector])), pattern)
    assert.equal(f.saves.length, 0)
    assert.equal(f.rows('b').length, 0)
  })
}

test('2133 T5a and T5b a private result uses text approval and a mixed picture ledger before storage', async t => {
  const f = await resultFixture(t, { solver: 'test-private-bot' })
  const path = join(f.root, 'result.png')
  const local = Buffer.concat([f.data, Buffer.from('local')])
  await writeFile(path, local)
  f.markPassed()
  f.person('test-private-bot', f.other)
  f.approval.request = async () => 'rejected'
  assert.match(await reviewRefusal(() => f.send([path, f.other.name])), /not done/)
  assert.equal(f.saves.length, 0)
  assert.equal(f.rows('b').length, 0)
  assert.equal(f.books.size, 0)
  f.approval.request = async () => 'allowed-once'
  assert.match(await reviewRefusal(() => f.send([path, f.other.name])), /no chief of staff/)
  assert.equal(f.saves.length, 0)
  assert.equal(f.rows('b').length, 0)
  f.rt.chiefOf = () => 'outside'
  const attachments = f.rt.ctx.get('attachments')
  const saveImage = attachments.saveImage
  const resultId = `sha256:${createHash('sha256').update(local).digest('hex')}`
  attachments.saveImage = async image => {
    const rows = f.books.get('pair-b-test-private-bot')
    assert.deepEqual(rows.find(row => row.event === 'picture-forward-authorised').images.sort(),
      [f.other.attachmentId, resultId].sort())
    assert.equal(f.rows('b').length, 0)
    return saveImage(image)
  }
  assert.match(await f.send([path, f.other.name]), /with 2 picture/)
  assert.deepEqual(f.bot.reviewTrack.solver.review.images.carried, [resultId])
  assert.equal(f.saves.length, 1)
})

test('2133 T4b authority removed while writing the private ledger prevents picture storage', async t => {
  const f = await resultFixture(t, { solver: 'test-private-bot' })
  const path = join(f.root, 'result.png')
  await writeFile(path, f.data)
  f.markPassed()
  f.rt.chiefOf = () => 'outside'
  f.rt.ledger.written = async book => {
    if (f.books.get(book)?.some(row => row.event === 'picture-forward-authorised')) f.bot.reviewTrack.requested = false
  }
  assert.match(await reviewRefusal(() => f.send([path])), /result changed/)
  assert.equal(f.saves.length, 0)
  assert.equal(f.rows('b').length, 0)
})

test('2133 source 2 active authority is checked after a history match and before full reads', async t => {
  const f = await resultFixture(t)
  const path = join(f.root, 'result.png')
  await writeFile(path, f.data)
  f.markPassed()
  f.person('a', f.other)
  const history = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* (...args) {
    await Promise.resolve()
    f.bot.reviewTrack.requested = false
    yield* history(...args)
  }
  const read = fs.readSync
  const target = await lstat(path)
  let fullReads = 0
  const mock = t.mock.method(fs, 'readSync', (fd, buffer, ...args) => {
    const opened = fs.fstatSync(fd)
    if (opened.dev === target.dev && opened.ino === target.ino && buffer.length === f.data.length) fullReads++
    return read(fd, buffer, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.match(await reviewRefusal(() => f.send([f.other.name])), /result changed/)
    assert.equal(fullReads, 0)
    assert.equal(f.saves.length, 0)
    assert.equal(f.rows('b').length, 0)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('2133 source 2 a private-region grant change during the ledger wait blocks publication', async t => {
  const f = await resultFixture(t, { solver: 'test-private-bot' })
  const region = join(f.root, 'review')
  await mkdir(region)
  const path = join(region, 'result.png')
  await writeFile(path, f.data)
  f.markPassed()
  f.rt.chiefOf = () => 'outside'
  f.rt.ledger.written = async book => {
    if (f.books.get(book)?.some(row => row.event === 'picture-forward-authorised')) {
      f.bots.outside.private = true
      f.bots.outside.workDir = region
    }
  }
  assert.match(await reviewRefusal(() => f.send([path])), /protected folder|result changed/)
  assert.equal(f.saves.length, 0)
  assert.equal(f.rows('b').length, 0)
})

test('2133 source 2 rechecks the path grant at delivery after designation', async t => {
  const f = await resultFixture(t)
  const region = join(f.root, 'review')
  await mkdir(region)
  const path = join(region, 'result.png')
  await writeFile(path, f.data)
  f.markPassed()
  const deliver = f.rt.deliver
  f.rt.deliver = (...args) => {
    f.bots.outside.private = true
    f.bots.outside.workDir = region
    return deliver(...args)
  }
  assert.match(await reviewRefusal(() => f.send([path])), /changed before the review could be sent/)
  assert.equal(f.saves.length, 1)
  assert.equal(f.rows('b').length, 0)
})

for (const [name, rootParts, allowed] of [
  ['Git', ['.git', 'scratch'], false],
  ['Automagik state', ['.automagik', 'scratch'], false],
  ['Solver uploads', ['.automagik', 'bots', 'a', 'uploads', 'scratch'], false],
  ['Solver review', ['.automagik', 'bots', 'a', 'review', 'scratch'], true],
]) {
  test(`2133 source 3 canonical ${name} ancestry controls result discovery and selection`, async t => {
    const f = await resultFixture(t, { rootParts })
    const path = join(f.root, 'render')
    await writeFile(path, f.data)
    f.markPassed()
    let opens = 0
    const open = fs.openSync
    const mock = t.mock.method(fs, 'openSync', (name, ...args) => {
      if (basename(name) === 'render') opens++
      return open(name, ...args)
    })
    syncBuiltinESMExports()
    try {
      const receipt = await reviewRefusal(() => f.send([path]))
      if (allowed) {
        assert.equal(f.saves.length, 1)
        assert.equal(f.rows('b').length, 1)
        assert.ok(opens > 0)
      } else {
        assert.match(receipt, /protected folder/)
        assert.equal(opens, 0)
        assert.equal(f.saves.length, 0)
        assert.equal(f.rows('b').length, 0)
      }
    } finally {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
  })
}

test('2133 source 4 the private ledger authorizes the normalized outgoing ID before saving', async t => {
  const f = await resultFixture(t, { solver: 'test-private-bot', normalization: { normalizedImageMaxDimension: 1 } })
  const path = join(f.root, 'result.png')
  await writeFile(path, f.data)
  f.markPassed()
  f.rt.chiefOf = () => 'outside'
  const sourceDigest = createHash('sha256').update(f.data).digest('hex')
  const store = f.rt.ctx.get('attachments')
  const saveImage = store.saveImage
  let authorized
  store.saveImage = async input => {
    assert.equal(f.rows('b').length, 0)
    authorized = f.books.get('pair-b-test-private-bot').find(row => row.event === 'picture-forward-authorised').images
    return saveImage(input)
  }
  const outcome = await reviewRefusal(() => f.send([path]))
  assert.equal(f.saves.length, 1)
  const ref = f.saves[0]
  assert.notEqual(ref.attachmentId, `sha256:${sourceDigest}`)
  assert.equal(ref.width, 1)
  assert.deepEqual(authorized, [ref.attachmentId], 'authorize the actual outgoing ID before publication')
  assert.equal(f.rows('b')[0]?.content.find(block => block.type === 'image')?.attachment.attachmentId, ref.attachmentId, outcome)
  assert.deepEqual(f.bot.reviewTrack.solver.review.images.required, [{ path: 'result.png', digest: sourceDigest, attachmentId: ref.attachmentId }])
})

test('2133 exception 4 mounted Cordis lookups bind publication to the authorized store', async t => {
  for (const replace of [false, true]) {
    await t.test(replace ? 'replaced store refuses publication' : 'same store publishes after authorization', async t => {
      const f = await resultFixture(t, { solver: 'test-private-bot', mountedLookup: true, normalization: { normalizedImageMaxDimension: 1 } })
      const path = join(f.root, 'result.png')
      await writeFile(path, f.data)
      f.markPassed()
      f.rt.chiefOf = () => 'outside'
      const first = f.rt.ctx.get('attachments')
      assert.notEqual(f.rt.ctx.get('attachments'), first, 'pinned lookups return fresh wrappers')
      let authorized
      f.rt.ledger.written = async book => {
        const event = f.books.get(book)?.find(row => row.event === 'picture-forward-authorised')
        if (!event || authorized) return
        assert.equal(f.saves.length, 0)
        assert.equal(f.rows('b').length, 0)
        authorized = event.images
        if (replace) await f.replaceStore()
        const original = Symbol.for('cordis.original')
        assert.equal(f.rt.ctx.get('attachments')[original] === first[original], !replace)
      }
      if (replace) {
        const receipt = await reviewRefusal(() => f.send([path]))
        assert.equal(authorized?.length, 1, receipt)
        assert.match(receipt, /result picture store changed/)
        assert.equal(f.saves.length, 0)
        assert.equal(f.rows('b').length, 0)
        return
      }
      assert.match(await f.send([path]).catch(error => error.message), /with 1 picture/)
      assert.equal(authorized?.length, 1)
      assert.equal(f.saves.length, 1)
      assert.notEqual(authorized[0], `sha256:${createHash('sha256').update(f.data).digest('hex')}`)
      assert.equal(f.saves[0].attachmentId, authorized[0])
      assert.equal(f.rows('b')[0]?.content.find(block => block.type === 'image')?.attachment.attachmentId, authorized[0])
    })
  }
})

test('2133 exception 3 registered standalone workspace preserves result ancestry checks', async t => {
  const review = ['.automagik', 'bots', 'a', 'review']
  for (const [name, rootParts, leaf] of [
    ['team workspace result', [], ['result.png']],
    ['own review beneath the workspace', [], [...review, 'result.png']],
    ['own review as result root', review, ['result.png']],
  ]) {
    await t.test(name, async t => {
      const f = await resultFixture(t, { standalone: true, rootParts })
      const path = join(f.root, ...leaf)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, f.data)
      f.markPassed()
      assert.match(await f.send([path]).catch(error => error.message), /with 1 picture/)
      const images = f.bot.reviewTrack.solver.review.images
      assert.equal(images.kind, 'visual')
      assert.equal(images.definite, true)
      assert.equal(f.saves.length, 1)
      assert.deepEqual(f.bytes.get(f.saves[0].attachmentId), f.data)
      assert.equal(f.rows('b').length, 1)
    })
  }
  for (const [name, leaf, protect] of [
    ['unregistered default', 'result.png', f => {
      f.bot.workDir = f.root
      f.rt.state.workspaceId = 'unregistered-workspace'
    }],
    ['Git folder', '.git/result.png', () => {}],
    ['Solver uploads', '.automagik/bots/a/uploads/result.png', () => {}],
    ['another private work folder', 'private-region/result.png', f => { f.bots['test-private-bot'].workDir = join(f.root, 'private-region') }],
  ]) {
    await t.test(name, async t => {
      const f = await resultFixture(t, { standalone: true, rootParts: [] })
      protect(f)
      const path = join(f.root, leaf)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, f.data)
      f.markPassed()
      assert.match(await reviewRefusal(() => f.send([path])), /protected folder/)
      assert.equal(f.saves.length, 0)
      assert.equal(f.rows('b').length, 0)
    })
  }
  await t.test('linked result root stays refused', async t => {
    const f = await resultFixture(t, { standalone: true, rootParts: [] })
    const path = join(f.root, 'result.png')
    await writeFile(path, f.data)
    f.markPassed()
    const alias = join(f.folder, 'linked-workspace')
    await symlink(f.root, alias, 'dir')
    f.bot.workDir = alias
    assert.equal(resultSnapshot(alias), undefined)
    assert.match(await reviewRefusal(() => f.send([path])), /current passing runs/)
    assert.equal(f.saves.length, 0)
    assert.equal(f.rows('b').length, 0)
  })
})

test('2133 T4d result discovery and selection skip another private workspace outside Automagik', async t => {
  const f = await resultFixture(t)
  const privateDir = join(f.root, 'isolated')
  const file = join(privateDir, 'render')
  await mkdir(privateDir)
  await writeFile(file, f.data)
  f.bots['test-private-bot'].workDir = privateDir
  f.markPassed()
  let opens = 0
  const open = fs.openSync
  const mock = t.mock.method(fs, 'openSync', (path, ...args) => {
    if (basename(path) === 'render') opens++
    return open(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.match(await reviewRefusal(() => f.send([file])), /protected folder/)
    assert.equal(opens, 0)
    assert.equal(f.rows('b').length, 0)
    assert.equal(f.saves.length, 0)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('a name under the bots root that is no Bot folder is not refused', async t => {
  const f = await fixture(t, { withTools: false })
  // The bots root holds the team's own files and the shared working folders beside the Bots'
  // own folders, and a Bot's workspace is one of them: naming one of those is not opening a
  // picture. Only a Bot's own folder is another Bot's to keep out.
  for (const leaf of ['bots/workspace', 'bots/workspace/omni', 'bots/state.json', 'bots/bots.json', 'bots/learning/state.json']) {
    const candidate = join(f.folder, '.automagik', leaf)
    assert.equal(await f.guard('b', 'read', { file_path: candidate }), 'ran', leaf)
    assert.equal(await f.guard('b', 'bash', { command: `ls ${candidate}` }), 'ran', leaf)
    assert.equal(await f.guard('b', 'grep', { path: candidate, pattern: 'x' }), 'ran', leaf)
  }
  const own = join('.automagik', 'bots', 'a', 'uploads')
  await assert.rejects(f.guard('b', 'read', { file_path: join(f.folder, own, 'x.png') }), /another Bot's own folder/)
  await assert.rejects(f.guard('b', 'bash', { command: `ls ${own}` }), /another Bot's own folder/)
  assert.equal(await f.guard('a', 'bash', { command: `ls ${own}` }), 'ran')
})

test('a picture belongs only to its recipient; all direct tools and shell spellings enforce it', async t => {
  const f = await fixture(t, { withTools: false })
  f.person('a', f.ref)
  const shown = await f.show('a')
  const path = JSON.parse(shown[0].content[1].text.match(/ at (".*")\. Your/)[1])
  const hex = f.ref.attachmentId.slice(7)
  assert.equal(await f.rt.sharedUploads.holds('a', hex), true)
  assert.equal(await f.rt.sharedUploads.holds('b', hex), false)
  for (const candidate of [path, join(f.folder, '.automagik/uploads', hex, f.ref.name), f.storePath(f.ref)]) {
    for (const [name, args] of [['read', { file_path: candidate }], ['bash', { command: `cat ${JSON.stringify(candidate)}` }], ['custom_tool', { text: candidate }]]) {
      await assert.rejects(f.guard('b', name, args), /not sent to the test Bot b|another Bot's own folder/)
      assert.equal(await f.guard('a', name, args), 'ran')
    }
  }
  for (const name of ['read', 'write', 'edit', 'read_image']) await assert.rejects(f.guard('b', name, { file_path: path }), /not sent to the test Bot b|another Bot's own folder/)
  await assert.rejects(f.guard('b', 'str_replace_editor', { path }), /not sent to the test Bot b|another Bot's own folder/)
  for (const name of ['glob', 'grep']) {
    await assert.rejects(f.guard('b', name, { path: join(f.folder, '.automagik', 'bots', 'a') }), /another Bot's own folder/)
    await assert.rejects(f.guard('b', name, { path: join(f.folder, '.automagik/bots'), pattern: `${path}*` }), /not sent to the test Bot b|another Bot's own folder/)
    assert.equal(await f.guard('b', name, { path: join(f.folder, '.automagik/bots') }), 'ran')
  }
  for (const name of ['bash', 'pwsh', 'terminal_open', 'terminal_send']) await assert.rejects(f.guard('b', name, { command: `cat .automagik/bots/a/uploads/${hex}/picture.png` }), /not sent to the test Bot b|another Bot's own folder/)
  uploads(f.rt) // fresh in-memory grants; the own-chat directory is the durable holding.
  assert.equal(f.rt.sharedUploads.grantedTo('a').size, 0)
  assert.equal(await f.rt.sharedUploads.holds('a', hex), true)
  assert.equal(await f.rt.sharedUploads.holds('b', hex), false)
})

test("a file the person attached in this Bot's own chat opens from its ACP copy and the DSH store object", async t => {
  const f = await fileFixture(t)
  const { hex, fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.append('a', fileRow)
  assert.equal(await f.guard('a', 'read', { file_path: acpCopy }), 'ran', "the owner's ACP case")
  assert.equal(await f.guard('a', 'read', { file_path: storeFile }), 'ran', 'the guarded store object')
  assert.equal(await f.rt.sharedUploads.holds('a', hex), false)
  const nativeAlias = join(f.folder, 'dsh/attachments/v1/files', hex.slice(0, 2), hex, 'notes.md')
  assert.equal(await f.guard('a', 'read', { file_path: nativeAlias }), 'ran', 'the DSH-native alias control')
})

test('an attached file in an earlier part stays readable', async t => {
  const f = await fileFixture(t)
  const { acpCopy: currentCopy } = await fileUpload(f.folder)
  const archived = join(f.folder, 'archived-work')
  const { fileRow, storeFile, acpCopy } = await fileUpload(archived)
  f.append('earlier-a', fileRow)
  const get = f.rt.ctx.get
  f.rt.ctx.get = name => name === 'sessionPersistence'
    ? { stat: async id => id === 'earlier-a' ? { header: { cwd: archived } } : undefined } : get(name)
  f.rt.partsOf = id => id === 'a' ? [{ sessionId: 'earlier-a' }, { sessionId: 'a' }] : [{ sessionId: id }]
  for (const file_path of [storeFile, acpCopy]) {
    assert.equal(await f.guard('a', 'read', { file_path }), 'ran')
  }
  await assert.rejects(f.guard('a', 'read', { file_path: currentCopy }), /not sent to the test Bot a/)
})

test('an attached PDF opens like any file', async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder, Buffer.from('%PDF-1.7\nexample'), 'report.pdf', 'application/pdf')
  f.append('a', fileRow)
  for (const file_path of [storeFile, acpCopy]) {
    assert.equal(await f.guard('a', 'read', { file_path }), 'ran')
  }
})

test('every guarded tool opens the own attached file and refuses it to another Bot', async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.append('a', fileRow)
  for (const path of [storeFile, acpCopy]) {
    const command = `cat "${path.replaceAll('\\', '/')}"`
    const calls = [
      ...['read', 'read_image', 'write', 'edit'].map(name => [name, { file_path: path }]),
      ['str_replace_editor', { path }],
      ['glob', { path, pattern: basename(path) }],
      ['grep', { path, pattern: 'docs/api' }],
      ...['bash', 'pwsh', 'terminal_open'].map(name => [name, { command }]),
      ['terminal_send', { sessionId: 'main', text: command }],
      ['custom_tool', { text: path }],
      ['acp_tool', { kind: 'read', title: `Read ${path}`, input: { file_path: path } }],
    ]
    for (const [name, args] of calls) {
      const label = `${name} ${JSON.stringify(args)}`
      assert.equal(await f.guard('a', name, args), 'ran', label)
      await assert.rejects(f.guard('b', name, args), /not sent to the test Bot b/, label)
    }
    for (const name of ['glob', 'grep']) {
      if (name === 'grep' && path === storeFile) continue
      const search = { path: dirname(path), pattern: basename(path) }
      if (path === storeFile) assert.equal(await f.guard('a', name, search), 'ran')
      else await assert.rejects(f.guard('a', name, search), /not sent to the test Bot a/)
      await assert.rejects(f.guard('b', name, search), /not sent to the test Bot b/)
    }
  }
})

test('the same file sent only to another Bot stays closed on both paths', async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.append('a', fileRow)
  for (const file_path of [storeFile, acpCopy]) {
    await assert.rejects(f.guard('b', 'read', { file_path }), /not sent to the test Bot b/)
    await assert.rejects(f.guard('outside', 'read', { file_path }), /not sent to the test Bot outside/)
  }

  // Give the room its own history so the member's positive check depends on the relay.
  const group = await fileFixture(t)
  const groupFile = await fileUpload(group.folder)
  group.append('ga', { ...groupFile.fileRow, source: { kind: 'bot', form: 'relay', role: 'room', roomId: 'g' } })
  for (const file_path of [groupFile.storeFile, groupFile.acpCopy]) {
    await assert.rejects(group.guard('outside', 'read', { file_path }), /not sent to the test Bot outside/)
    assert.equal(await group.guard('ga', 'read', { file_path }), 'ran')
  }
})

test('a hash that appears nowhere stays refused', async t => {
  const f = await fixture(t, { withTools: false })
  const { storeFile, acpCopy } = filePaths(f.folder, randomBytes(32).toString('hex'), 'notes.md')
  for (const file_path of [storeFile, acpCopy]) {
    await assert.rejects(f.guard('a', 'read', { file_path }), /not sent to the test Bot a/)
  }
  f.append('a', { source: { kind: 'user' }, content: [{ type: 'text', text: acpCopy }] })
  for (const file_path of [storeFile, acpCopy]) {
    await assert.rejects(f.guard('a', 'read', { file_path }), /not sent to the test Bot a/)
  }
})

test("pictures keep today's rule on both paths", async t => {
  const f = await fixture(t, { withTools: false })
  const hex = f.ref.attachmentId.slice(7)
  const storeFile = f.storePath(f.ref)
  const acpCopy = join(f.folder, '.automagik/uploads', hex, f.ref.name)
  f.person('a', f.ref)
  assert.equal(await f.guard('a', 'read', { file_path: storeFile }), 'ran')
  await assert.rejects(f.guard('a', 'read', { file_path: acpCopy }), /not sent to the test Bot a/)
  for (const file_path of [storeFile, acpCopy]) {
    await assert.rejects(f.guard('b', 'read', { file_path }), /not sent to the test Bot b/)
  }

  // A tool row populates the picture history memo without saving a per-Bot copy.
  await f.rt.sharedUploads.withPaths([{ role: 'tool', content: f.rows('a')[0].content }], 'a', 'native')
  assert.equal(await f.rt.sharedUploads.holds('a', hex), false)
  await assert.rejects(f.guard('a', 'read', { file_path: acpCopy }), /not sent to the test Bot a/)

  await f.show('a')
  for (const file_path of [storeFile, acpCopy]) {
    assert.equal(await f.guard('a', 'read', { file_path }), 'ran')
    await assert.rejects(f.guard('b', 'read', { file_path }), /not sent to the test Bot b/)
  }
})

test('a file grant for the same bytes leaves another Bot’s picture paths closed', async t => {
  const f = await fileFixture(t)
  const picture = { ...f.ref, name: 'photo.png' }
  const { hex, fileRow, storeFile, acpCopy } = await fileUpload(f.folder, f.data, 'sample.bin', 'application/octet-stream')
  assert.equal(fileRow.content[1].attachment.attachmentId, picture.attachmentId)
  const pictureCopy = join(dirname(acpCopy), picture.name)
  const imageObject = f.storePath(picture)
  await writeFile(pictureCopy, f.data)
  f.person('a', picture)
  await f.show('a')
  f.append('b', fileRow)
  assert.equal(await f.rt.sharedUploads.holds('b', hex), false)

  for (const file_path of [pictureCopy, imageObject]) {
    assert.equal(await f.guard('a', 'read', { file_path }), 'ran')
    await assert.rejects(f.guard('b', 'read', { file_path }), /not sent to the test Bot b/)
  }
  for (const file_path of [acpCopy, storeFile]) assert.equal(await f.guard('b', 'read', { file_path }), 'ran')
  await assert.rejects(f.guard('b', 'write', { file_path: pictureCopy }), /not sent to the test Bot b/)
  await assert.rejects(f.guard('b', 'read', { file_path: dirname(acpCopy) }), /not sent to the test Bot b/)
  await assert.rejects(f.guard('b', 'glob', { path: dirname(acpCopy), pattern: '*' }), /not sent to the test Bot b/)
  await assert.rejects(f.guard('b', 'glob', { path: dirname(dirname(acpCopy)), pattern: `${hex}/sample.bin*` }), /not sent to the test Bot b/)

  const shortcut = join(f.folder, 'upload-shortcut')
  await symlink(dirname(acpCopy), shortcut, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(f.guard('b', 'grep', { path: shortcut, pattern: '.' }), /not sent to the test Bot b/)
  await assert.rejects(f.guard('b', 'grep', { path: join(shortcut, picture.name), pattern: '.' }), /not sent to the test Bot b/)
  assert.equal(await f.guard('b', 'read', { file_path: join(shortcut, basename(acpCopy)) }), 'ran')
  assert.equal(await f.guard('b', 'grep', { path: join(shortcut, basename(acpCopy)), pattern: 'pattern.*' }), 'ran')
  assert.equal(await f.guard('b', 'grep', { path: storeFile, pattern: 'pattern.*' }), 'ran')
})

test('the same digest and name in different working folders identify different copies', async t => {
  const f = await fileFixture(t)
  const [workA, workB] = ['work-a', 'work-b'].map(name => join(f.folder, name))
  f.bots.a.workDir = workA
  f.bots.b.workDir = workB
  const { acpCopy: pictureCopy } = await fileUpload(workA, f.data, f.ref.name)
  const { fileRow, acpCopy, storeFile } = await fileUpload(workB, f.data, f.ref.name)
  f.person('a', f.ref)
  await f.show('a')
  f.append('b', fileRow)

  assert.equal(await f.guard('a', 'read', { file_path: pictureCopy }), 'ran')
  for (const name of ['read', 'write']) {
    await assert.rejects(f.guard('b', name, { file_path: pictureCopy }), /not sent to the test Bot b/)
  }
  assert.equal(await f.guard('b', 'read', { file_path: acpCopy }), 'ran')
  f.agentOf('b').session.header = {}
  await assert.rejects(f.guard('b', 'read', { file_path: acpCopy }), /not sent to the test Bot b/)
  assert.equal(await f.guard('b', 'read', { file_path: storeFile }), 'ran')
})

test('shell grants require a literal path to the received copy', async t => {
  const f = await fileFixture(t)
  const picture = { ...f.ref, name: 'lettera.md' }
  const { fileRow, acpCopy } = await fileUpload(f.folder, f.data, 'letter[ab].md')
  const spaced = await fileUpload(f.folder, f.data, 'my letter.md')
  const pictureCopy = join(dirname(acpCopy), picture.name)
  await writeFile(pictureCopy, f.data)
  f.person('a', picture)
  await f.show('a')
  f.append('b', fileRow)
  f.append('b', spaced.fileRow)
  const shellPath = path => path.replaceAll('\\', '/')

  await assert.rejects(f.guard('b', 'bash', { command: `cat ${shellPath(acpCopy)}` }), /not sent to the test Bot b/)
  assert.equal(await f.guard('b', 'read', { file_path: acpCopy }), 'ran')
  assert.equal(await f.guard('b', 'bash', { command: `cat "${shellPath(spaced.acpCopy)}"` }), 'ran')

  const link = join(dirname(acpCopy), 'linked.md')
  const attachment = { ...fileRow.content[1].attachment, name: basename(link) }
  f.append('b', { ...fileRow, content: [{ type: 'file', attachment }] })
  await symlink(pictureCopy, link, 'file')
  await assert.rejects(f.guard('b', 'bash', { command: `cat "${shellPath(link)}"` }), /not sent to the test Bot b/)
})

test('ACP presentation may decorate the structured path but cannot name another protected copy', async t => {
  const f = await fileFixture(t)
  const { fileRow, acpCopy } = await fileUpload(f.folder, undefined, 'my notes.md')
  const other = await fileUpload(f.folder, undefined, 'my notes.md.bak')
  f.append('a', fileRow)
  f.append('b', other.fileRow)
  const input = { file_path: acpCopy }
  const locations = [{ path: acpCopy, line: 4 }]

  for (const title of [`Read "${acpCopy}"`, `Read ${acpCopy}:`, `Read ${acpCopy}:4-12`, `Read ${acpCopy} (lines 4–12)`]) {
    assert.equal(await f.guard('a', 'acp_tool', { kind: 'read', title, input, locations }), 'ran', title)
  }
  assert.equal(await f.guard('a', 'acp_tool', { title: `Read "${acpCopy}"`, locations }), 'ran')
  const title = `Read "${acpCopy}" and "${other.acpCopy}"`
  await assert.rejects(f.guard('a', 'acp_tool', { kind: 'read', title, input }), /not sent to the test Bot a/)
  await assert.rejects(f.guard('a', 'acp_tool', { kind: 'read', title: `Read "${acpCopy}"`, input,
    locations: [{ path: other.acpCopy }] }), /not sent to the test Bot a/)

  const { acpCopy: pictureCopy } = await fileUpload(f.folder, f.data, f.ref.name)
  f.person('a', f.ref)
  await f.show('a')
  assert.equal(await f.guard('a', 'read', { file_path: pictureCopy }), 'ran')
  await assert.rejects(f.guard('a', 'acp_tool', { kind: 'read', title: `Read ${pictureCopy}`, input }), /not sent to the test Bot a/)
})

test('a structured file block in a tool result opens neither path', async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.rt.eventsBackwards = async function* (id) {
    if (id === 'a') yield { type: 'tool/result', data: { message: { role: 'tool', content: fileRow.content } } }
  }
  for (const file_path of [acpCopy, storeFile]) {
    await assert.rejects(f.guard('a', 'read', { file_path }), /not sent to the test Bot a/)
  }
})

test('one history walk per hash per call', async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile } = await fileUpload(f.folder)
  f.append('a', fileRow)
  const calls = new Map()
  const eventsBackwards = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* (id, ...args) {
    calls.set(id, (calls.get(id) ?? 0) + 1)
    yield* eventsBackwards(id, ...args)
  }
  assert.equal(await f.guard('a', 'read', { file_path: storeFile }), 'ran')
  assert.equal(calls.get('a'), 1)
})

test('one file walk covers two exact names for the same digest', async t => {
  const f = await fileFixture(t)
  const { fileRow, acpCopy, storeFile } = await fileUpload(f.folder)
  const other = await fileUpload(f.folder, undefined, "caller's notes.md")
  f.append('a', fileRow)
  f.append('a', other.fileRow)
  let walks = 0
  const eventsBackwards = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* (...args) {
    walks++
    yield* eventsBackwards(...args)
  }
  assert.equal(await f.guard('a', 'custom_tool', { paths: [acpCopy, other.acpCopy, storeFile] }), 'ran')
  assert.equal(walks, 1)
  await assert.rejects(f.guard('a', 'read', { file_path: other.acpCopy.replace("'", '') }), /not sent to the test Bot a/)
  await assert.rejects(f.guard('a', 'read', { file_path: join(dirname(acpCopy), 'Notes.md') }), /not sent to the test Bot a/)
})

test("a routed subagent reads a file attached in its Bot's own chat", async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.append('a', fileRow)
  f.agentOf('a')
  const own = f.rt.botOfSession
  f.rt.botOfSession = id => id === 'sub-1' ? f.bots.a : own(id)
  const eventsBackwards = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* (id, ...args) {
    if (id === 'sub-1') throw Object.assign(new Error('Session is owned by subagent routing'), { code: 'session/agent-busy' })
    yield* eventsBackwards(id, ...args)
  }
  for (const file_path of [acpCopy, storeFile]) {
    assert.equal(await f.guard('sub-1', 'read', { file_path }), 'ran')
    await assert.rejects(f.guard('b', 'read', { file_path }), /not sent to the test Bot b/)
  }
})

test("an ordinary task reads a file attached in its Bot's own chat", async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.append('a', fileRow)
  f.agentOf('a')
  const own = f.rt.botOfSession
  f.rt.botOfSession = id => id === 'task-1' ? f.bots.a : own(id)
  for (const file_path of [acpCopy, storeFile]) {
    assert.equal(await f.guard('task-1', 'read', { file_path }), 'ran')
    await assert.rejects(f.guard('b', 'read', { file_path }), /not sent to the test Bot b/)
  }
})

test('an unreadable earlier part leaves later parts available for file history', async t => {
  const f = await fileFixture(t)
  const { fileRow, storeFile, acpCopy } = await fileUpload(f.folder)
  f.append('later-a', fileRow)
  f.agentOf('later-a')
  f.rt.partsOf = id => id === 'a' ? [{ sessionId: 'broken-a' }, { sessionId: 'later-a' }, { sessionId: 'a' }] : [{ sessionId: id }]
  const eventsBackwards = f.rt.eventsBackwards
  const visited = []
  f.rt.eventsBackwards = async function* (id, ...args) {
    visited.push(id)
    if (id === 'broken-a') throw new Error('Cannot read this part')
    yield* eventsBackwards(id, ...args)
  }
  for (const file_path of [acpCopy, storeFile]) {
    visited.length = 0
    assert.equal(await f.guard('a', 'read', { file_path }), 'ran')
    assert.deepEqual(visited, ['a', 'broken-a', 'later-a'])
  }

  f.append('a', fileRow)
  const abort = new AbortController()
  const reason = new Error('Caller cancelled the upload lookup')
  const readPart = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* (id, ...args) {
    if (id === 'broken-a') abort.abort(reason)
    yield* readPart(id, ...args)
  }
  visited.length = 0
  await assert.rejects(f.guard('a', 'read', { file_path: acpCopy }, undefined, abort.signal), error => error === reason)
  assert.deepEqual(visited, ['a', 'broken-a'])
})

test('the file history deadline discards a match seen before an older part stalls', async t => {
  const f = await fileFixture(t)
  const { fileRow, acpCopy } = await fileUpload(f.folder)
  f.append('a', fileRow)
  f.rt.partsOf = () => [{ sessionId: 'older-a' }, { sessionId: 'a' }]
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  let reachedOlder
  const olderStarted = new Promise(resolve => { reachedOlder = resolve })
  const eventsBackwards = f.rt.eventsBackwards
  f.rt.eventsBackwards = async function* (id, signal, ...args) {
    if (id === 'older-a') {
      await new Promise(resolve => {
        signal.addEventListener('abort', resolve, { once: true })
        reachedOlder()
      })
      return
    }
    yield* eventsBackwards(id, signal, ...args)
  }

  const refused = assert.rejects(f.guard('a', 'read', { file_path: acpCopy }), /not sent to the test Bot a/)
  await olderStarted
  deadline.abort(new DOMException('File history deadline expired', 'TimeoutError'))
  await refused
})

test('explicit forwards deliver the stored refs, merge unread pictures and bind replay identity', async t => {
  const f = await fixture(t)
  f.person('a', f.ref); f.person('a', f.other)
  const args = { to: f.bots.b.name, message: 'Describe this picture', images: [f.ref.name], request_id: 'forward' }
  assert.match(await f.call('a', 'message_bot', args), /with 1 picture\(s\)/)
  assert.match(await f.call('a', 'message_bot', args), /with 1 picture\(s\)/)
  assert.equal(f.rows('b').length, 1)
  const row = f.rows('b')[0]
  assert.equal(row.source.forwarded.v, 1)
  assert.deepEqual(row.content.find(block => block.type === 'image').attachment, f.ref)
  assert.match((await f.show('b'))[0].content.at(-1).text, /bots\/b\/uploads/)
  const resolved = await createEditInput({ rt: f.rt, ctx: f.rt.ctx }).resolve({ agent: f.agentOf('b') }, f.ref.name)
  assert.equal(resolved.name, f.ref.name)
  assert.equal(await f.rt.sharedUploads.holds('b', f.ref.attachmentId.slice(7)), true)
  await assert.rejects(f.call('a', 'message_bot', { ...args, images: [f.other.name] }), /already used for a different request/)
  assert.match(await f.call('a', 'message_bot', { ...args, request_id: 'merge', images: [f.other.name] }), /with 2 picture\(s\)/)
  const merged = f.rows('b').at(-1)
  assert.deepEqual(merged.content.filter(block => block.type === 'image').map(block => block.attachment.name).sort(), [f.other.name, f.ref.name].sort())
  assert.equal(merged.source.forwarded.v, 1)
  const count = f.rows('b').length
  assert.match((await f.call('a', 'message_bot', { ...args, request_id: 'absent', images: ['never-given.png'] })).text, /"never-given.png".*No picture the user attached in this chat matches that/)
  assert.equal(f.rows('b').length, count)
})

test('B cannot edit A’s picture until asking A and receiving an explicit forward', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  assert.match(await f.call('b', 'generate_image', { image: f.ref.name, prompt: 'Make it blue' }), /No picture the user attached in this chat matches that/)
  assert.equal(f.edits(), 0)
  assert.equal(await f.rt.sharedUploads.holds('b', f.ref.attachmentId.slice(7)), false)
  await f.call('b', 'message_bot', { to: f.bots.a.name, message: 'Please forward the picture the person asked me to edit.', reply_to: 'user' })
  await f.call('a', 'message_bot', { to: f.bots.b.name, message: 'Here is the picture.', images: [f.ref.name] })
  await f.show('b')
  assert.match(await f.call('b', 'generate_image', { image: f.ref.name, prompt: 'Make it blue' }), /^Edited the image/)
  assert.equal(f.edits(), 1)
})

test('private pictures stay closed; only a deliberate image forward reaches a private Bot', async t => {
  const f = await fixture(t)
  f.person('test-private-bot', f.ref)
  const shown = await f.show('test-private-bot')
  assert.match(shown[0].content[1].text, /private\/\.automagik\/bots\/test-private-bot\/uploads/)
  const path = join(f.bots['test-private-bot'].workDir, '.automagik/bots/test-private-bot/uploads', f.ref.attachmentId.slice(7), f.ref.name)
  for (const id of ['a', 'b']) await assert.rejects(f.guard(id, 'read', { file_path: path }), /private Bot|not sent/)
  f.person('a', f.other)
  await assert.rejects(f.call('a', 'message_bot', { to: f.bots['test-private-bot'].name, message: 'ordinary message' }), /private Bot/)
  assert.match(await f.call('a', 'message_bot', { to: f.bots['test-private-bot'].name, message: 'Edit this picture', images: [f.other.name] }), /with 1 picture/)
  await f.show('test-private-bot')
  await assert.rejects(f.call('test-private-bot', 'message_bot', { to: f.bots.a.name, message: 'picture', images: [f.ref.name] }), /there is no chief of staff/)
  assert.equal(await f.rt.sharedUploads.holds('test-private-bot', f.other.attachmentId.slice(7)), true)
  assert.equal(await f.rt.sharedUploads.holds('a', f.ref.attachmentId.slice(7)), false)
  assert.equal((await createEditInput({ rt: f.rt, ctx: f.rt.ctx }).resolve({ agent: f.agentOf('test-private-bot') }, f.other.name)).ref.attachmentId, f.other.attachmentId)
})

test('group lines grant only shown members; channel relays, tool rows and handoffs grant nothing', async t => {
  const f = await fixture(t)
  for (const id of ['ga', 'gb']) {
    f.append(id, { source: { kind: 'bot', form: 'relay', role: 'room', roomId: 'g' }, content: [{ type: 'image', attachment: f.ref }] })
    assert.match((await f.show(id))[0].content[1].text, new RegExp(`bots/${id.slice(1)}/uploads`))
  }
  for (const id of ['a', 'b']) assert.equal(await f.rt.sharedUploads.holds(id, f.ref.attachmentId.slice(7)), true)
  assert.equal(await f.rt.sharedUploads.holds('outside', f.ref.attachmentId.slice(7)), false)
  await assert.rejects(f.guard('outside', 'read', { file_path: f.storePath(f.ref) }), /not sent/)
  assert.match(await f.call('ga', 'generate_image', { image: f.ref.name, prompt: 'edit' }), /group chat is not available/)
  const forwarded = await f.call('ga', 'message_bot', { to: f.bots.b.name, message: 'picture', images: [f.ref.name] })
  assert.deepEqual(forwarded, { text: 'Not sent: forward pictures from your own chat.', sent: false, reason: 'Not sent: forward pictures from your own chat.' })
  for (const row of [
    { role: 'user', source: { kind: 'bot', form: 'relay', role: 'request', senderSessionId: 'a' } },
    { role: 'user', source: { kind: 'user', handoff: true } },
    { role: 'tool', source: { kind: 'user' } },
    { role: 'user', source: { kind: 'bot', form: 'relay', forwarded: { v: 1 }, senderSessionId: 'missing' } },
  ]) {
    const rows = [{ ...row, content: [{ type: 'image', attachment: f.other }] }]
    assert.equal(await f.rt.sharedUploads.withPaths(rows, 'outside', 'native'), rows)
  }
  assert.equal(await f.rt.sharedUploads.holds('outside', f.other.attachmentId.slice(7)), false)
})

test('message_bot refuses more than four pictures without delivering anything', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  assert.match((await f.call('a', 'message_bot', { to: f.bots.b.name, message: 'pictures', images: Array(5).fill(f.ref.name) })).text, /at most 4 pictures/)
  assert.equal(f.rows('b').length, 0)
})

test('a real Bot object resolves an earlier part by its saved picture path', async t => {
  const f = await fixture(t)
  f.person('earlier-part', f.ref)
  f.rt.partsOf = id => { assert.equal(id, 'a'); return [{ sessionId: 'earlier-part' }, { sessionId: 'a' }] }
  const path = join(f.folder, '.automagik/bots/a/uploads', f.ref.attachmentId.slice(7), f.ref.name)
  const input = await createEditInput({ rt: f.rt, ctx: f.rt.ctx }).resolve({ agent: f.agentOf('a') }, path)
  assert.equal(input.ref.attachmentId, f.ref.attachmentId)
  await assert.rejects(createEditInput({ rt: { ...f.rt, partsOf: () => [{ sessionId: 'b' }] }, ctx: f.rt.ctx }).resolve({ agent: f.agentOf('b') }, path), /No picture the user attached in this chat matches that/)
})

test('a private forward records automatic Main Bot image authority without any Main Bot message', async t => {
  const f = await fixture(t)
  f.rt.chiefOf = () => 'outside'
  f.person('test-private-bot', f.ref); f.person('test-private-bot', f.other)
  const before = Date.now()
  assert.match(await f.call('test-private-bot', 'message_bot', { to: f.bots.a.name, message: 'Describe this one', images: [f.ref.name] }), /with 1 picture/)
  const records = f.books.get('pair-a-test-private-bot').filter(row => row.event === 'picture-forward-authorised')
  assert.equal(records.length, 1)
  const record = records[0]
  assert.deepEqual({ ...record, id: undefined, time: undefined }, {
    event: 'picture-forward-authorised', id: undefined, time: undefined,
    by: 'outside', from: 'test-private-bot', to: 'a', images: [f.ref.attachmentId], automatic: true,
  })
  assert.ok(record.time >= before && record.time <= Date.now())
  assert.equal(f.rows('outside').length, 0)
  assert.equal(f.rt.answerPictureForward, undefined)
  assert.equal(f.opened.length, 1, 'only the recipient work is opened')
  assert.equal(f.opened[0][1].to, 'a')
  assert.equal(f.approval.requests.length, 1, 'outbound text still requires the person’s approval')
  assert.match(f.approval.requests[0].reason, /Describe this one/)
  await f.show('a')
  assert.equal(await f.rt.sharedUploads.holds('a', f.ref.attachmentId.slice(7)), true)
  assert.equal(await f.rt.sharedUploads.holds('a', f.other.attachmentId.slice(7)), false)
})

for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
  test(`private forward text approval ${outcome} prevents delivery and image authorisation`, async t => {
    const f = await fixture(t)
    f.rt.chiefOf = () => 'outside'
    f.person('test-private-bot', f.ref)
    f.approval.request = async () => outcome
    await assert.rejects(f.call('test-private-bot', 'message_bot', { to: f.bots.a.name, message: 'Private words', images: [f.ref.name] }), /not done/)
    assert.equal(f.rows('a').length, 0)
    assert.equal(f.rows('outside').length, 0)
    assert.equal(f.books.size, 0)
  })
}

test('private recipient forces user audience even when reply_to asks for me', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  const args = { to: f.bots['test-private-bot'].name, message: 'Edit this picture', images: [f.ref.name], reply_to: 'me', request_id: 'private-edit' }
  assert.match(await f.call('a', 'message_bot', args), /answer the user in its own chat; nothing comes back/)
  assert.equal(f.rows('test-private-bot')[0].source.audience, 'user')
  assert.equal(f.opened.length, 0, 'no work is opened to route the private reply back')
  assert.equal(f.agentOf('test-private-bot').inbox.nextStep.length, 0)
  assert.equal(f.agentOf('test-private-bot').inbox.nextTurn.length, 1)
  // Both spellings describe the same effective request.
  assert.match(await f.call('a', 'message_bot', { ...args, reply_to: 'user' }), /answer the user in its own chat/)
  assert.equal(f.rows('test-private-bot').length, 1)
  let listener
  const delivered = []
  const turnHost = {
    ctx: { on: (name, fn) => { if (name === 'session/event') listener = fn } },
    state: { exchangeTurns: {}, questions: {} },
    isBotSession: () => true, roomOf: () => undefined,
    groupOwners: new Map(), chatOwners: new Map(),
    botOf: id => f.bots[id], selfOf: id => id, save: async () => {},
    deliver: async args => delivered.push(args), noteFailure() {}, warn() {}, switchJobs: () => [], userWrote() {},
  }
  turns(turnHost)
  let seq = 0
  const emit = (type, data) => listener({ id: 'test-private-bot' }, { type, seq: ++seq, data })
  emit('turn/start', { turn: 1 })
  emit('user/message', f.rows('test-private-bot')[0])
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'The private answer' }] } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(delivered, [], 'the real turn handler never routes the private answer back')
  await assert.rejects(f.call('a', 'message_bot', { to: args.to, message: 'No pictures' }), /private Bot/)
})

test('group and ordinary relay rows never grant a private Bot pictures', async t => {
  const f = await fixture(t)
  for (const source of [
    { kind: 'bot', form: 'relay', role: 'room', roomId: 'g', forwarded: { v: 1 }, senderSessionId: 'a' },
    { kind: 'bot', form: 'relay', role: 'request', senderSessionId: 'a' },
    { kind: 'user', handoff: true },
    { kind: 'channel' },
  ]) {
    f.append('test-private-bot', { source, content: [{ type: 'image', attachment: f.other }] })
  }
  const rows = f.rows('test-private-bot')
  assert.equal(await f.rt.sharedUploads.withPaths(rows, 'test-private-bot', 'native'), rows)
  assert.equal(await f.rt.sharedUploads.holds('test-private-bot', f.other.attachmentId.slice(7)), false)
  await assert.rejects(lstat(join(f.bots['test-private-bot'].workDir, '.automagik')), { code: 'ENOENT' })
  assert.match(await f.call('test-private-bot', 'generate_image', { image: f.other.name, prompt: 'edit this' }), /No picture the user attached in this chat matches that/)
})

for (const target of ['b', 'test-private-bot']) test(`an explicit edit request grants ${target} exactly the selected picture`, async t => {
  const f = await fixture(t)
  f.person('a', f.ref); f.person('a', f.other)
  await f.show('a')
  for (const ref of [f.ref, f.other]) {
    assert.equal(await f.rt.sharedUploads.holds(target, ref.attachmentId.slice(7)), false)
    await assert.rejects(f.guard(target, 'read', { file_path: f.storePath(ref) }), /not sent/)
  }
  const path = join(f.folder, '.automagik/bots/a/uploads', f.ref.attachmentId.slice(7), f.ref.name)
  assert.match(await f.call('a', 'message_bot', { to: f.bots[target].name, message: 'The person asked you to edit this picture.', images: [path] }), /with 1 picture/)
  const shown = await f.show(target)
  const own = join(f.bots[target].workDir ?? f.folder, '.automagik/bots', target, 'uploads')
  assert.ok(shown.at(-1).content.at(-1).text.includes(JSON.stringify(join(own, f.ref.attachmentId.slice(7), f.ref.name))))
  assert.equal(await f.rt.sharedUploads.holds(target, f.ref.attachmentId.slice(7)), true)
  assert.equal(await f.rt.sharedUploads.holds(target, f.other.attachmentId.slice(7)), false)
  await assert.rejects(lstat(join(own, f.other.attachmentId.slice(7))), { code: 'ENOENT' })
  await assert.rejects(f.guard(target, 'read', { file_path: f.storePath(f.other) }), /not sent/)
  assert.match(await f.call(target, 'generate_image', { image: f.ref.name, prompt: 'Make it blue' }), /^Edited the image/)
  assert.match(await f.call(target, 'generate_image', { image: f.other.name, prompt: 'Make it blue' }), /No picture the user attached in this chat matches that/)
  assert.equal(f.edits(), 1)
})

test('no Main Bot means no outgoing private delivery, grant or disk copy', async t => {
  const f = await fixture(t)
  f.person('test-private-bot', f.ref)
  await f.show('test-private-bot')
  await assert.rejects(f.call('test-private-bot', 'message_bot', { to: f.bots.a.name, message: 'Forward this one', images: [f.ref.name] }), /there is no chief of staff/)
  assert.equal(f.rows('a').length, 0)
  assert.equal(f.rows('outside').length, 0)
  assert.equal(await f.rt.sharedUploads.holds('a', f.ref.attachmentId.slice(7)), false)
  await assert.rejects(lstat(join(f.folder, '.automagik/bots/a')), { code: 'ENOENT' })
})

test('paths and copied files alone cannot authorise an edit or a forward', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  await f.show('a')
  // Even a disk copy made by the plugin is not a durable chat image block.
  const saved = await f.rt.sharedUploads.save(f.ref, { sessionId: 'b' })
  f.append('b', { source: { kind: 'user' }, content: [{ type: 'text', text: `Please edit ${saved.path}` }] })
  const input = createEditInput({ rt: f.rt, ctx: f.rt.ctx })
  await assert.rejects(input.resolve({ agent: f.agentOf('b') }, saved.path), /No picture the user attached in this chat matches that/)
  assert.match((await f.call('b', 'message_bot', { to: f.bots.outside.name, message: 'Edit this', images: [saved.path] })).text, /No picture the user attached in this chat matches that/)
  assert.equal(f.rows('outside').length, 0)
  assert.equal(f.edits(), 0)
})

test('a model switch keeps the earlier image only in its owning Bot’s parts', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  await f.show('a')
  const originalOwner = f.rt.botOfSession
  f.rt.botOfSession = id => id === 'new-model-part' ? f.bots.a : originalOwner(id)
  f.rt.partsOf = id => id === 'a' ? [{ sessionId: 'a' }, { sessionId: 'new-model-part' }] : [{ sessionId: id }]
  const tool = f.rt.teamTools.find(tool => tool.name === 'generate_image')
  assert.match(await tool.execute({ image: f.ref.name, prompt: 'Make it blue' }, { agent: f.agentOf('new-model-part'), callId: 'after-model-switch' }), /^Edited the image/)
  assert.match(await f.call('b', 'generate_image', { image: f.ref.name, prompt: 'Make it blue' }), /No picture the user attached in this chat matches that/)
  assert.equal(f.edits(), 1)
})

test('unselected or unresolvable pictures make an entire forward unsent', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  assert.match((await f.call('a', 'message_bot', { to: f.bots.b.name, message: 'Both pictures', images: [f.ref.name, f.other.name] })).text, /No picture the user attached in this chat matches that/)
  assert.equal(f.rows('b').length, 0)
  assert.equal(await f.rt.sharedUploads.holds('b', f.ref.attachmentId.slice(7)), false)
  await assert.rejects(lstat(join(f.folder, '.automagik/bots/b')), { code: 'ENOENT' })
})

test('saving, forwarding and refusing access never change permissions or read roots', async t => {
  const f = await fixture(t)
  f.bots.a.permission = 'read-only'
  f.bots.b.permission = 'read-only'
  f.rt.state.prefs.permission = 'read-only'
  const before = structuredClone({ bots: f.rt.state.bots, prefs: f.rt.state.prefs })
  const get = f.rt.ctx.get
  f.rt.ctx.get = name => {
    assert.ok(!['permissionPresets', 'sandboxPolicy', 'workingDirectory'].includes(name), 'upload access must not request a wider root or permission')
    return get(name)
  }
  f.person('a', f.ref)
  await f.show('a')
  await assert.rejects(f.guard('b', 'read', { file_path: f.storePath(f.ref) }), /not sent/)
  await f.call('a', 'message_bot', { to: f.bots.b.name, message: 'Describe this', images: [f.ref.name] })
  await f.show('b')
  assert.deepEqual({ bots: f.rt.state.bots, prefs: f.rt.state.prefs }, before)
})

test('forward selectors keep history ambiguity checks and accept sha256 without edit-type checks', async t => {
  const f = await fixture(t)
  f.person('a', f.ref)
  f.person('a', { ...f.other, name: f.ref.name, mediaType: 'image/gif' })
  const args = { to: f.bots.b.name, message: 'Describe the selected picture' }
  assert.match((await f.call('a', 'message_bot', { ...args, images: [f.ref.name] })).text, /More than one picture matches/)
  assert.equal(f.rows('b').length, 0)
  assert.match(await f.call('a', 'message_bot', { ...args, images: [f.other.attachmentId] }), /with 1 picture/)
  assert.deepEqual(f.rows('b').at(-1).content.filter(block => block.type === 'image').map(block => block.attachment.attachmentId), [f.other.attachmentId])
  assert.match(await f.call('b', 'generate_image', { image: f.other.attachmentId, prompt: 'Make it blue' }), /convert it to PNG or JPEG/)
  assert.equal(f.edits(), 0)
})

test('a child task’s upload and tool access belong to its owner Bot', async t => {
  const f = await fixture(t)
  const botOfSession = f.rt.botOfSession
  f.rt.botOfSession = id => id === 'test-subagent' ? f.bots.a : botOfSession(id)
  f.person('test-subagent', f.ref)
  const shown = await f.show('test-subagent')
  const path = join(f.folder, '.automagik/bots/a/uploads', f.ref.attachmentId.slice(7), f.ref.name)
  assert.ok(shown[0].content[1].text.includes(JSON.stringify(path)))
  assert.equal(await f.rt.sharedUploads.holds('a', f.ref.attachmentId.slice(7)), true)
  assert.equal(await f.rt.sharedUploads.holds('b', f.ref.attachmentId.slice(7)), false)
  assert.equal(await f.guard('test-subagent', 'read', { file_path: path }), 'ran')
  await assert.rejects(f.guard('b', 'read', { file_path: path }), /not sent to the test Bot b|another Bot's own folder/)
})

test('private senders retain unread request merging and each image forward has its own authority record', async t => {
  const f = await fixture(t)
  f.rt.chiefOf = () => 'outside'
  f.person('test-private-bot', f.ref); f.person('test-private-bot', f.other)
  let count = 0
  for (const ref of [f.ref, f.other]) {
    const args = { to: f.bots.a.name, message: 'Describe this picture', images: [ref.name], request_id: ref.name }
    count++
    assert.match(await f.call('test-private-bot', 'message_bot', args), new RegExp(`with ${count} picture`))
    const records = f.books.get('pair-a-test-private-bot').filter(row => row.event === 'picture-forward-authorised')
    assert.equal(records.length, count)
    assert.deepEqual(records.at(-1).images, [ref.attachmentId])
    assert.match(await f.call('test-private-bot', 'message_bot', args), new RegExp(`with ${count} picture`))
    assert.equal(f.books.get('pair-a-test-private-bot').filter(row => row.event === 'picture-forward-authorised').length, count)
  }
  assert.deepEqual(f.rows('a').at(-1).content.filter(block => block.type === 'image').map(block => block.attachment.attachmentId).sort(), [f.ref.attachmentId, f.other.attachmentId].sort())
  assert.equal(f.agentOf('a').inbox.nextStep.length, 1)
  assert.equal(f.rows('outside').length, 0)
})

for (const spelling of ['.automagik/bots/a', '.Automagik/Bots/a', '.AUTOMAGIK/BOTS/a']) {
  test(`guard ends Bot ids at shell punctuation and whitespace: ${spelling}`, async t => {
    const f = await fixture(t, { withTools: false })
    for (const command of [`cp -r ${spelling} /tmp/x`, `cp -r "${spelling}" /tmp/x`, `cat ${spelling}; true`, `cat ${spelling}|cat`, `cat ${spelling}\ntrue`]) {
      await assert.rejects(f.guard('b', 'bash', { command }), /not sent to the test Bot b|another Bot's own folder/)
      assert.equal(await f.guard('a', 'bash', { command }), 'ran')
    }
    // A longer id cannot be mistaken for the caller's id.
    // A name no Bot has is not a Bot folder: the guard ends the id exactly.
    for (const suffix of ['-other', '.other', '_other']) assert.equal(await f.guard('a', 'bash', { command: `cp -r ${spelling}${suffix} /tmp/x` }), 'ran')
  })
}

test('Bot ids fold like the file system off linux', async t => {
  const f = await fixture(t, { withTools: false })
  const candidate = join(f.folder, '.automagik', 'bots', 'Outside', 'uploads', 'notes.txt')
  // On linux the folder name is exact, so another case is not this Bot's folder.
  if (process.platform === 'linux') assert.equal(await f.guard('b', 'read', { file_path: candidate }), 'ran')
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    await assert.rejects(f.guard('b', 'read', { file_path: candidate }), /another Bot's own folder/)
    assert.equal(await f.guard('outside', 'read', { file_path: candidate }), 'ran')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

for (const kind of ['tool-result', 'channel', 'handoff']) {
  test(`own-history ${kind} stored files remain readable before and after prompt projection`, async t => {
    const f = await fixture(t, { withTools: false })
    const content = [{ type: 'image', offloaded: true, attachment: f.ref }]
    const row = kind === 'tool-result' ? { role: 'tool', content }
      : { role: 'user', source: kind === 'channel' ? { kind: 'channel' } : { kind: 'user', handoff: true }, content }
    f.rt.partsOf = id => id === 'a' ? [{ sessionId: 'earlier-a' }, { sessionId: 'a' }] : [{ sessionId: id }]
    f.rt.eventsBackwards = async function* (id) {
      if (id === 'earlier-a') yield kind === 'tool-result' ? { type: 'tool/result', data: { message: row } } : { type: 'user/message', data: row }
    }
    assert.equal(await f.guard('a', 'read_image', { file_path: f.storePath(f.ref) }), 'ran')
    await assert.rejects(f.guard('b', 'read_image', { file_path: f.storePath(f.ref) }), /not sent/)
    assert.equal(await f.rt.sharedUploads.holds('a', f.ref.attachmentId.slice(7)), false)
    const rows = [row]
    assert.equal(await f.rt.sharedUploads.withPaths(rows, 'a', 'native'), rows)
    f.rt.eventsBackwards = async function* () {}
    assert.equal(await f.guard('a', 'read', { file_path: f.storePath(f.ref) }), 'ran')
    await assert.rejects(f.guard('b', 'read', { file_path: f.storePath(f.ref) }), /not sent/)
    assert.equal(await f.rt.sharedUploads.holds('a', f.ref.attachmentId.slice(7)), false, 'reading history grants no copy or edit access')
  })
}

test('making an empty own hash directory cannot unlock another Bot’s stored or ACP picture', async t => {
  const f = await fixture(t, { withTools: false })
  f.person('a', f.ref)
  await f.show('a')
  const hex = f.ref.attachmentId.slice(7)
  await mkdir(join(f.folder, '.automagik/bots/b/uploads', hex), { recursive: true })
  for (const path of [f.storePath(f.ref), join(f.folder, '.Automagik/Uploads', hex, f.ref.name)]) {
    await assert.rejects(f.guard('b', 'read', { file_path: path }), /not sent/)
  }
})

for (const spelling of [
  '.automagik/bots//a', '.automagik//bots/a', '.automagik/./bots/./a',
  '.automagik//././bots///./a', '.automagik/bots/"a"', ".automagik/'bots'/'a'",
]) {
  test(`shell guard normalizes Bot path segments: ${spelling}`, async t => {
    const f = await fixture(t, { withTools: false })
    for (const command of [`cat ${spelling}/uploads/picture.png`, `cp -r ${spelling} /tmp/test-copy`]) {
      await assert.rejects(f.guard('b', 'bash', { command }), /not sent to the test Bot b|another Bot's own folder/)
      assert.equal(await f.guard('a', 'bash', { command }), 'ran')
    }
  })
}

test('shell text collapses parent segments under the bots root', async t => {
  const f = await fixture(t, { withTools: false })
  const command = 'cat .automagik/bots/learning/../outside/notes.txt'
  for (const name of ['bash', 'pwsh', 'terminal_open', 'terminal_send']) {
    await assert.rejects(f.guard('b', name, { command }), /another Bot's own folder/)
    assert.equal(await f.guard('outside', name, { command }), 'ran')
  }
})

test('a later parent segment cannot erase an earlier protected path', async t => {
  const f = await fixture(t, { withTools: false })
  f.person('a', f.ref)
  await f.show('a')
  const hex = f.ref.attachmentId.slice(7)
  for (const command of [
    'cat .automagik/bots/outside/draft.md /../../scratch/dump',
    'cat .automagik/bots/outside/cache/draft.md # /../../..',
    'cat .automagik/bots/outside/draft.md; echo /../../..',
  ]) await assert.rejects(f.guard('b', 'bash', { command }), /another Bot's own folder/)
  for (const command of [
    `cat .automagik/uploads/${hex}/picture.png # /../..`,
    `cat objects/${hex.slice(0, 2)}/${hex} # /..`,
  ]) {
    await assert.rejects(f.guard('b', 'bash', { command }), /not sent to the test Bot b/)
    assert.equal(await f.guard('a', 'bash', { command }), 'ran')
  }
})

test('a link outside the bots root into another Bot folder is refused', async t => {
  const f = await fixture(t, { withTools: false })
  const target = join(f.folder, '.automagik', 'bots', 'outside')
  await mkdir(target, { recursive: true })
  const link = join(f.folder, 'outside-shortcut')
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  const path = join(link, 'uploads', 'notes.txt')
  await assert.rejects(f.guard('b', 'read', { file_path: path }), /another Bot's own folder/)
  await assert.rejects(f.guard('b', 'grep', { path: link, pattern: 'notes' }), /another Bot's own folder/)
  assert.equal(await f.guard('outside', 'read', { file_path: path }), 'ran')
})

test('a relative glob pattern through a link outside the bots root is refused', async t => {
  const f = await fixture(t, { withTools: false })
  const working = join(f.folder, 'working')
  await mkdir(working)
  const target = join(f.folder, '.automagik', 'bots', 'outside')
  await mkdir(target, { recursive: true })
  const link = join(working, 'bot-folder-link')
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  const pattern = 'bot-folder-link/cache/*.md'
  await assert.rejects(f.guard('b', 'glob', { path: working, pattern }), /another Bot's own folder/)
  assert.equal(await f.guard('outside', 'glob', { path: working, pattern }), 'ran')
  // The pattern alone names the folder too; with no private Bot to close the whole walk,
  // the link's target is what refuses it.
  delete f.rt.state.bots['test-private-bot']
  await assert.rejects(f.guard('b', 'glob', { pattern: 'working/bot-folder-link/cache/*.md' }), /another Bot's own folder/)
  assert.equal(await f.guard('outside', 'glob', { pattern: 'working/bot-folder-link/cache/*.md' }), 'ran')
})

test('shell store guards match object ids in home-relative, quoted and cd-relative paths', async t => {
  const f = await fixture(t, { withTools: false })
  f.person('a', f.ref)
  const hex = f.ref.attachmentId.slice(7), prefix = hex.slice(0, 2)
  const commands = [
    `cat ~/test-store/objects/${prefix}/${hex}`,
    `cd ${join(f.folder, 'store')} && cat objects/${prefix}/${hex}`,
    `cat objects/${prefix}/"${hex}"`,
    `cat 'objects'/'${prefix}'/'${hex}'`,
    `cat objects//${prefix}//././${hex}`,
    `cat .automagik/uploads/"${hex}"/picture.png`,
  ]
  for (const command of commands) await assert.rejects(f.guard('b', 'bash', { command }), /not sent/)
  await f.show('a')
  for (const command of commands) assert.equal(await f.guard('a', 'bash', { command }), 'ran')
})

// A link the Bot can make outside the team folder can lead into another Bot's own folder.
// The shell path check resolves the words a command spells out from the folder it runs in;
// it is best effort, not a fence, and the rows below keep both its refusals and its misses
// tested. `link` points at another Bot's folder, `mine` at this Bot's own, and `shared` and
// `team` at shared folders.
async function shellLinks(t) {
  const f = await fixture(t, { withTools: false })
  const work = await mkdtemp(join(tmpdir(), 'upload-access-work-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  f.bots.b.workDir = work
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  const other = join(f.folder, '.automagik', 'bots', 'a', 'uploads')
  await mkdir(other, { recursive: true })
  await writeFile(join(other, 'notes.txt'), 'another Bot’s note')
  const own = join(f.folder, '.automagik', 'bots', 'b', 'uploads')
  await mkdir(own, { recursive: true })
  await writeFile(join(own, 'notes.txt'), 'this Bot’s note')
  const shared = join(f.folder, '.automagik', 'bots', 'workspace')
  await mkdir(shared, { recursive: true })
  await writeFile(join(shared, 'notes.txt'), 'a shared note')
  // A path with spaces in both a parent segment and the link itself.
  const spaced = join(work, 'dir with spaces')
  await mkdir(spaced)
  const spacedLink = join(spaced, 'link with spaces')
  await writeFile(join(f.folder, 'team-notes.txt'), 'a team note')
  await symlink(other, join(work, 'link'), kind)
  await symlink(other, join(work, 'link with spaces'), kind)
  await symlink(other, join(spaced, 'plain-link'), kind)
  await symlink(other, spacedLink, kind)
  await symlink(own, join(work, 'mine'), kind)
  await symlink(shared, join(work, 'shared'), kind)
  await symlink(f.folder, join(work, 'team'), kind)
  // Links inside the shared workspace and inside the caller's own folder.
  const workspaceLink = join(shared, 'workspace-link')
  const ownRoot = join(f.folder, '.automagik', 'bots', 'b')
  const ownLink = join(ownRoot, 'own-link')
  await symlink(other, workspaceLink, kind)
  await symlink(other, ownLink, kind)
  return { f, work, spaced, spacedLink, shared, ownRoot, workspaceLink, ownLink }
}

test("a shell path word through a link into another Bot's folder is refused as best effort", async t => {
  const { f, work } = await shellLinks(t)
  for (const name of ['bash', 'pwsh', 'terminal_open', 'terminal_send']) {
    for (const command of ['cat link/x', 'cp link/x y', 'ls link/', `cat ${join(work, 'link/x')}`]) {
      await assert.rejects(f.guard('b', name, { command }), /another Bot's own folder/, `${name}: ${command}`)
    }
  }
  // The refusal keeps the guard's folder words and says what this check is not.
  await assert.rejects(f.guard('b', 'bash', { command: 'cat link/x' }), error => {
    assert.match(error.message, /^That is another Bot's own folder, which the test Bot b does not open\./)
    assert.match(error.message, /best-effort path check, not a fence/)
    return true
  })
})

test('the shell path check leaves the own folder, shared folders and parent walks open', async t => {
  const { f } = await shellLinks(t)
  for (const command of [
    'cat mine/notes.txt', 'cat shared/notes.txt', 'cat team/team-notes.txt',
    'cat sub/../notes.txt', 'cat ./notes/../notes.txt', 'ls ../',
  ]) assert.equal(await f.guard('b', 'bash', { command }), 'ran', command)
  // The owner's own folder, and a path that walks out of it harmlessly, stay open.
  assert.equal(await f.guard('a', 'bash', { command: 'cat .automagik/bots/a/uploads/notes.txt' }), 'ran')
  assert.equal(await f.guard('b', 'bash', { command: 'cat .automagik/bots/b/uploads/notes.txt' }), 'ran')
})

test('the shell path check misses what it documents, and the rows say so', async t => {
  const { f, work } = await shellLinks(t)
  await writeFile(join(work, 'open-link.sh'), 'cat link/x\n')
  // Known limits: the shell builds or expands these paths, the command changes folder
  // before it reads, or a script opens them on its own. Asserted so the limit is tested
  // rather than accidental, and so no change here starts claiming to be a fence.
  for (const command of [
    'cat "$LINK/x"',
    'cat "$(printf \'link/x\')"',
    'cd link && cat x',
    'cat link/*',
    'sh ./open-link.sh',
  ]) assert.equal(await f.guard('b', 'bash', { command }), 'ran', command)
})


test('quoted and escaped shell paths, paths with spaces and flag values are refused', async t => {
  const { f, spaced } = await shellLinks(t)
  const spacedTarget = join(spaced, 'link with spaces')
  const commands = [
    'cat "link/x"', "cat 'link/x'",
    'cat "link with spaces/x"', "cat 'link with spaces/x'",
    'cat "dir with spaces/plain-link/x"', "cat 'dir with spaces/plain-link/x'",
    'cat "dir with spaces/link with spaces/x"', "cat 'dir with spaces/link with spaces/x'",
    'cat "dir with spaces/link with spaces/file with spaces.txt"',
    'ls "link with spaces/"', 'ls "dir with spaces/link with spaces/"',
    'cat dir\\ with\\ spaces/link\\ with\\ spaces/x',
    `cat "${join(spacedTarget, 'x')}"`,
    'git --file=link/x', 'git --file="link with spaces/x"',
    'git --file="dir with spaces/link with spaces/x"',
    `git --file="${join(spacedTarget, 'x')}"`,
  ]
  for (const command of commands) {
    await assert.rejects(f.guard('b', 'bash', { command }), /another Bot's own folder/, command)
  }
})

test("a link inside the shared workspace or the caller's own folder is refused", async t => {
  const { f, workspaceLink, ownRoot, ownLink } = await shellLinks(t)
  for (const command of [`cat ${join(workspaceLink, 'x')}`, `cat ${join(ownLink, 'x')}`]) {
    await assert.rejects(f.guard('b', 'bash', { command }), /another Bot's own folder/, command)
  }
  // Relative to a command's own working folder inside each place.
  for (const [folder, link] of [[dirname(workspaceLink), workspaceLink], [ownRoot, ownLink]]) {
    f.bots.b.workDir = folder
    for (const command of [`cat ${basename(link)}/x`, `ls ${basename(link)}/`]) {
      await assert.rejects(f.guard('b', 'bash', { command }), /another Bot's own folder/, command)
    }
  }
})

test('a shell path word relative to the folder the command runs in is refused', async t => {
  const { f, work } = await shellLinks(t)
  const sub = join(work, 'sub')
  await mkdir(sub)
  f.bots.b.workDir = sub
  for (const command of ['cat ../link/x', 'ls ../link/', 'cat "../link/x"']) {
    await assert.rejects(f.guard('b', 'bash', { command }), /another Bot's own folder/, command)
  }
})
