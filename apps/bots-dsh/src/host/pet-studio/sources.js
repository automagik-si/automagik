import { ENV_KEY_NOTE, OPENAI_IMAGE_MODEL } from '../imagegen.js'
import { DRAWING_UNAVAILABLE, refuse } from './references.js'

const CODEX = 'acp-codex'
const OPENAI = 'openai'
const CAN_DRAW = 'Draws and edits'
const SIGN_IN = 'Sign in to Codex from a Bot’s chat, then try again.'
const CONFIRM = 'Confirm its account in a Bot’s chat, then try again.'
const UPDATE = 'Update Automagik to draw and edit with Codex.'
const WINDOWS = "Codex drawing isn't available on Windows yet."
const CODEX_CHANGED = 'The Codex account changed. Start the image again.'
const ACP = [
  ['acp-antigravity', 'Antigravity', 'Not checked here yet'],
  ['acp-claude', 'Claude Code', "Can't draw"],
  ['acp-omp', 'omp', "Can't draw here"],
  ['acp-hermes', 'Hermes', "Can't draw or read here"],
]
const LEGACY = new Set(['llm-pi-ai/openai-codex', 'openai-codex'])
const row = (id, name, state, draws = false) => ({ id, name, tags: [state], draws, state })
const heldRefusal = held => refuse('Codex cannot draw here: ' + held)

function codexState(access, platform) {
  if (platform === 'win32') return WINDOWS
  if (access.reason === 'account') return CONFIRM
  if (access.unsupported || access.reason === 'unsupported' || (access.ready && !access.edits)) return UPDATE
  if (access.reason === 'config') return 'Codex could not load its configuration. Fix its configuration and try again.'
  if (access.reason === 'unreadable') return 'Codex could not be checked for safe drawing. Try again later.'
  return access.ready ? CAN_DRAW : SIGN_IN
}

function codexError(error) {
  if (!error?.code?.startsWith?.('acp/image-') || typeof error.message !== 'string') return DRAWING_UNAVAILABLE
  // ACP has two startup errors that can include infrastructure diagnostics. Keep those
  // diagnostics on the service side, without changing ACP's existing chat callers.
  if (/^Codex (?:cannot draw yet|did not start):/.test(error.message)) return 'Codex could not start drawing. Try again.'
  return error.message
}

export function createStudioSources({ rt, platform = process.platform }) {
  async function list() {
    let service
    try { service = rt.ctx?.get?.('acpAgents') } catch {}
    const [access, models, status] = await Promise.all([
      rt.images.studioSources(platform === 'win32' ? { kind: 'openai' } : undefined),
      rt.catalog({ fresh: true }),
      Promise.resolve().then(() => service?.status?.()).catch(() => undefined),
    ])
    const state = codexState(access.codex, platform)
    const codex = row(CODEX, 'Codex', state, state === CAN_DRAW)
    if (access.environmentKey) codex.note = ENV_KEY_NOTE
    const rows = [codex]
    if (access.openai) rows.push(row(OPENAI, 'OpenAI key · ' + OPENAI_IMAGE_MODEL, CAN_DRAW, true))
    for (const [id, name, tag] of ACP) {
      if (status?.agents?.some(agent => agent.id === id && agent.signedIn === true) ||
          models.some(model => model.provider === id && !model.needsSignIn && !model.needsAccount)) {
        rows.push(row(id, name, tag))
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

  async function bind(id) {
    if (id === CODEX) {
      const { accountGeneration } = await codexReady()
      const held = await rt.machineReservations?.imageGate?.(CODEX)
      if (held) throw heldRefusal(held)
      return { id, kind: 'codex', accountGeneration, nativeAlpha: false }
    }
    if (id === OPENAI) {
      const { openai, environmentKey } = await rt.images.studioSources({ kind: 'openai' })
      if (!openai) throw refuse('The OpenAI key is not configured.' + (environmentKey ? ' ' + ENV_KEY_NOTE + '.' : ''))
      return { id, kind: OPENAI, binding: openai, nativeAlpha: true }
    }
    throw refuse('Choose a drawing source that can draw and edit.')
  }

  async function run(bound, check, action) {
    if (bound.id !== CODEX) return action()
    const reservations = rt.machineReservations
    const done = reservations?.workStarted?.(CODEX)
    try {
      const held = await reservations?.imageGate?.(CODEX)
      if (held) throw heldRefusal(held)
      check()
      const { accountGeneration } = await codexReady()
      if (accountGeneration !== bound.accountGeneration) throw refuse(CODEX_CHANGED)
      return await action()
    } finally {
      done?.()
    }
  }

  async function draw(bound, options) {
    try {
      return await rt.images.drawOn(bound.kind, {
        ...options,
        ...(bound.id === CODEX ? { accountGeneration: bound.accountGeneration, admitted: true }
          : { binding: bound.binding, background: 'transparent' }),
      })
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason
      if (error?.reason === 'codex-access') {
        await codexReady()
        throw refuse(CODEX_CHANGED)
      }
      if (error?.code === 'bot/refused') throw error
      throw refuse(bound.id === CODEX ? codexError(error) : DRAWING_UNAVAILABLE)
    }
  }

  return { list, bind, run, draw }
}
