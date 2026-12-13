import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture, identity } from './caller-fixture.js'

const tool = (rt, name) => rt.teamTools.find(entry => entry.name === name)
const execFor = (id, extra = {}) => ({ agent: { id, session: { id }, ...extra.agent }, ...extra })

function multiMainSeed() {
  return team => Object.assign(team, {
    version: 4,
    stateActivations: ['w1-registry-pin-v1'],
    mainBotIds: ['a', 'b'],
    bots: {
      a: { id: 'a', name: 'Alpha', role: 'Lead', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Beta', role: 'Ops', sessionId: 'b', createdAt: 2, roles: [{ id: 'orchestrator', version: '1.0.0', source: 'registry', attachedAt: '2026-11-29T00:00:00Z', grants: [] }] },
      c: { id: 'c', name: 'Gamma', role: 'Dev', sessionId: 'c', createdAt: 3 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Hidden', named: true, members: ['a', 'c'], admin: 'a', mode: 'all', seq: 0, log: [] },
      r2: { id: 'r2', name: 'Shared', named: true, members: ['a', 'b', 'c'], admin: 'b', mode: 'all', seq: 0, log: [] },
    },
  })
}

test('chief-only tools refuse non-chief and former Main Bots while chief succeeds', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt } = f
  assert.equal(rt.chiefOf(), 'a')
  assert.equal(rt.isChief('a'), true)
  assert.equal(rt.isChief('b'), false)

  // Former Main Bot (b) and ordinary Bot (c) cannot create, update-other, propose-other, delete, or stop.
  for (const actor of ['b', 'c']) {
    assert.match(await tool(rt, 'create_bot').execute({ name: 'New', role: 'Dev', instructions: 'Work' }, execFor(actor)), /chief of staff/)
    assert.match(await tool(rt, 'update_bot').execute({ bot: 'Alpha', name: 'Renamed' }, execFor(actor)), /chief of staff/)
    assert.match(await tool(rt, 'update_bot').execute({ section: '' }, execFor(actor)), /chief of staff/)
    assert.match(await tool(rt, 'propose_bot_change').execute({ bot: 'Alpha', name: 'Renamed' }, execFor(actor)), /chief of staff/)
    await assert.rejects(tool(rt, 'delete_bot').execute({ bot: 'Gamma' }, execFor(actor)), /chief of staff/)
    await assert.rejects(tool(rt, 'stop_bot').execute({ bot: 'Alpha', reason: 'halt' }, execFor(actor)), /chief of staff/)
  }

  // list_bots tags the chief of staff and enforces visibleRooms.
  const chiefList = await tool(rt, 'list_bots').execute({}, execFor('a'))
  assert.match(chiefList, /Alpha \(.*chief of staff/)
  assert.doesNotMatch(chiefList, /Beta \(.*chief of staff/)
  assert.match(chiefList, /"Hidden"/)
  assert.match(chiefList, /"Shared"/)

  const formerList = await tool(rt, 'list_bots').execute({}, execFor('b'))
  assert.doesNotMatch(formerList, /"Hidden"/)
  assert.match(formerList, /"Shared"/)

  // Non-member group refusal includes chief hint.
  const unseen = await tool(rt, 'post_to_group').execute({ group: 'Hidden', message: 'ping' }, execFor('b'))
  assert.match(unseen, /Only the chief of staff can reach groups it is not in/)

  // Chief succeeds on create_bot, update_bot-of-another, and delete_bot, and cannot delete self.
  const created = await tool(rt, 'create_bot').execute({ name: 'Scout', role: 'Scan', instructions: 'Check repos' }, execFor('a'))
  assert.match(created, /^Created Scout/)
  assert.equal(await tool(rt, 'update_bot').execute({ bot: 'Scout', role: 'Find' }, execFor('a')), 'Updated Scout.')
  await assert.rejects(tool(rt, 'delete_bot').execute({ bot: 'Alpha' }, execFor('a')), /cannot delete yourself/)
  assert.match(await tool(rt, 'delete_bot').execute({ bot: 'Scout' }, execFor('a')), /^Deleted Scout/)
})

test('create_group is open to any Bot and update_group enforces chief vs responsible member boundaries', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt } = f

  // Ordinary Bot c creates a group and becomes its responsible member, but cannot pass section.
  assert.match(await tool(rt, 'create_group').execute({ name: 'BadSec', members: ['Beta'], section: 'Ops' }, execFor('c')), /chief of staff can place group chats in sidebar sections/)
  const created = await tool(rt, 'create_group').execute({ name: 'Build', members: ['Beta'] }, execFor('c'))
  assert.match(created, /Created group "Build"/)
  assert.match(created, /You are the responsible member/)
  const room = Object.values(rt.state.rooms).find(r => r.name === 'Build')
  assert.equal(room.admin, 'c')

  // Former Main Bot b (ordinary member of Build) cannot update Build.
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', notice: 'nope' }, execFor('b')), /chief of staff or the responsible member/)

  // Responsible member c can rename/notice, but cannot set folder, move section, clear admin, or leave without handoff.
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', notice: 'Keep it green' }, execFor('c')), /Updated "Build"/)
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', work_dir: '/tmp' }, execFor('c')), /Only the chief of staff can set the folder/)
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', section: '' }, execFor('c')), /Only the chief of staff can move/)
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', admin: 'none' }, execFor('c')), /Hand the responsible member role/)
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', remove_members: ['Gamma'] }, execFor('c')), /Hand the responsible member role/)

  // Chief a can clear admin and update any group.
  assert.match(await tool(rt, 'update_group').execute({ group: 'Build', admin: 'none' }, execFor('a')), /Updated "Build"/)
  assert.equal(rt.roomOf(room.id).admin, null)
})

test('responsible-member delete_group requires live confirmed owner decision and guards stale/busy/ordinary cases', async t => {
  let decision = async () => 'rejected'
  let policy = 'ask'
  const requests = []
  const approval = {
    config: { get policy() { return policy } },
    async request(req) {
      requests.push(req)
      return await decision(req)
    },
  }
  const f = fixture(t, {
    seed: multiMainSeed(),
    beforeLoad(rt) {
      const get = rt.ctx.get
      rt.ctx.get = name => name === 'approval' ? approval : get(name)
    },
  })
  await f.start()
  const { rt } = f
  const execB = execFor('b', { name: 'delete_group', callId: 'call-1' })

  // 1. Ordinary member c cannot delete Shared (b is responsible member).
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execFor('c')), /Only the chief of staff or the responsible member/)
  assert.ok(rt.roomOf('r2'))
  assert.equal(requests.length, 0)

  // 2. Policy 'never' or undefined refuses without deleting.
  for (const blockedPolicy of ['never', undefined]) {
    policy = blockedPolicy
    assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /requires owner confirmation/)
    assert.ok(rt.roomOf('r2'))
    assert.equal(requests.length, 0)
  }
  policy = 'ask'

  // 2b. Pre-positions uncommitted state refuses responsible-member deletion.
  rt.state.positions = 0
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /Only the chief of staff or the responsible member/)
  assert.equal(requests.length, 0)
  rt.state.positions = 1

  // 3. Owner decline leaves group intact.
  decision = async () => 'rejected'
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /declined/)
  assert.ok(rt.roomOf('r2'))
  assert.equal(requests.length, 1)
  assert.match(requests[0].reason, /Shared/)
  assert.match(requests[0].reason, /r2/)

  // 4. Stale confirmation: admin transferred to c, or group renamed while waiting -> leaves group intact.
  decision = async () => {
    rt.state.rooms.r2.admin = 'c'
    return 'allowed-once'
  }
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /authority or "Shared" changed/)
  assert.ok(rt.roomOf('r2'))
  rt.state.rooms.r2.admin = 'b'

  decision = async () => {
    rt.state.rooms.r2.name = 'Renamed'
    return 'allowed-once'
  }
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /authority or "Shared" changed/)
  assert.ok(rt.roomOf('r2'))
  rt.state.rooms.r2.name = 'Shared'

  // 4b. Authority lost during async schedule revocation inside deleteRoomHeld aborts deletion.
  rt.state.rooms.r2.sessions = { b: 'sb' }
  const origRevoke = rt.revokeNewSchedules
  let revokeOnce = true
  rt.revokeNewSchedules = async () => {
    if (revokeOnce) {
      revokeOnce = false
      rt.state.rooms.r2.admin = 'c'
    }
  }
  decision = async () => 'allowed-once'
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /authority or "Shared" changed/)
  assert.ok(rt.roomOf('r2'))
  rt.revokeNewSchedules = origRevoke
  rt.state.rooms.r2.admin = 'b'
  rt.state.rooms.r2.sessions = {}

  // 5. Active round started while waiting -> leaves group intact.
  const origBusy = rt.roomBusy
  let busy = false
  rt.roomBusy = id => id === 'r2' ? busy : origBusy(id)
  decision = async () => {
    busy = true
    return 'allowed-once'
  }
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /middle of a round/)
  assert.ok(rt.roomOf('r2'))
  busy = false

  // 6. Live confirmed decision deletes the group.
  decision = async () => 'allowed-once'
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Shared' }, execB), /^Deleted "Shared"/)
  assert.equal(rt.roomOf('r2'), undefined)

  // 7. Chief starting delete_group cannot fall back to unconfirmed responsible-member deletion if demoted mid-delete.
  rt.state.rooms.r1.sessions = { a: 'sa', c: 'sc' }
  const origChiefRevoke = rt.revokeNewSchedules
  let revokedSessions = 0
  rt.revokeNewSchedules = async () => {
    revokedSessions += 1
    if (revokedSessions === 1) await rt.setChief('b')
  }
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Hidden' }, execFor('a')), /authority or "Hidden" changed/)
  assert.equal(revokedSessions, 1, 'must stop before pausing later members schedules')
  assert.ok(rt.roomOf('r1'))
  rt.revokeNewSchedules = origChiefRevoke
  rt.state.rooms.r1.sessions = {}
  await rt.setChief('a')

  // 8. Chief deletes Hidden directly without confirmation.
  const beforeCalls = requests.length
  assert.match(await tool(rt, 'delete_group').execute({ group: 'Hidden' }, execFor('a')), /^Deleted "Hidden"/)
  assert.equal(rt.roomOf('r1'), undefined)
  assert.equal(requests.length, beforeCalls)
})

test('roster boundaries refuse former Main Bots directly and after chief handoff during async folder approval', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt } = f
  assert.equal(rt.isMain('b'), true)
  assert.equal(rt.isChief('b'), false)

  // Direct roster calls refuse former Main Bot b.
  await assert.rejects(rt.createBot({ name: 'Direct', role: 'Dev', instructions: 'Hi', createdBy: 'b' }), /chief of staff can create Bots/)
  await assert.rejects(rt.updateBot('c', { role: 'New' }, 'b'), /chief of staff can change another Bot/)
  await assert.rejects(rt.updateBot('b', { section: '' }, 'b'), /chief of staff can move/)
  await assert.rejects(rt.updateRoom('r1', { notice: 'nope' }, 'b'), /chief of staff, or the responsible member/)

  // Chief a hands off to b while approveFolder is awaiting -> create_bot, update_bot, and update_group all refuse.
  const workDir = mkdtempSync(join(tmpdir(), 'chief-work-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const origApprove = rt.approveFolder
  rt.approveFolder = async () => {
    if (rt.chiefOf() === 'a') await rt.setChief('b')
  }
  try {
    assert.match(
      await tool(rt, 'create_bot').execute({ name: 'Raced', role: 'Dev', instructions: 'Work', work_dir: workDir }, execFor('a')),
      /chief of staff can create Bots/,
    )
    assert.equal(Object.values(rt.state.bots).some(bot => bot.name === 'Raced'), false)

    await rt.setChief('a')
    assert.match(
      await tool(rt, 'update_bot').execute({ bot: 'Gamma', role: 'Hijacked', work_dir: workDir }, execFor('a')),
      /chief of staff can change another Bot/,
    )
    assert.equal(rt.botOf('c').role, 'Dev')

    await rt.setChief('a')
    assert.match(
      await tool(rt, 'update_group').execute({ group: 'Hidden', work_dir: workDir }, execFor('a')),
      /chief of staff can set the folder/,
    )
    assert.equal(rt.roomOf('r1').workDir, undefined)
  } finally { rt.approveFolder = origApprove }
})

test('workspace admin cannot see or answer a pending delete_group approval', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt, ctx } = f
  const req = {
    agent: { id: 'b', session: { id: 'b' } },
    toolName: 'delete_group',
    reason: 'Beta wants to delete Shared',
  }
  const chain = ctx.listeners.get('approval/request') ?? []
  const runChain = index => index < chain.length ? chain[index](req, () => runChain(index + 1)) : new Promise(() => {})
  const pendingPromise = runChain(0)
  const ownerRows = rt.approvalsView({ ownerOnly: true })
  assert.equal(ownerRows.length, 1)
  const approvalId = ownerRows[0].id
  assert.equal(rt.approvalsView({ ownerOnly: false }).some(row => row.id === approvalId), false)

  // Gated workspace admin and paired IM clients cannot answer delete_group approvals.
  const adminHeaders = { 'x-automagik-principal': Buffer.from(JSON.stringify({ ...identity, roles: ['admin'] })).toString('base64url') }
  const adminWho = await f.call('whoami', {}, { headers: adminHeaders })
  const adminAnswer = await f.call('approval-answer', { id: approvalId, choice: 'allow' }, { headers: adminHeaders, viewer: adminWho.value.viewer.id })
  assert.equal(adminAnswer.ok, false)
  assert.match(adminAnswer.error.message, /Only the owner can confirm deleting a group chat/)
  assert.throws(() => rt.answerApproval(approvalId, 'allow', 'im'), { code: 'bot/local-approval' })

  // Owner settles the approval cleanly.
  const ownerHeaders = { 'x-automagik-principal': Buffer.from(JSON.stringify({ ...identity, roles: ['owner'] })).toString('base64url') }
  const ownerWho = await f.call('whoami', {}, { headers: ownerHeaders })
  const adminState = await f.call('state', {}, { headers: adminHeaders, viewer: adminWho.value.viewer.id })
  const ownerState = await f.call('state', {}, { headers: ownerHeaders, viewer: ownerWho.value.viewer.id })
  assert.equal(adminState.ok, true)
  assert.equal(ownerState.ok, true)
  assert.equal(adminState.value.work.approvals.some(row => row.id === approvalId), false)
  assert.equal(adminState.value.inbox.items.some(item => item.kind === 'approval' && item.requestId === approvalId), false)
  assert.equal(ownerState.value.work.approvals.some(row => row.id === approvalId), true)
  assert.equal(ownerState.value.inbox.items.some(item => item.kind === 'approval' && item.requestId === approvalId), true)

  const ownerAnswer = await f.call('approval-answer', { id: approvalId, choice: 'allow' }, { headers: ownerHeaders, viewer: ownerWho.value.viewer.id })
  assert.equal(ownerAnswer.ok, true)
  assert.equal(await pendingPromise, 'allowed-once')
})

test('updateBot refuses model switches when chief authority is lost before or during model apply', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt, ctx } = f
  ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }]
  const gamma = rt.botOf('c')
  const blocked = { kind: 'key', message: 'missing key' }
  gamma.model = 'deepseek/v3'
  gamma.appliedModel = 'deepseek/v3'
  gamma.effort = 'medium'
  gamma.appliedEffort = 'medium'
  gamma.blocked = blocked

  const savedModels = []
  const origSave = rt.save
  rt.save = async (...args) => {
    savedModels.push(gamma.model)
    return origSave(...args)
  }
  const selectedRoutes = []
  const origSelect = ctx.sessionController.selectModel
  t.after(() => {
    rt.save = origSave
    ctx.sessionController.selectModel = origSelect
  })

  // Case 1: chief hands off during model access validation -> selectModel never runs, blocked stays.
  const origAssertAccess = rt.assertModelAccess
  rt.assertModelAccess = async (...args) => {
    const access = await origAssertAccess(...args)
    await rt.setChief('b')
    return access
  }
  ctx.sessionController.selectModel = async (opts) => {
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    return origSelect.call(ctx.sessionController, opts)
  }
  try {
    await assert.rejects(
      rt.updateBot('c', { model: 'deepseek/v4', effort: null }, 'a'),
      /chief of staff can change another Bot/,
    )
    assert.deepEqual(selectedRoutes, [])
    assert.equal(savedModels.includes('deepseek/v4'), false)
    assert.equal(gamma.model, 'deepseek/v3')
    assert.equal(gamma.effort, 'medium')
    assert.deepEqual(gamma.blocked, blocked)
  } finally {
    rt.assertModelAccess = origAssertAccess
  }

  // Case 2: chief hands off inside real applyModel BEFORE selectModel runs -> selectModel never runs, blocked stays.
  await rt.setChief('a')
  selectedRoutes.length = 0
  savedModels.length = 0
  const alpha = rt.botOf('a')
  alpha.model = 'deepseek/v4'
  let releaseQueue
  let alphaInSelect
  const queueGate = new Promise((resolve) => { releaseQueue = resolve })
  const alphaStarted = new Promise((resolve) => { alphaInSelect = resolve })
  ctx.sessionController.selectModel = async (opts) => {
    if (opts.sessionId === 'a') {
      alphaInSelect()
      await queueGate
      return origSelect.call(ctx.sessionController, opts)
    }
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    return origSelect.call(ctx.sessionController, opts)
  }
  const first = rt.applyModel(alpha, { force: true })
  await alphaStarted
  const second = assert.rejects(
    rt.updateBot('c', { model: 'deepseek/v4', effort: null }, 'a'),
    /chief of staff can change another Bot/,
  )
  // Wait for updateBot to enqueue its selectSessionModel behind alpha's in-flight selection.
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  await rt.setChief('b')
  releaseQueue()
  await first
  await second
  assert.deepEqual(selectedRoutes, [])
  assert.equal(savedModels.includes('deepseek/v4'), false)
  assert.equal(gamma.model, 'deepseek/v3')
  assert.equal(gamma.effort, 'medium')
  assert.deepEqual(gamma.blocked, blocked)

  // Case 3: chief hands off DURING real selectModel -> never persists new model, rolls session & blocked back.
  await rt.setChief('a')
  selectedRoutes.length = 0
  savedModels.length = 0
  ctx.sessionController.selectModel = async (opts) => {
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    if (opts.sessionId === 'c' && rt.chiefOf() === 'a') await rt.setChief('b')
    return origSelect.call(ctx.sessionController, opts)
  }
  await assert.rejects(
    rt.updateBot('c', { model: 'deepseek/v4', effort: null }, 'a'),
    /chief of staff can change another Bot/,
  )
  assert.equal(savedModels.includes('deepseek/v4'), false)
  assert.equal(f.saved().bots.c.model, 'deepseek/v3')
  assert.deepEqual(selectedRoutes, ['deepseek/v4', 'deepseek/v3'])
  assert.equal(gamma.model, 'deepseek/v3')
  assert.equal(gamma.appliedModel, 'deepseek/v3')
  assert.equal(gamma.effort, 'medium')
  assert.deepEqual(gamma.blocked, blocked)

  // Case 4: queued save behind an in-flight setChief handoff never publishes the refused model,
  // and a concurrent newer bot.blocked written while selection was pending is preserved.
  await rt.setChief('a')
  selectedRoutes.length = 0
  const newerBlocked = { kind: 'balance', message: 'out of credit' }
  const origSaveCopy = rt.saveCopy
  let holdChiefSave
  let chiefWriteStarted
  const chiefSaveGate = new Promise((resolve) => { holdChiefSave = resolve })
  const chiefEnteredSave = new Promise((resolve) => { chiefWriteStarted = resolve })
  rt.saveCopy = async (change, opts = {}) => {
    const beforeCommit = opts.beforeCommit
    return origSaveCopy(change, {
      ...opts,
      beforeCommit: async () => {
        chiefWriteStarted()
        await chiefSaveGate
        return beforeCommit?.()
      },
    })
  }
  ctx.sessionController.selectModel = async (opts) => {
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    // Simulate a turn recording a newer failure while model selection is in flight.
    if (opts.sessionId === 'c' && opts.model === 'v4') gamma.blocked = newerBlocked
    return origSelect.call(ctx.sessionController, opts)
  }
  try {
    const handoff = rt.setChief('b')
    await chiefEnteredSave
    // state.chiefId is still 'a' until handoff's rename/afterWrite commits!
    assert.equal(rt.chiefOf(), 'a')
    const racedUpdate = assert.rejects(
      rt.updateBot('c', { model: 'deepseek/v4', effort: null }, 'a'),
      /chief of staff can change another Bot/,
    )
    // Wait until updateBot's selectModel has run and queued its save behind handoff.
    await new Promise(resolve => setTimeout(resolve, 20))
    holdChiefSave()
    await handoff
    await racedUpdate
    assert.equal(rt.chiefOf(), 'b')
    assert.equal(f.saved().bots.c.model, 'deepseek/v3')
    assert.equal(gamma.model, 'deepseek/v3')
    assert.deepEqual(gamma.blocked, newerBlocked)
    assert.deepEqual(selectedRoutes, ['deepseek/v4', 'deepseek/v3'])
  } finally {
    rt.saveCopy = origSaveCopy
  }

  // Case 5: rejected first model pick (before.model === undefined) restores the live pending Session route
  // (preferring ctx.get('agents') even when direct ctx.agents throws as in real Cordis).
  await rt.setChief('a')
  delete gamma.model
  delete gamma.appliedModel
  delete gamma.effort
  delete gamma.appliedEffort
  await rt.save()
  selectedRoutes.length = 0
  const gammaAgent = await rt.resolveAgent('c')
  let liveSessionModel = { provider: 'deepseek', model: 'v2' }
  gammaAgent.model = { current: () => liveSessionModel }
  const origAgentsDesc = Object.getOwnPropertyDescriptor(ctx, 'agents')
  const origAgents = ctx.agents
  const origGet = ctx.get
  Object.defineProperty(ctx, 'agents', {
    configurable: true,
    get() { throw new Error('cannot get property "agents" without inject') },
  })
  ctx.get = (name) => name === 'agents' ? origAgents : origGet?.(name)
  ctx.sessionController.selectModel = async (opts) => {
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    if (opts.sessionId === 'c') liveSessionModel = { provider: opts.provider, model: opts.model }
    if (opts.sessionId === 'c' && opts.model === 'v4' && rt.chiefOf() === 'a') await rt.setChief('b')
    return origSelect.call(ctx.sessionController, opts)
  }
  try {
    await assert.rejects(
      rt.updateBot('c', { model: 'deepseek/v4' }, 'a'),
      /chief of staff can change another Bot/,
    )
    assert.equal(gamma.model, undefined)
    assert.equal(f.saved().bots.c.model, undefined)
    assert.deepEqual(selectedRoutes, ['deepseek/v4', 'deepseek/v2'])
    assert.deepEqual(liveSessionModel, { provider: 'deepseek', model: 'v2' })
  } finally {
    ctx.get = origGet
    if (origAgentsDesc) Object.defineProperty(ctx, 'agents', origAgentsDesc)
    delete gammaAgent.model
  }

  // Case 6: cross-harness pick on an empty chat (switchRoute) refuses when chief is lost mid-switch.
  await rt.setChief('a')
  gamma.model = 'deepseek/v3'
  gamma.appliedModel = 'deepseek/v3'
  await rt.save()
  await rt.selectSessionModel('c', { provider: 'deepseek', model: 'v3' })
  const origListProviders = ctx.llm.listProviders
  const origListModels = ctx.llm.listModels
  ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
  ctx.llm.listModels = async (provider) => provider === 'acp-codex' ? [{ id: 'gpt-5.5' }] : [{ id: 'v3' }, { id: 'v4' }]
  rt.dropCatalog?.()
  selectedRoutes.length = 0
  ctx.sessionController.selectModel = async (opts) => {
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    if (opts.sessionId === 'c' && opts.provider === 'acp-codex' && rt.chiefOf() === 'a') await rt.setChief('b')
    return origSelect.call(ctx.sessionController, opts)
  }
  try {
    await assert.rejects(
      rt.updateBot('c', { model: 'acp-codex/gpt-5.5' }, 'a'),
      /chief of staff can change another Bot/,
    )
    assert.equal(gamma.model, 'deepseek/v3')
    assert.equal(f.saved().bots.c.model, 'deepseek/v3')
    assert.deepEqual(selectedRoutes, ['acp-codex/gpt-5.5', 'deepseek/v3'])
  } finally {
    ctx.llm.listProviders = origListProviders
    ctx.llm.listModels = origListModels
    rt.dropCatalog?.()
  }

  // Case 7: model + rename patch where a newer bot.blocked lands during selectModel and chief is lost
  // during rename -> rollback keeps the old name and preserves the newer block captured at commit.
  await rt.setChief('a')
  gamma.model = 'deepseek/v3'
  gamma.appliedModel = 'deepseek/v3'
  gamma.blocked = blocked
  await rt.save()
  const postSwitchBlock = { kind: 'balance', message: 'newer failure during switch' }
  const origRename = ctx.sessionTitle.rename
  const renames = []
  selectedRoutes.length = 0
  ctx.sessionController.selectModel = async (opts) => {
    selectedRoutes.push(`${opts.provider}/${opts.model}`)
    if (opts.sessionId === 'c' && opts.model === 'v4') gamma.blocked = postSwitchBlock
    return origSelect.call(ctx.sessionController, opts)
  }
  ctx.sessionTitle.rename = async (_session, title) => {
    renames.push(title)
    if (title === 'Gamma Two' && rt.chiefOf() === 'a') await rt.setChief('b')
  }
  try {
    await assert.rejects(
      rt.updateBot('c', { model: 'deepseek/v4', name: 'Gamma Two' }, 'a'),
      /chief of staff can change another Bot/,
    )
    assert.equal(gamma.name, 'Gamma')
    assert.equal(f.saved().bots.c.name, 'Gamma')
    assert.deepEqual(renames, ['Gamma Two', 'Gamma'])
    assert.equal(gamma.model, 'deepseek/v3')
    assert.deepEqual(gamma.blocked, postSwitchBlock)
    assert.deepEqual(selectedRoutes, ['deepseek/v4', 'deepseek/v3'])
  } finally {
    ctx.sessionTitle.rename = origRename
  }
})

test('chief persistence and rollback edge cases (Fixer a–e regressions)', async t => {
  const f = fixture(t, { seed: multiMainSeed() })
  await f.start()
  const { rt, ctx } = f
  const gamma = rt.botOf('c')

  await t.test('(a) serialized guarded save persists previousModel on disk identically to memory', async () => {
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    delete gamma.previousModel
    await rt.save()
    // Record an answer on deepseek/v3 via model-state.js, then clear previousModel so
    // noteModelChoice is solely responsible for populating previousModel on the switch.
    f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v3' }, content: 'ok' } })
    // Also record a failure so we can verify dryRun draft does NOT clear lastFailure on refusal.
    f.event('c', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'prior failure' } } })
    assert.ok(rt.modelStateView().c.lastFailure)
    delete gamma.previousModel
    await rt.save()
    assert.equal(f.saved().bots.c.previousModel, undefined)

    // Refused guarded switch before commit must keep lastFailure and leave previousModel unset.
    const origSelect = ctx.sessionController.selectModel
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.sessionId === 'c' && opts.model === 'v4' && rt.chiefOf() === 'a') await rt.setChief('b')
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.equal(gamma.previousModel, undefined)
      assert.equal(f.saved().bots.c.previousModel, undefined)
      assert.equal(rt.modelStateView().c.lastFailure?.code, 'UNKNOWN')
    } finally {
      ctx.sessionController.selectModel = origSelect
    }

    // Same-harness chief model switch: snapshot #1 (written by commitSave before updateBot's final save)
    // must already carry previousModel === 'deepseek/v3' on disk matching in-memory bot.
    await rt.setChief('a')
    const origRename = ctx.sessionTitle.rename
    let diskPreviousDuringSwitch
    ctx.sessionTitle.rename = async () => {
      diskPreviousDuringSwitch = f.saved().bots.c.previousModel
    }
    try {
      await rt.updateBot('c', { model: 'deepseek/v4', name: 'Gamma' }, 'a')
      assert.equal(diskPreviousDuringSwitch, 'deepseek/v3')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
      assert.equal(rt.modelStateView().c.lastFailure, undefined)
    } finally {
      ctx.sessionTitle.rename = origRename
    }

    // Cross-harness chief model switch (switchRoute on empty chat): disk snapshot must carry previousModel.
    const origListProviders = ctx.llm.listProviders
    const origListModels = ctx.llm.listModels
    ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
    ctx.llm.listModels = async (provider) => provider === 'acp-codex' ? [{ id: 'gpt-5.5' }] : [{ id: 'v3' }, { id: 'v4' }]
    rt.dropCatalog?.()
    f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v4' }, content: 'ok' } })
    delete gamma.previousModel
    await rt.save()
    try {
      await rt.updateBot('c', { model: 'acp-codex/gpt-5.5' }, 'a')
      assert.equal(gamma.previousModel, 'deepseek/v4')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v4')
    } finally {
      ctx.llm.listProviders = origListProviders
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }
  })

  await t.test('(b1) persisted pendingSelection wins over stale sessionSelections cache without live agent', async () => {
    await rt.setChief('a')
    delete gamma.model
    delete gamma.appliedModel
    delete gamma.previousModel
    await rt.save()
    // Prime sessionSelections cache with stale deepseek/v1.
    await rt.selectSessionModel('c', { provider: 'deepseek', model: 'v1' })
    const origGet = ctx.get
    const origSelect = ctx.sessionController.selectModel
    const selectedRoutes = []
    ctx.get = (name) => {
      if (name === 'agents') return new Map()
      if (name === 'sessionPersistence') {
        return {
          async open(sid) {
            if (sid !== 'c') return { async read() { return { events: [] } }, async close() {} }
            return {
              async read() {
                return {
                  events: [
                    { type: 'model/selection', data: { provider: 'deepseek', model: 'v2' } },
                  ],
                }
              },
              async close() {},
            }
          },
        }
      }
      return origGet?.(name)
    }
    ctx.sessionController.selectModel = async (opts) => {
      selectedRoutes.push(`${opts.provider}/${opts.model}`)
      if (opts.sessionId === 'c' && opts.model === 'v4' && rt.chiefOf() === 'a') await rt.setChief('b')
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.deepEqual(selectedRoutes, ['deepseek/v4', 'deepseek/v2'])
    } finally {
      ctx.get = origGet
      ctx.sessionController.selectModel = origSelect
    }
  })

  await t.test('(b2) one failed rollback reselection does not skip remaining moved Sessions', async () => {
    await rt.setChief('a')
    delete gamma.model
    delete gamma.appliedModel
    delete gamma.previousModel
    rt.state.rooms.r1.sessions = { c: 'r1-c' }
    rt.indexSessions()
    await rt.save()
    await rt.selectSessionModel('c', { provider: 'deepseek', model: 'v1' })
    await rt.selectSessionModel('r1-c', { provider: 'deepseek', model: 'v2' })
    const cAgent = f.agentOf('c')
    const r1cAgent = f.agentOf('r1-c')
    cAgent.session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'v1' } })
    r1cAgent.session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'v2' } })
    const origSessionsGet = ctx.sessions.get
    ctx.sessions.get = (sid) => sid === 'r1-c' ? r1cAgent.session : sid === 'c' ? cAgent.session : origSessionsGet?.(sid)
    const origSelect = ctx.sessionController.selectModel
    const rollbackCalls = []
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.sessionId === 'r1-c' && opts.model === 'v4' && rt.chiefOf() === 'a') await rt.setChief('b')
      if (opts.sessionId === 'c' && opts.model === 'v1') {
        rollbackCalls.push(`fail:${opts.sessionId}:${opts.model}`)
        throw new Error('transient rollback failure on c')
      }
      if (opts.model !== 'v4') rollbackCalls.push(`ok:${opts.sessionId}:${opts.model}`)
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.deepEqual(rollbackCalls, ['fail:c:v1', 'ok:r1-c:v2'])
    } finally {
      ctx.sessions.get = origSessionsGet
      ctx.sessionController.selectModel = origSelect
      delete cAgent.session.requestHeader
      delete r1cAgent.session.requestHeader
      delete rt.state.rooms.r1.sessions
      rt.indexSessions()
    }
  })

  await t.test('(c) concurrent blockBot + unblockBot before rollback does not resurrect earlier block', async () => {
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    const oldBlock = { code: 'QUOTA', provider: 'deepseek', at: 1 }
    gamma.blocked = oldBlock
    await rt.save()
    const origRename = ctx.sessionTitle.rename
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'Gamma Blocked Race' && rt.chiefOf() === 'a') {
        // After switchModel committed and deleted oldBlock, a turn fails (setting a newer block)
        // and then a subsequent turn completes successfully (clearing bot.blocked via unblockBot).
        f.event('c', 'turn/start', { turn: 1 })
        f.event('c', 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'out of credit' } } })
        assert.equal(gamma.blocked?.code, 'QUOTA')
        f.event('c', 'turn/start', { turn: 2 })
        f.event('c', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
        assert.equal(gamma.blocked, undefined)
        await rt.setChief('b')
      }
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4', name: 'Gamma Blocked Race' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.equal(gamma.blocked, undefined)
      assert.equal(f.saved().bots.c.blocked, undefined)
    } finally {
      ctx.sessionTitle.rename = origRename
    }
  })

  await t.test('(d) cross-harness switchRoute refusal preserves live composer route instead of clobbering with bot.model', async () => {
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    await rt.save()
    const origListProviders = ctx.llm.listProviders
    const origListModels = ctx.llm.listModels
    const origSelect = ctx.sessionController.selectModel
    const origGet = ctx.get
    ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
    ctx.llm.listModels = async (provider) => provider === 'acp-codex' ? [{ id: 'gpt-5.5' }] : [{ id: 'v2' }, { id: 'v3' }]
    rt.dropCatalog?.()
    let liveModel = { provider: 'deepseek', model: 'v2' }
    const agentsMap = new Map([['c', { model: { current: () => liveModel } }]])
    ctx.get = (name) => name === 'agents' ? agentsMap : origGet?.(name)
    const selectedRoutes = []
    ctx.sessionController.selectModel = async (opts) => {
      selectedRoutes.push(`${opts.provider}/${opts.model}`)
      liveModel = { provider: opts.provider, model: opts.model }
      if (opts.sessionId === 'c' && opts.provider === 'acp-codex' && rt.chiefOf() === 'a') await rt.setChief('b')
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'acp-codex/gpt-5.5' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
      assert.deepEqual(selectedRoutes, ['acp-codex/gpt-5.5', 'deepseek/v2'])
      assert.deepEqual(liveModel, { provider: 'deepseek', model: 'v2' })
    } finally {
      ctx.get = origGet
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listProviders = origListProviders
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }
  })

  await t.test('(e) overlapping chief renames before handoff both refuse cleanly without leaking bot or room names', async () => {
    await rt.setChief('a')
    gamma.name = 'Gamma'
    const autoBefore = rt.autoRoomName(['a', 'c'])
    rt.state.rooms.rAuto = { id: 'rAuto', sessionId: 'rAuto', name: autoBefore, named: false, members: ['a', 'c'], admin: 'a', mode: 'all', seq: 0, log: [] }
    await rt.save()
    const origRename = ctx.sessionTitle.rename
    let firstRenameStarted
    let releaseFirstRename
    const firstGate = new Promise(resolve => { firstRenameStarted = resolve })
    const releaseFirst = new Promise(resolve => { releaseFirstRename = resolve })
    let sawFirstRename = false
    const seenTitles = []
    ctx.sessionTitle.rename = async (session, title) => {
      seenTitles.push(`${session.id}:${title}`)
      if (session.id === 'c' && !sawFirstRename) {
        sawFirstRename = true
        firstRenameStarted()
        await releaseFirst
      }
      return origRename.call(ctx.sessionTitle, session, title)
    }
    try {
      const p1 = rt.updateBot('c', { name: 'Rename1' }, 'a')
      await firstGate
      // Live bot.name and room name must remain untouched before final commit.
      assert.equal(gamma.name, 'Gamma')
      assert.equal(rt.roomOf('rAuto').name, autoBefore)
      // Start overlapping second rename while first rename is yielded inside sessionTitle.rename.
      const p2 = rt.updateBot('c', { name: 'Rename2' }, 'a')
      await new Promise(resolve => setTimeout(resolve, 25))
      await rt.setChief('b')
      releaseFirstRename()
      await assert.rejects(p1, /chief of staff can change another Bot/)
      await assert.rejects(p2, /chief of staff can change another Bot/)
      assert.equal(gamma.name, 'Gamma')
      assert.equal(f.saved().bots.c.name, 'Gamma')
      assert.equal(rt.roomOf('rAuto').name, autoBefore)
      assert.equal(f.saved().rooms.rAuto.name, autoBefore)
      assert.deepEqual(seenTitles, ['c:Rename1', 'c:Gamma'])
    } finally {
      ctx.sessionTitle.rename = origRename
      delete rt.state.rooms.rAuto
    }
  })

  await t.test('(c2) credential repair via unblockBots clears only matching pending block without invalidating unrelated switch', async () => {
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.blocked = { code: 'AUTH', provider: 'deepseek', at: 1 }
    await rt.save()
    const origRename = ctx.sessionTitle.rename
    const origKeyRefs = rt.keyRefs
    rt.keyRefs = () => new Map([['deepseek', 'deepseek-key']])
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'Gamma Cred Race' && rt.chiefOf() === 'a') {
        assert.equal(gamma.blocked, undefined)
        // Owner fixes the credential while the switch has temporarily cleared gamma.blocked.
        rt.unblockBots({ ref: 'deepseek-key' })
        await rt.setChief('b')
      }
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4', name: 'Gamma Cred Race' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.equal(gamma.blocked, undefined)
      assert.equal(f.saved().bots.c.blocked, undefined)
    } finally {
      ctx.sessionTitle.rename = origRename
      rt.keyRefs = origKeyRefs
    }

    // Verify a matching unblockBots call on a superseded switch does NOT invalidate an unrelated QUOTA block.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    const quotaBlock = { code: 'QUOTA', provider: 'deepseek', at: 2 }
    gamma.blocked = quotaBlock
    await rt.save()
    rt.keyRefs = () => new Map([['deepseek', 'deepseek-key']])
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'Gamma Quota Preserved' && rt.chiefOf() === 'a') {
        rt.unblockBots({ ref: 'deepseek-key' })
        await rt.setChief('b')
      }
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4', name: 'Gamma Quota Preserved' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.deepEqual(gamma.blocked, quotaBlock)
      assert.deepEqual(f.saved().bots.c.blocked, quotaBlock)
    } finally {
      ctx.sessionTitle.rename = origRename
      rt.keyRefs = origKeyRefs
    }
  })

  await t.test('(e1) chief update queued behind an in-flight setChief never leaks name to handoff snapshot and refuses at final save', async () => {
    await rt.setChief('a')
    gamma.name = 'Gamma'
    gamma.role = 'Dev'
    await rt.save()
    const origSave = rt.save
    let sawFirstSave = false
    let releaseHandoff
    const handoffGate = new Promise(resolve => { releaseHandoff = resolve })
    const origSaveCopy = rt.saveCopy
    let handoffStarted
    const handoffReady = new Promise(resolve => { handoffStarted = resolve })
    let handoffSnapshotName
    rt.saveCopy = async (change, opts) => {
      if (!sawFirstSave) {
        sawFirstSave = true
        handoffStarted()
        await handoffGate
        return origSaveCopy((copy) => {
          change(copy)
          handoffSnapshotName = copy.bots.c.name
        }, opts)
      }
      return origSaveCopy(change, opts)
    }
    let updateEnteredSave
    const updateAtSave = new Promise(resolve => { updateEnteredSave = resolve })
    rt.save = async (opts) => {
      if (opts?.beforeWrite && opts?.botDraft) {
        updateEnteredSave()
        await handoffReady
        await handoffDone
      }
      return origSave(opts)
    }
    let handoffDone
    try {
      handoffDone = rt.setChief('b')
      await handoffReady
      const pUpdate = rt.updateBot('c', { name: 'StaleQueued', role: 'StaleRole' }, 'a')
      await updateAtSave
      // Even while updateBot is waiting at final save, live bot.name is still 'Gamma',
      // so setChief's snapshot must NEVER observe or persist 'StaleQueued'.
      assert.equal(gamma.name, 'Gamma')
      releaseHandoff()
      await handoffDone
      assert.equal(handoffSnapshotName, 'Gamma')
      assert.equal(f.saved().bots.c.name, 'Gamma')
      await assert.rejects(pUpdate, /chief of staff can change another Bot/)
      assert.equal(rt.chiefOf(), 'b')
      assert.equal(gamma.name, 'Gamma')
      assert.equal(gamma.role, 'Dev')
      assert.equal(f.saved().bots.c.name, 'Gamma')
      assert.equal(f.saved().bots.c.role, 'Dev')
    } finally {
      rt.save = origSave
      rt.saveCopy = origSaveCopy
    }
  })

  await t.test('(e2) refused model-plus-rename and uncommitted guarded model save do not overwrite a newer owner model pick', async () => {
    await rt.setChief('a')
    gamma.name = 'Gamma'
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    await rt.save()
    const origListModels = ctx.llm.listModels
    const origRename = ctx.sessionTitle.rename
    const origSelect = ctx.sessionController.selectModel
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    const selectedModels = []
    ctx.sessionController.selectModel = async (opts) => {
      selectedModels.push(`${opts.provider}/${opts.model}`)
      return origSelect.call(ctx.sessionController, opts)
    }
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'ModelPlusRename' && rt.chiefOf() === 'a') {
        // Owner picks deepseek/v5 while chief's model+rename is in sessionTitle.rename.
        await rt.updateBot('c', { model: 'deepseek/v5' })
        await rt.setChief('b')
      }
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4', name: 'ModelPlusRename' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.equal(gamma.name, 'Gamma')
      assert.equal(f.saved().bots.c.name, 'Gamma')
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(f.saved().bots.c.model, 'deepseek/v5')
      // Rollback must NOT re-select deepseek/v3 over the owner's deepseek/v5.
      assert.deepEqual(selectedModels, ['deepseek/v4', 'deepseek/v5'])
    } finally {
      ctx.sessionTitle.rename = origRename
      ctx.sessionController.selectModel = origSelect
    }

    // Uncommitted (!committed) guarded chief switch waiting on commitSave while owner picks deepseek/v5
    // and chief changes -> refusal must NOT re-select deepseek/v3 over the owner's deepseek/v5.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    await rt.save()
    selectedModels.length = 0
    const origSave = rt.save
    let interceptedDraft = false
    ctx.sessionController.selectModel = async (opts) => {
      selectedModels.push(`${opts.provider}/${opts.model}`)
      return origSelect.call(ctx.sessionController, opts)
    }
    rt.save = async (opts) => {
      if (!interceptedDraft && opts?.beforeWrite && opts?.botDraft) {
        interceptedDraft = true
        // Owner commits deepseek/v5 and transfers chief before chief's guarded commitSave executes.
        rt.save = origSave
        await rt.updateBot('c', { model: 'deepseek/v5' })
        await rt.setChief('b')
      }
      return origSave(opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4' }, 'a'),
        /chief of staff can change another Bot/,
      )
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(f.saved().bots.c.model, 'deepseek/v5')
      assert.deepEqual(selectedModels, ['deepseek/v4', 'deepseek/v5'])
    } finally {
      rt.save = origSave
      ctx.llm.listModels = origListModels
      ctx.sessionController.selectModel = origSelect
      rt.dropCatalog?.()
    }
  })

  await t.test('(e3) concurrent owner model commit before Session selection aborts stale chief switch in roster and switchRoute', async () => {
    // Part 1: same-harness chief switch paused at group Session history lookup while owner picks deepseek/v5.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    rt.state.rooms.r1.sessions = { c: 'r1-c' }
    rt.indexSessions()
    await rt.save()
    const cAgent = f.agentOf('c')
    const r1cAgent = f.agentOf('r1-c')
    cAgent.session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'v3' } })
    r1cAgent.session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'v3' } })
    const origSessionsGet = ctx.sessions.get
    ctx.sessions.get = (sid) => sid === 'r1-c' ? r1cAgent.session : sid === 'c' ? cAgent.session : origSessionsGet?.(sid)
    const origListModels = ctx.llm.listModels
    const origListProviders = ctx.llm.listProviders
    const origSelect = ctx.sessionController.selectModel
    const origCrossing = rt.crossingHistory
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    const sessionFinal = new Map()
    const groupSelections = []
    ctx.sessionController.selectModel = async (opts) => {
      sessionFinal.set(opts.sessionId, `${opts.provider}/${opts.model}`)
      if (opts.sessionId === 'r1-c') groupSelections.push(`${opts.provider}/${opts.model}`)
      return origSelect.call(ctx.sessionController, opts)
    }
    let ownerSwitched = false
    rt.crossingHistory = async (sessionId, ref) => {
      if (!ownerSwitched && sessionId === 'r1-c' && ref === 'deepseek/v4') {
        ownerSwitched = true
        // Owner finishes picking deepseek/v5 while chief's v4 switch is paused before r1-c selectModel.
        await rt.updateBot('c', { model: 'deepseek/v5' })
      }
      return origCrossing(sessionId, ref)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4' }, 'a'),
        /changed during model selection/,
      )
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(f.saved().bots.c.model, 'deepseek/v5')
      // Group session r1-c must NEVER have received stale deepseek/v4; both Sessions end on deepseek/v5.
      assert.deepEqual(groupSelections, ['deepseek/v5'])
      assert.equal(sessionFinal.get('c'), 'deepseek/v5')
      assert.equal(sessionFinal.get('r1-c'), 'deepseek/v5')
    } finally {
      rt.crossingHistory = origCrossing
      ctx.sessions.get = origSessionsGet
      delete cAgent.session.requestHeader
      delete r1cAgent.session.requestHeader
      delete rt.state.rooms.r1.sessions
      rt.indexSessions()
    }

    // Part 2: cross-harness chief switch (switchRouteHeld) paused before selectSessionModel
    // while owner picks deepseek/v5 -> checkSelection aborts BEFORE selectModel touches Session c.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
    ctx.llm.listModels = async (provider) => provider === 'acp-codex' ? [{ id: 'gpt-5.5' }] : [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    sessionFinal.clear()
    const origClearAuto = rt.clearAuto
    let ownerCrossSwitched = false
    rt.clearAuto = async (targetBot, check) => {
      if (!ownerCrossSwitched && targetBot.id === 'c') {
        ownerCrossSwitched = true
        await rt.updateBot('c', { model: 'deepseek/v5' })
      }
      return origClearAuto(targetBot, check)
    }
    const crossCalls = []
    ctx.sessionController.selectModel = async (opts) => {
      crossCalls.push(`${opts.provider}/${opts.model}`)
      sessionFinal.set(opts.sessionId, `${opts.provider}/${opts.model}`)
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'acp-codex/gpt-5.5' }, 'a'),
        /changed (or is busy|models while switching routes)/,
      )
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(f.saved().bots.c.model, 'deepseek/v5')
      assert.deepEqual(crossCalls, ['deepseek/v5'])
      assert.equal(sessionFinal.get('c'), 'deepseek/v5')
    } finally {
      rt.clearAuto = origClearAuto
      ctx.llm.listProviders = origListProviders
      ctx.llm.listModels = origListModels
      ctx.sessionController.selectModel = origSelect
      rt.dropCatalog?.()
    }
  })

  await t.test('(e4) three overlapping chief switches serialize cleanly, afterWrite skips superseded writes, and mid-pick answer updates previousModel', async () => {
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v2'
    await rt.save()
    const origListModels = ctx.llm.listModels
    const origSelect = ctx.sessionController.selectModel
    const origSave = rt.save
    ctx.llm.listModels = async () => [{ id: 'v2' }, { id: 'v3' }, { id: 'v4' }, { id: 'v5' }, { id: 'v6' }]
    rt.dropCatalog?.()

    // Part 1: Three overlapping chief picks (v4, v5, v6) strictly serialize on withModelChange(exclusive).
    // While v4 is paused in commitSave: (i) an answer on v3 arrives (previousModel was v2) and queues its
    // deferred previousModel save, (ii) v5 and v6 wait behind v4 without touching Session c, and (iii) a
    // chief handoff causes v5 and v6 to reject after v4 commits, leaving both roster and Session c on v4
    // with previousModel updated to v3 on disk and in memory.
    let call1FinalAfter
    const call1AtFinalSave = new Promise(resolve => { call1FinalAfter = resolve })
    let releaseCall1Save
    const call1Gate = new Promise(resolve => { releaseCall1Save = resolve })
    let draftSaveCount = 0
    const selectedModels = []
    ctx.sessionController.selectModel = async (opts) => {
      selectedModels.push(`${opts.provider}/${opts.model}`)
      return origSelect.call(ctx.sessionController, opts)
    }
    rt.save = async (opts) => {
      if (opts?.required && opts?.beforeWrite && opts?.botDraft) {
        draftSaveCount += 1
        if (draftSaveCount === 1) {
          return origSave({
            ...opts,
            botDraft: () => {
              const draft = opts.botDraft()
              // Simulate v3 answering right after v4's snapshot was encoded (while pickingModel is true).
              f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v3' }, content: 'answered' } })
              // Live previousModel is deferred during pickingModel, so it matches draft ('deepseek/v2').
              assert.equal(gamma.previousModel, 'deepseek/v2')
              assert.equal(draft.previousModel, 'deepseek/v2')
              return draft
            },
          })
        }
        if (draftSaveCount === 2) {
          const saved = await origSave(opts)
          call1FinalAfter()
          await call1Gate
          return saved
        }
      }
      return origSave(opts)
    }
    try {
      const p1 = rt.updateBot('c', { model: 'deepseek/v4' }, 'a')
      const p2 = rt.updateBot('c', { model: 'deepseek/v5' }, 'a')
      const p3 = rt.updateBot('c', { model: 'deepseek/v6' }, 'a')
      p2.catch(() => {})
      p3.catch(() => {})
      // Wait until p1's final save completes while p1 still holds withModelChange(exclusive).
      await call1AtFinalSave
      assert.deepEqual(selectedModels, ['deepseek/v4'])
      await rt.setChief('b')
      releaseCall1Save()
      await p1
      await assert.rejects(p2, /chief of staff can change another Bot/)
      await assert.rejects(p3, /chief of staff can change another Bot/)
      // Wait for model-state's queued deferred previousModel save to flush.
      await rt.save()
      assert.equal(gamma.model, 'deepseek/v4')
      assert.equal(f.saved().bots.c.model, 'deepseek/v4')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
      assert.deepEqual(selectedModels, ['deepseek/v4'])
    } finally {
      releaseCall1Save()
      rt.save = origSave
      ctx.sessionController.selectModel = origSelect
    }

    // Part 2: Owner commits deepseek/v5 between Chief's disk write and afterWrite -> Chief's
    // afterWrite sees superseded modelWriteOf and does NOT clobber live bot.model = deepseek/v5.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    await rt.save()
    let intercepted = false
    rt.save = async (opts) => {
      if (!intercepted && opts?.beforeWrite && opts?.botDraft && opts?.afterWrite) {
        intercepted = true
        const origAfter = opts.afterWrite
        return origSave({
          ...opts,
          afterWrite: () => {
            // Simulate owner committing deepseek/v5 during syncDirectory right before afterWrite.
            gamma.model = 'deepseek/v5'
            gamma.appliedModel = 'deepseek/v5'
            rt.bumpModelWrite('c')
            origAfter()
          },
        })
      }
      return origSave(opts)
    }
    try {
      await rt.updateBot('c', { model: 'deepseek/v4' }, 'a')
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(gamma.appliedModel, 'deepseek/v5')
    } finally {
      rt.save = origSave
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Part 3: If v3 answers during a chief's mixed { model: v4, name } update (when previousModel was v2)
    // and the update later refuses during rename, rollback restores v3 as confirmed (previousModel === v3),
    // NOT regressing to pre-pick v2.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v2'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v2' }, { id: 'v3' }, { id: 'v4' }]
    rt.dropCatalog?.()
    const origRename = ctx.sessionTitle.rename
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'ConfirmRollback' && rt.chiefOf() === 'a') {
        await rt.setChief('b')
      }
    }
    let firedV3Answer = false
    rt.save = async (opts) => {
      if (!firedV3Answer && opts?.beforeWrite && opts?.botDraft) {
        firedV3Answer = true
        return origSave({
          ...opts,
          botDraft: () => {
            const draft = opts.botDraft()
            f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v3' }, content: 'v3 confirmed' } })
            return draft
          },
        })
      }
      return origSave(opts)
    }
    try {
      await assert.rejects(
        rt.updateBot('c', { model: 'deepseek/v4', name: 'ConfirmRollback' }, 'a'),
        /chief of staff can change another Bot/,
      )
      await rt.save()
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
    } finally {
      rt.save = origSave
      ctx.sessionTitle.rename = origRename
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Part 4a: With model=v3 and previousModel=v2, a v3 answer before v4 draft construction updates BOTH
    // disk and live previousModel to v3 immediately on commit (even when the deferred save is skipped).
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v2'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v2' }, { id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    let injectedAnswerBeforeDraft = false
    let deferredOpts
    rt.save = async (opts) => {
      if (!injectedAnswerBeforeDraft && opts?.required && opts?.beforeWrite && opts?.botDraft) {
        injectedAnswerBeforeDraft = true
        return origSave({
          ...opts,
          botDraft: () => {
            f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v3' }, content: 'v3 answered before draft' } })
            return opts.botDraft()
          },
        })
      }
      if (injectedAnswerBeforeDraft && !opts?.required && opts?.beforeWrite && opts?.botDraft) {
        deferredOpts = opts
        return
      }
      return origSave(opts)
    }
    try {
      await rt.updateBot('c', { model: 'deepseek/v4' }, 'a')
      assert.equal(gamma.model, 'deepseek/v4')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
      assert.ok(deferredOpts, 'deferred answer save was queued during pickingModel')
    } finally {
      rt.save = origSave
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Part 4b: A newer answer arriving between botDraft and beforeCommit aborts the stale deferred
    // answer save before disk publication.
    gamma.model = 'deepseek/v4'
    gamma.appliedModel = 'deepseek/v4'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v2' }, { id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    let staleBeforeCommitRejected = false
    let part4bIntercepted = false
    rt.save = async (opts) => {
      if (!part4bIntercepted && !opts?.required && opts?.beforeWrite && opts?.botDraft) {
        part4bIntercepted = true
        const draft = opts.botDraft()
        assert.equal(draft.previousModel, 'deepseek/v4')
        gamma.model = 'deepseek/v5'
        f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v5' }, content: 'v5 arrived before commit' } })
        assert.throws(() => opts.beforeWrite(), /answer state changed before saving/)
        staleBeforeCommitRejected = true
        return
      }
      return origSave(opts)
    }
    try {
      await rt.whilePicking(gamma, async () => {
        f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v4' }, content: 'v4 answered while picking' } })
      })
      assert.equal(staleBeforeCommitRejected, true)
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
    } finally {
      rt.save = origSave
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Part 4c: While an optimistic owner model pick is awaiting selectModel, live memory shows the
    // optimistic model for the UI, but concurrent saves (rt.save AND saveCopy via setChief) encode
    // the last committed model; two overlapping failing owner picks never resurrect the first pick;
    // and empty-chat owner route switches apply the same overlay.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    await rt.applyModel(gamma, { force: true })
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v4') {
        assert.equal(gamma.model, 'deepseek/v4')
        await rt.save()
        assert.equal(f.saved().bots.c.model, 'deepseek/v3')
        await rt.setChief('b')
        assert.equal(f.saved().bots.c.model, 'deepseek/v3')
        throw new Error('owner pick rejected after concurrent save and saveCopy')
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(rt.updateBot('c', { model: 'deepseek/v4' }), /could not switch/)
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
    } finally {
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Two overlapping failing owner picks (v3 -> v4, then v4 -> v5) both refuse and restore v3 (never v4).
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    let v4Entered
    const waitV4 = new Promise(resolve => { v4Entered = resolve })
    let releaseV4
    const gateV4 = new Promise(resolve => { releaseV4 = resolve })
    const origApplyModel = rt.applyModel
    let applyCalls = 0
    rt.applyModel = async (targetBot, opts) => {
      applyCalls += 1
      if (applyCalls === 2) {
        assert.equal(gamma.model, 'deepseek/v5')
        releaseV4()
      }
      return origApplyModel(targetBot, opts)
    }
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v4') {
        v4Entered()
        await gateV4
        throw new Error('v4 refused')
      }
      if (opts.model === 'v5') {
        throw new Error('v5 refused')
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      const p4 = rt.updateBot('c', { model: 'deepseek/v4' })
      p4.catch(() => {})
      await waitV4
      const p5 = rt.updateBot('c', { model: 'deepseek/v5' })
      p5.catch(() => {})
      await assert.rejects(p4, /could not switch/)
      await assert.rejects(p5, /could not switch/)
      await rt.save()
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
    } finally {
      releaseV4?.()
      rt.applyModel = origApplyModel
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Empty-chat owner route switch also masks uncommitted model on concurrent saves.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    const origProviders = ctx.llm.listProviders
    ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
    ctx.llm.listModels = async provider => (provider === 'acp-codex' ? [{ id: 'default' }] : [{ id: 'v3' }, { id: 'v4' }])
    rt.dropCatalog?.()
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.provider === 'acp-codex') {
        await rt.save()
        assert.equal(f.saved().bots.c.model, 'deepseek/v3')
        throw new Error('empty-chat route refused')
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(rt.switchRoute('c', 'acp-codex/default'), /empty-chat route refused/)
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
    } finally {
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listProviders = origProviders
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Committed v3 answering during an optimistic owner pick v3 -> v4 persists previousModel = v3
    // both when v4 fails (rollback) and when v4 confirms.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v2'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v2' }, { id: 'v3' }, { id: 'v4' }]
    rt.dropCatalog?.()
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v4') {
        assert.equal(gamma.model, 'deepseek/v4')
        f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v3' }, content: 'v3 answered during optimistic v4' } })
        f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v2' }, content: 'late v2 reply must not drop v3' } })
        throw new Error('v4 failed after v3 answered')
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(rt.updateBot('c', { model: 'deepseek/v4' }), /could not switch/)
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
    } finally {
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v2'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v2' }, { id: 'v3' }, { id: 'v4' }]
    rt.dropCatalog?.()
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v4') {
        assert.equal(gamma.model, 'deepseek/v4')
        f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v3' }, content: 'v3 answered before v4 confirm' } })
        f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v2' }, content: 'late v2 reply before confirm' } })
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await rt.updateBot('c', { model: 'deepseek/v4' })
      assert.equal(gamma.model, 'deepseek/v4')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.model, 'deepseek/v4')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
    } finally {
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Owner mixed model + rename holds withModelChange exclusively and rolls back BOTH model and name.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    gamma.name = 'Gamma'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    const origRenameMixed = ctx.sessionTitle.rename
    let renameEntered
    const waitRename = new Promise(resolve => { renameEntered = resolve })
    let releaseRename
    const gateRename = new Promise(resolve => { releaseRename = resolve })
    let v5StartedDuringRename = false
    let inRename = false
    ctx.sessionTitle.rename = async (session, title) => {
      if (title === 'GammaRenamed') {
        inRename = true
        renameEntered()
        await gateRename
        inRename = false
        throw new Error('rename failed')
      }
      return origRenameMixed.call(ctx.sessionTitle, session, title)
    }
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v5') {
        if (inRename) v5StartedDuringRename = true
        throw new Error('v5 failed')
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      const pMixed = rt.updateBot('c', { model: 'deepseek/v4', name: 'GammaRenamed' })
      pMixed.catch(() => {})
      await waitRename
      const p5 = rt.updateBot('c', { model: 'deepseek/v5' })
      p5.catch(() => {})
      await Promise.resolve()
      await Promise.resolve()
      releaseRename()
      await assert.rejects(pMixed, /rename failed/)
      await assert.rejects(p5, /could not switch/)
      assert.equal(v5StartedDuringRename, false)
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(gamma.name, 'Gamma')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.name, 'Gamma')
    } finally {
      releaseRename?.()
      ctx.sessionTitle.rename = origRenameMixed
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // (d) Overlapping picks on a blocked Bot (v3 -> v4 paused, then v5 or same-target v4 confirms)
    // must not resurrect v3's old block onto the newly confirmed model in memory or on disk.
    for (const secondTarget of ['deepseek/v5', 'deepseek/v4']) {
      gamma.model = 'deepseek/v3'
      gamma.appliedModel = 'deepseek/v3'
      gamma.previousModel = 'deepseek/v3'
      gamma.blocked = { kind: 'auth', text: 'v3 sign-in required' }
      await rt.save()
      ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
      rt.dropCatalog?.()
      let p4BlockedEntered
      const waitP4Blocked = new Promise(resolve => { p4BlockedEntered = resolve })
      let releaseP4Blocked
      const gateP4Blocked = new Promise(resolve => { releaseP4Blocked = resolve })
      const origApplyBlocked = rt.applyModel
      let firstApplyPaused = false
      rt.applyModel = async (targetBot, opts) => {
        if (!firstApplyPaused) {
          firstApplyPaused = true
          p4BlockedEntered()
          await gateP4Blocked
        }
        return origApplyBlocked(targetBot, opts)
      }
      try {
        const p4 = rt.updateBot('c', { model: 'deepseek/v4' })
        await waitP4Blocked
        await rt.updateBot('c', { model: secondTarget })
        assert.equal(gamma.model, secondTarget)
        assert.equal(gamma.blocked, undefined)
        assert.equal(f.saved().bots.c.model, secondTarget)
        assert.equal(f.saved().bots.c.blocked, undefined)
        releaseP4Blocked()
        await p4
        assert.equal(gamma.model, secondTarget)
        assert.equal(gamma.blocked, undefined)
        assert.equal(f.saved().bots.c.blocked, undefined)
      } finally {
        releaseP4Blocked?.()
        rt.applyModel = origApplyBlocked
        ctx.llm.listModels = origListModels
        rt.dropCatalog?.()
      }
    }

    // (b) Empty-chat owner route switch rejects and rolls back when persistence fails.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    const origProvidersSave = ctx.llm.listProviders
    const origSaveRoute = rt.save
    ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
    ctx.llm.listModels = async provider => (provider === 'acp-codex' ? [{ id: 'default' }] : [{ id: 'v3' }, { id: 'v4' }])
    rt.dropCatalog?.()
    let failRequiredSave = true
    rt.save = async (opts) => {
      if (failRequiredSave && opts?.required) {
        failRequiredSave = false
        throw new Error('store read-only')
      }
      return origSaveRoute(opts)
    }
    try {
      await assert.rejects(rt.switchRoute('c', 'acp-codex/default'), /store read-only/)
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
    } finally {
      rt.save = origSaveRoute
      ctx.llm.listProviders = origProvidersSave
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // (c) Direct composer selection after a pick moved the Session must not be overwritten on rollback.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    const gammaChatId = rt.chatOf('c')
    let composerModel = { provider: 'deepseek', model: 'v3' }
    const origAgentsGet = ctx.agents?.get
    const origGet = ctx.get
    const fakeAgents = { get: sid => (sid === gammaChatId ? { model: { current: () => composerModel } } : origAgentsGet?.call(ctx.agents, sid)) }
    ctx.get = key => (key === 'agents' ? fakeAgents : origGet?.call(ctx, key))
    const composerSelected = []
    const origRenameComposer = ctx.sessionTitle.rename
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.sessionId === gammaChatId) {
        composerSelected.push(`${opts.provider}/${opts.model}`)
        composerModel = { provider: opts.provider, model: opts.model }
      }
      return origSelect.call(ctx.sessionController, opts)
    }
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'GammaComposer') {
        // Direct composer switch to v5 outside rt.selectSessionModel.
        composerModel = { provider: 'deepseek', model: 'v5' }
        throw new Error('rename rejected after composer switch')
      }
      return origRenameComposer.call(ctx.sessionTitle, _session, title)
    }
    try {
      await assert.rejects(rt.updateBot('c', { model: 'deepseek/v4', name: 'GammaComposer' }), /rename rejected/)
      assert.deepEqual(composerSelected, ['deepseek/v4'])
      assert.equal(composerModel.model, 'v5')
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(gamma.name, 'Gamma')
    } finally {
      ctx.get = origGet
      ctx.sessionTitle.rename = origRenameComposer
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // (e1) Failed nested owner pick during chief rename must not prevent chief restoreModel
    // from rolling back v4 -> v3, even if the compensating save fails once transiently.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    gamma.name = 'Gamma'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    const origRenameNested = ctx.sessionTitle.rename
    const origSaveNested = rt.save
    let transientRestoreSaveFailures = 1
    let inRestorePhase = false
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v5') throw new Error('nested v5 failed')
      return origSelect.call(ctx.sessionController, opts)
    }
    ctx.sessionTitle.rename = async (session, title) => {
      if (title === 'GammaNestedFail') {
        await assert.rejects(rt.updateBot('c', { model: 'deepseek/v5' }), /could not switch/)
        await rt.setChief('b')
        inRestorePhase = true
      }
      return origRenameNested.call(ctx.sessionTitle, session, title)
    }
    rt.save = async (opts) => {
      if (inRestorePhase && opts?.required && gamma.model === 'deepseek/v3' && transientRestoreSaveFailures > 0) {
        transientRestoreSaveFailures -= 1
        throw new Error('transient restore save failure')
      }
      return origSaveNested(opts)
    }
    try {
      await assert.rejects(rt.updateBot('c', { model: 'deepseek/v4', name: 'GammaNestedFail' }, 'a'), /chief of staff/)
      assert.equal(transientRestoreSaveFailures, 0)
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(gamma.name, 'Gamma')
      assert.equal(f.saved().bots.c.model, 'deepseek/v3')
      assert.equal(f.saved().bots.c.name, 'Gamma')
    } finally {
      rt.save = origSaveNested
      ctx.sessionTitle.rename = origRenameNested
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Reviewer HIGH #1: After a prior failed optimistic pick diverges modelWrites from
    // confirmedModelWrites, a refusal right after switchModel (assertActor / assertOwnToolsDeny)
    // still rolls back memory, disk, and Session using confirmedWriteToken.
    await rt.setChief('a')
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    await rt.applyModel(gamma, { force: true })
    ctx.sessionController.selectModel = async (opts) => {
      if (opts.model === 'v5') throw new Error('diverge tokens')
      return origSelect.call(ctx.sessionController, opts)
    }
    try {
      await assert.rejects(rt.updateBot('c', { model: 'deepseek/v5' }), /could not switch/)
      assert.notEqual(rt.modelWriteOf('c'), rt.confirmedModelWriteOf('c'))
      const origAssertOwnToolsDeny = rt.assertOwnToolsDeny
      const tokenSelected = []
      ctx.sessionController.selectModel = async (opts) => {
        tokenSelected.push(`${opts.provider}/${opts.model}`)
        return origSelect.call(ctx.sessionController, opts)
      }
      rt.assertOwnToolsDeny = (_bot, opts) => {
        if (opts?.self) throw Object.assign(new Error('deny refused'), { code: 'bot/refused' })
      }
      try {
        await assert.rejects(rt.updateBot('c', { model: 'deepseek/v4', denyTools: ['acp_tool'] }), /deny refused/)
        assert.deepEqual(tokenSelected, ['deepseek/v4', 'deepseek/v3'])
        assert.equal(gamma.model, 'deepseek/v3')
        assert.equal(f.saved().bots.c.model, 'deepseek/v3')
      } finally {
        rt.assertOwnToolsDeny = origAssertOwnToolsDeny
      }
    } finally {
      ctx.sessionController.selectModel = origSelect
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Stale v4 answer queued after optimistic confirmation cannot publish v4 as previousModel
    // once v4 rolls back to v3, and empty-chat owner route switch performs only one required save.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }]
    rt.dropCatalog?.()
    const origRenameStale = ctx.sessionTitle.rename
    ctx.sessionTitle.rename = async (_session, title) => {
      if (title === 'GammaStaleAnswer') {
        await rt.whilePicking(gamma, async () => {
          f.event('c', 'assistant/message', { message: { source: { provider: 'deepseek', model: 'v4' }, content: 'v4 answered before rename fail' } })
        })
        throw new Error('rename rejected after v4 answered')
      }
      return origRenameStale.call(ctx.sessionTitle, _session, title)
    }
    try {
      await assert.rejects(rt.updateBot('c', { model: 'deepseek/v4', name: 'GammaStaleAnswer' }), /rename rejected/)
      await rt.save()
      assert.equal(gamma.model, 'deepseek/v3')
      assert.equal(gamma.previousModel, 'deepseek/v3')
      assert.equal(f.saved().bots.c.previousModel, 'deepseek/v3')
    } finally {
      ctx.sessionTitle.rename = origRenameStale
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    const origProvidersSingle = ctx.llm.listProviders
    const origSaveSingle = rt.save
    ctx.llm.listProviders = () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'acp-codex', name: 'Codex' }]
    ctx.llm.listModels = async provider => (provider === 'acp-codex' ? [{ id: 'default' }] : [{ id: 'v3' }, { id: 'v4' }])
    rt.dropCatalog?.()
    let requiredSaveCalls = 0
    rt.save = async (opts) => {
      if (opts?.required) requiredSaveCalls += 1
      return origSaveSingle(opts)
    }
    try {
      const switched = await rt.switchRoute('c', 'acp-codex/default')
      assert.equal(switched.status, 'switched')
      assert.equal(requiredSaveCalls, 1)
      assert.equal(f.saved().bots.c.model, 'acp-codex/default')
    } finally {
      rt.save = origSaveSingle
      ctx.llm.listProviders = origProvidersSingle
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }

    // Superseded owner pick whose tail fails (confirmedWriteToken === undefined) must NOT roll
    // back the winning pick's confirmed model.
    gamma.model = 'deepseek/v3'
    gamma.appliedModel = 'deepseek/v3'
    gamma.previousModel = 'deepseek/v3'
    await rt.save()
    ctx.llm.listModels = async () => [{ id: 'v3' }, { id: 'v4' }, { id: 'v5' }]
    rt.dropCatalog?.()
    let supEntered
    const waitSup = new Promise(resolve => { supEntered = resolve })
    let releaseSup
    const gateSup = new Promise(resolve => { releaseSup = resolve })
    const origApplySup = rt.applyModel
    const origSaveSup = rt.save
    let pausedSup = false
    let failNextTailSave = false
    rt.applyModel = async (targetBot, opts) => {
      if (!pausedSup) {
        pausedSup = true
        supEntered()
        await gateSup
      }
      return origApplySup(targetBot, opts)
    }
    rt.save = async (opts) => {
      if (failNextTailSave) {
        failNextTailSave = false
        throw new Error('superseded tail save failed')
      }
      return origSaveSup(opts)
    }
    try {
      const p4 = rt.updateBot('c', { model: 'deepseek/v4' })
      p4.catch(() => {})
      await waitSup
      await rt.updateBot('c', { model: 'deepseek/v5' })
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(f.saved().bots.c.model, 'deepseek/v5')
      failNextTailSave = true
      releaseSup()
      await assert.rejects(p4, /superseded tail save failed/)
      assert.equal(gamma.model, 'deepseek/v5')
      assert.equal(f.saved().bots.c.model, 'deepseek/v5')
    } finally {
      releaseSup?.()
      rt.applyModel = origApplySup
      rt.save = origSaveSup
      ctx.llm.listModels = origListModels
      rt.dropCatalog?.()
    }
  })
})
