// Group chats: the room log, members' group Sessions, rounds and @mentions, round
// reports, and the group tools (group_relay, read_own_chat, read_group_chat).
//
// Group chat rounds. "@Name" calls a member, and the members one message calls start
// at the same time: a call takes effect as soon as the message that makes it is
// posted, whether the user wrote it, a member said it while working, or a Bot posted
// it while the round runs. Each turn shows everything that arrived since that member
// last looked, and who else is answering. A plain message goes to the admin alone in
// admin mode; otherwise every member answers it in turn, admin first, each after the
// one before has posted or passed, so a discussion or a count-off stays in order. A
// member answers one call at a time. The user's own messages are always answered.
// Bots may call each other for as long as the work needs; the user stops a group from
// its details.
//
// Work does not hold a round up: a member that is still busy with tools a little after
// it started, or that is called while still at earlier work, lets the round go on. Its
// turn keeps running in its group Session, and what it ends with is posted to the group,
// where the member that asked for it answers.
import { emptyAfterSkillCall, groupSkillRequests, projectGroupSkillText, requestedSkills } from './skill-library-call.js'
import { lineTainted } from './memory-seam.js'
import { SKILL_NOTICE } from './skill-message.js'
import { SKILL_ACTIVITY } from '../shared/skill-activity.js'
import { isBotGroupPost, NO_BOT_RUNNER, noBotRunner } from './bot-runner.js'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { GROUP_LINE_READ, LATE_ANSWER, ROOM_IDLE_RELAY_LIMIT, ROOM_REPLY_TIMEOUT_MS, ROOM_STEP_GAP_MS, ROOM_WORK_GRACE_MS, SLOW_TEAM_TOOLS, SOURCE_KIND, TEAM_TOOLS, TEXT_KEPT } from './constants.js'
import { TOOL_ACTIVITY } from '../shared/tool-activity.js'
import { escapeRegExp, headOf, splitRef, textOf } from './text.js'
import { credentialShapes } from './redact.js'
import { viaOf } from '../shared/im-platforms.js'
import { mentionSpans, speakerOf } from '../shared/mentions.js'
import { GROUP_REF, output } from './tools.js'
import { failureLine } from './turns.js'
import { parseBook } from './books.js'

export const OPENING_TURN = 1

export function openingEvents(seq, time = Date.now()) {
  return [
    { type: 'turn/start', seq, time, data: { turn: OPENING_TURN } },
    { type: 'turn/end', seq: seq + 1, time, data: { turn: OPENING_TURN, reason: { kind: 'completed' } } },
  ]
}

const startsConversation = event => ['turn/start', 'agent/inbox/spliced', 'user/message'].includes(event.type)

export function openingTurnOf(events) {
  const first = events.findIndex(startsConversation)
  if (first < 0) return undefined
  const start = events[first]
  const end = events[first + 1]
  if (start.type === 'turn/start' && start.data.turn === OPENING_TURN
    && end?.type === 'turn/end' && end.data.turn === OPENING_TURN
    && ['completed', 'interrupted'].includes(end.data.reason?.kind)) return OPENING_TURN
  return undefined
}

const ROOM_LOG_MAX = 60
const ROOM_FIRST_LOOK = 12
const ROOM_DELTA_MAX = 24
const ROOM_EARLIER_MAX = 8

// Short ack/thanks/closing phrases with no new content, used by the 0-tool idle loop guard.
const IDLE_ACK_WORDS = "收到|好的|好|明白|明白了|了解|了解了|没问题|谢谢|多谢|感谢|辛苦了|辛苦|不客气|不用谢|完毕|完成|好嘞|行|ok|okay|got\\s+it|understood|noted|thanks|thank\\s+you|you\\s+are\\s+welcome|you're\\s+welcome|welcome|np|no\\s+problem|roger|ack|done|all\\s+good|sounds\\s+good"
// A status post: a member saying it has nothing to do right now. It carries no new
// content and calls nobody, and a group that keeps answering itself with these spins
// until the user writes (#853). The words are the ones members actually post.
// A noun needs its "nothing there" prefix: "任务", "变化" or "安排" alone is ordinary
// talk about work, and matching it would stop a group that is working.
const IDLE_STATUS_WORDS = [
  '(?:收口)?(?:当前|目前|今日|今天)*(?:暂无|没有|无)+(?:待办|任务|新进展|新内容|进展|动作|变化|安排)',
  '待命', '保持待命', '继续待命', '原地待命', '静候', '静候下一步', '静候指令', '等候指令',
  '等待指令', '等待指示', '等待下一步', '等待安排', '等待新任务', '无事可做', '空转',
  'standby', 'standing\\s+by', 'idle', 'nothing\\s+(?:pending|to\\s+do|new)',
  'no\\s+pending\\s+(?:tasks?|work)', 'no\\s+new\\s+(?:work|tasks?|progress|updates?)',
  'no\\s+changes?', 'no\\s+updates?', 'waiting\\s+for\\s+(?:instructions?|the\\s+next\\s+steps?)',
].join('|')
// A line may mix them: "收到，待命" is a status post too.
const IDLE_BODY = new RegExp(`^(?:(?:${IDLE_ACK_WORDS}|${IDLE_STATUS_WORDS})(?:[\\s，,、。.!！~～：:；;]+|$))+$`, 'i')
const IDLE_TEXT_MAX = 45
const normalizeRelayBody = (text, everyone) => {
  let out = String(text ?? '')
  for (const bot of everyone) {
    out = out.replace(new RegExp(`@${escapeRegExp(bot.name)}\\b`, 'gi'), '')
    out = out.replaceAll(`@${bot.name}`, '')
  }
  return out.replace(/@(?:all|everyone|所有人|全体)/gi, '').replace(/[\s，,、。.!！?？;；:：'"“”‘’()（）[\]【】~～-]+/g, ' ').trim().toLowerCase()
}
export const isIdleRelayText = (text, everyone, priorBodies) => {
  const norm = normalizeRelayBody(text, everyone)
  if (norm === '' || (norm.length <= IDLE_TEXT_MAX && IDLE_BODY.test(norm))) return true
  return priorBodies.some(prev => prev !== '' && (prev === norm || (prev.length >= 8 && norm.length >= 8 && (prev.includes(norm) || norm.includes(prev)))))
}

// Rows only the group chat draws: members read who is at work from the round itself.
// 'switched': a member's conversation here followed its agent switch (parts.js); the member
// itself reads that in its handoff.
const SHOWN_ONLY = new Set(['working', 'approval', 'permission-stop', 'switched', SKILL_NOTICE, SKILL_ACTIVITY, TOOL_ACTIVITY])
const memberLine = record => record !== undefined && !SHOWN_ONLY.has(record.kind)

// A member's own lines are already in its Session, so only the others' are news.
const unseenLines = (room, memberId) => {
  const since = room.seen[memberId]
  if (since === undefined) return room.log.slice(-ROOM_FIRST_LOOK)
  return room.log.filter(line => line.seq > since && line.botId !== memberId).slice(-ROOM_DELTA_MAX)
}

// A notice keeps its fields, not a finished sentence: the line members read is written
// when it is read, so old entries still say what happened when the wording or the
// constants move on.
const goalNotice = (line) => {
  switch (line.event) {
    case 'draft': return 'The user asked for a goal for this group; the admin is aligning it with them.'
    case 'start': return `Goal "${line.title}" started with ${line.count} stages; stage 1 "${line.next ?? ''}" is current.`
    case 'pass': return line.next !== undefined
      ? `Goal "${line.title}": stage ${line.stage} of ${line.count} passed; stage ${line.stage + 1} "${line.next}" is current.`
      : `Goal "${line.title}": stage ${line.stage} of ${line.count} passed; every stage passed.`
    case 'rework': return `Goal "${line.title}": stage ${line.stage} was sent back: ${line.text ?? ''}`
    case 'revise': return `Goal "${line.title}" was changed: ${line.text ?? ''}`
    case 'pause': return `Goal "${line.title}" is paused. Start no new stage work.`
    case 'resume': return `Goal "${line.title}" is resumed.`
    case 'complete': return `Goal "${line.title}" is complete.`
    case 'stop': return `Goal "${line.title}" was stopped: ${line.text ?? ''}`
    default: return line.text ?? ''
  }
}
export const noticeText = (line) => {
  if (line.reason === 'missed') return `${(line.names ?? []).join(' and ')} did not answer within ${line.minutes} minutes, so this round moved on without it. If it is still working, it posts its result later as a late reply; if it is urgent, the user can write here or the admin can follow up.`
  if (line.reason === 'paused' && line.idle && (line.names ?? []).length === 0) return `Paused: Bots here posted ${line.limit} status updates with no new work (no tool used, nobody called), the last from ${line.from ?? 'a member'}. The group answers no more of them until the user writes here; do not post again to start a round.`
  if (line.reason === 'paused' && line.idle) return `Paused: ${[line.from, ...(line.names ?? [])].filter(Boolean).join(' and ')} went back and forth ${line.limit} times without progress (no tool used, only thanks or repeats). The calls to @${(line.names ?? []).join(' and @')} wait until the user writes here; do not call them again.`
  if (line.reason === 'paused') return `Paused: Bots have called each other ${line.limit} times since the user last wrote here. The calls to @${(line.names ?? []).join(' and @')} wait until the user continues or writes here; do not call them again.`
  if (line.reason === 'admin-passed') return `${(line.names ?? []).join(' and ') || 'The admin'} did not answer or call anyone; call a member with @Name.`
  if (line.reason === 'folder') return `The group's folder ${line.path} is gone, so its members work in the team workspace; set the group's folder again in the group's settings.`
  if (line.reason === 'goal') return goalNotice(line)
  if (line.reason === 'failed') return `${(line.names ?? []).join(' and ')} stopped: its model call failed (${line.detail}). What it was doing here is not finished; the user can switch its model in its settings or ask it to go on.`
  return line.text ?? ''
}
// `text` is what to show of a message line, by default what the log keeps of it.
export const lineText = (line, text = line.text) => {
  if (line.kind === 'lookup') return `[${speakerOf(line)} looked up its own chat${line.text ? ` for "${line.text}"` : ''}]`
  if (line.kind === 'resumed' && line.resumedByUpdate) return `[An Automagik update stopped ${speakerOf(line)}'s work here. It is picking it back up and posts when done]`
  if (line.kind === 'resumed') return `[${speakerOf(line)}'s work here was cut off when DeepSeek Harness restarted; it is picking it back up and posts when done]`
  if (line.kind === 'cut') return `[${speakerOf(line)}'s work here was cut off by a restart again, so it stopped; ask it to go on if it still matters]`
  if (line.kind === 'stopped') return `[The user stopped ${speakerOf(line)}'s work here]`
  if (line.kind === 'done') return `[${speakerOf(line)} finished the work it was asked for]`
  if (line.kind === 'notice') return `[${noticeText(line)}]`
  return `${speakerOf(line)}: ${text}`
}
const transcript = (lines, textOfLine = line => line.text) => lines.map(line => lineText(line, textOfLine(line))).join('\n')

// Models often echo the transcript format ("Name: …") despite the instruction.
export const stripOwnName = (name, text) => text.replace(new RegExp(`^\\s*\\**${escapeRegExp(name)}\\**\\s*[:：]\\s*`), '').trim()
export const isPass = text => text === '' || /^\s*[[【(（]\s*pass\s*[\]】)）]|^\s*pass\s*[.。!！]?\s*$/i.test(text)

// Who "@" calls, in order, by the same rule the bubbles draw. `references` are the
// round's referenced conversations: each one's "@label" is a reference, not a call.
// Pass every member, the speaker too, so "@新 Bot 2" said by 新 Bot 2 is never read as
// a call to 新 Bot; the caller drops the speaker.
export const mentionsIn = (text, members, references = []) => {
  const found = []
  let all = false
  for (const span of mentionSpans(text, members, { references: references.flatMap(reference => reference.labels) })) {
    if (span.all) all = true
    else if (!found.includes(span.bot)) found.push(span.bot)
  }
  return { all, found }
}

// post_to_group resolves "@" on the whole message and stores it on the post. A post
// past MESSAGE_INLINE_MAX keeps only its first LONG_HEAD characters in `text`, so
// reading "@" there would miss anyone named further on. Undefined for a user's
// message, a late reply, or a step line, which were not sent that way.
// A saved list ignores opener.references. post_to_group posts carry none today; if
// they gain references, handle them together with this list.
function mentionsOf(opener, everyone) {
  const saved = opener?.mentions
  if (saved === undefined || !Array.isArray(saved.ids)) return undefined
  const byId = new Map(everyone.map(bot => [bot.id, bot]))
  const found = []
  for (const id of saved.ids) {
    const bot = byId.get(id)
    if (bot !== undefined && !found.includes(bot)) found.push(bot)
  }
  return { all: saved.all === true, found }
}

// What the user referenced in this round, for a member that has not been shown it yet.
export const referenceNote = references => (references?.length
  ? `Conversations the user referenced in this round:\n\n${references.map(reference => reference.text).join('\n\n')}`
  : '')

const ROOM_REPLY = 'Reply with your message for the group, no name prefix: in a discussion, one or two short messages. When you are asked to do something, call your first tool in the same step as your opening note — if you stop without a tool call, your turn ends and no work runs. The group does not wait for you and sees what you write while you work: say what you will do, write again only when something matters, and end with the result, never a promise to do it later. Reply [PASS] to stay silent when you have nothing new to add or the message is for someone else.'
const ROOM_CALLS = 'Writing "@Name" calls that member at once, to answer or to do what you ask, as soon as your message is posted: call members before you start on your own part. Members called in one message start together and do not see each other\'s replies until they post, so when one needs another\'s result, call the first and ask it to call the next. When a member finishes work you gave it, you answer its result. To only mention a member, write its name without "@".'

const slotLabel = (slot, self) => {
  if (slot.status === 'speaking') return slot === self ? `${slot.name} (you, now)` : `${slot.name} (answering now)`
  if (slot.status === 'posted') return `${slot.name} (posted)`
  if (slot.status === 'passed') return `${slot.name} (passed)`
  if (slot.status === 'missed') return `${slot.name} (no answer)`
  if (slot.status === 'working') return `${slot.name} (working on it; posts when done)`
  if (slot.status === 'waiting-approval') return `${slot.name} (waiting for the user's approval; posts when done)`
  if (slot.status === 'failed') return `${slot.name} (could not answer: error)`
  if (slot.status === 'left') return `${slot.name} (left the group)`
  return slot.name
}

const adminNote = room => [
  'You are this group\'s admin.',
  room.mode === 'admin' ? 'Plain messages come to you first: answer them, or call the members who should answer with @Name.' : '',
  '"@all" calls every member. When the user asks, change the group with update_group.',
  'When the user wants this group to reach a goal, set it with group_goal: align with the user first (goal-grill skill), then start it.',
].filter(Boolean).join(' ')

// The opening turn of a group the user just made without a first message.
const roomKickoff = language => `The user just created this group and has not written yet. Greet the user in one short message and ask what they want this group to work on. Do not call members with @ yet, and do not reply [PASS]. No name prefix. Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`

const ROOM_READ_MAX = 30

// DSH cannot open the Session at all: it is gone, or its stored log is corrupt. DSH
// reports a corrupt log only in the message of a generic failure.
const lostSession = error => error?.code === 'session/not-found' || /\bis corrupt\b|\bcorrupt session log\b/i.test(String(error?.message ?? ''))
const fileLine = file => `[File "${file.name}" (${file.bytes} bytes) attached]`
const captionOf = ({ text, excerpt }) => ({ caption: excerpt ?? text ?? '', ...(excerpt !== undefined ? { captionCut: true } : {}) })
const isPhoneRequest = id => typeof id === 'string' && id.startsWith('pocket-')
const unknownSpeaker = line => line.kind === undefined && line.botId === undefined && line.who !== undefined && line.who !== 'User'
const sameSpeaker = (a, b) => ['botId', 'about', 'kind', 'reason'].every(key => a[key] === b[key])
const sameGeneration = (a, b) => a.epoch === b.epoch && a.term === b.term
const withoutPocketFields = (line) => {
  if (!Object.hasOwn(line, 'caption') && !Object.hasOwn(line, 'captionCut') && !Object.hasOwn(line, 'requestId')) return line
  const { caption, captionCut, requestId, ...kept } = line
  return kept
}

export function install(rt) {
  const { ctx, state } = rt

  const openingRepairs = new Map()
  const warnedOpening = new Set()
  let openingStopped = false
  const currentRoom = (id, room, generation) => !openingStopped && room !== undefined
    && rt.readOnly() === undefined && rt.sameTeam(generation) && rt.teamCurrent()
    && rt.roomOf(id) === room && rt.sessionOfRoom(room) === id
  const liveSession = id => ctx.sessions?.get?.(id)
  const liveAgent = id => ctx.get?.('agents')?.get?.(id)

  function warnOpening(id, error) {
    if (warnedOpening.has(id)) return
    warnedOpening.add(id)
    rt.warn('omni-ui: opening record for room Session %s could not be reconciled: %s', id, error)
  }

  async function publishOpening(id, room, generation, turn) {
    if (turn === undefined || !currentRoom(id, room, generation)) return
    if (room.opened?.part === id && room.opened.turn === turn) return
    room.opened = { part: id, turn }
    await rt.save({ required: true })
  }

  function openRoomCold(id, persistence, canAppend) {
    const pending = openingRepairs.get(id)
    if (pending !== undefined) return pending
    const room = rt.roomOf(id)
    const generation = rt.teamGeneration()
    const cold = () => liveAgent(id) === undefined && liveSession(id) === undefined
    const stillCold = () => currentRoom(id, room, generation) && cold()
    if (!stillCold()) return
    const repair = (async () => {
      const reader = await persistence.open(id, 'read')
      let snapshot
      try {
        snapshot = await reader.read()
      } finally {
        await reader.close()
      }
      const { events } = snapshot
      let turn = openingTurnOf(events)
      if (canAppend && stillCold() && !events.some(startsConversation)) {
        const writer = await persistence.open(id, 'write')
        try {
          // Resume or another repair may have changed the room or log since inspection.
          const { events: latest } = await writer.read()
          turn = openingTurnOf(latest)
          if (stillCold() && !latest.some(startsConversation)) {
            await writer.append(openingEvents((latest.at(-1)?.seq ?? -1) + 1))
            turn = OPENING_TURN
          }
        } finally {
          await writer.close()
        }
      }
      await publishOpening(id, room, generation, turn)
    })().catch(error => warnOpening(id, error)).finally(() => { openingRepairs.delete(id) })
    openingRepairs.set(id, repair)
    return repair
  }

  const openColdRoom = (id, canAppend = true) => {
    const persistence = ctx.get?.('sessionPersistence')
    if (persistence === undefined || openingStopped || rt.readOnly() !== undefined) return undefined
    const room = rt.roomOf(id)
    const generation = rt.teamGeneration()
    if (!currentRoom(id, room, generation) || room.opened !== undefined) return undefined
    if (liveSession(id) !== undefined || liveAgent(id) !== undefined) return undefined
    return openRoomCold(id, persistence, canAppend)
  }

  ctx.effect(() => {
    // Roster loading calls group helpers during adoption. Let the rest of the
    // team finish registering those helpers before the startup pass loads it.
    void Promise.resolve().then(async () => {
      if (openingStopped) return
      await rt.load()
      if (openingStopped || rt.readOnly() !== undefined) return
      const generation = rt.teamGeneration()
      for (const room of Object.values(state.rooms)) {
        const id = rt.sessionOfRoom(room)
        if (!currentRoom(id, room, generation)) continue
        if (room.opened !== undefined) {
          if (room.opened.part === id) continue
          delete room.opened
          await rt.save({ required: true }).catch(error => warnOpening(id, error))
        }
        if (!currentRoom(id, room, generation)) continue
        const session = liveSession(id)
        if (typeof session?.snapshotEvents === 'function') {
          await publishOpening(id, room, generation, openingTurnOf(session.snapshotEvents())).catch(error => warnOpening(id, error))
        }
      }
    }).catch(error => rt.warn('omni-ui: reconciling room opening records failed: %s', error))
    return () => { openingStopped = true }
  }, 'omni-ui: reconcile room opening records')

  // rc.2 resumes only after appending an interrupted tail. Agent admission
  // awaits this listener, so the first view can already hide that opening row.
  ctx.on('agent/created', async ({ agent, source }) => {
    if (source !== 'resume') return
    try {
      await rt.load()
      const room = rt.roomOf(agent.id)
      const generation = rt.teamGeneration()
      if (!currentRoom(agent.id, room, generation)) return
      await publishOpening(agent.id, room, generation, openingTurnOf(agent.session.snapshotEvents()))
    } catch (error) {
      rt.warn('omni-ui: restoring the opening marker for room Session %s failed: %s', agent.id, error)
    }
  })

  // Everything said in a group is in the group's book of the ledger (books.js), whole,
  // before anything reads it. The room's own log in state.json keeps the latest lines,
  // each cut to its start, for the members' turns; a member reads a long line whole from
  // the book. The group chat draws its rows from the book too (groupRows).
  const bookOf = roomId => `group-${roomId}`
  const writes = () => rt.readOnly?.() === undefined

  // A group's book starts from what groups kept before the ledger: the room's log, the
  // whole text of its long lines (group-lines), and its own log of whole lines (group-logs).
  const oldLogName = id => (/^[\w-]{1,128}$/.test(id) ? id : createHash('sha256').update(String(id)).digest('hex').slice(0, 32))
  const oldLog = id => parseBook(readFileSync(join(rt.home, 'group-logs', `${oldLogName(id)}.jsonl`), 'utf8'))
  rt.ledger.importer('group-', (book) => {
    const roomId = book.slice('group-'.length)
    const lines = new Map()
    for (const line of rt.roomOf(roomId)?.log ?? []) {
      if (!Number.isInteger(line?.seq)) continue
      const { length, ...rest } = line
      let text = rest.text
      if (length !== undefined) {
        try { text = readFileSync(join(rt.home, 'group-lines', roomId, `${line.seq}.txt`), 'utf8') } catch { /* only its start was kept */ }
      }
      lines.set(line.seq, { ...rest, ...(text === undefined ? {} : { text }) })
    }
    try {
      for (const line of oldLog(roomId)) {
        if (Number.isInteger(line.seq)) lines.set(line.seq, line)
      }
    } catch { /* no log of its own yet */ }
    return [...lines.values()].sort((a, b) => a.seq - b.seq)
  })

  // Logs written before rooms were versioned get sequence numbers in place. A book that
  // holds a later record than the saved state (the state was not saved after it) moves
  // the room's count on, so no number is used twice. What was said before a room had a
  // place for the chat to start from was shown already.
  const reconciled = new WeakSet()
  const ensureRoomLog = (room, { force = false } = {}) => {
    if (typeof room.seq !== 'number') {
      room.log = (room.log ?? []).map((line, index) => ({ ...line, seq: index + 1 }))
      room.seq = room.log.length
    }
    room.seen ??= {}
    if (force || !reconciled.has(room)) {
      reconciled.add(room)
      const book = bookOf(room.id)
      const ahead = rt.ledger.after(book, room.seq)
      reconcileLegacy(room, book)
      if (ahead.length > 0) {
        room.seq = Math.max(room.seq, ...ahead.map(record => record.seq))
        room.log = [...room.log, ...ahead.filter(memberLine).map(record => cutLine(record))].slice(-ROOM_LOG_MAX)
      }
    }
  }

  // Keep the evidence even after the room's short log has turned over.
  function reconcileLegacy(room, book) {
    let older = []
    try { older = oldLog(room.id) } catch (error) {
      if (error?.code !== 'ENOENT') room.legacyUnproven = true
    }
    const speakers = new Set(room.legacySpeakers)
    const bySeq = new Map()
    for (const line of [...room.log ?? [], ...older]) {
      if (!Number.isInteger(line?.seq)) continue
      const prior = bySeq.get(line.seq)
      const kept = rt.ledger.record(book, line.seq)
      if (unknownSpeaker(line) || (prior !== undefined && !sameSpeaker(prior, line))
        || (kept !== undefined && !sameSpeaker(kept, line))) room.legacyUnproven = true
      if (kept === undefined) {
        if (typeof line.botId === 'string') speakers.add(line.botId)
        if (typeof line.about === 'string') speakers.add(line.about)
      }
      bySeq.set(line.seq, line)
    }
    if (speakers.size > 0) room.legacySpeakers = [...speakers]
  }

  const histories = new Map()
  function note(history, line) {
    if (typeof line.botId === 'string') history.speakers.add(line.botId)
    if (typeof line.about === 'string') history.speakers.add(line.about)
    if (isPhoneRequest(line.requestId)) history.requests.add(line.requestId)
    if (line.kind === 'notice' && line.reason === 'folder') history.folderNotice = true
    if (unknownSpeaker(line)) history.ok = false
  }

  async function roomHistory(room) {
    const gen = rt.teamGeneration()
    const cached = histories.get(room.id)
    if (cached?.room === room && sameGeneration(cached.gen, gen)) return cached.ready
    const history = { room, gen, ok: true, speakers: new Set(), requests: new Set(), folderNotice: false }
    histories.set(room.id, history)
    history.ready = (async () => {
      const book = bookOf(room.id)
      const fresh = await rt.ledger.refresh(book)
      if (rt.roomOf(room.id) !== room) return { ok: false, gone: true }
      if (!fresh || !sameGeneration(gen, rt.teamGeneration())) return { ok: false }
      ensureRoomLog(room, { force: true })
      for (const line of rt.ledger.records(book)) {
        if (Number.isInteger(line.seq)) note(history, line)
      }
      for (const id of room.legacySpeakers ?? []) history.speakers.add(id)
      if (room.legacyUnproven === true) history.ok = false
      return Object.freeze({
        get ok() { return history.ok },
        get speakers() { return new Set(history.speakers) },
        get requests() { return new Set(history.requests) },
        get folderNotice() { return history.folderNotice },
      })
    })()
    return history.ready
  }

  function noteLine(room, record) {
    const history = histories.get(room.id)
    if (history?.room === room && sameGeneration(history.gen, rt.teamGeneration())) note(history, record)
  }

  const activeSkills = botId => new Set((rt.skillLibrary?.active(botId) ?? []).map(({ name }) => name))
  const wholeMemberText = (room, line) => line.length === undefined ? line.text : rt.ledger.record(bookOf(room.id), line.seq)?.text

  // Keep the room's answer on the same ledger row as the human-facing notice.
  // Its scope is the original person line and the member who received the refusal.
  function skillRefusals(room, botId) {
    const byLine = new Map()
    for (const record of rt.ledger.records(bookOf(room.id))) {
      if (record.kind !== SKILL_NOTICE || record.botId !== botId || !Array.isArray(record.skillLineSeqs)) continue
      for (const seq of record.skillLineSeqs) {
        if (!byLine.has(seq)) byLine.set(seq, new Set())
        byLine.get(seq).add(record.skillName)
      }
    }
    return byLine
  }

  // Project the whole person line before applying the reader's text limit.
  const memberText = (room, active, refused, { limit = GROUP_LINE_READ, latest = false } = {}) => (line) => {
    const whole = wholeMemberText(room, line)
    if (line.text === undefined) return ''
    const projected = projectGroupSkillText(line, whole ?? line.text, active, refused.get(line.seq))
    const shown = headOf(projected, limit)
    if (whole === undefined && !latest) return `${shown}… (cut; ${line.length} characters in all, the rest was not kept)`
    const length = whole === undefined ? line.length : projected.length
    if (length <= shown.length) return shown
    const hint = latest ? `; read_group_chat with seq ${line.seq} reads it whole` : ''
    return `${shown}… (cut; ${length} characters in all${hint})`
  }

  // The start of a line for the room's log; the book has it whole.
  const cutLine = (line, text = line.text ?? '') => {
    const fields = withoutPocketFields(line)
    const kept = headOf(text, TEXT_KEPT)
    return kept.length === text.length ? fields : { ...fields, text: kept, length: text.length }
  }
  // A team from before the ledger cuts its long lines once its book has them whole.
  function keepGroupLine(roomId, line, text) {
    rt.ledger.open(bookOf(roomId))
    return cutLine(line, text)
  }

  function dropGroupLines(roomId) {
    histories.delete(roomId)
    rt.ledger.drop(bookOf(roomId))
    if (!writes()) return
    void rm(join(rt.home, 'group-lines', roomId), { recursive: true, force: true }).catch(() => {})
    void rm(join(rt.home, 'group-logs', `${oldLogName(roomId)}.jsonl`), { force: true }).catch(() => {})
  }

  const roomLineListeners = new Set()
  const activityRevisions = new WeakMap()
  // The one way anything is said in a group: into its book, then into the room's log for
  // the members' turns. `session` marks a message the group's own Session shows already.
  const say = (room, line, humanSecretInput) => {
    ensureRoomLog(room)
    room.seq += 1
    const record = { ...line, seq: room.seq, time: line.time ?? Date.now() }
    if (record.tainted === undefined && memberLine(record)) {
      if (record.botId !== undefined) {
        const senderSessionId = record.senderSessionId ?? room.sessions?.[record.botId] ?? rt.chatOf?.(record.botId)
        record.tainted = rt.isSessionTainted?.(senderSessionId) === true
      } else if (record.who === 'User') {
        record.tainted = rt.roomPostTainted?.(record) === true
      }
    }
    delete record.senderSessionId
    rt.ledger.append(bookOf(room.id), record)
    if (humanSecretInput !== undefined) rt.humanSecretAdmission?.commitRoom(humanSecretInput, room, record)
    noteLine(room, record)
    // Pocket hears every line the group chat will draw.
    rt.roomLineAdded?.(room, record)
    if (!memberLine(record)) return record
    room.log = [...room.log, cutLine(record)].slice(-ROOM_LOG_MAX)
    for (const listener of roomLineListeners) {
      try { listener(room, record) } catch (error) { rt.warn('omni-ui: room line listener failed: %s', error) }
    }
    return record
  }

  // What the group chat draws of a record, in the shape of a reply of the round.
  function rowOf(record) {
    // A notice names the member it is about, not as its speaker: members skip their own lines.
    const botId = record.botId ?? record.about
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const who = { botId, name: bot?.name ?? (record.kind === 'notice' ? record.names?.[0] : record.who), color: bot?.color }
    const time = record.time
    if (record.kind === undefined) {
      const tainted = record.tainted !== undefined && record.tainted !== false ? { tainted: true } : {}
      if (record.botId === undefined) return { kind: 'user', text: record.text, time, ...(record.via ? { via: record.via } : {}), ...tainted }
      return { ...who, text: record.text, time, ...(record.duration === undefined ? {} : { duration: record.duration }), ...tainted }
    }
    if (record.kind === SKILL_NOTICE) return { kind: record.kind, ...who, text: record.text, time }
    if (record.kind === 'lookup') return { kind: 'lookup', ...who, text: record.text, time }
    if (record.kind === 'permission-stop') return { kind: 'permission-stop', ...who, why: record.why, count: record.count, time }
    if (record.kind === 'switched') return { kind: 'switched', ...who, agent: record.agent ?? record.to, time }
    if (record.kind !== 'notice') return { kind: record.kind, ...who, time,
      ...(record.resumedByUpdate ? { resumedByUpdate: true } : {}) }
    switch (record.reason) {
      case 'failed': return { kind: 'failed', ...who, code: record.code, ...(record.status ? { status: record.status } : {}), text: record.message ?? record.detail, time }
      case 'missed': return { kind: 'missed', ...who, time }
      case 'admin-passed': return { kind: 'admin-passed', ...who, time }
      case 'paused': return { kind: 'paused', idle: record.idle, ...who, name: bot?.name ?? record.from, count: record.count ?? record.limit, limit: record.limit, names: record.names, time }
      case 'folder': return { kind: 'folder', text: noticeText(record), time }
      case 'goal': {
        const { who: _who, kind: _kind, reason: _reason, seq: _seq, time: _time, about: _about, ...fields } = withoutPocketFields(record)
        return { kind: 'goal', ...fields, time }
      }
      default: return undefined
    }
  }
  // Each group_relay call is an anchor in the group's book: the chat shows the rows from
  // it up to the next anchor, so what comes after the user's next message shows under it.
  // `to` undefined: up to the next anchor, or to the end while there is none (`open`).
  // `anchor` names the call, so the next call in the book ends its rows even when it starts
  // at the same seq.
  const rowsView = (roomId, from, to, anchor, activity = true, { live = false } = {}) => {
    const room = rt.roomOf(roomId)
    if (room !== undefined) ensureRoomLog(room)
    const records = rt.ledger.records(bookOf(roomId))
    let end = to
    if (end === undefined) {
      // Live progress keeps its sequence range for ordinary replies. Skill
      // activity uses the relay anchor in both views.
      const at = live || anchor === undefined ? -1 : records.findIndex(record => record.event === 'anchor' && record.id === anchor)
      const next = at === -1
        ? records.filter(record => record.event === 'anchor' && record.from > from).map(record => record.from)
        : [records.slice(at + 1).find(record => record.event === 'anchor')?.from].filter(seq => seq !== undefined)
      if (next.length > 0) end = Math.min(...next) - 1
    }
    // Not the messages the group's own Session shows itself.
    if (!activity) {
      const rows = rt.ledger.range(bookOf(roomId), from, end).filter(record => record.session !== true).map(rowOf).filter(Boolean)
      return { rows, open: end === undefined }
    }
    const rows = []
    const shown = new Set()
    const toolScopes = new Map()
    const toolAnchors = new Set()
    const scopeKey = record => JSON.stringify([record.exchangeId, record.sessionId, record.botId])
    for (const record of records) {
      if (record.event === 'anchor') toolAnchors.add(record.id)
      if (record.kind === SKILL_ACTIVITY && record.event === 'scope') toolScopes.set(scopeKey(record), record)
      if (record.kind === TOOL_ACTIVITY) {
        if (record.event !== 'call' || anchor === undefined || record.anchor !== anchor || !toolAnchors.has(anchor) ||
          toolScopes.get(scopeKey(record))?.anchor !== anchor || !room?.members.includes(record.botId) ||
          rt.isPrivate?.(record.botId)) continue
        const receipt = JSON.stringify([TOOL_ACTIVITY, scopeKey(record), record.id])
        if (shown.has(receipt)) continue
        shown.add(receipt)
        const { callSeq, label, name, target, botId, time } = record
        rows.push({ kind: TOOL_ACTIVITY, id: receipt, callSeq, label, name, ...(target !== undefined && { target }), botId, time })
        continue
      }
      if (record.kind === SKILL_ACTIVITY) {
        if (record.event !== 'load') continue
        const receipt = JSON.stringify([record.exchangeId, record.id])
        if (shown.has(receipt)) continue
        const belongs = anchor === undefined
          ? record.anchor === undefined && record.after >= from - 1 && (end === undefined || record.after <= end)
          : record.anchor === anchor
        if (!belongs) continue
        shown.add(receipt)
        rows.push({ kind: SKILL_ACTIVITY, botId: record.botId, skill: record.name, time: record.time })
      } else if (Number.isInteger(record.seq) && record.seq >= from && (end === undefined || record.seq <= end) && record.session !== true) {
        const row = rowOf(record)
        if (row) rows.push(row)
      }
    }
    return { rows, open: end === undefined }
  }
  const groupRows = (roomId, from, to, anchor) => rowsView(roomId, from, to, anchor, false).rows

  Object.assign(rt, {
    keepGroupLine, dropGroupLines, groupRows, groupRowsView: rowsView, roomHistory,
    roomActivityView: () => Object.fromEntries(Object.values(rt.state.rooms).flatMap(room => {
      const revision = activityRevisions.get(room)
      return revision === undefined ? [] : [[room.id, revision]]
    })),
    roomToolActivity(sessionId, source, activity) {
      const owner = rt.groupOwners.get(sessionId)
      if (source?.kind !== SOURCE_KIND || source.role !== 'room' || typeof source.exchangeId !== 'string' ||
        owner === undefined || owner.roomId !== source.roomId) return
      const { botId, roomId } = owner
      const room = rt.roomOf(roomId)
      if (!room?.members.includes(botId) || rt.isPrivate?.(botId)) return
      const book = bookOf(roomId)
      const records = rt.ledger.records(book)
      const scope = records.findLast(record => record.kind === SKILL_ACTIVITY && record.event === 'scope' &&
        record.exchangeId === source.exchangeId && record.sessionId === sessionId && record.botId === botId)
      if (scope?.anchor === undefined || !records.some(record => record.event === 'anchor' && record.id === scope.anchor) ||
        records.some(record => record.kind === TOOL_ACTIVITY && record.exchangeId === source.exchangeId &&
          record.botId === botId && record.sessionId === sessionId && record.id === activity.id)) return
      const { kind, id, seq: callSeq, label, name, target, time } = activity
      rt.ledger.append(book, { kind, event: 'call', id, label, name, ...(target === undefined ? {} : { target }),
        botId, sessionId, exchangeId: source.exchangeId, anchor: scope.anchor, callSeq, time })
      activityRevisions.set(room, randomUUID())
    },
    skillRoomActivity(sessionId, botId, source) {
      const owner = rt.groupOwners.get(sessionId)
      if (source?.kind !== SOURCE_KIND || source.role !== 'room' || typeof source.exchangeId !== 'string' ||
          owner?.roomId !== source.roomId || owner?.botId !== botId) return
      const room = rt.roomOf(owner.roomId)
      if (!room?.members.includes(botId) || rt.isPrivate?.(botId)) return
      const book = bookOf(room.id)
      const scope = rt.ledger.records(book).findLast(record => record.kind === SKILL_ACTIVITY && record.event === 'scope' &&
        record.exchangeId === source.exchangeId && record.sessionId === sessionId && record.botId === botId)
      if (scope === undefined) return
      return { roomId: room.id, record(id, name, time) {
        // UI records have no room sequence. Room prompts, read cursors and
        // relay tool results use the same line order whether a skill loaded or not.
        rt.ledger.append(book, { kind: SKILL_ACTIVITY, event: 'load', id, name, botId, exchangeId: source.exchangeId,
          after: scope.after, ...(scope.anchor !== undefined && { anchor: scope.anchor }), time })
        activityRevisions.set(room, randomUUID())
      } }
    },
    roomSkillNotice(roomId, botId, text, skill) {
      const room = rt.roomOf(roomId)
      if (room) say(room, { kind: SKILL_NOTICE, botId, text,
        ...(skill?.lineSeqs?.length && { skillName: skill.name, skillLineSeqs: skill.lineSeqs }) })
    },
    roomSkillHandled(roomId, botId, exchangeId) {
      const waiter = rt.roomWaiters.get(exchangeId)
      if (waiter?.roomId === roomId && waiter.botId === botId) waiter.skillHandled()
    },
    logRoom: (room, line) => say(room, line),
    onRoomLine: (listener) => {
      roomLineListeners.add(listener)
      return () => roomLineListeners.delete(listener)
    },
    // The group's own log, for the memory review and read_group_chat: every line, whole.
    groupLinesAfter: async (roomId, since) => rt.ledger.after(bookOf(roomId), since).filter(memberLine).map(withoutPocketFields),
    groupLine: async (roomId, seq) => {
      const record = rt.ledger.record(bookOf(roomId), seq)
      return memberLine(record) ? withoutPocketFields(record) : undefined
    },
    searchGroupLog: async (roomId, query, textOfLine) => rt.ledger.search(bookOf(roomId), query, textOfLine).filter(memberLine).map(withoutPocketFields),
  })

  // The folder a group was set to work in is gone: its members' Sessions move on in
  // the team workspace (parts.js), and the group is told once per folder, so a later
  // round does not say it again. Changing the folder clears the mark (updateRoom).
  // A failed turn stays in the log, so the admin and the other members read on their
  // next turn that the work stopped there and why (#974); the round's row is gone once
  // the round is.
  const noteFailure = (room, member, failure) => {
    const { code, status, message } = failure
    say(room, { who: 'Omni', kind: 'notice', reason: 'failed', names: [member.name], about: member.id, detail: failureLine(failure), code, ...(status ? { status } : {}), message })
  }

  async function roomFolderNotice(roomId, folder) {
    const room = rt.roomOf(roomId)
    if (room === undefined || folder === undefined || room.workDir !== folder || room.folderNotice === folder) return
    room.folderNotice = folder
    say(room, { who: 'Omni', kind: 'notice', reason: 'folder', path: folder })
    await rt.save()
  }
  rt.roomFolderNotice = roomFolderNotice

  // A member's group Session, created on its first turn there. A new one starts with
  // a fresh look at the log and a brief of the member's own chat; the brief is the
  // first message, so it stays fixed and the prefix stays cacheable.
  async function groupSessionFor(room, member) {
    const leave = rt.enterOwnership?.() ?? (() => {})
    try {
      rt.assertShellChoice?.(undefined, member.id)
      room.sessions ??= {}
      const known = room.sessions[member.id]
      if (known !== undefined) {
        await rt.ensureCapabilities(known)
        return { id: known, brief: undefined }
      }
      rt.assertBotRunnerProvider?.(member.model, rt.chatOf(member.id))
      // A saved level DSH no longer offers refuses the member's first turn here before a
      // Session is made for it.
      rt.assertLevelOffered?.(room.permission ?? member.permission)
      const id = await rt.createSession(`${member.name} · ${room.name}`, {
        dir: rt.workDirOf({ botId: member.id, roomId: room.id }), group: true, botId: member.id,
        readScopeSource: rt.sessionOfRoom(room), ...(member.kind === 'dsh' ? { profile: member.profile ?? null } : {}),
      })
      // Its level first, before the Session is the member's: one whose level did not hold is
      // not kept, so the member takes no turn on it and its next turn here makes another.
      try {
        await rt.applyPermission(member, id, room, undefined, { start: true })
      } catch (error) {
        void ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
          .catch(failure => rt.warn('ds-bot: unused group Session of %s in %s not archived: %s', member.name, room.name, failure))
        throw error
      }
      // While the Session was made the member may have left or been deleted, the group been
      // deleted, or another turn made the member's Session first: the new one is not kept.
      // Undefined means the member is gone from the group.
      const gone = rt.roomOf(room.id) !== room || !room.members.includes(member.id) || rt.botOf(member.id) === undefined
      if (gone || room.sessions?.[member.id] !== undefined) {
        void ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
          .catch(error => rt.warn('omni-ui: unused group Session of %s in %s not archived: %s', member.name, room.name, error))
        return gone ? undefined : await groupSessionFor(room, member)
      }
      room.sessions[member.id] = id
      rt.groupOwners.set(id, { botId: member.id, roomId: room.id })
      // Once more now that a change of level reaches it: one picked while the first apply
      // ran went only to the Sessions the group had then.
      try {
        await rt.applyPermission(member, id, room, undefined, { start: true })
        // At Full access with the member's coding CLI not served: not started on another model.
        await rt.assertNotOffCli(member, id)
      } catch (error) {
        if (room.sessions[member.id] === id) delete room.sessions[member.id]
        rt.endGrants?.(id, 'group')
        rt.groupOwners.delete(id)
        void ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
          .catch(failure => rt.warn('ds-bot: unused group Session of %s in %s not archived: %s', member.name, room.name, failure))
        throw error
      }
      // The Session is mapped to its member now, so its Bot is known: the deny list lands
      // before the first turn here, not on the next resolve.
      await rt.applyToolDeny(member, [id])
        .catch(error => rt.warn('ds-bot: tool deny for %s in %s not applied: %s', member.name, room.name, error?.message ?? error))
      delete room.seen[member.id]
      const ref = await rt.desiredModel(member, { sessionId: id, noCommands: rt.botRunnerRequired?.(id) })
      if (ref !== undefined) {
        rt.assertBotRunnerProvider?.(ref, id)
        const effort = await rt.desiredEffort(member, ref)
        try {
          await rt.selectSessionModel(id, { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) })
        } catch (error) {
          rt.warn('ds-bot: model for %s in %s not applied: %s', member.name, room.name, error)
          // The Session is still on the model DSH made it with. At Full access with the member
          // on a coding CLI it is not kept, as one whose level did not hold is not (above).
          try {
            await rt.assertNotOffCli(member, id, undefined, { unselected: true })
          } catch (refused) {
            if (room.sessions[member.id] === id) delete room.sessions[member.id]
            rt.endGrants?.(id, 'group')
            rt.groupOwners.delete(id)
            void ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
              .then(() => rt.releaseSession?.(id, { reason: 'archived' }))
              .catch(failure => rt.warn('ds-bot: unused group Session of %s in %s not archived: %s', member.name, room.name, failure))
            throw refused
          }
        }
      }
      await rt.save()
      // The Session was resolved before the group owned it, so its scoped tools land now.
      await rt.resolveAgent(id)
        .catch(error => rt.warn('omni-ui: scoped tools for %s in %s not applied: %s', member.name, room.name, error))
      await rt.ensureCapabilities(id)
      return { id, brief: await rt.ownChatBrief(member) }
    } finally { leave() }
  }

  // Lines from before the round's opening message are kept apart from this round, so
  // an earlier round (an old count-off, say) never reads as part of the current one.
  // `files` are the files of the lines shown, which go to the member with the prompt.
  // `finished` is what a batch woke the member for (finishedLines): its result lines, the
  // ones the prompt does not show anyway coming after the earlier lines, and the members
  // that finished without a closing message.
  function roomPrompt(room, member, round, slot, finished, brief) {
    const { results, quiet } = finished
    const peers = room.members.filter(id => id !== member.id).map(rt.botOf).filter(Boolean)
      .map(bot => `${bot.name}${rt.isAdminOf(room, bot.id) ? ' (admin)' : ''}`)
    const leads = rt.isAdminOf(room, member.id)
    const lines = unseenLines(room, member.id)
    const earlier = lines.filter(line => line.seq < round.startSeq).slice(-ROOM_EARLIER_MAX)
    const current = lines.filter(line => line.seq >= round.startSeq)
    const owed = results.filter(result => ![...earlier, ...current].some(line => line.seq === result.seq))
    const spokeThisRound = (room.seen[member.id] ?? 0) >= round.startSeq
    const members = `Members: the user${peers.length ? `, ${peers.join(', ')}` : ''} and you${leads ? ' (admin)' : ''}. ${ROOM_CALLS}`
    const notice = room.notice ? `Group notice (shared instructions for every member):\n${room.notice}` : ''
    if (round.kickoff) return { text: [brief, members, notice, leads ? adminNote(room) : '', roomKickoff(rt.uiLanguage?.())].filter(Boolean).join('\n\n'), images: [], files: [] }
    const goal = rt.goalBlock?.(room, member, { nudge: round.goalNudge === true, resume: round.goalResume === true }) ?? ''
    // Members answering in this round are named with the round below.
    const answering = new Set(round.slots.filter(other => other.status === 'speaking').map(other => other.id))
    const working = workingIn(room).filter(item => item.bot.id !== member.id && !answering.has(item.bot.id))
      .map(item => ({ ...item, unread: unreadCount(room, item.bot.id) }))
    const active = activeSkills(member.id)
    const refused = skillRefusals(room, member.id)
    const read = memberText(room, active, refused)
    const remainingRequests = line => groupSkillRequests(line).filter(({ name }) => !refused.get(line.seq)?.has(name))
    const render = line => ({ text: lineText(line, read(line)), names: remainingRequests(line).filter(({ name }) => active.has(name)).map(({ name }) => name) })
    const references = round.shown?.includes(member.id) ? '' : referenceNote(round.references)
    const paragraphs = [
      brief,
      members,
      notice,
      goal,
      leads ? adminNote(room) : '',
      earlier.length ? ['Earlier in the group, before this round (context only):', ...earlier.map(render)] : '',
      owed.length ? ['Results of the work you asked for that the lines here leave out (oldest first):', ...owed.map(result => (result.line
        ? render(result.line)
        : `[${result.name}'s result, message #${result.seq}, is not available here; read_group_chat with seq ${result.seq} reads it]`))] : '',
      quiet.length ? `Finished without a closing message: ${quiet.join(' and ')}. What they said while they worked is their result; read_group_chat reads it.` : '',
      current.length
        ? [`This round so far${spokeThisRound ? ', since your last message' : ', starting with the new message'} (oldest first):`, ...current.map(render)]
        : 'Nothing new in this round since your last message.',
      references,
      working.length > 0 ? `Still at work on what they were asked; each posts here when done: ${working.map(item => `${item.bot.name} (${minutesSince(item.since)} min${item.unread > 0 ? `, with ${item.unread} group message(s) it has not read yet` : ''})`).join(', ')}.` : '',
      ...placeLines(round, slot),
      ROOM_REPLY,
    ].filter(Boolean)
    const blocks = [{ text: '', names: [] }]
    for (const [position, paragraph] of paragraphs.entries()) {
      if (position) blocks.at(-1).text += '\n\n'
      const lines = Array.isArray(paragraph) ? paragraph : [paragraph]
      for (const [index, line] of lines.entries()) {
        if (index) blocks.at(-1).text += '\n'
        if (typeof line === 'string') blocks.at(-1).text += line
        else if (line.names.length) blocks.push(line, { text: '', names: [] })
        else blocks.at(-1).text += line.text
      }
    }
    const shown = [...earlier, ...owed.flatMap(result => result.line ?? []), ...current]
    const requests = new Map()
    for (const line of current) for (const { name, slash } of remainingRequests(line)) {
      const lineSeqs = requests.get(name)?.lineSeqs ?? []
      lineSeqs.push(line.seq)
      requests.set(name, { name, slash, lineSeqs })
    }
    const skillRequests = [...requests.values()]
    const mentioned = room.members.map(rt.botOf).filter(Boolean)
    const skillOnly = skillRequests.length > 0 && !slot.fromBot && !slot.by && !round.goalNudge && !round.goalResume &&
      !owed.length && !quiet.length && !references &&
      current.every(line => {
        if (!groupSkillRequests(line).length || line.files?.length || line.images?.length || line.uploads?.length) return false
        const whole = wholeMemberText(room, line)
        if (whole === undefined) return false
        let ordinary = projectGroupSkillText(line, whole)
        for (const { start, end } of mentionSpans(ordinary, mentioned).reverse()) ordinary = ordinary.slice(0, start) + ordinary.slice(end)
        return emptyAfterSkillCall(ordinary)
      })
    return {
      text: blocks.map(({ text }) => text).join(''),
      images: shown.flatMap(line => line.images ?? []),
      files: shown.flatMap(line => line.files ?? []),
      uploads: shown.flatMap(line => line.uploads ?? []),
      skillRequests,
      ...(skillRequests.length && { skillRoom: skillOnly ? 'only' : 'mixed' }),
      ...(blocks.length > 1 && { skillRoomBlocks: blocks }),
    }
  }

  // The result lines a wake carries, oldest first, one per seq. A line that left the room's
  // log is read from the group's own log.
  async function finishedLines(room, slot) {
    if (slot.finished === undefined) return { results: [], quiet: [] }
    const results = [...new Map(slot.finished.results.map(result => [result.seq, result])).values()].sort((a, b) => a.seq - b.seq)
    const inLog = new Map(room.log.map(line => [line.seq, line]))
    return {
      results: await Promise.all(results.map(async ({ name, seq }) => ({ name, seq, line: inLog.get(seq) ?? await rt.groupLine(room.id, seq).catch(() => undefined) }))),
      quiet: [...new Set(slot.finished.names)].filter(name => !results.some(result => result.name === name)),
    }
  }

  // Where a turn stands in its round: its place in the order when members take turns,
  // or who was called with it and answers at the same time; then the others' latest
  // calls in this round.
  function placeLines(round, slot) {
    const lines = []
    if (slot.ordered) {
      const order = round.slots.filter(other => other.ordered)
      const index = order.indexOf(slot)
      const after = order.length - index - 1
      lines.push(`Members answer this message one at a time: ${order.map(other => slotLabel(other, slot)).join(' → ')}.`,
        `You are number ${index + 1} of ${order.length}. ${index === 0 ? 'Nobody spoke before you' : `${index} went before you`}${after === 0 ? ', and you are the last.' : `; ${after} after you will see your message.`}`)
    } else {
      const together = round.slots.filter(other => other !== slot && other.batch === slot.batch && other.id !== slot.id)
      if (together.length > 0) lines.push(`Called together with you: ${together.map(other => other.name).join(', ')}. You answer at the same time and do not see each other's replies until they post.`)
    }
    const latest = new Map()
    for (const other of round.slots) if (other.id !== slot.id && !(slot.ordered && other.ordered)) latest.set(other.id, other)
    if (latest.size > 0) lines.push(`Also in this round: ${[...latest.values()].map(other => slotLabel(other, slot)).join(', ')}.`)
    return lines
  }

  // Members whose turn or DSH subagent in this group is running, and since when.
  const workingIn = room => room.members.flatMap((id) => {
    const sessionId = room.sessions?.[id]
    const entry = rt.live.get(sessionId)
    const bot = rt.botOf(id)
    if (bot === undefined) return []
    if (entry?.turn !== undefined) return [{ bot, since: entry.since ?? Date.now() }]
    if (sessionId !== undefined && rt.hasSubagents?.(sessionId)) {
      const subSince = rt.roomWorkView?.()?.[room.id]?.find(item => item.botId === id)?.since
      return [{ bot, since: subSince ?? Date.now() }]
    }
    return []
  })
  // How many group lines a member has not been shown yet, counted the same way a
  // round counts the lines it carries over (unseenLines), so the number a speaker
  // reads is the number the member would get. A turn the reply timeout cut short
  // may leave them unread, and the member is never called again: the next speaker
  // is told, so it knows the hand-off it waits on sits behind unread lines.
  const unreadCount = (room, botId) => unseenLines(room, botId).length
  const minutesSince = at => Math.max(1, Math.round((Date.now() - at) / 60000))

  // Bot-to-Bot call batches in groups: when Bot `by` calls one or more members together
  // (`@B @C`), the batch tracks which callees are still working so:
  // 1) a callee that finishes tool work within the round (< 15s) without writing `@by`
  //    still hands the result back to `by` (#619), and
  // 2) when multiple callees work in parallel, `by` is woken once when the last callee
  //    in the batch finishes rather than woken piecemeal on every early reply.
  // A batch belongs to a call, not to the member: a member two Bots called is in both
  // batches, and each finished piece of work settles the batch of the Bot that asked.
  // Calling the same member again settles into the newest batch of that Bot, so a member
  // waits in at most one batch per Bot that called it. Batches are saved with the team
  // (`state.roomBatches`), so who still owes whom survives a restart.
  const batches = () => (rt.state.roomBatches ??= {})
  const saveSoon = () => void rt.save().catch(() => {})
  const batchOf = (roomId, botId, by) => Object.values(batches()).find(batch => batch.roomId === roomId && batch.by === by && batch.pending.includes(botId))
  // Oldest first.
  const batchesOf = (roomId, botId) => Object.values(batches()).filter(batch => batch.roomId === roomId && batch.pending.includes(botId))
  const unpend = (batch, botId) => { batch.pending = batch.pending.filter(id => id !== botId) }

  // At work in the group: a turn or subagent running, a call waiting in a round, or a
  // message on its way to the member's group Session that no turn took up yet (a restart
  // queues the pick-up before the turn starts).
  const activeInRoom = (room, botId) => {
    const sessionId = room.sessions?.[botId]
    if (sessionId !== undefined && (rt.live.get(sessionId)?.turn !== undefined || rt.hasSubagents?.(sessionId) === true)) return true
    if (sessionId !== undefined && (rt.unreadOf?.(sessionId)?.length ?? 0) > 0) return true
    return [...rt.roomProgress.values()].some(round => round.roomId === room.id
      && round.slots.some(slot => slot.id === botId && (slot.status === 'waiting' || slot.status === 'speaking')))
  }

  const registerBatch = (roomId, by, callees) => {
    if (by === undefined || callees.length === 0) return undefined
    // A group that was deleted takes its batches with it, also one whose wake never came.
    for (const [key, old] of Object.entries(batches())) if (rt.roomOf(old.roomId) === undefined) delete batches()[key]
    const batch = {
      key: randomUUID(),
      roomId,
      by,
      pending: callees.map(peer => peer.id),
      done: [],
      // Who finished, by id: a name can change before a restart settles the batch.
      doneIds: [],
      results: [],
      worked: false,
      answered: false,
      at: Date.now(),
    }
    for (const peer of callees) {
      const prev = batchOf(roomId, peer.id, by)
      if (prev === undefined) continue
      unpend(prev, peer.id)
      if (prev.pending.length === 0) {
        batch.done.push(...prev.done)
        batch.doneIds.push(...(prev.doneIds ?? []))
        batch.results.push(...prev.results)
        batch.worked ||= prev.worked
        batch.answered ||= prev.answered
        delete batches()[prev.key]
      }
    }
    batches()[batch.key] = batch
    saveSoon()
    return batch.key
  }

  const pruneBatchPending = (room, batch) => {
    for (const otherId of batch.pending) {
      if (!room.members.includes(otherId) || !activeInRoom(room, otherId)) unpend(batch, otherId)
    }
  }

  // The batch a call of the round settles into: its own, or when a later call of the same
  // Bot took the member over, the newest one of that Bot.
  const batchOfSlot = (roomId, slot) => (slot.batchKey === undefined ? undefined : batches()[slot.batchKey]) ?? batchOf(roomId, slot.id, slot.by)
  const markSlotWorked = (roomId, slot) => {
    const batch = batchOfSlot(roomId, slot)
    if (batch !== undefined && !batch.worked) {
      batch.worked = true
      saveSoon()
    }
  }

  // The batch the turn with trigger `info` answers. The call names who asked; a turn that
  // names nobody (not a call of the group) answers the oldest batch the member is in.
  const batchOfTurn = (roomId, botId, info) => (info?.askedBy !== undefined ? batchOf(roomId, botId, info.askedBy) : undefined)
    ?? (info?.role !== 'room' ? batchesOf(roomId, botId)[0] : undefined)

  // The member's work for one batch is over. A batch whose wake is posted to the group
  // (`keep`) stays until that post, the last one that names it, is taken in (closeBatch),
  // because the lines of its results are only known then.
  const leaveBatch = (room, batch, botId, { keep = false } = {}) => {
    unpend(batch, botId)
    pruneBatchPending(room, batch)
    if (batch.pending.length === 0) {
      if (!keep) delete batches()[batch.key]
      void rt.goalSettled?.(room).catch(error => rt.warn('omni-ui: goal settle in %s failed: %s', room.name, error))
    }
    saveSoon()
  }
  const closeBatch = (key) => {
    if (key !== undefined && batches()[key]?.pending.length === 0) {
      delete batches()[key]
      saveSoon()
    }
  }
  const recordResult = (key, name, seq) => {
    const batch = key === undefined ? undefined : batches()[key]
    if (batch === undefined) return
    batch.results.push({ name, seq })
    saveSoon()
  }
  // What a finished batch tells the Bot that asked: who finished and where their results are.
  const wakeOf = (key) => {
    const batch = key === undefined ? undefined : batches()[key]
    return batch !== undefined && batch.pending.length === 0 && batch.done.length > 0 ? { names: [...batch.done], results: [...batch.results] } : undefined
  }
  // After a restart, once interrupted turns are picked up: a member that does not work for
  // a batch now never will. The batch settles without it, and one whose work got done
  // wakes the Bot that asked, once, with the results it has.
  rt.settleRoomBatches = async () => {
    if (rt.readOnly?.() !== undefined) return
    let changed = false
    for (const batch of Object.values(batches())) {
      const room = rt.roomOf(batch.roomId)
      if (room === undefined || rt.botOf(batch.by) === undefined) {
        delete batches()[batch.key]
        changed = true
        continue
      }
      const before = batch.pending.length
      pruneBatchPending(room, batch)
      if (batch.pending.length > 0) continue
      changed ||= before > 0
      const members = room.members.map(rt.botOf).filter(Boolean)
      // The post that wakes the caller comes from a member that finished, else from any
      // other member: the results are in the batch, whoever carries them.
      const doneIds = batch.doneIds ?? []
      const last = members.find(bot => bot.id === doneIds.at(-1)) ?? members.find(bot => doneIds.includes(bot.id))
        ?? members.find(bot => bot.name === batch.done.at(-1)) ?? members.find(bot => bot.id !== batch.by)
      if (!room.members.includes(batch.by) || batch.done.length === 0 || last === undefined || !batch.worked || batch.answered) {
        delete batches()[batch.key]
        changed = true
        continue
      }
      await postToRoom(room, last, '', { late: true, done: true, askedBy: batch.by, batch: batch.key, batchEnd: true })
        .catch((error) => {
          delete batches()[batch.key]
          rt.warn('omni-ui: a batch in %s left by a restart did not wake its caller: %s', room.name, error)
        })
    }
    if (changed) saveSoon()
  }
  const finishedNote = names => `${names.join(' and ')} finished the work you asked for`
  const giveResults = (round, botId, wake) => {
    const slot = round.slots.findLast(other => other.id === botId && other.status === 'waiting')
    if (slot === undefined) return
    slot.finished = slot.finished === undefined ? wake
      : { names: [...new Set([...slot.finished.names, ...wake.names])], results: [...slot.finished.results, ...wake.results] }
  }

  // The member is gone, stopped or failed for good: it leaves every batch it was in.
  const dropMemberFromBatch = (room, botId) => {
    const owed = batchesOf(room.id, botId)
    for (const batch of owed) leaveBatch(room, batch, botId)
    return owed
  }

  // A member's message in the round, for the members after it and the user.
  const postInRound = (room, member, text, duration) => {
    say(room, { who: member.name, botId: member.id, text, senderSessionId: room.sessions?.[member.id] ?? rt.chatOf?.(member.id), ...(duration === undefined ? {} : { duration }) })
    void rt.save().catch(() => {})
    return room.seq
  }

  // One member turn inside the room; resolves to its final text, `{ failure }` when its
  // model call failed, `{ missed }` when it went quiet for too long, `{ approval }` when
  // it waits for the user's approval, `{ working }` when it goes on working without the
  // round, or null when the round was stopped. The wait restarts on each event of the
  // member's Session, so a member at work is never cut off. `by` is the member that
  // called it, which answers what the turn posts after the round moved on. What the
  // member writes before its last step is posted at once and collected in `said`, and
  // `heard` takes each such line once it is posted.
  async function roomTurn(room, member, sessionId, prompt, signal, round, slot, said, heard, onWork) {
    if (signal.aborted) return null
    const startedAt = Date.now()
    const exchangeId = randomUUID()
    // The relay that queued this slot owns its activity even if a newer one
    // opens before dispatch.
    const { by, note = 'your turn', relayAnchor } = slot
    try {
      const book = bookOf(room.id)
      rt.ledger.append(book, { kind: SKILL_ACTIVITY, event: 'scope', exchangeId, sessionId, botId: member.id,
        after: room.seq, ...(relayAnchor !== undefined && { anchor: relayAnchor }) })
    } catch (error) {
      try { rt.warn('Skills room activity could not be scoped: %s', error) } catch {}
    }
    const turn = { botId: member.id, sessionId, exchangeId }
    const { started } = round
    started.push(turn)
    // The read position is the one of this turn's start, and moves only when the
    // delivery lands: a delivery that failed leaves the member where it was.
    const seenAt = room.seq
    const seenBefore = room.seen[member.id]
    let skillHandled = false
    // Checked before the delivery, which may start the turn at once.
    const busy = rt.live.get(sessionId)?.turn !== undefined || rt.hasSubagents?.(sessionId) === true
    const done = new Promise((resolve) => {
      let timer
      let grace
      const finish = (value) => {
        clearTimeout(timer)
        clearTimeout(grace)
        rt.roomWaiters.delete(exchangeId)
        resolve(value)
      }
      const touch = () => {
        clearTimeout(timer)
        timer = setTimeout(() => finish({ missed: true }), ROOM_REPLY_TIMEOUT_MS)
      }
      const work = () => {
        onWork()
        grace ??= setTimeout(() => finish({ working: true }), ROOM_WORK_GRACE_MS)
      }
      const say = (raw) => {
        const step = stripOwnName(member.name, raw)
        if (isPass(step)) return
        said.push(step)
        postInRound(room, member, step, Date.now() - startedAt)
        heard(step)
      }
      touch()
      rt.roomWaiters.set(exchangeId, { sessionId, botId: member.id, roomId: room.id, resolve: finish, fail: failure => finish({ failure }), touch, work, say, approval: () => finish({ approval: true }),
        skillHandled: () => { skillHandled = true },
      })
      signal.addEventListener('abort', () => finish(null), { once: true })
    })
    try {
      await rt.deliver({ ...prompt, toId: member.id, sessionId, role: 'room', roomId: room.id, exchangeId, note, steer: busy, userOriginated: round.userMessage === true, ...(by ? { askedBy: by } : {}) })
      // The prompt reached the member: its read position moves on.
      room.seen[member.id] = seenAt
      // Still held by an earlier request: this turn cannot start until the user answers.
      if (rt.waitsForApproval?.(sessionId)) rt.roomWaiters.get(exchangeId)?.approval()
      // Still at earlier work: the call steers it at its next step; the round goes on.
      else if (busy) rt.roomWaiters.get(exchangeId)?.resolve({ working: true })
    } catch (error) {
      rt.warn('omni-ui: group delivery to %s failed: %s', member.name, error)
      // A delivery that failed is not a pass: the round shows it. Nothing here can
      // repair a lost Session, so the member's next turn in the group starts a new one.
      const lost = lostSession(error)
      if (lost && room.sessions?.[member.id] === sessionId) {
        rt.retireGroupSession(room, member.id, { bot: member })
        void rt.save().catch(() => {})
      }
      rt.roomWaiters.get(exchangeId)?.fail({ code: lost ? 'SESSION_RESET' : 'SESSION', message: String(error?.message ?? error).slice(0, 300) })
    }
    const reply = await done
    // A turn that ended leaves nothing for a stop to cancel.
    if ((typeof reply === 'string' || reply?.failure !== undefined) && !rt.hasSubagents?.(sessionId)) started.splice(started.indexOf(turn), 1)
    if (skillHandled && typeof reply === 'string' && isPass(reply)) {
      // The host answered the skill call. This member has yet to read any of the
      // earlier room context that came with that delivery.
      if (room.seen[member.id] === seenAt) {
        if (seenBefore === undefined) delete room.seen[member.id]
        else room.seen[member.id] = seenBefore
      }
      return { skillHandled: true }
    }
    if (reply === null || typeof reply === 'object') return reply
    return stripOwnName(member.name, String(reply ?? '').trim())
  }

  // A member that reaches its context limit mid-turn goes on in a fresh Session, so a
  // waiter is also found by the member and group that Session now speaks for.
  const waitersOf = (sessionId) => {
    const owner = rt.groupOwners.get(sessionId)
    return [...rt.roomWaiters.values()].filter(waiter => waiter.sessionId === sessionId
      || (owner !== undefined && waiter.botId === owner.botId && waiter.roomId === owner.roomId))
  }
  rt.touchRoomTurn = (sessionId) => { for (const waiter of waitersOf(sessionId)) waiter.touch() }
  rt.failRoomTurn = (sessionId, failure) => {
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.fail(failure)
    return waiters.length > 0
  }
  rt.yieldRoomTurn = (sessionId) => { for (const waiter of waitersOf(sessionId)) waiter.approval() }
  // The team's own tools are quick, but for the slow ones; any other tool is the start of work.
  const QUICK_TOOLS = new Set(TEAM_TOOLS.filter(name => !SLOW_TEAM_TOOLS.includes(name)))
  rt.workRoomTurn = (sessionId, tool) => {
    if (QUICK_TOOLS.has(tool)) return
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.work()
    // A member that gave up its place in the round (it waits for an approval, or the round
    // moved on) still works for the call its turn answers.
    const owner = rt.groupOwners.get(sessionId)
    if (waiters.length > 0 || owner === undefined) return
    const batch = batchOfTurn(owner.roomId, owner.botId, rt.live.get(sessionId)?.info)
    if (batch !== undefined) batch.worked = true
  }
  // The group Session's inbox changed: a running round looks for the user's messages
  // once DSH has finished the change.
  rt.nudgeRoom = (roomId) => {
    for (const round of rt.roomProgress.values()) {
      if (round.roomId === roomId) setImmediate(() => round.nudge?.())
    }
  }

  // Calls members into a round; the members one call names share a batch. Ordered calls
  // (a plain message everyone answers in turn) go ahead of the ordered calls still
  // waiting, in their own order; the others start as soon as their member is free. A
  // member still waiting is called once, with the newest note: an ordered call moves
  // it up the order, any other call lets it start at once. A call of another Bot stays
  // a call of its own, so that Bot is woken for its own work. `by` is the calling
  // member, if a member called.
  function callIn(round, callees, note, by, { ordered = false, relayAnchor = round.relayAnchor } = {}) {
    if (callees.length === 0) return
    round.batches = (round.batches ?? 0) + 1
    const batchKey = registerBatch(round.roomId, by, callees)
    let last
    for (const peer of callees) {
      const waiting = round.slots.findIndex(slot => slot.id === peer.id && slot.status === 'waiting' && (by === undefined || slot.by === undefined || slot.by === by))
      const moves = waiting === -1 || (ordered && round.slots[waiting].ordered === true)
      const slot = waiting === -1 ? { id: peer.id, name: peer.name, status: 'waiting' } : round.slots[waiting]
      if (moves && waiting !== -1) round.slots.splice(waiting, 1)
      slot.note = note
      slot.relayAnchor = relayAnchor
      slot.batch = round.batches
      if (batchKey !== undefined) slot.batchKey = batchKey
      if (by === undefined) delete slot.by
      else slot.by = by
      if (!moves) slot.ordered = false
      else if (!ordered) round.slots.push(slot)
      else {
        slot.ordered = true
        const queue = round.slots.findIndex(other => other.ordered && other.status === 'waiting')
        round.slots.splice(last ? round.slots.indexOf(last) + 1 : queue === -1 ? round.slots.length : queue, 0, slot)
        last = slot
      }
    }
    round.nudge?.()
  }

  // Whether a waiting call can start now: its member answers nothing else in this
  // round, and an ordered call waits for the ordered calls before it.
  const startable = (round, slot) => {
    if (slot.status !== 'waiting' || round.slots.some(other => other.id === slot.id && other.status === 'speaking')) return false
    if (!slot.ordered) return true
    const at = round.slots.indexOf(slot)
    return round.slots.every((other, index) => !other.ordered || other === slot || (other.status !== 'speaking' && !(other.status === 'waiting' && index < at)))
  }

  // Calls the idle ping-pong guard parked (`idle`) run once the user writes: in the
  // round the user's message opens, or in the running round that takes it in.
  // LEGACY: groups used to park Bot calls past a relay limit until the user went on;
  // calls still parked from then run in the group's next round. Either way they join
  // the round's speakers, and one already waiting in the round is not called twice.
  const releaseParked = (room, round) => {
    const parked = room.paused ?? []
    const due = parked.filter(entry => entry.idle !== true || round.userMessage === true)
    if (due.length === 0) return
    const left = parked.filter(entry => !due.includes(entry))
    if (left.length > 0) room.paused = left
    else delete room.paused
    for (const entry of due) {
      if (round.slots.some(slot => slot.id === entry.id && slot.status === 'waiting')) continue
      const peer = rt.botOf(entry.id)
      const batchKey = peer && entry.by !== undefined ? registerBatch(room.id, entry.by, [peer]) : undefined
      round.batches = (round.batches ?? 0) + 1
      round.slots.push({
        id: entry.id, name: entry.name, status: 'waiting', batch: round.batches,
        relayAnchor: entry.relayAnchor ?? round.relayAnchor,
        ...(batchKey !== undefined ? { batchKey } : {}),
        ...(entry.note !== undefined ? { note: entry.note } : {}),
        ...(entry.by !== undefined ? { by: entry.by } : {}),
      })
    }
  }

  // The user's messages waiting in the group Session's inbox while a round runs, from
  // the composer whether it queued or steered them. Images and chat references are
  // only read when the Session takes the message itself, so a message with either
  // stays for the next round, and so does everything after it in that list.
  const waitingLines = agent => ['nextStep', 'nextTurn'].flatMap((list) => {
    const lines = []
    for (const message of agent?.inbox?.[list] ?? []) {
      if (message.source?.kind !== 'user') continue
      const content = Array.isArray(message.content) ? message.content : []
      const text = textOf(content)
      if (text === '' || content.some(block => block?.type !== 'text') || text.includes('dsh-session:')) break
      const admitted = rt.admittedPrincipal?.(message.source)
      lines.push({ id: message.id, text, exchangeId: message.source?.exchangeId,
        humanSecretInput: rt.humanSecretAdmission?.witnessRoom(agent.session, message, true),
        ...(viaOf(message.source) ? { via: viaOf(message.source) } : {}),
        ...(isPhoneRequest(message.source?.rpcId) ? { requestId: message.source.rpcId } : {}),
        ...(message.source?.outside === true ? { outside: true } : {}),
        ...(message.source?.principal !== undefined ? { principal: message.source.principal } : {}),
        ...(message.source?.principalRole !== undefined ? { principalRole: message.source.principalRole }
          : admitted?.role !== undefined ? { principalRole: admitted.role } : {}),
        ...(message.source?.tainted === true ? { tainted: true } : {}) })
    }
    return lines
  })

  // Messages the user sent while this round is running post into the log at once, so
  // every turn that starts from now on sees them. The members the message's own round
  // would open with answer it inside this round, as soon as they are free. Each message
  // leaves the Session's inbox, so it does not open another round when this one ends.
  function drainRoomInbox(room, round, agent) {
    // The greeting's prompt tells the admin the user has not written yet.
    if (round.kickoff) return
    // A message that carries a sign-in code the chat showed leaves the inbox and goes no
    // further: not into the room's log, a reply or a member's prompt (cli-login.js; the
    // group Session's own step drops it the same way when no round runs).
    const lines = waitingLines(agent).filter((line) => {
      if (rt.loginTextMatches?.(line.text) !== true) return agent.inbox.remove(line.id)
      agent.inbox.remove(line.id)
      if (typeof line.exchangeId === 'string' && line.exchangeId !== '') {
        try { rt.forgetDelivery?.(line.exchangeId) } catch {}
      }
      rt.warn('ds-bot: a message in %s carried a sign-in code and was not sent', agent.id)
      return false
    })
    if (lines.length === 0) return
    unpauseRoomIdle(room)
    round.userMessage = true
    rt.goalUserMessage?.(room.id)
    const members = room.members.map(rt.botOf).filter(Boolean)
    for (const line of lines) {
      const skillRequests = requestedSkills([{ type: 'text', text: line.text }])
      say(room, { who: 'User', text: line.text, ...(skillRequests.length ? { skillRequests } : {}), ...(line.via ? { via: line.via } : {}), ...(line.requestId ? { requestId: line.requestId } : {}), ...(line.outside ? { outside: true } : {}), ...(line.principal !== undefined ? { principal: line.principal } : {}), ...(line.principalRole !== undefined ? { principalRole: line.principalRole } : {}), ...(line.tainted ? { tainted: true } : {}) }, line.humanSecretInput)
      const { all, found } = mentionsIn(line.text, members)
      const note = all || found.length > 0 ? 'the user mentioned you' : 'new message from the user'
      const { speakers, ordered } = openingCall(room, { text: line.text })
      callIn(round, speakers, note, undefined, { ordered })
    }
    releaseParked(room, round)
    void rt.save().catch(() => {})
  }

  // Consecutive idle steps in this room since the user last wrote here or a member worked
  // (#853). A step is one Bot turn that used no tool: the post that opens a round is not
  // a step of its own, so a round and the answer it gets count once. The count lives on
  // the room, because a group that ends one round per status post would start again from
  // zero every time and never reach the limit.
  const countIdleStep = (room) => {
    if (room.idlePaused !== undefined) return
    room.idleRelays = (room.idleRelays ?? 0) + 1
  }
  // Work or new content clears the streak, so a group that is working is never paused.
  // It does not lift a pause already in place: that is the user's to lift (#853).
  const clearIdleStreak = (room) => {
    if (room.idlePaused !== undefined) return
    if (room.idleRelays !== undefined) delete room.idleRelays
  }
  // The user's own message lifts a pause.
  const unpauseRoomIdle = (room) => {
    if (room.idleRelays !== undefined) delete room.idleRelays
    if (room.idlePaused !== undefined) delete room.idlePaused
  }
  // Whether an idle step must wait for the user: the room is paused, or this step reaches
  // the limit. Every call it would have made waits in `room.paused` and runs after the
  // user's message, so a call is held back, never dropped: the members it named, the
  // members a "@all" called, and the members an automatic round would have called. The
  // group hears about the pause once.
  function holdIdleCalls(room, round, member, callees, { named = [], all = false, relayAnchor = round.relayAnchor } = {}) {
    if (room.idlePaused === undefined && (room.idleRelays ?? 0) < ROOM_IDLE_RELAY_LIMIT) return false
    if (room.idlePaused === undefined) room.idlePaused = { from: member.id, count: room.idleRelays ?? ROOM_IDLE_RELAY_LIMIT, noticed: false }
    if (callees.length > 0) {
      const parked = room.paused ?? []
      for (const peer of callees) {
        if (parked.some(entry => entry.id === peer.id)) continue
        const note = named.includes(peer) ? `${member.name} mentioned you` : all ? `${member.name} called everyone` : `${member.name} posted in the group`
        parked.push({ id: peer.id, name: peer.name, note, by: member.id, idle: true,
          ...(relayAnchor !== undefined && { relayAnchor }) })
      }
      room.paused = parked
    }
    announceRoomIdlePaused(room, round, member, callees)
    return true
  }
  function announceRoomIdlePaused(room, round, member, callees) {
    if (room.idlePaused === undefined || room.idlePaused.noticed === true) return
    room.idlePaused.noticed = true
    const names = callees.map(peer => peer.name)
    say(room, { who: 'Omni', kind: 'notice', reason: 'paused', idle: true, from: member.name, about: member.id, count: room.idlePaused.count ?? ROOM_IDLE_RELAY_LIMIT, limit: ROOM_IDLE_RELAY_LIMIT, names })
    void rt.save().catch(() => {})
  }

  // The members a member's message calls: those it names with @, or everyone when the
  // admin writes "@all" (only the admin, so a member cannot set off a storm). A turn
  // calls each member once, however many of its lines name it.
  // Every 0-tool status step counts toward the room's idle rounds, also one that names
  // nobody: that step is what a group answering itself runs on. Once the room is paused
  // (or this step reaches the limit) the calls it would make wait for the user.
  function callFrom(room, round, member, text, called, { worked = false, byBot = false, relayAnchor } = {}) {
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const others = everyone.filter(other => other.id !== member.id)
    const { all, found: named } = mentionsIn(text, everyone)
    const found = named.filter(other => other.id !== member.id)
    const callees = (rt.isAdminOf(room, member.id) && all ? [...found, ...others.filter(other => !found.includes(other))] : found)
      .filter(peer => !called.has(peer.id))
    // Counted before the callers below, because a status post calls nobody at all.
    let idleStep = false
    if (worked) {
      clearIdleStreak(room)
    } else if (byBot) {
      const history = round.botBodies?.get(member.id) ?? []
      const norm = normalizeRelayBody(text, everyone)
      if (norm !== '') (round.botBodies ??= new Map()).set(member.id, [...history, norm])
      idleStep = isIdleRelayText(text, everyone, history)
      if (idleStep) countIdleStep(room)
      else clearIdleStreak(room)
    } else {
      const norm = normalizeRelayBody(text, everyone)
      if (norm !== '') (round.botBodies ??= new Map()).set(member.id, [...(round.botBodies?.get(member.id) ?? []), norm])
    }
    for (const peer of callees) called.add(peer.id)
    if (byBot && idleStep && holdIdleCalls(room, round, member, callees, { named, all, relayAnchor })) return
    if (callees.length === 0) return
    callIn(round, callees, `${member.name} mentioned you`, member.id, { relayAnchor })
    // An @Name from the admin hands the member its goal task.
    if (rt.isAdminOf(room, member.id)) for (const peer of callees) rt.goalTaskWorking?.(room.id, peer.id)
  }

  // A round runs every call that can start, and wakes when a turn ends, a call comes
  // in, the user writes or the round is stopped. It ends when no turn runs and no call
  // or message waits. The inbox check keeps a message sent during the last turn inside
  // this round.
  async function runRound(room, round, signal, agent) {
    const turns = new Set()
    let due = true
    let wake = () => {}
    round.nudge = () => { due = true; wake() }
    signal.addEventListener('abort', round.nudge, { once: true })
    while (!signal.aborted) {
      if (!due) await new Promise((resolve) => { wake = resolve })
      due = false
      if (signal.aborted) break
      drainRoomInbox(room, round, agent)
      for (const slot of round.slots) {
        if (!startable(round, slot)) continue
        const turn = memberTurn(room, round, slot, signal)
          .catch(error => rt.warn('omni-ui: group turn of %s in %s failed: %s', slot.name, room.name, error))
          .finally(() => { turns.delete(turn); round.nudge() })
        turns.add(turn)
      }
      // The greeting round leaves the user's messages for a round of their own.
      if (turns.size === 0 && !round.slots.some(slot => slot.status === 'waiting') && (round.kickoff || waitingLines(agent).length === 0)) break
    }
    // The loop is over: it takes no more calls. Marked before the first await, so a relay
    // that waited for this round's `ready` (settled just before the loop ran) always sees
    // it and sends its call to the group's next round, not into a loop that has ended.
    round.closed = true
    await Promise.allSettled([...turns])
    delete round.nudge
    // The admin was alone with the user's message and passed: the round ends with
    // nothing said. The group says so once, so the user knows to call a member.
    const admin = round.slots.find(slot => slot.id === round.soleAdmin?.id)
    const alone = admin?.status === 'passed' && !admin.skillHandled
    // An answer that came, or is still coming, means the round is not left silent.
    const answered = round.slots.some(slot => ['posted', 'working', 'waiting-approval'].includes(slot.status))
    if (alone && !answered) {
      say(room, { who: 'Omni', kind: 'notice', reason: 'admin-passed', names: [round.soleAdmin.name], about: round.soleAdmin.id })
      await rt.save()
    }
  }

  // One call's turn in the round. Its status says how it ended; what it says calls
  // members as soon as each line is posted.
  async function memberTurn(room, round, slot, signal) {
    const member = rt.botOf(slot.id)
    // Settings may change mid-round, for example when the admin removes someone.
    if (member === undefined || !room.members.includes(slot.id)) {
      slot.status = 'left'
      dropMemberFromBatch(room, slot.id)
      return
    }
    slot.status = 'speaking'
    let session
    try {
      session = await groupSessionFor(room, member)
    } catch (error) {
      rt.warn('omni-ui: group Session for %s in %s failed: %s', member.name, room.name, error)
      slot.status = 'failed'
      const own = batchOfSlot(room.id, slot)
      if (own !== undefined) leaveBatch(room, own, member.id)
      round.failed.push(member.name)
      const code = error?.code === NO_BOT_RUNNER ? NO_BOT_RUNNER : error?.levelNotSet === true ? 'PERMISSION' : 'SESSION'
      noteFailure(room, member, { code, message: String(error?.message ?? error).slice(0, 300) })
      return
    }
    if (session === undefined) {
      slot.status = 'left'
      dropMemberFromBatch(room, member.id)
      return
    }
    const finished = await finishedLines(room, slot)
    if (unseenLines(room, member.id).some(lineTainted) || finished.results?.some(item => item.line && lineTainted(item.line))) {
      rt.markTainted?.(session.id, 'group-room-log')
    }
    const prompt = roomPrompt(room, member, round, slot, finished, session.brief)
    round.shown?.push(member.id)
    const said = []
    // The log lines this turn posted: its result for the Bot that called it.
    const posted = []
    const called = new Set()
    const startedAt = Date.now()
    let worked = false
    // A step answers a Bot when a Bot called it: by name, or the round a Bot's own post
    // opened (#853).
    const answeredBot = slot.by !== undefined || slot.fromBot === true
    const { relayAnchor } = slot
    const onWork = () => {
      worked = true
      slot.worked = true
      clearIdleStreak(room)
      markSlotWorked(room.id, slot)
    }
    const reply = await roomTurn(
      room, member, session.id, prompt, signal, round, slot, said,
      (line) => {
        posted.push(room.seq)
        callFrom(room, round, member, line, called, { worked, byBot: answeredBot, relayAnchor })
      },
      onWork,
    )
    // What stopped the turn on a permission (stops.js), each as a row of the round.
    for (const stop of rt.stopsIn?.(session.id, startedAt) ?? []) {
      say(room, { who: member.name, botId: member.id, kind: 'permission-stop', why: stop.why, count: stop.count, time: stop.last })
    }
    const final = typeof reply === 'string' && !isPass(reply) ? reply : undefined
    const subRunning = rt.hasSubagents?.(session.id) === true
    if (reply?.failure !== undefined) {
      // Not a pass: the user sees why the member is silent, and the round goes on.
      slot.status = 'failed'
      round.failed.push(member.name)
      noteFailure(room, member, reply.failure)
    } else if (reply?.approval) {
      // The member's turn goes on in the background and posts when it ends.
      slot.status = 'waiting-approval'
      say(room, { who: member.name, botId: member.id, kind: 'approval' })
    } else if (reply?.working) {
      slot.status = 'working'
      markSlotWorked(room.id, slot)
      say(room, { who: member.name, botId: member.id, kind: 'working' })
    } else if (subRunning) {
      if (final !== undefined) {
        postInRound(room, member, final, Date.now() - startedAt)
        callFrom(room, round, member, final, called, { worked: true, byBot: answeredBot, relayAnchor })
      }
      slot.status = 'working'
      markSlotWorked(room.id, slot)
      say(room, { who: member.name, botId: member.id, kind: 'working' })
    } else if (final !== undefined || (typeof reply === 'string' && said.length > 0)) {
      slot.status = 'posted'
      if (final !== undefined) {
        posted.push(postInRound(room, member, final, Date.now() - startedAt))
        callFrom(room, round, member, final, called, { worked, byBot: answeredBot, relayAnchor })
      }
    } else if (reply?.skillHandled) {
      slot.status = 'passed'
      slot.skillHandled = true
    } else {
      slot.status = reply === null ? 'cancelled' : typeof reply === 'string' ? 'passed' : 'missed'
      round.passed.push(member.name)
      if (reply?.missed) {
        // The round moved on without this member: the log shows the call and then
        // silence, which reads as a lost message. The group is told the baton was
        // dropped, and what brings the member back.
        say(room, { who: 'Omni', kind: 'notice', reason: 'missed', names: [member.name], about: member.id, minutes: Math.round(ROOM_REPLY_TIMEOUT_MS / 60000) })
      }
    }
    // A result the admin asked for reports its goal task; a failed model call puts it back.
    if (slot.status === 'posted' && slot.by === room.admin && final !== undefined) rt.goalTaskReported?.(room.id, member.id)
    if (reply?.failure !== undefined) rt.goalTaskReset?.(room.id, member.id, 'Could not finish: its model call failed')
    // Yielding to work, approval or an unanswered turn keeps the task pending.
    if (['posted', 'passed', 'failed', 'left', 'cancelled'].includes(slot.status)) {
      const batch = batchOfSlot(room.id, slot)
      if (batch !== undefined) {
        if (slot.status === 'posted') {
          batch.done.push(member.name)
          batch.doneIds.push(member.id)
          batch.results.push(...posted.map(seq => ({ name: member.name, seq })))
          if (called.size > 0) batch.answered = true
          if (worked) batch.worked = true
        }
        leaveBatch(room, batch, member.id)
        if (batch.pending.length === 0 && batch.done.length > 0 && batch.worked && !batch.answered && !signal.aborted) {
          const caller = rt.botOf(batch.by)
          const wake = { names: [...batch.done], results: [...batch.results] }
          // A caller still waiting in this round starts with the results. One still in its
          // own turn cannot see them, so it answers in a turn after that one.
          if (caller !== undefined && room.members.includes(caller.id)) {
            if (!round.slots.some(other => other.id === caller.id && other.status === 'waiting')) callIn(round, [caller], finishedNote(wake.names), undefined, { relayAnchor })
            giveResults(round, caller.id, wake)
          }
        }
      }
    }
  }

  // A round runs in Omni, not inside the group_relay call that opened it: the call ends
  // at once, so DSH neither cuts a long round short (PTC) nor holds the group's Session.
  // One round runs in a group at a time; what comes in meanwhile joins it (joinRound) or
  // waits for the next one (laterPosts).
  const laterPosts = new Map()
  // Groups whose round has ended but still finishes (goal check, save, reports): the group
  // stays taken until it hands what waits on to the next round, so no second round starts.
  const finalizing = new Set()
  let disposed = false
  rt.roomActive = roomId => runningRound(roomId) !== undefined || finalizing.has(roomId)
  // The rounds of each group until they are all the way done, saves and reports included.
  const roundRuns = new Map()
  rt.roomRounds = roomId => [...(roundRuns.get(roomId) ?? [])]
  const runningRound = roomId => [...rt.roomProgress.values()].find(round => round.roomId === roomId)
  // Stops the round running in a group, with the member turns it started.
  // A round still finishing is stopped too: what waits on it then waits for the group's
  // next message instead of starting.
  const stoppedFinishing = new Set()
  rt.stopRoomRound = (roomId) => {
    const round = runningRound(roomId)
    round?.abort.abort()
    if (finalizing.has(roomId)) stoppedFinishing.add(roomId)
    return round !== undefined || finalizing.has(roomId)
  }
  // A call that comes in while a round runs joins it: the user's messages are answered in
  // it, a Bot's post calls its members in it. A goal post, a greeting, a message with
  // images or chat references, or anything while the greeting round runs, opens the next
  // round instead.
  async function joinRound(room, running, posts) {
    const round = running.starting ? await running.ready : running
    if (round === undefined) {
      startRound(room, posts, await rt.resolveAgent(rt.sessionOfRoom(room)))
      return
    }
    // The round ended before this call was taken in. What it brought waits for the
    // group's next round, the same place a call that lands while a round finishes waits;
    // it is never appended to a loop that is over.
    if (round.closed === true) {
      if (posts.length > 0) {
        if (rt.roomActive(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
        else startRound(room, posts, await rt.resolveAgent(rt.sessionOfRoom(room)))
      }
      return
    }
    const members = room.members.map(rt.botOf).filter(Boolean)
    for (const post of posts) {
      if (post.logged !== undefined) continue
      const own = round.kickoff || post.kickoff || post.goal !== undefined || post.images !== undefined || (post.references?.length ?? 0) > 0
      if (own) {
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), post])
        continue
      }
      const sender = post.botId === undefined ? undefined : rt.botOf(post.botId)
      if (sender !== undefined) {
        const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
        if (post.failed !== undefined) round.failed.push(sender.name)
        else if (post.resumed || post.stopped || post.done) say(room, { who: sender.name, botId: sender.id,
          kind: post.done ? 'done' : post.stopped ? 'stopped' : post.again ? 'cut' : 'resumed', text: '',
          ...(post.tainted === true ? { tainted: true } : {}),
          ...(post.resumedByUpdate ? { resumedByUpdate: true } : {}) })
        else {
          say(room, { who: sender.name, botId: sender.id, ...(post.fromSessionId ? { senderSessionId: post.fromSessionId } : {}), ...(post.tainted === true ? { tainted: true } : {}), text, ...(post.files === undefined ? {} : { files: post.files }), ...(post.files?.length ? captionOf(post) : {}), session: true })
          if (post.batch !== undefined && text !== '') recordResult(post.batch, sender.name, room.seq)
        }
        callPost(room, round, sender, post.text ?? '', post)
        if (post.batchEnd) closeBatch(post.batch)
        continue
      }
      if (post.botId !== undefined) continue
      // The user's message, as one the round takes in from the Session's inbox.
      const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      say(room, {
        who: 'User',
        text,
        ...(post.skillRequests?.length ? { skillRequests: post.skillRequests } : {}),
        ...(post.files === undefined ? {} : { files: post.files }),
        ...(post.files?.length ? { caption: post.text ?? '' } : {}),
        ...(post.uploads === undefined ? {} : { uploads: post.uploads }),
        ...(post.via === undefined ? {} : { via: post.via }),
        ...(isPhoneRequest(post.requestId) ? { requestId: post.requestId } : {}),
        ...(post.outside === true ? { outside: true } : {}),
        ...(post.principal !== undefined ? { principal: post.principal } : {}),
        ...(post.principalRole !== undefined ? { principalRole: post.principalRole } : {}),
        ...(post.tainted === true ? { tainted: true } : {}),
        session: true,
      }, post.humanSecretInput)
      unpauseRoomIdle(room)
      round.userMessage = true
      rt.goalUserMessage?.(room.id)
      const { all, found } = mentionsIn(post.text ?? '', members)
      const { speakers, ordered } = openingCall(room, { text: post.text ?? '' })
      callIn(round, speakers, all || found.length > 0 ? 'the user mentioned you' : 'new message from the user', undefined, { ordered, relayAnchor: post.relayAnchor })
    }
    releaseParked(room, round)
    round.nudge?.()
    await rt.save()
  }

  // Rounds stop with the plugin.
  ctx.effect(() => () => {
    disposed = true
    for (const round of rt.roomProgress.values()) round.abort?.abort()
  }, 'omni-ui: group rounds')

  function startRound(room, queued, agent, key = randomUUID(), relayAnchor) {
    const controller = new AbortController()
    // Taken at once, so a call that comes in while this one sets up joins it.
    const holder = { roomId: room.id, slots: [], starting: true, abort: controller, relayAnchor }
    holder.ready = new Promise((resolve) => { holder.settle = resolve })
    rt.roomProgress.set(key, holder)
    const run = runRoundFrom(room, queued, agent, key, controller.signal, holder)
      .catch(error => rt.warn('omni-ui: group round in %s failed: %s', room.name, error))
      .finally(() => {
        holder.settle(undefined)
        if (rt.roomProgress.get(key) === holder) rt.roomProgress.delete(key)
      })
    const runs = roundRuns.get(room.id) ?? new Set()
    runs.add(run)
    roundRuns.set(room.id, runs)
    void run.finally(() => {
      runs.delete(run)
      if (runs.size === 0 && roundRuns.get(room.id) === runs) roundRuns.delete(room.id)
    })
    return run
  }
  async function runRoundFrom(room, queued, agent, key, signal, holder) {
    const posts = queued.length > 0 ? queued : [{ text: '' }]
    // A goal post queued for a goal that moved on is dropped: a check or resume
    // for a goal that is gone, idle or no longer active is stale, and a draft for
    // a goal that was written or stopped keeps only its user line.
    for (const post of [...posts]) {
      if (post.goal === 'nudge' || post.goal === 'resume') {
        if (room.goal?.id !== post.goalId || room.goal.status !== 'active' || (post.goal === 'nudge' && room.goal.idle === true)) posts.splice(posts.indexOf(post), 1)
      } else if (post.goal === 'draft' && (room.goal?.id !== post.goalId || room.goal.status !== 'drafting')) {
        delete post.goal
        delete post.goalId
      }
    }
    // A post a running round already logged stays inside the round this relay opens.
    const startSeq = Math.min(room.seq + 1, ...posts.map(post => post.logged).filter(seq => typeof seq === 'number'))
    // The opening greeting is a cue for the admin, not a line of the group; a member's
    // late failure, its work picked up after a restart, its work the user stopped, or
    // the end of work whose result it already posted is an event of the round.
    const event = item => item.failed || item.resumed || item.stopped || item.done || item.goal === 'nudge' || item.goal === 'resume'
    // A user post has no botId and is no round event or kickoff; a goal draft counts
    // as the user's own line too.
    const userPost = post => post.botId === undefined && post.kickoff !== true && !event(post)
    const stoppedOnly = posts.length > 0 && posts.every(item => event(item) && item.stopped === true)
    for (const post of posts.filter(item => !item.kickoff && !event(item) && item.logged === undefined)) {
      // Image readings go into the log only; `@` names are picked from what the user typed.
      // Images and files stay with their line and reach each member the line is shown to.
      const readings = post.images === undefined ? [] : await rt.imagesForGroup(post.images, rt.sessionOfRoom(room))
      const text = [post.text, ...readings, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      const who = post.botId ? rt.botOf(post.botId)?.name ?? post.name ?? 'Bot' : 'User'
      say(room, {
        who,
        ...(post.botId ? { botId: post.botId, ...(post.fromSessionId ? { senderSessionId: post.fromSessionId } : {}) } : {}),
        ...(post.skillRequests?.length ? { skillRequests: post.skillRequests } : {}),
        text,
        ...(post.images === undefined ? {} : { images: post.images }),
        ...(post.files === undefined ? {} : { files: post.files }),
        ...(post.images?.length || post.files?.length ? captionOf(post) : {}),
        ...(isPhoneRequest(post.requestId) ? { requestId: post.requestId } : {}),
        ...(post.uploads === undefined ? {} : { uploads: post.uploads }),
        ...(post.via === undefined ? {} : { via: post.via }),
        ...(post.outside === true ? { outside: true } : {}),
        ...(post.principal !== undefined ? { principal: post.principal } : {}),
        ...(post.principalRole !== undefined ? { principalRole: post.principalRole } : {}),
        ...(post.tainted === true ? { tainted: true } : {}),
        // The group's own Session shows the message; a goal draft's trigger it hides.
        ...(post.goal === 'draft' ? {} : { session: true }),
      }, post.humanSecretInput)
      if (post.batch !== undefined && text !== '') recordResult(post.batch, who, room.seq)
    }
    await rt.save()
    if (posts.some(userPost)) rt.goalUserMessage?.(room.id)
    // An event post, and a member post that calls nobody, never pick the speakers
    // over a message queued with them. A post whose members an earlier round already
    // called (`called`) picks none.
    const callsNobody = post => post.member === true && openingSpeakers(room, post).length === 0
    const open = posts.filter(post => post.called !== true)
    const opener = open.findLast(post => !event(post) && !callsNobody(post)) ?? open.findLast(post => !event(post)) ?? open.at(-1) ?? { text: '', quiet: true }
    const references = posts.flatMap(post => post.references ?? [])
    // A member a Bot's post calls by name works for that Bot. The saved list is the
    // whole message; the text may be only its opening.
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    // A Bot's status post is a round of its own: in a group where everyone answers, that
    // post is what starts the next round of status turns (#853). It counts once as an
    // idle round; a post with new work in it, or the user's own message, clears the
    // streak. Only the user's message lifts a pause already in place.
    const poster = opener.botId === undefined ? undefined : rt.botOf(opener.botId)
    const idlePost = poster !== undefined && !event(opener) && opener.quiet !== true && isIdleRelayText(opener.text ?? '', everyone, [])
    if (posts.some(userPost)) unpauseRoomIdle(room)
    // The pause holds a status post back: it is not answered, and the members it named
    // wait for the user. A post with work in it goes ahead.
    const holdsPost = idlePost && room.idlePaused !== undefined
    const named = opener.botId === undefined ? [] : (mentionsOf(opener, everyone) ?? mentionsIn(opener.text ?? '', everyone)).found
    const opened = openingCall(room, opener)
    const speakers = holdsPost ? [] : opened.speakers
    const ordered = holdsPost ? false : opened.ordered
    // A batch's last result wakes the Bot that asked, with the results of the whole batch.
    const wake = opener.batch === undefined || opener.askedBy === undefined ? undefined : wakeOf(opener.batch)
    const calledByOpener = speakers.filter(member => named.includes(member))
    const openingBatchKey = opener.botId !== undefined && calledByOpener.length > 0 ? registerBatch(room.id, opener.botId, calledByOpener) : undefined
    // The admin's own post that opens a round hands goal tasks the same way a call does.
    if (rt.isAdminOf(room, opener.botId)) for (const member of calledByOpener) rt.goalTaskWorking?.(room.id, member.id)
    // The admin alone with the user's message: when it passes, the round ends with
    // nothing said, and the group says so once.
    const admin = room.members.map(rt.botOf).filter(Boolean).find(bot => rt.isAdminOf(room, bot.id))
    const soleAdmin = opener.botId === undefined && !opener.kickoff && opener.goal === undefined && room.mode === 'admin' && admin !== undefined
      && speakers.length === 1 && speakers[0].id === admin.id
    // A goal draft queued with another post still brings the admin in, on its note.
    const draftPost = posts.find(post => post.goal === 'draft' && post !== opener)
    if (draftPost !== undefined && admin !== undefined && !speakers.some(member => member.id === admin.id)) speakers.push(admin)
    const openingAnchor = opener.relayAnchor ?? holder.relayAnchor
    const round = {
      roomId: room.id,
      members: room.members,
      startSeq,
      relayAnchor: holder.relayAnchor ?? opener.relayAnchor,
      goalRevision: room.goal?.revision,
      ...(posts.some(userPost) ? { userMessage: true } : {}),
      ...(opener.kickoff ? { kickoff: true } : {}),
      ...(opener.goal === 'nudge' ? { goalNudge: true } : {}),
      ...(opener.goal === 'resume' ? { goalResume: true } : {}),
      ...(stoppedOnly ? { stoppedOnly: true } : {}),
      ...(references.length > 0 ? { references, shown: [] } : {}),
      slots: speakers.map(member => ({
        id: member.id, name: member.name, status: 'waiting', batch: 1,
        relayAnchor: (member.id === admin?.id ? draftPost?.relayAnchor : undefined) ?? openingAnchor,
        ...(ordered ? { ordered: true } : {}),
        // A round a Bot's post opened: what its members answer is Bot-to-Bot, counted
        // by the idle guard even though no one is named (#853).
        ...(opener.botId !== undefined ? { fromBot: true } : {}),
        ...(opener.kickoff ? { note: 'the group was just created' } : {}),
        ...(opener.goal === 'draft' || (draftPost !== undefined && admin !== undefined && member.id === admin.id) ? { note: 'the user wants to set a goal for this group' } : {}),
        ...(opener.goal === 'nudge' ? { note: 'goal check' } : {}),
        ...(opener.goal === 'resume' ? { note: 'the user resumed the goal' } : {}),
        ...(named.includes(member) ? { by: opener.botId, ...(openingBatchKey ? { batchKey: openingBatchKey } : {}) } : {}),
        ...(opener.done ? { note: `${opener.name ?? 'a member'} finished the work you asked for` } : {}),
        ...(wake !== undefined && member.id === opener.askedBy ? { finished: wake, ...(named.includes(member) ? {} : { note: finishedNote(wake.names) }) } : {}),
      })),
      batches: 1,
      ...(soleAdmin ? { soleAdmin: { id: admin.id, name: admin.name, color: admin.color } } : {}),
      from: startSeq,
      abort: holder.abort,
      passed: [],
      failed: [],
      started: [],
    }
    // A status post of its own is not an idle step: what its members answer is. A post
    // with work in it clears the streak, and a paused room holds the post back.
    if (!idlePost && poster !== undefined && !event(opener) && opener.quiet !== true) clearIdleStreak(room)
    if (holdsPost) holdIdleCalls(room, round, poster, opened.speakers, { named, relayAnchor: openingAnchor,
      all: (mentionsOf(opener, everyone) ?? mentionsIn(opener.text ?? '', everyone)).all === true })
    // A member's late failure is in the log already (noteFailure); the round names it.
    for (const post of posts.filter(item => item.failed && item.logged === undefined)) {
      round.failed.push(rt.botOf(post.botId)?.name ?? post.name)
    }
    // The log line tells the admin and the other members on their next turn.
    for (const post of posts.filter(item => (item.resumed || item.stopped || item.done) && item.logged === undefined)) {
      const name = rt.botOf(post.botId)?.name ?? post.name
      const kind = post.done ? 'done' : post.stopped ? 'stopped' : post.again ? 'cut' : 'resumed'
      say(room, { who: name, botId: post.botId, kind, text: '', ...(post.resumedByUpdate ? { resumedByUpdate: true } : {}) })
    }
    if (posts.some(post => post.resumed || post.stopped || post.done)) await rt.save()
    for (const post of posts) if (post.batchEnd) closeBatch(post.batch)
    releaseParked(room, round)
    rt.roomProgress.set(key, round)
    holder.settle(round)
    try {
      await runRound(room, round, signal, agent)
    } catch (error) {
      rt.warn('omni-ui: group round in %s stopped: %s', room.name, error)
    } finally {
      finalizing.add(room.id)
      rt.roomProgress.delete(key)
      round.to = room.seq
      const rows = groupRows(room.id, round.from, round.to)
      round.prepared = []
      for (const post of open) {
        if (post.reportBack && rt.botOf(post.botId)) {
          round.prepared.push(prepareReport(room, { post, rows, passed: round.passed, failed: round.failed }))
        }
      }
      // A post this round took in while it ran gets the replies of the members it called.
      for (const { post, ids, from } of round.reports ?? []) {
        if (!rt.botOf(post.botId)) continue
        const names = ids.map(id => rt.botOf(id)?.name).filter(Boolean)
        round.prepared.push(prepareReport(room, { post,
          rows: groupRows(room.id, from, round.to).filter(row => ids.includes(row.botId)),
          passed: round.passed.filter(name => names.includes(name)),
          failed: round.failed.filter(name => names.includes(name)),
        }))
      }
      // How the round ended, beside what was said in it.
      rt.ledger.append(bookOf(room.id), { event: 'round', from: round.from, to: round.to, passed: round.passed, failed: round.failed, ...(signal.aborted ? { stopped: true } : {}), time: Date.now() })
    }
    try {
      if (signal.aborted) {
        for (const turn of round.started) {
          void rt.stopRoomTurn?.(room.sessions?.[turn.botId] ?? turn.sessionId, turn.exchangeId)
            ?.catch(error => rt.warn('omni-ui: stopping a turn of the round in %s failed: %s', room.name, error))
        }
      } else if (rt.goalDrive !== undefined) {
        // A round that ends with an active goal and nothing running may wake the admin.
        try {
          await rt.goalDrive(room, round)
        } catch (error) {
          rt.warn('omni-ui: goal check in %s failed: %s', room.name, error)
        }
      }
      await rt.save()
      for (const prepared of round.prepared) {
        if (!prepared.skip) void sendReport(room, prepared)
      }
    } catch (error) {
      for (const prepared of round.prepared ?? []) if (prepared.written) rt.wakeLog.firstFinished(prepared.id)
      throw error
    } finally {
      // What came in while it ran or while it finished opens the next round, in the same
      // step that frees the group. After a stop it waits for the group's next message.
      finalizing.delete(room.id)
      const later = laterPosts.get(room.id) ?? []
      const stopped = stoppedFinishing.delete(room.id)
      if (!signal.aborted && !stopped && !disposed && later.length > 0 && rt.roomOf(room.id) === room) {
        laterPosts.delete(room.id)
        startRound(room, later, agent)
      }
    }
  }

  rt.teamTools.push(defineTool({
    name: 'group_relay',
    description: 'Group chat relay only. Deliver the latest user message to the Bots it calls in this group chat, and collect their replies.',
    parameters: {
      roundId: { type: 'string', description: 'Unique id of this relay round' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(_args, exec) {
      await rt.load()
      const room = rt.roomOf(exec.agent?.id)
      if (room === undefined) return JSON.stringify({ error: 'Not a group chat' })
      ensureRoomLog(room)
      // Everything queued since the last relay is posted in order, so messages that the
      // Session folds into one turn are not lost.
      const anchor = randomUUID()
      const queued = (rt.roomInbox.get(room.id) ?? []).map(post => ({ ...post, relayAnchor: anchor }))
      rt.roomInbox.delete(room.id)
      // The chat shows this call's rows from here to the next call's.
      const from = Math.min(room.seq + 1, ...queued.map(post => post.logged).filter(seq => typeof seq === 'number'))
      // Its own id: two calls with nothing said between them start at the same seq.
      rt.ledger.append(bookOf(room.id), { event: 'anchor', id: anchor, from, time: Date.now() })
      const running = runningRound(room.id)
      if (running !== undefined) await joinRound(room, running, queued)
      else if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...queued])
      else {
        // What a stopped round left waiting goes first.
        const left = laterPosts.get(room.id) ?? []
        laterPosts.delete(room.id)
        startRound(room, [...left, ...queued], exec.agent, exec.callId, anchor)
      }
      exec.concludeTurn?.()
      return JSON.stringify({ from, anchor })
    },
  }))

  // Private context enters a group only through this tool, and the group sees each use.
  rt.teamTools.push(defineTool({
    name: 'read_own_chat',
    description: 'Explore your own saved history archive (private chat parts, your own background tasks via `task`, or your own earlier parts in a joined group via `group`), including earlier parts and condensed messages. Supports: `view: "overview"` (catalog of all parts, counts, handoff notes, background tasks, and groups), `query` (full-text search across messages and/or tool calls via `scope`), `view: "tools"` or `tool`/`file`/`only_errors` (search past tool calls, file history, and errors to find `call_id`s), `view: "browse"` or `before_seq`/`after_seq` (sequential pagination through any part, optionally with `include_tools: true`), `around` + `offset` (read around an anchor and paginate past long messages), `before` (older messages across parts), `part` alone (closing handoff note of that part), and `call_id` + `offset` (full saved output of any tool call). In a group chat, looking outside that group is visible to the group, so share only what the group needs.',
    parameters: {
      view: { type: 'string', enum: ['overview', 'browse', 'tools'], description: '"overview": catalog of parts (counts, notes), background tasks, and groups; "browse": paginate sequentially through a part; "tools": search or list past tool calls and outputs' },
      query: { type: 'string', description: 'Words to look for, separated by spaces. Matches all words first, then best partial matches. Omit to read latest messages or list filtered tool calls' },
      scope: { type: 'string', enum: ['messages', 'tools', 'all'], description: 'What `query` searches: "messages" (default), "tools" (tool names, args, file paths, and outputs), or "all" (both)' },
      around: { type: 'string', description: 'An anchor from an earlier result, such as "part 2 #1234": shows that message in full and nearby messages; also pins `call_id` pagination' },
      before: { type: 'string', description: 'An anchor from an earlier result, such as "part 2 #1234": shows the messages just older than it, across parts' },
      part: { type: 'integer', description: 'Part number: alone shows that part\'s closing handoff note; combined with `query`, `view`, `before_seq`/`after_seq`, `tool`, `file`, or `only_errors` restricts the query to that part' },
      before_seq: { type: 'integer', description: 'Paginate backwards through a part: read messages before this seq (oldest first)' },
      after_seq: { type: 'integer', description: 'Paginate forwards through a part: read messages after this seq (oldest first); pass -1 to start from the beginning of a part' },
      limit: { type: 'integer', description: 'Maximum results to return for search, browse, or tool queries (1–50, default 20)' },
      include_tools: { type: 'boolean', description: 'With `view: "browse"` (or `before_seq`/`after_seq`), interleave compact tool call markers (with call_id) in chronological order' },
      tool: { type: 'string', description: 'Filter past tool calls by tool name (case-insensitive substring, e.g. "bash", "edit")' },
      file: { type: 'string', description: 'Filter past tool calls by file path or filename (e.g. "parts.js" or "src/host/"); with `scope: "all"` also searches messages' },
      only_errors: { type: 'boolean', description: 'When true, list or search only failed tool calls and their error snippets' },
      call_id: { type: 'string', description: 'Recall the full saved output of an earlier tool call by its call_id (e.g. from tool search, browse, or after pruning)' },
      offset: { type: 'integer', description: 'Character offset for reading long messages via `around` or long tool outputs via `call_id`' },
      group: { type: 'string', description: 'Optional group id or name you belong to: query your own conversation parts in that group instead of your private chat' },
      task: { type: 'string', description: 'Optional id of an archived background task (from `view: "overview"`): query that task\'s conversation and tool history' },
    },
    output,
    // Lines from a part another harness ran cross a provider boundary: credential shapes are
    // masked here as well as by the team's saved secrets on every tool result.
    async execute(args, exec) {
      const text = await readOwnChat(args, exec)
      return credentialShapes(text)
    },
  }))

  async function readOwnChat(args, exec) {
    await rt.load()
    const id = exec.agent?.id
    const owner = rt.groupOwners.get(id)
    const taskOwner = rt.taskOwners?.get(id)
    const botId = owner?.botId ?? taskOwner?.botId ?? rt.chatOwners.get(id)
    if (botId === undefined) return 'Only Bots on the team can use read_own_chat.'
    const member = rt.botOf(botId)
    const room = rt.roomOf(owner?.roomId ?? taskOwner?.roomId)
    const view = typeof args.view === 'string' ? args.view.trim().toLowerCase() : ''
    const scope = typeof args.scope === 'string' ? args.scope.trim().toLowerCase() : ''
    const query = String(args.query ?? '').trim().slice(0, 160)
    const around = String(args.around ?? '').trim().slice(0, 40)
    const before = String(args.before ?? '').trim().slice(0, 40)
    const callId = String(args.call_id ?? '').trim().slice(0, 120)
    const toolFilter = String(args.tool ?? '').trim().slice(0, 80)
    const fileFilter = String(args.file ?? '').trim().slice(0, 160)
    const onlyErrors = args.only_errors === true
    const includeTools = args.include_tools === true
    const beforeSeq = Number.isInteger(args.before_seq) ? args.before_seq : undefined
    const afterSeq = Number.isInteger(args.after_seq) ? args.after_seq : undefined
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(50, args.limit) : undefined
    const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
    const groupRef = args.group !== undefined && args.group !== null ? String(args.group).trim() : ''
    const taskRef = args.task !== undefined && args.task !== null ? String(args.task).trim() : ''

    let targetRoom
    if (groupRef !== '') {
      const picked = rt.pickRoom(groupRef, botId)
      if (picked.error) return picked.error
      if (!picked.room.members.includes(botId)) {
        return `You are not a member of "${picked.room.name}", so you have no own parts there.`
      }
      targetRoom = picked.room
    }
    let targetTask
    if (taskRef !== '') {
      targetTask = (member?.tasks ?? []).find(item => item?.id === taskRef)
      if (targetTask === undefined) {
        return `You have no background task "${taskRef}". Call read_own_chat with view "overview" to list your tasks.`
      }
      if (targetTask.roomId !== undefined) {
        const taskRoom = rt.roomOf(targetTask.roomId)
        if (taskRoom === undefined || !taskRoom.members.includes(botId)) {
          return `You are no longer a member of the group for task "${taskRef}".`
        }
        if (targetRoom !== undefined && targetRoom.id !== taskRoom.id) {
          return `Task "${taskRef}" belongs to group "${taskRoom.name}", not "${targetRoom.name}".`
        }
      } else if (targetRoom !== undefined) {
        return `Task "${taskRef}" is a private background task, not in group "${targetRoom.name}".`
      }
    }

    const targetRoomId = targetTask === undefined ? targetRoom?.id : undefined
    const targetTaskId = targetTask?.id
    const scopeLabel = targetTask !== undefined
      ? `Background task "${targetTask.title || targetTask.id}" (${targetTask.id})`
      : targetRoom !== undefined
        ? `Your parts in group "${targetRoom.name}"`
        : 'Your own chat'
    const askingSession = targetTaskId !== undefined
      ? (id === targetTask.sessionId ? id : undefined)
      : targetRoomId !== undefined
        ? (owner?.roomId === targetRoomId ? id : undefined)
        : (taskOwner?.roomId !== undefined ? rt.chatOf(botId) : id)
    const parts = targetTaskId !== undefined
      ? (rt.partsOfTask?.(botId, targetTaskId) ?? [])
      : targetRoomId !== undefined
        ? rt.partsOf(botId, targetRoomId)
        : (typeof rt.partsOfThread === 'function' ? rt.partsOfThread(botId, askingSession) : rt.partsOf(botId))
    const number = Number.isInteger(args.part) ? args.part : undefined
    const refPartMatch = /^part\s+(\d+)\b/i.exec(around || before)
    const refPart = number ?? (refPartMatch ? Number(refPartMatch[1]) : undefined)
    const inspectedParts = refPart !== undefined
      ? (parts[refPart - 1] ? [parts[refPart - 1]] : [])
      : [...parts, ...(targetTask?.sessionId ? [{ sessionId: targetTask.sessionId }] : [])]
    if (inspectedParts.some(item => item?.sessionId && rt.isSessionTainted?.(item.sessionId))) {
      rt.markTainted?.(id, 'read_own_chat')
    }
    const lookupRoomId = targetTask?.roomId ?? targetRoomId
    if (room !== undefined && member !== undefined && lookupRoomId !== room.id) {
      const text = callId !== '' ? `call ${callId}`
        : view !== '' ? view
          : query !== '' ? query
            : before !== '' ? `before ${before}`
              : around !== '' ? `around ${around}`
                : toolFilter !== '' ? `tool ${toolFilter}`
                  : fileFilter !== '' ? 'file'
                    : onlyErrors ? 'errors'
                      : targetTaskId !== undefined ? 'task'
                        : number !== undefined ? `part ${number}` : ''
      say(room, { who: member.name, botId: member.id, kind: 'lookup', text })
      void rt.save().catch(() => {})
    }
    const warnSuffix = (failedParts) => (Array.isArray(failedParts) && failedParts.length > 0
      ? `\n(Warning: ${failedParts.length === 1 ? `part ${failedParts[0]}` : `parts ${failedParts.join(', ')}`} could not be read right now, so results from ${failedParts.length === 1 ? 'that part' : 'those parts'} may be incomplete.)`
      : '')
    const partsNote = parts.length > 1 ? `\n\n${scopeLabel} has ${parts.length} parts: ${rt.partIndex(parts)}. Call read_own_chat with part N for the note that closed an earlier part, view "overview" for counts and tasks, or words/filters to search all parts.` : ''
    const scopeOpts = { askingId: askingSession, roomId: targetRoomId, taskId: targetTaskId }
    const extraHint = [
      targetRoomId !== undefined ? `, group: ${JSON.stringify(targetRoom.name)}` : '',
      targetTaskId !== undefined ? `, task: ${JSON.stringify(targetTaskId)}` : '',
    ].join('')

    // 1) Recall full saved tool output by call_id.
    if (callId !== '') {
      const recalled = await rt.recallToolOutput?.(botId, callId, { ...scopeOpts, around, offset })
      const warn = warnSuffix(recalled?.failedParts)
      if (!recalled?.found) return `No saved tool output with call_id "${callId}" was found in ${scopeLabel.toLowerCase()}.${warn}${partsNote}`
      const status = recalled.ok ? 'ok' : 'error'
      const argNote = recalled.args ? ` · ${recalled.args}` : ''
      return `Tool output [${parts.length > 1 ? `part ${recalled.partNumber} ` : ''}#${recalled.seq} · ${rt.clock(recalled.time)}] ${recalled.name} (${recalled.callId}, ${status})${argNote}:\n${recalled.text}${warn}${partsNote}`
    }

    // 2) Structured catalog overview of parts, tasks, and joined groups.
    if (view === 'overview') {
      const summary = await rt.overviewOwnChat(botId, scopeOpts)
      const lines = [`${scopeLabel} overview (${summary.parts.length} ${summary.parts.length === 1 ? 'part' : 'parts'}):`]
      for (const p of summary.parts) {
        const span = `${rt.clock(p.startedAt)} – ${p.endedAt === undefined ? 'now' : rt.clock(p.endedAt)}`
        const counts = p.messages === null
          ? 'unindexed'
          : `${p.messages} msg, ${p.tools} tool${p.tools === 1 ? '' : 's'}${p.errors > 0 ? ` (${p.errors} err)` : ''}`
        const note = p.endedAt === undefined ? 'open' : p.hasNote ? `note: ${p.notePreview}` : 'no note'
        const unread = p.unreadable ? ' [unreadable right now]' : ''
        lines.push(`- part ${p.number} (${span}) · ${counts} · ${note}${unread}`)
      }
      if (summary.tasks.length > 0) {
        lines.push('', `Background tasks (${summary.tasks.length}; pass task: "<id>" to inspect):`)
        for (const item of summary.tasks) {
          const span = `${rt.clock(item.startedAt)} – ${item.endedAt === undefined ? item.status : rt.clock(item.endedAt)}`
          lines.push(`- task "${item.id}" · ${item.title} (${item.status}, ${span}, ${item.parts} ${item.parts === 1 ? 'part' : 'parts'})`)
        }
      }
      if (summary.groups.length > 0) {
        lines.push('', `Groups you belong to (${summary.groups.length}; pass group: "<name>" to inspect your own parts there):`)
        for (const g of summary.groups) {
          lines.push(`- "${g.name}" (${g.parts} ${g.parts === 1 ? 'part' : 'parts'})`)
        }
      }
      lines.push('', 'Tip: pass part N for a closing handoff note, view "browse" (with part / before_seq / after_seq / include_tools) to read sequentially, or view "tools" / scope "all" (with query / tool / file / only_errors) to search tool history.')
      return `${lines.join('\n')}${warnSuffix(summary.failedParts)}`
    }

    // 3) Sequential browsing / pagination through a part.
    if (view === 'browse' || (query === '' && around === '' && before === '' && (beforeSeq !== undefined || afterSeq !== undefined))) {
      const browsed = await rt.browseOwnChat(botId, { ...scopeOpts, partNumber: number, beforeSeq, afterSeq, limit, includeTools })
      const warn = warnSuffix(browsed.failedParts)
      if (browsed.error) return `${browsed.error}${warn}${partsNote}`
      const partNum = browsed.part?.number ?? number ?? parts.length
      const totalParts = browsed.totalParts ?? parts.length
      const nav = []
      if (browsed.hasEarlier) {
        if (browsed.firstSeq !== undefined) nav.push(`part: ${partNum}, before_seq: ${browsed.firstSeq}`)
        else if (afterSeq !== undefined) nav.push(`part: ${partNum}, before_seq: ${afterSeq + 1}`)
        else nav.push(`view: "browse", part: ${partNum}`)
      } else if (partNum > 1) {
        nav.push(`view: "browse", part: ${partNum - 1} (earlier part)`)
      }
      if (browsed.hasLater) {
        if (browsed.lastSeq !== undefined) nav.push(`part: ${partNum}, after_seq: ${browsed.lastSeq}`)
        else if (beforeSeq !== undefined) nav.push(`part: ${partNum}, after_seq: ${beforeSeq - 1}`)
        else nav.push(`part: ${partNum}, after_seq: -1`)
      } else if (partNum < totalParts) {
        nav.push(`part: ${partNum + 1}, after_seq: -1 (next part)`)
      }
      const capHint = browsed.capped ? '\n(Older entries in this part were outside the log-only scan window; pass before_seq to continue scanning earlier.)' : ''
      const footer = nav.length > 0 ? `\n(Next page: pass ${nav.join(' or ')}${includeTools ? ', include_tools: true' : ''}${extraHint})` : ''
      if (browsed.lines.length === 0) {
        return `No messages in ${scopeLabel.toLowerCase()} part ${partNum} for that range.${capHint}${footer}${warn}${partsNote}`
      }
      return `${scopeLabel}, part ${partNum} (${browsed.lines.length} entries, oldest first):\n${browsed.lines.join('\n')}${capHint}${footer}${warn}${partsNote}`
    }

    // 4) Legacy before-anchor pagination.
    if (query === '' && before !== '') {
      const found = await rt.beforeOwnChat(botId, before, { ...scopeOpts, ...(limit !== undefined ? { limit } : {}) })
      if (found.error) return `${found.error}${partsNote}`
      if (found.lines.length === 0) return `Nothing was said before ${before}.${partsNote}`
      const older = found.older === undefined ? '' : `\n(Older: read_own_chat before "${found.older}")`
      return `${scopeLabel} before ${before} (oldest first):\n${found.lines.join('\n')}${older}${partsNote}`
    }

    // 5) Around an anchor (or paginated continuation of a long message via offset).
    if (query === '' && around !== '') {
      const found = await rt.aroundOwnChat(botId, around, askingSession, { roomId: targetRoomId, taskId: targetTaskId, offset })
      const warn = warnSuffix(found.failedParts)
      if (found.error) return `${found.error}${warn}${partsNote}`
      if (found.lines.length === 0) return `Nothing was said around ${around}.${warn}${partsNote}`
      const heading = found.continued ? `continued from ${around}` : found.exact ? `around ${around}` : `with no message at ${around}; the nearest ones`
      return `${scopeLabel} ${heading} (oldest first):\n${found.lines.join('\n')}${warn}${partsNote}`
    }

    // 6) Tool search / file history / failure inspection, or combined messages + tools search.
    const hasToolFilters = toolFilter !== '' || fileFilter !== '' || onlyErrors
    const wantToolsOnly = view === 'tools' || scope === 'tools' || (scope !== 'all' && hasToolFilters && (toolFilter !== '' || onlyErrors || query === ''))
    const wantCombined = scope === 'all' || (scope !== 'messages' && fileFilter !== '' && query !== '')
    if (wantToolsOnly) {
      const res = await rt.searchToolsOwnChat(botId, {
        ...scopeOpts, query, tool: toolFilter, file: fileFilter, onlyErrors, partNumber: number, limit,
      })
      const warn = warnSuffix(res.failedParts)
      if (res.error) return `${res.error}${warn}${partsNote}`
      if (res.lines.length === 0) {
        const desc = [query ? `"${query}"` : '', toolFilter ? `tool "${toolFilter}"` : '', fileFilter ? `file "${fileFilter}"` : '', onlyErrors ? 'errors' : ''].filter(Boolean).join(', ')
        return `No tool calls in ${scopeLabel.toLowerCase()} matched${desc ? ` (${desc})` : ''}.${warn}${partsNote}`
      }
      const heading = query !== '' && !res.every ? 'tool calls (best partial matches, oldest first)' : 'tool calls (oldest first)'
      return `${scopeLabel}, ${heading}:\n${res.lines.join('\n')}\n(Pass call_id and around to read full output, or around alone for surrounding messages.)${warn}${partsNote}`
    }
    if (wantCombined) {
      const effectiveQuery = query !== '' ? query : fileFilter
      const totalLimit = Math.max(1, Math.min(50, limit ?? 20))
      const [msgRes, toolRes] = await Promise.all([
        effectiveQuery !== '' ? rt.searchOwnChat(botId, effectiveQuery, { ...scopeOpts, partNumber: number, limit: totalLimit }) : Promise.resolve({ lines: [], every: true, failedParts: [] }),
        rt.searchToolsOwnChat(botId, { ...scopeOpts, query, tool: toolFilter, file: fileFilter, onlyErrors, partNumber: number, limit: totalLimit }),
      ])
      const warn = warnSuffix([...new Set([...(msgRes.failedParts ?? []), ...(toolRes.failedParts ?? [])])])
      if (msgRes.error || toolRes.error) return `${msgRes.error ?? toolRes.error}${warn}${partsNote}`
      const desc = [effectiveQuery ? `"${effectiveQuery}"` : '', toolFilter ? `tool "${toolFilter}"` : '', onlyErrors ? 'errors' : ''].filter(Boolean).join(', ')
      const CAP_NOTICE = '(Older messages were not searched.)'
      const hasCapNotice = msgRes.lines.at(-1) === CAP_NOTICE
      let msgLines = hasCapNotice ? msgRes.lines.slice(0, -1) : msgRes.lines
      let toolLines = toolRes.lines
      if (msgLines.length + toolLines.length > totalLimit) {
        const baseMsgQuota = totalLimit === 1 ? 1 : Math.ceil(totalLimit / 2)
        const baseToolQuota = totalLimit - baseMsgQuota
        const msgKeep = Math.min(msgLines.length, baseMsgQuota + Math.max(0, baseToolQuota - toolLines.length))
        const toolKeep = Math.min(toolLines.length, totalLimit - msgKeep)
        msgLines = msgKeep > 0 ? msgLines.slice(-msgKeep) : []
        toolLines = toolKeep > 0 ? toolLines.slice(-toolKeep) : []
      }
      if (msgLines.length === 0 && toolLines.length === 0) {
        return `Nothing in ${scopeLabel.toLowerCase()} matched${desc ? ` ${desc}` : ''}.${hasCapNotice ? `\n${CAP_NOTICE}` : ''}${warn}${partsNote}`
      }
      const sections = []
      if (msgLines.length > 0) sections.push(`Messages (${msgRes.every ? 'exact' : 'partial'}, oldest first):\n${msgLines.join('\n')}${hasCapNotice ? `\n${CAP_NOTICE}` : ''}`)
      if (toolLines.length > 0) sections.push(`Tool calls (oldest first; pass call_id and around to read the matching output):\n${toolLines.join('\n')}`)
      return `${scopeLabel}, combined search${desc ? ` for ${desc}` : ''}:\n\n${sections.join('\n\n')}${warn}${partsNote}`
    }

    // 7) Standalone `part` reads that part's closing handoff note.
    if (query === '' && number !== undefined) {
      const part = parts[number - 1]
      if (part === undefined) return `${scopeLabel} has no part ${number}.${partsNote}`
      if (part.endedAt === undefined) {
        return part.sessionId === id
          ? `Part ${number} is the current one; it is in your context.${partsNote}`
          : `Part ${number} is still open and has no closing handoff note yet. Search it with query, browse it with view "browse", or omit query for its latest messages.${partsNote}`
      }
      const note = rt.noteText(part)
      if (note === undefined && Number.isInteger(part.throughSeq)) {
        return `Part ${number} of ${scopeLabel.toLowerCase()} (${rt.clock(part.startedAt)} – ${rt.clock(part.endedAt)}) has no closing handoff note. Search it with query, browse it with view "browse", or omit query for its latest messages.${partsNote}`
      }
      const fallbackNote = targetTask !== undefined && part.number === parts.length && part.fallback === undefined
        ? '(none: this background task finished without a handoff note)'
        : '(none: the part ended on a context overflow)'
      return `Part ${number} of ${scopeLabel.toLowerCase()} (${rt.clock(part.startedAt)} – ${rt.clock(part.endedAt)}). The handoff note that closed it:\n${note ?? fallbackNote}${partsNote}`
    }

    // 8) Empty query: latest messages across the scope.
    if (query === '') {
      const failedParts = []
      const lines = await rt.latestOwnChat(botId, { ...scopeOpts, ...(limit !== undefined ? { limit } : {}), failedParts })
      const warn = warnSuffix(failedParts)
      return lines.length === 0 ? `${scopeLabel} is empty.${warn}${partsNote}` : `${scopeLabel} (oldest first):\n${lines.join('\n')}${warn}${partsNote}`
    }

    // 9) Default message search (with optional part restriction and tool-hit hint on miss).
    const { lines, every, error: partError, failedParts } = await rt.searchOwnChat(botId, query, { ...scopeOpts, partNumber: number, ...(limit !== undefined ? { limit } : {}) })
    const warn = warnSuffix(failedParts)
    if (partError) return `${partError}${warn}${partsNote}`
    if (lines.length === 0) {
      let toolHint = ''
      if (scope !== 'messages') {
        const toolHits = await rt.searchToolsOwnChat(botId, { ...scopeOpts, query, partNumber: number, limit: 3 }).catch(() => ({ lines: [] }))
        if (toolHits.lines.length > 0) {
          toolHint = `\n(${toolHits.lines.length} matching tool call${toolHits.lines.length === 1 ? '' : 's'} found; pass scope: "tools" or view: "tools" to search tool history.)\n${toolHits.lines.join('\n')}`
        }
      }
      return `Nothing in ${scopeLabel.toLowerCase()} mentions "${query}".${toolHint}${warn}${partsNote}`
    }
    const heading = every ? `messages mentioning "${query}"` : `no message has all of "${query}"; messages with the most of these words`
    return `${scopeLabel}, ${heading} (oldest first):\n${lines.join('\n')}${warn}${partsNote}`
  }

  rt.teamTools.push(defineTool({
    name: 'read_group_chat',
    description: 'Read the latest messages of a group chat, including what you said there. You speak in groups from separate conversations, so your own chat does not show them. The chief of staff may read any group; others the groups they are in.',
    parameters: {
      group: GROUP_REF,
      seq: { type: 'integer', description: 'Read one message whole: the seq that a cut message or a memory source names, however old' },
      query: { type: 'string', description: 'Words to find in everything said in this group, newest first' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf(exec.agent?.id)
      if (rt.botOf(self) === undefined) return 'Only Bots on the team can read group chats.'
      const { room, error } = rt.pickRoom(args.group, self)
      if (error) return error
      ensureRoomLog(room)
      const active = activeSkills(self)
      const refused = skillRefusals(room, self)
      const read = memberText(room, active, refused)
      if (args.seq !== undefined) {
        const line = room.log.find(entry => entry.seq === Number(args.seq))
        if (line !== undefined) {
          if (lineTainted(line)) rt.markTainted?.(exec.agent?.id, 'read_group_chat')
          return lineText(line, read(line))
        }
        const kept = await rt.groupLine(room.id, Number(args.seq)).catch(() => undefined)
        if (kept !== undefined && lineTainted(kept)) rt.markTainted?.(exec.agent?.id, 'read_group_chat')
        return kept === undefined ? `"${room.name}" has no message ${args.seq}.` : lineText(kept, read(kept))
      }
      if (typeof args.query === 'string' && args.query.trim() !== '') {
        const projected = line => memberLine(line) ? projectGroupSkillText(line, line.text, active, refused.get(line.seq)) : undefined
        const found = await rt.searchGroupLog(room.id, args.query, projected).catch(() => [])
        if (found.some(lineTainted)) rt.markTainted?.(exec.agent?.id, 'read_group_chat')
        return found.length === 0 ? `Nothing said in "${room.name}" has "${args.query}".` : `In "${room.name}" (newest first):\n${found.map(line => `#${line.seq} ${lineText(line, headOf(projected(line), TEXT_KEPT))}`).join('\n')}`
      }
      // Thirty whole lines could fill the context, so a long one shows its start.
      const short = memberText(room, active, refused, { limit: TEXT_KEPT, latest: true })
      const lines = room.log.slice(-ROOM_READ_MAX)
      if (lines.some(lineTainted)) rt.markTainted?.(exec.agent?.id, 'read_group_chat')
      return lines.length === 0 ? `"${room.name}" has no messages yet.` : `Latest in "${room.name}" (oldest first):\n${transcript(lines, short)}`
    },
  }))

  // A Bot that posts never answers its own post. @mentions choose the speakers; else
  // the admin answers alone in admin mode, or first of everyone. What a member posts
  // after its round moved on is answered by the member that asked for it; work the
  // user asked for is left for the user to read.
  // `ordered`: a plain message everyone answers in turn, admin first; any other call
  // starts its members at once.
  function openingCall(room, opener) {
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const members = everyone.filter(bot => bot.id !== opener.botId)
    const admin = members.find(bot => rt.isAdminOf(room, bot.id))
    const at = speakers => ({ speakers, ordered: false })
    if (opener.kickoff) return at(admin ? [admin] : [])
    if (opener.quiet) return at([])
    if (opener.done) return at(members.filter(bot => bot.id === opener.askedBy))
    // A goal post — the user's draft ask, an idle goal check, a resume — is the admin's alone.
    if (opener.goal !== undefined) return at(admin ? [admin] : [])
    const { all, found: named } = mentionsOf(opener, everyone) ?? mentionsIn(opener.text, everyone, opener.references)
    const found = named.filter(bot => bot.id !== opener.botId)
    if (opener.progress) return at(found)
    if (opener.late) return at(found.length > 0 ? found : members.filter(bot => bot.id === opener.askedBy))
    if (opener.member) return at(found)
    if (found.length > 0 && !all) return at(found)
    if (!all && room.mode === 'admin' && admin) return at([admin])
    const speakers = admin ? [admin, ...members.filter(bot => bot !== admin)] : members
    return { speakers, ordered: !all && speakers.length > 1 }
  }
  const openingSpeakers = (room, opener) => openingCall(room, opener).speakers

  // A Bot's post that lands while a round runs calls its members in that round at
  // once, as the relay it opens would. Returns whether it called anyone. A post that
  // wants the replies (`reportBack`) gets those of the members it called when the
  // round ends.
  function callPost(room, round, sender, text, extra) {
    if (extra.failed !== undefined && !extra.askedBy) return false
    if (extra.resumed || extra.stopped) return false
    const post = { ...extra, botId: sender.id, name: sender.name, text }
    const { relayAnchor } = post
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const named = (mentionsOf(post, everyone) ?? mentionsIn(text, everyone)).found
    // A post that lands in a running round counts the same way: new work in it clears the
    // streak, a status post is one idle round, and what the pause holds back is parked so
    // it runs after the user writes instead of being dropped (#853).
    const idlePost = !extra.done && extra.progress !== true && extra.late !== true && isIdleRelayText(text, everyone, [])
    if (!idlePost) clearIdleStreak(room)
    const opened = openingCall(room, post)
    if (idlePost && room.idlePaused !== undefined && holdIdleCalls(room, round, sender, opened.speakers, { named,
      all: (mentionsOf(post, everyone) ?? mentionsIn(text, everyone)).all === true, relayAnchor })) return true
    const { speakers, ordered } = opened
    if (speakers.length === 0) return false
    const by = speakers.filter(peer => named.includes(peer))
    const rest = speakers.filter(peer => !named.includes(peer))
    const wake = extra.batch === undefined ? undefined : wakeOf(extra.batch)
    const note = extra.done ? `${sender.name} finished the work you asked for` : undefined
    callIn(round, by, note ?? `${sender.name} mentioned you`, sender.id, { ordered, relayAnchor })
    callIn(round, rest, wake === undefined ? note : finishedNote(wake.names), undefined, { ordered, relayAnchor })
    if (wake !== undefined) giveResults(round, extra.askedBy, wake)
    if (rt.isAdminOf(room, sender.id)) for (const peer of speakers) rt.goalTaskWorking?.(room.id, peer.id)
    if (extra.reportBack) {
      (round.reports ??= []).push({ post: { botId: sender.id, name: sender.name, reportBack: true, ...(extra.postId ? { postId: extra.postId } : {}), ...(extra.sub ? { sub: extra.sub } : {}), ...(extra.fromRoomId ? { fromRoomId: extra.fromRoomId } : {}) }, ids: speakers.map(peer => peer.id), from: room.seq + 1 })
    }
    return true
  }

  // A Bot's message into the group's own Session, which relays it as a new round.
  // While a round runs, the post goes into the group's log and that round's replies at
  // once, and the members it calls start in that round, so it is not held back until
  // the round ends and never sits in the group Session's QueueDock (#663).
  async function postToRoom(room, sender, text, extra = {}, files = [], ownsTeam = () => true) {
    if (!ownsTeam()) return
    const senderSessionId = extra.fromSessionId ?? room.sessions?.[sender.id] ?? rt.chatOf?.(sender.id)
    const postTainted = extra.tainted === true || rt.isSessionTainted?.(senderSessionId) === true
    const running = [...rt.roomProgress.values()].find(round => round.roomId === room.id && round.nudge !== undefined)
    if (running !== undefined) {
      if (extra.failed !== undefined) {
        // A failed model call is in the log already (noteFailure); the round names it.
        running.failed.push(sender.name)
      } else if (extra.resumed === true || extra.stopped === true || extra.done === true) {
        const kind = extra.done === true ? 'done' : extra.stopped === true ? 'stopped' : extra.again === true ? 'cut' : 'resumed'
        say(room, { who: sender.name, botId: sender.id, kind, text: '', ...(postTainted ? { tainted: true } : {}), ...(extra.resumedByUpdate ? { resumedByUpdate: true } : {}) })
      } else {
        const line = [text, ...files.map(fileLine)].filter(Boolean).join('\n')
        say(room, { who: sender.name, botId: sender.id, text: line, tainted: postTainted, ...(files.length > 0 ? { files, ...captionOf({ text, excerpt: extra.excerpt }) } : {}) })
        if (extra.batch !== undefined && line !== '') recordResult(extra.batch, sender.name, room.seq)
      }
      const postId = extra.postId ?? randomUUID()
      callPost(room, running, sender, text, { ...extra, postId })
      if (extra.batchEnd) closeBatch(extra.batch)
      await rt.save()
      return
    }
    const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
    if (!ownsTeam()) return
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `[Group post from ${sender.name}]\n${text}` }, ...files.map(attachment => ({ type: 'file', attachment }))],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'post', exchangeId: randomUUID(), senderName: sender.name, senderSessionId: sender.id, roomId: room.id, ...(postTainted ? { tainted: true } : {}), ...extra },
    }))
    await ctx.sessions.flush(agent.session)
  }
  rt.postToRoom = postToRoom

  // A member the round moved on from (it went on working, went quiet or waited for an
  // approval) posts what its turn ended with. The member that asked for it and anyone
  // it names answer. When multiple members were called in one batch, each result posts
  // as soon as it is ready, and the caller is woken once when the last member in the
  // batch finishes.
  async function lateRoomReply(sessionId, info, reply, { shown = false } = {}) {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    const text = stripOwnName(member.name, reply)
    // While a DSH subagent of this member is still running, the member's work is not
    // finished yet: post any non-empty text as a progress line and keep its batch open.
    if (rt.hasSubagents?.(sessionId) === true) {
      if (!isPass(text)) {
        const calls = callsIn(room, member, text)
        await postToRoom(room, member, text, { progress: true, ...(!calls ? { quiet: true } : {}) })
          .catch(error => rt.warn('omni-ui: subagent progress from %s failed: %s', member.name, error))
      }
      return
    }
    const batch = batchOfTurn(room.id, member.id, info)
    const askedBy = info.role === 'room' ? info.askedBy : (info.askedBy ?? batch?.by)
    // The admin asked for this result: its goal task is reported at once, even
    // while the other members of the batch still work.
    if (askedBy === room.admin && (!isPass(text) || shown)) rt.goalTaskReported?.(room.id, member.id)
    const named = mentionsIn(text, room.members.map(rt.botOf).filter(Boolean)).found.filter(bot => bot.id !== member.id)
    let waitingPeers = false
    let batchDoneBefore = false
    if (batch !== undefined) {
      if (named.length > 0) batch.answered = true
      if (!isPass(text) || shown) {
        batch.done.push(member.name)
        ;(batch.doneIds ??= []).push(member.id)
      }
      leaveBatch(room, batch, member.id, { keep: true })
      waitingPeers = batch.pending.length > 0
      batchDoneBefore = !waitingPeers && batch.done.length > 0 && !batch.answered
    }
    // The post names its batch: its line is a result of it, and the wake that closes the
    // batch carries the results.
    const inBatch = batch === undefined ? {} : { batch: batch.key, ...(waitingPeers ? {} : { batchEnd: true }) }
    const post = (body, extra) => postToRoom(room, member, body, { late: true, ...extra, ...inBatch })
      .catch((error) => {
        if (batch !== undefined) closeBatch(batch.key)
        rt.warn('omni-ui: late group reply from %s failed: %s', member.name, error)
      })
    if (waitingPeers && named.length === 0) {
      if (!isPass(text)) await post(text, { quiet: true })
      return
    }
    const done = isPass(text) && (shown || batchDoneBefore) && askedBy !== undefined
    if (isPass(text) && !done) {
      if (batch !== undefined) closeBatch(batch.key)
      return
    }
    await post(done ? '' : text, { ...(done ? { done: true } : {}), ...(askedBy ? { askedBy } : {}) })
  }
  rt.lateRoomReply = lateRoomReply

  const memberIn = (sessionId, info) => {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info?.roomId)
    const member = rt.botOf(owner?.botId)
    return room !== undefined && member !== undefined && room.members.includes(member.id) ? { room, member } : undefined
  }
  const callsIn = (room, member, text) => mentionsIn(text, room.members.map(rt.botOf).filter(Boolean)).found.some(bot => bot.id !== member.id)
  rt.callsRoomMember = (sessionId, info, raw) => {
    const { room, member } = memberIn(sessionId, info) ?? {}
    return room !== undefined && member !== undefined && callsIn(room, member, stripOwnName(member.name, raw ?? ''))
  }

  // What a member says while it works, into the group. While the member holds its place
  // in a round, it joins that round. Later, it joins whatever round runs in the group, or
  // posts on its own. Only the members it calls with @ answer it; the member that asked
  // for the work answers the result.
  async function postStep(sessionId, info, text) {
    const waiter = info?.role === 'room' ? rt.roomWaiters.get(info.exchangeId) : undefined
    if (waiter !== undefined) return waiter.say(text)
    const { room, member } = memberIn(sessionId, info) ?? {}
    if (room === undefined) return
    ensureRoomLog(room)
    const calls = callsIn(room, member, text)
    const running = [...rt.roomProgress.values()].find(round => round.roomId === room.id)
    if (!calls && running !== undefined) {
      postInRound(room, member, text)
      return
    }
    const quiet = !calls
    await rt.save()
    await postToRoom(room, member, text, { progress: true, ...(quiet ? { quiet: true } : {}) })
  }

  // Lines a member writes close together reach the group as one message, so a burst of
  // steps does not come out as a string of messages. Its first line on work it was asked
  // for and a line that calls a member go at once; lines still held when the turn ends
  // open its result. Per group Session.
  const held = new Map()
  ctx.effect(() => () => { for (const entry of held.values()) clearTimeout(entry.timer) }, 'omni-ui: group step lines')
  const flushSteps = (sessionId) => {
    const entry = held.get(sessionId)
    clearTimeout(entry.timer)
    entry.timer = undefined
    if (entry.lines.length === 0) return undefined
    entry.last = Date.now()
    return postStep(sessionId, entry.info, entry.lines.splice(0).join('\n\n'))
  }
  rt.roomStepText = async (sessionId, info, raw, first) => {
    const { room, member } = memberIn(sessionId, info) ?? {}
    if (room === undefined) return
    const text = stripOwnName(member.name, raw)
    if (isPass(text)) return
    const entry = held.get(sessionId) ?? { last: 0, lines: [] }
    held.set(sessionId, entry)
    entry.info = info
    entry.lines.push(text)
    if ((first && info?.role === 'room') || callsIn(room, member, text) || Date.now() - entry.last >= ROOM_STEP_GAP_MS) return flushSteps(sessionId)
    entry.timer ??= setTimeout(() => void flushSteps(sessionId)?.catch(error => rt.warn('omni-ui: step lines from %s not posted: %s', member.name, error)), entry.last + ROOM_STEP_GAP_MS - Date.now())
  }
  rt.takeRoomSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return ''
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.last = Date.now()
    return entry.lines.splice(0).join('\n\n')
  }
  rt.withRoomSteps = (lines, reply) => (lines === '' ? reply : isPass(reply) ? lines : `${lines}\n\n${reply}`)

  // The user stops a member's work in this group from the group's details, including
  // any running DSH subagents it spawned (#701). Messages still waiting for that
  // member here go with it.
  async function stopMemberWork(roomId, botId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    const member = rt.botOf(botId)
    const sessionId = rt.own(room?.sessions, botId)
    const childIds = sessionId !== undefined ? (rt.descendantSubagentIds?.(sessionId) ?? []) : []
    const turnRunning = sessionId !== undefined && rt.live.get(sessionId)?.turn !== undefined
    const subRunning = sessionId !== undefined && (rt.hasSubagents?.(sessionId) === true || childIds.length > 0)
    const jobsRunning = sessionId !== undefined && (
      (rt.runningJobs?.(sessionId)?.length ?? 0) > 0
      || childIds.some(childId => (rt.runningJobs?.(childId)?.length ?? 0) > 0)
    )
    const approvalsPending = sessionId !== undefined && (
      rt.waitsForApproval?.(sessionId) === true
      || childIds.some(childId => rt.waitsForApproval?.(childId) === true)
    )
    if (room === undefined || member === undefined || sessionId === undefined || (!turnRunning && !subRunning && !jobsRunning && !approvalsPending)) return false
    dropMemberFromBatch(room, botId)
    await rt.stopSubagents?.(sessionId)
    if (turnRunning) {
      const agent = await rt.resolveAgent(sessionId)
      agent.cancel({ kind: 'user' })
    }
    await rt.stopSessionJobs?.(sessionId, 'stopped in group')
    rt.cancelApprovals?.(sessionId)
    rt.goalTaskReset?.(roomId, botId, 'Stopped by the user')
    await postToRoom(room, member, '', { quiet: true, stopped: true })
    await rt.stopSessionJobs?.(sessionId, 'stopped in group')
    rt.cancelApprovals?.(sessionId)
    return true
  }
  rt.stopMemberWork = stopMemberWork

  // The user stops everything at work in this group at once: the round the group's own
  // Session runs, which takes the member turns it started with it, then each member's
  // turn here. The round goes first, so it calls no one else meanwhile. Work the same
  // Bots do in their own chats or other groups goes on. What cannot be stopped does not
  // keep the rest going; the first failure is reported once the others are stopped.
  async function stopRoomWork(roomId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const failures = []
    const attempt = async (work) => {
      try {
        return await work()
      } catch (error) {
        rt.warn('omni-ui: stopping work in %s failed: %s', room.name, error)
        failures.push(error)
        return false
      }
    }
    const round = rt.roomActive(room.id)
    if (round) await attempt(async () => rt.stopRoomRound(room.id))
    let stopped = false
    for (const botId of room.members) stopped = (await attempt(() => stopMemberWork(room.id, botId))) || stopped
    if (failures.length > 0) throw failures[0]
    return round || stopped
  }
  rt.stopRoomWork = stopRoomWork
  Object.assign(rt, {
    workingInRoom: workingIn,
    roomBatchPending: roomId => Object.values(batches()).some(batch => batch.roomId === roomId && batch.pending.length > 0),
  })

  // The round said such a member posts when done; a failed model call is how it ended.
  // Nobody answers it unless other members of its batch already finished and waited on
  // the barrier for this member.
  async function lateRoomFailure(sessionId, info, failure) {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    // The failed turn answers one call; without that call, every batch of the member ends.
    const owed = info.askedBy !== undefined ? [batchOf(room.id, member.id, info.askedBy)].filter(Boolean) : batchesOf(room.id, member.id)
    for (const batch of owed) leaveBatch(room, batch, member.id, { keep: true })
    const woken = owed.find(batch => batch.pending.length === 0 && batch.done.length > 0 && !batch.answered)
    for (const batch of owed) if (batch !== woken) closeBatch(batch.key)
    const wakeCaller = woken?.by
    const { code, status, message } = failure
    rt.goalTaskReset?.(room.id, member.id, 'Could not finish: its model call failed')
    noteFailure(room, member, failure)
    await postToRoom(room, member, `Could not finish: its model call failed (${failureLine(failure)}).`, {
      late: true,
      ...(wakeCaller ? { askedBy: wakeCaller, batch: woken.key, batchEnd: true } : { quiet: true }),
      failed: { code, ...(status ? { status } : {}), message },
    }).catch((error) => {
      if (woken !== undefined) closeBatch(woken.key)
      rt.warn('omni-ui: late group failure from %s failed: %s', member.name, error)
    })
  }
  rt.lateRoomFailure = lateRoomFailure

  // A group the user just made opens with its admin asking what the group is for.
  async function greetRoom(roomId) {
    const room = rt.roomOf(roomId)
    if (!room?.admin) return
    const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[Group chat created]' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'kickoff', exchangeId: randomUUID(), senderName: 'You', roomId: room.id },
    }))
    await ctx.sessions.flush(agent.session)
  }
  rt.greetRoom = greetRoom
  rt.openRoomCold = openColdRoom

  function reportText(round) {
    const lines = round.rows.filter(row => row.kind === undefined).map(row => `${row.name}: ${row.text}`)
    const waiting = round.rows.filter(row => row.kind === 'approval').map(row => row.name)
    const working = round.rows.filter(row => row.kind === 'working').map(row => row.name)
    return [
      lines.length > 0 ? `Replies to your post (oldest first):\n${lines.join('\n')}` : 'Nobody replied to your post.',
      working.length > 0 ? `Still working on it: ${working.join(', ')}. Each posts its result in the group when done, not to you; read_group_chat shows it.` : '',
      waiting.length > 0 ? `Waiting for the user's approval: ${waiting.join(', ')}. What they say afterwards is posted in the group, not sent to you; read_group_chat shows it.` : '',
      round.passed.length > 0 ? `Stayed silent: ${round.passed.join(', ')}.` : '',
      round.failed.length > 0 ? `Could not answer because their model call failed: ${round.rows.filter(row => row.kind === 'failed').map(row => `${row.name} (${failureLine({ code: row.code, status: row.status, message: row.text })})`).join(', ')}.` : '',
    ].filter(Boolean).join('\n\n')
  }

  function prepareReport(room, { post, rows, passed, failed }) {
    const text = reportText({ rows, passed, failed })
    const key = post.postId ? `group:${room.id}:${post.postId}` : undefined
    if (key && rt.wakeLog?.byKey(key)) return { skip: true }
    const id = randomUUID()
    const sub = post.sub
    const child = state.works?.[sub]
    const work = child && state.works[child.parent] ? child.parent : undefined
    const late = work === undefined && sub !== undefined && state.abandonedWorks?.[sub] !== undefined
    const body = late ? LATE_ANSWER + text : text
    const back = rt.roomOf(post.fromRoomId)?.sessions?.[post.botId]
    const sessionId = back ?? rt.chatOf(post.botId)
    const written = rt.wakeLog?.intent({
      id, kind: 'group-report', botId: post.botId, key: key ?? `group:${room.id}:${id}`,
      sessionId, roomId: room.id, ...(post.fromRoomId !== undefined ? { returnRoomId: post.fromRoomId } : {}),
      report: { role: 'report', note: room.name, text: body, ...(work ? { work, replyTo: sub } : {}) },
      ...(sub ? { sub } : {}), ...(late ? { late: true } : {}),
    }) === 'written'
    const closed = sub === undefined ? undefined : rt.closeWork(sub, `Group "${room.name}"`, text, { externalNotice: true })
    if (closed === undefined && late) rt.abandonedWork?.(sub)
    if (closed !== work) rt.warn('omni-ui: group report %s closed %s, expected %s', id, closed, work)
    const tainted = rows.some(row => row.tainted === true)
    return { id, written, post, sessionId, body, work, sub, tainted }
  }

  async function sendReport(room, p) {
    const sessionId = rt.roomOf(p.post.fromRoomId)?.sessions?.[p.post.botId] ?? rt.chatOf(p.post.botId)
    const options = p.written ? rt.wakeLog.firstOptions(p.id) : undefined
    try {
      if (options && !options.shouldSend()) return
      if (p.written && sessionId !== p.sessionId && sessionId !== undefined) rt.wakeLog.moved(p.id, sessionId)
      await rt.deliver(
        { toId: p.post.botId, sessionId, role: 'report', roomId: room.id, text: p.body,
          ...(p.tainted ? { tainted: true } : {}),
          ...(p.work ? { work: p.work, replyTo: p.sub } : {}), exchangeId: p.id, ...(p.written ? { wake: true } : {}) },
        options,
      )
    } catch (error) {
      rt.warn('omni-ui: group report to %s failed: %s', p.post.name, error)
    } finally {
      if (p.written) rt.wakeLog.firstFinished(p.id)
    }
  }

  // A group chat's own Session never consults the model: models drift from "only call
  // group_relay" (they message one member directly when the user names it), so the
  // relay step is synthesized here. Auxiliary calls such as titles, and Omni's own
  // calls for the room such as image readings, still reach the model.
  ctx.on('llm/stream', (options, next) => {
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || options.purpose !== undefined || rt.ownRequest(options)) return next()
    return (async function* relayOrPass() {
      await rt.load()
      const room = rt.roomOf(options.sessionId)
      if (room === undefined) {
        yield* next()
        return
      }
      // Plugins append context as user-role messages (time, attachments), so only a
      // message from the user, a scheduled task, or a Bot's post after the last model or
      // tool step starts a relay.
      const opens = message => message.role === 'user'
        && (message.source?.kind === 'user' || message.source?.kind === 'schedule' || (message.source?.kind === SOURCE_KIND && (message.source.role === 'post' || message.source.role === 'kickoff' || message.source.role === 'goal')))
      const latest = [...options.messages].reverse()
        .find(message => message.role === 'assistant' || message.role === 'tool' || opens(message))
      if (latest?.role !== 'user') {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const declared = new Set((options.tools ?? []).map(tool => tool.name))
      // Neither relay path is declared, so a synthesized call could only fail
      // unseen. The assemble scope keeps this unreachable; if it is reached the
      // step ends with a line the user can read instead.
      if (!declared.has('group_relay') && !declared.has('run_code')) {
        rt.warn('omni-ui: group %s cannot relay: group_relay is not available in its Session', room.name)
        const text = 'This group could not pass the message on: its relay tool is not available. Restart Omni; if it keeps happening, report it.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const id = `toolu_relay_${randomUUID().replace(/-/g, '')}`
      // Every round is new work, even though the tool needs no input. Its id keeps
      // DSH's repeat-call guard from treating consecutive relay turns as a loop.
      const roundId = `${Date.now()}-${randomUUID()}`
      // Only for a group made under the PTC preset, which can call nothing but run_code;
      // new group Sessions get the standard preset.
      const usePtc = declared.has('run_code') && !declared.has('group_relay')
      if (usePtc && rt.botRunnerRequired !== undefined) {
        const previousStep = options.messages.findLastIndex(message => message.role === 'assistant' || message.role === 'tool')
        if (options.messages.slice(previousStep + 1).some(message => isBotGroupPost(rt, message))) throw noBotRunner()
      }
      const [name, args] = usePtc
        ? ['run_code', JSON.stringify({ description: `Relay the group chat to its Bots (${roundId})`, code: `inspect(await tools.group_relay({ roundId: ${JSON.stringify(roundId)} }))`, timeoutMs: 600_000 })]
        : ['group_relay', JSON.stringify({ roundId })]
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })()
  })
}
