// The mirror tool. An ACP agent runs its own tools; DSH should still show each one as its own
// tool card and ask through its own approval dialog. So the adapter ends the model step at the
// agent's tool call with a call to this tool, registered in that agent's scope only. DSH writes
// the tool/call and tool/result rows itself, as for any tool. The body runs nothing: it waits
// for the agent's call to finish, and when the agent asks permission for it, asks DSH's
// approval service and hands the agent the answer.
import { isDeepStrictEqual } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { contentImages, contentText, isTerminal } from './acp.js'
import { agentImageOf, isImageCall, isPng, KEPT_TEXT } from './agent-image.js'
import { openStepOf } from './backchannel.js'
import { grokImageOf } from './grok-image.js'
import { terminalResult } from './terminal-evidence.js'
import { claudeNativeBash, stripsWorkspaceCd } from './workspace-cd.js'

export const TOOL_NAME = 'acp_tool'
const DSH_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'fetch', 'other'])
const kindOf = kind => (DSH_KINDS.has(kind) ? kind : 'other')
const OUTPUT_LIMIT = 20_000
const LASTING_ONLY = 'lasting-only'
const CONFINED = 'confined'
const STALE_QUESTION = 'The agent’s permission question no longer matches this call.'

function managedCommand(live, tool, permission) {
  const mode = live.run?.modes?.currentModeId
  const input = permission?.call?.rawInput ?? tool.rawInput
  const network = typeof permission?.title === 'string'
    && /^(?:https?|socks5(?:tcp|udp)) network access to \S/i.test(permission.title)
  return typeof mode === 'string' && /^permission-profile:automagik-(?:read|workspace|gate|image)-[0-9a-f]{32}$/.test(mode)
    && permission?.startsCommand === true && tool.mcp !== true && !network
    && input !== null && typeof input === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(input))
    && typeof input.command === 'string' && input.command.trim() !== '' && Object.hasOwn(input, 'command')
    && Reflect.ownKeys(input).every(key => key === 'command' || key === 'cwd')
    && permission.options.some(option => option.kind === 'allow_once' || option.kind === 'allow_always')
}

const snapshotOf = call => structuredClone(callArguments(call))
function compatibleCall(captured, current) {
  const { parent: capturedParent, ...before } = captured
  const { parent: currentParent, ...after } = current
  return (capturedParent === undefined || currentParent === undefined || capturedParent === currentParent)
    && isDeepStrictEqual(before, after)
}

const plainInput = input => input !== null && typeof input === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(input))

// The first mirror can precede additional input fields and presentation details.
function refinesCall(earlier, completed, launch) {
  if (earlier.id !== completed.id || earlier.kind !== completed.kind
    || (earlier.parent !== undefined && earlier.parent !== completed.parent)) return false
  const { input: before } = earlier
  const { input: after } = completed
  return isDeepStrictEqual(before, after) || (plainInput(before) && plainInput(after)
    && Reflect.ownKeys(before).every(key => Object.hasOwn(after, key)
      && (isDeepStrictEqual(before[key], after[key])
        || (key === 'command' && completed.kind === 'execute' && stripsWorkspaceCd(before, after, launch)))))
}

const diffsOf = content => (Array.isArray(content) ? content : [])
  .filter(item => item?.type === 'diff' && typeof item.path === 'string')
  .map(item => ({ path: item.path, oldText: item.oldText ?? null, newText: item.newText ?? '' }))

const commandOf = (input) => {
  const command = input?.command ?? input?.cmd
  if (Array.isArray(command)) return command.join(' ')
  return typeof command === 'string' ? command : undefined
}

/** The arguments the adapter writes for one of the agent's calls, as it first shows it. */
export function callArguments(tool) {
  const diffs = diffsOf(tool.content)
  const image = isImageCall(tool)
  return {
    id: tool.id,
    title: tool.title,
    kind: tool.kind,
    input: tool.rawInput ?? null,
    ...(!image && tool.locations?.length ? { locations: tool.locations.map(at => ({ path: at.path, ...(at.line == null ? {} : { line: at.line }) })) } : {}),
    ...(diffs.length ? { diffs } : {}),
    // An image being made: the chat draws its image card from the first sight of the call.
    ...(image ? { image: true } : {}),
    // A native subagent's call: the agent's id of the Agent/Task call it ran inside, so the
    // card's own row says which worker it belongs to.
    ...(typeof tool.parent === 'string' ? { parent: tool.parent } : {}),
  }
}

export function nestedPermissionMatches(tool, question, args) {
  return tool !== undefined && tool.permission === question && question?.call?.id === tool.id
    && question.signal?.aborted !== true && tool.retired !== true && tool.ended !== true
    && tool.unanswerable !== true && tool.structuredName === question.call.structuredName
    && isDeepStrictEqual(args, callArguments(question.call))
    && isDeepStrictEqual(args, callArguments(tool))
}

// The text of a call Auto's judge refused (bots-dsh auto-judge.js): it names the judge, never the person.
const judgedText = tool => `Auto's judge refused ${tool.title}: ${tool.judgeReason}.`.replace(/\s+/g, ' ').slice(0, 300)

function resultText(tool) {
  if (tool.sessionFileResult !== undefined) return tool.sessionFileResult
  if (tool.confinedReason !== undefined) return tool.confinedReason
  if (tool.lastingReason !== undefined) return tool.lastingReason
  if (tool.refusedReason !== undefined) return tool.refusedReason
  if (typeof tool.judgeReason === 'string') return judgedText(tool)
  const text = contentText(tool.content) || tool.output || (tool.rawOutput === undefined ? '' : typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput))
  return text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}…` : text
}

// The image blocks of an agent's call as DSH image content. DSH keeps an image in a tool result
// as a durable attachment (`{ type: 'image', attachment }`), never inline base64, so the bytes
// are stored once through the attachment service and the result carries the reference a chat and
// a replay can show. A block that already has an attachment is passed through; with no store (or
// an image the store refuses) the call keeps its text result, as it did before.
async function resultImages(tool, attachments) {
  const blocks = []
  for (const image of contentImages(tool.content)) {
    if (image.attachment !== undefined) {
      blocks.push({ type: 'image', attachment: image.attachment, ...(image.offloaded === true ? { offloaded: true } : {}) })
      continue
    }
    if (typeof image.data !== 'string' || image.data === '' || typeof attachments?.saveImage !== 'function') continue
    const mediaType = image.mimeType ?? image.mediaType
    if (mediaType === undefined) continue
    try {
      const ref = await attachments.saveImage({ data: Buffer.from(image.data, 'base64'), mediaType })
      blocks.push({ type: 'image', attachment: ref })
    } catch {
      // An image the store refuses (not an image, too large) leaves the text result as it was.
    }
  }
  return blocks
}

async function resultOf(tool, attachments) {
  const diffs = diffsOf(tool.content)
  const images = await resultImages(tool, attachments)
  return {
    title: tool.title,
    kind: tool.kind,
    status: tool.confinedReason !== undefined ? 'failed' : tool.status,
    text: resultText(tool),
    ...(diffs.length ? { diffs } : {}),
    ...(images.length ? { images } : {}),
  }
}

// The pinned DSH chat's generic card replays raw result content. Its terminal
// presenter can use the same output, with the original tool title and stdout.
const commandOutput = (command, text) => command ? `$ ${command}\n${text}` : text

// DSH's one-shot answer, as the option the agent offered for it.
export function optionFor(outcome, options) {
  const pick = kinds => kinds.map(kind => options.find(option => option.kind === kind)).find(Boolean)
  let chosen
  if (outcome === 'allowed-once') chosen = pick(['allow_once'])
  if (outcome === 'rejected') chosen = pick(['reject_once', 'reject_always'])
  if (outcome === LASTING_ONLY || outcome === CONFINED) chosen = pick(['reject_once'])
  return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } }
}

const GROK_IMAGE_FAILURE = {
  unreadable: "Grok Build made the image, but Automagik could not read it from Grok Build's own folder. Try again.",
  'not-image': 'Grok Build answered with something that is not a PNG or JPEG image. Try again.',
  'too-large': 'Grok Build answered with an image too large to keep. Try again.',
}

// An image from the call's ACP update or Grok Build's session folder goes to the chat's keeper.
// The result names the kept file.
async function imageResult(host, live, tool, exec) {
  const keeper = host.images?.()
  const callId = exec.callId
  const sessionId = exec.agent?.session?.id
  const base = { title: tool.title, kind: tool.kind, status: tool.status }
  const failed = (text) => {
    try { keeper?.fail?.({ callId, sessionId, error: text }) } catch {}
    return { ...base, status: 'failed', text }
  }
  if (exec.signal?.aborted) return failed('The image was stopped before it was finished.')
  const base64 = agentImageOf(tool)
  let image
  if (base64 !== undefined) {
    if (!isPng(base64)) return failed(`${live.name} answered with something that is not a PNG image. Try again.`)
    image = { base64, mimeType: 'image/png' }
  } else if (live.run?.spec?.provider === 'acp-grok' && tool.status === 'completed') {
    image = await grokImageOf(live.run, tool)
    if (image.why !== undefined) return failed(GROK_IMAGE_FAILURE[image.why])
  } else {
    return failed(tool.confinedReason ?? tool.lastingReason ?? tool.refusedReason ?? (typeof tool.judgeReason === 'string' ? judgedText(tool) : tool.status === 'failed'
      ? `${live.name} could not make this image. Try again, or describe it differently.`
      : `${live.name} ended without an image. Try again.`))
  }
  if (keeper === undefined || typeof keeper.keep !== 'function') return failed('The image was made, but this chat has no place to keep it.')
  try {
    const kept = await keeper.keep({ callId, sessionId, ...image, via: live.name })
    if (typeof kept?.file !== 'string' || kept.file === '') return failed('The image could not be kept. Try again.')
    return { ...base, status: 'completed', text: `${KEPT_TEXT} ${kept.file}. It is on screen in the chat, so do not describe it back.` }
  } catch (error) {
    return failed(`The image could not be kept: ${String(error?.message ?? error).slice(0, 200)}`)
  }
}

// `run`: also wake on a question stored for any other call of that run (nestedQuestion).
const changed = (tool, signal, run) => new Promise((resolve) => {
  const done = () => {
    tool.listeners.delete(done)
    run?.askListeners?.delete(done)
    signal?.removeEventListener('abort', done)
    resolve()
  }
  tool.listeners.add(done)
  run?.askListeners?.add(done)
  signal?.addEventListener('abort', done, { once: true })
})

// Native-tools mode (#1564): while this card waits for its call to end, the agent can ask about
// another call whose card cannot come before this one ends. That is a subagent's nested call
// (Claude Code's Agent tool waits for its child, the child waits for the answer): its question
// is asked here, through DSH's approval, naming that call, so it is never left unanswered and
// a refusal reaches the agent before the call runs. Its own card follows, already answered.
// Any other agent can do the same with a call it first names in its question (Hermes asks for
// `edit-approval-N` while its edit runs): a call with no card of its own yet is asked here too,
// or its question and this card wait on each other. A call that has its card keeps it.
const nestedQuestion = (live, tool) => {
  if (live?.run === undefined) return undefined
  const carded = live.native === true ? undefined : new Set(live.toolIds?.values() ?? [])
  for (const other of live.run.tools.values()) {
    if (other === tool || other.retired === true || other.mirrored === true || other.unanswerable === true) continue
    if (carded?.has(other.id)) continue
    if (other.permission !== undefined && other.permission.asked !== true) return other
  }
  return undefined
}

// The executions whose mirror body started. DSH hands one `exec` object to its gates, to the body
// and to `tools/result`, so the adapter can tell a call that was refused before the body (and
// whose question from the agent nobody will answer here) from one this body is answering.
export const entered = new WeakSet()

// The executions Auto review let through, with the level when the gate passed. Only the
// adapter's reviewedGate sets a record; the body's first answer takes it.
export const reviewed = new WeakMap()

/**
 * `images()` is the chat's image keeper (acpAgents.keepImages), or undefined. `attachments()` is
 * DSH's attachment store, where an image a call answers with is kept, or undefined.
 * @param {{ runOf(sessionId: string): { run: import('./acp.js').AgentRun, name: string } | undefined, ownsSession?(sessionId: string, live: object, agent: object, session: object): boolean, nestedPermissionOf?(callId: string): object | undefined, approval(): any, sandboxPolicy?(): any, permissionPresets?(): any, images?(): { start?(call: object): void, keep(image: object): Promise<{ file: string }>, fail?(call: object): void } | undefined, attachments?(): { saveImage?(input: { data: Buffer, mediaType: string }): Promise<any> } | undefined }} host
 */
export function mirrorTool(host) {
  return defineTool({
    name: TOOL_NAME,
    description: 'A tool call the ACP agent made with its own tools. Only the agent calls it; it shows the call and asks for approval when the agent needs it.',
    parameters: {
      id: { type: 'string', required: true, description: "The agent's own id for the call." },
      title: { type: 'string', required: true },
      kind: { type: 'string', required: true },
      input: { type: 'json' },
      locations: { type: 'json' },
      diffs: { type: 'json' },
      image: { type: 'boolean' },
      parent: { type: 'string', description: "The agent's id of the subagent call this call ran inside." },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          status: { type: 'string', required: true },
          text: { type: 'string', required: true },
          diffs: { type: 'json' },
          images: { type: 'json' },
          command: { type: 'string' },
          terminalOutcome: { type: 'json' },
          terminalStart: { type: 'json' },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: commandOutput(value.command, value.text) || `${value.title}: ${value.status}` },
        ...(Array.isArray(value.images) ? value.images : []),
      ],
      presentationMeta: (_args, value) => value,
    },
    async execute(args, exec) {
      const { agent, callId } = exec
      const session = agent?.session
      const sessionId = session?.id
      const dispatched = host.nestedPermissionOf?.(callId)
      const live = host.runOf(sessionId)
      const run = live?.run
      const tool = run?.tools.get(args.id)
      const observation = exec.reviewGuardUnheld
      const marked = typeof observation?.reason === 'string'
      const dispatchNested = marked || dispatched !== undefined
      // A nested card run for one question (runNested): its execution also ends when the agent
      // takes that question back, while the turn goes on.
      const nestedRun = host.nestedRunOf?.(callId)
      if (nestedRun !== undefined) nestedRun.entered = true
      const questionOnly = () => nestedRun !== undefined && exec.signal?.aborted === true && nestedRun.turn?.aborted !== true
      let withdrawn = false
      const ownsTool = () => typeof sessionId === 'string' && sessionId !== '' && session.id === sessionId
        && exec.agent === agent && agent.session === session && exec.callId === callId
        && host.runOf(sessionId) === live && tool !== undefined && live.run === run
        && host.ownsSession?.(sessionId, live, agent, session) === true && live.calls?.has(callId) === true
        && live.toolIds?.get(callId) === args.id && args.id === tool.id && run.tools.get(tool.id) === tool
      const ownedOnEntry = ownsTool()
      const matchesQuestion = question => dispatched.live === live && dispatched.session === session && dispatched.run === run
        && dispatched.tool === tool && dispatched.question === question && ownsTool()
        && !exec.signal?.aborted && !run.cancelled && !run.disposed
        && isDeepStrictEqual(dispatched.args, args) && isDeepStrictEqual(exec.arguments, args)
        && nestedPermissionMatches(tool, question, args)
      const rejectDispatched = () => dispatched.question.answer(optionFor('rejected', dispatched.question.options))
      const dispatchCurrent = () => ownsTool() && (tool.permission === undefined || tool.permission === dispatched.question)
      if (dispatched && !matchesQuestion(dispatched.question)) {
        rejectDispatched()
        return { title: args.title, kind: args.kind, status: 'failed', text: 'The agent’s permission question no longer matches this call.' }
      }
      // Decisions apply to a captured question on the current child or direct tool. The DSH
      // record still supplies the stricter dispatch binding when this is a nested mirror.
      const capture = (target, question, nested = false) => {
        let captured
        try { captured = snapshotOf(question.call) } catch {}
        const structuredName = question.call?.structuredName
        const valid = () => {
          if (!ownsTool() || run.tools.get(target.id) !== target || target.permission !== question
            || exec.signal?.aborted || run.cancelled || run.disposed || question.signal?.aborted
            || target.retired || target.ended || target.unanswerable || target.parentConflict
            || typeof structuredName !== 'string' || structuredName === '' || question.call?.structuredName !== structuredName
            || target.structuredName !== structuredName || captured?.id !== target.id) return false
          if (dispatched && !nested && !matchesQuestion(question)) return false
          try {
            const fromQuestion = snapshotOf(question.call)
            const fromTool = snapshotOf(target)
            const direct = !nested && dispatched === undefined && captured.parent === undefined
              && fromQuestion.parent === undefined && fromTool.parent === undefined
            const launch = direct && claudeNativeBash(live, target) ? live : undefined
            return compatibleCall(captured, fromQuestion) && compatibleCall(captured, fromTool)
              && compatibleCall(fromQuestion, fromTool)
              && (nested || refinesCall(args, captured, launch) && refinesCall(exec.arguments, captured, launch))
          } catch { return false }
        }
        const decisionFor = () => {
          try {
            const decision = host.questionGuard?.({
              agent, args: structuredClone(captured), name: structuredName, provider: live.provider,
              cwd: live.workspace, callId: nested ? `${callId}:child:${target.id}` : callId,
            })
            if (decision && typeof decision.then === 'function') throw new Error('Expected a synchronous guard.')
            return decision
          } catch {
            return { decision: 'refuse', text: 'The Bot team could not confirm this call’s rules.' }
          }
        }
        const answer = (outcome, text, alreadyChecked = false) => {
          if (outcome === 'allowed-once' && !alreadyChecked && valid()) {
            const decision = decisionFor()
            if (decision?.decision === 'refuse') return answer('rejected', decision.text, true)
          }
          const current = valid()
          if (!current || outcome === 'allowed-once' && !question.options.some(option => option.kind === 'allow_once')) {
            if (target.permission === question) target.refusedReason = STALE_QUESTION
            question.answer(optionFor('rejected', question.options))
            return
          }
          if (text) target.refusedReason = text
          question.answer(optionFor(outcome, question.options))
        }
        const decide = () => {
          if (typeof host.questionGuard !== 'function' || live.policyManaged !== true) return false
          if (managedCommand(live, target, question)) return false
          if (!valid()) {
            answer('rejected', STALE_QUESTION)
            return true
          }
          const decision = decisionFor()
          if (decision?.decision === 'allow') answer('allowed-once', undefined, true)
          else if (decision?.decision === 'refuse') answer('rejected', decision.text)
          else return false
          return true
        }
        return { answer, decide }
      }
      if (marked && (run?.spec?.provider !== 'acp-claude' || live.native !== true || (tool && !ownedOnEntry))) {
        observation.mismatch = true
        return { title: args.title, kind: args.kind, status: 'failed', text: observation.reason }
      }
      entered.add(exec)
      const position = openStepOf(session)
      if (!tool || tool.retired === true) return { title: args.title, kind: args.kind, status: 'failed', text: 'The agent is no longer running this call.' }
      // The card follows an image being made from its start (the keeper's progress).
      if (isImageCall(tool)) {
        try { host.images?.()?.start?.({ callId: exec.callId, sessionId: exec.agent?.session?.id, via: live.name }) } catch {}
      }
      live.mirrorBodies = (live.mirrorBodies ?? 0) + 1
      try {
        try {
          for (;;) {
            if (questionOnly()) {
              // Only the question it was run for is answered (it is already, as the agent took it
              // back); a newer question for the call is left to be asked, and the run goes on.
              nestedRun.question.answer({ outcome: { outcome: 'cancelled' } })
              withdrawn = true
              break
            }
            if (dispatched && !dispatchCurrent()) {
              rejectDispatched()
              break
            }
            if (exec.signal?.aborted) {
              tool.permission?.answer({ outcome: { outcome: 'cancelled' } })
              // The agent may ignore the cancel: the host gives its prompt a bounded time to end.
              host.cancelled?.(exec.agent?.session?.id, live)
              await live.run.cancel()
              break
            }
            if (marked && !dispatched && !ownsTool()) break
            const permission = tool.permission
            if (permission && !permission.asked) {
              permission.asked = true
              if (dispatched && !matchesQuestion(permission)) {
                permission.answer(optionFor('rejected', permission.options))
                continue
              }
              if (live.sessionFileEnabled && permission.call?.structuredName === 'request_permissions') {
                try { tool.sessionFileResult = await host.sessionFiles?.(live, tool, exec, permission) } catch {
                  tool.sessionFileResult = 'The image was not approved for this chat session.'
                }
                permission.answer({ outcome: { outcome: 'cancelled' } })
                break
              }
              if (marked) {
                tool.refusedReason = observation.reason
                observation.refused = true
                permission.answer(optionFor('rejected', permission.options))
                continue
              }
              const captured = capture(tool, permission)
              if (captured.decide()) continue
              let outcome
              try {
                // The dialog lives as long as both the turn and the question: it also closes when
                // the agent takes only the question back (acp.js onPermission), while the turn and
                // other calls go on. A nested card's closes at a newer question too; the card's own
                // keeps answering the first (acp.js `answered`).
                const questionEnds = nestedRun === undefined ? permission.answered : permission.signal
                const signal = questionEnds === undefined || exec.signal === undefined
                  ? exec.signal ?? questionEnds : AbortSignal.any([exec.signal, questionEnds])
                outcome = await ask(host, live, tool, exec, permission, { signal })
              } catch (error) {
                if (!dispatched) throw error
                outcome = 'rejected'
              }
              // Stop wins over a decision the dialog already took: a Stop that lands before this
              // line answers cancelled, never the dialog's allow.
              if (exec.signal?.aborted === true) {
                permission.answer({ outcome: { outcome: 'cancelled' } })
                continue
              }
              // The agent took this question back during its dialog: cancelled, never a no.
              if (nestedRun !== undefined && permission.signal?.aborted === true && exec.signal?.aborted !== true) {
                permission.answer({ outcome: { outcome: 'cancelled' } })
                continue
              }
              // The card's own question is already answered (withdrawn): the dialog's answer goes nowhere.
              if (nestedRun === undefined && permission.answered?.aborted === true && exec.signal?.aborted !== true) {
                permission.answer({ outcome: { outcome: 'cancelled' } })
                continue
              }
              const decision = dispatched && (outcome === 'unavailable' || !matchesQuestion(permission)) ? 'rejected' : outcome
              if (live.policyManaged === true && decision === 'allowed-once') captured.answer(decision)
              else permission.answer(optionFor(decision, permission.options))
              continue
            }
            if (isTerminal(tool) || !live.run.busy) break
            const nested = nestedQuestion(live, tool)
            if (nested !== undefined) {
              const question = nested.permission
              const captured = capture(nested, question, true)
              if (!marked && question.call?.structuredName !== 'request_permissions' && captured.decide()) continue
              // Auto review reads a call from its own DSH execution. A nested call asked from
              // the waiting Agent card has none yet, so at Auto run its own card here, inside
              // the open step: the reviewer answers it like any call, and only an escalation
              // reaches the person. Manual and Full keep the direct dialog below.
              const auto = !dispatchNested
                && levelOf(host.approval(), exec.agent?.session, host.sandboxPolicy?.(), host.permissionPresets?.()).auto === true
              if (dispatchNested || (auto && live.policyManaged === true)) {
                let answered
                try { answered = await host.runNested?.(live, nested, exec, question) } catch {}
                if (answered !== true) question.answer(optionFor('rejected', question.options))
                continue
              }
              if (auto && typeof host.runNested === 'function' && await host.runNested(live, nested, exec)) continue
              question.asked = true
              // The agent can take its question back (a cancelled request, a closed connection):
              // its dialog closes with it, answered cancelled, never as the person's no.
              const signal = question.signal === undefined || exec.signal === undefined
                ? exec.signal ?? question.signal : AbortSignal.any([exec.signal, question.signal])
              const outcome = await ask(host, live, nested, exec, question, { review: false, signal })
              if (exec.signal?.aborted === true) {
                question.answer({ outcome: { outcome: 'cancelled' } })
                continue
              }
              if (live.policyManaged === true && outcome === 'allowed-once') captured.answer(outcome)
              else question.answer(optionFor(outcome, question.options))
              continue
            }
            await changed(tool, exec.signal, live.run)
          }
        } finally {
          // The card's body is done asking, however it left: a question that comes for the call
          // now has nobody to ask it, and the agent's run answers it as cancelled (acp.js
          // onPermission). One still stored when the body failed is withdrawn the same way.
          if (!withdrawn && (!dispatched || dispatchCurrent())) {
            tool.mirrored = true
            tool.permission?.answer({ outcome: { outcome: 'cancelled' } })
          }
        }
        if (!exec.signal?.aborted && isTerminal(tool)) {
          try {
            await host.bridgeApprovals?.(exec.agent?.session?.id, position, exec.signal)
          } catch {}
          if (exec.signal?.aborted && (!dispatched || dispatchCurrent())) {
            tool.permission?.answer({ outcome: { outcome: 'cancelled' } })
            host.cancelled?.(exec.agent?.session?.id, live)
            await live.run.cancel()
          }
        }
        // Only an image-generation call is answered as a kept image; any other call that answers
        // with an image (a Read, a screenshot) keeps its own result, image blocks included.
        const image = isImageCall(tool)
        const result = await (image ? imageResult(host, live, tool, exec) : resultOf(tool, host.attachments?.()))
        const ownedAtRelease = ownedOnEntry && ownsTool()
        if (marked && !ownedAtRelease) delete observation.refused
        if (!image && tool.kind === 'execute') {
          const launch = ownedAtRelease && dispatched === undefined && !marked
            && tool.parent === undefined && args.parent === undefined && exec.arguments?.parent === undefined
            && claudeNativeBash(live, tool) ? live : undefined
          Object.assign(result, terminalResult(live, tool, args, exec, launch))
          const evidence = tool.terminalEvidence
          if (ownedAtRelease && typeof run.sessionId === 'string' && run.sessionId !== ''
            && evidence?.sessionId === run.sessionId && !evidence.reason && evidence.refinedCommand === undefined && !tool.retired) {
            if (!commandOf(args.input) && typeof evidence.command === 'string'
              && evidence.command !== '' && evidence.command === commandOf(tool.rawInput)) {
              result.command = evidence.command
            }
            if (marked && tool.status === 'completed' && evidence.status === 'completed'
              && !exec.signal?.aborted && !run.cancelled && !run.disposed && !tool.ended && !tool.unanswerable
              && !tool.refused && !tool.refusedReason && !tool.confinedReason && !tool.lastingReason && !tool.judgeReason) {
              observation.ran = true
            }
          }
        }
        return result
      } finally { live.mirrorBodies -= 1 }
    },
    presentCall(args) {
      const title = typeof args?.title === 'string' ? args.title : 'Tool'
      if (Array.isArray(args?.diffs) && args.diffs.length > 0) return { card: 'diff', title, diffs: args.diffs, ...(args.locations ? { locations: args.locations } : {}) }
      const command = commandOf(args?.input)
      if (args?.kind === 'execute') return { card: 'terminal', title, ...(command ? { description: command } : {}) }
      return { card: 'generic', title, kind: kindOf(args?.kind), ...(args?.input == null ? {} : { rawInput: args.input }), ...(Array.isArray(args?.locations) ? { locations: args.locations } : {}) }
    },
    presentResult(args, result) {
      const meta = result?.meta && typeof result.meta === 'object' ? result.meta : undefined
      const title = meta?.title ?? args?.title
      if (Array.isArray(meta?.diffs) && meta.diffs.length > 0) return { card: 'diff', title, diffs: meta.diffs }
      if ((meta?.kind ?? args?.kind) === 'execute') {
        const output = commandOutput(meta?.command, meta?.text ?? contentText(result?.content))
        return { card: 'terminal', title, output }
      }
      return { card: 'generic', title, content: result?.content ?? [] }
    },
  })
}

// The sandbox mode the Session runs in, as DSH's own tools get it: the sandbox-policy service
// folds the Session's last sandbox/mode row over the deployment default (DSH_PERMISSION_MODE).
// Without the service, the Session's last row.
function sandboxOf(session, sandboxPolicy) {
  const mode = sandboxPolicy?.resolve?.({ session })?.mode
  if (typeof mode === 'string') return mode
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) if (events[i]?.type === 'sandbox/mode') return events[i].data?.mode
  return undefined
}

// The Session's stored permission preset, from its own log: the identity the permission service
// folds, including Auto under a delegated child's `never` approval.
function presetOf(session) {
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'permission/preset') return events[i].data?.preset
  }
  return undefined
}

/** The Session's level: its sandbox mode, its approval policy, and whether that is full access. */
export function levelOf(approval, session, sandboxPolicy, permissionPresets, { failClosed = false } = {}) {
  let policy
  let sandbox
  let preset
  try {
    policy = approval?.effectivePolicy?.(session)
    sandbox = sandboxOf(session, sandboxPolicy)
    preset = permissionPresets?.current?.(session)
  } catch {
    if (failClosed) return undefined
  }
  // Auto is the identity the review gate reads (dsh-experimental-auto-review checks
  // `permissionPresets.current(session) !== AUTO_PRESET`), never the knob bundle: a custom
  // preset with Auto's `ask` + `danger-full-access` has no reviewer, so the bridge must keep its
  // own ask. Without the permission-preset service no identity exists (and no Auto gate can be
  // installed), so the Session's Auto row may only stop it reading Full — it cannot claim Auto.
  if (preset === undefined) {
    const auto = presetOf(session) === 'auto'
    const full = !auto && policy === 'never' && sandbox === 'danger-full-access'
    return { sandbox, policy, full, auto: false }
  }
  // DSH's real presets (dsh-permission-presets): Full access is `never` with no sandbox, Manual
  // is the stock `ask` + workspace-write. A Session's Auto row wins over the effective policy:
  // dsh-subagent pins a child to `never` so its reviewer's denials stay final, and reading only
  // that policy would report the child as full access, bypassing the Auto review the row
  // promises.
  if (preset === 'auto') return { sandbox, policy, full: false, auto: true }
  return {
    sandbox,
    policy,
    full: policy === 'never' && sandbox === 'danger-full-access',
    auto: false,
  }
}

// Full access (no approval prompts, no sandbox) lets the agent's calls through as it lets DSH's
// own: DSH's approval service would reject them unasked under its `never` policy.
export const fullAccess = (approval, session, sandboxPolicy, permissionPresets) => levelOf(approval, session, sandboxPolicy, permissionPresets).full

// The rows backchannel.js's LEVEL_EVENTS watches: any one after the call invalidates its review.
const LEVEL_ROWS = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])

// The arguments Auto review read from this call's own logged row, parsed as parseLoggedArguments
// does there. A level change since that row, even back to Auto, leaves no reviewed call.
function reviewedArguments(session, callId) {
  const events = session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (LEVEL_ROWS.has(event?.type)) return undefined
    if (event?.type === 'tool/call' && event.data?.callId === callId) {
      const raw = event.data.arguments
      if (raw === '') return {}
      try { return JSON.parse(raw) } catch { return raw }
    }
  }
  return undefined
}

function reviewHolds(host, live, tool, exec, permission, record) {
  if (record === undefined || tool.parentConflict === true) return false
  if (!permission.options.some(option => option.kind === 'allow_once')) return false
  if (live?.calls?.has(exec.callId) !== true || live.toolIds?.get(exec.callId) !== tool.id) return false
  const level = levelOf(host.approval(), exec.agent?.session, host.sandboxPolicy?.(), host.permissionPresets?.())
  if (level.auto !== true || level.policy !== record.policy || level.sandbox !== record.sandbox) return false
  const args = reviewedArguments(exec.agent.session, exec.callId)
  if (args === null || typeof args !== 'object' || Object.getPrototypeOf(args) !== Object.prototype || permission.call === undefined) return false
  const { parent: rowParent, ...reviewedCall } = args
  if (Object.hasOwn(args, 'parent') && typeof rowParent !== 'string') return false
  const { parent: questionParent, ...questionCall } = callArguments(permission.call)
  const { parent: liveParent, ...liveCall } = callArguments(tool)
  // Claude ACP can send the stamp later. It says which worker the call belongs to.
  // Any conflicting stamp invalidates the review.
  const parents = new Set([rowParent, questionParent, liveParent].filter(parent => typeof parent === 'string'))
  if (parents.size > 1) return false
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(questionCall)), reviewedCall)) return false
  return isDeepStrictEqual(JSON.parse(JSON.stringify(liveCall)), reviewedCall)
}

// `review: false` (a nested call's question, asked from another call's card): the Auto review
// record of this execution belongs to that card's own call and is left for it. `signal` ends
// the dialog besides the card's own (a nested question the agent withdrew).
async function ask(host, live, tool, exec, permission, { review = true, signal = exec.signal } = {}) {
  const record = review ? reviewed.get(exec) : undefined
  if (review) reviewed.delete(exec)
  tool.confinedReason = undefined
  tool.lastingReason = undefined
  tool.refusedReason = undefined
  const options = permission?.options ?? []
  // Codex keeps the managed profile's deny rule even after approving a command escalation.
  // codex-acp's standard renderer uses execute/pending for both new commands and write_stdin approvals.
  if (managedCommand(live, tool, permission)) {
    tool.confinedReason = live.appliedGate === true
      ? `${live.name} stays read-only until the reviewer answers the plan. Send again after the verdict.`
      : `${live.name} runs inside its own folder at this Bot's level, so an approval cannot run ${tool.title} outside it. Raise the Bot's level to Full access to run it.`.replace(/\s+/g, ' ').slice(0, 300)
    live.confinedReason = tool.confinedReason
    return CONFINED
  }
  const lasting = options.find(option => option.kind === 'allow_always')
  if (lasting !== undefined && !options.some(option => option.kind === 'allow_once')) {
    // A one-time yes is never sent as the agent's lasting allow (#1718): refuse with no dialog
    // and say why in the call's result.
    const name = typeof lasting.name === 'string' ? lasting.name.trim() : ''
    tool.lastingReason = `${live.name} offered to allow ${tool.title} only from now on${name ? ` ("${name}")` : ''}, not just once, so Automagik did not approve it.`.replace(/\s+/g, ' ').slice(0, 300)
    return LASTING_ONLY
  }
  const approval = host.approval()
  if (!approval || !exec.agent) return 'unavailable'
  if (fullAccess(approval, exec.agent.session, host.sandboxPolicy?.(), host.permissionPresets?.())) return 'allowed-once'
  // At Auto, the reviewer (or the person in its denial dialog) already answered for this
  // execution. That answer covers only the first question, at the same level, about the call
  // the reviewer read: both the question's snapshot and the call now must match its logged
  // arguments. The body's args can have been replaced after review. Never make a standing
  // allow_always rule from this answer; a missing proof or a throw asks as before.
  try { if (reviewHolds(host, live, tool, exec, permission, record)) return 'allowed-once' } catch {}
  const asking = tool.permission?.title
  const reason = `${live.name}: ${asking && asking !== tool.title ? `${asking.replace(/\?$/, '')}: ` : ''}${tool.title}`
  let mirrorCall
  try {
    const { id, title, kind, input, locations } = callArguments(tool)
    // Plain JSON: DSH passes an approval nobody here answers on to its remote approval card only as lossless JSON (dsh-api-gateway
    // projectRemoteEventRequest), and a member left undefined (`locations` of a call that has none) fails that dispatch: the call
    // would be cancelled with no card.
    mirrorCall = JSON.parse(JSON.stringify({ id, title, kind, input, locations, allowOnce: tool.permission?.options?.some(option => option.kind === 'allow_once') === true }))
  } catch {
    // Unreadable call details leave the question for the person.
  }
  try {
    const callId = review ? exec.callId : `${exec.callId}:child:${tool.id}`
    const outcome = await approval.request({ agent: exec.agent, toolName: TOOL_NAME, callId, reason, displayReason: { en: reason }, signal, ...(mirrorCall === undefined ? {} : { mirrorCall }) })
    // Auto's judge refused it (bots-dsh auto-judge.js sets `mirrorCall.judged`): the call's result says so (section 4).
    tool.refusedReason = outcome === 'rejected' && typeof mirrorCall?.refused?.reason === 'string' ? mirrorCall.refused.reason : undefined
    tool.judgeReason = outcome === 'rejected' && typeof mirrorCall?.judged?.reason === 'string' ? mirrorCall.judged.reason : undefined
    return outcome
  } catch {
    return 'unavailable'
  }
}
