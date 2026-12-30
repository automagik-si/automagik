// Signing in to Claude Code or Codex from a Bot's chat (plan v3, 2.3). The attempt lives in
// acp-dsh (its login.js holds the CLI process); this module is the Bot team's route to it, the
// model the person chose waiting for the sign-in, and the guard that keeps a pasted code out of
// a conversation. Nothing here enters team state, a tool, a message or a model call.
//
// Access: these are endpoints of the team's /api/omni-ui route, a DSH exact Fetch route, which
// DSH answers 403 for any principal but the owner (client-connection's shared Fetch handler):
// a share viewer or a shared remote access never reaches them. Within the owner, every view is
// the same person: a second window, a reloaded page or another Bot gets the live attempt back
// (`cli-login-current`, and `cli-login-start` while one runs). The Bot that opened it is only
// a label (`openedBy`) for the cancel confirmation. Reading never cancels.
//
// The model chosen (rule 5): an explicit entry that names a model (`model` on start) keeps
// that choice here, in memory, per Bot and agent. When acp-dsh announces the sign-in ready, the
// choice is applied through updateBot, to that Bot only, and only while it is still the
// latest: the Bot's model has not changed since, no newer choice for that Bot was made, and no
// turn ran on another model. A view that only attaches registers nothing.
//
// Antigravity (#2048, parity): its app sign-in in acp-dsh answers the same five sign-in calls,
// with Google's link and a field for the address the browser ends on after the person signs in
// on any computer (`prompt.id` `agy-callback`). It has no account step and no account controls.
//
// A pasted code: acp-dsh keeps keyed hashes of the Claude states it showed, and of the states of
// the Antigravity links it took (24 h), and answers only whether a text carries one
// (`loginTextMatches`). The team's send endpoints, its
// deliveries (rt.deliver), a group's running round (groups.js drainRoomInbox) and Pocket
// (pocket-chat.js send) refuse such a text before anything records it, and a Bot's or a group's
// step drops such a message before it reaches a model or a transcript row (`dropLoginCodes`, from
// parts.js's pre-step).
//
// The account (#869): Claude and Codex have an isolated Bot home per installation. Account
// controls show Bot and terminal identities separately; switch/sign-out stop work before
// changing only Bot credentials. The earlier confirm protocol remains compatible: an account
// already in the Bot home is used only after the person said so. An agent
// signed in to an account that waits for the person answers `{ status: 'confirm', account }`
// (who it is, read by acp-dsh from the CLI: an email, an organisation, a plan, or that it is an
// API key), and `cli-login-confirm` is their "Use this account". acp-dsh then announces the
// agent ready, so the model chosen with the entry is applied exactly as after a sign-in. The
// account is shown on these owner-only endpoints and nowhere else: not in team state, a
// message, a tool, a model call or a log. `cli-login-accounts` and `cli-login-noticed` serve
// the one-time notice for older ACP hosts. New isolated homes never carry terminal consent.
// The owner-only `cli-login-start` and `cli-login-status` ready views can also name the account.
//
// Residual risk (RFC 0003's amendment, RFC 0023 section 3): a send from DSH's own composer is
// admitted by DSH's session controller, which records it (`agent/inbox/spliced`) before any
// plugin hook runs. The page refuses it only for a state that page showed; after a reload or in a
// window that never showed the link, the code reaches that Session record, and only the step's
// drop keeps it from a model and the transcript. DSH 0.2.2 offers no hook before admission.
import {
  ACCOUNT_RECOVERY_CODE, ACCOUNT_RECOVERY_HINT, installationNameOf,
} from '../shared/cli-account.js'
import { createAccountReservations } from './account-reservations.js'
import { isSignInUrl as isAgySignInUrl } from '../shared/agy-sign-in-url.js'
import { isGrokSignInUrl } from '../shared/grok-sign-in-url.js'
import { crossesHarness } from '../shared/routes.js'

const PROVIDERS = new Set(['acp-codex', 'acp-claude'])
// Antigravity and Grok Build sign in through acp-dsh and have display-only identities without consent.
const NATIVE_ACCOUNTS = new Set(['acp-antigravity', 'acp-grok'])
const SIGN_IN_PROVIDERS = new Set([...PROVIDERS, ...NATIVE_ACCOUNTS])
const SIGN_IN_ACTIONS = new Set(['start', 'current', 'status', 'answer', 'cancel'])
// The address the browser ended on, pasted for Antigravity, that is not printable text.
export const CALLBACK_REFUSED = 'This link is not from this sign-in.'
const STATUS = new Set(['starting', 'waiting', 'ready', 'failed', 'cancelled', 'expired'])
const BOT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const ATTEMPT = /^[A-Za-z0-9_-]{24,128}$/
const PROMPT = /^[A-Za-z0-9_-]{1,128}$/
const MODEL_REF = /^[a-z][a-z0-9-]{0,63}\/[^\s/][^\s]{0,199}$/
// The account a confirm step showed, as acp-dsh named it (a digest, or `unknown`).
const ACCOUNT_REF = /^[A-Za-z0-9_-]{1,64}$/
// How long the result of applying a chosen model can still be read by the Bot's view.
export const OUTCOME_TTL_MS = 60_000
const METHODS = { start: 'loginStart', current: 'loginCurrent', status: 'loginStatus', answer: 'loginAnswer', cancel: 'loginCancel' }
export const CODE_HINT = 'Paste the complete code shown by Claude, including the part after #.'
export const CODE_REFUSED = 'This message contains a sign-in code, so it was not sent. Paste the code only in the sign-in step.'
const DEVICE_ACCESS = 'Codex device sign-in is unavailable. Enable device-code login in ChatGPT security settings or workspace permissions, then try again.'
const DEVICE_START = 'Codex could not start device sign-in. Check your connection and device-code login permissions in ChatGPT, then try again.'
const DEVICE_FAILURES = new Set([DEVICE_ACCESS, DEVICE_START])
// Why an attempt failed, as fixed words. acp-dsh computes one cause from a closed set it never
// fills with CLI output (its own words: what the CLI printed is never kept), so a failed row can
// say what happened instead of one dead end. A host from before the cause existed carries only
// its fixed message; the two this side already knew are still recognized.
const CODE_NOT_READY = 'The coding agent is not ready yet. Check its installation in Settings → Claude Code and Codex, then try again.'
const FAILED_REASONS = new Map([
  ['no CLI found', CODE_NOT_READY],
  ['no sign-in link in time', 'The CLI did not offer a sign-in link in time. Try again.'],
  ['the CLI could not be started', 'The CLI could not be started. Run it once in a terminal, then try again.'],
  ['sign-in link not known', 'This CLI signs in a new way Automagik does not know yet. Update Automagik, then try again.'],
  ['unsupported sign-in link', 'The CLI returned an old sign-in link. Update it, then try again.'],
  ['short sign-in link unsupported', 'The CLI returned a short sign-in link Automagik cannot use yet. Update Automagik, then try again.'],
  ['the CLI did not confirm the sign-in', 'The CLI did not confirm the sign-in. Try again.'],
  ['the CLI exited', 'The CLI exited before the sign-in finished. Try again.'],
  // A Switch account whose CLI ended before its link while still signed in (#2064).
  ['the account did not change', 'The account did not change. Try again.'],
])
const DEVICE_CAUSES = new Map([['device-code login is not enabled', DEVICE_ACCESS], ['device sign-in did not start', DEVICE_START]])
const failedMessageOf = (value, provider) => {
  const cause = typeof value?.cause === 'string' ? value.cause : ''
  if (provider === 'acp-grok' && cause === 'sign-in outside home') {
    return "Grok Build saved its sign-in outside Automagik's own home on this computer, so Automagik does not use it."
  }
  if (provider === 'acp-codex' && DEVICE_CAUSES.has(cause)) return DEVICE_CAUSES.get(cause)
  if (FAILED_REASONS.has(cause)) return FAILED_REASONS.get(cause)
  if (value?.message === 'Install the CLI before signing in.') return CODE_NOT_READY
  return provider === 'acp-codex' && DEVICE_FAILURES.has(value?.message) ? value.message : 'Sign-in did not finish. Try again.'
}
const ERRORS = {
  'acp-account/unverified-login': ACCOUNT_RECOVERY_HINT,
  'acp-login/invalid': 'This sign-in request is no longer valid. Start again.',
  'acp-login/invalid-code': CODE_HINT,
  'acp-login/not-found': 'This sign-in has ended. Start again.',
  'acp-login/unavailable': 'This CLI cannot sign in yet. Check its installation and try again.',
  'acp-login/disposed': 'The connection restarted. Start sign-in again.',
  // This agent signs in from its own terminal; acp-dsh says which command, but the row says
  // the shape of it without naming a path a person has to paste anywhere.
  'acp-login/terminal': 'This coding agent signs in from its own terminal. Run its sign-in command there, then try again.',
  // Antigravity's app sign-in (#2048): a pasted address that is not this attempt's, one for an
  // attempt that ended (the chat's own sentence), and an agent that is off or not installed.
  'acp-sign-in/not-this-sign-in': CALLBACK_REFUSED,
  'acp-sign-in/expired': 'This sign-in expired. Start again.',
  'acp-sign-in/off': 'Turn this coding agent on in Settings, under Coding agents, then try again.',
  'acp-sign-in/missing': 'Install this coding agent in Settings, under Coding agents, then try again.',
}
// acp-dsh refuses the sign-in with its own fixed sentences: an account change another live
// instance holds, a home that is changing, a Bot account reset, a CLI that is not there. Its
// sentences never carry what the CLI printed, and several of them name the one thing left to the
// person, so the exact text is an allowlist here and nothing else is echoed. The code is the
// fallback for a sentence this side has not seen yet.
const ACCOUNT_FIXED = new Map([
  ['Close other Automagik sessions before changing the Bot account.',
    'Another Automagik session on this computer is using the Bot account. Close it, then press Sign in again.'],
  ['The Bot account is already changing. Try again when it finishes.', 'The Bot account is already changing. Try again when it finishes.'],
  ['The Bot account is changing. Try again when it finishes.', 'The Bot account is already changing. Try again when it finishes.'],
  ['The Bot account is changing. Sign in again when it finishes.', 'The Bot account is already changing. Try again when it finishes.'],
  ['The Bot account is changing.', 'The Bot account is already changing. Try again when it finishes.'],
  ['The Bot account changed. Start this work again after signing in.', 'The Bot account changed. Sign in again.'],
  ['The account changed since it was shown.', 'The account changed. Check it and confirm again.'],
  ['This CLI is not signed in any more.', 'This coding agent is not signed in any more. Press Sign in again.'],
  ['Automagik is restarting.', 'Automagik is restarting. Try again in a moment.'],
  ['Automagik is restarting. Try again.', 'Automagik is restarting. Try again in a moment.'],
  ['This installation keeps no account record.',
    'This installation keeps no record of the Bot account. Sign in again; if it keeps happening, the instance needs its profile repaired.'],
  ['The Bot account cannot be changed here.', 'The Bot account cannot be changed from this session. Use the app on this computer.'],
  ['Install the CLI before changing accounts.', 'Install the coding agent before signing in.'],
  ['Sign out is not available on Windows. Sign out in Antigravity itself.',
    'Sign out is not available on Windows. Sign out in Antigravity itself.'],
  ['Sign-out did not finish. Try again.', 'Signing out of the Bot account did not finish. Try again.'],
  ['Sign-out could not be verified. Try again.', 'Signing out of the Bot account could not be verified. Try again.'],
  ['Bot sign-in was reset. Retry sign-in in the app.', 'The Bot account was reset. Press Sign in again.'],
])
// The code, for a sentence this side does not know yet: every code acp-dsh can refuse a sign-in
// with says something a person can act on.
const ACCOUNT_SENTENCES = {
  'acp-account/busy': 'The Bot account is busy in another Automagik session on this computer. Close it, then press Sign in again.',
  'acp-account/unavailable': 'The Bot account cannot be changed from this session. Use the app on this computer.',
  'acp-account/invalid': 'This sign-in is not available for this Bot.',
  'acp-account/logout': 'Signing out of the Bot account did not finish. Try again.',
  'acp-account/disposed': 'Automagik is restarting. Try again in a moment.',
  'acp-account/changed': 'The account changed. Check it and confirm again.',
  'acp-account/signed-out': 'This coding agent is not signed in any more. Press Sign in again.',
}
// The page branches on these two, never on their (translated) wording: an ended attempt asks the
// agent's own sign-in first (rule 4), a restart interrupts the row.
const ERROR_CODES = {
  'acp-login/not-found': 'bot/login-ended',
  'acp-login/disposed': 'bot/login-restarted',
  'acp-account/unverified-login': ACCOUNT_RECOVERY_CODE,
}
// The confirm step's refusals: the page reads the account again on the first, and offers the
// sign-in on the second.
const ACCOUNT_ERRORS = {
  'acp-account/changed': ['The account changed. Check it and confirm again.', 'bot/account-changed'],
  'acp-account/signed-out': ['This coding agent is not signed in any more. Sign in to use it.', 'bot/account-signed-out'],
}
const failed = (message, code = 'bot/refused') => Object.assign(new Error(message), { code })
// A native failure the team has no sentence for: the CLI's own words never reach the person
// (a CLI may print an account name or a secret, #970), but its failure class does. The class is
// a bounded identifier, so the row can say which kind of failure it was instead of one dead end.
// Only an ACP failure namespace: a relative path, a scheme and a token, or any other two-segment
// string an error happens to carry is not a class and is never put in the row.
const FAILURE_CLASS = /^acp-[a-z0-9-]{1,27}\/[a-z0-9-]{1,40}$/
const failureClassOf = error => (typeof error?.code === 'string' && FAILURE_CLASS.test(error.code) ? error.code : '')
const unmappedFailure = (error) => {
  const kind = failureClassOf(error)
  return kind === '' ? 'Could not continue this sign-in. Try again.' : `Could not continue this sign-in (${kind}). Try again.`
}
// The sentence for an account refusal, from the fixed sets only: acp-dsh's own allowlisted
// message first (its words are the most precise), then a code this side knows. A message or a
// code the sets do not hold gets no sentence here, so what the CLI printed never fits.
const accountSentence = (error) => {
  const code = typeof error?.code === 'string' ? error.code : ''
  return ACCOUNT_FIXED.get(error?.message)
    ?? (Object.hasOwn(ERRORS, code) ? ERRORS[code]
      : Object.hasOwn(ACCOUNT_SENTENCES, code) ? ACCOUNT_SENTENCES[code] : undefined)
}
const invalid = () => failed('This sign-in request is not valid.', 'bot/invalid')

// Keep the browser link on a provider's official authorization page: Claude's must ask for
// the manual code (`code=true`); Codex uses one fixed device page, usable from any device;
// Antigravity's is Google's own, with agy's loopback return address and its state.
export function cliLoginUrl(value, provider) {
  if (provider === 'acp-grok') return isGrokSignInUrl(value) ? value : undefined
  if (typeof value !== 'string' || value.length > 16384 || /\s/u.test(value)
    || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return undefined
  if (provider === 'acp-antigravity') return isAgySignInUrl(value) ? value : undefined
  let url
  try { url = new URL(value) } catch { return undefined }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return undefined
  const allowed = provider === 'acp-codex'
    ? url.hostname === 'auth.openai.com' && url.pathname === '/codex/device' && !url.search
    : provider === 'acp-claude' && url.searchParams.get('code') === 'true' && (
      (url.hostname === 'claude.com' && url.pathname === '/cai/oauth/authorize')
      || (['claude.ai', 'console.anthropic.com', 'platform.claude.com'].includes(url.hostname) && url.pathname === '/oauth/authorize')
    )
  return allowed ? value : undefined
}

// Do not forward opaque service diagnostics: a native process failure can contain output, an
// authorization URL or a pasted code. The chat needs only these fields.
export function cliLoginView(value, provider, attemptId) {
  if (value?.id !== provider || typeof value.attemptId !== 'string' || !ATTEMPT.test(value.attemptId) || !STATUS.has(value?.status)
    || (attemptId !== undefined && value.attemptId !== attemptId)
    || (value.expiresAt !== undefined && (!Number.isFinite(value.expiresAt) || value.expiresAt <= 0))) {
    throw failed('The sign-in status could not be verified. Start again.')
  }
  const view = { id: provider, attemptId: value.attemptId, status: value.status }
  if (value.expiresAt !== undefined) {
    view.expiresAt = value.expiresAt
    view.expiresBy = value.expiresBy === 'provider' ? 'provider' : 'app'
  }
  if (typeof value.openedBy === 'string' && BOT_ID.test(value.openedBy)) view.openedBy = value.openedBy
  if (value.status === 'starting' || value.status === 'waiting') {
    if (value.url !== undefined) {
      const url = cliLoginUrl(value.url, provider)
      if (url === undefined) throw failed('The sign-in link could not be verified. Start again.')
      view.url = url
    }
    if ((provider === 'acp-codex' || provider === 'acp-grok')
      && typeof value.userCode === 'string' && /^[A-Za-z0-9-]{4,64}$/.test(value.userCode)) {
      view.userCode = value.userCode
    }
    if (provider === 'acp-claude' && value.status === 'waiting' && value.prompt?.secret === true && typeof value.prompt.id === 'string' && PROMPT.test(value.prompt.id)) {
      view.prompt = { id: value.prompt.id, label: 'Authorization code', secret: true }
    }
    // Antigravity: the field for the address the browser ends on (#2048, paste-back).
    if (provider === 'acp-antigravity' && value.status === 'waiting' && value.prompt?.secret === true && value.prompt.id === 'agy-callback') {
      view.prompt = { id: 'agy-callback', label: 'Sign-in address', secret: true }
    }
    if (value.checking === true) view.checking = true
  }
  if (value.status === 'failed') view.message = failedMessageOf(value, provider)
  if (value.status === 'expired') view.message = 'This sign-in expired. Start again.'
  if (value.status === 'cancelled') view.message = 'Sign-in cancelled.'
  if (value.chatFresh === true) view.chatFresh = true
  // A Switch account attempt (#2064): booleans only, never an account.
  if (value.fresh === true) {
    view.fresh = true
    if (['failed', 'expired', 'cancelled'].includes(value.status)) {
      if (value.settling === true) view.settling = true
      if (typeof value.signedInAfter === 'boolean') view.signedInAfter = value.signedInAfter
    }
  }
  if (value.status === 'ready' && value.sameAccount === true) view.sameAccount = true
  return view
}

// One shown value of an account: a single bounded line.
const shown = (value, max) => {
  if (typeof value !== 'string') return undefined
  const text = [...value].filter(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127).join('').trim().slice(0, max)
  return text === '' ? undefined : text
}

/** What a confirm step shows of acp-dsh's `account()` answer: only these fields. */
export function cliAccountView(value) {
  const account = value?.account
  const email = shown(account?.email, 254)
  const org = shown(account?.org, 120)
  const plan = shown(account?.plan, 40)
  return {
    ...(value?.authScope === 'isolated' ? { authScope: 'isolated' } : {}),
    ref: typeof value?.ref === 'string' && ACCOUNT_REF.test(value.ref) ? value.ref : 'unknown',
    ...(account !== null && typeof account === 'object' ? { kind: account.kind === 'key' ? 'key' : 'account' } : {}),
    ...(email ? { email } : {}),
    ...(org ? { org } : {}),
    ...(plan ? { plan } : {}),
  }
}

const displayLabel = value => typeof value === 'string' && /^[\p{L}\p{N} ._+&()-]{1,50}$/u.test(value)
  && !/token|secret|bearer|api.?key|sk-|xai-|[\w-]{25}/i.test(value) ? value.trim() : undefined

function nativeIdentity(account) {
  if (account?.kind === 'key') return { kind: 'key' }
  if (account?.kind !== 'account') return
  const email = typeof account.email === 'string' && account.email.length <= 254
    && /^[\w.+%-]+@[\w.-]+\.[a-z]{2,63}$/i.test(account.email) && account.email
  const org = displayLabel(account.org)
  const plan = displayLabel(account.plan)
  if (email || org || plan) return { kind: 'account', ...(email && { email }), ...(org && { org }), ...(plan && { plan }) }
}

const ACTIONS = {
  reset: ['botId', 'provider'],
  switch: ['botId', 'provider', 'keep', 'fresh', 'model', 'withoutWarning'],
  signout: ['botId', 'provider'],
  confirm: ['botId', 'provider', 'ref', 'model'],
  start: ['botId', 'provider', 'model'],
  current: ['botId', 'provider', 'fresh'],
  status: ['botId', 'provider', 'attemptId'],
  answer: ['botId', 'provider', 'attemptId', 'value'],
  cancel: ['botId', 'provider', 'attemptId'],
}

function fields(payload, action) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw invalid()
  const allowed = new Set(ACTIONS[action])
  const providers = SIGN_IN_ACTIONS.has(action) || (action === 'switch' && payload.fresh === true)
    ? SIGN_IN_PROVIDERS : PROVIDERS
  const grokControls = payload.provider === 'acp-grok' && (action === 'switch' || action === 'signout')
  if (Object.keys(payload).some(key => !allowed.has(key)) || typeof payload.botId !== 'string' || !BOT_ID.test(payload.botId)
    || (!providers.has(payload.provider) && !grokControls)
    || (payload.provider === 'acp-grok' && action === 'answer')
    || (Object.hasOwn(payload, 'fresh') && payload.fresh !== true)
    || (Object.hasOwn(payload, 'keep') && payload.keep !== true)
    || (action === 'switch' && (Object.hasOwn(payload, 'model') || Object.hasOwn(payload, 'withoutWarning')) && payload.fresh !== true)
    || (Object.hasOwn(payload, 'withoutWarning') && payload.withoutWarning !== true)
    || (allowed.has('attemptId') && (typeof payload.attemptId !== 'string' || !ATTEMPT.test(payload.attemptId)))) throw invalid()
  // The model the entry is for: one of this agent's, or none (a view that only attaches).
  if (payload.model !== undefined && (typeof payload.model !== 'string' || !MODEL_REF.test(payload.model) || payload.model.split('/')[0] !== payload.provider)) throw invalid()
  if (payload.ref !== undefined && (typeof payload.ref !== 'string' || !ACCOUNT_REF.test(payload.ref))) throw invalid()
  // Antigravity's pasted address: the spaces around a paste go, then the same printable check.
  if (action === 'answer' && payload.provider === 'acp-antigravity') {
    const value = typeof payload.value === 'string' ? payload.value.trim() : undefined
    if (value === undefined || value.length > 8192 || !/^[\x21-\x7e]+$/.test(value)) throw failed(CALLBACK_REFUSED, 'bot/invalid')
    return { ...payload, value }
  }
  if (action === 'answer' && (typeof payload.value !== 'string' || payload.value.length > 8192 || !/^[\x21-\x7e]+$/.test(payload.value))) {
    throw payload.provider === 'acp-claude' ? failed(CODE_HINT, 'bot/invalid') : invalid()
  }
  return payload
}

const CONNECTOR_STATES = new Set(['off', 'no-cli', 'installing', 'failed', 'ready'])
const CONSENTS = new Set(['given', 'carried', 'needed'])
// Authentication and model readiness are separate. A CLI can stay signed in when its model
// switch is off or its connector needs repair; neither condition makes a returning person sign
// in again.
const connectionView = (id, agent) => ({
  id,
  signedIn: agent?.id === id && typeof agent.signedIn === 'boolean' ? agent.signedIn : null,
  cliFound: agent?.id === id && agent.cli?.found === true,
  enabled: agent?.id === id && agent.on === true,
  connectorState: agent?.id === id && CONNECTOR_STATES.has(agent.connector?.state) ? agent.connector.state : 'unknown',
  restartNeeded: agent?.id === id && agent.restartNeeded === true,
  // The person's word for the signed-in account (#869), when acp-dsh says: never who it is.
  ...(agent?.id === id && agent.signedIn === true && CONSENTS.has(agent.consent) ? { consent: agent.consent } : {}),
})

const refOf = route => (typeof route?.provider === 'string' && route.provider !== '' && typeof route?.model === 'string' && route.model !== ''
  ? `${route.provider}/${route.model}`
  : undefined)

// The text a message carries, for the code guard: its text parts only.
const textOf = message => (Array.isArray(message?.content)
  ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
  : typeof message?.content === 'string' ? message.content : '')

export function install(rt, reservationDeps) {
  const { ctx } = rt
  const reservationStore = reservationDeps && createAccountReservations(rt, reservationDeps)
  if (reservationDeps?.machine) rt.reservationWritesIdle = reservationStore.idle
  const acp = () => {
    try { return ctx.get?.('acpAgents') } catch { return undefined }
  }
  // Which installation this app is, for the account card: the DSH profile it runs, the same
  // label acp-dsh puts on its ownership records. A host that does not name one, or whose
  // lookup throws, is an unnamed installation and the card leaves the line out.
  const installation = () => {
    try { return installationNameOf(ctx.get?.('profileContext')?.name) } catch { return undefined }
  }

  /** Whether a text carries a Claude sign-in state acp-dsh showed. Never throws. */
  function loginTextMatches(text) {
    if (typeof text !== 'string' || text === '') return false
    try { return acp()?.loginTextMatches?.(text) === true } catch { return false }
  }

  // Pending choices, by Bot and agent; `latest` is each Bot's newest registration.
  const choices = new Map()
  const latest = new Map()
  const outcomes = new Map()
  // Choices being applied now: taken from `choices`, their outcome not known yet. The view
  // still reads them as pending, so it never shows no choice between the two.
  const applying = new Map()
  let sequence = 0
  const keyOf = (botId, provider) => `${botId}\u0000${provider}`

  function registerChoice(bot, provider, ref, scope) {
    const seq = ++sequence
    const choice = { botId: bot.id, provider, ref, baseline: bot.model ?? null, seq, scope }
    choices.set(keyOf(bot.id, provider), choice)
    latest.set(bot.id, seq)
    outcomes.delete(keyOf(bot.id, provider))
    return choice
  }

  // A Bot's chat runs a turn on another model than the one it was on when the person chose:
  // that later choice wins, and the waiting one is dropped.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'request/header' || choices.size === 0) return
    const botId = rt.chatOwners?.get?.(session?.id)
    if (botId === undefined) return
    const ref = refOf(event.data?.header?.config)
    if (ref === undefined) return
    for (const [key, choice] of choices) if (choice.botId === botId && ref !== choice.baseline) choices.delete(key)
    // A choice that waits for a running reply is dropped the same way.
    for (const choice of waiting) if (choice.botId === botId && ref !== choice.baseline) choice.dropped = true
  })

  // Choices waiting for the Bot's running reply to end before they switch its agent.
  const waiting = new Set()
  // How long such a choice waits for the reply (a test may set a shorter bound).
  const crossingWaitMs = () => rt.config?.crossingWaitMs ?? 120_000
  const stillWanted = (bot, choice) => bot !== undefined && choice.dropped !== true && latest.get(bot.id) === choice.seq
    && (bot.model ?? null) === choice.baseline && bot.model !== choice.ref
    && (!choice.scope || (bot.kind !== 'dsh' && !rt.hostOwned?.(bot)))
  const refusedMessage = error => (typeof error?.code === 'string' && error.code.startsWith('bot/') && typeof error.message === 'string' ? error.message.slice(0, 300) : 'The model could not be selected.')

  async function applyChoice(provider, key, choice, bot) {
    const kept = bot.model ?? null
    applying.set(key, choice)
    try {
      await rt.updateBot(bot.id, { model: choice.ref })
      outcomes.set(key, { ref: choice.ref, ok: true, at: Date.now() })
    } catch (error) {
      // Only a message written for the person (a `bot/` refusal) is shown; anything else is
      // said by kind, as the rest of the route does.
      outcomes.set(key, { ref: choice.ref, ok: false, message: refusedMessage(error), kept, at: Date.now() })
      rt.warn('ds-bot: %s signed in, but %s was not put on %s: %s', provider, bot.name, choice.ref, error?.code ?? 'error')
    } finally {
      if (applying.get(key) === choice) applying.delete(key)
    }
  }

  // A pick on another harness while the Bot's chat runs a reply: the sign-in never stops that
  // reply. The choice waits for it to end (at most crossingWaitMs), still reading pending,
  // then switches like an idle pick; past the bound the person picks again from the menu.
  async function applyAfterReply(provider, key, choice) {
    try {
      const bot = rt.botOf(choice.botId)
      const agent = await rt.resolveAgent(rt.chatOf(choice.botId)).catch(() => undefined)
      let timer
      const idle = await Promise.race([
        Promise.resolve(agent?.whenIdle?.()).then(() => true, () => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), crossingWaitMs()); timer.unref?.() }),
      ]).finally(() => clearTimeout(timer))
      const now = rt.botOf(choice.botId)
      if (now !== bot || !stillWanted(now, choice)) return
      if (!idle || rt.replyRunning?.(now.id)) {
        const message = `This stops the current reply and continues on ${rt.agentNameOf?.(choice.ref) ?? choice.ref}.`
        outcomes.set(key, { ref: choice.ref, ok: false, message, kept: now.model ?? null, at: Date.now() })
        return
      }
      await applyChoice(provider, key, choice, now)
    } finally {
      waiting.delete(choice)
      if (applying.get(key) === choice) applying.delete(key)
    }
  }

  async function applyChoices(provider, attemptId, selected) {
    const later = []
    for (const [key, choice] of choices) {
      if (choice.provider !== provider) continue
      if (selected && choice !== selected) continue
      if (choice.scope && (choice.scope.attemptId === undefined || choice.scope.attemptId !== attemptId)) continue
      choices.delete(key)
      const bot = rt.botOf(choice.botId)
      if (!stillWanted(bot, choice)) continue
      const from = bot.model ?? bot.appliedModel
      if (typeof from === 'string' && crossesHarness(from, choice.ref) && rt.replyRunning?.(bot.id) === true) {
        // The acp_tool rule refuses before any wait (#2026).
        try {
          rt.assertOwnToolsModel?.(bot, { next: choice.ref, denyTools: bot.denyTools })
        } catch (error) {
          outcomes.set(key, { ref: choice.ref, ok: false, message: refusedMessage(error), kept: bot.model ?? null, at: Date.now() })
          continue
        }
        applying.set(key, choice)
        waiting.add(choice)
        later.push([key, choice])
        continue
      }
      await applyChoice(provider, key, choice, bot)
    }
    await Promise.allSettled(later.map(([key, choice]) => applyAfterReply(provider, key, choice)))
  }
  ctx.on('acp-dsh/login-ready', (payload) => {
    if (!SIGN_IN_PROVIDERS.has(payload?.id)) return
    rt.clearAsideQuota?.(payload.id)
    rt.liftMemoryHolds?.()
    void applyChoices(payload.id, payload.attemptId).catch(error => rt.warn('ds-bot: the model chosen for %s was not applied: %s', payload.id, error?.message ?? error))
      // Then the Bots that waited on this CLI's sign-in move to it (subscription-move.js, #868):
      // after the choices, so a model the person picked with the sign-in is theirs.
      .finally(() => rt.moveSubscriptionBots?.())
  })

  // The model chosen with this Bot's entry, for its view: still waiting, applied, or refused
  // (with the model the Bot stays on).
  function choiceOf(botId, provider) {
    const key = keyOf(botId, provider)
    const choice = choices.get(key)
    if (choice !== undefined && latest.get(botId) === choice.seq) return { ref: choice.ref, state: 'pending' }
    const inFlight = applying.get(key)
    if (inFlight !== undefined && latest.get(botId) === inFlight.seq) return { ref: inFlight.ref, state: 'pending' }
    const outcome = outcomes.get(key)
    if (outcome === undefined) return undefined
    if (Date.now() - outcome.at > OUTCOME_TTL_MS) {
      outcomes.delete(key)
      return undefined
    }
    return outcome.ok ? { ref: outcome.ref, state: 'applied' } : { ref: outcome.ref, state: 'failed', message: outcome.message, kept: outcome.kept }
  }

  // The account an agent is signed in to while it waits for the person's word, else undefined:
  // signed out, already consented, or an acp-dsh that keeps no such record. `probe` asks the CLI
  // (acp-dsh's shared, briefly cached check); without it only acp-dsh's last answer is read and
  // nothing is spawned unless that answer already says the account waits.
  async function signInStatus(service, provider) {
    try {
      const rows = (await service?.status?.())?.agents
      return Array.isArray(rows) ? rows.find(agent => agent?.id === provider) : undefined
    } catch { return undefined }
  }

  async function pendingAccount(provider, { probe }) {
    const service = acp()
    if (NATIVE_ACCOUNTS.has(provider) || typeof service?.account !== 'function') return undefined
    try {
      if (!probe) {
        const status = await signInStatus(service, provider)
        if (status?.signedIn !== true || status.consent !== 'needed') return undefined
      }
      const seen = await service.account(provider)
      return seen?.id === provider && seen.signedIn === true && seen.consent === 'needed'
        ? cliAccountView(seen) : undefined
    } catch {
      return undefined
    }
  }

  // "Use this account": the person's word for the account the confirm step showed. The model
  // chosen with the entry is kept first, so acp-dsh's announcement applies it (applyChoices).
  const confirm = async (payload) => {
    const body = fields(payload, 'confirm')
    const bot = rt.botOf(body.botId)
    if (bot === undefined) throw failed('This Bot is no longer available.', 'bot/not-found')
    const service = acp()
    if (typeof service?.accountConfirm !== 'function') throw failed(ERRORS['acp-login/unavailable'])
    if (body.model !== undefined) registerChoice(bot, body.provider, body.model)
    try {
      await service.accountConfirm(body.provider, body.ref === undefined ? {} : { ref: body.ref })
    } catch (error) {
      // Read through Object.hasOwn, as the sign-in path does: `error.code` can be a name of
      // Object.prototype ('toString', '__proto__'), and a plain index would then hand back a
      // function and break the destructuring into an internal error.
      const known = typeof error?.code === 'string' && Object.hasOwn(ACCOUNT_ERRORS, error.code)
        ? ACCOUNT_ERRORS[error.code] : undefined
      const [message, code] = known
        ?? [`The account could not be confirmed${failureClassOf(error) === '' ? '' : ` (${failureClassOf(error)})`}. Try again.`, 'bot/refused']
      throw failed(message, code)
    }
    const choice = choiceOf(body.botId, body.provider)
    return { id: body.provider, status: 'ready', ...(choice ? { choice } : {}) }
  }

  // Only the owner Fetch route calls this. Never forward raw CLI groups, errors or billing.
  const details = async (id, identityOnly = false) => {
    try {
      const seen = await acp()?.ownerDetails?.(id, { identityOnly })
      if (!seen) return {}
      const windows = []
      for (const row of Array.isArray(seen.windows) ? seen.windows.slice(0, 32) : []) {
        if (!Number.isFinite(row?.used) || row.used < 0 || row.used > 100) continue
        const resetAt = row.resetAt
        if (Number.isFinite(resetAt) && resetAt <= Date.now()) continue
        const label = displayLabel(row.label)
        const window = typeof row.window === 'string' && /^(?:\d{1,6}[mhdw]|hourly|daily|weekly|monthly|session)$/i.test(row.window)
          ? row.window : undefined
        windows.push({ used: Math.round(row.used * 100) / 100, ...(label && { label }), ...(window && { window }),
          ...(Number.isSafeInteger(resetAt) && resetAt < 8640000000000000 ? { resetAt } : {}) })
      }
      const account = NATIVE_ACCOUNTS.has(id) && nativeIdentity(seen.account)
      return { windows, ...(account && { account }) }
    } catch { return {} }
  }

  // The owner card and the one-time carried-consent notice share this list.
  const accounts = async (payload) => {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && Object.keys(payload).length === 1 && SIGN_IN_PROVIDERS.has(payload.details)) {
      return details(payload.details)
    }
    if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload)
      || !(Object.keys(payload).length === 0 || (Object.keys(payload).length === 1 && payload.reservations === true)))) throw invalid()
    // Only the card asks for reservations: each one is another CLI read, and the start-up notice
    // (announceCarried) must not pay for it.
    const reservations = payload?.reservations === true ? reservationStore : undefined
    const out = {}
    const service = acp()
    // The card names the installation it is in (#1399): the Bot sign-in may be shared with
    // another installation that uses this team's home, and a person should not have to guess
    // which one this window is. A name, never a path; omitted when the host does not say.
    const name = installation()
    const view = accounts => ({ accounts, ...(name === undefined ? {} : { installation: name }) })
    const withMachine = async () => {
      const check = payload?.reservations === true && rt.machineReservations
      if (check) {
        for (const id of Object.keys(out)) {
          await check.fresh(id, 'card')
          out[id].machine = { ...check.status(id), claims: reservations?.machineClaims(id) ?? [] }
        }
      }
      if (payload?.reservations === true) {
        await Promise.all([...NATIVE_ACCOUNTS].map(async id => {
          const { account } = await details(id, true)
          if (account) out[id] = { signedIn: true, account, displayOnly: true }
        }))
      }
      return view(out)
    }
    if (typeof service?.account !== 'function') return view(out)
    if (service.authScope === 'isolated') {
      const recoveries = new Map([...PROVIDERS].map(id => [id, Promise.resolve()
        .then(() => service.accountRecovery?.(id))]))
      // Observe early failures while the other vendor's reads are pending.
      for (const recovery of recoveries.values()) recovery.catch(() => {})
      for (const id of PROVIDERS) {
        let seen, terminal, recoveryRequired = false, unread = false
        try {
          recoveryRequired = (await recoveries.get(id))?.required === true
          if (!recoveryRequired) seen = await service.account(id, { fresh: true })
        } catch (error) {
          recoveryRequired = error?.code === 'acp-account/unverified-login'
          unread = !recoveryRequired
        }
        const reservation = await reservations?.list(service, id, seen, { recoveryRequired, unread })
        // An unreadable vendor never hides the other vendor or leaks its diagnostics.
        try { terminal = await service.terminalAccount?.(id) } catch {}
        out[id] = {
          authScope: 'isolated', signedIn: seen?.signedIn === true,
          ...(recoveryRequired ? { recoveryRequired: true } : {}),
          ...(seen?.signedIn === true ? { account: cliAccountView(seen) } : {}),
          ...(terminal?.account ? { terminal: cliAccountView(terminal) } : {}),
          ...(reservation === undefined ? {} : { reservation }),
        }
      }
      return withMachine()
    }
    let rows
    try { rows = (await service.status?.())?.agents } catch {}
    for (const id of PROVIDERS) {
      const row = Array.isArray(rows) ? rows.find(agent => agent?.id === id) : undefined
      if (row === undefined || row.on === false || row.cli?.found === false || row.signedIn === false) continue
      if (reservations && typeof service.accountEvidence === 'function') {
        let seen, unread = false, recoveryRequired = false
        try { seen = await service.account(id, { fresh: true }) } catch (error) {
          recoveryRequired = error?.code === 'acp-account/unverified-login'
          unread = !recoveryRequired
        }
        if (seen?.id === id && seen.signedIn === true || seen?.signedIn === undefined && row.signedIn === true) {
          const consent = seen?.consent ?? row.consent
          if (consent === 'given' || consent === 'carried') {
            out[id] = {
              consent, signedIn: true,
              ...(seen?.signedIn === true ? { account: cliAccountView(seen) } : {}),
              ...(consent === 'carried' && seen?.notice === true ? { notice: true } : {}),
              reservation: await reservations.list(service, id, seen, { unread, recoveryRequired }),
            }
          } else if (consent === 'needed') out[id] = { consent }
        }
        continue
      }
      // Older ACP hosts still serve the notice without new account probes. The card supplies
      // the unsupported line, and any existing reservations still come from the local record.
      if (row.signedIn === true && row.consent !== 'carried') {
        if (CONSENTS.has(row.consent)) out[id] = { consent: row.consent }
      } else {
        let seen
        try { seen = await service.account(id) } catch { continue }
        if (seen?.id !== id || seen.signedIn !== true || !CONSENTS.has(seen.consent)) continue
        out[id] = { consent: seen.consent, ...(seen.consent === 'carried' && seen.notice === true ? { notice: true, account: cliAccountView(seen) } : {}) }
      }
      if (out[id]?.consent === 'given' || out[id]?.consent === 'carried') {
        const reservation = await reservations?.list(service, id)
        if (reservation && (reservation.state !== 'unsupported' || reservation.claims.length > 0)) out[id].reservation = reservation
      }
    }
    return withMachine()
  }

  const noticed = async (payload) => {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => key !== 'provider') || !PROVIDERS.has(payload.provider)) throw invalid()
    try { await acp()?.accountNoticed?.(payload.provider) } catch {}
    return { id: payload.provider }
  }

  const connections = async (payload) => {
    if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 0)) throw invalid()
    const ids = [...PROVIDERS]
    const empty = () => ({ available: false, connections: Object.fromEntries(ids.map(id => [id, connectionView(id)])) })
    const service = acp()
    if (typeof service?.inspect === 'function') {
      // inspect only runs the CLI's read-only auth-status probe (shared and briefly cached in
      // acp-dsh); refresh would also kick installers, so this endpoint never calls it.
      const results = await Promise.allSettled(ids.map(async id => service.inspect(id)))
      return { available: true, connections: Object.fromEntries(ids.map((id, index) => [id, connectionView(id, results[index].status === 'fulfilled' ? results[index].value : undefined)])) }
    }
    if (typeof service?.status === 'function') {
      let value
      try { value = await service.status() } catch { return empty() }
      const agents = Array.isArray(value?.agents) ? value.agents : []
      return { available: true, connections: Object.fromEntries(ids.map(id => [id, connectionView(id, agents.find(agent => agent?.id === id))])) }
    }
    return empty()
  }

  const run = action => async (payload) => {
    const body = fields(payload, action)
    // Only a Bot's chat signs in (the Omni Bot included). A cancel still goes through after its
    // Bot was removed: the attempt is the CLI's, not the Bot's.
    const bot = rt.botOf(body.botId)
    if (action !== 'cancel' && bot === undefined) throw failed('This Bot is no longer available.', 'bot/not-found')
    // The explicit entry's choice is kept before the attempt starts: an agent already signed
    // in reports ready at once.
    if (action === 'start' && body.model !== undefined) registerChoice(bot, body.provider, body.model)
    // A CLI already signed in, to an account that waits for the person: the confirm step, before
    // any sign-in starts. Their "Use this account" (confirm) is what makes the agent ready.
    if (action === 'start') {
      const account = await pendingAccount(body.provider, { probe: true })
      const service = acp()
      if (account !== undefined && (typeof service?.chatLoginStatus !== 'function'
        || (await service.loginCurrent?.(body.provider))?.chatFresh !== true)) {
        const choice = choiceOf(body.botId, body.provider)
        return { id: body.provider, status: 'confirm', account, ...(choice ? { choice } : {}) }
      }
    }
    let service
    let value
    try {
      service = acp()
      const method = METHODS[action]
      if (typeof service?.[method] !== 'function') throw Object.assign(new Error('Unavailable'), { code: 'acp-login/unavailable' })
      const args = action === 'start' ? [body.provider, { label: body.botId }]
        : action === 'current' ? [body.provider]
          : action === 'answer' ? [body.provider, body.attemptId, body.value]
            : [body.provider, body.attemptId]
      value = await service[method](...args)
    } catch (error) {
      const code = error?.code ?? ''
      // acp-dsh's own fixed sentence first (more precise, and its text is the allowlist), then a
      // code the team knows, then the failure class, then the one line. What the CLI printed never
      // reaches the person: the sentence is only taken from a fixed set. Both code tables are read
      // through Object.hasOwn: `error.code` can name Object.prototype ('toString', '__proto__'),
      // and a plain index would hand back a function or an object in place of the one line.
      const sentence = accountSentence(error)
      throw failed(sentence ?? unmappedFailure(error), Object.hasOwn(ERROR_CODES, code) ? ERROR_CODES[code] : 'bot/refused')
    }
    if (action === 'current' && (value === undefined || value === null)) {
      const choice = choiceOf(body.botId, body.provider)
      if (body.fresh) {
        const signedIn = typeof service.chatLoginStatus === 'function'
          ? await service.chatLoginStatus(body.provider)
          : (await signInStatus(service, body.provider))?.signedIn
        return { id: body.provider, attempt: null,
          ...(typeof signedIn === 'boolean' ? { signedIn } : {}), ...(choice ? { choice } : {}) }
      }
      const account = await pendingAccount(body.provider, { probe: false })
      return { id: body.provider, attempt: null, ...(account ? { account } : {}), ...(choice ? { choice } : {}) }
    }
    const view = cliLoginView(value, body.provider, action === 'start' || action === 'current' ? undefined : body.attemptId)
    const key = keyOf(body.botId, body.provider)
    if (['failed', 'cancelled', 'expired'].includes(view.status)
      && choices.get(key)?.scope?.attemptId === view.attemptId) choices.delete(key)
    const choice = choiceOf(body.botId, body.provider)
    // An attempt that ended ready on a CLI that was already signed in (it raced the check
    // above): the same confirm step, never "done".
    if (view.status === 'ready') {
      let account = await pendingAccount(body.provider, { probe: false })
      if (NATIVE_ACCOUNTS.has(body.provider) && (action === 'start' || action === 'status')) {
        const identity = await details(body.provider, true)
        if (identity.account) view.signedInAs = identity.account
      }
      if (account === undefined && (action === 'start' || action === 'status') && !NATIVE_ACCOUNTS.has(body.provider)) {
        try {
          const seen = await service.account?.(body.provider)
          if (seen?.id === body.provider && seen.signedIn === true) {
            if (seen.consent === 'needed') account = cliAccountView(seen)
            else view.signedInAs = cliAccountView({ account: seen.account, ref: seen.ref })
          }
        } catch {}
      }
      if (account !== undefined) {
        const waiting = { id: body.provider, status: 'confirm', account, ...(choice ? { choice } : {}) }
        return action === 'current' ? { id: body.provider, attempt: null, account, ...(choice ? { choice } : {}) } : waiting
      }
    }
    if (choice !== undefined) view.choice = choice
    return action === 'current' ? { id: body.provider, attempt: view } : view
  }

  const actions = {
    ...Object.fromEntries(['switch', 'signout', 'reset'].map(action => [
      `cli-login-${action}`, async payload => {
      const body = fields(payload, action)
      const bot = rt.botOf(body.botId)
      if (!bot) throw failed('This Bot is no longer available.', 'bot/not-found')
      if (body.fresh && (bot.kind === 'dsh' || rt.hostOwned?.(bot) || (bot.model ?? bot.appliedModel)?.split('/')[0] !== body.provider)) {
        throw failed('This sign-in is not available for this Bot.', 'bot/invalid')
      }
      const service = acp()
      const method = { switch: 'accountSwitch', signout: body.provider === 'acp-grok' ? 'accountSignOutNative' : 'accountSignOut',
        reset: 'accountReset' }[action]
      if (service?.authScope !== 'isolated' || typeof service[method] !== 'function'
        || ((body.fresh || body.keep) && service.freshChatLogin !== true)) {
        throw failed('Bot account controls are unavailable. Update Automagik and try again.')
      }
      const needsConfirmation = () => failed('This stops running Bot work for this account. Continue?', 'bot/login-confirmation-required')
      if (body.withoutWarning && typeof service.chatLoginStatus !== 'function') throw needsConfirmation()
      const modelAtContinue = bot.model
      const choiceAtContinue = latest.get(bot.id)
      try {
        const keep = body.provider !== 'acp-grok' && (body.keep || (body.fresh && !NATIVE_ACCOUNTS.has(body.provider)))
        const result = await service[method](body.provider, {
          label: body.botId, ...(keep ? { keep: true } : {}), ...(body.fresh ? { fresh: true } : {}),
          ...(body.withoutWarning ? { withoutWarning: true } : {}),
        })
        if (action !== 'switch') return { id: body.provider, signedIn: false }
        // The switch's own attempt (#2064): its id lets the row read it even after it ended.
        let view
        try { view = cliLoginView(result, body.provider) } catch { return { id: body.provider, signedIn: false } }
        if (body.model !== undefined && latest.get(bot.id) === choiceAtContinue
          && ['starting', 'waiting', 'ready'].includes(view.status)) {
          const choice = registerChoice({ id: bot.id, model: modelAtContinue }, body.provider, body.model, { attemptId: view.attemptId })
          // A fast vendor can complete before its initial RPC gets back to this host.
          const status = view.status === 'ready' ? view
            : await Promise.resolve().then(() => service.loginStatus?.(body.provider, view.attemptId)).catch(() => undefined)
          if (status?.status === 'ready' && status.attemptId === view.attemptId) await applyChoices(body.provider, view.attemptId, choice)
        }
        return { ...view, signedIn: false }
      } catch (error) {
        if (error?.code === 'acp-account/confirmation-required') throw needsConfirmation()
        if (error?.code === 'acp-account/unverified-login') {
          throw failed(ACCOUNT_RECOVERY_HINT, ACCOUNT_RECOVERY_CODE)
        }
        // A refused change says which one it was (#1399): another live session using the Bot
        // account, a change already running, a failed sign-out. The card used to replace every
        // one of these with the same line, so the person could not tell whose sign-in held it.
        throw failed(accountSentence(error) ?? 'Account change failed. Close other app windows and try again.')
      }
    }])),
    'cli-login-connections': connections,
    'cli-login-confirm': confirm,
    'cli-login-accounts': accounts,
    ...(reservationStore ? {
      'cli-login-reserve': payload => reservationStore.reserve(acp(), payload),
      'cli-login-release': reservationStore.release,
    } : {}),
    'cli-login-noticed': noticed,
    ...Object.fromEntries(Object.keys(METHODS).map(action => [`cli-login-${action}`, run(action)])),
  }

  // A Bot's step, or a group's own Session (parts.js calls this first in its pre-step listener,
  // before a switch can carry the batch): a message that carries a shown sign-in state leaves
  // the step before any model call or transcript row (its inbox insert, written by DSH when the
  // prompt was admitted, is out of reach here: see the header). A group's Session counts too: what is
  // typed there is relayed to its members. The batch was claimed already, so it is dropped,
  // never re-queued; the rest of the batch goes on. The claimed array itself is changed, so
  // DSH's own default decision, which reads it, no longer holds the message either. A message
  // the team delivered was noted for a resend after a restart (resume.js); that note goes too.
  const isLoginCodeInput = (agentId, message) => message?.role === 'user'
    && (rt.isBotSession?.(agentId) || rt.roomOf?.(agentId) !== undefined)
    && loginTextMatches(textOf(message))

  function dropLoginCodes(payload) {
    const agentId = payload?.agent?.id
    if (!Array.isArray(payload?.messages) || payload.messages.length === 0) return
    if (!rt.isBotSession?.(agentId) && rt.roomOf?.(agentId) === undefined) return
    for (let index = payload.messages.length - 1; index >= 0; index--) {
      const message = payload.messages[index]
      if (isLoginCodeInput(agentId, message)) {
        payload.messages.splice(index, 1)
        rt.forgetHeldInput?.(agentId, message.id)
        const exchangeId = message.source?.exchangeId
        if (typeof exchangeId === 'string' && exchangeId !== '') {
          try {
            if (!rt.wakeLog?.discardLoginCode(payload.agent, message)) rt.forgetDelivery?.(exchangeId)
          } catch {}
        }
        rt.warn('ds-bot: a message in %s carried a sign-in code and was not sent', agentId)
      }
    }
  }

  const reportHasLoginCode = (args) => {
    if (args?.role !== 'task-done' && args?.role !== 'report') return false
    return loginTextMatches(args.note) || loginTextMatches(rt.reportHeader?.(args))
  }

  // Every delivery between Bots, groups, schedules and reports: one that carries a shown
  // sign-in state is refused before it is noted anywhere (resume.js keeps a delivery's text
  // for a resend after a restart, when the state's hash is gone). Installed after resume.js,
  // so this check runs first.
  const deliver = rt.deliver
  if (typeof deliver === 'function') {
    rt.deliver = async (args, options) => {
      if (loginTextMatches(args?.text) || reportHasLoginCode(args)) {
        rt.warn('ds-bot: a delivery to %s carried a sign-in code and was not sent', args?.toId)
        throw failed(CODE_REFUSED)
      }
      return await deliver(args, options)
    }
  }

  Object.assign(rt, { cliLoginActions: actions, loginTextMatches, reportHasLoginCode, isLoginCodeInput, dropLoginCodes, cliLoginChoice: choiceOf })
}
