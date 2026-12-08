// The Connect Bitwarden card (RFC 0034 Q10 amendment, part 1b). A Bot shows it in its own chat with
// connect_bitwarden (host/tools.js), and Settings › Secrets carries the same card. It walks the user
// through three things, in order:
//   1. one click runs the host's Bitwarden setup (bitwarden-setup: Vault on, bws 2.1.0 fetched against
//      its pinned sha256, the Secrets Manager provider on) and shows each step, or the step that failed;
//   2. it asks for exactly one thing: the Secrets Manager access token, with its server (us, eu or an
//      https URL; us by default);
//   3. once connected, it lists the projects the token sees, with how many secrets each holds.
// The token goes from the masked field to the host's vault entry point (vault-token-set) and nowhere
// else: it is never kept in the card's state, never put in the chat, the transcript or a tool result,
// and the card's progress never reaches the Bot. Project rows keep names and counts only, never a
// secret's name or value. On Automagik Cloud the host admits the setup and the token only from the team
// owner's session; anyone else gets the owner-only refusal, which the card shows as its own state.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { CheckIcon, CloseIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { CellEmpty } from './cell-empty.js'
import { KeyIcon, MaskedInput } from './secret-card.js'
import { vault as vaultArt } from './art/inline.js'
import { BITWARDEN_SERVERS, OWNER_ONLY, SETUP_LOCAL_ONLY, SETUP_STEPS, TOKEN_LOCAL_ONLY } from '../shared/bitwarden-setup.js'

export const PROVIDER = 'bitwarden-secrets'
// The host's answer to a connect_bitwarden call it accepted; anything else is a refusal.
export const SHOWN = /^Showing the Connect Bitwarden card\b/
const TITLES = new Map(SETUP_STEPS)
const TOKEN_LABEL = 'Bitwarden Secrets Manager access token'

// Each plain reason the host gives for a failed step (host/bitwarden-cloud.js), as the card words it.
// The keys are the host's own text; the values are the card's sentences, which the locales translate.
const WHY = new Map([
  ['this DSH has no plugin manager to turn the Vault plugins on', 'This DSH has no plugin manager to turn the Vault plugins on.'],
  ['the plugin manager did not list the installed plugins', 'The plugin manager did not list the installed plugins.'],
  ['Vault did not start in time; open Settings › Plugins to see why, then run setup again', 'Vault did not start in time. Open Settings › Plugins to see why, then run setup again.'],
  ['this Vault version cannot fetch bws for setup; update Automagik, then run setup again', 'This Vault version cannot fetch bws for setup. Update Automagik, then run setup again.'],
  ['the downloaded bws 2.1.0 did not match its pinned sha256, so it was refused and nothing was kept', 'The downloaded bws 2.1.0 did not match its pinned checksum, so it was refused and nothing was kept.'],
  ['the bws 2.1.0 download from GitHub did not complete', 'The bws 2.1.0 download from GitHub did not complete.'],
  ['there is no pinned bws 2.1.0 build for this system', 'There is no pinned bws 2.1.0 build for this system.'],
  ['the downloaded bws did not report version 2.1.0, so it was not kept', 'The downloaded bws did not report version 2.1.0, so it was not kept.'],
  ['bws could not be saved on this disk', 'bws could not be saved on this disk.'],
  ['the download was stopped before it finished', 'The download was stopped before it finished.'],
  ['Vault did not accept the request', 'Vault did not accept the request.'],
  ['the download could not be checked', 'The download could not be checked.'],
  ['the provider did not start in time; open Settings › Plugins to see why, then run setup again', 'The provider did not start in time. Open Settings › Plugins to see why, then run setup again.'],
])
const PLUGIN_TITLES = new Set(['Vault', 'Bitwarden Secrets Manager'])

// Whether the card has its own words for one of the host's fixed reasons.
export const knownWhy = why => WHY.has(String(why ?? '').trim().replace(/\.$/, ''))

// A step's reason in the reader's words; one the card does not know stays as the host said it.
export function whyText(why) {
  const text = String(why ?? '').trim().replace(/\.$/, '')
  if (WHY.has(text)) return t(WHY.get(text))
  let match = /^this Automagik does not carry the (.+) plugin; update Automagik, then run setup again$/.exec(text)
  if (match && PLUGIN_TITLES.has(match[1])) return t('This Automagik does not carry the {plugin} plugin. Update Automagik, then run setup again.', { plugin: t(match[1]) })
  match = /^the plugin manager could not turn (.+?) on( \([\w./-]{1,40}\))?$/.exec(text)
  if (match && PLUGIN_TITLES.has(match[1])) return t('The plugin manager could not turn {plugin} on.', { plugin: t(match[1]) }) + (match[2] ?? '')
  match = /^(.+) is on, and Automagik must restart before it runs; restart, then run setup again$/.exec(text)
  if (match && PLUGIN_TITLES.has(match[1])) return t('{plugin} is on, and Automagik must restart before it runs. Restart, then run setup again.', { plugin: t(match[1]) })
  return hostText(why)
}

const sameText = (message, key) => message === key || message === hostText(key)
// The refusals that mean "not you" or "not from this page": the card turns into its refusal state.
const isRefusal = (error, keys) => error?.code === 'bot/refused' && keys.some(key => sameText(error.message, key))

// What vault-status says about Secrets Manager: not set up yet (idle), set up and waiting for a
// token, or connected.
export async function probe(actions, signal) {
  let status
  try { status = await actions.vaultStatus(signal, PROVIDER) } catch { return { phase: 'idle' } }
  const providers = Array.isArray(status?.providers) ? status.providers : []
  if (status?.present !== true || !providers.includes(PROVIDER)) return { phase: 'idle' }
  if (status.provider === PROVIDER && status.state === 'unlocked') return { phase: 'connected', projects: undefined }
  return { phase: 'token', reason: typeof status.reason === 'string' ? status.reason : undefined }
}

// A failed setup: the step it names (reason setup-<step>), an owner-only or this-computer-only refusal,
// or anything else as a plain failure.
export function setupFailure(error) {
  const step = /^setup-([a-z]+)$/.exec(error?.reason ?? '')?.[1]
  const message = String(error?.message ?? '')
  if (TITLES.has(step)) {
    const prefix = `${TITLES.get(step)}: `
    return { phase: 'failed', failure: { step, why: message.startsWith(prefix) ? message.slice(prefix.length) : message } }
  }
  if (error?.code === 'bot/refused') return { phase: 'refused', refusal: message }
  return { phase: 'failed', failure: { why: message || t('Request failed') } }
}

export async function runSetup(actions, update, signal) {
  update({ phase: 'running', failure: undefined, steps: undefined, error: undefined })
  let answer
  try { answer = await actions.bitwardenSetup(signal) } catch (error) {
    if (!signal?.aborted) update(setupFailure(error))
    return
  }
  const steps = Array.isArray(answer?.steps) ? answer.steps.filter(row => TITLES.has(row?.step))
    .map(row => ({ step: row.step, state: row.state === 'already' ? 'already' : 'done' })) : []
  update({ steps, ...(await probe(actions, signal)) })
}

// The server the form sends: us, eu, or the custom https address; undefined when that address is not one.
export const serverOf = ({ server = 'us', custom = '' } = {}) => {
  if (BITWARDEN_SERVERS.includes(server)) return server
  const address = String(custom).trim()
  return /^https:\/\/[^\s/?#@]+/i.test(address) ? address : undefined
}

// The token is read from the field, the field is emptied at once, and the value lives only in this
// call until it is handed to the host. Nothing here stores it, logs it or puts it in a message.
export async function submitToken(actions, update, input, choice) {
  // A wrong server is caught before the token leaves the field, so it need not be typed again.
  const server = serverOf(choice)
  if (server === undefined) return update({ error: t('Enter your server as an https:// address.') })
  const token = String(input?.value ?? '').trim()
  if (input) input.value = ''
  if (token.length === 0) return update({ error: t('Enter your Bitwarden Secrets Manager access token.') })
  update({ phase: 'connecting', error: undefined })
  try {
    await actions.vaultTokenSet(PROVIDER, token, undefined, server)
  } catch (error) {
    if (isRefusal(error, [OWNER_ONLY, TOKEN_LOCAL_ONLY])) return update({ phase: 'refused', refusal: error.message })
    const message = String(error?.message ?? '')
    // The host never echoes the token; a message that did would still not be shown.
    return update({ phase: 'token', error: message === '' || message.includes(token) ? t('The token was refused.') : message })
  }
  return update({ phase: 'connected', projects: undefined, steps: undefined })
}

// The projects the token sees, then each one's secret count, one project at a time (each is one bws run).
// A row keeps the project's id, name and count: never a secret's name or value.
export async function loadProjects(actions, update) {
  update({ projects: 'loading', projectsError: undefined })
  let listed
  try { listed = await actions.vaultItems('', PROVIDER) } catch (error) {
    return update({ projects: [], projectsError: String(error?.message ?? t('Request failed')) })
  }
  let rows = (Array.isArray(listed?.projects) ? listed.projects : [])
    .filter(row => typeof row?.id === 'string' && typeof row.name === 'string')
    .map(({ id, name }) => ({ id, name, count: undefined }))
  update({ projects: rows })
  for (const { id } of rows) {
    let count
    try {
      const answer = await actions.vaultItems('', PROVIDER, id)
      count = (Array.isArray(answer?.items) ? answer.items.length : 0) + (Number.isInteger(answer?.more) && answer.more > 0 ? answer.more : 0)
    } catch { count = null }
    rows = rows.map(row => row.id === id ? { ...row, count } : row)
    update({ projects: rows })
  }
}

// Steps as the card lists them: all waiting while the setup runs, done before a failed step, the
// failed one, and not run after it.
export function stepRows(state) {
  if (state.phase === 'running') return SETUP_STEPS.map(([step]) => ({ step, state: 'running' }))
  if (state.phase === 'failed' && state.failure?.step !== undefined) {
    const at = SETUP_STEPS.findIndex(([step]) => step === state.failure.step)
    return SETUP_STEPS.map(([step], index) => ({ step, state: index < at ? 'done' : index === at ? 'failed' : 'skipped' }))
  }
  return Array.isArray(state.steps) && state.steps.length > 0 ? state.steps : undefined
}

const STEP_STATES = { running: 'Waiting…', done: 'Done', already: 'Already done', failed: 'Failed', skipped: 'Not run' }
const SERVER_LABELS = [['us', 'United States (bitwarden.com)'], ['eu', 'European Union (bitwarden.eu)'], ['custom', 'Self-hosted server']]

// Only a page on this computer or over HTTPS may carry a token: a plain-http page elsewhere would send it unencrypted.
const plainRemote = () => typeof location !== 'undefined' && location.protocol === 'http:'
  && !/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(location.hostname)

const StepMark = ({ state }) => h('span', { className: 'bt-bwcard-mark', 'data-state': state, 'aria-hidden': true },
  state === 'done' || state === 'already' ? h(CheckIcon) : state === 'failed' ? h(CloseIcon) : null)

function Steps({ state }) {
  const rows = stepRows(state)
  if (rows === undefined) return null
  return h('ol', { className: 'bt-bwcard-steps', 'aria-label': t('Setup steps'), 'aria-busy': state.phase === 'running' || undefined },
    rows.map(row => h('li', { key: row.step, className: 'bt-bwcard-step', 'data-state': row.state },
      h(StepMark, { state: row.state }),
      h('span', { className: 'bt-bwcard-step-text' },
        h('span', { className: 'bt-bwcard-step-title' }, t(TITLES.get(row.step))),
        row.state === 'failed' ? h('span', { className: 'bt-bwcard-why', role: 'alert' }, whyText(state.failure.why)) : null),
      h('span', { className: 'bt-bwcard-step-state' }, t(STEP_STATES[row.state] ?? '')))))
}

function TokenForm({ state, update, tokenInput, onSubmit }) {
  const busy = state.phase === 'connecting'
  const server = state.server ?? 'us'
  if (plainRemote()) {
    return h('p', { className: 'bt-bwcard-note', role: 'note' },
      t('Open Automagik over HTTPS or on this computer to enter the token: this page would send it unencrypted.'))
  }
  return h('form', { className: 'bt-bwcard-form', onSubmit: event => { event.preventDefault(); onSubmit() } },
    h('p', { className: 'bt-bwcard-lead' }, t('Bitwarden is set up. Enter the access token of your Secrets Manager machine account.')),
    state.reason ? h('p', { className: 'bt-bwcard-note', role: 'status' }, hostText(state.reason)) : null,
    h('label', { className: 'bt-bwcard-field' },
      h('span', { className: 'bt-bwcard-label' }, t('Server')),
      h('select', { className: 'bt-input', value: server, disabled: busy, 'aria-label': t('Server'),
        onChange: event => update({ server: event.target.value, error: undefined }) },
      SERVER_LABELS.map(([value, label]) => h('option', { key: value, value }, t(label))))),
    server === 'custom' ? h('label', { className: 'bt-bwcard-field' },
      h('span', { className: 'bt-bwcard-label' }, t('Server address')),
      h('input', { className: 'bt-input', type: 'url', inputMode: 'url', value: state.custom ?? '', disabled: busy,
        placeholder: 'https://bitwarden.example.com', 'aria-label': t('Server address'), spellCheck: false, autoComplete: 'off',
        onChange: event => update({ custom: event.target.value, error: undefined }) })) : null,
    h('label', { className: 'bt-bwcard-field' },
      h('span', { className: 'bt-bwcard-label' }, t(TOKEN_LABEL)),
      h('span', { className: 'bt-q-field bt-secret-field bt-bwcard-token' },
        h(MaskedInput, { inputRef: tokenInput, disabled: busy, onEnter: onSubmit, label: t(TOKEN_LABEL) }))),
    h('p', { className: 'bt-bwcard-hint' }, t('The token goes straight to this team’s vault, encrypted. Bots never see it, and it is never shown in the chat.')),
    state.error ? h('p', { className: 'bt-error bt-bwcard-error', role: 'alert' }, state.error) : null,
    h('div', { className: 'bt-bwcard-actions' },
      h('button', { type: 'submit', className: 'bt-q-submit', disabled: busy }, t(busy ? 'Connecting…' : 'Connect'))))
}

function Projects({ state, onRefresh }) {
  const { projects } = state
  const loading = projects === undefined || projects === 'loading'
  return h('div', { className: 'bt-bwcard-projects' },
    h('div', { className: 'bt-bwcard-projects-head' },
      h('span', { className: 'bt-bwcard-label' }, t('Projects')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: loading, onClick: onRefresh }, t('Refresh'))),
    loading ? h('p', { className: 'bt-bwcard-hint', role: 'status' }, t('Listing projects…'))
      : state.projectsError ? h('p', { className: 'bt-error bt-bwcard-error', role: 'alert' }, state.projectsError)
        : projects.length === 0 ? h('p', { className: 'bt-bwcard-hint' }, t('This token sees no project.'))
          : h('ul', { className: 'bt-bwcard-list', 'aria-label': t('Projects') },
            projects.map(row => h('li', { key: row.id, className: 'bt-bwcard-project' },
              h('span', { className: 'bt-bwcard-project-name' }, row.name),
              h('span', { className: 'bt-bwcard-count' },
                row.count === undefined ? t('Counting…') : row.count === null ? t('Could not count')
                  : row.count === 1 ? t('1 secret') : t('{count} secrets', { count: row.count }))))))
}

export function BitwardenCard({ actions, note, inSettings = false, initial }) {
  const [state, setState] = useState(() => initial ?? { phase: 'checking', server: 'us', custom: '' })
  const tokenInput = useRef(null)
  const live = useRef(null)
  const update = patch => { if (live.current?.signal.aborted !== true) setState(previous => ({ ...previous, ...patch })) }
  useEffect(() => {
    const control = new AbortController()
    live.current = control
    if (state.phase === 'checking') void probe(actions, control.signal).then(update)
    return () => control.abort()
  }, [actions])
  useEffect(() => {
    if (state.phase === 'connected' && state.projects === undefined) void loadProjects(actions, update)
  }, [state.phase, state.projects])
  const setup = () => { if (state.phase !== 'running') void runSetup(actions, update, live.current?.signal) }
  const submit = () => { if (state.phase !== 'connecting') void submitToken(actions, update, tokenInput.current, state) }
  const { phase } = state
  const connected = phase === 'connected'
  return h('section', { className: 'bt-setcard bt-bwcard', 'data-phase': phase, 'data-settings': inSettings || undefined, 'aria-label': t('Connect Bitwarden') },
    h('div', { className: 'bt-setcard-head' },
      h('span', { className: 'bt-setcard-icon', 'aria-hidden': true }, inSettings ? h('img', { src: vaultArt, alt: '' }) : connected ? h(CheckIcon) : h(KeyIcon)),
      h('span', { className: 'bt-setcard-text' },
        h('span', { className: 'bt-setcard-kicker' }, t('Bitwarden Secrets Manager')),
        h('span', { className: 'bt-setcard-title' }, t('Connect Bitwarden')),
        note ? h('span', { className: 'bt-setcard-note' }, note) : null),
      connected ? h('span', { className: 'bt-bwcard-tag', role: 'status' }, t('Connected')) : null),
    h('div', { className: 'bt-bwcard-body' },
      phase === 'checking' ? h('p', { className: 'bt-bwcard-hint', role: 'status' }, t('Checking Bitwarden…')) : null,
      phase === 'refused' ? h('div', { className: 'bt-bwcard-refusal', role: 'alert' },
        h('p', { className: 'bt-bwcard-lead' }, hostText(state.refusal || OWNER_ONLY)),
        h('p', { className: 'bt-bwcard-hint' }, sameText(state.refusal, OWNER_ONLY) || !state.refusal
          ? t('Nothing was changed. Ask the team owner to connect Bitwarden.')
          : sameText(state.refusal, SETUP_LOCAL_ONLY) || sameText(state.refusal, TOKEN_LOCAL_ONLY)
            ? t('Nothing was changed. Open Settings › Secrets on the computer that runs Automagik.') : t('Nothing was changed.'))) : null,
      phase === 'idle' ? h('p', { className: 'bt-bwcard-lead' },
        t('One click turns on Vault, fetches bws 2.1.0 (checked against its pinned checksum) and turns on Bitwarden Secrets Manager. The token comes after.')) : null,
      phase === 'running' ? h('p', { className: 'bt-bwcard-lead', role: 'status' }, t('Setting up Bitwarden…')) : null,
      phase === 'failed' && state.failure?.step === undefined
        ? h('p', { className: 'bt-error bt-bwcard-error', role: 'alert' }, hostText(state.failure?.why ?? '')) : null,
      phase === 'running' || phase === 'failed' || phase === 'token' || phase === 'connecting' ? h(Steps, { state }) : null,
      phase === 'idle' || phase === 'failed' ? h('div', { className: 'bt-bwcard-actions' },
        h('button', { type: 'button', className: 'bt-q-submit', onClick: setup }, t(phase === 'failed' ? 'Try again' : 'Set up Bitwarden'))) : null,
      phase === 'token' || phase === 'connecting' ? h(TokenForm, { state, update, tokenInput, onSubmit: submit }) : null,
      connected ? h(Projects, { state, onRefresh: () => void loadProjects(actions, update) }) : null,
      !inSettings && actions.openSettings && phase !== 'checking'
        ? h('div', { className: 'bt-bwcard-actions bt-bwcard-more' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('secrets') }, t('Open in Settings'))) : null))
}

// Settings › Secrets: the same card, opened from one button so the page's own Vault section stays as it is.
export function BitwardenEntry({ actions }) {
  const [open, setOpen] = useState(false)
  if (open) return h(BitwardenCard, { actions, inSettings: true })
  return h('div', { className: 'bt-set-row' },
    h('span', { className: 'bt-set-hint' }, t('Turn on Vault and Secrets Manager in one click, then enter the access token.')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setOpen(true) }, t('Connect Bitwarden')))
}

// The connect_bitwarden call in the transcript: drawn once the host accepted it.
export function BitwardenCall({ args, done, content, isError, actions, fallback }) {
  if (!done || isError || !SHOWN.test(content ?? '')) return fallback ?? h(CellEmpty)
  return h('div', { className: 'bt-q-inline' }, h(BitwardenCard, { actions, note: args.text('note') }))
}

export const BITWARDEN_CARD_CSS = `
.bt-bwcard-body{border-top:1px solid var(--st-line,var(--bt-line));padding:12px 14px;display:flex;flex-direction:column;gap:10px}
.bt-bwcard-lead{margin:0;color:var(--bt-ink)}
.bt-bwcard-hint,.bt-bwcard-note{margin:0;font-size:12px;color:var(--bt-ink-2)}
.bt-bwcard-error{margin:0;padding:0}
.bt-bwcard-tag{margin-left:auto;font-size:12px;color:var(--bt-green)}
.bt-bwcard-steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.bt-bwcard-step{display:flex;align-items:flex-start;gap:8px;min-width:0}
.bt-bwcard-mark{flex:none;display:grid;place-items:center;width:18px;height:18px;margin-top:1px;border-radius:50%;border:1.5px solid var(--bt-line-2,var(--bt-line));color:var(--bt-ink-3)}
.bt-bwcard-mark svg{width:11px;height:11px}
.bt-bwcard-step[data-state=done] .bt-bwcard-mark,.bt-bwcard-step[data-state=already] .bt-bwcard-mark{border-color:var(--bt-green);color:var(--bt-green)}
.bt-bwcard-step[data-state=failed] .bt-bwcard-mark{border-color:var(--bt-danger);color:var(--st-bad-strong,var(--bt-danger))}
.bt-bwcard-step[data-state=running] .bt-bwcard-mark{border-color:var(--bt-accent);border-top-color:transparent;animation:bt-bwcard-spin 1s linear infinite}
.bt-bwcard-step[data-state=skipped]{color:var(--bt-ink-3)}
.bt-bwcard-step-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.bt-bwcard-step-title{overflow-wrap:anywhere}
.bt-bwcard-why{font-size:12px;color:var(--st-bad-strong,var(--bt-danger));overflow-wrap:anywhere}
.bt-bwcard-step-state{flex:none;font-size:12px;color:var(--bt-ink-3)}
.bt-bwcard-form{display:flex;flex-direction:column;gap:10px;margin:0}
.bt-bwcard-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.bt-bwcard-label{font-size:12px;color:var(--bt-ink-2)}
.bt-bwcard-field .bt-input{width:100%;min-width:0;box-sizing:border-box}
.bt-bwcard-token{display:flex;padding:6px 10px;border:1px solid var(--st-line,var(--bt-line));border-radius:var(--st-r-seg,8px);background:var(--bt-main)}
.bt-bwcard-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.bt-bwcard-more{justify-content:flex-start}
.bt-bwcard-projects{display:flex;flex-direction:column;gap:6px}
.bt-bwcard-projects-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-bwcard-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;border:1px solid var(--st-line,var(--bt-line));border-radius:var(--st-r-menu,14px);overflow:hidden}
.bt-bwcard-project{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:8px 12px;min-width:0}
.bt-bwcard-project+.bt-bwcard-project{border-top:1px solid var(--st-line,var(--bt-line))}
.bt-bwcard-project-name{font-weight:500;overflow-wrap:anywhere;min-width:0}
.bt-bwcard-count{flex:none;font-size:12px;color:var(--bt-ink-2)}
.bt-bwcard-refusal{display:flex;flex-direction:column;gap:4px}
.bt-bwcard[data-settings]{max-width:none}
@keyframes bt-bwcard-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.bt-bwcard-step[data-state=running] .bt-bwcard-mark{animation:none}}
@media (max-width:480px){
  .bt-bwcard-body{padding:10px}
  .bt-bwcard-step-state{display:none}
  .bt-bwcard-step[data-state=failed] .bt-bwcard-step-state{display:inline}
  .bt-bwcard-actions .bt-q-submit{flex:1}
}
`
