// Background one-shot model turns shared by memory, learning, and other host
// modules: tries the Bot's own model (directly or through ACP aside), then
// falls back to the configured background route.
import { NO_BOT_RUNNER } from './bot-runner.js'
import { assembleLlmStream, QUOTA_CODES } from './models.js'
import { splitRef } from './text.js'

export const MODEL_TIMEOUT_MS = 120_000
export const NO_MODEL = 'memory/no-model'
export const MODEL_FAILED = 'memory/model-failed'

const SUMMARY_MAX_TOKENS = 16_384
const SUMMARY_RETRY_MAX_TOKENS = 32_768

export const staleShot = () => Object.assign(new Error('The memory request changed'), { code: 'bot/stale' })
export const terminalShot = error => error?.cancelled === true
  || [NO_BOT_RUNNER, 'bot/stale', 'bot/shell'].includes(error?.code)

// What a failure may say. A log line and a foreign failure (the file system, a provider) give
// a code only: their own words can quote a path, an entry or a provider's reply. Memory's own
// refusals carry a `memory/` code and keep their sentence for the Bot and the panel.
export const failureCode = (error, kind = 'error') => (typeof error?.code === 'string' && /^[\w./-]{1,40}$/.test(error.code) ? error.code : kind)
export const ownFailure = error => typeof error?.code === 'string' && error.code.startsWith('memory/')
export const modelFailure = message => Object.assign(new Error(message), { code: MODEL_FAILED })
export const failureText = (error, kind = 'error') => (ownFailure(error) ? String(error.message) : failureCode(error, kind))

export const noModel = () => Object.assign(
  new Error('No model can run memory review. Pick a background model in Settings, or add a model in Harness settings.'),
  { code: NO_MODEL },
)

function providerFailure(failure) {
  const code = failureCode(failure, '')
  const status = Number.isInteger(failure?.status) ? failure.status : ''
  const label = [code, status].filter(Boolean).join(' ')
  return Object.assign(modelFailure(`The provider returned an error${label ? ` (${label})` : ''}`),
    { providerCode: code })
}

// Provider diagnostics can quote the request. Keep only the structured code.
const answerFailure = error => (ownFailure(error) ? error : modelFailure(`The model could not answer (${failureCode(error, 'provider error')}).`))

export function install(rt) {
  if (typeof rt.botShot === 'function' && typeof rt.shotSession === 'function') return
  const { ctx } = rt

  async function oneShot(route, system, text, tag, sessionId, dispatch) {
    rt.assertBotRunnerProvider?.(route.provider, sessionId)
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
    const efforts = info?.reasoning?.efforts ?? []
    // Thinking counts against the same output budget as the answer, so ask for
    // the least the model offers: 'off' when it has one, else its lowest level.
    const effort = efforts.some(entry => entry.id === 'off') ? 'off' : efforts.at(0)?.id
    // The adapter's default guides the first request. An explicit retry budget
    // can exceed that default when a thinking model ran out of room.
    const first = Math.min(info?.defaultMaxTokens ?? SUMMARY_MAX_TOKENS, SUMMARY_MAX_TOKENS)
    const retry = first < SUMMARY_MAX_TOKENS ? SUMMARY_MAX_TOKENS : SUMMARY_RETRY_MAX_TOKENS
    const budgets = [first, retry]
    const messages = [{ role: 'user', content: [{ type: 'text', text }] }]
    if (tag !== undefined) rt.tagUsage?.(messages, tag)
    const timedOut = () => modelFailure('The model call timed out.')
    let lastKind = 'stop'
    for (let attempt = 0; attempt < budgets.length; attempt += 1) {
      const maxTokens = budgets[attempt]
      const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS)
      const signal = AbortSignal.any([dispatch.signal, timeout])
      const callOptions = {
        provider: route.provider,
        model: route.model,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        purpose: 'compaction',
        tools: [],
        system,
        messages,
        maxTokens,
        signal,
      }
      const attemptDispatch = {
        ...dispatch,
        check: () => {
          dispatch.check()
          signal.throwIfAborted()
        },
      }
      let assembler
      try {
        assembler = await (rt.assembleLlm
          ? rt.assembleLlm(callOptions, { dispatch: attemptDispatch })
          : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff, dispatch: attemptDispatch }))
      } catch (error) {
        dispatch.signal.throwIfAborted()
        if (timeout.aborted && (error === signal.reason || error?.cancelled === true)) throw timedOut()
        const failure = error?.failure ?? error
        if (terminalShot(error) || !QUOTA_CODES.has(failure?.code)) throw error
        throw providerFailure(failure)
      }
      dispatch.signal.throwIfAborted()
      const finish = assembler.finish
      if (timeout.aborted && !QUOTA_CODES.has(finish.failure?.code)) throw timedOut()
      if (finish.kind === 'aborted') {
        throw Object.assign(modelFailure('The model call was aborted.'), { cancelled: true })
      }
      if (finish.kind === 'error') {
        const failure = finish.failure
        // A gateway can report empty output as 502. The pi-ai adapter
        // classifies 5xx as SERVER without preserving the HTTP status.
        const mayBeEmpty = failure?.code === 'EMPTY_RESPONSE' || failure?.status === 502
          || (failure?.code === 'SERVER' && failure.status === undefined)
        if (QUOTA_CODES.has(failure?.code) || attempt !== 0 || !mayBeEmpty) {
          throw providerFailure(failure)
        }
        continue
      }
      const reply = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
      if (finish.kind !== 'max-tokens' && reply !== '') return reply
      // Drop the incomplete reply and try once with more output room.
      lastKind = finish.kind
    }
    const where = `${budgets.join(' and ')} output tokens`
    throw modelFailure(lastKind === 'max-tokens'
      ? `The model's answer was cut off at ${where}; no complete answer was written`
      : `The model wrote nothing within ${where}; no complete answer was written`)
  }

  const asideRuns = new Map()
  const asideAborts = new Map()
  const foreground = new Set()
  const lifetime = new AbortController()
  ctx.on('agent/status', ({ agent, status }) => {
    const chat = agent?.id
    if (status === 'idle') foreground.delete(chat)
    else if (asideAborts.has(chat) || rt.chatOwners.has(chat)) {
      foreground.add(chat)
      asideAborts.get(chat)?.abort()
    }
  })
  ctx.effect(() => () => lifetime.abort(), 'omni-ui: memory answers')

  const busy = chat => foreground.has(chat) || rt.live?.get?.(chat)?.turn !== undefined
  const stopped = () => Object.assign(new Error('The memory session stopped.'), {
    code: 'acp/aside-stopped',
  })
  const reserved = () => Object.assign(new Error('The account is reserved.'), {
    code: 'acp/aside-unavailable',
  })

  async function acpShot(acp, bot, ref, route, chat, sessionId, system, text, dispatch, onAdmitted) {
    if (chat === undefined || busy(chat)) return undefined
    const effort = bot.effort
    const accountGeneration = acp.asideAccountGeneration?.(route.provider)
    const previous = asideRuns.get(bot.id) ?? Promise.resolve()
    const slot = Promise.withResolvers()
    const tail = previous.then(() => slot.promise)
    asideRuns.set(bot.id, tail)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifetime.signal,
      AbortSignal.timeout(MODEL_TIMEOUT_MS), ...(dispatch?.signal ? [dispatch.signal] : [])])
    let releaseWork
    let onAbort
    try {
      await Promise.race([previous, new Promise((_, reject) => {
        onAbort = () => reject(stopped())
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      })])
      asideAborts.set(chat, controller)
      const reservations = rt.machineReservations
      let prepared = false
      const check = () => {
        if (lifetime.signal.aborted || dispatch?.signal?.aborted) throw staleShot()
        if (acp.asideAccountGeneration?.(route.provider) !== accountGeneration) {
          throw Object.assign(new Error('The Bot account changed.'), { code: 'acp/aside-signed-out' })
        }
        const current = rt.botOf(bot.id)
        if (!current || current.model !== ref || current.effort !== effort || rt.chatOf(bot.id) !== chat
          || rt.switchingChat?.(bot.id) || rt.hostOwned(current)) throw staleShot()
        rt.assertShellChoice?.(chat, bot.id)
        if (current.shell === false) throw Object.assign(staleShot(), { code: 'bot/shell' })
        rt.assertBotRunnerProvider?.(route.provider, chat)
        rt.assertBotRunnerProvider?.(route.provider, sessionId)
        if (prepared) dispatch?.check?.()
        if (signal.aborted || busy(chat)) throw stopped()
        if (rt.quotaHeld?.(route.provider) || reservations?.held?.(route.provider)) throw reserved()
      }
      const prepare = async () => {
        check()
        await dispatch?.prepare?.()
        prepared = true
        check()
      }
      check()
      releaseWork = reservations?.workStarted?.(route.provider)
      const answer = await acp.answerAside({
        ...route, effort, signal, accountGeneration, timeoutMs: MODEL_TIMEOUT_MS,
        check, prepare,
        admit: async () => {
          await prepare()
          if (await reservations?.imageGate?.(route.provider)) throw reserved()
          check()
        },
        readPrompt: () => {
          check()
          onAdmitted()
          const fields = { system, messages: [{ role: 'user', content: [{ type: 'text', text }] }] }
          const masked = rt.redactModelFields?.(fields) ?? fields
          return { system: masked.system, text: masked.messages[0].content[0].text }
        },
      })
      check()
      if (typeof answer?.text !== 'string' || answer.text.trim() === '') {
        throw modelFailure('The memory session wrote nothing.')
      }
      return answer
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (asideAborts.get(chat) === controller) asideAborts.delete(chat)
      releaseWork?.()
      slot.resolve()
      if (asideRuns.get(bot.id) === tail) void tail.then(() => {
        if (asideRuns.get(bot.id) === tail) asideRuns.delete(bot.id)
      })
    }
  }

  const shotSession = (bot, tag) => rt.botRunnerRequired === undefined ? tag?.sessionId : rt.chatOf(bot.id)

  async function botShot(bot, system, text, tag, dispatch, backgroundOnly = false) {
    const sessionId = shotSession(bot, tag)
    const chat = rt.chatOf(bot.id)
    const signal = dispatch?.signal ? AbortSignal.any([lifetime.signal, dispatch.signal]) : lifetime.signal
    const checkActive = () => { if (signal.aborted) throw staleShot() }
    checkActive()
    rt.assertShellChoice?.(sessionId ?? chat, bot.id)
    const mine = backgroundOnly ? undefined : await rt.memoryModel(bot)
    const own = splitRef(mine)
    let acp
    if (own?.provider.startsWith('acp-')) {
      try { acp = ctx.get?.('acpAgents') } catch {}
    }
    const hidden = typeof acp?.answerAside === 'function' && acp.supportsAside?.(own.provider) !== false
    const eligible = own !== undefined && (hidden || rt.answersAside(mine))
    let ownAdmitted = eligible && !hidden
    const failures = []
    let quota = false
    let ownFailureCode
    const record = (ref, provider, error, isOwn = false) => {
      checkActive()
      if (terminalShot(error)) throw error
      if (error?.code === 'acp/aside-stopped') return
      if (QUOTA_CODES.has(error?.providerCode ?? error?.code)) {
        rt.noteAsideQuota(provider)
        quota = true
      } else if (isOwn) {
        ownFailureCode = failureCode({ code: error?.providerCode || error?.code })
      }
      failures.push({ ref, error })
    }
    const answered = (route, reply, via) => {
      rt.clearAsideQuota(route.provider)
      dispatch?.onAnswer?.(route, via)
      return reply
    }
    const dispatchNative = {
      signal,
      prepare: dispatch?.prepare,
      check: () => {
        checkActive()
        rt.assertShellChoice?.(sessionId ?? chat, bot.id)
        dispatch?.check?.()
      },
    }
    const native = (route, via) => oneShot(route, system, text, tag, sessionId, {
      ...dispatchNative,
      check: () => {
        dispatchNative.check()
        if (rt.quotaHeld(route.provider)) {
          throw modelFailure('The model account is out of quota.')
        }
      },
    }).then(reply => answered(route, reply, via))
    if (eligible && !rt.quotaHeld(own.provider)) {
      try {
        if (!hidden) return await native(own, 'own')
        const reply = await acpShot(acp, bot, mine, own, chat, sessionId, system, text, dispatch,
          () => { ownAdmitted = true })
        if (reply !== undefined) {
          return answered({ ...own, model: reply.model ?? own.model }, reply.text.trim(), 'own-acp')
        }
      } catch (error) {
        record(mine, own.provider, error, true)
      }
    }
    const background = await rt.memoryBackground(sessionId)
    const fallback = splitRef(background.ref)
    if (fallback !== undefined && !failures.some(failure => failure.ref === background.ref)) {
      try { return await native(fallback, 'background') } catch (error) {
        record(background.ref, fallback.provider, error)
      }
    }
    const next = failures.length ? await rt.memoryBackground(sessionId) : background
    const ownHold = eligible ? rt.quotaUntil(own.provider) : undefined
    // A supported ACP route can still refuse admission for this account or executable.
    const ownMayRun = ownAdmitted && !ownHold
    // The review can retry when either eligible route comes back, after its holder delay.
    const holds = [ownHold, next.retryAt].filter(Boolean)
    const retryAt = next.ref === undefined && !ownMayRun && holds.length
      ? Math.min(...holds) : undefined
    const error = failures.length > 1
      ? modelFailure(failures.map(({ ref, error }) => `${ref}: ${failureText(error, 'provider error')}`).join('; '))
      : failures.length === 1 ? answerFailure(failures[0].error)
        : retryAt ? modelFailure('The available model accounts are out of quota.') : noModel()
    throw Object.assign(error, { quota, retryAt, ownFailureCode })
  }

  Object.assign(rt, { botShot, shotSession })
}
