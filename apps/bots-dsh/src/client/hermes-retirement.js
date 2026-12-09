import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HermesMark } from './hermes-mark.js'
import { AgentMark } from './marks.js'
import { CloseIcon, InfoIcon } from './icons.js'
import { currentPart } from './text.js'
import { hostText, t } from './i18n.js'
import { useEscape } from './overlay-hooks.js'
import { hermesSchedules, isLocalHermes, isRemoteHermes } from '../shared/hermes-retirement.js'
import { routeAllowed } from '../shared/route-policy.js'
import { ownToolsRefused } from '../shared/own-tools.js'

export const LOCAL_HERMES = 'acp-hermes'
export const openCodingAgents = (actions, provider = LOCAL_HERMES) => actions?.openSettings?.('plugin:acp-agents', provider)
export const remoteShown = roster => roster?.remoteHermes?.shown === true
export const savedRemote = connection => Boolean(connection?.ssh?.host || connection?.address || connection?.profile)
export const remoteComputer = connection => connection?.ssh?.host || connection?.address?.replace(/^https?:\/\//, '').replace(/\/$/, '') || ''
export const moveText = () => t('Move to Hermes')
export const RemoteSoft = ({ primary, children, ...props }) => h('button', {
  type: 'button', className: 'bt-soft bt-soft-sm', 'data-primary': primary || undefined, ...props,
}, children)
export const LocalSetupAction = ({ actions }) => h(RemoteSoft, { onClick: () => openCodingAgents(actions) }, t('Open Coding agents'))

export function RemoteSettingsFallback({ actions }) {
  return h('div', { className: 'bt-setcard-body' },
    h('p', { className: 'bt-setcard-missing' }, t('Remote Hermes is not set up on this computer. Hermes runs here through Coding agents.')),
    h(LocalSetupAction, { actions }))
}

export function RemoteModelMessage() {
  return h('div', { className: 'bt-remote-model-message' },
    h('p', null, t('Remote Hermes is being retired. Move this Bot to Hermes on this computer.')))
}

export function LocalAgentSetup({ tab, onSetup }) {
  return h('div', { className: 'bt-mp-setup' },
    h('span', { className: 'bt-hermes-disc' }, tab.id === LOCAL_HERMES ? h(HermesMark, { size: 40 }) : h(AgentMark, { id: tab.id, name: tab.name, size: 40 })),
    h('h3', null, t('{agent} on this computer', { agent: tab.name })),
    h('p', null, t('Run your own {cli} CLI here, as a model in DSH.', { cli: tab.cli }), h('br'),
      t('Install it, sign in, then turn it on.')),
    h(RemoteSoft, { primary: true, onClick: () => onSetup(tab.id) }, t('Set up {agent}', { agent: tab.name })))
}

export function RemoteComposerStrip({ sessionId, useRoster, actions }) {
  const roster = useRoster(value => value)
  const bot = roster.byId?.[sessionId]
  const ref = useRef(null)
  const shown = remoteShown(roster) && bot && bot.id === roster.prefs?.hermesRemote?.pairedBotId
    && sessionId === currentPart(bot) && isRemoteHermes(bot.appliedModel ?? bot.model)
  useLayoutEffect(() => {
    const strip = ref.current
    const card = strip?.closest('[data-composer-card]')
    if (!card) return undefined
    const measure = () => card.style.setProperty('--bt-remote-strip-height', `${strip.getBoundingClientRect().height}px`)
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(strip)
    return () => { observer?.disconnect(); card.style.removeProperty('--bt-remote-strip-height') }
  }, [sessionId, shown])
  if (!shown) return null
  return h('div', { ref, className: 'bt-remote-strip bt-retirement' },
    h('p', null, t('Remote Hermes is being retired. Hermes on this computer replaces it.')),
    h(RemoteSoft, { disabled: Boolean(roster.readOnly), onClick: () => actions.openHermesMove(bot.id) }, moveText()))
}

// The scope owns its portal. Make the other body branches inert while it is open,
// including a newly mounted Settings branch, and restore their previous states.
export function RetirementModal({ label, step, close, busy = false, dialogClass, children }) {
  const layer = useRef(null)
  const dialog = useRef(null)
  useEscape(() => { if (!busy) close() })
  useLayoutEffect(() => {
    const node = layer.current
    if (!node) return undefined
    const active = document.activeElement
    const siblings = new Map()
    const cover = () => {
      for (const sibling of document.body.children) {
        if (sibling === node || siblings.has(sibling) || ['SCRIPT', 'STYLE', 'LINK'].includes(sibling.tagName)) continue
        siblings.set(sibling, sibling.hasAttribute('inert'))
        sibling.setAttribute('inert', '')
      }
    }
    cover()
    dialog.current?.focus()
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(cover) : null
    observer?.observe(document.body, { childList: true })
    return () => {
      observer?.disconnect()
      for (const [sibling, inert] of siblings) if (!inert) sibling.removeAttribute('inert')
      if (active?.isConnected) active.focus()
    }
  }, [])
  const trap = event => {
    if (event.key !== 'Tab') return
    const buttons = [...dialog.current.querySelectorAll('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]')]
    const first = buttons[0], last = buttons.at(-1)
    if (!first || (event.shiftKey ? event.target === first || event.target === dialog.current : event.target === last)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first ?? dialog.current)?.focus()
    }
  }
  return createPortal(h('div', { ref: layer, className: 'bt-hermes-layer bt-retirement-layer bt-retirement' },
    h('div', { className: 'bt-scrim', onMouseDown: busy ? undefined : close }),
    h('section', { ref: dialog, className: `bt-hermes-wizard ${dialogClass ?? ''}`, role: 'dialog', 'aria-modal': true,
      'aria-label': label, 'data-step': step, tabIndex: -1, onKeyDown: trap }, children)), document.body)
}

const wizardButton = (label, onClick, { primary = false, disabled } = {}) => h('button', {
  className: `bt-hw-button bt-hw-${primary ? 'primary' : 'secondary'}`, type: 'button', onClick, disabled,
}, label)

function Handoff({ computer, complete }) {
  return h('div', { className: 'bt-hw-handoff', 'data-complete': complete || undefined, 'aria-hidden': true },
    h('span', { className: 'bt-hw-origin' }, h(HermesMark, { size: 36 }), computer ? h('small', null, computer) : null),
    h('svg', { viewBox: '0 0 164 50' }, h('path', { d: 'M0 36 Q82 -5 164 36' }), h('circle', { cx: 0, cy: 0, r: 2 })),
    h('span', null, h('span', { className: 'bt-hermes-disc' }, h(AgentMark, { id: LOCAL_HERMES, name: 'Hermes', size: 36 })),
      h('small', null, t('This computer'))))
}

function runnableHermes(roster) {
  const rows = (roster.models ?? []).filter(row => isLocalHermes(row.ref)
    && !row.missing && !row.needsKey && !row.needsSignIn && !row.needsAccount && !row.covered && !row.superseded)
  return rows.find(row => row.ref === 'acp-hermes/default') ?? rows.find(row => row.ref === roster.defaultModel) ?? rows[0]
}

function movePayload(bot, schedules) {
  return { botId: bot.id, sessionId: currentPart(bot), model: bot.model ?? bot.appliedModel, schedules }
}

function useSchedules(actions, sessionId) {
  const [answer, setAnswer] = useState(null)
  useEffect(() => {
    if (!sessionId) return undefined
    let current = true
    Promise.resolve().then(() => actions.schedules()).then(
      view => { if (current) setAnswer({ sessionId, ids: hermesSchedules(view, sessionId) }) },
      error => { if (current) setAnswer({ sessionId, error: hostText(error.message) }) })
    return () => { current = false }
  }, [actions, sessionId])
  return answer?.sessionId === sessionId ? answer : null
}

const scheduleLine = () => t('This Bot’s schedules will follow it to the new chat.')

export function RemoteMoveConfirmation({ bot, target, actions, fromLabel, toLabel, onCancel, onMoved }) {
  const schedules = useSchedules(actions, currentPart(bot))
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const title = t('Move to Hermes?')
  const submit = async () => {
    if (inFlight.current || !schedules?.ids) return
    inFlight.current = true
    setPending(true)
    try {
      const result = await actions.switchRouteInChat(bot.id, target.ref, target.effort === undefined ? {} : { effort: target.effort }, {
        hermesMove: movePayload(bot, schedules.ids),
      })
      if (result?.status === 'switched') onMoved(result)
    } catch (failure) {
      setError(hostText(failure.message))
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }
  return h('div', { className: 'bt-model-step bt-model-confirm bt-retirement', role: 'group', 'aria-label': title },
    h('div', { className: 'bt-model-confirm-title' }, title),
    h('div', { className: 'bt-model-confirm-move' }, `${fromLabel} → ${toLabel}`),
    h('div', { className: 'bt-model-confirm-text' },
      t("{bot}'s Remote Hermes chat stays here as history. Hermes starts a new conversation on this computer; it does not bring the old one.", { bot: bot.name }),
      schedules?.ids?.length ? h('p', null, scheduleLine()) : null),
    error || schedules?.error ? h('p', { role: 'alert' }, error || schedules.error) : null,
    h('div', { className: 'bt-model-confirm-actions' },
      h('button', { type: 'button', className: 'bt-model-confirm-cancel', onClick: onCancel, disabled: pending }, t('Keep Remote for now')),
      h('button', { type: 'button', className: 'bt-model-confirm-go', onClick: submit, disabled: pending || !schedules?.ids }, moveText())))
}

export function RemoteMoveOverlay({ useRoster, useUi, actions, canMove }) {
  const roster = useRoster(value => value)
  const { hermesMove, settings } = useUi(value => value)
  if (!hermesMove || !canMove() || (hermesMove.team !== undefined && hermesMove.team !== roster.workspaceId)) return null
  return h(RemoteMoveSheet, { key: hermesMove.token, sheet: hermesMove, roster, actions, hidden: Boolean(settings) })
}

function RemoteMoveSheet({ sheet, roster, actions, hidden }) {
  const [step, setStep] = useState(1)
  const [selected, setSelected] = useState(sheet.botId)
  const [busy, setBusy] = useState(false)
  const [checked, setChecked] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(null)
  const inFlight = useRef(false)
  const connection = roster.prefs?.hermesRemote
  const computer = remoteComputer(connection)
  const target = runnableHermes(roster)
  const eligible = (roster.bots ?? []).filter(bot => isRemoteHermes(bot.model ?? bot.appliedModel)
    && !bot.sessionPinned && !bot.shellHeld && bot.shell !== false && (!target || routeAllowed(bot, target.ref, roster.routePolicy) && !ownToolsRefused(bot, target)))
  const bot = eligible.find(bot => bot.id === selected) ?? eligible.find(bot => bot.id === connection?.pairedBotId) ?? eligible[0]
  const schedules = useSchedules(actions, step === 2 && bot ? currentPart(bot) : undefined)
  const close = () => actions.closeHermesMove(sheet)
  const run = async action => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try { await action() }
    catch (failure) { setError(hostText(failure.message)) }
    finally { setBusy(false); inFlight.current = false }
  }
  const submit = () => run(async () => {
    const result = await actions.switchRouteInChat(bot.id, target.ref, {}, { hermesMove: movePayload(bot, schedules.ids) })
    if (result === undefined) return
    const live = actions.hermesRoster()?.byId?.[bot.id]
    if (result.status !== 'switched' || !live || currentPart(live) !== result.sessionId || live.appliedModel !== target.ref) {
      throw new Error(t('The new Hermes chat could not be verified. Check the Bot’s current chat.'))
    }
    setDone({ id: bot.id, name: bot.name, history: Boolean(live.remoteHermesHistory) })
    setStep(3)
  })
  if (hidden) return null
  const title = moveText()
  let heading, content, left, right
  if (step === 1) {
    heading = t('Hermes on this computer')
    content = target ? h('p', { className: 'bt-hw-status-line', role: 'status' }, t('✓ Hermes is ready on this computer.'))
      : h(Fragment, null,
        h('p', { className: 'bt-hw-lead' }, t("Hermes isn't set up on this computer yet. Install it, sign in, then turn it on in Coding agents.")),
        h('div', { className: 'bt-hw-note' }, h(InfoIcon),
          h('span', null, t('Hermes (ACP) runs Hermes here. If your Hermes lives only on another computer, install Hermes on this one to keep chatting with it from Automagik.'))),
        checked ? h('p', { className: 'bt-hw-quiet', role: 'status' }, t('Hermes is still unavailable on this computer.')) : null)
    left = wizardButton(t('Cancel'), close, { disabled: busy })
    right = target ? wizardButton(t('Next'), () => setStep(2), { primary: true, disabled: busy })
      : h(Fragment, null, wizardButton(t('Check again'), () => run(async () => { await actions.refreshModels(); setChecked(true) }), { disabled: busy }),
        wizardButton(t('Open Coding agents'), () => actions.hermesMoveSetup(sheet), { primary: true, disabled: busy }))
  } else if (step === 2) {
    heading = t('Choose the Bot')
    content = h(Fragment, null,
      h('div', { className: 'bt-hw-bots', role: 'radiogroup', 'aria-label': heading },
        eligible.map(entry => h('label', { key: entry.id, className: 'bt-hw-bot', 'aria-checked': entry.id === bot?.id },
          h('input', { type: 'radio', name: 'move-bot', value: entry.id, checked: entry.id === bot?.id, disabled: busy, onChange: () => setSelected(entry.id) }),
          h('span', { className: 'bt-hw-bot-copy' }, h('strong', null, entry.name),
            h('small', null, entry.id === connection?.pairedBotId && computer ? t('Paired with {computer}', { computer }) : t('Remote Hermes')))))),
      h('p', { className: 'bt-hw-quiet', 'data-bot-copy': '' }, bot
        ? t('{bot} will run on Hermes on this computer. Its Remote Hermes chat stays here as history. Hermes starts a new conversation: it does not bring the old one.', { bot: bot.name })
        : t('No Bots can move from Remote Hermes.'),
        schedules?.ids?.length ? h(Fragment, null, h('br'), scheduleLine()) : null))
    left = wizardButton(t('Back'), () => setStep(1), { disabled: busy })
    right = wizardButton(title, submit, { primary: true, disabled: busy || !bot || !target || !schedules?.ids || Boolean(roster.readOnly) })
  } else if (done) {
    heading = t('Done')
    content = h(Fragment, null,
      h('p', { className: 'bt-hw-status-line', role: 'status' }, t('{bot} now runs on Hermes on this computer.', { bot: done.name })),
      savedRemote(connection) ? h('p', { className: 'bt-hw-quiet' }, t('Your Remote Hermes connection stays saved. You can manage it in Settings.'))
        : done.history ? h('p', { className: 'bt-hw-quiet' }, t('Your Remote Hermes chat stays here as history.')) : null)
    left = wizardButton(t('Close'), close)
    right = wizardButton(t("Open {bot}'s chat", { bot: done.name }), () => { actions.closeHermesMove(sheet, true); actions.openSession(done.id) }, { primary: true })
  }
  return h(RetirementModal, { label: title, step, close, busy, dialogClass: 'bt-hermes-move' },
    h('header', { className: 'bt-hw-head' }, h('div', { className: 'bt-hw-identity' }, h(HermesMark, { size: 36 }),
      h('div', null, h('strong', null, title), h('small', null, computer
        ? t('From Remote Hermes on {computer} to this computer', { computer })
        : t('From Remote Hermes to this computer'))),
      h('button', { type: 'button', className: 'bt-hw-close', 'aria-label': t('Close Move to Hermes'), disabled: busy, onClick: close }, h(CloseIcon)))),
    h('div', { className: 'bt-hw-content' }, h(Handoff, { computer, complete: step === 3 }),
      h('p', { className: 'bt-hw-step' }, t('Step {step} of 3', { step })), h('h2', null, heading), content,
      error || schedules?.error ? h('p', { role: 'alert' }, error || schedules.error) : null),
    h('footer', { className: 'bt-hw-foot' }, h('div', null, left), h('div', null, right)))
}
