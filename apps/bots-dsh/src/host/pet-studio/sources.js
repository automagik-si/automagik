import { ENV_KEY_NOTE, GEMINI_IMAGE_MODEL, OPENAI_IMAGE_MODEL } from '../imagegen.js'
import { DRAWING_UNAVAILABLE, refuse } from './references.js'

const CODEX = 'acp-codex'
const OPENAI = 'openai'
const AGY = 'acp-antigravity'
const GOOGLE = 'llm-pi-ai/google'
const CAN_DRAW = 'Draws and edits'
const SIGN_IN = 'Sign in to Codex from a Bot’s chat, then try again.'
const CONFIRM = 'Confirm its account in a Bot’s chat, then try again.'
const UPDATE = 'Update Automagik to draw and edit with Codex.'
const WINDOWS = "Codex drawing isn't available on Windows yet."
const CODEX_CHANGED = 'The Codex account changed. Start the image again.'
const AGY_CHANGED = 'The Antigravity account changed. Start the image again.'
const UNCHECKED = 'Not checked here yet'
const ACP = [
  [AGY, 'Antigravity', UNCHECKED],
  ['acp-claude', 'Claude Code', "Can't draw"],
  ['acp-omp', 'omp', "Can't draw here"],
  ['acp-hermes', 'Hermes', "Can't draw or read here"],
]
const LEGACY = new Set(['llm-pi-ai/openai-codex', 'openai-codex'])
const row = (id, name, state, draws = false) => ({ id, name, tags: [state], draws, state })
const heldRefusal = (id, held) => refuse((id === AGY ? 'Antigravity' : 'Codex') + ' cannot draw here: ' + held)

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

export function createStudioSources({ rt, platform = process.platform }) {
  function acpService() {
    try { return rt.ctx?.get?.('acpAgents') } catch { return undefined }
  }

  const agyAccess = service => Promise.resolve().then(() => service?.agyImageAccess?.()).catch(() => undefined)

  async function list(models, service) {
    const [access, status, agy, google] = await Promise.all([
      rt.images.studioSources(platform === 'win32' ? { kind: 'openai' } : undefined),
      Promise.resolve().then(() => service?.status?.()).catch(() => undefined),
      agyAccess(service),
      rt.images.studioGoogle?.(),
    ])
    const state = codexState(access.codex, platform)
    const codex = row(CODEX, 'Codex', state, state === CAN_DRAW)
    if (access.environmentKey) codex.note = ENV_KEY_NOTE
    const rows = [codex]
    if (access.openai) rows.push(row(OPENAI, 'OpenAI key · ' + OPENAI_IMAGE_MODEL, CAN_DRAW, true))
    if (google) rows.push(row(GOOGLE, 'Google key · ' + GEMINI_IMAGE_MODEL, CAN_DRAW, true))
    for (const [id, name, tag] of ACP) {
      if ((id === AGY && (agy?.ready || agy?.signedIn)) ||
          status?.agents?.some(agent => agent.id === id && agent.signedIn === true) ||
          models.some(model => model.provider === id && !model.needsSignIn && !model.needsAccount)) {
        const state = id === AGY ? agyState(service, agy) : tag
        rows.push(row(id, name, state, state === CAN_DRAW))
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
    return { sources: [...rows.filter(source => source.draws), ...rows.filter(source => !source.draws)] }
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

  async function bind(id) {
    if (id === CODEX || id === AGY) {
      const { accountGeneration } = await (id === CODEX ? codexReady() : agyReady())
      const held = await rt.machineReservations?.imageGate?.(id)
      if (held) throw heldRefusal(id, held)
      return { id, kind: id === CODEX ? 'codex' : 'antigravity', accountGeneration, nativeAlpha: false }
    }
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

  async function run(bound, check, action) {
    const { id } = bound
    if (id !== CODEX && id !== AGY) return action()
    const reservations = rt.machineReservations
    const done = reservations?.workStarted?.(id)
    try {
      const held = await reservations?.imageGate?.(id)
      if (held) throw heldRefusal(id, held)
      check()
      const { accountGeneration } = await (id === CODEX ? codexReady() : agyReady())
      if (accountGeneration !== bound.accountGeneration) throw refuse(id === CODEX ? CODEX_CHANGED : AGY_CHANGED)
      return await action()
    } finally {
      done?.()
    }
  }

  async function draw(bound, options) {
    try {
      if (bound.id === AGY) {
        const { prompt, size, input, signal, check } = options
        const { service, accountGeneration } = await agyReady()
        if (accountGeneration !== bound.accountGeneration) throw refuse(AGY_CHANGED)
        const held = await rt.machineReservations?.held?.(AGY)
        if (held) throw heldRefusal(AGY, held)
        check()
        return await (input
          ? service.agyEditImage({ prompt, size, signal, accountGeneration,
              image: { base64: input.data.toString('base64'), mimeType: input.mediaType } })
          : service.agyGenerateImage({ prompt, size, signal, accountGeneration }))
      }
      return await rt.images.drawOn(bound.kind, {
        ...options,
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

  return { list, bind, run, draw }
}
