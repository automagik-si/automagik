import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CLI_NAMES, cliProviderOf } from './cli-login-model.js'
import { currentPart, isHiddenTurn } from './text.js'
import { CheckIcon, CopyIcon } from './icons.js'
import { ModelKeyCard, manageModels } from './model-menu.js'
import { knownFailure } from './diagnostics.js'
import { hostText, t } from './i18n.js'
import { watchRoomOpeningBinding, withoutOpeningTurn } from './cells.js'
import { routeOf } from '../shared/routes.js'
import { TURN_FAILURE_RECORD, requestProviderOf } from '../shared/turn-failure.js'
import { isConsecutiveRecoverableCode } from '../shared/failure-recovery.js'

// -------------------------------------------------------------------------
// A failed turn in a Bot's chat: what went wrong and what the user can do about it,
// in place of DSH's row. The copy and the fixes go by DSH's stable failure code, never
// by the provider's message, which shows only under Technical details. The chat node
// carries no HTTP status or request id, so the row reads them from its terminal event.

const OFFICIAL = 'deepseek-official'
const ACCOUNT = 'deepseek-account'
const TOP_UP_URL = 'https://platform.deepseek.com/top_up'
// How long a sign-in started here waits for the account's models before the user picks.
const ACCOUNT_MODELS_WAIT_MS = 20_000
const SIGNED_OUT = new Set(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID'])
// Failures of an API key route; the account route never has them.
const KEY_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH'])
// Until the credentials change the host keeps these on the Bot, and a retry would fail
// the same way, so Retry waits for the fix.
const CREDENTIAL_CODES = new Set([...KEY_CODES, ...SIGNED_OUT])
const USAGE_LIMIT = { ACP_CLAUDE_USAGE_LIMIT: 'acp-claude', ACP_CODEX_USAGE_LIMIT: 'acp-codex' }

// The sentence for one failure. `status` is the HTTP status, when the host has it.
export function failureText(code, { name, provider, status }) {
  switch (code) {
    case 'ACP_CLAUDE_USAGE_LIMIT':
    case 'ACP_CODEX_USAGE_LIMIT': return t('{provider} reached its usage limit.', { provider: CLI_NAMES[USAGE_LIMIT[code]] })
    case 'MISSING_CREDENTIAL': return t("{name}'s model has no API key yet.", { name })
    case 'INVALID_CREDENTIAL': return t('This API key is not in the right format.')
    case 'AUTH': return status === undefined
      ? t('{provider} did not accept the current API key.', { provider })
      : t('{provider} did not accept the current API key ({status}).', { provider, status })
    case 'QUOTA': return status === undefined
      ? t('{provider} is out of balance or quota.', { provider })
      : t('{provider} is out of balance or quota ({status}).', { provider, status })
    case 'ACCOUNT_QUOTA': return t('The DeepSeek account balance is too low.')
    case 'ACCOUNT_SIGN_IN_REQUIRED':
    case 'ACCOUNT_SIGNED_OUT':
    case 'ACCOUNT_TOKEN_INVALID': return t('The DeepSeek account sign-in has expired.')
    case 'TRANSPORT':
    case 'TIMEOUT': return t('Could not reach the model service.')
    case 'RATE_LIMIT': return t('Too many requests. Wait a moment, then try again.')
    case 'SERVER': return t('The model service failed.')
    case 'INTERRUPTED': return t('DeepSeek Harness stopped before this turn finished.')
    case 'INPUT_CONTENT_BLOCKED': return t('The model service flagged part of the message context.')
    case 'CONTENT_REFUSED':
    case 'CONTENT_POLICY': return t('The model service refused part of the message context.')
    case 'TURN_PAUSED_LOOP': return t('Paused: the Bot appeared stuck in a loop.')
    case 'TURN_PAUSED_SWITCH_LIMIT': return t('Paused: automatic recovery switched parts too many times.')
    default: return knownFailure(code) ?? t('This turn failed.')
  }
}

// The fixes one failure offers, the one to try first leading. Each is offered only
// where this window can carry it out.
export function fixesFor(code, { canSignIn, canSwitch, canNewPart = false, official, topUp, onAccount = false, keyEligible = !onAccount }) {
  if (!keyEligible && KEY_CODES.has(code)) return []
  if (SIGNED_OUT.has(code)) return canSignIn ? ['sign-in-again'] : ['model']
  switch (code) {
    case 'ACP_CLAUDE_USAGE_LIMIT':
    case 'ACP_CODEX_USAGE_LIMIT': return canSwitch ? ['switch-account'] : []
    case 'MISSING_CREDENTIAL': return ['key', canSignIn ? 'sign-in' : null, 'model'].filter(Boolean)
    case 'INVALID_CREDENTIAL': return ['rekey', 'model']
    case 'AUTH': return ['rekey', canSignIn ? 'use-account' : null, 'model'].filter(Boolean)
    case 'QUOTA': return official ? ['top-up'] : []
    case 'ACCOUNT_QUOTA': return topUp ? ['top-up'] : []
    case 'INPUT_CONTENT_BLOCKED':
    case 'CONTENT_REFUSED':
    case 'CONTENT_POLICY':
    case 'OVERFLOW':
    case 'CONTEXT_OVERFLOW':
    case 'TURN_PAUSED_LOOP':
    case 'TURN_PAUSED_SWITCH_LIMIT': return canNewPart ? ['new-part'] : []
    default: return []
  }
}

export const retryShown = (code, blocked) => !CREDENTIAL_CODES.has(code) || blocked === undefined

const FIX_LABELS = {
  key: () => t('Enter API key'),
  rekey: () => t('Enter the key again'),
  'sign-in': signedIn => (signedIn ? t('Use the DeepSeek account') : t('Sign in with a DeepSeek account')),
  'use-account': () => t('Use a DeepSeek account instead'),
  'sign-in-again': () => t('Sign in again'),
  'switch-account': () => t('Switch account'),
  model: () => t('Pick another model'),
  'top-up': () => t('Top up ↗'),
  'new-part': () => t('Start clean part'),
}

const NO_SUBSCRIBE = () => () => {}
const NO_VIEW = () => null

// The shell account plugin's view of the DeepSeek account: its sign-in status and links.
function useAccountView(actions) {
  const entry = actions.signInEntry?.() ?? null
  const ops = useMemo(() => entry?.inject?.() ?? {}, [entry])
  const source = ops.hooks?.account
  const read = source ? () => source.getSnapshot()?.view ?? null : NO_VIEW
  return useSyncExternalStore(source?.subscribe ?? NO_SUBSCRIBE, read, read)
}

// The DeepSeek account's own top-up page.
const topUpOf = (view) => {
  const url = view?.links?.topUpUrl
  return typeof url === 'string' && url.startsWith('https://') ? url : undefined
}

// The account route's model for a Bot moved onto it: the DSH default when it is one,
// else the first one listed. The account lists its models only once it is signed in,
// a moment after the sign-in itself.
export function accountModel(roster) {
  const models = (roster.models ?? []).filter(model => model.provider === ACCOUNT)
  return (models.find(model => model.ref === roster.defaultModel) ?? models[0])?.ref
}

const providerOf = (bot, roster) => {
  const ref = bot?.model ?? bot?.appliedModel
  if (!ref) return undefined
  return (roster.models ?? []).find(model => model.ref === ref)?.provider ?? ref.split('/')[0]
}
// A provider without a key may not be in the catalog yet, so DeepSeek's own two routes
// keep a readable name instead of their id.
const KNOWN_PROVIDERS = { 'deepseek-official': 'DeepSeek', 'deepseek-account': 'DeepSeek account' }
const providerName = (roster, provider) => (provider === undefined
  ? t('The model service')
  : (roster.models ?? []).find(model => model.provider === provider)?.providerName
    ?? (KNOWN_PROVIDERS[provider] ? t(KNOWN_PROVIDERS[provider]) : provider))

// A legacy header may be reused across turns. A header before the failing step
// only applies if that step got as far as an assistant attempt.
function legacyProvider(entries, endIndex, { seq, turn, step }) {
  let request
  let attempted = false
  for (let index = endIndex - 1; index >= 0; index--) {
    const entry = entries[index]
    if (entry.type === 'transient') continue
    const event = entry.event
    if (entry.type !== 'event' || event?.seq !== --seq) break
    const sameStep = event.data?.turn === turn && event.data?.step === step
    if (event.type === 'assistant/message' && sameStep) break
    if (event.type === 'step/start') {
      if (sameStep && request !== undefined) return requestProviderOf(request)
      if (!attempted) break
    }
    if ((event.type === 'turn/start' || event.type === 'turn/end') && !attempted) break
    if (event.type === 'assistant/attempt' && sameStep) attempted = true
    if (event.type === 'request/header' || event.type === 'request/context') request ??= event
    if (attempted && request !== undefined) return requestProviderOf(request)
  }
}

function failureOf(entries, data, sessionId, block) {
  const endIndex = entries?.findLastIndex(({ type, event }) => type === 'event' && event.type === 'turn/end'
    && event.seq === data.seq && event.data?.turn === data.turn) ?? -1
  const reason = entries?.[endIndex]?.event.data?.reason
  const error = reason?.kind === 'error' && reason.error?.code === data.code ? reason.error : undefined
  const record = entries?.findLast(({ type, event }) => type === 'event' && event.type === TURN_FAILURE_RECORD
    && event.ignorable === true && event.seq > data.seq && event.data?.endSeq === data.seq
    && event.data?.turn === data.turn && event.data?.code === data.code
    && typeof event.data?.provider === 'string' && event.data.provider !== '')
  const recordedProvider = record?.event.data.provider
  const blocked = Number.isSafeInteger(data.seq) && block?.sessionId === sessionId && block?.endSeq === data.seq && block?.code === data.code
    && (recordedProvider === undefined || recordedProvider === block.provider) ? block : undefined
  const provider = recordedProvider ?? blocked?.provider ?? (error && (KEY_CODES.has(data.code) || data.code === 'QUOTA')
    ? legacyProvider(entries, endIndex, data) : undefined)
  const status = typeof error?.status === 'number' ? error.status : blocked?.status
  const requestId = typeof error?.requestId === 'string' && error.requestId.trim() !== '' ? error.requestId : blocked?.requestId
  return { blocked, provider, status, requestId }
}

// What Technical details lists, and copies in English for a report.
export function failureFacts(data, { status, requestId } = {}) {
  const facts = []
  if (data.code) facts.push(['Code', t('Code'), data.code])
  if (typeof status === 'number') facts.push(['HTTP status', t('HTTP status'), String(status)])
  if (typeof requestId === 'string' && requestId.trim() !== '') facts.push(['Request ID', t('Request ID'), requestId])
  // DSH already blanks an AUTH message; it never shows here either way.
  if (data.code !== 'AUTH' && data.message) facts.push(['Message', t('Provider message'), data.message])
  return facts
}

function TechnicalDetails({ facts }) {
  const [copied, setCopied] = useState(false)
  if (facts.length === 0) return null
  const copy = () => {
    const text = facts.map(([name, , value]) => `${name}: ${value}`).join('\n')
    void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1000) }).catch(() => {})
  }
  return h('details', { className: 'bt-fail-tech' },
    h('summary', null, t('Technical details')),
    h('dl', null, facts.map(([name, label, value]) => [h('dt', { key: `${name}:t` }, label), h('dd', { key: `${name}:d` }, value)])),
    h('button', { type: 'button', className: 'bt-mini bt-fail-copy', onClick: copy }, copied ? h(CheckIcon) : h(CopyIcon), copied ? t('Copied') : t('Copy')))
}

export const FailureCell = withoutOpeningTurn(TurnFailure, ({ node }) => node?.location?.turn?.turn ?? node?.data?.turn)

function TurnFailure({ node, sessionId, openingSessions, useRoster, useTurnClock, useWork, actions }) {
  const roster = useRoster(value => value)
  const data = node?.data ?? {}
  const bot = roster.byId?.[sessionId]
  const consecutiveFailures = (typeof useWork === 'function' ? useWork(work => work?.failures?.[sessionId]) : undefined) ?? roster.failures?.[sessionId] ?? 0
  const subscribe = useMemo(() => openingSessions === undefined ? NO_SUBSCRIBE
    : notify => watchRoomOpeningBinding(openingSessions, () => sessionId, notify), [openingSessions, sessionId])
  const read = () => {
    const binding = openingSessions?.binding?.(sessionId)
    return binding?.sessionId === sessionId ? binding?.eventSource?.getSnapshot() ?? null : null
  }
  const window = useSyncExternalStore(subscribe, read, read)
  const failure = useMemo(() => failureOf(window?.entries, data, sessionId, bot?.blocked), [window, data, sessionId, bot?.blocked])
  // A later turn, or a later part of the Bot's chat, has moved past this failure.
  const later = useTurnClock(state => Object.keys(state[sessionId] ?? {}).some(turn => Number(turn) > data.turn))
  const account = useAccountView(actions)
  const signedIn = account?.status === 'credential-stored'
  const topUp = topUpOf(account)
  const [keyingProvider, setKeyingProvider] = useState(null)
  const [retry, setRetry] = useState('idle')
  const [error, setError] = useState('')
  const [switching, setSwitching] = useState('idle')
  const switchBusy = useRef(false)
  // A sign-in started here to leave a failing key route, with the model the Bot was on.
  const [joining, setJoining] = useState(null)
  const { blocked, provider: failedProvider, status } = failure
  const currentProvider = providerOf(bot, roster)
  const text = failureText(data.code, { name: bot?.name ?? t('This Bot'), provider: providerName(roster, failedProvider), status })
  const facts = failureFacts(data, failure)
  const inCurrentPart = bot !== undefined && currentPart(bot) === sessionId
  const current = inCurrentPart && !later
  const cliProvider = Object.hasOwn(USAGE_LIMIT, data.code) ? USAGE_LIMIT[data.code] : undefined
  const canSwitch = typeof actions.cliLoginSwitch === 'function' && typeof actions.openCliLogin === 'function'
  const settledSwitch = !current && inCurrentPart && canSwitch && cliProvider !== undefined && cliProviderOf(bot.model) === cliProvider
  const switchAccount = async () => {
    if (switchBusy.current) return
    switchBusy.current = true
    setSwitching('busy')
    setError('')
    try {
      // The switch's own attempt (#2064): the row reads it, even when it already ended.
      const switched = await actions.cliLoginSwitch(bot.id, cliProvider)
      await actions.refreshModels?.()
      actions.openCliLogin(bot.id, cliProvider, ...(typeof switched?.attemptId === 'string' ? [undefined, switched.attemptId] : []))
      setSwitching('idle')
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
      setSwitching('confirm')
    } finally { switchBusy.current = false }
  }
  // The key route never takes the account's credential, so a sign-in alone leaves the Bot
  // failing; it moves onto the account route. With no account model listed yet, the
  // user picks one.
  const moveToAccount = () => {
    const model = accountModel(roster)
    if (model === undefined) { actions.showDetails?.(sessionId); return }
    if (model === bot.model) return
    setError('')
    void Promise.resolve(actions.updateBot(bot.id, { model })).catch(failure => setError(hostText(failure?.message ?? String(failure))))
  }
  const listed = accountModel(roster)
  useEffect(() => {
    if (joining === null || !signedIn) return undefined
    // A model the user picked meanwhile stands.
    if (bot === undefined || bot.model !== joining.from) { setJoining(null); return undefined }
    if (listed !== undefined) { setJoining(null); moveToAccount(); return undefined }
    // The account's models come with the next listing; without them for a while, the
    // user picks.
    void actions.refreshModels?.()
    const timer = setTimeout(() => { setJoining(null); actions.showDetails?.(sessionId) }, ACCOUNT_MODELS_WAIT_MS)
    return () => clearTimeout(timer)
  }, [joining, signedIn, listed])
  const official = failedProvider === OFFICIAL && currentProvider === OFFICIAL
  const keyEligible = (failedProvider === undefined || failedProvider === currentProvider) && currentProvider !== ACCOUNT
    && !['acp', 'hermes-remote', 'claude-code-plugin'].includes(routeOf(currentProvider).connectedBy)
  const canSignIn = current && typeof actions.signIn === 'function' && actions.canSignIn?.() === true
  const keyHere = typeof actions.setProviderKey === 'function' && currentProvider !== undefined
  const keying = keyingProvider === currentProvider
  const toggleKey = () => setKeyingProvider(value => value === currentProvider ? null : currentProvider)
  const keyElsewhere = currentProvider === OFFICIAL && actions.openHarnessOnboarding ? () => actions.openHarnessOnboarding(OFFICIAL) : manageModels(actions)
  const viaAccount = () => {
    if (signedIn) { moveToAccount(); return }
    setJoining({ from: bot.model })
    actions.signIn()
  }
  const runs = {
    key: keyHere ? toggleKey : keyElsewhere,
    rekey: keyHere ? toggleKey : keyElsewhere,
    'sign-in': viaAccount,
    'use-account': viaAccount,
    'sign-in-again': () => actions.signIn(),
    'switch-account': () => { setError(''); setSwitching('confirm') },
    model: actions.showDetails ? () => actions.showDetails(sessionId) : undefined,
    'new-part': typeof actions.newPartClean === 'function' && bot !== undefined
      ? () => {
        setRetry('busy')
        setError('')
        void Promise.resolve(actions.newPartClean(bot.id, sessionId))
          .then(() => setRetry('sent'), (failure) => { setRetry('idle'); setError(hostText(failure?.message ?? String(failure))) })
      }
      : undefined,
  }
  const canNewPart = current && bot !== undefined && bot.kind !== 'dsh' && bot.sessionPinned !== true && typeof actions.newPartClean === 'function'
  const showRepeatHint = current && canNewPart && consecutiveFailures >= 2 && isConsecutiveRecoverableCode(data.code)
  const fixes = current
    ? fixesFor(data.code, { canSignIn, canSwitch, canNewPart, official, topUp: topUp !== undefined, keyEligible }).filter(fix => fix === 'top-up' || runs[fix] !== undefined)
    : settledSwitch ? ['switch-account'] : []
  // A turn another Bot asked for answers that Bot, which was already told it failed.
  // Retry would answer the user's last message instead, so it is not offered.
  const asked = current && isHiddenTurn(roster, sessionId, data.turn)
  const held = KEY_CODES.has(data.code) && !keyEligible ? undefined : blocked
  const retrying = current && !asked && typeof actions.resume === 'function' && retryShown(data.code, held)
  // Once a credential failure is fixed, going on is the next step.
  const retryFirst = retrying && (fixes.length === 0 || CREDENTIAL_CODES.has(data.code))
  const resume = () => {
    setRetry('busy')
    setError('')
    void Promise.resolve(actions.resume(bot.id))
      .then(() => setRetry('sent'), (failure) => { setRetry('idle'); setError(hostText(failure?.message ?? String(failure))) })
  }
  const button = (fix, primary) => {
    const className = primary ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm'
    if (fix === 'top-up') {
      return h('a', { key: fix, className: `${className} bt-fail-link`, href: data.code === 'ACCOUNT_QUOTA' ? topUp : TOP_UP_URL, target: '_blank', rel: 'noopener noreferrer' }, FIX_LABELS[fix]())
    }
    const toggles = keyHere && (fix === 'key' || fix === 'rekey')
    return h('button', { key: fix, type: 'button', className, 'aria-expanded': toggles ? keying : undefined, onClick: () => runs[fix]() }, FIX_LABELS[fix](signedIn))
  }
  const retryButton = primary => h('button', { key: 'retry', type: 'button', className: primary ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm', disabled: retry !== 'idle', onClick: resume }, retry === 'idle' ? t('Retry') : t('Retrying…'))
  const row = retryFirst
    ? [retryButton(true), ...fixes.map(fix => button(fix, false))]
    : [...fixes.map((fix, index) => button(fix, current && index === 0)), retrying ? retryButton(false) : null]
  const hasActions = row.some(Boolean)
  const confirmSwitch = switching !== 'idle' && fixes.includes('switch-account')
  return h('div', { className: 'bt-fail', 'data-settled': !current || !hasActions ? '' : undefined, role: 'status' },
    h('div', { className: 'bt-fail-head' }, h('span', { className: 'bt-fail-dot', 'aria-hidden': true }), h('span', { className: 'bt-fail-text' }, text)),
    showRepeatHint ? h('div', { className: 'bt-fail-hint' }, t('This conversation has failed several times in a row. Try Start clean part or /new-part.')) : null,
    hasActions ? h('div', { className: 'bt-fail-actions' }, confirmSwitch ? [
      h('span', { key: 'confirm' }, t('This stops running Bot work for this account. Continue?')),
      h('button', { key: 'continue', type: 'button', className: current ? 'bt-send bt-fail-go' : 'bt-soft bt-soft-sm', disabled: switching === 'busy', onClick: switchAccount }, t('Continue')),
      h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: switching === 'busy', onClick: () => { setSwitching('idle'); setError('') } }, t('Cancel')),
    ] : row) : null,
    keying && keyHere && (fixes.includes('key') || fixes.includes('rekey')) ? h(ModelKeyCard, {
      model: { provider: currentProvider, providerName: providerName(roster, currentProvider) }, actions, onSaved: () => setKeyingProvider(null),
    }) : null,
    hasActions && error && (current || confirmSwitch) ? h('div', { className: 'bt-fail-error', role: 'alert' }, error) : null,
    h(TechnicalDetails, { facts }))
}

export const TURN_ERROR_CSS = `
.bt-fail{display:flex;flex-direction:column;gap:10px;margin:4px 0 6px;width:max-content;max-width:min(550px,86%);padding:12px 14px;border-radius:16px;background:var(--bt-card);box-shadow:inset 0 0 0 1px var(--bt-line);box-sizing:border-box;color:var(--bt-ink);font-size:14px;line-height:20px}
.bt-fail[data-settled]{gap:4px;padding:2px 0;background:none;box-shadow:none;color:var(--bt-ink-2);font-size:13px;line-height:18px}
.bt-fail-head{display:flex;align-items:flex-start;gap:8px;min-width:0}
.bt-fail-dot{flex:none;width:7px;height:7px;margin-top:6.5px;border-radius:50%;background:var(--bt-danger)}
.bt-fail[data-settled] .bt-fail-dot{margin-top:5.5px}
.bt-fail-text{min-width:0;overflow-wrap:anywhere}
.bt-fail-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-left:15px}
.bt-fail-actions .bt-fail-go{height:28px;padding:0 12px;font:inherit;font-size:12px}
.bt-fail-link{display:inline-flex;align-items:center;box-sizing:border-box;text-decoration:none}
.bt-fail:has(.bt-model-key){width:min(480px,86%)}
.bt-fail .bt-q.bt-model-key{margin:0 0 0 15px;width:auto;padding:0;background:none;box-shadow:none;border-radius:0;animation:none}
.bt-fail-error{margin-left:15px;font-size:12px;line-height:17px;color:var(--st-bad-strong,var(--bt-danger));overflow-wrap:anywhere}
.bt-fail-hint{margin-left:15px;font-size:12.5px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-fail-tech{margin-left:15px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-fail-tech summary{width:max-content;cursor:pointer;color:var(--bt-ink-3)}
.bt-fail-tech summary:hover{color:var(--bt-ink-2)}
.bt-fail-tech dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 10px;margin:6px 0}
.bt-fail-tech dt{color:var(--bt-ink-3)}
.bt-fail-tech dd{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text}
.bt-fail-copy{display:inline-flex;align-items:center;gap:4px}
.bt-fail-copy svg{width:13px;height:13px}
`
