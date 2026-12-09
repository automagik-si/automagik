// The Sign in with Automagik ID card, for the Automagik Alex models (@automagik/alex-dsh). A Bot shows it
// in its own chat with connect_alex (host/tools.js), and Settings › Models carries the same card. It
// offers two ways in, in this order:
//   1. Sign in with Automagik ID: the host starts the device login (host/alex-login.js) and answers with
//      the Automagik ID link and the user code only. The card shows both and asks the host how it went
//      until the host has saved the key itself, the code expired, the sign-in was declined or cancelled.
//   2. Use an API key instead: a masked field whose value goes to the host (alex-login-key) and nowhere
//      else: never kept in the card's state, never shown, never in the chat or a tool result.
// The device code never reaches this page: only the link, the user code and the state do, and the card
// keeps only those fields of what the host answers.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { CheckIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { CellEmpty } from './cell-empty.js'
import { KeyIcon, MaskedInput } from './secret-card.js'

// The host's answer to a connect_alex call it accepted; anything else is a refusal or a note.
export const SHOWN = /^Showing the Sign in with Automagik ID card\b/
const POLL_MS = 2000
const ENDED = new Set(['expired', 'denied', 'cancelled', 'failed'])
const KEY_LABEL = 'Automagik Alex API key'

// What the card keeps of a host view: its state, the attempt, and while waiting the link and the code.
export function viewPatch(view) {
  if (view?.available === false) return { phase: 'unavailable' }
  if (view?.connected === true || view?.state === 'connected') return { phase: 'connected', attemptId: undefined, userCode: undefined, verificationUri: undefined, error: undefined }
  if (view?.state === 'waiting' && typeof view.userCode === 'string' && typeof view.verificationUri === 'string') {
    return { phase: 'waiting', attemptId: view.attemptId, userCode: view.userCode, verificationUri: view.verificationUri, error: undefined }
  }
  if (ENDED.has(view?.state)) {
    return { phase: view.state, attemptId: undefined, userCode: undefined, verificationUri: undefined,
      error: typeof view.error === 'string' ? view.error : undefined }
  }
  return { phase: 'idle', attemptId: undefined, userCode: undefined, verificationUri: undefined }
}

export async function probe(actions, signal) {
  try { return viewPatch(await actions.alexLoginStatus(undefined, signal)) } catch { return { phase: 'idle' } }
}

export async function startLogin(actions, update) {
  update({ phase: 'starting', error: undefined })
  try {
    const patch = viewPatch(await actions.alexLoginStart())
    update(patch)
    if (patch.phase === 'connected') actions.refreshModels?.()
  } catch (error) {
    update({ phase: 'failed', error: hostText(String(error?.message ?? '')) || t('Request failed') })
  }
}

// One look at the attempt; the card asks again while it is still waiting.
export async function pollLogin(actions, update, attemptId, signal) {
  let view
  try { view = await actions.alexLoginStatus(attemptId, signal) } catch { return 'waiting' }
  const patch = viewPatch(view)
  if (signal?.aborted) return patch.phase
  update(patch)
  if (patch.phase === 'connected') actions.refreshModels?.()
  return patch.phase
}

export async function cancelLogin(actions, update, attemptId) {
  try { update(viewPatch(await actions.alexLoginCancel(attemptId))) } catch { update({ phase: 'cancelled' }) }
}

// The key is read from the field, the field is emptied at once, and the value lives only in this call
// until it is handed to the host. Nothing here stores it, logs it or puts it in a message.
export async function submitKey(actions, update, input) {
  const key = String(input?.value ?? '').trim()
  if (input) input.value = ''
  if (key.length === 0) return update({ error: t('Enter your Automagik Alex API key.') })
  update({ phase: 'saving', error: undefined })
  try {
    await actions.alexLoginKey(key)
  } catch (error) {
    const message = String(error?.message ?? '')
    // The host never echoes the key; a message that did would still not be shown.
    return update({ phase: 'key', error: message === '' || message.includes(key) ? t('The key was refused.') : message })
  }
  actions.refreshModels?.()
  return update({ phase: 'connected', error: undefined })
}

const ENDED_TEXT = {
  expired: 'The sign-in code expired. Start again.',
  denied: 'The sign-in was declined on Automagik ID.',
  cancelled: 'The sign-in was cancelled.',
  failed: 'Sign-in with Automagik ID did not complete. Try again.',
}

function KeyForm({ state, update, keyInput, onSubmit }) {
  const busy = state.phase === 'saving'
  return h('form', { className: 'bt-bwcard-form', onSubmit: event => { event.preventDefault(); onSubmit() } },
    h('label', { className: 'bt-bwcard-field' },
      h('span', { className: 'bt-bwcard-label' }, t(KEY_LABEL)),
      h('span', { className: 'bt-q-field bt-secret-field bt-bwcard-token' },
        h(MaskedInput, { inputRef: keyInput, disabled: busy, onEnter: onSubmit, label: t(KEY_LABEL) }))),
    h('p', { className: 'bt-bwcard-hint' }, t('The key is saved in DSH’s credentials. Bots never see it, and it is never shown in the chat.')),
    state.error ? h('p', { className: 'bt-error bt-bwcard-error', role: 'alert' }, state.error) : null,
    h('div', { className: 'bt-bwcard-actions' },
      h('button', { type: 'submit', className: 'bt-q-submit', disabled: busy }, t(busy ? 'Connecting…' : 'Connect')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => update({ phase: 'idle', error: undefined }) }, t('Back'))))
}

function Waiting({ state, onCancel }) {
  return h('div', { className: 'bt-alexcard-wait' },
    h('p', { className: 'bt-bwcard-lead' }, t('Open the Automagik ID page, check that it shows this code, and confirm.')),
    h('a', { className: 'bt-alexcard-link', href: state.verificationUri, target: '_blank', rel: 'noopener noreferrer' }, t('Open Automagik ID ↗')),
    h('div', { className: 'bt-alexcard-code' },
      h('span', { className: 'bt-bwcard-label' }, t('Your code')),
      h('code', { className: 'bt-alexcard-usercode' }, state.userCode)),
    h('p', { className: 'bt-bwcard-hint', role: 'status' }, t('Waiting for you to confirm on Automagik ID…')),
    h('div', { className: 'bt-bwcard-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel'))))
}

export function AlexCard({ actions, note, inSettings = false, initial }) {
  const [state, setState] = useState(() => initial ?? { phase: 'checking' })
  const keyInput = useRef(null)
  const live = useRef(null)
  const update = patch => { if (live.current?.signal.aborted !== true) setState(previous => ({ ...previous, ...patch })) }
  useEffect(() => {
    const control = new AbortController()
    live.current = control
    if (state.phase === 'checking') void probe(actions, control.signal).then(update)
    return () => control.abort()
  }, [actions])
  // While waiting, ask the host how the sign-in goes; it polls Automagik ID and saves the key itself.
  useEffect(() => {
    if (state.phase !== 'waiting' || state.attemptId === undefined) return undefined
    const control = new AbortController()
    let timer
    const tick = () => {
      timer = setTimeout(() => {
        void pollLogin(actions, update, state.attemptId, control.signal).then((phase) => {
          if (phase === 'waiting' && !control.signal.aborted) tick()
        })
      }, POLL_MS)
    }
    tick()
    return () => { control.abort(); clearTimeout(timer) }
  }, [state.phase, state.attemptId])
  const start = () => { if (state.phase !== 'starting') void startLogin(actions, update) }
  const cancel = () => void cancelLogin(actions, update, state.attemptId)
  const submit = () => { if (state.phase !== 'saving') void submitKey(actions, update, keyInput.current) }
  const { phase } = state
  const connected = phase === 'connected'
  const ended = ENDED.has(phase)
  return h('section', { className: 'bt-setcard bt-alexcard', 'data-phase': phase, 'data-settings': inSettings || undefined, 'aria-label': t('Sign in with Automagik ID') },
    h('div', { className: 'bt-setcard-head' },
      h('span', { className: 'bt-setcard-icon', 'aria-hidden': true }, connected ? h(CheckIcon) : h(KeyIcon)),
      h('span', { className: 'bt-setcard-text' },
        h('span', { className: 'bt-setcard-kicker' }, t('Automagik Alex')),
        h('span', { className: 'bt-setcard-title' }, t('Sign in with Automagik ID')),
        note ? h('span', { className: 'bt-setcard-note' }, note) : null),
      connected ? h('span', { className: 'bt-bwcard-tag', role: 'status' }, t('Connected')) : null),
    h('div', { className: 'bt-bwcard-body' },
      phase === 'checking' ? h('p', { className: 'bt-bwcard-hint', role: 'status' }, t('Checking Automagik Alex…')) : null,
      phase === 'unavailable' ? h('p', { className: 'bt-bwcard-lead' }, t('Automagik Alex is not installed. Install it from the plugin market, then sign in.')) : null,
      phase === 'idle' || phase === 'starting' || ended ? h('p', { className: 'bt-bwcard-lead' },
        t('Sign in with your Automagik ID to use the 12 Automagik Alex models. The key is made and saved for you.')) : null,
      ended ? h('p', { className: 'bt-error bt-bwcard-error', role: 'alert' }, state.error ? hostText(state.error) : t(ENDED_TEXT[phase])) : null,
      phase === 'idle' || phase === 'starting' || ended ? h('div', { className: 'bt-bwcard-actions' },
        h('button', { type: 'button', className: 'bt-q-submit', disabled: phase === 'starting', onClick: start },
          t(phase === 'starting' ? 'Starting…' : ended ? 'Start again' : 'Sign in with Automagik ID')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: phase === 'starting', onClick: () => update({ phase: 'key', error: undefined }) },
          t('Use an API key instead'))) : null,
      phase === 'waiting' ? h(Waiting, { state, onCancel: cancel }) : null,
      phase === 'key' || phase === 'saving' ? h(KeyForm, { state, update, keyInput, onSubmit: submit }) : null,
      connected ? h('p', { className: 'bt-bwcard-lead' }, t('Automagik Alex is connected. Its models are in the model menu.')) : null,
      !inSettings && actions.openModels && (connected || phase === 'unavailable')
        ? h('div', { className: 'bt-bwcard-actions bt-bwcard-more' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openModels() }, t('Open in Settings'))) : null))
}

// Settings › Models: the same card, opened from one button so the page keeps its own rows as they are.
export function AlexEntry({ actions }) {
  const [open, setOpen] = useState(false)
  if (open) return h(AlexCard, { actions, inSettings: true })
  return h('div', { className: 'bt-set-row' },
    h('span', { className: 'bt-set-hint' }, t('Use the Automagik Alex models: sign in with your Automagik ID, or paste an API key.')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setOpen(true) }, t('Sign in with Automagik ID')))
}

// Whether Automagik Alex is installed and still needs a sign-in: null until the host answers.
function useAlexNeedsSignIn(actions) {
  const [needs, setNeeds] = useState(null)
  useEffect(() => {
    if (typeof actions?.alexLoginStatus !== 'function') return undefined
    const control = new AbortController()
    actions.alexLoginStatus(undefined, control.signal).then((view) => {
      if (!control.signal.aborted) setNeeds(view?.available === true && view.connected !== true)
    }, () => {})
    return () => control.abort()
  }, [actions])
  return needs
}

// Settings › Models: an Automagik Alex section, only while Alex is installed and not signed in.
export function AlexSettings({ actions, Section }) {
  if (useAlexNeedsSignIn(actions) !== true) return null
  return h(Section, { title: t('Automagik Alex') }, h(AlexEntry, { actions }))
}

// The model menu's setup choices: one more chip, only while Alex is installed and not signed in. It
// opens Settings › Models, where the card is.
export function AlexChoice({ actions }) {
  if (useAlexNeedsSignIn(actions) !== true || typeof actions.openModels !== 'function') return null
  return h('button', { type: 'button', className: 'bt-model-chip', onClick: () => actions.openModels() }, t('Sign in to Automagik Alex with Automagik ID'))
}

// The connect_alex call in the transcript: drawn once the host accepted it.
export function AlexCall({ args, done, content, isError, actions, fallback }) {
  if (!done || isError || !SHOWN.test(content ?? '')) return fallback ?? h(CellEmpty)
  return h('div', { className: 'bt-q-inline' }, h(AlexCard, { actions, note: args.text('note') }))
}

export const ALEX_CARD_CSS = `
.bt-alexcard-wait{display:flex;flex-direction:column;gap:10px}
.bt-alexcard-link{align-self:flex-start;color:var(--bt-accent);font-weight:500;overflow-wrap:anywhere}
.bt-alexcard-code{display:flex;flex-direction:column;gap:4px}
.bt-alexcard-usercode{align-self:flex-start;padding:6px 10px;border:1px solid var(--st-line,var(--bt-line));border-radius:var(--st-r-seg,8px);background:var(--bt-main);font-size:18px;letter-spacing:.12em;user-select:all}
`
