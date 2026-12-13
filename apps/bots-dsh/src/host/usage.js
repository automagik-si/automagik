// Usage ledger: the tokens each model call in this DSH spent, for the Usage page.
//
// A call that a Session logs (one assistant settlement per attempt) is read from that
// log, so calls made before this ledger existed count too. A call outside every log (a
// checkpoint, a handoff note, the steward, an image reading, DSH titles and compaction)
// is metered while it streams, from the time Omni runs. Rows go to usage.sqlite; like
// the chat index it is derived from the logs, and deleting it loses only the metered
// calls and the names of deleted Bots.
//
// A call belongs to a Bot (its own chat, its group Sessions, their earlier parts, and
// any Session forked or spawned under them), to a group chat's own Session, or to the
// rest of DSH ("other").
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir } from 'node:fs/promises'
import { availableParallelism, cpus } from 'node:os'
import { join } from 'node:path'
import { ACP_PART_PROVENANCE, normalizeUsage, buildUsageStatsIterated, scopeFromAggregates, usageStatsResult } from '../shared/usage-stats.js'
import { stableCacheKey } from './cache-key.js'
import { isPrefixReusableCompaction } from './cache-prefix.js'
import { HANDOFF_ACK, SOURCE_KIND } from './constants.js'
import { serviceOf } from './services.js'
import { opensTurn } from './turns.js'

// 6: an ACP handoff turn Omni answers itself is no call (#2229), so every log is read again.
const LEDGER_VERSION = 6
const PAGE_MESSAGES = 2_000
const PAGE_TIMEOUT_MS = 20_000
const SCAN_TIMEOUT_MS = 180_000
const DEFAULT_SCAN_PARALLEL = Math.max(4, Math.min(8, Math.floor((typeof availableParallelism === 'function' ? availableParallelism() : cpus().length) / 2) || 4))
const SCAN_SLICE_MS = 12
const COMMIT_BATCH_SIZE = 32
const COMMIT_BATCH_MS = 200
// A view waits this long for a scan, then answers with what it has.
const VIEW_WAIT_MS = 2_000
const RESCAN_AFTER_MS = 5_000
// An ended part still gets a few events (a title, a late reply) just after it ends.
const SEAL_AFTER_MS = 60_000
// Calls are summed per quarter hour, which every time zone offset divides.
const SLOT_MS = 15 * 60_000

const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0)

function usageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

function replayResponse(data) {
  const source = data.message?.source?.replayState?.response
  if (source !== undefined) return source
  if (!Array.isArray(data.stream)) return undefined
  for (let index = data.stream.length - 1; index >= 0; index -= 1) {
    const chunk = data.stream[index]?.chunk
    if (chunk?.type === 'finish' && chunk.replayState?.response) return chunk.replayState.response
  }
  return undefined
}

const identity = (kind, session, ...position) => JSON.stringify([kind, session, ...position])
// Persist only the adapter discriminator, never arbitrary provider replay data.
const provenanceOf = response => response ? JSON.stringify({ kind: response.kind, version: response.version, api: response.api }) : 'unknown'

// An ACP agent (acp-dsh, providers `acp-*`) never puts a usage chunk in its stream. The bridge
// writes what the agent reported as one record per prompt (#2145), and that record is the
// only source of an ACP turn's tokens: a usage an ACP step carries is never read, so a
// prompt cannot count twice (RFC 0018). Only a prompt whose record says `per-prompt` adds its
// numbers up; any other semantics may be session totals, so that turn's tokens are not
// reported (null), never zero and never summed.
export const ACP_USAGE_RECORD = 'plugin:acp-dsh/usage'
// The provenance of an ACP turn's row: the view lists it even when its tokens are not reported.
export const ACP_PROVENANCE = JSON.stringify({ kind: 'acp' })
export { ACP_PART_PROVENANCE }
const isAcp = provider => typeof provider === 'string' && provider.startsWith('acp-')
const isCount = value => Number.isSafeInteger(value) && value >= 0
// The record's token names, by the ledger's (inputTokens excludes cache, as Anthropic's does).
const ACP_TOKENS = [['input', 'inputTokens'], ['output', 'outputTokens'], ['cacheRead', 'cachedReadTokens'], ['cacheWrite', 'cachedWriteTokens'], ['totalTokens', 'totalTokens']]
// Prompts already counted, kept across turns so a record read again is never added twice.
const ACP_SEEN = 64
// The ACP turns before the current one a late record (one that settled after its turn ended)
// can still reach: as many as the ids a turn remembers, each kept without them.
const ACP_EARLIER = 64


// One ACP turn: its counted prompts, each as its record gave it ({ id, provider, model, time,
// tokens }, tokens null when its counts are not whole), and the provider and model its
// settlement named. A new turn starts with no prompt.
function acpTurn(previous, turn, step, time) {
  return { turn, step, time, provider: '', model: '', seq: null, outcome: null, prompts: [], count: 0, seen: previous?.seen ?? [] }
}

// The rows of an ACP turn, one per prompt. An ACP prompt is one call to the agent, and the DSH
// steps inside it (each mirrored tool) are not billed calls, so the turn is one attempt, on the
// row of its latest prompt (`<turn>:acp`): that prompt's tokens, under the provider and model it
// ran on, dated at its record. Each earlier prompt is a part row (ACP_PART_PROVENANCE): its
// tokens, its provider and model, its record's time, and no attempt. A prompt whose counts are
// not whole has null tokens on its row: not reported, never zero, and the other prompts keep
// theirs. A turn with no prompt counted is its attempt alone, named for its settlement.
function acpRows(acp) {
  // Each row is the request of the step that sent its prompt (Bot Advanced Stats' last request),
  // at that step's position in the Session, never at the time its record came.
  const base = { usageReported: true, turn: acp.turn, step: acp.step, retryOrdinal: 0, sourceSeq: acp.seq, outcome: acp.outcome, cacheSemantics: null }
  const nulls = Object.fromEntries(ACP_TOKENS.map(([field]) => [field, null]))
  const latest = acp.prompts.at(-1)
  return [
    { ...base, key: `${acp.turn}:acp`, step: latest?.step ?? acp.step, sourceSeq: latest?.seq ?? acp.seq, provider: latest?.provider ?? acp.provider, model: latest?.model ?? acp.model, time: latest?.time ?? acp.time, provenance: ACP_PROVENANCE, ...(latest?.tokens ?? nulls) },
    ...acp.prompts.slice(0, -1).map(prompt => ({
      ...base, key: `${acp.turn}:acp:${prompt.key}`, step: prompt.step ?? acp.step, sourceSeq: prompt.seq ?? acp.seq, promptId: prompt.key, provider: prompt.provider, model: prompt.model, time: prompt.time,
      provenance: ACP_PART_PROVENANCE, ...(prompt.tokens ?? nulls),
    })),
  ]
}

// A prompt's counts the page can show as they are: per prompt, all four counts there, and
// adding up to the total the agent declared, if it declared one (Claude Code sends all four
// and their sum). Anything else would show a total the agent never gave: a prompt left out a
// count, or counted cache inside its input. Such a prompt leaves its turn's tokens not reported.
// Returns the prompt's total, or null when its counts are not whole.
function wholeTotal(data) {
  if (data.semantics !== 'per-prompt') return null
  const parts = ACP_TOKENS.filter(([field]) => field !== 'totalTokens').map(([, name]) => data.tokens?.[name])
  if (!parts.every(isCount)) return null
  const sum = parts.reduce((total, value) => total + value, 0)
  const declared = data.tokens.totalTokens
  return isCount(sum) && (declared === undefined || declared === sum) ? sum : null
}

// A record's tokens as the row keeps them, or null when its counts are not whole.
function recordTokens(data) {
  const total = wholeTotal(data)
  return total === null ? null : Object.fromEntries(ACP_TOKENS.map(([field, name]) => [field, field === 'totalTokens' ? total : data.tokens[name]]))
}

// No sample is not a replacement sample. This matches DSH's projection: a
// settlement without usage cannot erase a previous sample of the same attempt.
function replaceSample(previous, row) {
  if (!previous || row.usageReported !== false) return row
  return { ...row, usageReported: previous.usageReported ?? true, ...Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'provenance', 'cacheSemantics', 'provider', 'model'].map(field => [field, previous[field]])) }
}

// Folds Session events, oldest first, into one row per billed attempt, as DSH's own
// tokenUsage projection counts them: a later sample of one attempt replaces the earlier
// one, and `llm/retry-started` begins a new attempt. The model is the one the latest
// request header named. A fork's events up to its inherited cut are the parent's, so
// the cut drops the rows before it (`reset`). An ACP turn is one row (acpRow), whose tokens
// come only from the prompt records inside it; the turn a record belongs to is the one
// the latest `turn/start` or `step/start` named.
export function foldCalls(events, from = {}) {
  const state = {
    provider: from.provider ?? '', model: from.model ?? '', retry: from.retry ?? null,
    ...(Number.isSafeInteger(from.turn) ? { turn: from.turn, step: Number.isSafeInteger(from.step) ? from.step : null } : {}),
    // Only evidence about the current batch, as classified by the local handoff reply in parts.js.
    ...(from.openerBatch === 'bare-handoff' || from.openerBatch === 'disqualified' ? { openerBatch: from.openerBatch } : {}),
    // A copy: the fold changes its ACP turn in place, and the caller's state is never changed.
    ...(from.acp && typeof from.acp === 'object' ? { acp: structuredClone(from.acp) } : {}),
    // The ACP turns before it a late record can still reach, kept across scans as the turn is.
    ...(Array.isArray(from.earlier) ? { earlier: structuredClone(from.earlier) } : {}),
    // The turn's current ACP prompt: `{ open: true }` once one ended, so the next step (or a
    // retry) sends a new one; else the step that sent it, with the provider and model its request
    // named, and the key of its row (`key`) once it is in the turn.
    ...(from.prompt && typeof from.prompt === 'object' ? { prompt: { ...from.prompt } } : {}),
    // The steps of the current turn that sent a prompt, and where (`send`).
    ...(from.sends && typeof from.sends === 'object' && Array.isArray(from.sends.list) ? { sends: structuredClone(from.sends) } : {}),
  }
  const rows = new Map()
  let reset = false
  // The ACP turn this event belongs to, started anew when the turn changes.
  const acpAt = (turn, step, time) => {
    if (state.acp?.turn !== turn) {
      if (Number.isSafeInteger(state.acp?.turn)) state.earlier = [...(state.earlier ?? []), { ...state.acp, seen: [] }].slice(-ACP_EARLIER)
      state.acp = acpTurn(state.acp, turn, Number.isSafeInteger(step) ? step : 0, time)
    }
    return state.acp
  }
  // A record acp-dsh wrote after the turn that sent its prompt ended (a Stop it settled after, a
  // mirror DSH never continued) belongs to that turn: its prompt joins it, and the turn's rows
  // are written again, never a row of the turn it landed in.
  // A turn too far back to be kept (more than ACP_EARLIER ACP turns) is still that turn's: `null`,
  // and the record is a part row of its own there (its tokens, no attempt), never the current turn's.
  const lateTurn = (data) => {
    if (!Number.isSafeInteger(data.turn) || data.turn === state.turn) return undefined
    if (state.acp?.turn === data.turn) return state.acp
    const kept = (state.earlier ?? []).find(acp => acp.turn === data.turn)
    if (kept !== undefined) return kept
    return Number.isSafeInteger(state.turn) && data.turn < state.turn ? null : undefined
  }
  // A prompt is sent by a turn's first step, the first step after a prompt ended, or a retry.
  // Every step the current turn started, at its position (its `step/start`, or a retry's start
  // that sent a prompt): a record names the step that sent its prompt, and takes that place, even
  // after later steps, a mirror or the end of its turn (the turn's ACP state keeps them then). A
  // step the fold took for a mirror's continuation may have sent a prompt of its own (a message
  // the person added), so every step is kept, not only those the fold saw send.
  // The list keeps the latest ACP_SEEN steps (a long run of mirrored tools has a step each); the
  // turn's first step and the newest step pushed out (`evicted`) bound the rest, so a record that
  // names a step pushed out still takes a place before every step kept.
  const note = (seq) => {
    if (state.sends === undefined || state.sends.turn !== state.turn) state.sends = { turn: state.turn, first: state.step, list: [] }
    const list = [...state.sends.list, { step: state.step, seq }]
    if (list.length > ACP_SEEN) state.sends.evicted = list.at(-ACP_SEEN - 1)
    state.sends.list = list.slice(-ACP_SEEN)
  }
  // The turn's ACP state also keeps its latest send, for a record that names no step.
  const send = (seq) => {
    state.prompt = { open: false, step: state.step, seq, provider: state.provider, model: state.model }
    note(seq)
    if (state.acp?.turn === state.turn) state.acp.sent = { step: state.step, seq }
  }
  const seqOf = event => (Number.isSafeInteger(event?.seq) ? event.seq : null)
  const sendsOf = acp => (acp.turn === state.sends?.turn ? state.sends : acp.sends && Array.isArray(acp.sends.list) ? acp.sends : { list: [] })
  // The step a record names (one its turn started, never one it did not), else undefined. A step
  // pushed out of the list takes the newest pushed-out step's place: no later than its own row's
  // neighbours that are kept, and before every step kept.
  const namedSend = (acp, data) => {
    if (!Number.isSafeInteger(data.step)) return undefined
    const sends = sendsOf(acp)
    const kept = sends.list.findLast(sent => sent.step === data.step)
    if (kept !== undefined) return kept
    const { evicted, first } = sends
    if (evicted === undefined || !Number.isSafeInteger(first) || data.step < first || data.step > evicted.step) return undefined
    return { step: data.step, seq: evicted.seq }
  }
  // The turn's current prompt, put in the turn (a row of its own) by its record: the one that was
  // sent and not yet in the turn, else one with the latest request's provider and model.
  const promptIn = (acp, time) => {
    const current = state.prompt
    if (current?.key !== undefined && current.turn === acp.turn) return acp.prompts.find(prompt => prompt.key === current.key)
    const sent = current?.open === false && current.key === undefined ? current : { open: false, step: state.step, provider: state.provider, model: state.model }
    acp.count += 1
    // A step with no request header of its own names its prompt by the turn's ACP agent.
    const named = sent.provider !== '' ? sent : acp
    const step = Number.isSafeInteger(sent.step) ? sent.step : Number.isSafeInteger(state.step) ? state.step : acp.step
    const seq = Number.isSafeInteger(sent.seq) ? sent.seq : null
    const prompt = { key: `p${acp.count}`, id: null, step, seq, provider: named.provider, model: named.model, time, tokens: null }
    acp.sent = { step, seq }
    acp.prompts.push(prompt)
    state.prompt = { ...sent, key: prompt.key, turn: acp.turn }
    return prompt
  }
  for (const event of events) {
    const data = event?.data ?? {}
    const time = Number.isFinite(event?.time) ? event.time : 0
    switch (event?.type) {
      case 'turn/start':
      case 'step/start': {
        const before = state.turn
        if (Number.isSafeInteger(data.turn)) Object.assign(state, { turn: data.turn, step: Number.isSafeInteger(data.step) ? data.step : null })
        // A turn that ended keeps the steps that sent its prompts, for a record that comes late.
        if (state.turn !== before && Number.isSafeInteger(before) && state.sends?.turn === before && state.acp?.turn === before) state.acp.sends = { ...state.sends }
        // A turn's first step sends its prompt, and so does the first step after a prompt ended;
        // a step after a mirrored tool goes on with the prompt already sent.
        if (event.type === 'turn/start' || state.turn !== before) {
          state.prompt = { open: true }
          delete state.openerBatch
        }
        if (event.type === 'step/start' && (state.prompt === undefined || state.prompt.open)) send(seqOf(event))
        else if (event.type === 'step/start' && Number.isSafeInteger(state.step)) note(seqOf(event))
        break
      }
      case 'user/message': {
        if (state.openerBatch === 'disqualified') break
        const source = data.source
        if (source?.role === 'handoff-note') state.openerBatch = 'disqualified'
        else if (opensTurn(data)) {
          state.openerBatch = source.kind === SOURCE_KIND && source.handoff === true && source.resume !== true
            ? 'bare-handoff'
            : 'disqualified'
        }
        break
      }
      case 'tool/result':
        delete state.openerBatch
        break
      case ACP_USAGE_RECORD: {
        if (event.ignorable !== true) break
        const late = lateTurn(data)
        if (late === null) {
          const id = `${data.runId}#${data.ordinal}`
          if ((state.acp?.seen ?? []).includes(id)) break
          if (state.acp) state.acp.seen = [...state.acp.seen, id].slice(-ACP_SEEN)
          const nulls = Object.fromEntries(ACP_TOKENS.map(([field]) => [field, null]))
          const key = `${data.turn}:acp:${id}`
          rows.set(key, {
            // No request position: it is no turn's latest request, only its counts.
            usageReported: true, turn: data.turn, step: null, retryOrdinal: 0, sourceSeq: null, outcome: null, cacheSemantics: null,
            key, promptId: id, provider: typeof data.provider === 'string' && data.provider !== '' ? data.provider : state.provider,
            model: typeof data.model === 'string' && data.model !== '' ? data.model : state.model, time,
            provenance: ACP_PART_PROVENANCE, ...(recordTokens(data) ?? nulls),
          })
          break
        }
        if (late !== undefined) {
          const id = `${data.runId}#${data.ordinal}`
          if (late.prompts.some(prompt => prompt.id === id) || (state.acp?.seen ?? []).includes(id)) break
          if (state.acp) state.acp.seen = [...state.acp.seen, id].slice(-ACP_SEEN)
          const provider = typeof data.provider === 'string' && data.provider !== '' ? data.provider : late.provider
          late.count += 1
          // Sent by the step its record names (acp-dsh writes it), else the turn's latest sending step.
          const named = namedSend(late, data) ?? late.sent
          const step = named?.step
          const seq = Number.isSafeInteger(named?.seq) ? named.seq : null
          late.prompts.push({ key: `p${late.count}`, id, step, seq, provider, model: typeof data.model === 'string' && data.model !== '' ? data.model : late.model, time, tokens: recordTokens(data) })
          for (const row of acpRows(late)) rows.set(row.key, row)
          break
        }
        const turn = state.turn ?? state.acp?.turn
        if (!Number.isSafeInteger(turn)) break
        const acp = acpAt(turn, turn === state.turn ? state.step : undefined, time)
        const provider = typeof data.provider === 'string' && data.provider !== '' ? data.provider : state.provider
        if (acp.provider === '') Object.assign(acp, { provider, model: state.model })
        acp.seq = event.seq ?? acp.seq
        // A record read again (a replay, a reconnect, a page read twice) is the same prompt.
        const id = `${data.runId}#${data.ordinal}`
        if (acp.seen.includes(id) || acp.prompts.some(prompt => prompt.id === id)) break
        acp.seen = [...acp.seen, id].slice(-ACP_SEEN)
        // The record is the current prompt's; a second record in one step is another prompt's.
        let prompt = promptIn(acp, time)
        if (prompt.id !== null) {
          state.prompt = { open: true }
          prompt = promptIn(acp, time)
        }
        // The model the prompt ran on, as acp-dsh records it; for a record from before it did,
        // the one the request of the step that sent the prompt named.
        const model = typeof data.model === 'string' && data.model !== '' ? data.model : prompt.provider === provider ? prompt.model : state.model
        Object.assign(prompt, { id, provider, model, time, tokens: recordTokens(data) })
        // The step its record names sent it, whatever step the turn is on now (a mirror, a native step).
        const named = namedSend(acp, data)
        if (named !== undefined) Object.assign(prompt, { step: named.step, seq: Number.isSafeInteger(named.seq) ? named.seq : null })
        state.prompt = { open: true }
        for (const row of acpRows(acp)) rows.set(row.key, row)
        break
      }
      case 'request/header': {
        const config = data.header?.config
        if (config?.provider && config?.model) Object.assign(state, { provider: config.provider, model: config.model })
        if (state.prompt?.open === false && state.prompt.key === undefined && state.prompt.step === state.step) Object.assign(state.prompt, { provider: state.provider, model: state.model })
        break
      }
      case 'request/context':
        if (data.provider && data.model) Object.assign(state, { provider: data.provider, model: data.model })
        if (state.prompt?.open === false && state.prompt.key === undefined && state.prompt.step === state.step) Object.assign(state.prompt, { provider: state.provider, model: state.model })
        break
      case 'llm/retry-started':
        state.retry = state.retry?.turn === data.turn && state.retry.step === data.step
          ? { ...state.retry, count: state.retry.count + 1 }
          : { turn: data.turn, step: data.step, count: 1 }
        // A retry after its prompt ended sends a new one, from the same step.
        if (state.prompt?.open) send(seqOf(event))
        break
      case 'session/end-seed':
        if (data.inherited === true) {
          rows.clear()
          reset = true
          // The parent's turn is not the fork's; its counted prompts stay counted. The fork's next
          // step sends a prompt of its own, on that step's model.
          if (state.acp) state.acp = acpTurn(state.acp, null, 0, 0)
          state.earlier = []
          state.sends = undefined
          state.prompt = { open: true }
          delete state.openerBatch
        }
        break
      case 'assistant/message':
      case 'assistant/attempt': {
        const bareHandoff = event.type === 'assistant/message' && state.openerBatch === 'bare-handoff'
        if (event.type === 'assistant/message') delete state.openerBatch
        if (!Number.isSafeInteger(data.turn) || !Number.isSafeInteger(data.step)) break
        const provider = data.message?.source?.provider ?? state.provider
        if (isAcp(provider)) {
          const content = data.message?.content
          if (bareHandoff && state.acp?.turn !== data.turn && Array.isArray(content) && content.length === 1
            && content[0]?.type === 'text' && content[0].text === HANDOFF_ACK) {
            // Omni answered locally. The next real step opens its own ACP prompt.
            state.prompt = { open: true }
            break
          }
          const acp = acpAt(data.turn, data.step, time)
          Object.assign(acp, { provider, model: data.message?.source?.model ?? state.model, seq: event.seq ?? acp.seq })
          if (event.type === 'assistant/message') acp.outcome = data.interrupted ? 'interrupted' : 'message'
          else acp.outcome ??= 'attempt'
          // A settlement is no sign a prompt reached the agent (a step can stop, or fail, before
          // one is sent): only the prompt's own record puts it in the turn. acp-dsh writes one for
          // each prompt the agent got, with no counts when it reported none.
          // A step that ends with no mirrored tool call ends its prompt, record or not: the next
          // step (or a retry) sends a new one.
          if (!(content ?? []).some(block => block?.type === 'tool-call')) state.prompt = { open: true }
          for (const row of acpRows(acp)) rows.set(row.key, row)
          break
        }
        // A step DSH ran itself (not an ACP agent) sent no ACP prompt: the next ACP step sends one.
        if (state.prompt !== undefined) state.prompt = { open: true }
        const usage = (event.type === 'assistant/message' ? data.usage : undefined) ?? usageChunk(data.stream)
        const attempt = state.retry?.turn === data.turn && state.retry.step === data.step ? state.retry.count : 0
        const key = `${data.turn}:${data.step}:${attempt}`
        rows.set(key, replaceSample(rows.get(key), {
          key, usageReported: usage !== undefined && usage !== null, turn: data.turn, step: data.step, retryOrdinal: attempt, sourceSeq: event.seq ?? null,
          time: Number.isFinite(event.time) ? event.time : 0, provider: data.message?.source?.provider ?? state.provider, model: data.message?.source?.model ?? state.model,
          provenance: provenanceOf(replayResponse(data)),
          outcome: event.type === 'assistant/attempt' ? 'attempt' : data.interrupted ? 'interrupted' : 'message',
          ...normalizeUsage(usage, replayResponse(data)),
        }))
        break
      }
      default:
        break
    }
  }
  return { rows: [...rows.values()], state, reset }
}

// One aggregate per Session, model, use, and quarter hour. A call with no token count is
// left out, except an ACP turn's: it counts as a call whose tokens are not reported.
function addTo(groups, row) {
  const slot = Math.floor(row.time / SLOT_MS)
  const id = `${row.session}\n${row.provider}\n${row.model}\n${row.kind}\n${slot}`
  const group = groups.get(id) ?? { session: row.session, provider: row.provider, model: row.model, kind: row.kind, slot, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0, unreported: 0, parts: 0 }
  const unreported = [row.input, row.output, row.cacheRead, row.cacheWrite].every(value => value === null)
  const part = row.provenance === ACP_PART_PROVENANCE
  if (unreported && row.provenance !== ACP_PROVENANCE && !part) return
  if (unreported) group.unreported += part ? 1 : row.calls ?? 1
  if (part) group.parts += 1
  group.input += count(row.input)
  group.cacheRead += count(row.cacheRead)
  group.cacheWrite += count(row.cacheWrite)
  group.output += count(row.output)
  // A part row is a prompt of a turn whose one attempt is on another row.
  group.calls += part ? 0 : row.calls ?? 1
  groups.set(id, group)
}

// A Session's seal, as the marks keep it. `seal` is undefined while the Session can
// still grow; `{ended: true, listed: null, revision}` for an ended part; `{listed, revision}`
// for a cold Session, keyed by its persisted file revision and/or cached projection watermark.
const sealFields = seal => ({ sealed: seal !== undefined, listed: seal?.listed ?? null, revision: seal?.revision ?? null })

function sealChanged(mark, seal) {
  const next = sealFields(seal)
  return mark.sealed !== next.sealed || mark.listed !== next.listed || mark.revision !== next.revision
}

// Classifies whether a cached mark lets a scan skip reading this Session's log:
// - 'hit': unchanged and mark already matches seal.
// - 'backfill': unchanged via legacy cold watermark; persist the disk revision without reading the log.
// - 'miss': must inspect the Session.
function cacheState(mark, asOfSeq, seal) {
  if (mark === undefined || mark.fold?.ledger !== LEDGER_VERSION) return 'miss'
  if (seal !== undefined) {
    if (!mark.sealed) return 'miss'
    if (seal.ended === true && mark.listed === null) {
      if (seal.revision !== null) {
        if (mark.revision !== null) return mark.revision === seal.revision ? 'hit' : 'miss'
        return 'miss'
      }
      return 'hit'
    }
    if (seal.revision !== null) {
      if (mark.revision !== null) return mark.revision === seal.revision ? 'hit' : 'miss'
      if (seal.listed !== null && mark.listed === seal.listed) return 'backfill'
      return 'miss'
    }
    if (seal.listed !== null && mark.listed === seal.listed) return 'hit'
    return 'miss'
  }
  if (!mark.sealed && Number.isSafeInteger(asOfSeq) && asOfSeq === mark.through) return 'hit'
  return 'miss'
}

function memoryLedger() {
  const calls = new Map()
  const marks = new Map()
  const owners = new Map()
  const kinds = new Map()
  return {
    durable: false,
    mark: session => marks.get(session),
    marks: () => new Map(marks),
    deleteMark: session => { marks.delete(session) },
    pruneMarks(sessions) {
      for (const session of sessions) marks.delete(session)
    },
    backfillMarks(entries) {
      for (const [session, mark] of entries) marks.set(session, mark)
    },
    // One process holds this ledger, so the mark it read is always the one it replaces.
    commit(session, { rows, reset, mark }) {
      if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
      for (const row of rows) calls.set(row.key, replaceSample(calls.get(row.key), row))
      marks.set(session, mark)
      return true
    },
    commitBatch(entries) {
      for (const { session, rows, reset, mark } of entries) {
        if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
        for (const row of rows) calls.set(row.key, replaceSample(calls.get(row.key), row))
        marks.set(session, mark)
      }
      return []
    },
    add: row => calls.set(row.key, { ...replaceSample(calls.get(row.key), row), live: true }),
    owners: () => new Map(owners),
    setOwner: (session, owner) => owners.set(session, owner),
    kinds: () => new Map(kinds),
    setKind: (session, kind) => kinds.set(session, kind),
    journal(session, owner, kind) {
      if (owner) owners.set(session, owner)
      if (kind) kinds.set(session, kind)
    },
    stats: (options, signal) => buildUsageStatsIterated(() => calls.values(), options, signal),
    groups() {
      const groups = new Map()
      for (const row of calls.values()) addTo(groups, row)
      return [...groups.values()]
    },
    close() {},
  }
}

// At most 1 + kind-count + provider-count rows cross the SQLite boundary per
// scope. Native SQL visits only authorized Sessions; no raw history .all() exists.
function sqliteStats(db, options) {
  const { botId, sessionId, owners } = options
  const sessions = JSON.stringify([...owners].filter(([, owner]) => owner.owner === botId).map(([id]) => id))
  // Only unsaved attempts are serialized, never historical rows. Overlay by key
  // so a temporary write failure neither omits nor double-counts a replacement.
  const pending = new Map()
  for (const row of options.pending ?? []) if (owners.get(row.session)?.owner === botId) pending.set(row.key, replaceSample(pending.get(row.key), row))
  const pendingFields = ['key', 'session', 'provider', 'kind', 'requestId', 'turnId', 'retryOrdinal', 'usageReported', 'input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'cacheSemantics']
  const pendingValue = (field, stored) => `CASE WHEN p.usageReported = 0 AND d.key IS NOT NULL THEN d.${stored} ELSE p.${field} END`
  const getLatest = db.prepare(`SELECT d.request_id AS requestId, d.turn_id AS turnId FROM usage_details d
    JOIN calls c ON c.key = d.key WHERE d.session_id = ? AND d.source_seq IS NOT NULL
    AND d.request_id IS NOT NULL AND d.turn_id IS NOT NULL AND c.kind = 'turn'
    ORDER BY d.source_seq DESC LIMIT 1`)
  const strictSum = field => `CASE WHEN COUNT(${field}) = COUNT(*) AND TOTAL(${field}) <= 9007199254740991 THEN CAST(TOTAL(${field}) AS INTEGER) ELSE NULL END`
  const aggregates = `${['input', 'output', 'cacheRead', 'cacheWrite'].map(field => `${strictSum(field)} AS ${field}`).join(', ')},
    COALESCE(SUM(provenance IS NOT '${ACP_PART_PROVENANCE}'), 0) AS attempts, CASE WHEN COUNT(NULLIF(requestId, '')) = COUNT(*) THEN COUNT(DISTINCT requestId) ELSE NULL END AS calls,
    CASE WHEN COUNT(retryOrdinal) = COUNT(*) THEN COALESCE(SUM(retryOrdinal > 0), 0) ELSE NULL END AS retries,
    CASE WHEN COUNT(cacheSemantics) = COUNT(*) AND COUNT(DISTINCT cacheSemantics) = 1 THEN MIN(cacheSemantics) ELSE NULL END AS semantics,
    ${strictSum('prompt')} AS prompt`
  const known = (legacy, detail) => `CASE WHEN d.key IS NULL THEN CASE WHEN c.${legacy} > 0 THEN c.${legacy} ELSE NULL END ELSE d.${detail} END`
  const prompt = 'COALESCE(totalTokens - output, input + cacheRead + cacheWrite)'
  const query = (id, filter = '', params = {}) => scopeFromAggregates(id, db.prepare(`
    WITH pending AS MATERIALIZED (SELECT ${pendingFields.map(field => `json_extract(value, '$.${field}') AS ${field}`).join(', ')} FROM json_each(:pending)),
    samples AS NOT MATERIALIZED (
      SELECT c.provider, CASE WHEN c.kind = 'turn' THEN COALESCE(k.kind, 'chat') ELSE c.kind END AS kind,
      d.request_id AS requestId, d.retry_ordinal AS retryOrdinal, d.cache_semantics AS cacheSemantics, d.total_tokens AS totalTokens,
      d.provenance AS provenance, ${known('input', 'input')} AS input, ${known('output', 'output')} AS output,
      ${known('cache_read', 'cache_read')} AS cacheRead, ${known('cache_write', 'cache_write')} AS cacheWrite
      FROM calls c LEFT JOIN usage_details d ON c.key = d.key LEFT JOIN kinds k ON k.session = c.session
      WHERE c.session IN (SELECT value FROM json_each(:sessions)) AND c.key NOT IN (SELECT key FROM pending) ${filter}
      UNION ALL
      SELECT CASE WHEN p.usageReported = 0 AND d.key IS NOT NULL THEN c.provider ELSE p.provider END,
      CASE WHEN p.kind = 'turn' THEN COALESCE(k.kind, 'chat') ELSE p.kind END,
      p.requestId, p.retryOrdinal, ${pendingValue('cacheSemantics', 'cache_semantics')}, ${pendingValue('totalTokens', 'total_tokens')},
      NULL, ${pendingValue('input', 'input')}, ${pendingValue('output', 'output')}, ${pendingValue('cacheRead', 'cache_read')}, ${pendingValue('cacheWrite', 'cache_write')}
      FROM pending p LEFT JOIN usage_details d ON d.key = p.key LEFT JOIN calls c ON c.key = p.key LEFT JOIN kinds k ON k.session = p.session
      WHERE p.session IN (SELECT value FROM json_each(:sessions)) ${filter.replaceAll('c.session', 'p.session').replaceAll('d.session_id', 'p.session').replaceAll('d.request_id', 'p.requestId').replaceAll('d.turn_id', 'p.turnId')}
    ), normalized AS NOT MATERIALIZED (
      SELECT *, CASE WHEN cacheRead IS NOT NULL AND input IS NOT NULL AND output IS NOT NULL
      AND ${prompt} BETWEEN 0 AND 9007199254740991 AND ${prompt} >= input + cacheRead
      AND (cacheWrite IS NULL OR ${prompt} = input + cacheRead + cacheWrite) THEN ${prompt} ELSE NULL END AS prompt FROM samples
    )
    SELECT 'allIn' AS dimension, '' AS name, ${aggregates} FROM normalized
    UNION ALL SELECT 'kind' AS dimension, kind AS name, ${aggregates} FROM normalized GROUP BY kind
    UNION ALL SELECT 'provider' AS dimension, provider AS name, ${aggregates} FROM normalized GROUP BY provider
    `).all({ sessions, pending: JSON.stringify([...pending.values()]), ...params }))
  // Keep all four scopes on one SQLite read snapshot even with another writer.
  db.exec('BEGIN')
  try {
    const latest = getLatest.get(sessionId)
    const scopes = {
      bot: query(botId), session: query(sessionId, 'AND c.session = :selected', { selected: sessionId }),
      lastRequest: latest ? query(latest.requestId, 'AND d.session_id = :selected AND d.request_id = :request', { selected: sessionId, request: latest.requestId }) : null,
      lastTurn: latest ? query(latest.turnId, 'AND d.session_id = :selected AND d.turn_id = :turn', { selected: sessionId, turn: latest.turnId }) : null,
    }
    db.exec('COMMIT')
    return usageStatsResult(options, scopes)
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function sqliteLedger(DatabaseSync, path) {
  const db = new DatabaseSync(path)
  try {
    // Desktop and Web may share one DSH home; the other writer holds the lock
    // briefly, and the timeout must be armed before the WAL pragma can block.
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    // Schema upgrades are additive. In particular, old live auxiliary rows cannot
    // be reconstructed from Session history and must never be rebuilt or erased.
    // Both prior products used version 3 with different columns. Upgrade by shape,
    // under one write lock, preserving live rows and Automagik's usage_details.
    db.exec('BEGIN IMMEDIATE')
    try {
      const version = db.prepare('PRAGMA user_version').get().user_version
      if (version > LEDGER_VERSION) throw new Error(`unsupported usage ledger version ${version}`)
      db.exec(`
        CREATE TABLE IF NOT EXISTS calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS calls_session ON calls (session);
        CREATE TABLE IF NOT EXISTS marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL, listed INTEGER, revision TEXT);
        CREATE TABLE IF NOT EXISTS owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS usage_details (key TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_id TEXT, turn_id TEXT, attempt_id TEXT, turn INTEGER, step INTEGER, retry_ordinal INTEGER, source_seq INTEGER, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, total_tokens INTEGER, provenance TEXT NOT NULL, cache_semantics TEXT, outcome TEXT);
        CREATE INDEX IF NOT EXISTS usage_request ON usage_details (session_id, request_id);
        CREATE INDEX IF NOT EXISTS usage_turn ON usage_details (session_id, turn_id);
        CREATE INDEX IF NOT EXISTS usage_latest ON usage_details (session_id, source_seq DESC) WHERE source_seq IS NOT NULL;`)
      const markCols = db.prepare('PRAGMA table_info(marks)').all().map(column => column.name)
      if (!markCols.includes('listed')) db.exec('ALTER TABLE marks ADD COLUMN listed INTEGER')
      if (!markCols.includes('revision')) db.exec('ALTER TABLE marks ADD COLUMN revision TEXT')
      // Replay enriches durable logged rows; all auxiliary rows and old amounts
      // remain intact. Unreadable history keeps legacy-unknown metadata.
      if (version < LEDGER_VERSION) db.exec("UPDATE marks SET through = -1, fold = '{}', sealed = 0")
      db.exec(`PRAGMA user_version = ${LEDGER_VERSION}`)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    const put = db.prepare('INSERT OR REPLACE INTO calls (key, session, time, provider, model, kind, live, input, cache_read, cache_write, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const dropLogged = db.prepare('DELETE FROM calls WHERE session = ? AND live = 0')
    const getMark = db.prepare('SELECT through, fold, sealed, listed, revision FROM marks WHERE session = ?')
    const allMarks = db.prepare('SELECT session, through, fold, sealed, listed, revision FROM marks')
    const setMark = db.prepare('INSERT OR REPLACE INTO marks (session, through, fold, sealed, listed, revision) VALUES (?, ?, ?, ?, ?, ?)')
    const delMark = db.prepare('DELETE FROM marks WHERE session = ?')
    const allOwners = db.prepare('SELECT session, owner, name FROM owners')
    const putOwner = db.prepare('INSERT OR REPLACE INTO owners (session, owner, name) VALUES (?, ?, ?)')
    const allKinds = db.prepare('SELECT session, kind FROM kinds')
    const putKind = db.prepare('INSERT OR REPLACE INTO kinds (session, kind) VALUES (?, ?)')
    const putDetail = db.prepare('INSERT OR REPLACE INTO usage_details (key, session_id, request_id, turn_id, attempt_id, turn, step, retry_ordinal, source_seq, input, output, cache_read, cache_write, total_tokens, provenance, cache_semantics, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const dropDetails = db.prepare('DELETE FROM usage_details WHERE key IN (SELECT key FROM calls WHERE session = ? AND live = 0)')
    // As addTo: a call with no token count is left out unless it is an ACP turn or prompt, counted as unreported.
    const groupsOf = db.prepare(`SELECT c.session, c.provider, c.model, c.kind, c.time / ${SLOT_MS} AS slot, SUM(c.input) AS input, SUM(c.cache_read) AS cacheRead, SUM(c.cache_write) AS cacheWrite, SUM(c.output) AS output, COALESCE(SUM(d.provenance IS NOT ?1), 0) AS calls,
      SUM(d.key IS NOT NULL AND d.input IS NULL AND d.output IS NULL AND d.cache_read IS NULL AND d.cache_write IS NULL) AS unreported,
      COALESCE(SUM(d.provenance IS ?1), 0) AS parts
      FROM calls c LEFT JOIN usage_details d ON c.key = d.key
      WHERE d.key IS NULL OR d.input IS NOT NULL OR d.output IS NOT NULL OR d.cache_read IS NOT NULL OR d.cache_write IS NOT NULL OR d.provenance = ?2 OR d.provenance = ?1
      GROUP BY c.session, c.provider, c.model, c.kind, slot`)
    const previousSample = db.prepare('SELECT d.input, d.output, d.cache_read AS cacheRead, d.cache_write AS cacheWrite, d.total_tokens AS totalTokens, d.provenance, d.cache_semantics AS cacheSemantics, c.provider, c.model FROM usage_details d JOIN calls c ON c.key = d.key WHERE d.key = ?')
    const insert = (row, live) => {
      if (row.usageReported === false) row = replaceSample(previousSample.get(row.key), row)
      put.run(row.key, row.session, row.time, row.provider, row.model, row.kind, live ? 1 : 0, count(row.input), count(row.cacheRead), count(row.cacheWrite), count(row.output))
      putDetail.run(row.key, row.session, row.requestId ?? null, row.turnId ?? null, row.attemptId ?? null, row.turn ?? null, row.step ?? null, row.retryOrdinal ?? null, row.sourceSeq ?? null, row.input, row.output, row.cacheRead, row.cacheWrite, row.totalTokens ?? null, row.provenance ?? 'unknown', row.cacheSemantics ?? null, row.outcome ?? null)
    }
    const decodeMark = row => ({ through: row.through, fold: JSON.parse(row.fold), sealed: row.sealed === 1, listed: row.listed ?? null, revision: row.revision ?? null })
    const matchesExpected = (session, expected) => {
      const current = getMark.get(session)
      return current === undefined ? expected === undefined
        : expected !== undefined && current.through === expected.through && current.fold === JSON.stringify(expected.fold)
    }
    return {
      durable: true,
      mark(session) {
        const row = getMark.get(session)
        return row === undefined ? undefined : decodeMark(row)
      },
      marks: () => new Map(allMarks.all().map(row => [row.session, decodeMark(row)])),
      deleteMark: session => { delMark.run(session) },
      pruneMarks(sessions) {
        if (sessions.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const session of sessions) delMark.run(session)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      },
      backfillMarks(entries) {
        if (entries.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const [session, mark] of entries) {
            setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      },
      // Another host on this file (a desktop beside a web host, or an older version through an
      // upgrade) may commit while a scan reads pages: the write lock is taken first, and the
      // commit applies only when the mark is still the one the scan read (`expected`, from
      // mark()); otherwise nothing is written and false says so, and the next scan starts over.
      commit(session, { rows, reset, mark, expected }) {
        db.exec('BEGIN IMMEDIATE')
        try {
          if (!matchesExpected(session, expected)) {
            db.exec('ROLLBACK')
            return false
          }
          if (reset) {
            dropDetails.run(session)
            dropLogged.run(session)
          }
          for (const row of rows) insert(row, false)
          setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          db.exec('COMMIT')
          return true
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      },
      commitBatch(entries) {
        if (entries.length === 0) return []
        db.exec('BEGIN IMMEDIATE')
        const conflicted = []
        try {
          for (const { session, rows, reset, mark, expected } of entries) {
            if (!matchesExpected(session, expected)) {
              conflicted.push(session)
              continue
            }
            if (reset) {
              dropDetails.run(session)
              dropLogged.run(session)
            }
            for (const row of rows) insert(row, false)
            setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          }
          db.exec('COMMIT')
          return conflicted
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      },
      add(row) {
        db.exec('BEGIN')
        try {
          insert(row, true)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
      owners: () => new Map(allOwners.all().map(row => [row.session, { owner: row.owner, name: row.name }])),
      setOwner: (session, owner) => putOwner.run(session, owner.owner, owner.name),
      kinds: () => new Map(allKinds.all().map(row => [row.session, row.kind])),
      setKind: (session, kind) => putKind.run(session, kind),
      journal(session, owner, kind) {
        db.exec('BEGIN')
        try {
          if (owner) putOwner.run(session, owner.owner, owner.name)
          if (kind) putKind.run(session, kind)
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
      stats: options => sqliteStats(db, options),
      groups: () => groupsOf.all(ACP_PART_PROVENANCE, ACP_PROVENANCE).map(row => ({ ...row, slot: Number(row.slot) })),
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

// Every hour bucket in one time zone, as `YYYY-MM-DD HH`.
export function hourKeys(timeZone) {
  let format
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  } catch {
    format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  }
  const cache = new Map()
  return (time) => {
    const slot = Math.floor(time / SLOT_MS)
    let key = cache.get(slot)
    if (key === undefined) {
      const part = Object.fromEntries(format.formatToParts(new Date(slot * SLOT_MS)).map(({ type, value }) => [type, value]))
      key = `${part.year}-${part.month}-${part.day} ${part.hour}`
      cache.set(slot, key)
    }
    return key
  }
}

const yieldToEventLoop = () => new Promise((resolve) => {
  if (typeof setImmediate === 'function') setImmediate(resolve)
  else setTimeout(resolve, 0)
})

async function eachLimited(items, limit, work, sliceMs = SCAN_SLICE_MS) {
  let next = 0
  let sliceStart = performance.now()
  const lane = async () => {
    for (;;) {
      if (next >= items.length) return
      if (performance.now() - sliceStart >= sliceMs) {
        await yieldToEventLoop()
        sliceStart = performance.now()
      }
      if (next >= items.length) return
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export function install(rt) {
  const { ctx, home, state } = rt
  const path = join(home, 'usage.sqlite')

  let ledger
  let opening
  // Metered calls that finish before the ledger opens.
  const early = []
  let writeFailed = false
  function flushPending(book) {
    while (early.length > 0) {
      try {
        book.add(early[0])
        early.shift()
      } catch (error) {
        writeFailed = true
        rt.warn('ds-bot: usage could not record a call: %s', error)
        return book
      }
    }
    writeFailed = false
    return book
  }
  function openLedger() {
    if (ledger !== undefined) return Promise.resolve(flushPending(ledger))
    const job = opening ??= (async () => {
      let DatabaseSync
      try {
        ({ DatabaseSync } = await import('node:sqlite'))
        await mkdir(home, { recursive: true })
      } catch (error) {
        rt.warn('omni-ui: usage is kept in memory only: %s', error)
        return memoryLedger()
      }
      try {
        return sqliteLedger(DatabaseSync, path)
      } catch (error) {
        // Even damage may leave irreplaceable auxiliary history recoverable.
        // Never delete a ledger as a side effect of opening a statistics view.
        rt.warn('ds-bot: usage is kept in memory only: %s', error)
        return memoryLedger()
      }
    })().then((opened) => {
      // The plugin may have been disposed while the file opened.
      if (opening !== job) {
        opened.close()
        return memoryLedger()
      }
      return ledger = flushPending(opened)
    })
    return job
  }
  ctx.effect(() => () => {
    ledger?.close()
    ledger = undefined
    opening = undefined
  }, 'omni-ui: usage ledger')

  // Who each Session's calls belong to, from the team as it is now. Sessions forked or
  // spawned under one belong to the same owner, and a parent the team has lost
  // (a deleted Bot) still passes its journaled owner down the chain.
  function liveOwners(listed, stored) {
    const owners = new Map()
    const botOwner = bot => ({ owner: bot.id, name: bot.name })
    for (const bot of Object.values(state.bots ?? {})) {
      for (const sessionId of [bot.id, rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId)]) owners.set(sessionId, botOwner(bot))
    }
    for (const room of Object.values(state.rooms ?? {})) {
      for (const sessionId of [rt.sessionOfRoom(room), ...(room.parts ?? []).map(segment => segment.sessionId)].filter(Boolean)) owners.set(sessionId, { owner: `room:${room.id}`, name: room.name })
      const memberOwner = botId => ({ owner: botId, name: rt.botOf(botId)?.name ?? '' })
      for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) owners.set(sessionId, memberOwner(botId))
      for (const [botId, segments] of Object.entries(room.segments ?? {})) {
        for (const segment of segments) owners.set(segment.sessionId, memberOwner(botId))
      }
    }
    // The DSH Agent is part of the team: its Sessions count beside the Bots, not
    // with the other sessions.
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sessionId of agent.sessions ?? []) owners.set(sessionId, { owner: `agent:${agent.id}`, name: agent.name })
    }
    for (const [sessionId, task] of Object.entries(state.tasks ?? {})) {
      const bot = rt.botOf(task.from)
      if (bot) owners.set(sessionId, botOwner(bot))
    }
    const parents = new Map((listed ?? []).filter(item => item.parentSessionId).map(item => [item.sessionId, item.parentSessionId]))
    for (const sessionId of parents.keys()) {
      let root = sessionId
      for (let depth = 0; parents.has(root) && depth < 32; depth += 1) root = parents.get(root)
      if (owners.has(sessionId)) continue
      const found = owners.get(root) ?? stored?.get(root)
      if (found !== undefined) owners.set(sessionId, found)
    }
    return owners
  }

  let listed = []
  let scanning
  let scannedAt = 0

  // Sessions that speak inside a group chat, from the rooms as they are now.
  const inGroup = () => new Set(Object.values(state.rooms ?? {}).flatMap(room => [
    ...Object.values(room.sessions ?? {}),
    ...Object.values(room.segments ?? {}).flat().map(segment => segment.sessionId),
  ]))

  // DSH reads a subagent Session only through its parent's address; the parent
  // need not exist any more. One with no parent on record cannot be read.
  const addressOf = item => (item.origin !== 'subagent'
    ? { kind: 'session', sessionId: item.sessionId }
    : item.parentSessionId === undefined
      ? undefined
      : { kind: 'subagent', parentSessionId: item.parentSessionId, childSessionId: item.sessionId, mode: 'unknown' })
  // Sessions that already failed to read, so each one warns once, not every scan.
  const unreadable = new Set()
  const unresolved = new Set()
  const corruptRevisions = new Map()
  let listingFailed = true
  let scanFailed = false
  const optionalService = name => serviceOf(ctx, name)
  const scanParallel = Math.max(1, Number.isSafeInteger(rt.config?.usageScanParallel) && rt.config.usageScanParallel > 0 ? rt.config.usageScanParallel : DEFAULT_SCAN_PARALLEL)
  const scanTimeoutMs = Number.isSafeInteger(rt.config?.usageScanTimeoutMs) && rt.config.usageScanTimeoutMs > 0 ? rt.config.usageScanTimeoutMs : SCAN_TIMEOUT_MS
  const scanSliceMs = Number.isSafeInteger(rt.config?.usageScanSliceMs) && rt.config.usageScanSliceMs > 0 ? rt.config.usageScanSliceMs : SCAN_SLICE_MS
  const viewWaitMs = Number.isSafeInteger(rt.config?.usageViewWaitMs) && rt.config.usageViewWaitMs >= 0 ? rt.config.usageViewWaitMs : VIEW_WAIT_MS
  const rescanAfterMs = Number.isSafeInteger(rt.config?.usageRescanAfterMs) && rt.config.usageRescanAfterMs >= 0 ? rt.config.usageRescanAfterMs : RESCAN_AFTER_MS

  async function scanSession(ledger, address, asOfSeq, seal, signal, cachedMark, enqueue) {
    const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
    // Each mark names the ledger version whose fold wrote it. A host of an older version still
    // open on this file (a desktop beside a web host, through an upgrade) moves marks this fold
    // cannot resume from: its Session is read again from its start, and its rows rebuilt.
    const stored = cachedMark ?? ledger.mark(sessionId)
    const mark = stored?.fold?.ledger === LEDGER_VERSION ? stored : undefined
    if (cacheState(mark, asOfSeq, seal) === 'hit') return true
    const write = (payload) => {
      if (enqueue) {
        enqueue({ session: sessionId, ...payload, expected: stored })
        return true
      }
      return ledger.commit(sessionId, { ...payload, expected: stored })
    }
    let through = asOfSeq
    if (through === undefined) {
      const projections = await ctx.sessionController.projections({ sessionId }, signal)
      if (projections === null || projections === undefined) return false
      through = projections.asOfSeq
    }
    const from = mark?.through ?? -1
    if (!Number.isSafeInteger(through) || through < from) return false
    if (through === from) {
      // Nothing new to read: a warm Session's seal is cleared, and a cold one is sealed again at its watermark/revision.
      if (mark !== undefined && (seal !== undefined || mark.sealed || sealChanged(mark, seal))) {
        return write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      }
      return true
    }
    const events = []
    let beforeSeq
    for (let reached = false; !reached;) {
      const page = await ctx.sessionController.page({
        address,
        throughSeq: through,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: PAGE_MESSAGES,
      }, AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)]))
      const got = page.records.map(record => record.event)
      for (let index = got.length - 1; index >= 0; index -= 1) {
        if (got[index].seq <= from) {
          reached = true
          break
        }
        events.push(got[index])
      }
      if (!page.hasMore || got.length === 0) break
      if (beforeSeq !== undefined && got[0].seq >= beforeSeq) throw new Error(`the history of ${sessionId} did not advance`)
      beforeSeq = got[0].seq
    }
    events.reverse()
    if (events.length !== through - from || events.some((event, index) => event.seq !== from + index + 1)) throw new Error(`the history of ${sessionId} came back with a gap`)
    const fold = foldCalls(events, mark?.fold)
    // A log read from its start rebuilds every logged row, so the rows an earlier fold kept
    // (an ACP turn's steps, before #2229) go in the same commit. Live rows always stay.
    return write({
      rows: fold.rows.map(row => ({
        ...row, key: `${sessionId}#${row.key}`, session: sessionId, kind: 'turn',
        requestId: identity('request', sessionId, row.turn, row.step),
        turnId: identity('turn', sessionId, row.turn),
        attemptId: identity('attempt', sessionId, row.turn, row.step, row.retryOrdinal, ...(row.provenance === ACP_PART_PROVENANCE ? [row.promptId] : [])),
      })),
      reset: fold.reset || from === -1,
      mark: { through, fold: { ...fold.state, ledger: LEDGER_VERSION }, ...sealFields(seal) },
    })
  }

  // Catches every known Session up to its log. Unchanged cold Sessions are skipped in O(1)
  // via persisted file revisions (from sessionPersistence) or cached projection watermarks,
  // and scans yield cooperatively so startup and interactive RPCs are never blocked.
  function scan() {
    if (scanning !== undefined) return scanning
    if (Date.now() - scannedAt < rescanAfterMs) return Promise.resolve()
    const job = (async () => {
      const ledger = await openLedger()
      await rt.load()
      const signal = AbortSignal.timeout(scanTimeoutMs)
      const persistence = optionalService('sessionPersistence')
      const liveSessions = optionalService('sessions')
      const projectionCache = optionalService('sessionProjectionCache')
      const projectionRegistry = optionalService('sessionProjections')
      let persistedSnapshots = []
      let persistenceSucceeded = false
      const canListDirectly = typeof persistence?.list === 'function' && typeof liveSessions?.list === 'function'
      if (canListDirectly) {
        try {
          const snaps = await persistence.list({ signal })
          persistedSnapshots = Array.isArray(snaps) ? snaps : []
          persistenceSucceeded = true
          let summaryKeys
          try {
            summaryKeys = typeof projectionRegistry?.summaryKeys === 'function' ? projectionRegistry.summaryKeys() : undefined
          } catch { /* optional */ }
          const byId = new Map()
          for (const snap of persistedSnapshots) {
            const header = snap?.header
            const id = header?.id
            if (typeof id !== 'string' || id === '') continue
            let cached
            if (typeof projectionCache?.cachedSnapshot === 'function') {
              try { cached = projectionCache.cachedSnapshot(header, summaryKeys) } catch { /* ignore */ }
            }
            const metadata = cached?.values?.sessionListMetadata
            const hasCached = cached !== undefined && Number.isSafeInteger(cached.asOfSeq) && Object.keys(cached.values ?? {}).length > 0
            byId.set(id, {
              sessionId: id,
              updatedAt: Math.max(header.createdAt ?? 0, metadata?.lastPromptAt ?? 0),
              agentAvailable: false,
              running: false,
              blank: metadata?.blank ?? false,
              ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
              ...(header.origin === undefined ? {} : { origin: header.origin }),
              ...(hasCached ? { projections: { kind: 'cached', asOfSeq: cached.asOfSeq, values: cached.values } } : {}),
            })
          }
          for (const session of liveSessions.list() ?? []) {
            const id = session?.id
            if (typeof id !== 'string' || id === '') continue
            const header = session.header
            const asOfSeq = Number.isSafeInteger(session.seq) ? session.seq - 1 : undefined
            const prev = byId.get(id)
            byId.set(id, {
              sessionId: id,
              updatedAt: Math.max(header?.createdAt ?? 0, prev?.updatedAt ?? 0),
              agentAvailable: true,
              running: false,
              blank: false,
              ...(header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
              ...(header?.origin === undefined ? {} : { origin: header.origin }),
              ...(asOfSeq !== undefined ? { projections: { kind: 'sequenced', asOfSeq, values: {} } } : {}),
            })
          }
          listed = [...byId.values()]
          listingFailed = false
        } catch (error) {
          try {
            listed = (await ctx.sessionController.list({}, signal)).items ?? []
            listingFailed = false
          } catch (listError) {
            listingFailed = true
            rt.warn('ds-bot: usage could not list the Sessions: %s', listError ?? error)
          }
        }
      } else {
        const listTask = typeof ctx.sessionController?.list === 'function'
          ? ctx.sessionController.list({}, signal).then((result) => {
              listed = result?.items ?? []
              listingFailed = false
            }, (error) => {
              listingFailed = true
              rt.warn('ds-bot: usage could not list the Sessions: %s', error)
            })
          : Promise.resolve()
        const persistenceTask = typeof persistence?.list === 'function'
          ? persistence.list({ signal }).then((snaps) => {
              persistedSnapshots = Array.isArray(snaps) ? snaps : []
              persistenceSucceeded = true
            }, () => {})
          : Promise.resolve()
        await Promise.all([listTask, persistenceTask])
      }

      const persistedRevisions = new Map()
      const persistedIds = new Set()
      for (const snap of persistedSnapshots) {
        const id = snap?.header?.id
        if (typeof id !== 'string' || id === '') continue
        persistedIds.add(id)
        if (typeof snap.revision === 'string' && snap.revision !== '') persistedRevisions.set(id, snap.revision)
      }

      const stored = ledger.owners()
      const owners = liveOwners(listed, stored)
      for (const [sessionId, owner] of owners) {
        const before = stored.get(sessionId)
        if (owner.name !== '' && (before?.owner !== owner.owner || before?.name !== owner.name)) ledger.setOwner(sessionId, owner)
      }
      // Group membership vanishes with the room, but a call that happened in a
      // group chat must stay one, so the kind is remembered like the owner is.
      const storedKinds = ledger.kinds()
      const observedKinds = new Map([...inGroup()].map(id => [id, 'group']))
      for (const item of listed) if (item.origin === 'subagent') observedKinds.set(item.sessionId, 'child')
      for (const sessionId of Object.keys(state.tasks ?? {})) observedKinds.set(sessionId, 'task')
      for (const [sessionId, kind] of observedKinds) if (storedKinds.get(sessionId) !== kind) ledger.setKind(sessionId, kind)
      const ended = new Set()
      const longAgo = Date.now() - SEAL_AFTER_MS
      for (const bot of Object.values(state.bots)) for (const segment of bot.segments ?? []) if (segment.endedAt < longAgo) ended.add(segment.sessionId)
      for (const room of Object.values(state.rooms ?? {})) {
        for (const segments of Object.values(room.segments ?? {})) for (const segment of segments) if (segment.endedAt < longAgo) ended.add(segment.sessionId)
      }
      const isLive = (item, sessionId) => item?.agentAvailable === true
        || item?.running === true
        || liveSessions?.get?.(sessionId) !== undefined
      const listedCursor = item => (item?.projections?.kind === 'sequenced' && Number.isSafeInteger(item.projections.asOfSeq) ? item.projections.asOfSeq : undefined)
      const coldWatermark = (item, sessionId) => (!isLive(item, sessionId)
        && item?.projections?.kind === 'cached'
        && Number.isSafeInteger(item.projections.asOfSeq)
        ? item.projections.asOfSeq
        : null)
      const sealOf = (sessionId, item) => {
        if (isLive(item, sessionId)) return undefined
        const revision = persistedRevisions.get(sessionId) ?? null
        if (ended.has(sessionId)) return { ended: true, listed: null, revision }
        const listedSeq = item ? coldWatermark(item, sessionId) : null
        return revision !== null || listedSeq !== null ? { listed: listedSeq, revision } : undefined
      }

      const itemById = new Map()
      const targetOrder = []
      const targetSet = new Set()
      const sortedItems = [...listed].sort((left, right) => (right?.updatedAt ?? 0) - (left?.updatedAt ?? 0))
      const liveTargets = []
      const coldTargets = []
      for (const item of sortedItems) {
        if (!item?.sessionId || item.blank === true) continue
        itemById.set(item.sessionId, item)
        if (targetSet.has(item.sessionId)) continue
        targetSet.add(item.sessionId)
        if (isLive(item, item.sessionId)) liveTargets.push(item.sessionId)
        else coldTargets.push(item.sessionId)
      }
      targetOrder.push(...liveTargets, ...coldTargets)
      for (const sessionId of new Set([...stored.keys(), ...owners.keys()])) {
        if (targetSet.has(sessionId)) continue
        targetSet.add(sessionId)
        targetOrder.push(sessionId)
      }

      const existingMarks = ledger.marks()
      if (!signal.aborted && !listingFailed && (typeof persistence?.list !== 'function' || persistenceSucceeded)) {
        const staleMarks = []
        for (const sessionId of existingMarks.keys()) {
          if (targetSet.has(sessionId)) continue
          if (persistenceSucceeded && persistedIds.has(sessionId)) continue
          if (liveSessions?.get?.(sessionId) !== undefined) continue
          staleMarks.push(sessionId)
          unreadable.delete(sessionId)
          unresolved.delete(sessionId)
          corruptRevisions.delete(sessionId)
        }
        if (staleMarks.length > 0) ledger.pruneMarks(staleMarks)
      }

      const pending = []
      const backfill = []
      let sliceStart = performance.now()
      for (const sessionId of targetOrder) {
        if (signal.aborted) break
        if (performance.now() - sliceStart >= scanSliceMs) {
          await yieldToEventLoop()
          sliceStart = performance.now()
          if (signal.aborted) break
        }
        const item = itemById.get(sessionId)
        const address = item !== undefined ? addressOf(item) : { kind: 'session', sessionId }
        if (address === undefined) {
          unresolved.add(sessionId)
          continue
        }
        const asOfSeq = listedCursor(item)
        const seal = sealOf(sessionId, item)
        const mark = existingMarks.get(sessionId)
        const stateHit = cacheState(mark, asOfSeq, seal)
        if (stateHit === 'hit') {
          unresolved.delete(sessionId)
          unreadable.delete(sessionId)
          continue
        }
        if (stateHit === 'backfill') {
          backfill.push([sessionId, { ...mark, ...sealFields(seal) }])
          unresolved.delete(sessionId)
          continue
        }
        if (seal?.revision !== null && seal?.revision !== undefined && corruptRevisions.get(sessionId) === seal.revision) {
          continue
        }
        pending.push({ sessionId, address, asOfSeq, seal, mark })
      }
      if (backfill.length > 0) ledger.backfillMarks(backfill)

      let cut = 0
      const failed = []
      const pendingCommits = []
      let lastFlushAt = performance.now()
      const flushCommits = () => {
        if (pendingCommits.length === 0) return
        const batch = pendingCommits.splice(0)
        const conflicted = ledger.commitBatch(batch)
        const conflictedSet = new Set(Array.isArray(conflicted) ? conflicted : [])
        for (const entry of batch) {
          if (conflictedSet.has(entry.session)) unresolved.add(entry.session)
          else unresolved.delete(entry.session)
        }
        lastFlushAt = performance.now()
      }
      const enqueueCommit = (entry) => {
        pendingCommits.push(entry)
      }
      const maybeFlushCommits = () => {
        if (pendingCommits.length >= COMMIT_BATCH_SIZE || performance.now() - lastFlushAt >= COMMIT_BATCH_MS) {
          flushCommits()
        }
      }
      try {
        await eachLimited(pending, scanParallel, async ({ sessionId, address, asOfSeq, seal, mark }) => {
          if (signal.aborted) {
            cut += 1
            return
          }
          try {
            const complete = await scanSession(ledger, address, asOfSeq, seal, signal, mark, enqueueCommit)
            if (!complete) unresolved.add(sessionId)
            else unresolved.delete(sessionId)
            unreadable.delete(sessionId)
            corruptRevisions.delete(sessionId)
          } catch (error) {
            if (signal.aborted) {
              cut += 1
              return
            }
            if ((error?.code === 'SESSION_QUERY_CORRUPT_SESSION' || error?.name === 'SessionPersistenceCorruptionError') && seal?.revision) {
              corruptRevisions.set(sessionId, seal.revision)
            }
            if (unreadable.has(sessionId)) return
            unreadable.add(sessionId)
            failed.push([sessionId, error])
            return
          }
          maybeFlushCommits()
        }, scanSliceMs)
      } finally {
        flushCommits()
      }
      // One line for the whole scan, not one per Session it could not read.
      const missed = failed.length + cut
      if (missed > 0) {
        rt.warn('omni-ui: usage could not read %d Session%s%s%s', missed, missed === 1 ? '' : 's',
          cut > 0 ? ' before the scan ran out of time' : '',
          failed.length > 0 ? `: ${failed.map(([sessionId]) => sessionId).join(', ')} (first error: ${failed[0][1]})` : '')
      }
      scanFailed = false
    })().catch(error => {
      scanFailed = true
      throw error
    }).finally(() => {
      scannedAt = Date.now()
      scanning = undefined
    })
    scanning = job
    return job
  }

  // Tokens per hour, owner, model, and use, for the browser to sum by day, week, or month.
  async function usageView({ timeZone } = {}) {
    const job = scan().catch(error => rt.warn('omni-ui: usage scan failed: %s', error))
    let timer
    await Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, viewWaitMs) })])
    clearTimeout(timer)
    const ledger = await openLedger()
    const stored = ledger.owners()
    const live = liveOwners(listed, stored)
    const hourOf = hourKeys(typeof timeZone === 'string' ? timeZone : undefined)
    // A deleted Bot or group keeps the name it had when its calls were last read.
    const describe = (key, name) => {
      if (key === 'other') return { key, kind: 'other' }
      if (key.startsWith('room:')) {
        const id = key.slice('room:'.length)
        const room = rt.roomOf(id)
        return { key, kind: 'room', id, name: room?.name ?? name, ...(room ? {} : { deleted: true }) }
      }
      if (key.startsWith('agent:')) {
        const id = key.slice('agent:'.length)
        const agent = rt.own(state.agents, id)
        return { key, kind: 'agent', id, name: agent?.name ?? name, ...(agent ? {} : { deleted: true }) }
      }
      const bot = rt.botOf(key)
      return { key, kind: 'bot', id: key, name: bot?.name ?? name, ...(bot ? {} : { deleted: true }) }
    }
    const owners = []
    const ownerIndex = new Map()
    const ownerOf = (sessionId) => {
      const found = live.get(sessionId) ?? stored.get(sessionId)
      const key = found?.owner ?? 'other'
      if (!ownerIndex.has(key)) {
        ownerIndex.set(key, owners.length)
        owners.push(describe(key, found?.name ?? ''))
      }
      return ownerIndex.get(key)
    }
    const catalog = rt.cachedCatalog()
    const models = []
    const modelIndex = new Map()
    const modelOf = (provider, model) => {
      const key = `${provider}/${model}`
      if (!modelIndex.has(key)) {
        modelIndex.set(key, models.length)
        const entry = catalog.find(item => item.ref === key)
        models.push({ key, provider, model, name: entry?.name ?? model, ...(entry?.providerName ? { providerName: entry.providerName } : {}) })
      }
      return modelIndex.get(key)
    }
    const kinds = []
    const kindIndex = new Map()
    const kindOf = (kind) => {
      if (!kindIndex.has(kind)) {
        kindIndex.set(kind, kinds.length)
        kinds.push(kind)
      }
      return kindIndex.get(kind)
    }
    const groupSessions = inGroup()
    const buckets = new Map()
    const storedKinds = ledger.kinds()
    for (const group of ledger.groups()) {
      const kind = group.kind === 'turn' ? (groupSessions.has(group.session) || storedKinds.get(group.session) === 'group' ? 'group' : 'chat') : group.kind
      const row = [hourOf(group.slot * SLOT_MS), ownerOf(group.session), modelOf(group.provider, group.model), kindOf(kind)]
      const id = row.join('\n')
      const bucket = buckets.get(id) ?? [...row, 0, 0, 0, 0, 0, 0, 0]
      bucket[4] += group.input
      bucket[5] += group.cacheRead
      bucket[6] += group.cacheWrite
      bucket[7] += group.output
      bucket[8] += group.calls
      bucket[9] += group.unreported ?? 0
      bucket[10] += group.parts ?? 0
      buckets.set(id, bucket)
    }
    return {
      owners,
      models,
      kinds,
      // [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls, unreported, parts]:
      // `unreported` is how many of the ACP prompts (or turns with none counted) have no token
      // count (an agent's that is not per prompt); their tokens are in no other column. `parts` is
      // how many ACP prompts are counted without an attempt (a turn's earlier prompts).
      rows: [...buckets.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      now: hourOf(Date.now()),
      scanning: scanning !== undefined,
    }
  }

  // A read refreshes only this derived ledger. It never creates or mutates a
  // Session, changes a setting, or starts a model request.
  async function usageStats(botId, { sessionId } = {}) {
    const refuse = (code, message) => { throw Object.assign(new Error(message), { code }) }
    if (typeof botId !== 'string' || botId === '') refuse('bot/invalid', 'A Bot id is required')
    if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId === '')) refuse('bot/invalid', 'Invalid Session id')
    await rt.load()
    if (!rt.botOf(botId)) refuse('bot/not-found', 'Bot not found')
    const job = scan().catch(error => rt.warn('ds-bot: usage scan failed: %s', error))
    let timer
    try {
      await Promise.race([job, new Promise(resolve => { timer = setTimeout(resolve, viewWaitMs) })])
    } finally {
      clearTimeout(timer)
    }
    const book = await openLedger()
    if (!rt.botOf(botId)) refuse('bot/not-found', 'Bot not found')
    const bot = rt.botOf(botId)
    const selected = sessionId ?? rt.chatOf(botId)
    const ownChat = new Set([rt.chatOf(botId), ...(bot.segments ?? []).map(segment => segment.sessionId)])
    const owners = new Map([...book.owners(), ...liveOwners(listed, book.owners())])
    if (!ownChat.has(selected) || owners.get(selected)?.owner !== botId) refuse('bot/invalid', 'Session is not this Bot’s own chat or an earlier part')
    const owned = id => owners.get(id)?.owner === botId
    const unreadableSessionIds = [...unreadable].filter(owned).sort()
    const unresolvedSessionIds = [...unresolved].filter(owned).sort()
    const busy = scanning !== undefined
    const partial = !book.durable || writeFailed || listingFailed || scanFailed || unreadableSessionIds.length > 0 || unresolvedSessionIds.length > 0
    const kinds = new Map(book.kinds())
    for (const id of inGroup()) kinds.set(id, 'group')
    return book.stats({
      botId, sessionId: selected, owners, kinds, pending: early, scanning: busy,
      coverage: { status: busy ? 'scanning' : partial ? 'partial' : 'complete', unreadableSessionIds, unresolvedSessionIds },
    }, AbortSignal.timeout(viewWaitMs))
  }

  // DS Bot tags the requests it makes outside a Session with the Session they serve.
  const tags = new WeakMap()
  const tagUsage = (messages, tag) => {
    if (messages !== null && typeof messages === 'object') tags.set(messages, tag)
    return messages
  }
  const carryUsageTag = (from, to) => {
    const tag = from !== null && typeof from === 'object' ? tags.get(from) : undefined
    if (tag !== undefined) tagUsage(to, tag)
  }
  // Omni's own requests name the Session they serve, as some routes require, so
  // `sessionId` alone does not make a request that Session's own round; the tag does.
  const ownRequest = options => tags.has(options?.messages)
  // Capture ownership and positively observed use before any await: task records
  // are bounded and may be evicted before load/open or the first statistics scan.
  const observedKind = sessionId => state.tasks?.[sessionId] && rt.botOf(state.tasks[sessionId].from) ? 'task'
    : listed.some(item => item.sessionId === sessionId && item.origin === 'subagent') ? 'child'
      : inGroup().has(sessionId) ? 'group' : undefined
  const journaled = new Map()
  const journal = (book, sessionId, captured) => {
    const owner = captured.owner ?? liveOwners(listed, book.owners()).get(sessionId)
    const kind = captured.kind ?? observedKind(sessionId)
    const validOwner = owner !== undefined && owner.name !== '' ? owner : undefined
    const stamp = validOwner ? `${validOwner.owner}\n${validOwner.name}` : undefined
    const ownerChanged = stamp !== undefined && journaled.get(sessionId) !== stamp
    const kindChanged = kind !== undefined && journaled.get(`${sessionId}\nkind`) !== kind
    if (!ownerChanged && !kindChanged) return
    // Owner and category are one durable unit, not an owner-only record that
    // would silently become foreground chat after a crash or metadata eviction.
    book.journal(sessionId, ownerChanged ? validOwner : undefined, kindChanged ? kind : undefined)
    if (ownerChanged) journaled.set(sessionId, stamp)
    if (kindChanged) journaled.set(`${sessionId}\nkind`, kind)
  }
  // Plain foreground requests skip the stream meter, but still journal their
  // billing identity immediately. Already loaded ownership needs no async load.
  const noteSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const captured = { owner: liveOwners(listed, ledger?.owners()).get(sessionId), kind: observedKind(sessionId) }
    void (async () => {
      if (captured.owner === undefined) await rt.load()
      const book = ledger ?? await openLedger().catch(() => undefined)
      if (book === undefined) return
      try { journal(book, sessionId, captured) } catch (error) { rt.warn('ds-bot: usage could not journal %s: %s', sessionId, error) }
    })()
  }
  function record({ sessionId, kind, provider, model, usage, response, tag, invocation, outcome }) {
    noteSession(sessionId)
    const row = {
      key: `live:${identity('aux-key', sessionId ?? '', tag?.attemptId ?? invocation)}`, session: sessionId ?? '', time: Date.now(), provider: provider ?? '', model: model ?? '', kind,
      usageReported: usage !== undefined && usage !== null,
      requestId: tag?.requestId ?? identity('aux-request', sessionId ?? '', invocation),
      attemptId: tag?.attemptId ?? identity('aux-attempt', sessionId ?? '', invocation),
      turnId: tag?.turnId ?? null, retryOrdinal: 0, provenance: provenanceOf(response), outcome,
      ...normalizeUsage(usage, response),
    }
    if (ledger !== undefined) {
      try { ledger.add(row) } catch (error) {
        writeFailed = true
        early.push(row)
        rt.warn('ds-bot: usage could not record a call: %s', error)
      }
      return
    }
    early.push(row)
    void openLedger().catch(() => {})
  }

  // A request listener that rewrites a request starts it over, so the same usage chunk
  // can pass here twice; it counts once.
  const counted = new WeakSet()
  const meterContext = new AsyncLocalStorage()
  // Mark recursive/rewrite waterfalls as wrappers, not additional attempts. Run
  // each iterator operation inside its own scope so concurrent calls stay separate,
  // including failed/empty streams with no usage-object identity to deduplicate.
  async function* contextual(source, scope) {
    const iterator = source[Symbol.asyncIterator]()
    let done = false
    try {
      while (!done) {
        const step = await meterContext.run(scope, () => iterator.next())
        done = step.done
        if (!done) yield step.value
      }
    } finally {
      if (!done) await meterContext.run(scope, () => iterator.return?.())
    }
  }
  const affinityOriginal = new WeakMap()
  const isCacheAffinityRewritten = options => options !== null && typeof options === 'object' && affinityOriginal.has(options)
  const originalSessionId = options => (options !== null && typeof options === 'object' ? affinityOriginal.get(options) : undefined)
  ctx.on('llm/stream', function cacheAffinitySession(options, next) {
    if (affinityOriginal.has(options)) return next()
    if (typeof options.sessionId !== 'string' || options.sessionId === '') return next()
    if (rt.ownRequest?.(options) && !['aside', 'compaction', 'handoff', 'steward'].includes(options.purpose)) return next()
    const affinity = rt.cacheAffinityOf?.(options.sessionId) ?? options.sessionId
    let cacheSessionId
    if (options.purpose === 'session-title') {
      cacheSessionId = stableCacheKey('title', options.sessionId)
    } else if (options.purpose === 'aside' || (['compaction', 'handoff'].includes(options.purpose) && isPrefixReusableCompaction(options))) {
      cacheSessionId = affinity
    } else if (['compaction', 'handoff', 'steward'].includes(options.purpose)) {
      cacheSessionId = stableCacheKey('compact', options.sessionId)
    } else if (options.purpose !== undefined) {
      return next()
    } else {
      cacheSessionId = affinity
    }
    if (cacheSessionId === undefined || cacheSessionId === options.sessionId) return next()
    if (!Object.isFrozen(options)) {
      affinityOriginal.set(options, options.sessionId)
      options.sessionId = cacheSessionId
      return next()
    }
    const rewritten = Object.freeze({ ...options, sessionId: cacheSessionId })
    affinityOriginal.set(rewritten, options.sessionId)
    return ctx.llm.stream(rewritten)
  })
  // A Session's own requests are in its log; every other request is metered here.
  ctx.on('llm/stream', (options, next) => {
    const logicalSessionId = originalSessionId(options) ?? options.sessionId
    const tag = tags.get(options.messages)
    noteSession(tag?.sessionId ?? logicalSessionId)
    if (tag === undefined && logicalSessionId !== undefined && options.purpose === undefined) return next()
    return (async function* meter() {
      const parent = meterContext.getStore()
      if (parent) parent.delegated = true
      const scope = { delegated: false }
      const invocation = randomUUID()
      let usage
      let response
      let sawUsage = false
      let outcome = 'interrupted'
      try {
        for await (const chunk of contextual(meterContext.run(scope, next), scope)) {
          if (chunk?.type === 'usage' && chunk.usage && typeof chunk === 'object') {
            sawUsage = true
            if (!counted.has(chunk)) {
              counted.add(chunk)
              usage = chunk.usage
            }
          }
          if (chunk?.type === 'finish') {
            response = chunk.replayState?.response
            outcome = chunk.reason?.kind ?? 'finished'
          }
          yield chunk
        }
        if (outcome === 'interrupted') outcome = 'ended'
      } finally {
        // An outer rewritten stream sees the same usage objects, already owned
        // by the inner invocation. No usage at all is an observed unknown attempt.
        if (!scope.delegated && (usage !== undefined || !sawUsage)) record({ sessionId: tag?.sessionId ?? logicalSessionId, kind: tag?.kind ?? options.purpose ?? 'other', provider: options.provider, model: options.model, usage, response, tag, invocation, outcome })
      }
    })()
  })

  Object.assign(rt, { usageView, usageStats, tagUsage, carryUsageTag, ownRequest, isCacheAffinityRewritten, originalSessionId })
}
