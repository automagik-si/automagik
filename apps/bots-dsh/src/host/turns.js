// Turns: what each Bot Session is doing now (for its mascot), which turns another Bot
// triggered, the waiters and inboxes of group rounds, and routing a finished turn's reply.
//
// Turn tracking: which turns were triggered by another Bot, and what they said.
import { chosenIdentity, originalReviewContent } from '../shared/solver-model.js'
import { requestedSkills } from './skill-library-call.js'
import { chatPersonParts, personParts } from './skill-message.js'
import { randomUUID } from 'node:crypto'
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { closesPart } from './caller-view.js'
import { CONSECUTIVE_TOOL_ERROR_PAUSE, HANDOFF_ACK, LATE_ANSWER, MESSAGE_INLINE_MAX, REFERENCE_KIND, REPEAT_TOOL_CALL_PAUSE, REPEAT_TOOL_CYCLE_PAUSE, REPLY_KIND, SOURCE_KIND, STEER_CUT, cutByUpdate, switchCutBy } from './constants.js'
import { cleanText } from './diagnostics.js'
import { isConsecutiveRecoverableCode } from '../shared/failure-recovery.js'
import { normalizeFailureCode } from './overload.js'
import { absoluteLinks } from './links.js'
import { rawTextOf, splitRef, textOf } from './text.js'
import { viaOf } from '../shared/im-platforms.js'
import { BRIDGE_ACTIVITY_RECORD, bridgeOriginOf, toolEventOf } from '../shared/tool-activity.js'
import { TURN_FAILURE_RECORD, requestProviderOf } from '../shared/turn-failure.js'
import { reminderText } from './schedules.js'
import { modelOf, replyModel } from './solver-progress.js'
import { actualSolver } from './review-guard.js'

// What a running tool call is about, for an approval card.
export const detailOfArgs = raw => {
  let args
  try { args = JSON.parse(raw ?? '{}') } catch { args = {} }
  const first = keys => keys.map(key => args?.[key]).find(value => typeof value === 'string' && value.trim() !== '')
  const text = first(['description', 'justification'])
  const code = first(['command', 'cmd', 'file_path', 'path', 'url', 'query'])
  return { ...(text ? { text: text.trim().slice(0, 300) } : {}), ...(code ? { code: code.trim().slice(0, 400) } : {}) }
}

// What one ask would do, as text, when one shown field says all of it: the command, path, url
// or query detailOfArgs shows, in full. Words about the call (a shell's `description`, any
// `justification`) and its timeout change nothing it does and are left out, as stops.js does;
// its sandbox request is kept in the identity. Anything else (a write's content, a message, several targets) makes the
// ask its own: two such asks never share a card, since the card could not show what differs.
const SHOWN_TARGETS = ['command', 'cmd', 'file_path', 'path', 'url', 'query']
const SHELLS = new Set(['bash', 'pwsh'])
const SIDE_ARGS = new Set(['justification', 'sandbox_permissions', 'timeout', 'timeout_ms'])
// A control character (a line break, a tab) would show on one line what runs as two.
const CONTROL = /[\u0000-\u001f\u007f]/
// An agent's own call through ACP (acp-dsh tool.js callArguments) is shown by its title, which
// the ask's reason carries; its input is the agent's raw call. Two such asks are one capability
// only when everything but the call's own id is the same, byte for byte, so nothing can differ
// between them unseen.
const AGENT_CALL = 'acp_tool'
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value)
export function capabilityOfArgs(raw, tool) {
  if (typeof raw !== 'string') return undefined
  let args
  try { args = JSON.parse(raw) } catch { return undefined }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  if (tool === AGENT_CALL) {
    const { id: _id, ...call } = args
    return typeof call.title === 'string' && call.title.trim() !== '' && call.input !== undefined ? canonical(call) : undefined
  }
  const kept = Object.keys(args).filter(key => !SIDE_ARGS.has(key) && !(SHELLS.has(tool) && key === 'description'))
  if (kept.length !== 1 || !SHOWN_TARGETS.includes(kept[0])) return undefined
  const value = args[kept[0]]
  // detailOfArgs shows the trimmed value up to 400 characters: past that the card would cut it.
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim() || value.length > 400 || CONTROL.test(value)) return undefined
  // The sandbox a step asks for is part of what it would do: asks for different ones never merge.
  return JSON.stringify([kept[0], value, args.sandbox_permissions ?? null])
}

// Turns that open with no person or Bot asking: a goal round, which carries a reply the
// person waits for. A Bot's request that lands inside one joins it rather than claiming it,
// so its reply stays in the chat (issue #62).
export const opensByItself = source => source?.kind === 'goal'

const firstBotRequest = source => source?.role === 'request' && source.deferred !== true
  && source.resumed !== true && source.resumedByUpdate !== true && source.retried !== true

export const scopedBotRequest = (bot, source, direct) => direct && bot?.reviewGuard === true
  && firstBotRequest(source) && actualSolver(bot)

// DSH injects a schedule-change notice as context when a task changes elsewhere.
const scheduleNotice = message => message?.source?.kind === 'schedule'
  && textOf(message.content).startsWith('[SCHEDULE CHANGE]')

// A step containing a handoff and any other opener needs a model reply.
export const opensTurn = message => {
  const source = message?.source
  return source?.kind === 'user' || source?.kind === 'session-auto-resume' || source?.kind === 'retry' || source?.kind === REPLY_KIND
    || (source?.kind === 'schedule' && !scheduleNotice(message)) || source?.kind === SOURCE_KIND || opensByItself(source)
}

// Pauses triggered by runaway tool/switch loop guards so the Bot stops safely
// and surfaces a Resume action with guidance.
export const PAUSED_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])
export const PAUSE_LOOP_CUT = 'ds-bot/pause-loop'

const NON_RUNAWAY_TOOL_ERROR_CODES = new Set([
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'CUA_USER_DENIED',
  'CUA_SESSION_RESTARTED',
  'CODE_RUN_FAILED',
])
const USER_DENIAL_TEXT = /The user did not allow\b|^User denied\b|approval rejected|(?:rejected|denied) by (?:the )?user|cancelled by (?:the )?user/i

// Failures only the user can fix: a key, a sign-in, a balance. They block the Bot
// until it is fixed (`bot.blocked`, for the repair card).
export const BLOCKING_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT'])
// The ones a key set outside a turn can fix, and the ones a sign-in can (unblockBots).
// A balance only a turn that completes shows fixed, as Retry runs one.
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
const SIGN_IN_CODES = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])

// A failed turn's `LlmFailure`, kept to what can be shown and logged. Like DSH's own
// error row, an AUTH failure loses its message: providers may echo part of the key.
export function turnFailure(error) {
  const code = normalizeFailureCode(error)
  const message = code === 'AUTH' || typeof error?.message !== 'string' ? '' : error.message.trim().slice(0, 500)
  return {
    code,
    message,
    ...(typeof error?.status === 'number' ? { status: error.status } : {}),
    ...(typeof error?.requestId === 'string' ? { requestId: error.requestId } : {}),
    ...(typeof error?.pauseNote === 'string' ? { pauseNote: error.pauseNote } : {}),
  }
}

export const failureLine = failure => `${failure.code}${failure.status ? ` ${failure.status}` : ''}${failure.message ? `: ${failure.message.slice(0, 200)}` : ''}`

const closingReviews = new WeakSet()

// The reply a sender waits for, sent the way a finished turn sends it: the work it was
// for closes, and the answer goes up to the Bot that asked. `id` is the Session the
// answer comes from; `source` is the trigger the turn answered.
export function answerSender(rt, id, source, text, long, shouldSend, model, review = { reviewText: text }, {
  solverEvents, heldRouteResolved = false,
} = {}) {
  if (!review?.legacyHeld || heldRouteResolved) return sendAnswer(rt, id, source, text, long, shouldSend, model, review, solverEvents)
  const work = rt.state.works[source.exchangeId]
  if (work === undefined) return
  const generation = rt.teamGeneration?.()
  const name = rt.botOf(rt.selfOf(id))?.name
  void rt.recoverHeldReview(id, source, review, name).then(recovered => {
    if (shouldSend?.() === false || rt.sameTeam?.(generation) === false || rt.state.works[source.exchangeId] !== work
      || work.heldReviewText !== review.reviewText || work.heldFirstLine !== review.firstLine) return
    sendAnswer(rt, id, source, text, long, shouldSend, recovered.model, review, recovered.solverEvents)
  }).catch(error => rt.warn('omni-ui: could not settle held reviewer work: %s', error))
}

function sendAnswer(rt, id, source, text, long, shouldSend, model, review, solverEvents) {
  const back = rt.roomOf(source.senderRoomId)?.sessions?.[source.senderSessionId]
  const fromId = rt.selfOf(id)
  const name = rt.botOf(fromId)?.name ?? 'The other Bot'
  // When the work this answers was opened, read before closeWork deletes it: a Solver's review
  // mark counts a verdict only for work its current request opened (review-mark.js).
  const answered = rt.state?.works?.[source.exchangeId]
  if (closingReviews.has(answered)) return
  const exchangeId = randomUUID()
  const request = source.senderRoomId === undefined
    ? rt.designatedReplyRequest?.(source.senderSessionId, fromId, source.exchangeId, answered) : undefined
  const reviewReceipt = request === undefined ? undefined : randomUUID()
  const reply = answered && answered.from === source.senderSessionId && answered.to === fromId
    && answered.room === undefined && answered.fromRoom === undefined
    ? { exchangeId, replyTo: source.exchangeId, reviewReceipt } : undefined
  // The verdict uses the selected reviewer's own reply. Notices and child results
  // still travel with the answer and receipt, without supplying verdict evidence.
  const onReplyRecorded = rt.reviewVerdict?.(fromId, source.senderSessionId, source.senderRoomId, review?.reviewText,
    answered?.at, reply, reply === undefined ? undefined : model, review?.firstLine, solverEvents, review?.legacyHeld, review?.generation)
  const durableResult = onReplyRecorded?.ready !== undefined
  if (durableResult) closingReviews.add(answered)
  const generation = rt.teamGeneration?.()
  let closed = false
  const replyIntent = { exchangeId, fromId, toId: source.senderSessionId, sessionId: back ?? rt.chatOf?.(source.senderSessionId),
    ...(back !== undefined ? { roomId: source.senderRoomId } : {}), ...(reviewReceipt ? { reviewReceipt } : {}) }
  const managed = !durableResult && rt.canSettleHandoff?.(source.exchangeId, replyIntent)
  const close = () => {
    if (durableResult && (rt.sameTeam?.(generation) === false || rt.state?.works?.[source.exchangeId] !== answered)) {
      throw new Error('The reviewer work changed before its reply was saved.')
    }
    const result = rt.closeWork?.(source.exchangeId, name, text, durableResult ? { externalNotice: true } : undefined)
    closed = true
    return result
  }
  const work = durableResult || managed ? answered.parent : close()
  const late = !durableResult && work === undefined ? rt.abandonedWork?.(source.exchangeId) : undefined
  const marker = late === undefined ? '' : LATE_ANSWER
  const body = marker === '' ? (long?.text ?? text) : `${marker}${long?.text ?? text}`
  const length = long === undefined ? undefined : late === undefined ? long.length : (long.length ?? text.length) + marker.length
  const args = {
    fromId, fromSessionId: id, toId: source.senderSessionId,
    ...(back ? { sessionId: back } : {}),
    text: body,
    ...(length === undefined ? {} : { files: long.files, length }),
    role: 'reply', replyTo: source.exchangeId, exchangeId,
    ...(reviewReceipt ? { reviewReceipt } : {}),
    ...(work ? { work } : {}),
    ...(managed ? { handoffReply: true, handoffAt: answered.at, ...(body === text ? {} : { handoffText: text }),
      ...(back ? { handoffRoomId: source.senderRoomId } : {}) } : {}),
  }
  // Register the recoverable note before the team write so orderly stop can
  // drain it even when the strict writer refuses to close the work. If the
  // note is unavailable, only a confirmed team write can authorize delivery.
  if (managed) closingReviews.add(answered)
  const confirmed = managed ? rt.noteHandoffReply(args, generation).then(async noted => {
    const givingUp = rt.handoffGiveUp(source.exchangeId)
    if (givingUp !== undefined) await givingUp
    if (rt.sameTeam?.(generation) !== true || rt.state.works[source.exchangeId] !== answered
      || !rt.canSettleHandoff(source.exchangeId, replyIntent)) return false
    return await rt.closeWork(source.exchangeId, name, text, undefined, { replyIntent, inlineResult: !noted })?.saved === true
  }).catch(error => {
    rt.warn('omni-ui: could not save the handed-on result: %s', error)
    return false
  }) : undefined
  const stillPending = () => rt.handoffCanSend(work, source.exchangeId, exchangeId)
  const canSend = confirmed === undefined ? shouldSend
    : (...values) => rt.sameTeam?.(generation) !== false && stillPending() && shouldSend?.(...values) !== false
  void rt.deliver(args, { shouldSend: canSend, onReplyRecorded,
    ...(managed ? { confirmHandoff: async () => await confirmed && stillPending(),
      onHandoffAccepted: () => rt.handoffAccepted(work, source.exchangeId, exchangeId) } : {}),
    ...(durableResult ? { closeReviewWork: close } : {}) }).then(sent => {
    if (sent === undefined && durableResult && !closed) closingReviews.delete(answered)
  }).catch(async (error) => {
    if (managed) {
      if (!await confirmed || canSend?.() === false) return
      const prefix = `${name} could not send its reply to you (${failureLine(turnFailure(error))}); what it had answered:\n`
      const recordedReview = rt.handoffNoteForWork(source.exchangeId, answered.at)?.reviewReply
      if (!await rt.failHandoffReply(work, source.exchangeId, exchangeId, prefix, generation, recordedReview)) return
      const notice = { ...args, text: prefix + body, handoffFailure: true,
        ...(recordedReview ? { reviewReply: recordedReview } : {}),
        ...(length === undefined ? {} : { length: prefix.length + length }) }
      await rt.noteHandoffReply(notice, generation)
      if (!canSend()) return
      void rt.deliver(notice, { shouldSend: canSend,
        onHandoffAccepted: () => rt.handoffAccepted(work, source.exchangeId, exchangeId) })
        .catch(again => rt.warn('omni-ui: reply failure notice not delivered: %s', again))
      return
    }
    if (durableResult && !closed) closingReviews.delete(answered)
    if (canSend?.() === false) return
    rt.warn('omni-ui: reply delivery failed: %s', error)
    if (!closed) return
    // The reply never reached the asker: its note goes — the notice below carries
    // what it answered — the result kept with the work is marked, and the failure
    // reaches the asker the way the reply would have, so the work goes on and its
    // answer names it.
    rt.forgetDelivery?.(exchangeId)
    rt.answerMissed?.(source.exchangeId)
    const said = `${name} could not send its reply to you (${failureLine(turnFailure(error))}); what it had answered:\n`
    void rt.deliver({
      fromId: rt.selfOf(id),
      toId: source.senderSessionId,
      ...(back ? { sessionId: back } : {}),
      text: `${said}${long?.text ?? text}`,
      ...(long?.length === undefined ? {} : { files: long.files, length: said.length + long.length }),
      role: 'reply',
      replyTo: source.exchangeId,
      ...(reviewReceipt ? { reviewReceipt } : {}),
      ...(work ? { work } : {}),
    }, { shouldSend: canSend, ...(reviewReceipt ? { onReplyRecorded } : {}) }).catch(again => rt.warn('omni-ui: reply failure notice not delivered: %s', again))
  }).finally(() => { if (managed) closingReviews.delete(answered) })
}

// A turn that cannot answer joined requests hands room calls back separately and Bot requests as one batch.
export async function handBackRequests(rt, sessionId, toId, joined, deliver = args =>
  rt.deliver(args).catch(error => rt.warn('omni-ui: deferred request delivery failed: %s', error))) {
  const send = ({ info, text }, extra = {}) => deliver({
    fromId: info.senderSessionId,
    toId,
    sessionId,
    text,
    role: info.role,
    exchangeId: info.exchangeId,
    ...(info.roomId ? { roomId: info.roomId } : {}),
    ...(info.askedBy ? { askedBy: info.askedBy } : {}),
    ...(info.senderRoomId ? { fromRoomId: info.senderRoomId } : {}),
    ...(info.work ? { work: info.work } : {}),
    ...(info.replyTo ? { replyTo: info.replyTo } : {}),
    deferred: true,
    ...extra,
  })

  const calls = joined.filter(request => request.info.role === 'room')
    .map(request => send(request, { note: 'you read this call during your last task; answer it now' }))
  const [first, ...rest] = joined.filter(request => request.info.role !== 'room')
  if (first !== undefined) {
    if (rest.length === 0) calls.push(send(first))
    else {
      const requests = [first, ...rest]
      const names = [...new Set(requests.map(request => request.info.senderName).filter(name => typeof name === 'string' && name !== ''))]
      const text = requests.map(request => `${request.info.senderName ?? 'a Bot'}:\n${request.text}`).join('\n\n')
      calls.push(send({ ...first, text }, {
        ...(names.length > 0 ? { fromName: names.join(', ') } : {}),
        joined: rest.map(request => ({ info: request.info, text: request.text })),
      }))
    }
  }
  return (await Promise.all(calls)).every(Boolean)
}

// A group's own Session never reaches a model, so the snapshot DSH prepared there
// rides with the user's queued message to the members who answer it.
export function attachReference(queued, source, text) {
  const post = queued?.findLast(item => item.botId === undefined && item.kickoff !== true)
  if (post === undefined || text === '') return
  const labels = (Array.isArray(source?.references) ? source.references : [])
    .map(reference => reference?.label).filter(label => typeof label === 'string' && label !== '')
  post.references = [...(post.references ?? []), { labels, text }]
}

// A tool call some models write into their text instead of making it (the XML-like
// form of their own chat template). A reply cut off in the middle of such a call can
// keep only its closing tags, so those count as one too, or only the first tags of a
// parameter. Some models write the CJK brackets, so both forms match.
const TAG_OPEN = '[<＜]'
const TAG_CLOSE = '[>＞]'
const TOOL_CALL_TAG = `${TAG_OPEN}tool_call${TAG_CLOSE}`
const FUNCTION_TAG = `${TAG_OPEN}function=[\\w.-]+${TAG_CLOSE}`
const PARAMETER_TAG = `${TAG_OPEN}parameter=[\\w.-]+${TAG_CLOSE}`
const CLOSING_TAG = `${TAG_OPEN}/(?:parameter|function|tool_call)${TAG_CLOSE}`
const WRITTEN_CALL = new RegExp(`${TOOL_CALL_TAG}\\s*${TAG_OPEN}function=|${FUNCTION_TAG}\\s*${TAG_OPEN}parameter=|${CLOSING_TAG}`)
export const writesToolCall = text => typeof text === 'string' && WRITTEN_CALL.test(text)
export const stripWrittenCalls = text => text
  .replace(new RegExp(`${TOOL_CALL_TAG}[\\s\\S]*?(?:${TAG_OPEN}/tool_call${TAG_CLOSE}|$)`, 'g'), '')
  .replace(new RegExp(`${FUNCTION_TAG}[\\s\\S]*?(?:${TAG_OPEN}/function${TAG_CLOSE}|$)`, 'g'), '')
  .replace(new RegExp(`(?:${CLOSING_TAG}|${PARAMETER_TAG})\\s*`, 'g'), '')
  .trim()

// Under DSH's PTC presentation the model calls only this tool; the program's sub-calls
// are the tools it really runs.
const PROGRAM_TOOL = 'run_code'
// DSH's delegation tools, named by the tool instance: a spawn child and a fork.
const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork'])
// A settled child's closing text, or why it ended without one. A child that did
// not finish says so: output it left behind can be partial, so the reason it
// ended is part of its result.
const subEndText = (data) => {
  const text = textOf(data?.lastAssistantMessage)
  const reason = typeof data?.stopReason === 'string' ? data.stopReason : ''
  if (text === '') return `subagent ended${reason === '' ? '' : ` (${reason})`} without a closing message.`
  return reason === '' || reason === 'completed' ? text : `subagent ended (${reason}) before it finished. What it had written:\n${text}`
}

const RETRY_TEXT = 'Your last reply wrote a tool call as plain text (<tool_call>…), so it did not run and nothing happened. Call the tool through the tool interface now, then reply as you meant to.'
const RETRY_PROMISE_TEXT = 'Your last reply said you would start working, but you ended the turn without calling any tool, so nothing ran. Call the tools you need and do the work now. If your last reply already was your whole answer, reply [PASS]; it stays posted.'
// The turn number a running turn gets when it started before this plugin was loaded and
// dsh does not say which number it has. dsh numbers turns from 1, so this one is unused.
const RECOVERED_TURN = -1
// A turn cut off at the model's output limit is not a finish. Whoever reads its answer
// is told, so half an answer is not taken as the whole one and silence is not taken as
// a deliberate one.
const CUT_OFF_NOTE = '[cut off at the model\'s output limit; the answer is not complete]'
const CUT_OFF_EMPTY_NOTE = '[cut off at the model\'s output limit before it wrote anything]'
// The answer a cut-off turn leaves: what it said, marked as unfinished, or the line
// that stands in for a turn that wrote nothing at all.
export const cutOffText = said => (said === '' ? CUT_OFF_EMPTY_NOTE : `${said}\n\n${CUT_OFF_NOTE}`)

// A reply that only promises to start investigating/checking/running tools now without
// actually calling a tool or handing off with @Name (#469). A verb followed by 过了,
// 完了, 完毕 or 好了 reports work that is done; 查看过去… still promises. A miss leaves
// the work undone, while a wrong match only costs a turn the member can pass, so the
// rest of the reply is not judged.
const PROMISED_WORK = /(?:^(?:收到|好的|明白|好|行|没问题|了解)[，,、。.!！：\s]*(?:我(?:现在|这就|先|马上|立刻|去|来)?(?:开始|着手|去|来|准备)?(?:排查|检查|调查|查看|看看|搜索|搜一下|分析|处理|执行|运行|跑一下|修改|修复|实现|编写|整理|验证|测试|读一下|翻一下)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了)|(?:现在|马上|立刻)?(?:开始|着手)(?:执行|处理|排查|检查|调查|干活|开工)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了)|开工(?:[。！!，,\s]|$))|^(?:开工(?:[。！!，,\s]|$)|我(?:现在|这就|先|马上|立刻)(?:开始|着手|去)(?:排查|检查|调查|查看|搜索|分析|处理|执行|运行|修改|修复|实现|编写|整理|验证|测试)(?!过了|过(?:[，,。.!！、；;\s]|$)|完了|完毕|好了))|\b(?:(?:i\s+will|i'll|let\s+me|going\s+to)\s+(?:start|begin|check|look\s+into|investigate|search|run|inspect|read|fix|implement|work\s+on)\b|(?:starting|beginning)\s+(?:the\s+)?(?:investigation|check|search|work|execution|analysis)\b|^on\s+it[,.\s!]+(?:i'll|i\s+will|let\s+me|starting|checking)\b))/i
export const promisesWork = text => typeof text === 'string' && text.trim().length <= 240 && PROMISED_WORK.test(text.trim())

// Register after the team's other request-error hooks so even a short-circuit is observed.
export function installAhead(rt) {
  rt.ctx.on('agent/request-error', async (payload, next) => {
    const { agent, turn, step, provider } = payload
    const session = agent?.session
    const id = session?.id
    if (id === undefined || (!rt.isBotSession(id) && !rt.roomOf(id)) || typeof provider !== 'string' || provider === '') return next()
    const entry = rt.liveOf(id)
    const attempt = entry.requestAttempt ?? { session, turn, step }
    if (attempt.session !== session || attempt.turn !== turn || attempt.step !== step) return next()
    entry.requestAttempt = attempt
    attempt.provider = provider
    const decision = await next()
    if (decision?.kind === 'retry') attempt.provider = undefined
    return decision
  }, { prepend: true })
}

export function install(rt) {
  const { ctx, state } = rt
  rt.reviewWorkClosing = work => closingReviews.has(work)
  rt.turnCutSnapshot = (id) => {
    const entry = rt.live.get(id)
    return { info: entry?.info, joined: entry?.joined ?? [], later: entry?.later ?? [] }
  }

  // The retry goes where the turn's trigger came from: a group round's waiter or a
  // Bot's request keeps its exchange; anything else is a nudge in the Bot's own chat.
  const retryTurn = (id, info, note, text) => {
    const keeps = info !== undefined && (info.role === 'room' || expectsReply(info))
    return rt.deliver({
      ...(keeps && info.senderSessionId ? { fromId: info.senderSessionId } : {}),
      toId: rt.selfOf(id),
      sessionId: id,
      role: keeps ? info.role : 'retry',
      ...(keeps && info.roomId ? { roomId: info.roomId } : {}),
      ...(keeps && info.exchangeId ? { exchangeId: info.exchangeId } : {}),
      ...(info?.work ? { work: info.work } : {}),
      ...(keeps && info.audience ? { audience: info.audience } : {}),
      ...(keeps && info.askedBy ? { askedBy: info.askedBy } : {}),
      ...(keeps && info.senderRoomId ? { fromRoomId: info.senderRoomId } : {}),
      note,
      retried: true,
      text,
    })
  }
  const retryWrittenCall = (id, info) => retryTurn(id, info, 'your tool call did not run', RETRY_TEXT)
  const retryPromisedWork = (id, info) => retryTurn(id, info, 'you stopped before calling any tool', RETRY_PROMISE_TEXT)

  /** @type {Map<string, {turn?:number, pending?:any, pendingText?:string, info?:any, texts:string[], opened?:boolean, joined?:{info:any, from:number}[]}>} */
  const live = new Map()
  /** @type {Map<string, {sessionId:string, resolve:(text:string|null)=>void, fail:(failure:any)=>void, touch:()=>void, approval:()=>void}>} member turn waiters keyed by exchange id */
  const roomWaiters = new Map()
  /** @type {Map<string, {roomId:string, replies:any[], members:string[], speaking:string|null}>} */
  const roomProgress = new Map()
  /** @type {Map<string, {text:string, botId?:string, name?:string, reportBack?:boolean, kickoff?:boolean, references?:{labels:string[], text:string}[]}[]>} messages a room's next relay posts */
  const roomInbox = new Map()
  const queueRoomMessage = (roomId, item) => roomInbox.set(roomId, [...(roomInbox.get(roomId) ?? []), item])
  const isHumanUserSource = source => source?.kind === 'user'
    && !source.handoff && !source.resumed && !source.resumedByUpdate && !source.forwarded && !source.generated
  const closeRoomCards = (roomId, outcome = 'replied') => {
    if (typeof roomId !== 'string' || roomId === '') return
    let changed = false
    for (const [sessionId, card] of Object.entries(state.questions ?? {})) {
      if (card?.roomId !== roomId) continue
      rt.closeCard?.(sessionId, card, outcome)
      delete state.questions[sessionId]
      changed = true
    }
    for (const [sessionId, card] of Object.entries(state.views ?? {})) {
      if (card?.roomId !== roomId) continue
      rt.closeCard?.(sessionId, card, outcome)
      delete state.views[sessionId]
      changed = true
    }
    if (changed) void rt.save().catch(() => {})
  }
  // Member turns of a group round the user stopped: what they end with stays out of the group.
  const stoppedRoomTurns = new Set()
  // Running DSH subagents spawned by each Bot Session: parentSessionId → Map<childId, {childId, label?, since}>.
  /** @type {Map<string, Map<string, {childId:string, label?:string, since:number}>>} */
  const subagentsByParent = new Map()
  /** @type {Map<string, string>} childId → parentSessionId */
  const subagentParent = new Map()
  // Subagent child IDs and parent Sessions whose subagents were stopped by the user;
  // late settlement notices from these stopped children must not wake the parent (#701).
  const stoppedSubagents = new Set()
  const stoppedSubagentParents = new Set()
  const stoppedToolJobSessions = new Set()
  /** @type {Map<string, Set<string>>} */
  const stoppedJobIdsBySession = new Map()
  // Exchanges whose promise-only opening the group already got before the retry: the
  // retried turn counts it as shown, so a [PASS] there still hands the result back.
  const promisedOpenings = new Set()

  const STOPPED_KEPT = 200
  const rememberStopped = (set, value) => {
    set.add(value)
    if (set.size > STOPPED_KEPT) set.delete(set.values().next().value)
  }
  const isExpectedJobEndError = (error) => {
    const code = typeof error?.code === 'string' ? error.code : ''
    const msg = typeof error?.message === 'string' ? error.message : String(error ?? '')
    return code === 'ENOENT' || /unknown job|not found|already[- ]?(?:finished|ended|exited|stopped)|not running/i.test(msg)
  }
  const rememberStoppedJobId = (sessionId, jobId) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof jobId !== 'string' || jobId === '') return
    let set = stoppedJobIdsBySession.get(sessionId)
    if (set === undefined) {
      stoppedJobIdsBySession.set(sessionId, set = new Set())
      while (stoppedJobIdsBySession.size > STOPPED_KEPT) {
        stoppedJobIdsBySession.delete(stoppedJobIdsBySession.keys().next().value)
      }
    } else {
      stoppedJobIdsBySession.delete(sessionId)
      stoppedJobIdsBySession.set(sessionId, set)
    }
    rememberStopped(set, jobId)
  }
  const suppressToolJobs = (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') rememberStopped(stoppedToolJobSessions, sessionId)
  }
  const toolJobIdOf = (message) => {
    const direct = message?.source?.jobId ?? message?.jobId
    if (typeof direct === 'string' && direct !== '') return direct
    const text = textOf(message?.content)
    const match = /^background job ([^\s(:]+?)(?=$|[\s(:]|\.(?:\s|$))/.exec(text)
    return match?.[1]
  }
  const isStoppedToolJobNotice = (sessionId, message) => {
    if (message?.source?.kind !== 'tool-jobs') return false
    if (stoppedToolJobSessions.has(sessionId)) return true
    const stoppedIds = stoppedJobIdsBySession.get(sessionId)
    if (stoppedIds === undefined || stoppedIds.size === 0) return false
    const jobId = toolJobIdOf(message)
    return typeof jobId === 'string' && stoppedIds.has(jobId)
  }
  const hasStoppedNotices = id => stoppedSubagentParents.has(id) || stoppedToolJobSessions.has(id) || stoppedJobIdsBySession.has(id)

  function stripStoppedNotices(id, data) {
    if (!hasStoppedNotices(id)) return
    for (const inserted of data?.inserted ?? []) {
      const removeSubagent = stoppedSubagentParents.has(id)
        && (inserted?.source?.kind === 'subagent-settled' || stoppedSubagents.has(inserted?.source?.senderSessionId))
      const removeToolJob = isStoppedToolJobNotice(id, inserted)
      if (removeSubagent || removeToolJob) {
        void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then(agent => agent?.inbox?.remove(inserted.id)).catch(() => {})
      }
    }
  }

  function guardStoppedNonBotSession(id, event) {
    if (!hasStoppedNotices(id)) return
    if (event.type === 'agent/inbox/spliced') stripStoppedNotices(id, event.data)
    if (event.type !== 'user/message') return
    const source = event.data?.source
    if (source?.kind === 'subagent-settled' || source?.kind === 'agent-message') {
      if (stoppedSubagentParents.has(id) || (typeof source.senderSessionId === 'string' && stoppedSubagents.has(source.senderSessionId))) {
        void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then(agent => agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })).catch(() => {})
      }
    } else if (source?.kind === 'tool-jobs' && isStoppedToolJobNotice(id, event.data)) {
      void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then(agent => agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })).catch(() => {})
    } else if (source?.kind === 'user' || source?.kind === SOURCE_KIND) {
      stoppedSubagentParents.delete(id)
      stoppedToolJobSessions.delete(id)
    }
  }

  const clearQueuedToolJobNotices = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    const agent = ctx.get?.('agents')?.get?.(sessionId)
    if (agent === undefined) return 0
    let removed = 0
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      if (message?.source?.kind === 'tool-jobs') {
        if (agent.inbox.remove(message.id)) removed += 1
      }
    }
    return removed
  }
  async function stopSessionJobs(sessionId, reason = 'stopped') {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const jobs = ctx.get?.('jobs')
    const active = rt.runningJobs?.(sessionId) ?? []
    let killedAny = false
    for (const job of active) {
      rememberStoppedJobId(sessionId, job.id)
      try {
        const res = await jobs?.kill?.(job.id, sessionId, reason)
        if (res !== 'already-finished') killedAny = true
      } catch (error) {
        if (!isExpectedJobEndError(error)) {
          rt.warn('omni-ui: stopping background job %s for %s failed: %s', job.id, sessionId, error)
        }
      }
    }
    const cleared = clearQueuedToolJobNotices(sessionId)
    if (active.length > 0 || cleared > 0) suppressToolJobs(sessionId)
    return killedAny || active.length > 0 || cleared > 0
  }

  // Runaway loop protection (#2424, #3080): pause on N consecutive non-user-denial
  // tool errors, identical repeated tool calls, or repeating 2-step cycles.
  /** @type {Map<string, { consecutiveErrors: number, recentCalls: string[], paused?: any }>} */
  const runawayGuards = new Map()
  const nonRunawayCallCodes = new Map()
  const noteNonRunawayToolCall = (callId, code) => {
    if (typeof callId !== 'string' || callId === '' || typeof code !== 'string') return
    nonRunawayCallCodes.set(callId, code)
    if (nonRunawayCallCodes.size > 500) nonRunawayCallCodes.delete(nonRunawayCallCodes.keys().next().value)
  }
  const clearRunawayGuard = (id) => {
    if (typeof id === 'string') runawayGuards.delete(id)
  }
  const guardOf = (id) => {
    let guard = runawayGuards.get(id)
    if (guard === undefined) runawayGuards.set(id, guard = { consecutiveErrors: 0, recentCalls: [] })
    return guard
  }
  const canonicalArgs = (raw) => {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw ?? {})
      return canonical(parsed)
    } catch {
      return String(raw ?? '')
    }
  }
  const hasAlternatingCycle = (calls, cycles = REPEAT_TOOL_CYCLE_PAUSE) => {
    const need = cycles * 2
    if (calls.length < need) return false
    const tail = calls.slice(-need)
    const a = tail[0]
    const b = tail[1]
    if (a === b) return false
    for (let i = 0; i < need; i += 2) {
      if (tail[i] !== a || tail[i + 1] !== b) return false
    }
    return true
  }
  const triggerLoopPause = (id, entry, failure) => {
    const guard = guardOf(id)
    if (guard.paused !== undefined) return
    if (entry.turn === undefined) {
      // No turn is running (e.g. LOCAL_AGENT_SESSION_LOST observed after turn/end,
      // or an idle switch failure): apply the pause block immediately instead of
      // deferring entry.pauseFailure onto the next turn.
      const session = ctx.get?.('agents')?.get?.(id)?.session ?? ctx.sessions?.get?.(id)
      noteTurnFailure(id, failure)
      recordSessionFailure(id, failure)
      setFailed(id, failure)
      blockBot(id, session, failure)
      return
    }
    guard.paused = failure
    entry.pauseFailure = failure
    const liveAgent = ctx.get?.('agents')?.get?.(id)
    if (liveAgent !== undefined && typeof liveAgent.cancel === 'function') {
      try {
        liveAgent.cancel({ kind: 'hook', reason: PAUSE_LOOP_CUT })
      } catch { /* ignore cancel error */ }
    }
  }
  const pauseBotLoop = (id, { code = 'TURN_PAUSED_LOOP', message, pauseNote } = {}) => {
    const entry = liveOf(id)
    triggerLoopPause(id, entry, {
      code,
      message: message ?? 'The Bot was paused because it appeared stuck in a loop.',
      ...(pauseNote ? { pauseNote } : {}),
    })
  }
  const recordToolCallForGuard = (id, entry, name, rawArgs) => {
    if (!rt.isBotSession(id) && !rt.roomOf(id)) return
    const sig = `${name}:${canonicalArgs(rawArgs)}`
    const guard = guardOf(id)
    guard.recentCalls.push(sig)
    if (guard.recentCalls.length > 24) guard.recentCalls.splice(0, guard.recentCalls.length - 24)
    if (guard.recentCalls.length >= REPEAT_TOOL_CALL_PAUSE) {
      const lastN = guard.recentCalls.slice(-REPEAT_TOOL_CALL_PAUSE)
      if (lastN.every(item => item === sig)) {
        triggerLoopPause(id, entry, {
          code: 'TURN_PAUSED_LOOP',
          message: `Paused after calling ${name} ${REPEAT_TOOL_CALL_PAUSE} times in a row with the same arguments.`,
          pauseNote: `You repeated "${name}" ${REPEAT_TOOL_CALL_PAUSE} times with identical arguments. Change your approach or report what is blocking you.`,
        })
        return
      }
    }
    if (hasAlternatingCycle(guard.recentCalls, REPEAT_TOOL_CYCLE_PAUSE)) {
      triggerLoopPause(id, entry, {
        code: 'TURN_PAUSED_LOOP',
        message: `Paused after repeating the same 2-tool sequence ${REPEAT_TOOL_CYCLE_PAUSE} times.`,
        pauseNote: 'You repeated the same 2-step tool cycle without making progress. Try a different approach or explain the blocker.',
      })
    }
  }
  const recordToolResultForGuard = (id, entry, callId, event) => {
    if (!rt.isBotSession(id) && !rt.roomOf(id)) return
    const msg = event?.data?.message
    const isError = msg?.isError === true || event?.data?.isError === true
    const errorCode = msg?.errorCode ?? event?.data?.errorCode ?? (typeof callId === 'string' ? nonRunawayCallCodes.get(callId) : undefined)
    if (typeof callId === 'string') nonRunawayCallCodes.delete(callId)
    const guard = guardOf(id)
    if (!isError) {
      guard.consecutiveErrors = 0
      return
    }
    const text = Array.isArray(msg?.content) ? msg.content.map(c => c?.text ?? '').join(' ') : String(event?.data?.error?.message ?? '')
    const isUserDenial = (typeof errorCode === 'string' && NON_RUNAWAY_TOOL_ERROR_CODES.has(errorCode))
      || USER_DENIAL_TEXT.test(text)
    if (isUserDenial) {
      // User approval denials are normal user decisions, never runaway loops.
      // Pop the rejected call from repeat history so explicit user denials don't trip repeat-call pause either.
      if (guard.recentCalls.length > 0) guard.recentCalls.pop()
      return
    }
    guard.consecutiveErrors += 1
    if (guard.consecutiveErrors >= CONSECUTIVE_TOOL_ERROR_PAUSE) {
      triggerLoopPause(id, entry, {
        code: 'TURN_PAUSED_LOOP',
        message: `Paused after ${guard.consecutiveErrors} consecutive tool failures.`,
        pauseNote: `Your last ${guard.consecutiveErrors} tool calls failed. Inspect the errors and try a different approach or ask the user.`,
      })
    }
  }

  // Consecutive failure tracking per session (`failures[id]`), for consecutive-failure recovery hint
  // and memory-review skipping on failed runs.
  /** @type {Map<string, { code: string, at: number, count: number }>} */
  const failures = new Map()
  const recordSessionFailure = (id, failure) => {
    const code = normalizeFailureCode(failure)
    const prev = failures.get(id)
    const count = isConsecutiveRecoverableCode(code) && prev !== undefined && isConsecutiveRecoverableCode(prev.code)
      ? prev.count + 1
      : isConsecutiveRecoverableCode(code) ? 1 : 0
    const next = { code, at: Date.now(), count }
    failures.set(id, next)
    return next
  }
  const clearSessionFailures = (id) => { failures.delete(id) }
  const consecutiveFailureCount = id => failures.get(id)?.count ?? 0
  const memoryReviewBlockedThrough = new Map()
  const noteMemoryReviewBlocked = (id, seq) => {
    if (typeof id === 'string' && Number.isSafeInteger(seq)) memoryReviewBlockedThrough.set(id, seq)
  }
  const forgetSessionTurn = (sessionId) => {
    if (typeof sessionId !== 'string') return
    live.delete(sessionId)
    runawayGuards.delete(sessionId)
    failures.delete(sessionId)
    memoryReviewBlockedThrough.delete(sessionId)
    stoppedSubagentParents.delete(sessionId)
    stoppedToolJobSessions.delete(sessionId)
    stoppedJobIdsBySession.delete(sessionId)
    setActivity(sessionId, undefined)
  }
  rt.onSessionReleased?.(forgetSessionTurn)

  const subagentLabelFromCall = (entry) => {
    const call = [...(entry?.calls?.values() ?? [])].findLast(item => item.name === 'subagent')
    if (call === undefined) return undefined
    try {
      const args = JSON.parse(call.args || '{}')
      const raw = [args.description, args.label, args.prompt, args.task].find(value => typeof value === 'string' && value.trim() !== '')
      return raw?.replace(/\s+/g, ' ').trim().slice(0, 120)
    } catch {
      return undefined
    }
  }

  const noteSubagentStart = (parentId, childId, label, since = Date.now()) => {
    if (typeof parentId !== 'string' || parentId === '' || typeof childId !== 'string' || childId === '') return
    if (stoppedSubagents.has(childId) || (!rt.isBotSession(parentId) && !rt.roomOf(parentId))) return
    subagentParent.set(childId, parentId)
    let map = subagentsByParent.get(parentId)
    if (map === undefined) subagentsByParent.set(parentId, map = new Map())
    const existing = map.get(childId)
    map.set(childId, {
      childId,
      label: label || existing?.label || subagentLabelFromCall(live.get(parentId)),
      since: existing?.since ?? since,
    })
    if (countsInRound(parentId)) rt.workRoomTurn?.(parentId, 'subagent')
  }

  const noteSubagentEnd = (childId) => {
    if (typeof childId !== 'string' || childId === '') return
    const parentId = subagentParent.get(childId)
    if (parentId === undefined) return
    const map = subagentsByParent.get(parentId)
    map?.delete(childId)
    if (map !== undefined && map.size === 0) subagentsByParent.delete(parentId)
  }

  const hasSubagents = id => (subagentsByParent.get(id)?.size ?? 0) > 0

  const subagentDoingOf = (id) => {
    const active = [...(subagentsByParent.get(id)?.values() ?? [])].at(-1)
    if (active === undefined) return undefined
    return { since: active.since, tool: 'subagent', ...(active.label ? { note: active.label.slice(0, 120) } : {}) }
  }

  const descendantSubagentIds = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    const found = []
    const seen = new Set([sessionId])
    const queue = [sessionId]
    const listedAgents = ctx.get?.('agents')?.list?.() ?? []
    while (queue.length > 0) {
      const parentId = queue.shift()
      for (const childId of subagentsByParent.get(parentId)?.keys() ?? []) {
        if (typeof childId === 'string' && childId !== '' && !seen.has(childId)) {
          seen.add(childId)
          found.push(childId)
          queue.push(childId)
        }
      }
      for (const agent of listedAgents) {
        const header = agent?.session?.header
        // A fork names its parent too, but it is the user's own Session, not work to stop.
        if (header?.parentSession === parentId && header.origin === 'subagent' && typeof agent.id === 'string' && !seen.has(agent.id)) {
          seen.add(agent.id)
          found.push(agent.id)
          queue.push(agent.id)
        }
      }
    }
    return found
  }

  async function stopSubagents(sessionId) {
    const childIds = descendantSubagentIds(sessionId)
    if (childIds.length === 0) return false
    subagentsByParent.delete(sessionId)
    rememberStopped(stoppedSubagentParents, sessionId)
    for (const childId of childIds) {
      subagentsByParent.delete(childId)
      subagentParent.delete(childId)
      rememberStopped(stoppedSubagents, childId)
      // Not in the plugin's inject list, where ctx.subagents throws; interrupt can throw too.
      try { await ctx.get?.('subagents')?.interrupt?.(childId, { kind: 'user', parentSessionId: sessionId }) } catch {}
      const childAgent = ctx.get?.('agents')?.get?.(childId)
      if (childAgent !== undefined) {
        try { childAgent.cancel?.({ kind: 'user' }) } catch {}
      }
      await stopSessionJobs(childId, 'stopped in group')
      rt.cancelApprovals?.(childId)
    }
    const parent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
    for (const message of [...(parent?.inbox?.nextStep ?? []), ...(parent?.inbox?.nextTurn ?? [])]) {
      if (message?.source?.kind === 'subagent-settled' || stoppedSubagents.has(message?.source?.senderSessionId)) {
        parent.inbox.remove(message.id)
      }
    }
    return true
  }

  // A plugin update replaces the files under a running dsh and loads the plugin again
  // in place: the process keeps its turns and child agents, while the maps above start
  // empty. Adopt what dsh still runs from its live Agents, so Stop, the group view and
  // a late child settle still see it: a subagent child belongs to the Session in its
  // header, and a Bot Session whose Agent runs is mid-turn. A running call is not in
  // dsh's registry, so an adopted turn shows as working without its call line.
  async function adoptLiveWork() {
    const agents = ctx.get?.('agents')
    if (agents?.list === undefined) return
    await rt.load()
    const known = id => rt.isBotSession(id) || rt.roomOf(id) !== undefined
    for (const agent of agents.list()) {
      if (agent?.status !== 'running') continue
      const sessionId = agent?.session?.id ?? agent?.id
      const header = agent?.session?.header
      const parentId = header?.parentSession
      try {
        rt.assertShellChoice?.(sessionId)
        rt.assertShellChoice?.(parentId)
      } catch {
        agent.cancel?.({ kind: 'user' }, { keepInbox: true })
        continue
      }
      if (typeof parentId === 'string' && header?.origin === 'subagent' && known(parentId)) {
        noteSubagentStart(parentId, sessionId, undefined, Date.now())
        continue
      }
      if (typeof sessionId !== 'string' || !known(sessionId)) continue
      const entry = liveOf(sessionId)
      if (entry.turn !== undefined) continue
      entry.turn = RECOVERED_TURN
      entry.adoptedTurn = rt.liveSessionTurn?.(agent)
      entry.consumedResult = rt.consumedReviewResultForLiveTurn?.(agent, entry.adoptedTurn)
      // Its input was consumed before the reload; a later request joins this turn.
      entry.opened = true
      entry.since ??= Date.now()
      setActivity(sessionId, 'thinking')
    }
  }

  // A stopped round stops the member work it started: the turn that answers it, or the
  // delivery still waiting for the member's Session. An earlier turn there keeps going.
  // An exchange whose turn already ended stays in the set, so it is bounded.
  async function stopRoomTurn(sessionId, exchangeId) {
    rememberStopped(stoppedRoomTurns, exchangeId)
    await stopSubagents(sessionId)
    const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
    if (agent === undefined) return
    const entry = live.get(sessionId)
    if (entry?.turn !== undefined && entry.info?.exchangeId === exchangeId) {
      agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })
      return
    }
    for (const message of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      if (message.source?.exchangeId === exchangeId && agent.inbox.remove(message.id)) stoppedRoomTurns.delete(exchangeId)
    }
  }

  // The phone's Stop for a Bot's own-chat turn: the same cancel the group's
  // member stop uses — end the running turn and any subagents it spawned.
  async function stopChat(botId) {
    await rt.load()
    const sessionId = rt.chatOf(botId)
    if (sessionId === undefined) return false
    return stopSessionWork(sessionId, { turnRunning: live.get(sessionId)?.turn !== undefined })
  }

  async function stopSessionWork(sessionId, {
    turnRunning = false,
    queued = false,
    cancel = { kind: 'user' },
    jobs = 'stopped by user',
  } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const childIds = descendantSubagentIds(sessionId)
    const subRunning = hasSubagents?.(sessionId) === true || childIds.length > 0
    const jobsRunning = (rt.runningJobs?.(sessionId)?.length ?? 0) > 0
      || childIds.some(childId => (rt.runningJobs?.(childId)?.length ?? 0) > 0)
    const approvalsPending = rt.waitsForApproval?.(sessionId) === true
      || childIds.some(childId => rt.waitsForApproval?.(childId) === true)
    if (!turnRunning && !queued && !subRunning && !jobsRunning && !approvalsPending) return false
    await stopSubagents(sessionId)
    if (turnRunning || queued) {
      const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(sessionId).catch(() => undefined)
      agent?.cancel?.(cancel)
    }
    await stopSessionJobs(sessionId, jobs)
    rt.cancelApprovals?.(sessionId)
    return true
  }

  const liveOf = id => {
    let entry = live.get(id)
    if (entry === undefined) live.set(id, entry = { texts: [], rawTexts: [], shown: 0 })
    return entry
  }

  // What each running Bot is doing right now, for its mascot. Process-local: it is
  // rebuilt from live events and never saved.
  /** @type {Record<string, string>} */
  let activity = {}
  const activityOf = (tool) => {
    if (/^(message_bot|stop_bot|stop_task|create_bot|update_bot|delete_bot|create_group|update_group|delete_group|post_to_group)$/.test(tool)) return 'sending'
    if (tool === 'group_relay') return 'orbit'
    if (/search|fetch|browse|browser|read|grep|glob|list/i.test(tool)) return 'searching'
    return 'working'
  }
  const setActivity = (id, value) => {
    if (activity[id] === value) return
    const next = { ...activity }
    if (value === undefined) delete next[id]
    else next[id] = value
    activity = next
  }
  // The newest call still running, a program's sub-calls included, is what the Session
  // is doing.
  const showCall = (id, entry) => {
    const name = [...(entry.calls?.values() ?? [])].at(-1)?.name
    entry.tool = name
    if (name !== undefined) setActivity(id, name === 'ask_user' || name === 'show_view' ? undefined : activityOf(name))
    else if (entry.turn !== undefined) setActivity(id, 'thinking')
  }
  const startCall = (id, entry, callId, name, args, session, event) => {
    if (typeof callId === 'string') {
      const call = { name, args, turn: event?.data?.turn, step: event?.data?.step, seq: event?.seq }
      if (session !== undefined) rt.recordSolverProgressCall?.(session, call)
      ;(entry.calls ??= new Map()).set(callId, call)
    }
    showCall(id, entry)
  }
  const endCall = (id, entry, callId) => {
    entry.calls?.delete(callId)
    showCall(id, entry)
  }

  const markExchangeTurn = (sessionId, turn, { close = true } = {}) => {
    if (close && rt.hostAuthority !== undefined) rt.closePart?.(sessionId, 'exchange')
    const turns = state.exchangeTurns[sessionId] ??= []
    if (!turns.includes(turn)) {
      turns.push(turn)
      if (turns.length > 400) turns.splice(0, turns.length - 400)
      void rt.save().catch(() => {})
    }
  }
  const unmarkExchangeTurn = (sessionId, turn) => {
    const turns = state.exchangeTurns[sessionId] ?? []
    if (!turns.includes(turn)) return
    state.exchangeTurns[sessionId] = turns.filter(other => other !== turn)
    void rt.save().catch(() => {})
  }

  // A request whose audience is the user is answered in the recipient's own chat: that
  // turn stays visible there and its reply is not routed back to the sender.
  const answersUser = info => info.role === 'request' && info.audience === 'user'
  // Roles whose turn owes the sender a reply: a 'stopped' notice asks the Bot to
  // acknowledge, exactly like a request; a no-reply request owes nothing.
  const expectsReply = info => info.role === 'stopped' || (info.role === 'request' && info.noReply !== true)
  // Whether the running turn carries, through a steer cut, a Bot request it still owes an answer.
  const carriesRequest = id => {
    const entry = live.get(id)
    return entry?.carried === true && entry.info !== undefined && expectsReply(entry.info) && !answersUser(entry.info)
  }
  // A group Session speaks only in its group, so what its turns write goes there, also
  // for turns that a finished background job or a fresh part starts; a Bot's private
  // message to it is answered privately.
  const speaksInGroup = (id, info) => rt.groupOwners.has(id) && !(info !== undefined && expectsReply(info))
  // The outgoing agent's handoff-note turn in a group Session that follows its Bot's agent
  // switch (parts.js): it reaches the group neither while it runs nor at its end, and counts
  // in no group round: no step lines, no touch or work on the round's waiter (RFC 0030,
  // Handoff note; MX-12). Before its request is read, the turn is the note's too.
  const noting = (id, turn) => rt.handoffNoteTurn?.(id, turn) === true || rt.writingNote?.(id) === true
  // The round counter: a group Session's events keep its round's waiter alive and mark work.
  const countsInRound = id => rt.groupOwners.has(id) && !noting(id, live.get(id)?.turn)
  const writeRoomTool = (id, source, event) => {
    const activity = toolEventOf(event)
    if (activity) {
      try { rt.roomToolActivity?.(id, source, activity) }
      catch { rt.warn('Group tool activity could not be recorded') }
    }
  }
  const recordRoomTool = (id, entry, event, turn) => {
    if (entry.roomToolSource && Number.isSafeInteger(turn) && entry.turn === turn && countsInRound(id)) {
      writeRoomTool(id, entry.roomToolSource, event)
    }
  }

  // The group hears what the member says while it works. A text with a tool call goes
  // on at once; one without may be the turn's last, so it waits for the next text or the
  // turn's end, which shows the rest as the turn's reply.
  const showSteps = (id, entry, upTo) => {
    const info = entry.info
    if (entry.suppressedSubagent || !speaksInGroup(id, info) || (info?.role === 'room' && stoppedRoomTurns.has(info.exchangeId)) || noting(id, entry.turn)) return
    for (; entry.shown < upTo; entry.shown += 1) {
      const text = stripWrittenCalls(entry.texts[entry.shown])
      if (text !== '') void rt.roomStepText?.(id, info, text, entry.shown === 0)?.catch(error => rt.warn('omni-ui: step text from %s not posted: %s', id, error))
    }
  }

  // The reply a sender waits for, also when it wrote from a group, where it gets the
  // reply in its Session there while it is still a member. A sender that asked for it
  // while working on another Bot's request goes on with that work when it reads it.
  // `long`: the text as attachLong sends it, when it went as a file.
  const tellSender = (id, source, text, long, review) => answerSender(rt, id, source, text, long, undefined, review?.model, review)

  // Runs before a deleted Bot leaves the team. Its Sessions stop with it, and the
  // turn/end that follows is no longer the team's, so their activity and turn records go
  // now. Every Bot still waiting for its reply hears that it was deleted: the turn's
  // trigger, requests that joined the turn, and requests it has not read yet.
  async function releaseBot(botId, sessionIds) {
    const text = `${rt.botOf(botId)?.name ?? 'The other Bot'} was deleted before it could answer your message.`
    const waiting = new Map()
    for (const id of sessionIds) {
      await stopSubagents(id)
      const entry = live.get(id)
      const held = [entry?.info, entry?.pending, ...(entry?.joined ?? []).map(joined => joined.info)]
      if (entry?.turn !== undefined) {
        const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(id).catch(() => undefined)
        held.push(...[...(agent?.inbox?.nextStep ?? []), ...(agent?.inbox?.nextTurn ?? [])].map(message => message.source))
      }
      for (const source of held) {
        if (source?.kind === SOURCE_KIND && expectsReply(source) && !answersUser(source)) waiting.set(source.exchangeId, [id, source])
      }
      live.delete(id)
      setActivity(id, undefined)
    }
    // Work it was asked for and still waits on, outside any running turn.
    for (const source of rt.forgetBotWork?.(botId) ?? []) {
      if (!waiting.has(source.exchangeId)) waiting.set(source.exchangeId, [rt.chatOf(botId), source])
    }
    for (const [id, source] of waiting.values()) tellSender(id, source, text, undefined, null)
  }

  // A group Session is hidden as a whole, so its turns need no marking. A handoff
  // package that only opens a part is acknowledged with a fixed line, also hidden.
  const claimTrigger = (sessionId, entry, info) => {
    entry.info = info
    // The outgoing agent's handoff note before an agent switch (parts.js): a turn of its own,
    // hidden, that is never a reply. It closes no caller part.
    if (info.role === 'handoff-note') {
      rt.markNoteTurn?.(sessionId, entry.turn)
      markExchangeTurn(sessionId, entry.turn, { close: false })
      return
    }
    // A turn that was stopped for a part switch brings its joined requests along.
    if (Array.isArray(info.joined) && info.joined.length > 0) {
      entry.joined = info.joined.filter(item => item?.info !== undefined && item.info !== null)
    }
    if (rt.groupOwners.has(sessionId)) return
    // A message that owes no reply is still an exchange between Bots: its turn is
    // hidden like the others.
    if (((expectsReply(info) || (info.role === 'request' && info.noReply === true)) && !answersUser(info)) || info.role === 'room' || (info.role === 'handoff' && info.resume !== true)) {
      // The owner's hidden acknowledgement of a plain move is safe for the part.
      const close = info.role !== 'handoff' || closesPart({ type: 'user/message', data: { source: info } })
      markExchangeTurn(sessionId, entry.turn, { close })
    }
  }

  // Activity is tracked per Session; a Bot's mascot shows its own chat's, else a group's.
  const activityView = () => {
    const merged = {}
    for (const [id, value] of Object.entries(activity)) {
      if (!rt.groupOwners.has(id)) merged[rt.chatOwners.get(id) ?? id] = value
    }
    for (const [id, value] of Object.entries(activity)) {
      const owner = rt.groupOwners.get(id)
      if (owner !== undefined) merged[owner.botId] ??= value
    }
    for (const [id, map] of subagentsByParent) {
      if (map.size === 0) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId !== undefined) merged[botId] ??= 'working'
    }
    // A Bot writing its handoff note is thinking; a group's own Session that moves
    // shows on the group's key.
    for (const job of rt.switchJobs()) {
      if (job.roomId === undefined) merged[job.botId] = 'thinking'
      else merged[job.botId ?? job.roomId] ??= 'thinking'
    }
    for (const approval of rt.approvalsView?.() ?? []) merged[approval.botId] = 'alert'
    // Waiting for work it handed on shows only while no turn of the Bot runs.
    for (const botId of Object.keys(rt.waitingView?.() ?? {})) merged[botId] ??= 'waiting'
    return merged
  }

  // What the newest running call does, in its own words: what the Bot said in the step
  // that made it, the call's description, or the file, search or site it works on.
  const doingOf = (entry) => {
    const call = [...(entry.calls?.values() ?? [])].at(-1)
    if (call === undefined) return {}
    const said = entry.step?.replace(/\s+/g, ' ').trim().slice(0, 160)
    let args
    try { args = JSON.parse(call.args || '{}') } catch { args = {} }
    const first = keys => keys.map(key => args?.[key]).find(value => typeof value === 'string' && value.trim() !== '')?.replace(/\s+/g, ' ').trim()
    const note = first(['description', 'justification'])
    const path = first(['file_path', 'path'])
    const url = first(['url'])
    let site
    try { site = url && new URL(url).host } catch { site = undefined }
    const target = path?.split(/[\\/]/).filter(Boolean).at(-1) ?? first(['query', 'pattern']) ?? site
    return { tool: call.name, ...(said ? { said } : {}), ...(note ? { note: note.slice(0, 120) } : {}), ...(target ? { target: target.slice(0, 80) } : {}) }
  }

  // Per Bot, the turn it is running and what it is doing; its own chat wins over a
  // group. A Bot writing its handoff note shows that.
  const workView = () => {
    const bots = {}
    for (const [id, entry] of live) {
      if (entry.turn === undefined) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined || (owner !== undefined && bots[botId] !== undefined)) continue
      bots[botId] = { since: entry.since, ...doingOf(entry), ...(owner ? { roomId: owner.roomId } : {}) }
    }
    for (const [id] of subagentsByParent) {
      const sub = subagentDoingOf(id)
      if (sub === undefined) continue
      const owner = rt.groupOwners.get(id)
      const botId = owner?.botId ?? rt.chatOwners.get(id)
      if (botId === undefined || bots[botId] !== undefined) continue
      bots[botId] = { ...sub, ...(owner ? { roomId: owner.roomId } : {}) }
    }
    for (const job of rt.switchJobs()) {
      // `folder` marks the switch the chat must name: the working folder changed. A
      // group's own Session belongs to no Bot; the group's row shows it instead.
      if (job.botId === undefined) continue
      const work = { since: job.since, switching: true, ...(job.folder === true ? { folder: true } : {}), ...(job.roomId ? { roomId: job.roomId } : {}) }
      if (job.roomId === undefined) bots[job.botId] = work
      else bots[job.botId] ??= work
    }
    return bots
  }

  // Per Session, when its running turn began.
  const turnsView = () => Object.fromEntries([...live]
    .filter(([, entry]) => entry.turn !== undefined && entry.since !== undefined)
    .map(([id, entry]) => [id, entry.since]))

  // Per Session, when the user last steered its running turn: the input the
  // activity row's phrase and clock restart from.
  const steeredView = () => Object.fromEntries([...live]
    .filter(([, entry]) => entry.turn !== undefined && entry.steeredAt !== undefined)
    .map(([id, entry]) => [id, entry.steeredAt]))

  // Per group, the members whose turn there is running or who move on to a fresh part;
  // the members answering in a round are marked, since the round shows them.
  const roomWorkView = () => {
    const speaking = new Set([...roomProgress.values()].flatMap(round => round.slots
      .filter(slot => slot.status === 'speaking').map(slot => `${round.roomId}:${slot.id}`)))
    const rooms = {}
    const add = (roomId, botId, work) => {
      if (rooms[roomId]?.some(item => item.botId === botId)) return
      rooms[roomId] = [...(rooms[roomId] ?? []), { botId, ...work, ...(speaking.has(`${roomId}:${botId}`) ? { speaking: true } : {}) }]
    }
    for (const [id, entry] of live) {
      const owner = rt.groupOwners.get(id)
      // A note turn shows as the move it belongs to (the switch job below), never its own work.
      if (entry.turn !== undefined && owner !== undefined && !noting(id, entry.turn)) add(owner.roomId, owner.botId, { since: entry.since, ...doingOf(entry) })
    }
    for (const [id] of subagentsByParent) {
      const owner = rt.groupOwners.get(id)
      const sub = owner !== undefined ? subagentDoingOf(id) : undefined
      if (sub !== undefined) add(owner.roomId, owner.botId, sub)
    }
    for (const job of rt.switchJobs()) {
      // `self`: the group's own Session moves; the group's activity row names it.
      if (job.roomId !== undefined) add(job.roomId, job.botId, { since: job.since, switching: true, ...(job.folder === true ? { folder: true } : {}), ...(job.botId === undefined ? { self: true } : {}) })
    }
    return rooms
  }

  const callDetail = (sessionId, callId) => live.has(sessionId)
    ? detailOfArgs(live.get(sessionId)?.calls?.get(callId)?.args)
    : rt.childCallDetail?.(sessionId, callId) ?? {}

  const callCapability = (sessionId, callId, tool) => capabilityOfArgs(live.get(sessionId)?.calls?.get(callId)?.args, tool)

  // The Bots whose last turn failed, for their pets (a sad face until their next turn starts):
  // per Bot, when it failed and the short reason. Process-local, like activity.
  /** @type {Record<string, { at: number, text: string, code?: string }>} */
  let failedBots = {}
  const ownerOf = id => rt.groupOwners.get(id)?.botId ?? rt.chatOwners.get(id)
  const setFailed = (id, failure) => {
    const botId = ownerOf(id)
    if (botId === undefined || (failure === undefined && failedBots[botId] === undefined)) return
    const next = { ...failedBots }
    if (failure === undefined) delete next[botId]
    else next[botId] = { at: Date.now(), text: String(failure.message || 'the model call failed').slice(0, 200), ...(failure.code ? { code: failure.code } : {}) }
    failedBots = next
    rt.inboxChanged?.()
  }
  const failedView = () => failedBots

  // Where a Session speaks, for the diagnostics log.
  const placeOf = (id) => {
    const room = rt.roomOf(rt.groupOwners.get(id)?.roomId) ?? rt.roomOf(id)
    return room ? `group "${room.name}"` : 'own chat'
  }
  // A turn cut off at the output limit is not a finish, but no failure either. The
  // record names the route and the size of the input, so a route whose declared
  // window is larger than the service really serves can be found from it.
  const noteCutOffTurn = (id, { session, wroteNothing }) => {
    const route = session.requestHeader?.()?.config
    const ref = route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
    const tokens = rt.sessionTokens?.(session)
    const facts = [ref, Number.isFinite(tokens) && tokens > 0 ? `${tokens} tokens in` : undefined].filter(Boolean)
    rt.noteFailure({
      level: 'warn',
      source: 'turn',
      code: 'MAX_TOKENS',
      text: `${wroteNothing
        ? 'the turn was cut off at the output limit before it wrote anything'
        : 'the turn was cut off at the output limit, so its answer is not complete'}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}`,
      bot: rt.botOf(rt.selfOf(id))?.name ?? (rt.roomOf(id) ? undefined : 'unknown Bot'),
      where: placeOf(id),
      sessionId: id,
    })
  }

  const noteTurnFailure = (id, failure) => {
    rt.noteFailure({
      source: 'turn',
      text: failure.message || 'the model call failed',
      code: failure.code,
      status: failure.status,
      requestId: failure.requestId,
      bot: rt.botOf(rt.selfOf(id))?.name ?? (rt.roomOf(id) ? undefined : 'unknown Bot'),
      where: placeOf(id),
      sessionId: id,
    })
  }

  // The facts of a blocking failure stay on its Bot, from any of its Sessions, until a
  // turn of it completes, a change that can fix it (unblockBots), or its model changes
  // (roster.js). A provider may echo part of the key, so the block omits the message.
  const blockBot = (id, session, failure, endSeq, attemptedProvider) => {
    const bot = rt.botOf(rt.selfOf(id))
    if (bot === undefined || (!BLOCKING_CODES.has(failure.code) && !PAUSED_CODES.has(failure.code))) return false
    const provider = attemptedProvider ?? session?.requestHeader?.()?.config?.provider ?? splitRef(bot.appliedModel)?.provider
    bot.blocked = {
      code: failure.code,
      ...(failure.status === undefined ? {} : { status: failure.status }),
      ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
      ...(typeof failure.pauseNote === 'string' ? { pauseNote: failure.pauseNote } : {}),
      ...(provider ? { provider } : {}),
      at: Date.now(),
      sessionId: id,
      ...(Number.isSafeInteger(endSeq) ? { endSeq } : {}),
    }
    rt.bumpBlockedWrite?.(bot.id)
    void rt.save().catch(() => {})
    return true
  }
  const unblockBot = (botId) => {
    if (botId !== undefined) rt.bumpBlockedWrite?.(botId)
    const clearedOptimistic = botId !== undefined && rt.clearOptimisticBlock?.(botId) === true
    const bot = rt.botOf(botId)
    if (bot?.blocked === undefined && !clearedOptimistic) return
    if (bot !== undefined) delete bot.blocked
    void rt.save().catch(() => {})
  }

  // A key set (`ref`) or a sign-in may be the user's fix (models.js): the blocks it can
  // fix lift, and a greeting held for one goes out again. A key lifts the key failures
  // of the providers that read it; one whose provider names no key, or that failed on
  // a provider not known, lifts on any key. A host that only reads the team leaves it
  // to the one that holds it.
  function unblockBots({ ref, signedIn = false, keyed } = {}) {
    if (rt.readOnly?.() !== undefined) return
    let refs
    try { refs = ref === undefined ? undefined : rt.keyRefs?.() } catch {}
    const fixes = ({ code, provider }) => (signedIn && SIGN_IN_CODES.has(code))
      || (ref !== undefined && KEY_CODES.has(code) && (refs?.get(provider) ?? ref) === ref)
      || (code === 'MISSING_CREDENTIAL' && provider !== undefined && keyed?.has(provider) === true)
    const clearedPending = rt.notifyUnblockBots?.(fixes) === true
    const lifted = Object.values(state.bots ?? {}).filter(bot => bot.blocked !== undefined && fixes(bot.blocked))
    if (lifted.length === 0) {
      if (clearedPending) void rt.save().catch(() => {})
      return
    }
    for (const bot of lifted) {
      delete bot.blocked
      rt.bumpBlockedWrite?.(bot.id)
    }
    void rt.save().catch(() => {})
    for (const bot of lifted) void rt.releaseKickoff(bot).catch(error => rt.warn('omni-ui: greeting of %s not sent again: %s', bot.name, error))
  }

  // The repair card's Retry. A greeting that failed goes out again; otherwise the Bot
  // answers the user's last message, which is not sent again. A greeting on its way, or
  // a turn under way in the Bot's chat, answers already: a turn on top answers twice.
  async function resumeBot(bot) {
    const sessionId = rt.chatOf(bot.id)
    clearRunawayGuard(sessionId)
    clearSessionFailures(sessionId)
    if (await rt.releaseKickoff(bot)) return
    if (rt.greetingOut?.(bot.id) || live.get(sessionId)?.turn !== undefined) return
    const code = bot.blocked?.code
    const pauseNote = typeof bot.blocked?.pauseNote === 'string' && bot.blocked.pauseNote !== ''
      ? ` ${bot.blocked.pauseNote}`
      : ''
    await rt.deliver({
      toId: bot.id,
      role: 'continue',
      text: `Your last turn failed${code ? ` (${code})` : ''} and the user has fixed it.${pauseNote} Answer the user's last unanswered message.`,
    })
  }
  ctx.on?.('subagent/start', (info) => {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '' || stoppedSubagents.has(childId)) return
    const parentId = subagentParent.get(childId)
      ?? ctx.get?.('agents')?.get?.(childId)?.session?.header?.parentSession
      ?? [...live.entries()].find(([, entry]) => [...(entry.calls?.values() ?? [])].some(call => call.name === 'subagent'))?.[0]
    if (parentId !== undefined) noteSubagentStart(parentId, childId, undefined)
  })
  ctx.on?.('subagent/end', (info) => {
    noteSubagentEnd(info?.id)
    if (rt.groupOwners.has(info?.id)) void rt.goalSettled?.(rt.roomOf(rt.groupOwners.get(info.id).roomId)).catch(error => rt.warn('omni-ui: goal settle failed: %s', error))
  })

  // DSH awaits this after claiming the input, before recording it or dispatching a provider.
  const admittedRequests = new Map()
  rt.retireBotAdmission = (session, message) => {
    const receipt = admittedRequests.get(message?.id)
    if (receipt && receipt.session === session && receipt.exchangeId === message.source?.exchangeId) {
      admittedRequests.delete(message.id)
    }
  }
  rt.admitBotRequest = (agent, message, { sendable, destination } = {}) => {
    const source = message?.source
    const session = agent?.session
    const id = session?.id
    const owner = rt.chatOwners.get(id)
    const receipt = admittedRequests.get(message?.id)
    if (receipt !== undefined) {
      if (receipt.agent !== agent || receipt.session !== session || receipt.exchangeId !== source?.exchangeId) return false
      return receipt.current() ? receipt : false
    }
    const bot = owner === undefined ? undefined : rt.botOf(owner)
    if (source?.kind !== SOURCE_KIND || !scopedBotRequest(bot, source, owner !== undefined)) return
    const team = rt.teamGeneration?.()
    const { exchangeId } = source
    const messageId = message.id
    const current = () => agent.session === session && ctx.get?.('agents')?.get?.(id) === agent
      && rt.chatOwners.get(id) === owner && rt.chatOf(owner) === id && rt.botOf(owner) === bot
      && (team === undefined || rt.sameTeam(team)) && destination?.() !== false
    const eligible = () => current() && sendable?.() !== false
    if (!bot || typeof messageId !== 'string' || typeof exchangeId !== 'string' || !eligible()) return false
    return Promise.resolve(rt.reviewBotRequest?.(owner, source.senderSessionId, {
      noReply: source.noReply === true, exchangeId, eligible,
    })).then(() => {
      if (!eligible()) return false
      // Arm the receipt only when recovery sends this input. DSH copies the input
      // into its inbox, keeping its ID and exchange through claim and pre-step.
      const accepted = { agent, session, exchangeId, current,
        remember: () => admittedRequests.set(messageId, accepted) }
      return accepted
    })
  }
  ctx.on('agent/pre-step', async function admitBotStep({ agent, messages = [], signal }, next) {
    const session = agent.session
    const accepted = []
    for (const message of messages) {
      let admission
      try {
        admission = rt.admitBotRequest(agent, message, { sendable: () => signal?.aborted !== true })
        if (admission !== undefined) admission = await admission
      } catch (error) {
        rt.warn('omni-ui: Solver request could not be saved: %s', error)
        admission = false
      }
      rt.retireBotAdmission(session, message)
      accepted.push({ message, admission })
    }
    const remaining = accepted.filter(({ admission }) => admission === undefined
      || (admission !== false && admission.current())).map(({ message }) => message)
    if (remaining.length === 0 && messages.length > 0) return { kind: 'reject' }
    if (remaining.length < messages.length) messages.splice(0, messages.length, ...remaining)
    return next()
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined || event.type === TURN_FAILURE_RECORD) return
    if (!rt.isBotSession(id) && !rt.roomOf(id)) {
      // A deleted Bot's Session can still be ending its turn; nothing of it stays.
      if (live.delete(id)) setActivity(id, undefined)
      guardStoppedNonBotSession(id, event)
      return
    }
    const entry = liveOf(id)
    if (event.type !== BRIDGE_ACTIVITY_RECORD && countsInRound(id)) rt.touchRoomTurn?.(id)
    switch (event.type) {
      case 'subagent/catalog': {
        const childId = event.data?.childId
        const label = typeof event.data?.label === 'string' ? event.data.label.trim() : undefined
        noteSubagentStart(id, childId, label, event.time ?? Date.now())
        break
      }
      case 'tool/call': {
        const name = String(event.data?.name ?? '')
        const rawArgs = String(event.data?.arguments ?? '')
        startCall(id, entry, event.data?.callId, name, rawArgs, session, event)
        recordRoomTool(id, entry, event, event.data?.turn)
        // A program is as quick as the tools it runs, so its sub-calls decide.
        if (name !== PROGRAM_TOOL) {
          entry.toolCount = (entry.toolCount ?? 0) + 1
          if (countsInRound(id)) rt.workRoomTurn?.(id, name)
          recordToolCallForGuard(id, entry, name, rawArgs)
        }
        break
      }
      case 'tool/ptc-dispatch-start': {
        const name = String(event.data?.name ?? '')
        const rawArgs = JSON.stringify(event.data?.arguments ?? {})
        recordRoomTool(id, entry, event, entry.calls?.get(event.data?.rootCallId)?.turn)
        startCall(id, entry, event.data?.subCallId, name, rawArgs)
        entry.toolCount = (entry.toolCount ?? 0) + 1
        if (countsInRound(id)) rt.workRoomTurn?.(id, name)
        recordToolCallForGuard(id, entry, name, rawArgs)
        break
      }
      case BRIDGE_ACTIVITY_RECORD: {
        const origin = bridgeOriginOf(event)
        const source = entry.roomToolSources?.get(origin?.turn)
        if (source && source.exchangeId === origin.exchangeId) writeRoomTool(id, source, event)
        break
      }
      case 'tool/ptc-dispatch':
        endCall(id, entry, event.data?.subCallId)
        break
      case 'tool/result': {
        const callId = event.data?.message?.toolCallId ?? event.data?.callId
        endCall(id, entry, callId)
        rt.endSolverProgressCall?.(session, callId)
        recordToolResultForGuard(id, entry, callId, event)
        break
      }
      case 'step/start':
        entry.requestAttempt = { session, turn: event.data.turn, step: event.data.step, provider: undefined }
        break
      case 'request/header':
      case 'request/context':
        if (entry.requestAttempt?.session === session) entry.requestAttempt.provider = requestProviderOf(event)
        break
      case 'assistant/attempt': {
        const attempt = entry.requestAttempt
        if (attempt?.session === session && attempt.turn === event.data.turn && attempt.step === event.data.step && attempt.provider === undefined) {
          // The request may have reused a header from an earlier step or turn.
          const provider = session.requestHeader?.()?.config?.provider
          if (typeof provider === 'string' && provider !== '') attempt.provider = provider
        }
        break
      }
      case 'step/end': {
        let closed = false
        for (const [callId, call] of entry.calls ?? []) {
          if (call.turn !== event.data?.turn || call.step !== event.data?.step) continue
          entry.calls.delete(callId)
          rt.endSolverProgressCall?.(session, callId)
          closed = true
        }
        if (closed) showCall(id, entry)
        break
      }
      case 'turn/start':
        entry.requestAttempt = undefined
        rt.resetSolverProgressApprovals?.(session)
        setActivity(id, 'thinking')
        setFailed(id, undefined)
        entry.pauseFailure = undefined
        if (runawayGuards.has(id)) runawayGuards.get(id).paused = undefined
        entry.turn = event.data.turn
        entry.adoptedTurn = undefined
        entry.since = event.time ?? Date.now()
        entry.texts = []
        entry.rawTexts = []
        entry.textModels = []
        entry.textGenerations = []
        entry.firstLine = undefined
        entry.shown = 0
        entry.step = undefined
        entry.info = undefined
        entry.toolCount = 0
        entry.suppressedSubagent = false
        // A turn turned away before its first step may end without a turn/end.
        entry.switched = false
        entry.answers = false
        entry.opened = false
        entry.spoke = false
        entry.roomToolSource = undefined
        entry.reviewReplyRequest = undefined
        entry.consumedResult = undefined
        entry.joined = []
        entry.later = []
        entry.steeredAt = undefined
        entry.carried = false
        let claimedPending
        let claimedPendingText
        if (entry.pending !== undefined) {
          claimedPending = entry.pending
          claimedPendingText = entry.pendingText
          claimTrigger(id, entry, claimedPending)
          entry.pending = undefined
          entry.pendingText = undefined
        }
        if (entry.carry !== undefined) {
          const carry = entry.carry
          entry.carry = undefined
          entry.texts = carry.texts
          entry.rawTexts = carry.rawTexts
          entry.textModels = carry.textModels
          entry.textGenerations = carry.textGenerations
          entry.firstLine = carry.firstLine
          entry.shown = carry.shown
          entry.answers = carry.answers
          entry.joined = carry.joined
          entry.later = carry.later
          entry.toolCount = carry.toolCount ?? 0
          entry.opened = true
          entry.carried = true
          if (carry.info !== undefined) claimTrigger(id, entry, carry.info)
          entry.joined = carry.joined
          // A request the carry displaced as this turn's trigger keeps its deferred
          // place, the same as a request that joins a running turn.
          if (carry.info !== undefined && claimedPending !== undefined
            && claimedPending.exchangeId !== carry.info.exchangeId
            && (expectsReply(claimedPending) || claimedPending.role === 'room') && !answersUser(claimedPending)) {
            entry.joined = [...carry.joined, { info: claimedPending, text: claimedPendingText }]
          }
        }
        break
      case 'user/message': {
        const original = event.data?.source
        const source = original?.kind === 'session-auto-resume' ? rt.nativeResumeTrigger?.(id) ?? original : original
        let consumedResult
        // A batch can include the review reply after the turn's first input.
        if (entry.turn !== undefined && source?.kind === SOURCE_KIND) {
          const turn = entry.turn === RECOVERED_TURN ? entry.adoptedTurn : entry.turn
          const review = source.role === 'reply' && turn !== undefined ? rt.takeReviewReply?.(id, event.data, turn) : undefined
          entry.reviewReplyRequest = review?.request ?? entry.reviewReplyRequest
          consumedResult = review?.consumedResult ?? rt.takeReviewContinuation?.(id, event.data)
          entry.consumedResult = consumedResult ?? entry.consumedResult
        }
        if (source?.kind === 'subagent-settled' || source?.kind === 'agent-message') {
          if (typeof source.senderSessionId === 'string') {
            noteSubagentEnd(source.senderSessionId)
            if (rt.groupOwners.has(id)) void rt.goalSettled?.(rt.roomOf(rt.groupOwners.get(id).roomId)).catch(error => rt.warn('omni-ui: goal settle failed: %s', error))
          }
          if (stoppedSubagentParents.has(id) || (typeof source.senderSessionId === 'string' && stoppedSubagents.has(source.senderSessionId))) {
            entry.suppressedSubagent = true
            void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then(agent => agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })).catch(() => {})
            break
          }
        } else if (source?.kind === 'tool-jobs' && isStoppedToolJobNotice(id, event.data)) {
          if (entry.opened !== true) {
            entry.suppressedSubagent = true
            void (rt.resolveLiveAgent ?? rt.resolveAgent)(id).then(agent => agent?.cancel({ kind: 'hook', reason: 'ds-bot/stopped' })).catch(() => {})
          }
          break
        } else if (source?.kind === 'user' || source?.kind === SOURCE_KIND) {
          stoppedSubagentParents.delete(id)
          stoppedToolJobSessions.delete(id)
        }
        // A result that came back counts as taken once a turn reads it.
        if (source?.kind === SOURCE_KIND && source.work !== undefined && source.replyTo !== undefined) rt.takenWork?.(source.work, source.replyTo)
        // A message that shares a step with a bare handoff package is what the turn
        // answers, so the turn is not a hidden acknowledgement.
        const bare = info => info?.handoff === true && info.resume !== true
        // Whether the turn was already opened by an earlier message decides what a
        // Bot relay that lands inside it may claim: the first message of a turn
        // still claims it as today, a later one only joins it.
        const opened = entry.opened === true
        if (entry.turn !== undefined && !bare(source) && opensTurn(event.data)) {
          if (!opened && source?.kind === SOURCE_KIND && source.role === 'room') {
            entry.roomToolSource = source
            if (Number.isSafeInteger(entry.turn) && countsInRound(id)) {
              const sources = entry.roomToolSources ??= new Map()
              if (!sources.has(entry.turn)) sources.set(entry.turn, source)
              if (sources.size > 400) sources.delete(sources.keys().next().value)
            }
          }
          entry.opened = true
        }
        if (entry.turn !== undefined && opensTurn(event.data)) {
          if (bare(source)) {
            if (entry.answers) break
          } else {
            entry.answers = true
            if (bare(entry.info)) {
              unmarkExchangeTurn(id, entry.turn)
              entry.info = undefined
            }
          }
        }
        if (source?.kind === SOURCE_KIND && source.role === 'post' && rt.roomOf(id)) {
          // A long post comes as a file (attachLong), which stays with its line.
          const files = (Array.isArray(event.data.content) ? event.data.content : []).filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
          queueRoomMessage(rt.roomOf(id).id, {
            text: textOf(event.data.content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
            ...(files.length > 0 ? { files } : {}),
            ...(typeof source.excerpt === 'string' ? { excerpt: source.excerpt } : {}),
            botId: source.senderSessionId,
            name: source.senderName,
            reportBack: source.reportBack === true,
            ...(source.exchangeId ? { postId: source.exchangeId } : {}),
            ...(source.member ? { member: true } : {}),
            // Who the whole post called. `text` may be only its opening (attachLong).
            ...(source.mentions ? { mentions: source.mentions } : {}),
            ...(source.sub ? { sub: source.sub } : {}),
            ...(source.late ? { late: true } : {}),
            ...(source.progress ? { progress: true } : {}),
            ...(source.quiet ? { quiet: true } : {}),
            ...(source.failed ? { failed: source.failed } : {}),
            ...(source.resumed ? { resumed: true } : {}),
            ...(source.resumedByUpdate ? { resumedByUpdate: true } : {}),
            ...(source.again ? { again: true } : {}),
            ...(source.stopped ? { stopped: true } : {}),
            ...(source.done ? { done: true } : {}),
            ...(source.askedBy ? { askedBy: source.askedBy } : {}),
            ...(source.batch ? { batch: source.batch } : {}),
            ...(source.batchEnd ? { batchEnd: true } : {}),
            ...(source.fromRoomId ? { fromRoomId: source.fromRoomId } : {}),
            ...(source.tainted === true ? { tainted: true } : {}),
            // A post written into a running round already carries its log seq, or true
            // when its event needed none; the relay must not write it again.
            ...(source.logged !== undefined ? { logged: source.logged } : {}),
            ...(source.called ? { called: true } : {}),
          })
        } else if (source?.kind === SOURCE_KIND && source.role === 'kickoff' && rt.roomOf(id)) {
          queueRoomMessage(rt.roomOf(id).id, { text: '', kickoff: true })
        } else if (source?.kind === SOURCE_KIND && source.role === 'goal' && rt.roomOf(id)) {
          // A goal message — the user's draft ask, an idle goal check, a resume —
          // opens a round of its own; the draft ask is the user's line.
          queueRoomMessage(rt.roomOf(id).id, {
            text: textOf(event.data.content).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
            ...(source.goal !== undefined ? { goal: source.goal } : {}),
            ...(source.goalId !== undefined ? { goalId: source.goalId } : {}),
          })
        } else if (source?.kind === SOURCE_KIND) {
          const owner = rt.chatOwners.get(id)
          if (owner !== undefined && firstBotRequest(source) && !scopedBotRequest(rt.botOf(owner), source, true)) {
            rt.reviewBotRequest?.(owner, source.senderSessionId, { noReply: source.noReply === true, exchangeId: source.exchangeId })
          }
          if (entry.turn === undefined) {
            entry.pending = source
            entry.pendingText = textOf(personParts(originalReviewContent(event.data))).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
          }
          else if (!opened) claimTrigger(id, entry, source)
          else if (source.work !== undefined && source.work !== rt.workOf?.(entry.info) && !expectsReply(source)) {
            // A result for other work than this turn's informs it, and comes back in a
            // turn of its own once this one ends, which goes on with that work.
            entry.later = [...(entry.later ?? []), {
              info: source, text: textOf(personParts(originalReviewContent(event.data))).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, ''),
              ...(consumedResult ? { consumedResult } : {}),
            }]
          } else if ((expectsReply(source) || source.role === 'room') && !answersUser(source)
            && source.exchangeId !== entry.info?.exchangeId
            && !(entry.joined ?? []).some(joined => joined.info.exchangeId === source.exchangeId)) {
            // A request that lands inside a running turn steers that work and is
            // answered by that turn's own text once it ends; a turn with nothing to
            // say hands it back for a turn of its own (see turn/end). A failed-switch
            // resume message re-sends the trigger's own source; the same exchangeId
            // must not join twice.
            const text = textOf(personParts(event.data.content)).replace(/^\[(?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
            entry.joined = [...(entry.joined ?? []), { info: source, text }]
          }
          // A mid-turn relay that owes no reply only informs the turn: it neither
          // claims the running turn nor queues as the next one's trigger.
        } else if (source?.kind === 'schedule' && rt.roomOf(id)) {
          // A group's scheduled task reaches the group as the user's message.
          const scheduleTainted = source.tainted === true || (typeof source.scheduleId === 'string' && rt.isTaintedSchedule?.(source.scheduleId) === true)
          queueRoomMessage(rt.roomOf(id).id, { text: reminderText(textOf(event.data.content)), ...(scheduleTainted ? { tainted: true } : {}) })
        } else if (source?.kind === REFERENCE_KIND && rt.roomOf(id)) {
          attachReference(roomInbox.get(rt.roomOf(id).id), source, textOf(event.data.content))
        } else if (source?.kind === 'subagent-settled') {
          // A settled sub-run's notice: the work it hung under goes on once a turn
          // reads it, like a reply that came back. The notice names only the child;
          // its run is the earliest of the child's not read yet. One read while a
          // turn does other work comes back in a turn of its own, like any
          // handed-back result.
          const run = rt.subWorkRun?.(source.senderSessionId)
          if (run !== undefined) {
            rt.takenWork?.(run.parent, run.id)
            const subTainted = typeof source.senderSessionId !== 'string' || source.senderSessionId === '' || rt.isSessionTainted?.(source.senderSessionId) === true
            const info = { kind: SOURCE_KIND, role: 'reply', work: run.parent, replyTo: run.id, exchangeId: run.id, senderSessionId: source.senderSessionId, ...(subTainted ? { tainted: true } : {}) }
            if (entry.turn === undefined) entry.pending = info
            else if (entry.info === undefined && !opened) {
              // DSH opens the turn before it records the message that filled its
              // inbox: a notice that opened the turn claims it, like the first
              // relay of a turn.
              entry.opened = true
              entry.answers = true
              claimTrigger(id, entry, info)
            } else if (rt.workOf?.(entry.info) !== run.parent) entry.later = [...(entry.later ?? []), { info, text: textOf(event.data.content) }]
          }
        } else if (source?.kind === 'user' || source?.kind === REPLY_KIND) {
          const human = isHumanUserSource(source)
          if (rt.roomOf(id) && source.kind === 'user') {
            const room = rt.roomOf(id)
            const content = Array.isArray(event.data.content) ? event.data.content : []
            const images = content.filter(block => block?.type === 'image' && !block.offloaded).map(block => block.attachment)
            const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
            const uploads = content.flatMap((block, blockIndex) =>
              typeof event.data.id === 'string' &&
              block?.attachment !== undefined &&
              (block.type === 'file' || (block.type === 'image' && !block.offloaded))
                ? [{ messageId: event.data.id, blockIndex,
                  attachmentId: block.attachment.attachmentId, kind: block.type }] : [])
            const skillRequests = requestedSkills(content)
            const admitted = rt.admittedPrincipal?.(source)
            queueRoomMessage(room.id, {
              humanSecretInput: rt.humanSecretAdmission?.witnessRoom(session, event),
              text: textOf(content),
              ...(skillRequests.length > 0 ? { skillRequests } : {}),
              ...(images.length > 0 ? { images } : {}),
              ...(files.length > 0 ? { files } : {}),
              ...(uploads.length > 0 ? { uploads } : {}),
              ...(typeof source.rpcId === 'string' && source.rpcId.startsWith('pocket-') ? { requestId: source.rpcId } : {}),
              ...(viaOf(source) ? { via: viaOf(source) } : {}),
              ...(source.outside === true ? { outside: true } : {}),
              ...(source.principal !== undefined ? { principal: source.principal } : {}),
              ...(source.principalRole !== undefined ? { principalRole: source.principalRole }
                : admitted?.role !== undefined ? { principalRole: admitted.role } : {}),
              ...(source.tainted === true ? { tainted: true } : {}),
            })
            if (human) closeRoomCards(room.id, 'replied')
          }
          const own = rt.chatOwners.get(id)
          if (own !== undefined) rt.userWrote(own)
          // A person's request to a Solver opens the review its delivery is marked with (review-mark.js).
          const question = state.questions[id]
          const closesQuestion = question !== undefined && (human || source.callId === (question.callId ?? question.id))
          const closeQuestion = () => {
            if (!closesQuestion || state.questions[id] !== question) return
            rt.closeCard(id, question, 'replied')
            delete state.questions[id]
            void rt.save().catch(() => {})
          }
          let accepted
          if (own !== undefined && human) {
            const plain = chatPersonParts(event.data)
            accepted = rt.reviewRequest?.(own, {
              text: plain?.length === 1 && plain[0]?.type === 'text' ? plain[0].text : undefined,
              trustedAuto: viaOf(source) === undefined,
            })
          } else if (own !== undefined && source.kind === REPLY_KIND && typeof source.callId === 'string' && source.outcome === 'answered') {
            let card
            try { card = JSON.parse(textOf(event.data.content)) } catch {}
            if (card?.kind === 'answer_to_pending_question' && card.tool === 'ask_user' && card.callId === source.callId) {
              accepted = source.solverRequest ?? rt.reviewRequest?.(own, { text: card.answers?.[0]?.custom, question: source.callId })
            }
          }
          if (human || accepted !== undefined) entry.solverRequest = accepted
          if (accepted?.then) {
            const pending = accepted.then(request => {
              if (entry.solverRequest === pending) entry.solverRequest = request
              closeQuestion()
              return request
            }, error => {
              if (entry.solverRequest === pending) entry.solverRequest = undefined
              rt.warn('omni-ui: Solver decision could not be saved: %s', error)
              return undefined
            })
            entry.solverRequest = pending
          } else closeQuestion()
          let dropped = false
          if (state.views?.[id] !== undefined) {
            rt.closeCard(id, state.views[id], 'replied')
            delete state.views[id]
            dropped = true
          }
          if (dropped) void rt.save().catch(() => {})
        }
        break
      }
      case 'agent/inbox/spliced':
        // A message the user sends to a group while its round runs joins that round.
        if (rt.roomOf(id)) {
          const roomId = rt.roomOf(id).id
          rt.nudgeRoom?.(roomId)
          if ((event.data?.inserted ?? []).some(message => isHumanUserSource(message?.source))) {
            closeRoomCards(roomId, 'replied')
          }
        }
        stripStoppedNotices(id, event.data)
        // A message the user steered into the running turn is fresh input, like
        // a send that never queued.
        if (event.data?.target === 'next-step' && entry.turn !== undefined
          && (event.data.inserted ?? []).some(message => message?.source?.kind === 'user')) {
          entry.steeredAt = event.time ?? Date.now()
        }
        break
      case 'assistant/message': {
        entry.spoke = true
        const attempt = entry.requestAttempt
        if (attempt?.session === session && attempt.turn === event.data?.turn && attempt.step === event.data?.step) {
          attempt.provider = undefined
        }
        const generation = rt.generationForReply?.(session, event)
        const { source, content } = event.data?.message ?? {}
        const raw = rawTextOf(content)
        const text = raw.trim()
        const called = Array.isArray(content) && content.some(block => block?.type === 'tool-call')
        if (raw !== '' && text !== HANDOFF_ACK) entry.firstLine ??= raw.split(/\r?\n/, 1)[0]
        if (text !== '' && text !== HANDOFF_ACK) {
          // What a turn says goes on to the group or the sender, read from other folders.
          entry.texts.push(absoluteLinks(text, rt.sessionFolder?.(session)))
          entry.rawTexts.push(raw)
          entry.textModels ??= []
          entry.textModels.push(source?.kind === 'model' ? chosenIdentity(source.provider, source.model) : modelOf(session))
          entry.textGenerations ??= []
          entry.textGenerations.push(generation)
          if (entry.turn !== undefined) showSteps(id, entry, called ? entry.texts.length : entry.texts.length - 1)
        }
        entry.lastText = text
        entry.lastCalled = called
        entry.step = called && text !== HANDOFF_ACK ? stripWrittenCalls(text) || undefined : undefined
        break
      }
      case 'turn/end': {
        const { turn } = event.data ?? {}
        const attempt = entry.requestAttempt
        const provider = attempt?.session === session && attempt.turn === turn ? attempt.provider : undefined
        entry.requestAttempt = undefined
        rt.reviewReplyTurnEnd?.(id, { ...event.data, turn: event.data?.turn ?? entry.adoptedTurn ?? entry.turn })
        setActivity(id, undefined)
        // A steer cut leaves the turn's routing state for the fresh turn that
        // claims the steer: nothing is answered or delivered for the cut one.
        const cut = entry.cut
        entry.cut = undefined
        const steerCut = cut !== undefined && event.data?.reason?.kind === 'aborted'
          && event.data.reason.reason?.kind === 'hook' && event.data.reason.reason.reason === STEER_CUT
        // A reply the person's agent switch stopped (SWITCH_CUT) goes on with the new agent: like
        // a turn stopped for a part switch, nothing is answered, delivered or failed for it.
        const switchCut = switchCutBy(event.data?.reason)
        // Read before the turn is cleared below: the outgoing agent's handoff-note turn.
        const noteTurn = rt.handoffNoteTurn?.(id, entry.turn ?? event.data?.turn) === true
        // A turn that carries a Bot's request and completes with no model output at all
        // (a person's skill-only message entered it empty) did nothing for the request:
        // it stays carried for the next turn instead of reading as answered.
        const keepCarry = !steerCut && entry.carried === true && entry.spoke !== true
          && event.data?.reason?.kind === 'completed' && carriesRequest(id)
        if (steerCut || keepCarry) {
          const kept = steerCut ? cut.texts : entry.texts.length
          entry.carry = { info: entry.info, joined: entry.joined ?? [], later: entry.later ?? [], texts: entry.texts.slice(0, kept), shown: entry.shown, answers: entry.answers, toolCount: entry.toolCount ?? 0,
            rawTexts: entry.rawTexts.slice(0, kept), textModels: entry.textModels?.slice(0, kept) ?? [],
            textGenerations: entry.textGenerations?.slice(0, kept) ?? [], firstLine: kept > 0 ? entry.firstLine : undefined }
        }
        const info = entry.info
        const joined = entry.joined ?? []
        // What the group already saw of the turn is not posted again.
        const texts = entry.texts.slice(entry.shown)
        const rawTexts = entry.rawTexts.slice(entry.shown)
        // Whether the turn wrote any text, also text the group already saw.
        const wroteText = entry.texts.length > 0
        const shown = entry.shown > 0 || (info?.retried === true && promisedOpenings.delete(info.exchangeId))
        const { lastText, lastCalled } = entry
        // Exact stage verdicts use the reviewer's own first line, before reply formatting.
        const reviewFirstLine = entry.shown === 0 ? entry.firstLine ?? '' : ''
        const textModels = entry.textModels?.slice(entry.shown) ?? []
        const textGenerations = entry.textGenerations?.slice(entry.shown) ?? []
        const toolCount = entry.toolCount ?? 0
        const suppressedSubagent = entry.suppressedSubagent === true
        // A turn stopped for a switch goes on in the next part, which answers instead.
        const switched = entry.switched === true || switchCut
        // A turn the plugin watched start. A turn/end replayed after a restart, whose
        // turn is settled from the Session's log, is not one (resume.js does that).
        const watched = entry.turn !== undefined
        // A turn adopted from before this plugin loaded: it may not have read a request
        // that joined it, so that request still goes back for a turn of its own.
        const recovered = entry.turn === RECOVERED_TURN
        entry.turn = undefined
        entry.adoptedTurn = undefined
        entry.info = undefined
        entry.roomToolSource = undefined
        entry.texts = []
        entry.rawTexts = []
        entry.textModels = []
        entry.textGenerations = []
        entry.firstLine = undefined
        entry.shown = 0
        entry.step = undefined
        entry.toolCount = 0
        entry.suppressedSubagent = false
        entry.switched = false
        entry.joined = []
        entry.since = undefined
        entry.steeredAt = undefined
        entry.tool = undefined
        entry.calls = undefined
        entry.lastText = undefined
        entry.lastCalled = undefined
        const later = entry.later ?? []
        entry.later = []
        if (steerCut || keepCarry || suppressedSubagent) break
        // A handoff-note turn hands back what joined it, below, and is otherwise no reply.
        // The web self-update stopped this turn at the click (UPDATE_CUT): nothing is answered for it, and resume.js
        // picks it up after the supervisor's verdict. The requests that joined it go with its note.
        const updateCut = cutByUpdate(event.data?.reason)
        if (updateCut) {
          rt.handBackUpdateResults?.(id)
          break
        }
        for (const result of later) {
          void rt.deliver({
            fromId: result.info.senderSessionId,
            toId: rt.selfOf(id),
            text: result.text,
            role: result.info.role,
            exchangeId: result.info.exchangeId,
            replyTo: result.info.replyTo,
            work: result.info.work,
            ...(result.info.roomId ? { roomId: result.info.roomId } : {}),
            ...(result.consumedResult ? { consumedResult: result.consumedResult } : {}),
            deferred: true,
          }).catch(error => rt.warn('omni-ui: handing back a result failed: %s', error))
        }
        // No failure row, no failed state, no answer to a sender and no Pocket notice for it.
        if (noteTurn) break
        const reason = event.data?.reason
        const pauseFailure = entry.pauseFailure
        entry.pauseFailure = undefined
        if (runawayGuards.has(id)) {
          const guard = runawayGuards.get(id)
          guard.paused = undefined
        }
        const failure = pauseFailure ?? (reason?.kind === 'error' && !switched ? turnFailure(reason.error) : undefined)
        // A fresh part's failed first turn after an agent switch that stopped a reply: the switch
        // goes back and the stopped reply goes on (parts.js), which answers the sender instead.
        const goesOn = failure !== undefined && rt.switchResumes?.(id, reason) === true
        if (failure !== undefined) {
          noteTurnFailure(id, failure)
          recordSessionFailure(id, failure)
          setFailed(id, failure)
        } else if (reason?.kind === 'completed') {
          clearSessionFailures(id)
          clearRunawayGuard(id)
        }
        // A route that is not a model endpoint refuses every generation; the failed
        // Session's own request names it, so it is refused everywhere from now on.
        if (failure?.code === 'HOSTED_ENGINE_ROUTE') {
          const config = session.requestHeader?.()?.config
          const ref = config?.provider && config?.model ? `${config.provider}/${config.model}` : undefined
          if (ref !== undefined) void rt.routeRefused(ref, rt.botOf(rt.selfOf(id))).catch(error => rt.warn('omni-ui: %s still failing: %s', ref, error))
        }
        const held = rt.groupOwners.has(id) ? rt.takeRoomSteps?.(id) ?? '' : ''
        if (switched) break
        const owner = rt.chatOwners.get(id)
        // A turn cut off at the output limit is not a finish: whoever reads its answer
        // is told, and the diagnostics record it. Nothing written at all, twice in a
        // row, is what a route over the window it really has leaves behind, and the
        // context check then moves the part on instead of sending the same size again.
        const cutOff = watched && failure === undefined && reason?.kind === 'max-tokens'
        const wroteNothing = cutOff && !wroteText
        rt.noteCutOffTurn?.(id, { withoutText: wroteNothing })
        if (cutOff) noteCutOffTurn(id, { session, wroteNothing })
        if (failure !== undefined) {
          const { code } = failure
          const endSeq = event.seq
          if ((code === 'AUTH' || code === 'QUOTA') && provider !== undefined && Number.isSafeInteger(turn) && Number.isSafeInteger(endSeq)) {
            // DSH publishes turn/end synchronously and rejects appends during publication.
            queueMicrotask(() => {
              if (rt.readOnly?.() !== undefined) return
              try { appendPluginRecord(session, TURN_FAILURE_RECORD, { turn, endSeq, code, provider }) } catch (error) {
                rt.warn('ds-bot: failed to record the turn failure provider: %s', error)
              }
            })
          }
          if (blockBot(id, session, failure, endSeq, provider) && owner !== undefined && info?.role === 'kickoff') rt.holdKickoffAgain(owner)
        } else if (reason?.kind === 'completed') {
          unblockBot(rt.selfOf(id))
          rt.clearToolHistoryRecovery?.(id)
          // A turn the user opened, or the Retry that answers the user.
          if (owner !== undefined && (info === undefined || info.role === 'continue')) rt.userAnswered(owner)
        }
        // A model that writes its tool call as text ends the turn as if it were done,
        // though nothing ran. It gets one more turn on the same trigger, so a waiting
        // round or sender gets the real answer; a second time, the text goes on without
        // the call.
        const wroteCall = failure === undefined && reason?.kind === 'completed' && lastCalled !== true && writesToolCall(lastText)
        const promisedOnly = !wroteCall && failure === undefined && reason?.kind === 'completed'
          && toolCount === 0 && lastCalled !== true && info?.role === 'room'
          && promisesWork(lastText) && !rt.callsRoomMember?.(id, info, lastText)
        const retry = (wroteCall || promisedOnly) && info?.retried !== true && !(info?.role === 'room' && stoppedRoomTurns.has(info.exchangeId))
        // A Solver's delivery in its own chat is marked with the review the host saw (review-mark.js).
        const model = reason?.kind === 'completed' ? modelOf(session) : undefined
        const name = rt.botOf(rt.selfOf(id))?.name ?? 'The other Bot'
        const answerModel = reason?.kind === 'completed' ? replyModel(rawTexts, textModels, reviewFirstLine, name) : undefined
        const generation = reason?.kind === 'completed' ? replyModel(rawTexts, textGenerations, reviewFirstLine, name) : undefined
        if (owner !== undefined && !retry) {
          const request = entry.reviewReplyRequest ?? (info === undefined || info.role === 'continue' ? entry.solverRequest : undefined)
          const mark = request => rt.reviewTurnEnd?.(owner, {
            completed: failure === undefined && reason?.kind === 'completed', wroteText, model, request, trigger: info, consumedResult: entry.consumedResult,
          })
          if (request?.then) void request.then(mark)
          else mark(request)
        }
        if (retry) {
          if (promisedOnly) {
            const opening = stripWrittenCalls(lastText ?? '')
            if (opening !== '') {
              rememberStopped(promisedOpenings, info.exchangeId)
              void rt.roomStepText?.(id, info, opening, !shown)?.catch(() => {})
            }
            roomWaiters.get(info.exchangeId)?.touch()
            void retryPromisedWork(id, info).catch(error => rt.warn('omni-ui: asking %s to run its promised work failed: %s', id, error))
          } else {
            void retryWrittenCall(id, info).catch(error => rt.warn('omni-ui: asking %s to run its written tool call failed: %s', id, error))
          }
        }
        const replyText = () => {
          const reply = (wroteCall ? texts.map(stripWrittenCalls) : texts).join('\n\n').trim()
          if (wroteCall && reply === '') return 'Tried to run a tool but wrote the call as text, so it did not run.'
          if (cutOff) return reply === '' && wroteText ? CUT_OFF_NOTE : cutOffText(reply)
          return reply
        }
        const reply = { text: replyText(), reviewText: rawTexts.join('\n\n'),
          firstLine: reviewFirstLine, model: answerModel, generation }
        const groupReply = () => rt.withRoomSteps?.(held, reply.text) ?? reply.text
        // Whoever the turn answers gets the same three-way rule: a failure notice,
        // the turn's text (or a stopped-before-answer line), or nothing.
        const answer = (source, response) => {
          if (!expectsReply(source) || answersUser(source) || goesOn) return
          if (failure !== undefined) {
            // The sender was told a reply comes later; without this it would wait forever.
            tellSender(id, source, `${name} could not answer your message: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`, undefined, null)
          } else if (response?.text) {
            tellSender(id, source, response.text, undefined, response)
          } else if (reason?.kind === 'aborted') {
            // A turn stopped before it could answer still owes the sender a line,
            // or it would wait forever for a reply that never comes.
            tellSender(id, source, `${name} was stopped before it could answer your message.`, undefined, null)
          }
        }
        // Work a Bot asked for, also when what came back for it opens the turn: while
        // anything handed on for it is still out, the answer waits; then it goes up with
        // what came back. A failed or stopped turn answers at once.
        const finish = source => {
          const work = rt.workOf?.(source)
          if (!rt.ownsWork?.(rt.selfOf(id), work)) return answer(source, reply)
          const asker = rt.workAsker(work)
          if (failure !== undefined || reason?.kind === 'aborted') return answer(asker, reply)
          if (rt.waitsWork(work)) return rt.holdWork(work, reply)
          // With what came back, the answer may pass what one message carries.
          const selected = rt.workReply?.(work, reply) ?? reply
          const text = rt.answerText(work, selected.text, name)
          if (text.length <= MESSAGE_INLINE_MAX) return tellSender(id, asker, text, undefined, selected)
          void rt.attachLong(text, `Answer from ${name}.txt`)
            .then(long => tellSender(id, asker, text, long, selected))
            .catch(error => rt.warn('omni-ui: answer from %s not sent: %s', name, error))
        }
        // A retried turn answers the same waiter or sender, so this one passes nothing on.
        // A fresh part's failed first turn whose switch goes back and resumes it (goesOn)
        // leaves the round's waiter to that resumed turn: the group hears no failure for it.
        if (!goesOn && !retry && info?.role === 'room') {
          const waiter = roomWaiters.get(info.exchangeId)
          roomWaiters.delete(info.exchangeId)
          const stopped = stoppedRoomTurns.delete(info.exchangeId)
          if (waiter !== undefined) {
            if (failure !== undefined) waiter.fail(failure)
            else waiter.resolve(reason?.kind === 'aborted' ? null : groupReply())
          } else if (!stopped && reason?.kind !== 'aborted') {
            // The round moved on without this member; how its turn ends still reaches the group.
            if (failure !== undefined) void rt.lateRoomFailure?.(id, info, failure)
            else void rt.lateRoomReply?.(id, info, groupReply(), { shown })
          }
        } else if (!goesOn && !retry && speaksInGroup(id, info)) {
          // A turn that failed before it took any input (DSH can turn it down before its
          // first step) never names its call, so the call waiting on this Session fails.
          const inRound = failure !== undefined && info === undefined && rt.failRoomTurn?.(id, failure) === true
          if (failure !== undefined) { if (!inRound) void rt.lateRoomFailure?.(id, info ?? {}, failure) }
          else if (reason?.kind !== 'aborted') void rt.lateRoomReply?.(id, info ?? {}, groupReply(), { shown })
        } else if (!retry && info !== undefined) {
          finish(info)
        }
        // What the turn read mid-work is answered by this turn's own text: one answer
        // covers it, and every request it read gets that answer. A turn with nothing to
        // say hands the requests it read back as one turn, never one turn each. A group
        // call still goes back to the Bot for a turn in its own chat, as it did before.
        const handedBack = []
        // A turn that answers handed-back requests together (or picks such a turn up
        // after a restart) closes all of them as it closes its trigger, also when it
        // says nothing: handing them back again would cost a turn each time and drop
        // the trigger alone.
        const batch = new Set(info?.deferred === true || info?.resumed === true
          ? (Array.isArray(info.joined) ? info.joined : []).map(item => item?.info?.exchangeId).filter(Boolean)
          : [])
        for (const request of joined) {
          if (request.info.role === 'room' && stoppedRoomTurns.delete(request.info.exchangeId)) continue
          // A failed or stopped turn closes the request like any other.
          if (failure !== undefined || reason?.kind === 'aborted') {
            if (request.info.role === 'room') {
              if (failure !== undefined) void rt.lateRoomFailure?.(id, request.info, failure)
            } else answer(request.info)
            continue
          }
          if (request.info.role !== 'room' && !recovered && !retry && batch.has(request.info.exchangeId)) {
            finish(request.info)
            continue
          }
          if (request.info.role === 'room' || recovered || retry || reply.text === '') {
            handedBack.push(request)
            continue
          }
          finish(request.info)
        }
        void handBackRequests(rt, id, rt.selfOf(id), handedBack)
        if (rt.groupOwners.has(id)) void rt.goalSettled?.(rt.roomOf(rt.groupOwners.get(id).roomId)).catch(error => rt.warn('omni-ui: goal settle in %s failed: %s', id, error))
        break
      }
    }
  })

  // A subagent a Bot's turn delegates to is work handed on, like message_bot: each
  // run of the child hangs under the work the turn answers until its settlement
  // notice comes back, and its closing message joins that work's results. A child
  // can be sent more to do once it settled, and that is a fresh run on the same
  // child id, so the run — not the child — is the sub-work. These are Cordis
  // events, not Session events: the dispatch keys `this` by the delegating parent
  // Agent, which `carrierKeyOf` hands back.
  ctx.on('subagent/start', function (info) {
    const id = carrierKeyOf(this)?.session?.id
    const entry = id === undefined ? undefined : live.get(id)
    const work = rt.workOf?.(entry?.info)
    const self = id === undefined ? undefined : rt.selfOf(id)
    if (work === undefined || self === undefined || !rt.chatOwners.has(id) || typeof info?.id !== 'string' || typeof info?.runId !== 'string' || !rt.ownsWork?.(self, work)) return
    rt.openWork?.(info.runId, { from: self, parent: work, name: 'subagent', child: info.id })
  })
  // A settled run closes its sub-work: its closing text joins the results of
  // the work it hung under.
  ctx.on('subagent/end', (info) => {
    if (typeof info?.id !== 'string') return
    rt.settleSubWork?.(typeof info.runId === 'string' ? info.runId : info.id, subEndText(info), info.id)
  })
  ctx.on('tools/result', (exec, result) => {
    if (!SUBAGENT_TOOLS.has(exec?.name) || result?.isError || typeof result?.value?.subagentId !== 'string') return
    const description = exec.arguments?.description
    rt.nameSubWork?.(result.value.subagentId, `subagent${typeof description === 'string' && description.trim() !== '' ? ` ${description.trim()}` : ''}`)
  })

  const markSteerCut = (id) => {
    const entry = live.get(id)
    if (entry?.turn !== undefined) entry.cut = { texts: entry.texts.length }
  }

  // Cordis returns a scope proxy when a service method is read. Compare the own
  // descriptor so unload restores only our wrapper, even through that proxy.
  const wrapMethod = (service, key, method, label) => ctx.effect(() => {
    const previous = Object.getOwnPropertyDescriptor(service, key)
    service[key] = method
    return () => {
      if (Object.getOwnPropertyDescriptor(service, key)?.value !== method) return
      if (previous === undefined) delete service[key]
      else Object.defineProperty(service, key, previous)
    }
  }, label)

  // Typert resolves typed Agent and Session arguments before invoking a controller
  // method. Those lookups can go straight to the DSH registry, so guard its resume
  // boundary before the factory constructs an Agent or mounts its preset.
  const agentRegistry = ctx.get?.('agents')
  const resume = agentRegistry?.resume
  if (typeof resume === 'function') {
    const admitted = async function (options, ...rest) {
      await rt.refreshShellChoice?.()
      rt.assertShellChoice?.(options?.resumeSessionId)
      return resume.call(this, options, ...rest)
    }
    wrapMethod(agentRegistry, 'resume', admitted, 'ds-bot: refuse resuming shell-held Sessions before Agent creation')
  }

  // DSH's desktop history follower normally activates a cold Session in the
  // background. Keep the history and live events readable without promoting a
  // Session whose Bot is waiting for a shell choice.
  const follow = ctx.sessionController?.follow
  if (typeof follow === 'function') {
    const controller = ctx.sessionController
    const admitted = async function* (request, ...rest) {
      if (request?.activate === true && request.address?.kind === 'session') {
        await rt.refreshShellChoice?.()
        try {
          rt.assertShellChoice?.(request.address.sessionId)
        } catch (error) {
          if (error?.code !== 'bot/shell') throw error
          request = { ...request, activate: false }
        }
      }
      yield* follow.call(this, request, ...rest)
    }
    wrapMethod(controller, 'follow', admitted, 'ds-bot: keep shell-held Sessions readable without activating them')
  }

  // DSH's prompt admission wraps any unexpected failure as 'session/agent-busy' and
  // keeps the real cause in details.reason, which the window never shows and the log
  // never saw (#424). For a Session this team owns, the reason is written to the
  // diagnostics and put into the error the user reads.
  const prompt = ctx.sessionController?.prompt
  if (typeof prompt === 'function') {
    const controller = ctx.sessionController
    const admitted = async function (request, ...rest) {
      try {
        // A Bot held at load for its shell-off coding CLI never starts its own turn.
        await rt.refreshShellChoice?.()
        rt.assertShellChoice?.(request?.sessionId)
        return await prompt.call(this, request, ...rest)
      } catch (error) {
        const id = request?.sessionId
        if (id === undefined || (rt.roomOf(id) === undefined && !rt.isBotSession(id))) throw error
        // The reason can name local paths or carry tokens, so the same cleaning the
        // diagnostics get applies before it reaches the client.
        const reason = typeof error?.details?.reason === 'string' && error.details.reason !== ''
          ? cleanText(error.details.reason, { redact: rt.redactSecrets })
          : undefined
        rt.noteFailure({
          source: 'prompt',
          text: `prompt rejected for ${placeOf(id)}${reason === undefined ? '' : `: ${reason}`}`,
          code: error?.code,
          where: placeOf(id),
          sessionId: id,
        })
        // The gateway passes a RemoteError's code and details on as they are, but
        // wraps a fresh plain Error as 'gateway/internal': the reason is written on
        // the rejection itself, keeping its identity.
        if (reason !== undefined) {
          error.message = `${error?.message ?? 'prompt rejected'} — ${reason}`
          error.details = { ...error.details, reason }
        }
        throw error
      }
    }
    wrapMethod(controller, 'prompt', admitted, 'omni-ui: prompt rejection reasons')
  }

  Object.assign(rt, { live, liveOf, carriesRequest, roomWaiters, roomProgress, roomInbox, activityView, failedView, workView, roomWorkView, turnsView, steeredView, callDetail, callCapability, doingOf, stopRoomTurn, stopChat, stopSessionWork, releaseBot, unblockBots, resumeBot, markSteerCut, hasSubagents, descendantSubagentIds, stopSubagents, suppressToolJobs, stopSessionJobs, adoptLiveWork, noteNonRunawayToolCall, pauseBotLoop, clearRunawayGuard, consecutiveFailureCount, clearSessionFailures, memoryReviewBlockedThrough: id => memoryReviewBlockedThrough.get(id), noteMemoryReviewBlocked, failureCounts: () => Object.fromEntries([...failures].map(([k, v]) => [k, v.count])) })
}
