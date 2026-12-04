import { abortable } from '../attachment-text.js'
import { connected, READ_CHECK_MS } from './reader.js'
import { ENV_KEY_NOTE, GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL } from '../imagegen.js'
import { DRAWING_UNAVAILABLE, refuse } from './references.js'
import { drawSvg } from './svg-draw.js'

const CODEX = 'acp-codex'
const OPENAI = 'openai'
export const AGY = 'acp-antigravity'
export const CLAUDE = 'acp-claude'
const CLAUDE_NAME = 'Claude Code'
const GOOGLE = 'llm-pi-ai/google'
const CAN_DRAW = 'Draws and edits'
const SIGN_IN = 'Sign in to Codex from a Bot’s chat, then try again.'
const CONFIRM = 'Confirm its account in a Bot’s chat, then try again.'
const UPDATE = 'Update Automagik to draw and edit with Codex.'
const WINDOWS = "Codex drawing isn't available on Windows yet."
const CODEX_CHANGED = 'The Codex account changed. Start the image again.'
const AGY_CHANGED = 'The Antigravity account changed. Start the image again.'
const UNCHECKED = 'Not checked here yet'
const CHECKING = 'Checking…'
export const DRAW_CHECK_PROVIDERS = new Set([CODEX, AGY, CLAUDE])
const ACP = [
  [AGY, 'Antigravity', UNCHECKED],
  [CLAUDE, CLAUDE_NAME, "Can't draw"],
  ['acp-omp', 'omp', "Can't draw here"],
  ['acp-hermes', 'Hermes', "Can't draw or read here"],
]
const LEGACY = new Set(['llm-pi-ai/openai-codex', 'openai-codex'])
const row = (id, name, state, draws = false) => ({ id, name, tags: [state], draws, state })
const unchecked = (id, name) => ({ ...row(id, name, UNCHECKED), retry: true })
const inCatalog = (models, provider) => models.some(model => model.provider === provider && !model.needsSignIn && !model.needsAccount)
const signedIn = (status, provider) => status?.agents?.some(agent => agent.id === provider && agent.signedIn === true)
const heldRefusal = (id, held) => refuse(id === CLAUDE ? CLAUDE_NAME + ' · ' + held
  : (id === AGY ? 'Antigravity' : 'Codex') + ' cannot draw here: ' + held)

const claudeSupport = service => typeof service?.answerReview === 'function' && typeof service?.asideImageSupport === 'function'

export function claudeDrawer(readers, service) {
  if (!claudeSupport(service)) return row(CLAUDE, CLAUDE_NAME, "Can't draw")
  if (readers.some(reader => reader.reads)) return row(CLAUDE, CLAUDE_NAME, CAN_DRAW, true)
  if (readers.some(reader => reader.pending)) return { ...row(CLAUDE, CLAUDE_NAME, CHECKING), pending: true }
  if (readers.some(reader => reader.retry)) return unchecked(CLAUDE, CLAUDE_NAME)
  return row(CLAUDE, CLAUDE_NAME, "Can't draw")
}

function codexState(access, platform) {
  if (platform === 'win32') return WINDOWS
  if (access.reason === 'account') return CONFIRM
  if (access.unsupported || access.reason === 'unsupported' || (access.ready && !access.edits)) return UPDATE
  if (access.reason === 'config') return 'Codex could not load its configuration. Fix its configuration and try again.'
  if (access.reason === 'unreadable') return 'Codex could not be checked for safe drawing. Try again later.'
  return access.ready ? CAN_DRAW : SIGN_IN
}

function acpImageError(error) {
  if (!error?.code?.startsWith?.('acp/image-') || typeof error.message !== 'string') return DRAWING_UNAVAILABLE
  // ACP has two startup errors that can include infrastructure diagnostics. Keep those
  // diagnostics on the service side, without changing ACP's existing chat callers.
  if (/^Codex (?:cannot draw yet|did not start):/.test(error.message)) return 'Codex could not start drawing. Try again.'
  if (/^Antigravity (?:cannot draw yet|did not start|could not start drawing):/.test(error.message)) {
    return 'Antigravity could not start drawing. Try again.'
  }
  return error.message
}

function agyState(service, access) {
  if (access?.ready === true && typeof service.agyGenerateImage === 'function' && typeof service.agyEditImage === 'function') return CAN_DRAW
  if (access?.reason === 'account') return CONFIRM
  if (access?.reason === 'unchecked' || access?.reason === 'unsupported' || !access) return UNCHECKED
  return access.signedIn === false ? 'Sign in to Antigravity from a Bot’s chat, then try again.' : UNCHECKED
}

export function createStudioSources({ rt, platform = process.platform, within }) {
  function acpService() {
    try { return rt.ctx?.get?.('acpAgents') } catch { return undefined }
  }

  const agyAccess = service => Promise.resolve().then(() => service?.agyImageAccess?.()).catch(() => undefined)
  const agentStatus = (service, ms = 2_000) => within(ms, () => service?.status?.()).catch(() => undefined)

  async function quick(models, service, partMs = 2_000) {
    const [openai, status, google] = await Promise.all([
      within(partMs, async () => {
        const access = await rt.images.studioSources({ kind: 'openai' })
        return {
          source: access.openai ? row(OPENAI, 'OpenAI key · ' + OPENAI_IMAGE_MODEL, CAN_DRAW, true) : undefined,
          note: access.environmentKey ? ENV_KEY_NOTE : undefined,
        }
      }).catch(() => ({ source: unchecked(OPENAI, 'OpenAI key · ' + OPENAI_IMAGE_MODEL) })),
      agentStatus(service, partMs),
      within(partMs, async () => await rt.images.studioGoogle?.()
        ? row(GOOGLE, 'Google key · ' + GEMINI_IMAGE_MODEL, CAN_DRAW, true) : undefined)
        .catch(() => unchecked(GOOGLE, 'Google key · ' + GEMINI_IMAGE_MODEL)),
    ])
    const codex = platform === 'win32' ? row(CODEX, 'Codex', WINDOWS)
      : { ...row(CODEX, 'Codex', CHECKING), pending: true }
    if (openai.note) codex.note = openai.note
    const rows = [codex]
    if (signedIn(status, AGY) || inCatalog(models, AGY)) {
      rows.push({ ...row(AGY, 'Antigravity', CHECKING), pending: true })
    }
    if (openai.source) rows.push(openai.source)
    if (google) rows.push(google)
    for (const [id, name, tag] of ACP) {
      if (id !== AGY && (signedIn(status, id) || inCatalog(models, id))) {
        rows.push(id === CLAUDE && claudeSupport(service)
          ? { ...row(id, name, CHECKING), pending: true } : row(id, name, tag))
      }
    }
    const seen = new Set(rows.map(source => source.id))
    for (const model of models) {
      const id = model.provider
      if (typeof id !== 'string' || id.startsWith('acp-') || seen.has(id) || LEGACY.has(id) ||
          model.needsKey || model.needsSignIn || model.needsAccount || model.route?.connectedBy === 'hermes-remote') continue
      seen.add(id)
      rows.push(row(id, model.providerName ?? id, "Can't draw"))
    }
    return { sources: rows }
  }

  async function check(provider, models, service) {
    if (provider === CODEX) {
      if (platform === 'win32') return { sources: [row(CODEX, 'Codex', WINDOWS)] }
      const codex = await within(45_000, async () => {
        const { codex } = await rt.images.studioSources({ kind: 'codex' })
        const state = codexState(codex, platform)
        return row(CODEX, 'Codex', state, state === CAN_DRAW)
      }).catch(() => unchecked(CODEX, 'Codex'))
      return { sources: [codex] }
    }
    const agy = await within(20_000, async () => {
      const access = await service?.agyImageAccess?.()
      if (!access?.ready && !access?.signedIn && !inCatalog(models, AGY) &&
          (access?.signedIn === false || !signedIn(await agentStatus(service), AGY))) return undefined
      const state = agyState(service, access)
      return state === UNCHECKED ? unchecked(AGY, 'Antigravity') : row(AGY, 'Antigravity', state, state === CAN_DRAW)
    }).catch(() => unchecked(AGY, 'Antigravity'))
    return { sources: agy ? [agy] : [] }
  }

  async function list(models, service, initial = quick(models, service)) {
    const providers = [CODEX, AGY]
    const [first, ...checks] = await Promise.allSettled([initial, ...providers.map(provider => check(provider, models, service))])
    if (first.status === 'rejected') throw first.reason
    const rows = new Map(providers.map(id => [id, undefined]))
    for (const row of first.value.sources) rows.set(row.id, row)
    for (const [index, id] of providers.entries()) {
      const result = checks[index]
      if (result.status === 'rejected') continue
      const [source] = result.value.sources
      const note = rows.get(id)?.note
      if (source) rows.set(id, { ...source, ...(note ? { note } : {}) })
      else rows.delete(id)
    }
    return { sources: [...rows.values()].filter(Boolean).sort((a, b) => Number(b.draws) - Number(a.draws)) }
  }

  async function codexReady() {
    if (platform === 'win32') throw refuse(WINDOWS)
    const { codex } = await rt.images.studioSources({ kind: 'codex' })
    const state = codexState(codex, platform)
    if (state !== CAN_DRAW) throw refuse(state)
    return codex
  }

  async function agyReady() {
    const service = acpService()
    const access = await agyAccess(service)
    const state = agyState(service, access)
    if (state !== CAN_DRAW) throw refuse(state)
    return { service, accountGeneration: access.accountGeneration }
  }

  async function bind(id, { model, effort } = {}) {
    if (id === CLAUDE) {
      const service = acpService()
      if (!claudeSupport(service) || typeof model !== 'string') throw refuse(DRAWING_UNAVAILABLE)
      return { id, service, accountGeneration: service.asideAccountGeneration?.(id),
        model, effort, nativeAlpha: true, reviewBinding: {} }
    }
    if (id === CODEX || id === AGY) {
      if (model !== undefined) {
        if (typeof model !== 'string') throw refuse(DRAWING_UNAVAILABLE)
        const held = rt.cachedCatalog?.()
        const models = held?.length ? held : await rt.catalog()
        const ref = id + '/' + model
        if (!models.some(row => row.provider === id && row.id === model && connected(row)) ||
            (effort !== undefined && !(await rt.reasoningOf?.(ref))?.efforts?.some(level => level.id === effort))) {
          throw refuse(DRAWING_UNAVAILABLE)
        }
      } else if (effort !== undefined) throw refuse(DRAWING_UNAVAILABLE)
      const { accountGeneration } = await (id === CODEX ? codexReady() : agyReady())
      const held = await rt.machineReservations?.imageGate?.(id)
      if (held) throw heldRefusal(id, held)
      return { id, kind: id === CODEX ? 'codex' : 'antigravity', accountGeneration, model, effort, nativeAlpha: false }
    }
    if (model !== undefined || effort !== undefined) throw refuse(DRAWING_UNAVAILABLE)
    if (id === OPENAI) {
      const { openai, environmentKey } = await rt.images.studioSources({ kind: 'openai' })
      if (!openai) throw refuse('The OpenAI key is not configured.' + (environmentKey ? ' ' + ENV_KEY_NOTE + '.' : ''))
      return { id, kind: OPENAI, binding: openai, nativeAlpha: true }
    }
    if (id === GOOGLE) {
      const binding = await rt.images.studioGoogle?.()
      if (!binding) throw refuse('The Google key is not configured.')
      return { id, kind: 'google', binding, nativeAlpha: false }
    }
    throw refuse('Choose a drawing source that can draw and edit.')
  }

  function checkClaude(bound, check) {
    check()
    const service = acpService()
    if (service !== bound.service || service.asideAccountGeneration?.(CLAUDE) !== bound.accountGeneration) {
      throw refuse(DRAWING_UNAVAILABLE)
    }
    const held = rt.machineReservations?.held?.(CLAUDE)
    if (held) throw heldRefusal(CLAUDE, held)
  }

  async function run(bound, check, action, signal) {
    const { id } = bound
    if (id !== CODEX && id !== AGY && id !== CLAUDE) return action()
    const reservations = rt.machineReservations
    const done = reservations?.workStarted?.(id)
    try {
      const held = id === CLAUDE
        ? await abortable(() => reservations?.imageGate?.(id, { signal }), signal)
        : await reservations?.imageGate?.(id)
      if (held) throw heldRefusal(id, held)
      check()
      if (id === CLAUDE) {
        checkClaude(bound, check)
        const models = await abortable(() => rt.catalog({ fresh: true }), signal)
        if (!models.some(row => row.provider === id && row.id === bound.model && connected(row)) ||
            (bound.effort !== undefined &&
              !(await abortable(() => rt.reasoningOf?.(id + '/' + bound.model), signal))?.efforts?.some(level => level.id === bound.effort))) {
          throw refuse(DRAWING_UNAVAILABLE)
        }
        checkClaude(bound, check)
        if (await bound.service.asideImageSupport(id, 'review', { timeoutMs: READ_CHECK_MS, signal }) !== true) {
          throw refuse(DRAWING_UNAVAILABLE)
        }
        checkClaude(bound, check)
        return await action()
      }
      const { accountGeneration } = await (id === CODEX ? codexReady() : agyReady())
      if (accountGeneration !== bound.accountGeneration) throw refuse(id === CODEX ? CODEX_CHANGED : AGY_CHANGED)
      return await action()
    } finally {
      done?.()
    }
  }

  async function draw(bound, options) {
    const { model, effort } = bound
    const selection = { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) }
    try {
      if (bound.id === CLAUDE) {
        const check = () => checkClaude(bound, options.check)
        check()
        return await drawSvg({ ...options, ...selection, service: bound.service, accountGeneration: bound.accountGeneration,
          binding: bound.reviewBinding, check,
          admit: async () => {
            const held = await abortable(() => rt.machineReservations?.imageGate?.(CLAUDE, { signal: options.signal }), options.signal)
            if (held) throw heldRefusal(CLAUDE, held)
            check()
          },
        })
      }
      if (bound.id === AGY) {
        const { prompt, size, input, signal, check } = options
        const { service, accountGeneration } = await agyReady()
        if (accountGeneration !== bound.accountGeneration) throw refuse(AGY_CHANGED)
        const held = await rt.machineReservations?.held?.(AGY)
        if (held) throw heldRefusal(AGY, held)
        check()
        return await (input
          ? service.agyEditImage({ prompt, size, signal, accountGeneration, ...selection,
              image: { base64: input.data.toString('base64'), mimeType: input.mediaType } })
          : service.agyGenerateImage({ prompt, size, signal, accountGeneration, ...selection }))
      }
      return await rt.images.drawOn(bound.kind, {
        ...options, ...selection,
        ...(bound.id === CODEX ? { accountGeneration: bound.accountGeneration, admitted: true }
          : { binding: bound.binding, ...(bound.nativeAlpha ? { background: 'transparent' } : {}) }),
      })
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason
      if (error?.reason === 'codex-access') {
        await codexReady()
        throw refuse(CODEX_CHANGED)
      }
      if (error?.code === 'bot/refused') throw error
      throw refuse(bound.id === CODEX || bound.id === AGY ? acpImageError(error) : DRAWING_UNAVAILABLE)
    }
  }

  return { quick, check, list, bind, run, draw }
}
