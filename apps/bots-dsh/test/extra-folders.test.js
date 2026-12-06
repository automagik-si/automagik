import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { ESCALATION, MAX_EXTRA_DIRS } from '../src/host/extra-folders.js'
import { fakeContext } from './fake-ctx.js'

function start(t, { mode = 'workspace-write', bots = {}, rooms = {}, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'extra-folders-'))
  const reposRoot = mkdtempSync(join(tmpdir(), 'extra-repos-'))
  const privRoot = mkdtempSync(join(tmpdir(), 'extra-priv-'))
  const workspace = join(reposRoot, 'team')
  mkdirSync(workspace, { recursive: true })
  const folders = Array.from({ length: 10 }, (_, idx) => {
    const dir = join(reposRoot, `repo-${idx}`)
    mkdirSync(dir, { recursive: true })
    return realpathSync(dir)
  })
  const privateDir = join(privRoot, 'private-vault')
  mkdirSync(privateDir, { recursive: true })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['lead'],
    workspaceId: 'w1',
    bots: {
      lead: { id: 'lead', sessionId: 'lead', name: 'Lead', role: 'Lead', instructions: '', createdAt: 1 },
      worker: { id: 'worker', sessionId: 'worker', name: 'Worker', role: 'Worker', instructions: '', createdAt: 2 },
      secret: { id: 'secret', sessionId: 'secret', name: 'Private', role: 'Secret', instructions: '', private: true, workDir: realpathSync(privateDir), createdAt: 3 },
      ...bots,
    },
    rooms: {
      room: { id: 'room', name: 'Squad', members: ['lead', 'worker'], admin: 'lead', mode: 'everyone', sessions: { lead: 'room-lead', worker: 'room-worker' }, seq: 0, log: [] },
      ...rooms,
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let created = 0
  const ctx = fakeContext({
    services: {
      secretSources: {},
      sandboxPolicy: { resolve: () => ({ mode, workspaceRoot: workspace }) },
      fs: {
        resolve: async (target, { cwd }) => resolve(cwd ?? workspace, target),
        processPath: p => resolve(p),
        processPathFromHostPath: p => resolve(p),
      },
      ...services,
    },
  })
  Object.assign(ctx, {
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workspace }),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s-${++created}` }),
      resolveAgent: async id => ({ agent: { id, session: { id, header: { cwd: workspace }, requestHeader: () => ({ config: {} }) }, inbox: { nextStep: [], nextTurn: [] } } }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home, memory: false, browser: false, updateCheck: false, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    rmSync(reposRoot, { recursive: true, force: true, maxRetries: 5 })
    rmSync(privRoot, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, ctx, home, workspace, folders, privateDir: realpathSync(privateDir) }
}

test('extraDirs enforces the 8-folder cap on create and update', async (t) => {
  const { rt, folders } = start(t)
  await rt.load()
  assert.equal(MAX_EXTRA_DIRS, 8)

  const eight = folders.slice(0, 8)
  const nine = folders.slice(0, 9)

  await assert.rejects(() => rt.cleanExtraDirs(nine), /at most 8 extra folders/)

  const created = await rt.createBot({ name: 'Multi', role: 'Multi', instructions: 'Hi', pickModel: true, extraDirs: eight })
  assert.deepEqual(created.extraDirs, eight)

  await assert.rejects(() => rt.updateBot(created.id, { extraDirs: nine }), /at most 8 extra folders/)
  await assert.rejects(() => rt.updateRoom('room', { extraDirs: nine }), /at most 8 extra folders/)
})

test('extraDirs blocks private-Bot overlap and guarded team folders cleanly', async (t) => {
  const { rt, home, privateDir } = start(t)
  await rt.load()

  const nestedPrivate = join(privateDir, 'nested')
  mkdirSync(nestedPrivate, { recursive: true })
  await assert.rejects(
    () => rt.createBot({ name: 'Intruder', role: 'Dev', instructions: 'Hi', pickModel: true, extraDirs: [nestedPrivate] }),
    /private Bot/,
  )
  await assert.rejects(
    () => rt.updateBot('worker', { extraDirs: [privateDir] }),
    /private Bot/,
  )
  await assert.rejects(
    () => rt.updateRoom('room', { extraDirs: [privateDir] }),
    /private Bot/,
  )

  await assert.rejects(
    () => rt.cleanExtraDirs([dirname(home) === home ? home : resolve('/')]),
    /root|home|DeepSeek Harness data/i,
  )
  await assert.rejects(
    () => rt.cleanExtraDirs([homedir()]),
    /root|home/i,
  )
  await assert.rejects(
    () => rt.cleanExtraDirs([home]),
    /DeepSeek Harness data/i,
  )
})

test('deleted private Bot preserves extraDirs protection until archive release', async (t) => {
  const { rt, folders } = start(t)
  await rt.load()
  const privOwnDir = folders[6]
  const privExtraDir = folders[7]

  const privBot = await rt.createBot({
    name: 'VaultExtra',
    role: 'Vault',
    instructions: 'Keep secrets.',
    pickModel: true,
    workDir: privOwnDir,
    extraDirs: [privExtraDir],
  })
  await rt.updateBot(privBot.id, { private: true })
  await rt.deleteBot(privBot.id)

  const archive = rt.state.privateArchives.find(entry => entry.id === privBot.id)
  assert.ok(archive)
  assert.deepEqual(archive.extraDirs, [privExtraDir])
  assert.equal((await rt.privatePathOwner(join(privExtraDir, 'vault-notes.txt'), { self: 'worker' }))?.id, privBot.id)
  await assert.rejects(
    () => rt.createBot({ name: 'Intruder', role: 'Dev', instructions: 'Hi', pickModel: true, extraDirs: [privExtraDir] }),
    /private Bot/,
  )
  await assert.rejects(
    () => rt.updateBot('worker', { extraDirs: [privExtraDir] }),
    /private Bot/,
  )

  await rt.releaseArchive(privBot.id)
  assert.equal(await rt.privatePathOwner(join(privExtraDir, 'vault-notes.txt'), { self: 'worker' }), undefined)
  const updated = await rt.updateBot('worker', { extraDirs: [privExtraDir] })
  assert.deepEqual(updated.extraDirs, [privExtraDir])
})

test('extraDirs auto-approves workspace-write file escalations only inside authorized folders', async (t) => {
  const { rt, ctx, workspace, folders, privateDir } = start(t)
  await rt.load()
  const authorized = folders[0]
  const outside = folders[1]
  await rt.updateBot('worker', { extraDirs: [authorized] })

  const toolsExec = async (sessionId, filePath, sandboxPermissions = 'danger-full-access') => {
    const agent = { id: sessionId, session: { id: sessionId, header: { cwd: workspace } } }
    let verdict = 'prompt-user'
    const exec = {
      agent,
      name: 'write',
      callId: `call-${Math.random()}`,
      arguments: { file_path: filePath, sandbox_permissions: sandboxPermissions },
    }
    const execListeners = ctx.listeners.get('tools/execute') ?? []
    const extraListener = execListeners.find(fn => String(fn).includes('escalating'))
    await extraListener(exec, async () => {
      const approvalListeners = ctx.listeners.get('approval/request') ?? []
      const reason = `${ESCALATION} write outside workspace`
      const request = { agent, callId: exec.callId, reason }
      let idx = 0
      const next = async () => {
        const fn = approvalListeners[idx++]
        if (!fn) return verdict
        return fn(request, next)
      }
      verdict = await next()
      return verdict
    })
    return verdict
  }

  assert.equal(await toolsExec('worker', join(authorized, 'notes.md')), 'allowed-once')
  assert.equal(await toolsExec('worker', join(outside, 'other.md')), 'prompt-user')
  assert.equal(await toolsExec('worker', join(privateDir, 'secret.txt')), 'prompt-user')

  // N5: covered() rejects root or homedir if present in bot.extraDirs.
  const { homedir } = await import('node:os')
  rt.botOf('worker').extraDirs = [homedir(), '/']
  assert.equal(await toolsExec('worker', join(homedir(), '.bashrc')), 'prompt-user')
  assert.equal(await toolsExec('worker', '/etc/hosts'), 'prompt-user')
})

test('extraDirs propagates verified extraDirs, session.header.extraDirs on pre-step, and prompt text accurately', async (t) => {
  const extDir = mkdtempSync(join(tmpdir(), 'extra-cli-'))
  mkdirSync(join(extDir, 'a'), { recursive: true })
  mkdirSync(join(extDir, 'b'), { recursive: true })
  const dirA = realpathSync(join(extDir, 'a'))
  const dirB = realpathSync(join(extDir, 'b'))
  t.after(() => rmSync(extDir, { recursive: true, force: true, maxRetries: 5 }))
  let identityProvider
  const { rt, ctx, workspace, privateDir } = start(t, {
    services: {
      acpAgents: { botIdentity: fn => { identityProvider = fn; return () => {} } },
    },
    bots: {
      agyBot: { id: 'agyBot', sessionId: 'agyBot', name: 'AgyBot', model: 'acp-antigravity/default', extraDirs: [dirA, dirB], createdAt: 4 },
      claudeBot: { id: 'claudeBot', sessionId: 'claudeBot', name: 'ClaudeBot', model: 'acp-claude/sonnet', extraDirs: [dirA, dirB], createdAt: 5 },
      codexBot: { id: 'codexBot', sessionId: 'codexBot', name: 'CodexBot', model: 'acp-codex/gpt-5', extraDirs: [dirA], createdAt: 6 },
    },
  })
  await rt.load()

  assert.deepEqual(await rt.verifiedExtraDirsOfSession('agyBot'), [dirA, dirB])
  assert.deepEqual(await rt.verifiedExtraDirsOfSession('codexBot'), [dirA])
  assert.deepEqual(rt.extraDirsOfSession('agyBot'), [dirA, dirB])
  assert.deepEqual(identityProvider('agyBot')?.extraDirs, [dirA, dirB])

  // Prompt text only claims --add-dir for adapters that actually pass it (acp-antigravity).
  const section = ctx.sections.get('bot-extra-folders')
  assert.match(section.text({ agent: { id: 'agyBot' } }), /--add-dir/)
  assert.doesNotMatch(section.text({ agent: { id: 'claudeBot' } }), /--add-dir/)
  assert.doesNotMatch(section.text({ agent: { id: 'codexBot' } }), /--add-dir/)

  // agent/pre-step propagates verified extraDirs onto a frozen session.header (consumed by acp-dsh).
  const preStepListeners = ctx.listeners.get('agent/pre-step') ?? []
  const runPreStep = async (session) => {
    let idx = 0
    const payload = { agent: { id: session.id, session }, messages: [], signal: new AbortController().signal }
    const next = async () => {
      const fn = preStepListeners[idx++]
      if (!fn) return { kind: 'enter', messages: payload.messages }
      return fn(payload, next)
    }
    return next()
  }
  const session = { id: 'agyBot', header: Object.freeze({ version: 1, id: 'agyBot', cwd: workspace, isSeeded: false }) }
  await runPreStep(session)
  assert.deepEqual(session.header.extraDirs, [dirA, dirB])
  assert.equal(Object.isFrozen(session.header), true)

  // A folder swapped into a symlink to a private Bot's folder must never be passed to verifiedExtraDirsOfSession or session.header.extraDirs.
  const privLink = join(extDir, 'priv-link')
  symlinkSync(privateDir, privLink, 'dir')
  rt.botOf('agyBot').extraDirs = [dirA, privLink]
  assert.deepEqual(await rt.verifiedExtraDirsOfSession('agyBot'), [dirA])
  await runPreStep(session)
  assert.deepEqual(session.header.extraDirs, [dirA])

  // Clearing extraDirs removes session.header.extraDirs on the next step.
  delete rt.botOf('agyBot').extraDirs
  await runPreStep(session)
  assert.equal(session.header.extraDirs, undefined)
})
