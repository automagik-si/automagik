// Hand-offs: the work Bots give each other, and what each Bot is doing right now.
//
// A Bot's request to another Bot is a piece of work. What the recipient hands on while
// it works on it hangs below it, and the recipient's answer goes up only once all of
// that came back, together with what came back. Results find their way up by
// themselves, so no Bot needs to message one that waits for it, and that is the one
// hand-off refused. The open works are kept in state.json so a restart waits on.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stageVerdictOf } from '../shared/review-mark.js'
import { LATE_ANSWER, TEXT_KEPT } from './constants.js'
import { headOf } from './text.js'
import { refusal } from './refusal.js'

const minutes = since => {
  const count = Math.floor((Date.now() - since) / 60_000)
  return count < 1 ? 'for less than a minute' : `for ${count} min`
}

export function install(rt) {
  const { ctx, state } = rt
  const works = () => (state.works ??= {})
  // Whole results are held in memory until their parent work closes.
  const whole = new Map()
  const liveReplies = new WeakSet()
  const acceptedReplies = new WeakSet()
  const givingUp = new WeakSet()
  const activeGiveUps = new WeakMap()
  const handoffGiveUp = id => activeGiveUps.get(works()[id])
  const save = (durable = false) => void rt.save(durable ? { durable } : undefined).catch(() => {})
  const nameOf = id => rt.botOf(id)?.name

  // Usually state.json keeps a preview and names the file containing the whole
  // result. If the inflight note cannot be saved, the authorized team write
  // keeps the whole answer inline so restart does not depend on a sidecar.
  const resultsDir = join(rt.home, 'handoff-results')
  const resultPath = name => join(resultsDir, name)
  // A work id is a UUID, but a saved team could carry any name: it stays inside the
  // folder, and one that is not plain falls back to a hash of the id.
  const resultName = id => {
    const text = String(id)
    return `${/^[A-Za-z0-9_-]{1,80}$/.test(text) ? text : createHash('sha256').update(text).digest('hex')}.txt`
  }
  const keptName = file => (typeof file === 'string' && /^[A-Za-z0-9_-]+\.txt$/.test(file) ? file : undefined)
  const writes = () => rt.readOnly?.() === undefined
    && rt.sidecarWritable?.({ legacy: true }) !== false

  // The result of a work, whole, in a file of its own. The file is written before the
  // team file names it, so a result that is claimed to exist is there.
  function keepResult(id, text) {
    if (text.length <= TEXT_KEPT || !writes()) return undefined
    const name = resultName(id)
    const path = resultPath(name)
    const temp = `${path}.${process.pid}.tmp`
    try {
      mkdirSync(resultsDir, { recursive: true })
      writeFileSync(temp, text, 'utf8')
      renameSync(temp, path)
      return name
    } catch (error) {
      rt.warn('ds-bot: result of work %s not kept whole: %s', id, error)
      try {
        rmSync(temp, { force: true })
      } catch {}
      return undefined
    }
  }

  // The copy of a result that is not needed any more: the answer it went into has it.
  const dropResult = file => {
    const name = keptName(file)
    if (name === undefined || !writes()) return
    try {
      // save() can resolve without writing during shutdown. Check the durable
      // references too, so an old state can still recover its result after restart.
      const saved = JSON.parse(readFileSync(join(rt.home, 'state.json'), 'utf8'))
      if (Object.values(saved.works ?? {}).some(work => (work.results ?? []).some(result => result.file === name))) return
      rmSync(resultPath(name), { force: true })
    } catch {}
  }

  const saveBeforeDroppingResults = (results, required = false) => {
    const generation = rt.teamGeneration?.()
    const write = () => rt.save({ durable: true, required, fenceUnconfirmed: required })
    const attempt = write()
    const confirmed = required ? attempt.catch(error => {
      // Retry once after a space failure while the same writer can still prove
      // that its previous write never published. The intent stays recoverable
      // when this host cannot retry.
      if (error?.code !== 'ENOSPC' || rt.sameTeam?.(generation) !== true) throw error
      return write()
    }) : attempt
    const saved = confirmed.then(written => {
      if (written !== true || rt.sameTeam?.(generation) === false) return false
      for (const result of results) dropResult(result.file)
      return true
    })
    if (required) return saved
    void saved.catch(() => {})
  }

  // What came back for a work: the whole result if it is still to be found, else the
  // start of it. A result that a restart cut, or whose file is gone, is reported as
  // such and not passed on as if it were whole.
  function resultText(result) {
    if (whole.has(result.id)) return { text: whole.get(result.id), whole: true }
    if (result.length === undefined) return { text: result.text ?? '', whole: true }
    const name = keptName(result.file)
    if (name !== undefined) {
      try {
        const text = readFileSync(resultPath(name), 'utf8')
        if (text.length === result.length) return { text, whole: true }
      } catch {
        // The file is gone or unreadable: the start of the result is all there is.
      }
    }
    return { text: result.text ?? '', whole: false }
  }

  // The work a turn does: the request it answers, or the work a result that came back
  // (or a turn picked up again) goes on with.
  const workOf = info => (info === undefined ? undefined
    : info.role === 'request' && info.audience !== 'user' ? info.exchangeId : info.work)

  // `parent`: the work the sender was doing when it sent this one. `child`: the
  // session id of the subagent a run of this work belongs to — the run, not the
  // child, is the sub-work, so a child that is continued hands up a result per run.
  function openWork(id, { from, to, parent, fromRoom, room, name, child }) {
    const above = parent === undefined ? undefined : works()[parent]
    works()[id] = { ...(from ? { from } : {}), ...(to ? { to } : {}), ...(room ? { room } : {}), ...(above ? { parent } : {}), ...(fromRoom ? { fromRoom } : {}), ...(name ? { name } : {}), ...(child ? { child } : {}), open: [], results: [], at: Date.now() }
    if (above !== undefined) above.open.push(id)
    save(true)
  }

  function canSettleHandoff(id, reply) {
    const work = works()[id]
    const parent = works()[work?.parent]
    return work !== undefined && parent?.open.includes(id) && parent.to === reply.toId
      && work.from === reply.toId && work.to === reply.fromId
      && (work.fromRoom === undefined || work.fromRoom === reply.roomId)
  }

  // The answer to work `id` is on its way, with `result` from `name`. Returns the work
  // it goes on with. That work keeps waiting until a turn reads the answer (`taken`).
  function closeWork(id, name, text, extra = {}, { replyIntent, inlineResult = false } = {}) {
    const work = works()[id]
    if (work === undefined) return undefined
    const reply = replyIntent && canSettleHandoff(id, replyIntent) ? replyIntent : undefined
    delete works()[id]
    // What it still waits for comes back to it alone.
    for (const child of Object.values(works())) if (child.parent === id) delete child.parent
    const above = works()[work.parent]
    if (above !== undefined) {
      // The whole result goes into a file before the team file names it.
      const inline = inlineResult || rt.sidecarWritable?.({ legacy: true }) === false
      const file = inline ? undefined : keepResult(id, text)
      const result = { id, name, text: inline ? text : headOf(text, TEXT_KEPT), ...(work.child ? { child: work.child } : {}), ...(!inline && text.length > TEXT_KEPT ? { length: text.length } : {}), ...(file ? { file } : {}), at: Date.now(), ...extra, ...(reply ? { reply } : {}) }
      above.results.push(result)
      if (reply) liveReplies.add(result)
      whole.set(id, text)
    }
    for (const result of work.results ?? []) whole.delete(result.id)
    // Old state can still name these files until the replacement state lands.
    // A failed save must leave them available to the next host.
    const saved = saveBeforeDroppingResults(work.results ?? [], reply !== undefined)
    const parent = above === undefined ? undefined : work.parent
    return replyIntent === undefined ? parent : { parent, saved }
  }

  const pendingHandoff = (parentId, id, exchangeId) => {
    const parent = works()[parentId]
    if (!Array.isArray(parent?.open) || !parent.open.includes(id) || works()[id] !== undefined) return undefined
    const result = parent.results?.find(item => item.id === id && item.reply?.exchangeId === exchangeId)
    if (!result || result.reply.toId !== parent.to) return undefined
    return result
  }

  function handoffAccepted(parentId, id, exchangeId) {
    const result = pendingHandoff(parentId, id, exchangeId)
    if (result) acceptedReplies.add(result)
  }
  const handoffCanSend = (parentId, id, exchangeId) => {
    const result = pendingHandoff(parentId, id, exchangeId)
    return result !== undefined && !givingUp.has(result) && !acceptedReplies.has(result)
  }

  async function saveHandoffChange(change, current, generation) {
    const check = () => {
      if (!rt.sameTeam(generation) || !current()) throw new Error('The hand-off changed before it was saved.')
    }
    const write = () => rt.saveCopy(copy => { check(); change(copy) }, {
      durable: true, fenceUnconfirmed: true, beforeCommit: check, afterWrite: () => change(state),
    })
    try {
      try { return await write() === true } catch (error) {
        if (error?.code !== 'ENOSPC' || !rt.sameTeam(generation) || !current()) throw error
        return await write() === true
      }
    } catch (error) {
      rt.warn('omni-ui: hand-off change could not be saved: %s', error)
      return false
    }
  }

  function failHandoffReply(parentId, id, exchangeId, prefix, generation, recordedReview) {
    return saveHandoffChange(team => {
      const result = team.works[parentId].results.find(item => item.id === id)
      result.failed = true
      result.reply.failure = prefix
      if (recordedReview !== undefined) result.reply.reviewReply = recordedReview
    }, () => handoffCanSend(parentId, id, exchangeId), generation)
  }

  function pendingHandoffs(settled) {
    const pending = []
    for (const [parentId, parent] of Object.entries(works())) {
      if (!Array.isArray(parent?.results)) continue
      for (const result of parent.results) {
        const reply = result?.reply
        if (typeof reply?.exchangeId !== 'string' || (liveReplies.has(result) && !settled.has(reply.exchangeId)) || !pendingHandoff(parentId, result.id, reply.exchangeId)) continue
        if (rt.botOf(reply.toId) === undefined) continue
        const sessionId = reply.roomId === undefined ? rt.chatOf(reply.toId) : rt.roomOf(reply.roomId)?.sessions?.[reply.toId]
        if (sessionId === undefined) continue
        const kept = resultText(result)
        const text = kept.whole ? kept.text : `${kept.text}\n[cut; ${result.length} characters in all, the rest was not kept]`
        pending.push({ sessionId, previousSessionId: reply.sessionId, args: {
          exchangeId: reply.exchangeId, toId: reply.toId, fromId: reply.fromId, fromName: result.name,
          text: (reply.failure ?? '') + text, role: 'reply', work: parentId, replyTo: result.id, handoffReply: true,
          ...(reply.failure ? { handoffFailure: true } : {}), ...(reply.reviewReceipt ? { reviewReceipt: reply.reviewReceipt } : {}),
          ...(reply.reviewReply ? { reviewReply: reply.reviewReply } : {}),
          ...(reply.roomId === undefined ? {} : { sessionId }),
        } })
      }
    }
    return pending
  }

  // The subagent run a settlement notice names. The notice carries only the
  // child's id, and a child's runs end one after another, so it is the earliest
  // settled run of that child not read yet, else a run of it still out.
  const subWorkRun = (id) => {
    let settled
    let live
    for (const [workId, work] of Object.entries(works())) {
      for (const openId of work.open) {
        const result = work.results?.find(result => result.id === openId)
        if ((result?.child ?? works()[openId]?.child ?? openId) !== id) continue
        if (result === undefined) live ??= { id: openId, parent: workId }
        else if (settled === undefined || (result.at ?? 0) < settled.at) settled = { id: openId, parent: workId, at: result.at ?? 0 }
      }
    }
    return settled ?? live
  }
  // A settled run is handed back like a teammate's reply: its closing text joins
  // the results of the work it hung under. `id` is the run's id, `child` the
  // child's, which named the sub-work before runs did.
  function settleSubWork(id, text, child) {
    const key = works()[id] !== undefined ? id : child
    const work = works()[key]
    if (work === undefined) {
      // The wait was already given up: the run's closing text still reaches the
      // Bot that waited, marked late, and settles nothing a second time.
      lateSubWorkResult(id, child, text)
      return undefined
    }
    const { parent } = work
    closeWork(key, work.name ?? 'subagent', text, { externalNotice: true })
    return parent
  }
  // The closing text of a run whose wait was given up: delivered like a late reply,
  // and only while the Bot that waited is still on the team.
  function lateSubWorkResult(id, child, text) {
    const late = takeAbandoned(id) ?? takeAbandoned(child)
    if (late === undefined || text === '') return
    const waiting = late.waiting ?? works()[late.parent]?.to
    if (waiting === undefined || rt.botOf(waiting) === undefined) return
    void rt.deliver({
      fromName: late.name ?? 'the subagent', toId: waiting, text: LATE_ANSWER + text, role: 'reply',
      exchangeId: randomUUID(), recordExchange: false,
    }).catch(error => rt.warn('omni-ui: the late result of %s did not reach %s: %s', late.name ?? 'a subagent', waiting, error))
  }
  // A fast child can settle before its tool result identifies the call that made it.
  const nameSubWork = (id, name) => {
    const work = Object.entries(works()).find(([key, work]) => (work.child ?? key) === id)?.[1]
      ?? Object.values(works()).flatMap(work => work.results ?? []).find(result => (result.child ?? result.id) === id)
    if (work === undefined || work.name === name) return
    work.name = name
    save()
  }

  const dropWork = (id) => {
    const work = works()[id]
    if (work === undefined) return
    const { parent } = work
    delete works()[id]
    const above = works()[parent]
    if (above !== undefined) above.open = above.open.filter(other => other !== id)
    for (const result of work.results ?? []) whole.delete(result.id)
    saveBeforeDroppingResults(work.results ?? [])
  }

  function taken(workId, id) {
    const work = works()[workId]
    if (work === undefined || !work.open.includes(id)) return
    work.open = work.open.filter(other => other !== id)
    save(true)
  }

  // A delivery the restart delayed is marked, so the answer that comes back for
  // the work says the request only arrived then.
  function lateWork(id) {
    const work = works()[id]
    if (work === undefined || work.late === true) return
    work.late = true
    save()
  }

  // The reply carrying a result never reached the asker: the failure reaches it
  // as an input instead (turns.js), which ends the wait when it is read like any
  // reply. The result kept with the work it was for is marked, so the answer
  // that goes up names it.
  function answerMissed(id) {
    for (const work of Object.values(works())) {
      if (!work.open.includes(id)) continue
      const result = (work.results ?? []).find(item => item.id === id)
      if (result !== undefined) result.failed = true
      save()
      return
    }
  }

  const owns = (botId, workId) => workId !== undefined && works()[workId]?.to === botId
  const waits = workId => (works()[workId]?.open.length ?? 0) > 0
  function hold(workId, { text, reviewText, firstLine, model }) {
    const work = works()[workId]
    if (work === undefined || text === '') return
    work.held = headOf(text, TEXT_KEPT)
    // Keep full reviewer evidence beside the display copy in the same state write.
    if (work.room === undefined && work.fromRoom === undefined && work.to === rt.botOf(work.from)?.reviewerId) {
      work.heldReviewText = reviewText
      work.heldFirstLine = firstLine
      work.heldModel = model ?? null
    } else {
      delete work.heldReviewText
      delete work.heldModel
      work.heldFirstLine = firstLine.length <= TEXT_KEPT ? firstLine : ''
    }
    save()
  }
  // Who asked for the work, as the turn that answers a request sees its trigger.
  const askedBy = workId => {
    const work = works()[workId]
    return work === undefined ? undefined : { kind: 'bot', role: 'request', exchangeId: workId, senderSessionId: work.from, ...(work.fromRoom ? { senderRoomId: work.fromRoom } : {}) }
  }
  // A silent continuation sends what the Bot held for this work, with its own evidence.
  function workReply(workId, reply) {
    if (reply.text !== '') return reply
    const work = works()[workId]
    const text = work?.held ?? ''
    const firstLine = work?.heldFirstLine
    const reviewText = work?.heldReviewText
    const model = work?.heldModel ?? undefined
    if (typeof reviewText === 'string' && typeof firstLine === 'string') {
      const legacyHeld = work.name === 'solver-review-result' && !Object.hasOwn(work, 'heldModel')
      return { text, reviewText, firstLine, model, ...(legacyHeld ? { legacyHeld } : {}) }
    }
    // Old display copies can drop a surrogate pair at the cap. Only a shorter
    // copy is known to be complete, and a staged opening also needs its raw line.
    if (text.length >= TEXT_KEPT - 1) return { text }
    if (typeof firstLine === 'string') return { text, reviewText: text, firstLine, model }
    if (stageVerdictOf(text.split(/\r?\n/, 1)[0])) return { text }
    return { text, reviewText: text, firstLine: '' }
  }

  // The answer that goes up: what the Bot said last for this work, then what came back.
  function answerText(workId, reply, botName) {
    const work = works()[workId]
    const said = reply !== '' ? reply : work?.held ?? ''
    const results = (work?.results ?? []).map(result => {
      const { text, whole } = resultText(result)
      const cut = whole ? '' : `\n[cut; ${result.length} characters in all, the rest was not kept]`
      if (result.failed === true) return `${result.name} could not send its reply to you; what it had answered:\n${text}${cut}`
      return `${result.name}:\n${text}${cut}`
    })
    const body = results.length === 0 ? said || `${botName} finished without a reply.`
      : [said || `${botName} finished and wrote nothing more.`, `[Handed back to ${botName} for this work]`, ...results].join('\n\n')
    // The request reached its target only after a restart; the answer says so.
    return work?.late === true ? `[This request reached ${botName} only after DeepSeek Harness restarted.]\n\n${body}` : body
  }

  // The Bots waiting for the result of these works: whoever asked for each, and on up.
  function upstreamOf(workIds) {
    const bots = new Set()
    for (const workId of workIds) {
      const seen = new Set()
      for (let id = workId; id !== undefined && !seen.has(id) && works()[id] !== undefined; id = works()[id].parent) {
        seen.add(id)
        if (works()[id].from) bots.add(works()[id].from)
      }
    }
    return bots
  }

  // Two requests from one sender belong to the same work when they were sent for it.
  const sameWork = (id, parent) => (works()[id]?.parent ?? undefined) === (works()[parent] === undefined ? undefined : parent)

  // The works their Bots wait on, outside a turn that does them (`busy`): each with what
  // it handed on that has not come back yet. One that came back waits only to be read.
  const returnedToInbox = (id, result) => result.externalNotice === true || result.child !== undefined
    || acceptedReplies.has(result) || (result.reply !== undefined && rt.handoffInInbox?.(result.reply, id, result.id) === true)

  const held = (busy, includeReturned = false) => Object.entries(works())
    .filter(([id, work]) => work.to !== undefined && work.open.length > 0 && !busy.has(id))
    .map(([id, work]) => ({ id, work, out: work.open.map(childId => {
      const result = work.results?.find(item => item.id === childId)
      return { id: childId, work: works()[childId] ?? (includeReturned && result && !returnedToInbox(id, result) ? { to: result.reply?.fromId, name: result.name } : undefined) }
    }).filter(child => child.work !== undefined) }))
  const busyWith = sessionIds => new Set(sessionIds.map(sessionId => rt.live.get(sessionId)).filter(entry => entry?.turn !== undefined).map(entry => workOf(entry.info)).filter(Boolean))

  // Per Bot, the Bots and groups it waits for, and the Bots it does that work for.
  function waitingView() {
    const view = {}
    const add = (list, id) => { if (id !== undefined && !list.includes(id)) list.push(id) }
    for (const { work, out } of held(busyWith([...rt.live.keys()]), true)) {
      if (out.length === 0) continue
      const entry = view[work.to] ??= { bots: [], rooms: [], for: [], waits: [] }
      for (const { id, work: child } of out) {
        add(child.room ? entry.rooms : entry.bots, child.room ?? child.to)
        entry.waits.push({ id, ...(child.room ? { room: child.room, name: rt.roomOf(child.room)?.name } : { to: child.to, name: nameOf(child.to) ?? child.name }) })
      }
      add(entry.for, work.from)
    }
    return view
  }

  // Works whose wait was given up, kept so a reply that arrives afterwards is known
  // for a late answer instead of a new one. Small: a reply uses one up, and only the
  // newest are kept.
  const ABANDONED_KEPT = 100
  const abandonedWorks = () => (state.abandonedWorks ??= {})
  function rememberAbandoned(team, id, entry) {
    const map = team.abandonedWorks ??= {}
    map[id] = entry
    const ids = Object.keys(map)
    if (ids.length > ABANDONED_KEPT) {
      for (const old of ids.sort((a, b) => (map[a].at ?? 0) - (map[b].at ?? 0)).slice(0, ids.length - ABANDONED_KEPT)) delete map[old]
    }
  }
  // The abandoned wait a late reply is for, if any. One reply only: the note is used up.
  function takeAbandoned(id) {
    const map = abandonedWorks()
    const entry = map[id]
    if (entry === undefined) return undefined
    delete map[id]
    save()
    return entry
  }
  const cap = text => text.charAt(0).toUpperCase() + text.slice(1)
  const labelOfWork = work => (work.room !== undefined
    ? `the group chat "${rt.roomOf(work.room)?.name ?? 'a group chat'}"`
    : nameOf(work.to) ?? work.name ?? 'the other Bot')

  // Giving up one wait: the sub-work closes with an explicit result that says no reply
  // came back, so the work above it goes on. Only this branch settles; the parent's
  // other open works stay. `gone` is the startup sweep, whose target no longer exists.
  async function abandonWork(id, reason = 'user') {
    const work = works()[id]
    const parent = work?.parent === undefined ? undefined : works()[work.parent]
    if (work === undefined) return abandonReturnedWork(id)
    if (parent === undefined || !parent.open.includes(id) || givingUp.has(work)) return false
    const generation = rt.teamGeneration()
    if (!rt.sameTeam(generation)) return false
    const target = labelOfWork(work)
    const name = rt.botOf(work.to)?.name ?? work.name ?? (work.room !== undefined ? rt.roomOf(work.room)?.name : undefined) ?? 'the other Bot'
    const text = reason === 'gone'
      ? cap(target) + ' is no longer on the team, so no reply can come back for the work handed to it. The user gave up waiting for that answer: this counts as its result. Go on with the work you were given, and say plainly that this answer is missing.'
      : 'No reply came back from ' + target + ', and the user gave up waiting for it. This counts as its result: go on with the work you were given, and say plainly that this answer is missing.'
    const at = Date.now()
    const current = () => works()[id] === work && works()[work.parent] === parent && parent.open.includes(id)
    const marker = { at, from: work.from, to: work.to, room: work.room, parent: work.parent, name, reason,
      ...(parent.to !== undefined ? { waiting: parent.to } : {}) }
    const waitingReply = rt.handoffNoteForWork?.(id, work.at)
    const answer = waitingReply?.handoffText ?? waitingReply?.text
    const file = answer === undefined ? undefined : keepResult(id, answer)
    const result = { id, name, text: headOf(answer ?? text, TEXT_KEPT), at, abandoned: true, abandonedAt: at, abandonedReason: reason,
      ...(answer === undefined ? {} : { abandonedDelivery: true, ...(file ? { file } : {}),
        ...(answer.length > TEXT_KEPT ? { length: answer.length } : {}) }) }
    givingUp.add(work)
    const decision = saveHandoffChange(team => {
      const above = team.works[work.parent]
      delete team.works[id]
      for (const child of Object.values(team.works)) if (child.parent === id) delete child.parent
      above.open = above.open.filter(other => other !== id)
      above.results.push({ ...result })
      rememberAbandoned(team, id, marker)
    }, current, generation)
    activeGiveUps.set(work, decision)
    let saved
    try {
      saved = await decision
    } finally {
      activeGiveUps.delete(work)
      givingUp.delete(work)
    }
    if (!saved) throw refusal('Giving up that wait could not be confirmed.', { code: 'bot/save-refused' })
    if (answer !== undefined) whole.set(id, answer)
    if (waitingReply) rt.forgetDelivery?.(waitingReply.exchangeId)
    for (const result of work.results ?? []) {
      whole.delete(result.id)
      dropResult(result.file)
    }
    // The Bot that waited goes on with its work now, the same way a reply brings it back.
    const waitingBot = parent.to
    if (waitingBot !== undefined && rt.botOf(waitingBot) !== undefined) {
      const said = answer !== undefined ? `The user gave up waiting for the reply to arrive. The saved result follows:\n${answer}`
        : reason === 'gone' ? target + ' is no longer on the team, so the work you handed it has no answer. The user gave up waiting for it; this is its result. Go on with the work you were given.'
        : 'No reply came back from ' + target + ', and the user gave up waiting for it. This is its result: go on with the work you were given.'
      void rt.deliver({
        fromId: work.to !== undefined && rt.botOf(work.to) !== undefined ? work.to : undefined,
        fromName: name, toId: waitingBot, text: said, role: 'reply', replyTo: id,
        exchangeId: randomUUID(), work: work.parent, ...(answer === undefined ? { abandoned: true } : { abandonedHandoffNotice: true }), recordExchange: false,
      }, { shouldSend: () => rt.sameTeam(generation) }).catch(error => rt.warn('omni-ui: giving up the wait for %s was not delivered: %s', waitingBot, error))
    }
    return true
  }

  // Older writers could save a returned result without the reply that wakes
  // its recipient. Keep what was returned and explicitly release that wait.
  async function abandonReturnedWork(id) {
    const generation = rt.teamGeneration()
    if (!rt.sameTeam(generation)) return false
    for (const [parentId, parent] of Object.entries(works())) {
      if (!parent.open.includes(id) || rt.botOf(parent.to) === undefined) continue
      const result = parent.results?.find(item => item.id === id)
      if (!result || returnedToInbox(parentId, result) || givingUp.has(result)) continue
      givingUp.add(result)
      const current = () => works()[parentId] === parent && parent.open.includes(id)
        && parent.results.includes(result) && !returnedToInbox(parentId, result)
      let saved
      try {
        saved = await saveHandoffChange(team => {
          const above = team.works[parentId]
          above.results.find(item => item.id === id).abandonedDelivery = true
          above.open = above.open.filter(other => other !== id)
        }, current, generation)
      } finally { givingUp.delete(result) }
      if (!saved) throw refusal('Giving up that wait could not be confirmed.', { code: 'bot/save-refused' })
      const reply = result.reply
      if (reply) rt.forgetDelivery?.(reply.exchangeId)
      const kept = resultText(result)
      const text = kept.whole ? kept.text : `${kept.text}\n[cut; ${result.length} characters in all, the rest was not kept]`
      void rt.deliver({
        fromId: reply?.fromId, fromName: result.name, toId: parent.to,
        ...(reply?.roomId ? { sessionId: rt.roomOf(reply.roomId)?.sessions?.[parent.to] } : {}),
        text: `The user gave up waiting for this reply to arrive. Go on with the work you were given. The saved result follows:\n${text}`,
        role: 'reply', replyTo: id, work: parentId, recordExchange: false, abandonedHandoffNotice: true,
      }, { shouldSend: () => rt.sameTeam(generation) })
        .catch(error => rt.warn('omni-ui: giving up the returned hand-off failed: %s', error))
      return true
    }
    return false
  }

  const abandonedHandoffDelivery = (parent, id) => works()[parent]?.results?.some(result => result.id === id && result.abandonedDelivery === true)

  // A restart settles the waits whose target no longer exists, with the same path as a
  // user giving up: a deleted Bot or a deleted group. Those are the targets the team
  // file states for certain. A subagent run is left to the menu: whether its Session
  // still exists cannot be told apart from a DSH that cannot read Sessions, and a
  // running child must not be given up on a guess.
  function reconcileLostWorks() {
    if (rt.readOnly?.() !== undefined) return
    for (const [id, work] of Object.entries(works())) {
      if (work.parent === undefined || works()[work.parent] === undefined) continue
      if (!works()[work.parent].open.includes(id)) continue
      const gone = work.room !== undefined ? rt.roomOf(work.room) === undefined
        : work.to !== undefined ? rt.botOf(work.to) === undefined
          : false
      if (gone) void abandonWork(id, 'gone').catch(error => rt.warn('omni-ui: lost wait not settled: %s', error))
    }
  }
  // A host without a context (the narrow tests) has no startup to reconcile. The sweep
  // waits a tick: the team file loads through every module's own setup, and this module
  // is installed before the ones that load it.
  ctx?.effect?.(() => {
    const timer = setTimeout(() => {
      void rt.load().then(() => reconcileLostWorks()).catch(error => rt.warn('omni-ui: lost waits not settled: %s', error))
    }, 0)
    return () => clearTimeout(timer)
  }, 'omni-ui: lost hand-offs')

  // A deleted Bot answers no more work and waits for none.
  function forgetBot(botId) {
    const waiting = Object.entries(works()).filter(([, work]) => work.to === botId).map(([id]) => askedBy(id))
    for (const [id, work] of Object.entries(works())) if (work.from === botId && work.to !== botId) dropWork(id)
    return waiting
  }

  // What a Bot is doing, in one line for the Bots that work with it.
  function statusOf(botId) {
    // A Bot whose plugin is not installed is not idle: it cannot run at all (installed.js).
    const installation = rt.installationOf?.(rt.botOf(botId))
    if (installation?.installed === false) return `not installed (${installation.reason})`
    const chat = rt.chatOf(botId)
    const sessions = [...new Set([chat, ...(rt.groupSessionsOf?.(botId) ?? [])])]
    const place = sessionId => {
      const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
      const task = room ? undefined : state.tasks?.[sessionId]
      return room ? `in group "${room.name}"` : task ? `in its task "${task.title}"` : 'in its own chat'
    }
    const forWhom = (sessionId, info) => {
      if (rt.groupOwners.has(sessionId)) return info?.askedBy && nameOf(info.askedBy) ? `, for ${nameOf(info.askedBy)}` : ''
      const asker = info?.role === 'request' || info?.role === 'stopped' ? info.senderSessionId : works()[workOf(info)]?.from
      if (asker !== undefined) return nameOf(asker) ? `, for ${nameOf(asker)}` : ''
      return info === undefined ? ', for the user' : ''
    }
    const doing = (entry) => {
      const what = rt.doingOf?.(entry) ?? {}
      if (what.tool) return `: running ${what.tool}${what.target ? ` on ${what.target}` : ''}`
      return what.said ? `: "${what.said.slice(0, 100)}"` : ''
    }
    const lines = []
    const approvals = (rt.approvalsView?.() ?? []).filter(entry => entry.botId === botId)
    const switching = [...(rt.switchJobs?.() ?? [])].find(job => job.botId === botId)
    const running = sessions.filter(sessionId => rt.live.get(sessionId)?.turn !== undefined)
    for (const approval of approvals) lines.push(`waiting for the user's approval to run ${approval.tool || 'a tool'} ${place(approval.ownerSessionId ?? approval.sessionId)} (${minutes(approval.at)})${approval.detail?.code ? `: ${approval.detail.code.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`)
    if (approvals.length === 0 && switching !== undefined) lines.push(`moving on to a fresh part of its ${switching.roomId ? `conversation in group "${rt.roomOf(switching.roomId)?.name ?? '?'}"` : 'own chat'}`)
    for (const sessionId of approvals.length === 0 && switching === undefined ? running : []) {
      const entry = rt.live.get(sessionId)
      lines.push(`working ${place(sessionId)} ${minutes(entry.since ?? Date.now())}${forWhom(sessionId, entry.info)}${doing(entry)}`)
    }
    for (const { id, work, out } of held(busyWith(running))) {
      if (work.to !== botId) continue
      const forName = nameOf(work.from) ? `, for ${nameOf(work.from)}` : ''
      const on = [...new Set(out.map(({ work: child }) => (child.room ? `group "${rt.roomOf(child.room)?.name ?? 'a group'}"` : child.name ?? nameOf(child.to) ?? 'a teammate')))]
      const awaitingDelivery = work.results?.some(result => result.reply && work.open.includes(result.id) && !returnedToInbox(id, result))
      if (on.length > 0) lines.push(`waiting for ${on.join(' and ')} to hand back work${forName}`)
      else if (awaitingDelivery) lines.push(`waiting for a returned reply to reach this Bot${forName}`)
      else lines.push(`about to go on with work${forName}, whose results came back`)
    }
    if (lines.length === 0) lines.push('idle')
    if (state.questions?.[chat] !== undefined) lines.push('a question card in its own chat waits for the user\'s answer')
    if (state.views?.[chat] !== undefined) lines.push('a view card in its own chat waits for the user\'s answer')
    const unread = new Map()
    for (const args of rt.unreadOf?.(chat) ?? []) {
      const name = nameOf(args.fromId)
      if (name !== undefined) unread.set(name, (unread.get(name) ?? 0) + 1)
    }
    if (unread.size > 0) lines.push(`not read yet: ${[...unread].map(([name, count]) => `${count} from ${name}`).join(', ')}`)
    return lines.join('; ')
  }

  Object.assign(rt, { workOf, openWork, closeWork, canSettleHandoff, handoffGiveUp, pendingHandoff, handoffAccepted, handoffCanSend, failHandoffReply, pendingHandoffs, abandonedHandoffDelivery, dropWork, takenWork: taken, lateWork, answerMissed, ownsWork: owns, waitsWork: waits, holdWork: hold, workAsker: askedBy, workReply, answerText, upstreamOf, sameWork, forgetBotWork: forgetBot, statusOf, waitingView, settleSubWork, subWorkRun, nameSubWork, abandonWork, abandonedWork: takeAbandoned })
}
