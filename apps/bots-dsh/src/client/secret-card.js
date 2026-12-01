// Secret cards: a Bot's request_secret shows a card where the user types a key the
// Bot never sees. The settings page lists the saved keys. Values only travel from these
// inputs to the host; nothing here reads one back.
import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { CheckIcon, CloseIcon, PencilIcon, TrashIcon } from './icons.js'
import { BotMark } from './mark.js'
import { contentText, currentPart } from './text.js'
import { dateLocale, hostText, t } from './i18n.js'
import { SPRING_POP, SPRING_SHAPE, spring } from './motion.js'
import { useDockHold } from './card-hold.js'
import { heldCardKey } from './sources.js'
import { CellEmpty } from './cell-empty.js'
import { GITHUB_FIELDS, githubPermissions, githubTokenUrl } from '../shared/github-token.js'

const MIN_VALUE = 4
const NONE = {}
const typedKeyName = /^[A-Za-z][\w-]{0,63}$/
const normalizedKeyName = name => name.trim().toUpperCase().replace(/-/g, '_')
const storeProof = roster => {
  const store = roster?.secretSources?.store
  if (store === undefined) return undefined
  return { teamTag: store.teamTag, storeId: store.storeId, storeRev: store.storeRev }
}
const reviewedKey = (roster, ...target) => JSON.stringify([storeProof(roster), ...target])
const requestKey = (roster, sessionId, request) => reviewedKey(roster, sessionId, request.id, request.name, request.status, request.purpose, request.askedAt)
const fillRequest = request => request?.kind === 'fill' && request.source !== 'vault'

export const KeyIcon = () => h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M7 9.5a3.5 3.5 0 1 1 0 .01z' }), h('path', { d: 'M10.4 10.6L17 10.6M14.5 10.6v2.4M16.6 10.6v1.8' }))
const LockIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M6.5 9V7a3.5 3.5 0 0 1 7 0v2' }), h('rect', { x: 4.5, y: 9, width: 11, height: 8, rx: 2 }))
const WarnIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M10 3.5l7 12.5H3z' }), h('path', { d: 'M10 8.5v3.5M10 14.2h.01' }))

// Password managers ignore a text field masked by CSS, so it never offers to save the
// key; browsers without that CSS fall back to a new-password field.
const MASK_BY_CSS = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-text-security', 'disc')

// RFC 0034 Q10: only a page on this computer unlocks; Pocket and remote pages may approve only.
const insecure = () => typeof location !== 'undefined'
  && !/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(location.hostname)

const when = time => (Number.isFinite(time) ? new Date(time).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '')

export function MaskedInput({ value, onChange, onEnter, label, inputRef, autoFocus = false, disabled = false, passwordType = false }) {
  const maskByCss = MASK_BY_CSS && !passwordType
  return h('input', {
    className: 'bt-secret-input',
    type: maskByCss ? 'text' : 'password',
    disabled,
    'data-masked': maskByCss ? '' : undefined,
    value,
    ref: inputRef,
    autoFocus,
    autoComplete: maskByCss ? 'off' : 'new-password',
    autoCorrect: 'off',
    autoCapitalize: 'off',
    spellCheck: false,
    'data-1p-ignore': '',
    'data-lpignore': 'true',
    'data-bwignore': '',
    'data-form-type': 'other',
    'aria-label': label,
    placeholder: label ?? t('Paste or type the key'),
    onChange: onChange === undefined ? undefined : event => onChange(event.target.value),
    onKeyDown: (event) => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
      event.preventDefault()
      onEnter?.()
    },
  })
}

function SecretHead({ bot, title, detail, name, onClose }) {
  return h('div', { className: 'bt-q-head bt-secret-head' },
    h('span', { className: 'bt-secret-who' }, h(BotMark, { bot, size: 28 }), h('span', { className: 'bt-secret-lock' }, h(LockIcon))),
    h('div', { className: 'bt-q-text' },
      h('p', { className: 'bt-q-title' }, title),
      h('div', { className: 'bt-q-detail' }, h('code', { className: 'bt-secret-name' }, name), detail ? ` · ${detail}` : '')),
    onClose ? h('button', { type: 'button', className: 'bt-q-x', 'aria-label': t('Cancel the request'), title: t('Cancel'), onClick: onClose }, h(CloseIcon)) : null)
}

// How to make the GitHub token a Bot asked for (#316): GitHub's new fine-grained token page,
// pre-filled with the expiration and the permissions of the declared work, and the fields to
// check there. GitHub's field names stay as GitHub shows them; the sentences are translated.
export function GitHubSteps({ bot, work }) {
  return h('div', { className: 'bt-secret-steps', role: 'note' },
    h('ol', null,
      h('li', null, h('a', { href: githubTokenUrl(work), target: '_blank', rel: 'noopener noreferrer' }, t("Open GitHub's new fine-grained token page."))),
      h('li', null, t('Under “{field}”, choose “{value}”.', { field: GITHUB_FIELDS.expiration, value: GITHUB_FIELDS.days })),
      h('li', null, t('Under “{field}”, choose “{value}” and pick the ones {bot} works on.', { field: GITHUB_FIELDS.repositoryAccess, value: GITHUB_FIELDS.onlySelected, bot: bot.name })),
      h('li', null, t('Under “{field}”, set only these:', { field: GITHUB_FIELDS.permissions }),
        h('ul', null, githubPermissions(work).map(entry => h('li', { key: entry.name }, h('code', null, `${entry.label}: ${entry.access}`))))),
      h('li', null, t('Click “{button}”, copy it and paste it below.', { button: GITHUB_FIELDS.generate }))))
}

const macosKeychain = 'macos-keychain'
const windowsCredential = 'windows-credential'
const windowsLabel = 'Windows Credential Manager'
const windowsHint = 'Find a generic credential by its exact target in the current Windows logon session.'
const keychainHint = 'macOS may ask on this Mac. Choose “Allow”, not “Always Allow”.'

const GNOME_PROVIDER_ID = 'secret-service'
const GNOME_PROVIDER_LABEL = 'Secret Service (GNOME Keyring)'
const createdLabel = created => {
  const time = new Date(Number(created) * 1000)
  return t('Created: {time}', { time: Number.isFinite(time.getTime()) ? time.toISOString() : created })
}

export function SecretCard({ sessionId, bot, request, roster, actions, inline = false }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const hold = useDockHold(sessionId, 'secret', request.id, actions, inline)
  const noteId = useId()
  const run = (make) => {
    if (busyRef.current) return undefined
    hold()
    busyRef.current = true
    setBusy(true)
    setError('')
    return Promise.resolve().then(make).then(() => setValue(''), failure => setError(failure?.message ?? String(failure))).finally(() => {
      busyRef.current = false
      setBusy(false)
    })
  }
  const cancel = () => run(() => actions.secretCancel(request.id))
  const long = value.trim().length >= MIN_VALUE
  const save = () => { if (long && !busy) void run(() => actions.secretSet({ requestId: request.id, value, store: storeProof(roster) })) }
  const warn = insecure() ? h('div', { className: 'bt-secret-warn', role: 'note' }, h(WarnIcon), t('This page is not on HTTPS: the key crosses the network unencrypted.')) : null
  if (!fillRequest(request)) return h(CellEmpty)
  return h('div', { className: 'bt-q bt-secret', role: 'group', 'aria-describedby': noteId, 'data-kind': request.kind, onFocusCapture: hold, onPointerDownCapture: hold },
    h(SecretHead, {
      bot,
      title: t('{name} needs a key', { name: bot.name }),
      detail: request.purpose,
      name: request.name,
      onClose: busy ? undefined : cancel,
    }),
    Array.isArray(request.github) && request.github.length > 0 ? h(GitHubSteps, { bot, work: request.github }) : null,
    h('div', { className: 'bt-secret-body' },
      h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value, onChange: next => { hold(); setValue(next) }, onEnter: save, label: t('Value of {name}', { name: request.name }) }))),
    h('div', { className: 'bt-secret-note', id: noteId },
      t("{bot} never sees the value. It reaches {bot}'s shell as ", { bot: bot.name }), h('code', null, `$DSH_SECRET_${request.name}`), '.',
      value !== '' && !long ? t(' At least {count} characters.', { count: MIN_VALUE }) : ''),
    warn,
    error ? h('div', { className: 'bt-secret-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-q-foot' },
      h('button', { type: 'button', className: 'bt-q-btn', disabled: busy, onClick: cancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-q-submit', disabled: !long || busy, onClick: save }, busy ? t('Saving…') : t('Save'))))
}

function SettledSecret({ bot, request }) {
  const canceled = request.status === 'canceled'
  const text = canceled ? t('{bot} asked for {name}', { bot: bot.name, name: request.name })
    : t('Saved {name}', { name: request.name })
  return h('div', { className: 'bt-q bt-q-settled bt-secret bt-secret-done', role: 'group', 'aria-label': text, 'data-status': request.status },
    h('div', { className: 'bt-q-head' },
      h('span', { className: 'bt-secret-who' }, h(BotMark, { bot, size: 22 })),
      h('div', { className: 'bt-q-text' }, h('p', { className: 'bt-q-title' }, text)),
      canceled ? h('span', { className: 'bt-q-badge' }, t('Canceled')) : h('span', { className: 'bt-q-check bt-secret-check', title: t('Done') }, h(CheckIcon))))
}

function RequestView({ sessionId, bot, request, roster, actions }) {
  return request.status === 'pending'
    ? h(SecretCard, { key: requestKey(roster, sessionId, request), sessionId, bot, request, roster, actions, inline: true })
    : h(SettledSecret, { bot, request })
}

// The card at its request_secret call; a key that was already there gets one line.
export function SecretToolCell({ sessionId, callId, name, done, content, roster, actions, heldCards = NONE }) {
  const bot = roster.byId[sessionId]
  if (!bot) return h(CellEmpty)
  // Call ids repeat across a Bot's chat parts.
  const request = (roster.secretRequests?.[bot.id] ?? []).find(entry => entry.callId === callId && (entry.sessionId ?? sessionId) === sessionId)
  if (request?.status === 'pending' && heldCards[heldCardKey('secret', request.id)] > 0) return h(CellEmpty)
  if (fillRequest(request)) return h('div', { className: 'bt-q-inline' }, h(RequestView, { sessionId, bot, request, roster, actions }))
  if (done && /already saved/.test(contentText(content))) {
    return h('div', { className: 'bt-event' }, h('span', { className: 'bt-secret-event' }, h(KeyIcon), t('{bot} is using {name}', { bot: bot.name, name: name ?? t('a saved key') })))
  }
  // A read-only window shows no card, so the refusal is said in one line, or the Bot
  // just trails off with nothing on screen.
  if (done && contentText(content).startsWith('No card can be shown now')) {
    return h('div', { className: 'bt-event' }, h('span', { className: 'bt-secret-event' }, h(KeyIcon), t('{bot} could not ask for a key: this window can only view the team', { bot: bot.name })))
  }
  return h(CellEmpty)
}

// A card whose call the transcript does not draw (an earlier part of the chat, a
// hidden turn, a call outside the loaded history) waits above the composer instead.
// Once editing starts it keeps that component until completion or cancellation.
export function SecretDock({ sessionId, useRoster, useCards, useHeldCards, actions }) {
  const roster = useRoster(value => value)
  const shown = useCards?.(state => state[sessionId]) ?? NONE
  const held = useHeldCards?.(state => state[sessionId]) ?? NONE
  const bot = roster.byId[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return null
  const drawn = entry => entry.callId && entry.sessionId === sessionId && shown[entry.callId] > 0 && !(held[heldCardKey('secret', entry.id)] > 0)
  const waiting = (roster.secretRequests?.[bot.id] ?? []).filter(entry => fillRequest(entry) && entry.status === 'pending' && !drawn(entry))
  if (waiting.length === 0) return null
  return h('div', { className: 'bt-q-dock bt-secret-dock' }, waiting.map(request => h(SecretCard, { key: requestKey(roster, sessionId, request), sessionId, bot, request, roster, actions })))
}

// -------------------------------------------------------------------------
// Settings page

function PurposeEditor({ secret, onSave }) {
  const [purpose, setPurpose] = useState(secret.purpose ?? '')
  const same = purpose.trim() === (secret.purpose ?? '')
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('What it is for')),
    h('div', { className: 'bt-secret-inline' },
      h('input', { className: 'bt-input', 'aria-label': t('What it is for'), placeholder: t('What it is for'), value: purpose, spellCheck: false, autoComplete: 'off', onChange: event => setPurpose(event.target.value) }),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: same, onClick: () => onSave(purpose.trim()) }, t('Save'))))
}

function ValueEditor({ secret, onSave }) {
  const [value, setValue] = useState('')
  const [replaced, setReplaced] = useState(false)
  const long = value.trim().length >= MIN_VALUE
  const save = () => {
    if (!long) return
    void Promise.resolve(onSave(value)).then(ok => { if (ok) { setValue(''); setReplaced(true) } })
  }
  const edit = next => { setValue(next); setReplaced(false) }
  return h('div', { className: 'bt-secret-edit-block' },
    h('div', { className: 'bt-secret-edit-label' }, t('Replace the value')),
    h('div', { className: 'bt-secret-inline' },
      h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value, onChange: edit, onEnter: save, label: t('New value of {name}', { name: secret.name }) })),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !long, onClick: save }, t('Replace'))),
    value !== '' && !long ? h('div', { className: 'bt-set-hint' }, t('At least {count} characters.', { count: MIN_VALUE }))
      : replaced ? h('div', { className: 'bt-set-hint bt-secret-ok', role: 'status' }, h(CheckIcon), t('Replaced. Bots get the new value from their next command.')) : null)
}

export function SecretRow({ secret, roster, actions, run, open, onToggle }) {
  const [confirm, setConfirm] = useState(null)
  const store = storeProof(roster)
  const readOnly = roster.secretSourcesPresent === false
  useEffect(() => { if (!open) setConfirm(null) }, [open])
  const asker = secret.requestedBy ? roster.byId[secret.requestedBy]?.name ?? t('a deleted Bot') : t('you')
  // A held key is in the list but used nowhere (the loader holds a hand-edited value below
  // the write floor), so the row says why instead of claiming it is merely unused.
  const held = secret.held === true
  const heldLine = t('Held: the saved value is shorter than {count} characters',
    { count: MIN_VALUE })
  const state = held ? heldLine
    : secret.lastUsedAt ? t('last used {time}', { time: when(secret.lastUsedAt) })
      : t('not used yet')
  const meta = [t('Asked by {name}', { name: asker }),
    t('added {time}', { time: when(secret.createdAt) }), state].join(' · ')
  return h('div', { className: 'bt-secret-item', 'data-open': open ? '' : undefined },
    h(readOnly ? 'div' : 'button', { className: 'bt-set-row bt-secret-summary',
      ...(!readOnly && { type: 'button', 'aria-expanded': open, onClick: onToggle }) },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-secret-title' }, h(KeyIcon), h('code', { className: 'bt-secret-name' }, secret.name), secret.purpose ? h('span', { className: 'bt-secret-purpose' }, secret.purpose) : null),
        h('span', { className: 'bt-set-hint' }, meta)),
      secret.unavailable ? h('span', { className: 'bt-set-control' }, h('span', { className: 'bt-tag' }, t('Unavailable'))) : null),
    open && !readOnly ? h('div', { className: 'bt-secret-edit' },
      !secret.conflict && !secret.unavailable ? h(PurposeEditor, { key: secret.purpose ?? '', secret, onSave: purpose => run(actions.secretUpdate(secret.name, { purpose, store })) }) : null,
      held ? h('div', { className: 'bt-secret-warn', role: 'note' }, h(WarnIcon),
        t('Held: nothing uses this key until you save a value of at least {count} characters.',
          { count: MIN_VALUE })) : null,
      secret.importedFrom && !secret.conflict ? h('div', { className: 'bt-set-hint' }, t('This secret is a copy from Bitwarden. Change it there and press Update.'))
        : !secret.unavailable || secret.conflict ? h(ValueEditor, { secret, onSave: value => run(actions.secretSet({ name: secret.name, value, store })) }) : null,
      h('div', { className: 'bt-secret-row-actions' },
        confirm
          ? [
              h('span', { key: 'q', className: 'bt-set-hint' }, t('Delete {name}? Bots lose it at once.', { name: secret.name })),
              h('button', { key: 'no', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirm(null) }, t('Keep')),
              h('button', { key: 'yes', type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', onClick: () => run(actions.secretDelete(confirm.name, confirm.store)) }, t('Delete')),
            ]
          : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', onClick: () => setConfirm({ name: secret.name, store }) }, h(TrashIcon), t('Delete')))) : null)
}

function VaultSourceRow({ source, present, roster, actions, run, open, onToggle }) {
  const [confirm, setConfirm] = useState(null)
  const { name, purpose, definedTwice } = source
  const needsConfirmation = source.confirmation !== undefined
  const unavailable = source.unavailable === true && !needsConfirmation
  useEffect(() => { setConfirm(null) }, [open, definedTwice])
  const account = async () => {
    const store = storeProof(roster)
    await run(actions.vaultStatus(undefined, 'bitwarden').then(status => {
      if (status.state !== 'unlocked' || !status.identity) throw new Error(t('Unlock Bitwarden in Settings and try again.'))
      const { identity, registration, generation } = status
      setConfirm({ kind: 'bind', store, identity, registration, generation, confirmation: source.confirmation })
    }))
  }
  const remove = () => run(confirm.kind === 'clear' ? actions.secretSourceClear(name) : confirm.kind === 'bind'
    ? actions.secretSourceSet({ name, provider: 'bitwarden', confirmation: confirm.confirmation, confirm: true,
      identity: confirm.identity, registration: confirm.registration, generation: confirm.generation, store: confirm.store })
    : actions.secretDelete(confirm.name, confirm.store))
    .then(ok => { if (ok) setConfirm(null) })
  return h('div', { className: 'bt-secret-item', 'data-open': open ? '' : undefined },
    h(present === false ? 'div' : 'button', { className: 'bt-set-row bt-secret-summary',
      ...(present !== false && { type: 'button', 'aria-expanded': open, onClick: onToggle }) },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-secret-title' }, h(KeyIcon), h('code', { className: 'bt-secret-name' }, name),
          purpose ? h('span', { className: 'bt-secret-purpose' }, purpose) : null),
        present === false || definedTwice || needsConfirmation || unavailable ? h('span', { className: 'bt-set-hint' },
          present === false ? t('Unavailable') : definedTwice ? t('Defined twice') : needsConfirmation ? t('Needs confirmation') : t('Unavailable')) : null),
      h('span', { className: 'bt-set-control' }, h('span', { className: 'bt-tag' }, t('From a vault')))),
    open && present !== false ? h('div', { className: 'bt-secret-edit' },
      definedTwice ? h('div', { className: 'bt-secret-warn', role: 'note' }, h(WarnIcon),
        t('Defined twice: this name is also mapped to a vault item, so no Bot can use it. Delete one of them.')) : null,
      unavailable && !['bitwarden', 'bitwarden-secrets'].includes(source.provider) ? h('p', { className: 'bt-set-hint' },
        t('{manager} is not available in this version. Keep this key until it returns as a plugin, or delete it.', { manager: t(vaultProviders[source.provider]) })) : null,
      h('div', { className: 'bt-secret-row-actions' },
        confirm === null ? [
          h('button', { key: 'clear', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirm({ kind: 'clear' }) },
            definedTwice ? t('Remove the vault mapping') : unavailable || needsConfirmation ? t('Delete') : t('Remove the mapping')),
          needsConfirmation && !insecure() && roster.readOnly == null ? h('button', { key: 'bind', type: 'button',
            className: 'bt-soft bt-soft-sm', onClick: account }, t('Confirm Bitwarden account')) : null,
          definedTwice ? h('button', { key: 'delete', type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', onClick: () => setConfirm({ kind: 'delete', name, store: storeProof(roster) }) },
            h(TrashIcon), t('Delete the typed key')) : null,
        ] : [
          h('span', { key: 'q', className: 'bt-set-hint' }, confirm.kind === 'clear'
            ? t('Remove the mapping for {name}?', { name }) : confirm.kind === 'bind'
              ? t('Does {name} belong to {account}?', { name, account: confirm.identity })
              : t('Delete {name}? Bots lose it at once.', { name })),
          h('button', { key: 'no', type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirm(null) }, t('Keep')),
          h('button', { key: 'yes', type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', onClick: remove },
            confirm.kind === 'bind' ? t('Confirm') : confirm.kind === 'clear' && !unavailable && !needsConfirmation ? t('Remove the mapping') : t('Delete')),
        ])) : null)
}

function AddSecret({ roster, actions, run, onDone }) {
  const [name, setName] = useState('')
  const [purpose, setPurpose] = useState('')
  const [value, setValue] = useState('')
  const ready = typedKeyName.test(name.trim()) && value.trim().length >= MIN_VALUE
  const save = () => {
    if (!ready) return
    void run(actions.secretSet({ name: name.trim(), purpose, value, store: storeProof(roster) })).then(ok => { if (ok) { setValue(''); onDone() } })
  }
  return h('div', { className: 'bt-set-row bt-set-paste bt-secret-add' },
    h('input', { className: 'bt-input', 'aria-label': t('Key name'), placeholder: t('NAME, e.g. GITHUB_TOKEN'), value: name, spellCheck: false, autoComplete: 'off', autoFocus: true, onChange: event => setName(event.target.value.toUpperCase()) }),
    h('input', { className: 'bt-input', 'aria-label': t('What it is for'), placeholder: t('What it is for'), value: purpose, autoComplete: 'off', onChange: event => setPurpose(event.target.value) }),
    h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, { value, onChange: setValue, onEnter: save, label: t('Value') })),
    h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onDone }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !ready, onClick: save }, t('Save key'))))
}

const protonFieldLabels = {
  username: 'Username', email: 'Email', password: 'Password', note: 'Note', cardholder_name: 'Cardholder name',
  number: 'Card number', verification_number: 'Security code', expiration_date: 'Expiration date',
  pin: 'PIN', ssid: 'Wi-Fi name', private_key: 'Private key',
}

function AddVaultKey({ actions, provider, connection, credentialRevision, managed = false, run, onDone, onPick, fallbackName }) {
  const [name, setName] = useState('')
  const [purpose, setPurpose] = useState('')
  const [search, setSearch] = useState('')
  const [items, setItems] = useState(null)
  const [itemId, setItemId] = useState('')
  const [field, setField] = useState('')
  const [busy, setBusy] = useState(false)
  const [mount, setMount] = useState('')
  const [folder, setFolder] = useState('')
  const [fields, setFields] = useState([])
  const [projects, setProjects] = useState(null)
  const [project, setProject] = useState('')
  const [service, setService] = useState('')
  const [account, setAccount] = useState('')
  const [target, setTarget] = useState('')
  const [proof, setProof] = useState(null)
  const keyring = provider === GNOME_PROVIDER_ID
  const item = items?.find(row => itemId !== '' && (keyring ? row.handle : row.id) === itemId && !row.folder)
  const onePassword = provider === 'onepassword'
  const proton = provider === 'proton-pass'
  const hashicorp = provider === 'hashicorp-vault'
  const machineAccount = provider === 'bitwarden-secrets'
  const keychain = provider === macosKeychain
  const windows = provider === windowsCredential
  // Providers whose picker search names the provider explicitly (Bitwarden keeps the legacy call).
  const namedSearch = provider === 'onepassword' || provider === GNOME_PROVIDER_ID
  const optionId = row => hashicorp && row.folder ? row.id + '/' : row.id
  const itemOption = (row, index) => {
    if (!keyring) return h('option', { key: optionId(row), value: optionId(row) }, row.name)
    if (row.locked) return h('option', { key: index, disabled: true, value: '' },
      t('{collection} (locked)', { collection: row.collection }))
    const label = t('{item} · {collection}', { item: row.name, collection: row.collection })
    return h('option', { key: row.handle, value: row.handle },
      row.created === undefined ? label : label + ' · ' + createdLabel(row.created))
  }
  const vaults = new Map()
  if (onePassword || proton) for (const row of items ?? []) {
    const id = row.id.split('/')[0]
    if (!vaults.has(id)) vaults.set(id, { name: row.vault, options: [] })
    vaults.get(id).options.push(itemOption(row))
  }
  const fieldLabel = row => {
    if (proton) return t(protonFieldLabels[row.selector])
    if (!onePassword) return row.selector.startsWith('field:') ? row.label : t(row.label)
    if (!item.fields.some(other => other !== row && other.label === row.label)) return row.label
    const section = row.section ?? row.selector
    const suffix = item.fields.some(other => other !== row && other.label === row.label && other.section === section)
      ? row.selector : section
    return t('{label} ({section})', { label: row.label, section: suffix })
  }
  const ready = !busy && typedKeyName.test(name.trim()) && (keyring ? item?.field === 'secret' : hashicorp ? fields.includes(field) : item?.fields.some(row => row.selector === field))
  const resetItems = () => {
    setItems(null)
    setItemId('')
    setField('')
    setFields([])
    setProof(null)
  }
  const find = async (next = hashicorp ? folder : project) => {
    if (busy || (keychain && (!service || !account)) || (windows && target.length < 4)) return
    setBusy(true)
    resetItems()
    try {
      // A HashiCorp folder or a Secrets Manager project ('' lists the projects).
      const listed = windows ? actions.vaultItems({ target }, provider)
        : keychain ? actions.vaultItems({ service, account }, provider)
        : hashicorp ? actions.vaultItems({ mount, folder: next }, provider)
        : machineAccount ? actions.vaultItems(search, provider, next || undefined)
        : (managed || namedSearch || proton) ? actions.vaultItems(search, provider) : actions.vaultItems(search)
      await run(listed.then(answer => {
        if (managed) setProof({ identity: answer.identity, registration: answer.registration, generation: answer.generation })
        if (machineAccount && !next) setProjects(answer.projects)
        else setItems(answer.items)
        if ((keychain || windows) && answer.items.length === 1) {
          setItemId(answer.items[0].id)
          setField('password')
        }
      }))
    } finally { setBusy(false) }
  }
  const selectItem = async event => {
    const id = event.target.value
    setItemId(id)
    setField('')
    if (onPick) {
      const row = items.find(row => row.id === id)
      if (row) {
        const suggested = row.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^[^A-Z]+/, '').slice(0, 64)
        setName(suggested || fallbackName)
        setField(row.fields.some(field => field.selector === 'login.password') ? 'login.password' : row.fields[0]?.selector ?? '')
      }
    }
    if (!hashicorp) return
    setFields([])
    const row = items.find(item => optionId(item) === id)
    if (!row) return
    if (row.folder) {
      setFolder(row.id)
      await find(row.id)
      return
    }
    setBusy(true)
    try { await run(actions.vaultFields(provider, mount, id).then(answer => setFields(answer.fields))) }
    finally { setBusy(false) }
  }
  const save = async () => {
    if (!ready) return
    setBusy(true)
    try {
      const key = name.trim().replace(/-/g, '_')
      const scope = onPick ? [] : 'all'
      const mapping = keyring ? { name: key, purpose, scope, provider, handle: itemId }
        : { name: key, purpose, connection, item: hashicorp ? JSON.stringify([mount, itemId]) : itemId, field, scope }
      if (onePassword || hashicorp || proton || machineAccount || keychain || windows) mapping.provider = provider
      if (machineAccount) mapping.credentialRevision = credentialRevision
      if (onPick) { onPick(mapping, proof, item.name); return }
      if (await run(actions.secretSourceSet(mapping))) onDone()
    } finally { setBusy(false) }
  }
  return h('div', { className: 'bt-set-row bt-set-paste bt-secret-add' },
    h('input', { className: 'bt-input', 'aria-label': t('Key name'), placeholder: t('NAME, e.g. GITHUB_TOKEN'), value: name, spellCheck: false, autoComplete: 'off', autoFocus: true, onChange: event => setName(event.target.value.toUpperCase()) }),
    h('input', { className: 'bt-input', 'aria-label': t('What it is for'), placeholder: t('What it is for'), value: purpose, autoComplete: 'off', onChange: event => setPurpose(event.target.value) }),
    machineAccount && projects === null ? h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => find(''),
    }, t('List projects')) : null,
    machineAccount && projects !== null ? h('select', {
      className: 'bt-input', 'aria-label': t('Vault project'), value: project, disabled: busy,
      onChange: event => { const selected = event.target.value; setProject(selected); void find(selected) },
    }, h('option', { value: '' }, t('Choose a project')), projects.map(row => h('option', { key: row.id, value: row.id }, row.name))) : null,
    (!machineAccount || project) ? h('form', { className: 'bt-secret-inline', onSubmit: event => { event.preventDefault(); return find() } },
      keychain || windows ? (windows ? [['Target', target, setTarget, 256]]
        : [['Service', service, setService, 128], ['Account', account, setAccount, 128]]).map(([label, value, setValue, maxLength]) =>
        h('label', { key: label, className: 'bt-q-field' }, t(label),
          h('input', { className: 'bt-input', 'aria-label': t(label), value, maxLength, disabled: busy,
            spellCheck: false, autoComplete: 'off', onChange: event => { setValue(event.target.value); resetItems() } })))
        : hashicorp ? [
        h('input', { key: 'mount', className: 'bt-input', 'aria-label': t('Vault mount'), placeholder: t('Vault mount'), value: mount,
          disabled: busy, spellCheck: false, autoComplete: 'off', onChange: event => { setMount(event.target.value); setFolder(''); resetItems() } }),
        h('input', { key: 'folder', className: 'bt-input', 'aria-label': t('Vault folder (optional)'), placeholder: t('Vault folder (optional)'), value: folder,
          disabled: busy, spellCheck: false, autoComplete: 'off', onChange: event => { setFolder(event.target.value); resetItems() } }),
      ] : h('input', { className: 'bt-input', type: 'search', 'aria-label': t('Search the vault'), placeholder: t('Search the vault'), value: search, autoComplete: 'off', onChange: event => setSearch(event.target.value) }),
      h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: busy || (hashicorp && !mount) || (keychain && (!service || !account)) || (windows && target.length < 4) },
        t(keychain || windows ? 'Find' : hashicorp ? 'Browse' : 'Search'))) : null,
    items?.length === 0 ? h('span', { className: 'bt-set-hint', role: 'status' }, t('No matching vault items.')) : null,
    windows && item ? h('div', { className: 'bt-set-hint' }, t('User name: {name}', { name: item.userName ?? t('not shown') })) : null,
    !keychain && !windows && items?.length > 0 ? h('select', {
      className: 'bt-input', 'aria-label': t('Vault item'), value: itemId,
      disabled: hashicorp ? busy : undefined, onChange: selectItem,
    }, h('option', { value: '' }, t('Choose an item')),
    (onePassword || proton) ? [...vaults].map(([id, { name, options }]) => h('optgroup', { key: id, label: name }, options))
      : items.map(itemOption)) : null,
    item && !keyring ? h('select', {
      className: 'bt-input', 'aria-label': t('Vault field'), value: field, onChange: event => setField(event.target.value),
    }, h('option', { value: '' }, t('Choose a field')),
    hashicorp ? fields.map(id => h('option', { key: id, value: id },
      /^\s|\s$|[\t\r\n]| {2}/.test(id) ? JSON.stringify(id).replace(/ /g, '\u00a0') : id))
      : item.fields.map(row => h('option', { key: row.selector, value: row.selector }, fieldLabel(row)))) : null,
    h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onDone }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !ready, onClick: save }, t(onPick ? 'Select item' : 'Save key'))))
}

const vaultStates = {
  unlocked: 'Unlocked',
  locked: 'Locked',
  unauthenticated: 'Not signed in to Bitwarden CLI',
  unavailable: 'The vault did not answer.',
}
// Built from [id, label] pairs so no provider id reads as a credential key in the bundle.
const vaultProviders = Object.fromEntries([
  ['bitwarden', 'Bitwarden'], ['onepassword', '1Password'], ['hashicorp-vault', 'HashiCorp Vault'],
  [GNOME_PROVIDER_ID, GNOME_PROVIDER_LABEL], ['proton-pass', 'Proton Pass'], ['bitwarden-secrets', 'Bitwarden Secrets Manager'],
  [macosKeychain, 'macOS Keychain'], [windowsCredential, windowsLabel],
])

function VaultSection({ roster, actions, run, Section }) {
  const [status, setStatus] = useState(null)
  const [choice, setChoice] = useState(undefined)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [server, setServer] = useState('us')
  const [connectionLabel, setConnectionLabel] = useState(undefined)
  const password = useRef(null)
  const address = useRef(null)
  const namespace = useRef(null)
  const readOnly = roster.readOnly != null
  const state = readOnly ? 'unavailable' : status?.state
  const connection = status?.connection
  const provider = status?.provider ?? choice ?? 'bitwarden'
  const keyring = provider === GNOME_PROVIDER_ID
  const onePassword = provider === 'onepassword'
  const proton = provider === 'proton-pass'
  const hashicorp = provider === 'hashicorp-vault'
  const keychain = provider === macosKeychain
  const windows = provider === windowsCredential
  const machineAccount = provider === 'bitwarden-secrets'
  const connectionKnown = status?.connectionKnown === true
  const target = connectionKnown ? connection : connectionLabel ?? connection
  const credentialRevision = status?.credentialRevision
  const managerStatusKey = machineAccount ? JSON.stringify([state, provider, connection, credentialRevision]) : undefined
  const credentialKey = JSON.stringify(machineAccount ? [managerStatusKey, target, server] : [provider, connection])
  const local = !insecure()
  useEffect(() => {
    if (readOnly || busy || typeof actions.vaultStatus !== 'function') return
    const control = new AbortController()
    let timer
    const refresh = async () => {
      try {
        const answer = await actions.vaultStatus(control.signal, choice)
        if (!control.signal.aborted) setStatus(answer)
      } catch {
        if (!control.signal.aborted) setStatus(previous => ({ ...previous, state: 'unavailable', reason: undefined }))
      }
      if (!control.signal.aborted) timer = setTimeout(refresh, 5000)
    }
    void refresh()
    return () => { control.abort(); clearTimeout(timer) }
  }, [actions, busy, readOnly, refreshKey, choice])
  useEffect(() => { if (state !== 'unlocked' || status?.mismatch) setAdding(false) }, [state, status?.mismatch])
  useEffect(() => {
    if (machineAccount) setAdding(false)
  }, [managerStatusKey, machineAccount])
  useEffect(() => { setServer('us') }, [provider, connection, credentialRevision])
  const changed = () => {
    setStatus(previous => ({ ...previous, state: undefined }))
    setBusy(false)
    setRefreshKey(key => key + 1)
  }
  const clearCredential = () => { if (password.current) password.current.value = '' }
  const choose = event => {
    const next = event.target.value
    clearCredential()
    setAdding(false)
    setConnectionLabel(undefined)
    setStatus(previous => ({ ...previous, provider: next, state: undefined, reason: undefined }))
    setChoice(next)
  }
  const unlock = async () => {
    const input = password.current
    if (busy || (!keyring && !keychain && !windows && !input?.value) || (hashicorp && !address.current?.value) || (machineAccount && !target)) return
    setBusy(true)
    const credential = input?.value
    if (input) input.value = ''
    try {
      if (keyring) await run(actions.vaultUnlockSecretService())
      else if (keychain || windows) await run(actions.vaultUnlock(undefined, undefined, provider))
      else if (hashicorp) {
        const endpoint = { address: address.current.value, namespace: namespace.current.value }
        address.current.value = ''
        namespace.current.value = ''
        await run(actions.vaultTokenSet(provider, credential, endpoint))
      } else {
        await run(machineAccount ? actions.vaultTokenSet(provider, credential.trim(), target, server, credentialRevision)
          : (onePassword || proton) ? actions.vaultTokenSet(provider, credential, connection) : actions.vaultUnlock(credential, connection))
      }
    } finally { changed() }
  }
  const savedToken = async clear => {
    if (busy || !target) return
    clearCredential()
    setBusy(true)
    setAdding(false)
    try {
      await run(clear ? actions.vaultTokenClear(provider, target, credentialRevision)
        : actions.vaultUnlockSaved(provider, target, credentialRevision))
    } finally { changed() }
  }
  const credentialControls = !readOnly && (state === 'locked' || ((onePassword || hashicorp || proton || machineAccount) && state === 'unlocked')
    || (windows && state === 'unavailable' && status?.retry === true)
    || (machineAccount && state === 'unavailable' && status?.reason !== 'Bitwarden Secrets Manager is unavailable in Automagik Cloud.'))
  const lock = async () => {
    if (busy) return
    setBusy(true)
    setAdding(false)
    try { await run(onePassword ? actions.vaultTokenClear(provider) : hashicorp || keyring || proton || machineAccount || keychain || windows ? actions.vaultLock(provider) : actions.vaultLock()) }
    finally { changed() }
  }
  return h(Section, { title: t('Vault') },
    status?.providers?.length > 1 ? h('div', { className: 'bt-set-row' },
      h('select', { className: 'bt-input', 'aria-label': t('Vault provider'), value: provider,
        disabled: readOnly || busy || (roster.secretSources?.rows?.length ?? 0) > 0, onChange: choose },
      status.providers.map(id => h('option', { key: id, value: id }, t(vaultProviders[id]))))) : null,
    h('div', { className: 'bt-set-row', role: 'status' },
      h('span', { className: 'bt-tag' }, t((keychain || windows) && status?.reason ? 'Unavailable' : status?.reason ?? vaultStates[state] ?? 'Checking vault status…')),
      h('span', { className: 'bt-set-hint' }, t(keyring
        ? 'Locking here closes Automagik’s access. Manage the keyring lock in GNOME.'
        : keychain ? status?.reason ?? keychainHint
        : windows ? status?.reason ?? windowsHint
        : hashicorp ? 'The address, namespace and token are cleared when the vault locks or the app quits.'
        : proton ? 'The token is used once to sign in and needs read access to a vault; items shared on their own are not listed. The session ends when the vault locks, after at most 110 minutes, or when the app quits.'
        : onePassword ? 'The token is cleared when the vault locks or the app quits.' : 'The vault locks after the idle time set in the plugin’s settings.')),
      state === 'unlocked' && (!onePassword || local)
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: lock }, t(onePassword ? 'Clear token' : 'Lock')) : null),
    credentialControls && !local ? h('div', { className: 'bt-secret-warn', role: 'note' },
      h(WarnIcon), t('Unlock the vault in Settings on this computer.')) : null,
    machineAccount && credentialControls && local ? h('div', { className: 'bt-set-row' },
      connectionKnown ? h('span', { className: 'bt-set-hint' }, t('Vault connection · {connection}', { connection }))
        : h('input', { className: 'bt-input', 'aria-label': t('Vault connection label'),
          placeholder: t('Vault connection label'), value: target ?? '', disabled: busy, maxLength: 512,
          spellCheck: false, autoComplete: 'off',
          onChange: event => { clearCredential(); setConnectionLabel(event.target.value) } }),
      state !== 'unlocked' && !roster.secretSources?.broken
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !target, onClick: () => savedToken(false) }, t('Unlock')) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || !target, onClick: () => savedToken(true) }, t('Clear token'))) : null,
    credentialControls && local && !roster.secretSources?.broken
      ? h('div', { className: 'bt-set-row bt-set-paste', key: hashicorp ? JSON.stringify([provider, connection]) : undefined },
        hashicorp ? [
          h('input', { key: 'address', ref: address, className: 'bt-input', 'aria-label': t('Vault address'), placeholder: t('Vault address'),
            disabled: busy, autoComplete: 'off', spellCheck: false }),
          h('input', { key: 'namespace', ref: namespace, className: 'bt-input', 'aria-label': t('Vault namespace (optional)'),
            placeholder: t('Vault namespace (optional)'), disabled: busy, autoComplete: 'off', spellCheck: false }),
        ] : null,
        machineAccount ? h('input', {
          className: 'bt-input', 'aria-label': t('Server (us, eu, or HTTPS URL)'), placeholder: t('Server (us, eu, or HTTPS URL)'),
          value: server, disabled: busy, spellCheck: false, autoComplete: 'off',
          onChange: event => { clearCredential(); setServer(event.target.value) },
        }) : null,
        keyring || keychain || windows ? null : h('label', { className: 'bt-q-field bt-secret-field' }, h(MaskedInput, {
          key: credentialKey,
          inputRef: password, disabled: busy, onEnter: unlock, passwordType: hashicorp || proton,
          label: t(hashicorp ? 'Vault token' : proton ? 'Proton Pass personal access token' : machineAccount ? 'Bitwarden Secrets Manager access token'
            : onePassword ? '1Password service account token' : 'Bitwarden master password') })),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || (machineAccount && !target), onClick: unlock },
          t(hashicorp ? 'Connect' : (onePassword || proton || machineAccount) ? (state === 'unlocked' ? 'Replace token' : 'Set token') : windows && status?.retry ? 'Retry' : 'Unlock'))) : null,
    state === 'unlocked' && !status?.mismatch && !roster.secretSources?.broken
      ? adding ? h(AddVaultKey, { key: managerStatusKey ?? provider + '/' + connection, actions, provider, connection, credentialRevision, run, onDone: () => setAdding(false) })
        : h('div', { className: 'bt-set-row' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setAdding(true) }, t('Add a vault key')))
      : null)
}

function useReviewedStore(roster) {
  const [reviewed, setReviewed] = useState(() => storeProof(roster))
  const current = storeProof(roster)
  const sameTeam = typeof current?.teamTag === 'string' && current.teamTag === reviewed?.teamTag
  const sameStore = sameTeam && typeof current.storeId === 'string' && current.storeId === reviewed.storeId
  // A first write assigns the empty store its key ID. Pin that ID once we see it.
  const initialized = sameTeam && !sameStore && typeof current.storeId === 'string'
    && typeof reviewed.storeId === 'string' && roster.secretSources.store.initializedFrom === reviewed.storeId
  const storeChanged = !(sameStore || initialized) || typeof current?.storeRev !== 'string'
  useEffect(() => {
    if (initialized && !storeChanged) setReviewed(current)
  }, [initialized, storeChanged, current?.teamTag, current?.storeId, current?.storeRev])
  return { current, storeChanged }
}

function ImportBitwarden({ provider = 'bitwarden', managed = false, roster, actions, run, onDone, onHold }) {
  const [status, setStatus] = useState(null)
  const [selected, setSelected] = useState([])
  const [picker, setPicker] = useState(true)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState(0)
  const [pickerProof, setPickerProof] = useState(null)
  const { current, storeChanged } = useReviewedStore(roster)
  useEffect(() => {
    const controller = new AbortController()
    void actions.vaultStatus(controller.signal, managed ? provider : undefined).then(answer => {
      if (!controller.signal.aborted) setStatus(answer)
    }, () => { if (!controller.signal.aborted) setStatus({ state: 'unavailable' }) })
    return () => controller.abort()
  }, [actions, managed, provider])
  if (status === null) return h('div', { className: 'bt-set-row' },
    h('span', { className: 'bt-set-hint', role: 'status' }, t('Checking vault status…')))
  if (status.state !== 'unlocked' || (status.provider ?? 'bitwarden') !== provider || !status.connection) {
    return h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Unlock Bitwarden in Settings and try again.')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onDone }, t('Cancel')))
  }
  const add = (row, proof, title) => {
    if (managed && (proof?.identity === undefined || proof.identity !== status.identity || proof.registration !== status.registration
      || proof.generation !== status.generation)) {
      void run(Promise.reject(new Error(t('The provider changed. Open Import again.'))))
      return
    }
    setPickerProof(proof)
    setSelected(items => [...items, { ...row, title }])
    setPicker(false)
  }
  const occupied = new Set([
    ...(roster.secrets ?? []).map(row => row.name), ...(roster.secretSources?.rows ?? []).map(row => row.name),
    ...(roster.secretSources?.store?.unavailable ?? []).map(row => row.name), ...(roster.secretSources?.store?.conflicts ?? []),
  ])
  const fallbackName = provider === 'bitwarden-secrets' ? 'BITWARDEN_SECRETS_ITEM_1' : 'BITWARDEN_ITEM_1'
  const names = selected.map(row => normalizedKeyName(row.name))
  const errors = names.map((name, index) => {
    if (!typedKeyName.test(name)) return 'A name uses capitals, digits, and underscores, and starts with a letter'
    if (occupied.has(name)) return 'Choose a name that is not already saved.'
    if (names.some((other, i) => i !== index && name === other)) return 'Another selected item uses this name. Choose a different name.'
    return undefined
  })
  const invalid = errors.some(Boolean)
  const copy = async () => {
    if (busy || selected.length === 0 || invalid || storeChanged) return
    setBusy(true)
    onHold?.(true)
    let kept = false
    try {
      const proof = managed ? { provider, ...pickerProof } : {}
      const items = selected.map(({ title: _title, ...item }, i) => ({ ...item, name: names[i] }))
      const ok = await run(actions.secretImport({ store: current, connection: status.connection, ...proof, items }).then(answer => {
        setRefused(answer.refused)
        setSelected([])
        kept = answer.refused > 0
        if (answer.refused === 0) onDone()
      }))
      if (!ok) setRefused(0)
    } finally {
      setBusy(false)
      onHold?.(kept)
    }
  }
  return h('div', { className: 'bt-secret-edit' },
    storeChanged ? h('p', { className: 'bt-set-hint', role: 'status' }, t('The secrets changed; reload and try again.')) : null,
    selected.map((row, index) => h('div', { className: 'bt-set-row', key: index },
      h('span', { className: 'bt-set-hint' }, row.title),
      h('input', { className: 'bt-input', value: row.name, 'aria-label': t('Key name'), spellCheck: false,
        autoComplete: 'off', disabled: busy, 'aria-invalid': Boolean(errors[index]),
        onChange: event => setSelected(items => items.map((item, i) => i === index ? { ...item, name: event.target.value.toUpperCase() } : item)) }),
      errors[index] ? h('span', { className: 'bt-set-hint', role: 'status' }, t(errors[index])) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
        onClick: () => setSelected(items => items.filter(item => item !== row)) }, t('Remove')))),
    picker || refused > 0 ? h('p', { className: 'bt-set-hint', role: refused > 0 ? 'status' : undefined }, refused > 0
      ? t('Some selected items could not be copied.') : t('Choose only the Bitwarden items you want to copy.')) : null,
    picker ? h(AddVaultKey, { provider, managed, connection: status.connection, actions, run, onPick: add, fallbackName,
      onDone: () => { if (selected.length > 0) setPicker(false); else onDone() } }) : null,
    !picker ? h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onDone }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => setPicker(true) }, t('Select another item')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || selected.length === 0 || invalid || storeChanged, onClick: copy }, t('Import selected items'))) : null)
}

function CopiedSource({ source, roster, actions, run }) {
  const [confirm, setConfirm] = useState(null)
  const [busy, setBusy] = useState(false)
  const managed = Array.isArray(roster.secretSources?.providers)
  const reviewed = { store: storeProof(roster), sourceId: source.id }
  const change = async action => {
    setBusy(true)
    try {
      if (await run(action())) setConfirm(null)
    } finally { setBusy(false) }
  }
  const update = async () => {
    if (!managed) return actions.secretImportUpdate(reviewed)
    const status = await actions.vaultStatus(undefined, source.provider)
    if (status.state !== 'unlocked' || !status.identity) {
      throw new Error(source.provider === 'bitwarden-secrets' && status.state === 'locked'
        ? t('Unlock Bitwarden in Settings and try again.') : t('The provider changed. Open Import again.'))
    }
    const { identity, registration, generation } = status
    return actions.secretImportUpdate({ ...reviewed, identity, registration, generation })
  }
  return h('div', { className: 'bt-set-row' },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-secret-title' }, t(vaultProviders[source.provider] ?? 'Bitwarden')),
      h('span', { className: 'bt-set-hint' }, t('{count} copies · Updated {time}', { count: source.count, time: when(source.updatedAt) }))),
    roster.secretSourcesPresent === false ? null : h('div', { className: 'bt-secret-row-actions' },
      confirm ? h('span', { className: 'bt-set-hint' }, t('Remove every copy from this source?')) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || roster.readOnly != null,
        onClick: confirm ? () => setConfirm(null) : () => change(update) }, t(confirm ? 'Cancel' : 'Update')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: busy || roster.readOnly != null,
        onClick: confirm ? () => change(() => actions.secretImportRemove(confirm)) : () => setConfirm(reviewed) }, t('Remove'))))
}

const managerKeyName = /^[A-Z][A-Z0-9_]{0,63}$/
const badManagerKeyName = 'A name uses capitals, digits, and underscores, and starts with a letter'
const changedVaultProvider = 'The provider changed. Open Import again.'
const sameVaultProof = (answer, status) => answer?.identity !== undefined && answer.identity === status.identity
  && answer.registration === status.registration && answer.generation === status.generation
const suggestedVaultName = name => name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^[^A-Z]+/, '').slice(0, 64)
const sortVaultNames = (a, b) => a.name.localeCompare(b.name)
// The host's Secrets Manager credential refusals (host secrets.js secretsManagerReasons: auth, no-project).
// The host's Secrets Manager credential refusals (host secrets.js: secretsManagerReasons auth and no-project, managerExpired).
const managerCredentialTexts = ['Wrong token or region.', 'This token sees no project.', 'Token expired or revoked.']
const managerCredentialText = error => managerCredentialTexts.map(hostText).find(text => text === error?.message)
// Each saved name belongs to one item: the one the host or this list reported last.
function ownCopies(previous, id, names) {
  const next = new Map()
  for (const [other, owned] of previous) {
    const kept = other === id ? [] : owned.filter(name => !names.includes(name))
    if (kept.length > 0) next.set(other, kept)
  }
  if (names.length > 0) next.set(id, names)
  return next
}

function ManagerKeyRow({ item, suggested, busy, active, blocked, Switch, onImport, onDismiss }) {
  const [name, setName] = useState(suggested)
  const nameRef = useRef(name)
  const [draft, setDraft] = useState(null)
  const draftRef = useRef(null)
  const [purpose, setPurpose] = useState(null)
  const purposeRef = useRef(null)
  const [error, setError] = useState(null)
  const invalid = !managerKeyName.test(name)
  const disabled = busy || blocked
  const canRename = !busy
  const renameLabel = t('Rename {name}', { name })
  const clearError = () => { setError(null); onDismiss(item.id) }
  const editName = value => { draftRef.current = value; setDraft(value) }
  const rename = () => { clearError(); editName(nameRef.current) }
  const saveName = () => {
    const next = draftRef.current?.trim().toUpperCase().replace(/[\s-]+/g, '_')
    if (next) {
      nameRef.current = next
      setName(next)
    }
    editName(null)
  }
  const resetPurpose = () => { purposeRef.current = null; setPurpose(null) }
  const editKeys = (event, save, revert) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      revert()
    } else if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
      event.preventDefault()
      return save()
    }
  }
  const toggle = () => {
    if (disabled) return
    clearError()
    const chosen = nameRef.current
    if (!managerKeyName.test(chosen)) { setError(t(badManagerKeyName)); return }
    return onImport(item, chosen, purposeRef.current ?? '', message => {
      setError(message)
      if (message === null) resetPurpose()
    })
  }
  return h('div', { className: 'bt-connector bt-secret-item', role: 'group', 'aria-label': name },
    h('div', { className: 'bt-connector-head' },
      h('span', { className: 'bt-connector-mark' }, h(KeyIcon)),
      h('span', { className: 'bt-connector-text' },
        draft !== null ? h('input', { className: 'bt-input', 'aria-label': t('Key name'), value: draft, maxLength: 64,
          autoFocus: true, spellCheck: false, autoComplete: 'off', autoCapitalize: 'characters', disabled: busy,
          onChange: event => editName(event.target.value.toUpperCase()), onBlur: saveName,
          onKeyDown: event => editKeys(event, saveName, () => editName(null)) })
          : h('span', { className: 'bt-connector-name' },
            h('span', { onClick: canRename ? rename : undefined }, name),
            canRename ? h('button', { type: 'button', className: 'bt-q-x', 'aria-label': renameLabel, title: renameLabel,
              onClick: rename }, h(PencilIcon)) : null),
        h('input', { className: 'bt-input', 'aria-label': t('What it is for'), placeholder: t('What it is for'),
          maxLength: 300, spellCheck: false, autoComplete: 'off', value: purpose ?? '', disabled: busy,
          onChange: event => { purposeRef.current = event.target.value; setPurpose(purposeRef.current); clearError() },
          onKeyDown: event => editKeys(event, () => {}, resetPurpose) })),
      h('span', { className: 'bt-connector-actions' }, Switch ? h(Switch, { on: false, label: name, disabled: disabled || invalid, onChange: toggle }) : null)),
    active ? h('div', { className: 'bt-connector-form' }, h('span', { className: 'bt-set-hint', role: 'status' }, t('Saving…'))) : null,
    error || invalid ? h('div', { className: 'bt-connector-error', role: 'alert' }, error ?? t(badManagerKeyName)) : null)
}

function ManagerKeys({ provider, status, roster, actions, Switch, onHold, onRefused }) {
  const { current, storeChanged } = useReviewedStore(roster)
  const [listing, setListing] = useState(null)
  const [results, setResults] = useState(new Map())
  const [copies, setCopies] = useState(new Map())
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(null)
  const [refused, setRefused] = useState(null)
  const writing = useRef(false)
  const refusedRow = useRef(null)
  const mounted = useRef(false)
  const retryProject = useRef(null)
  const rereadProject = useRef(null)
  const fallbackNames = useRef(new Map())
  // The row whose import is in flight or refused, kept on screen even when a re-read no longer lists its key.
  const submitted = useRef(null)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    let live = true
    let changed = false
    setListing(null)
    setResults(new Map())
    setCopies(new Map())
    const check = answer => {
      if (sameVaultProof(answer, status)) return true
      changed = true
      setListing({ changed: true })
      return false
    }
    const setProject = (id, result) => setResults(previous => new Map(previous).set(id, result))
    const refusedListing = error => {
      const reason = managerCredentialText(error)
      if (reason !== undefined) onRefused(reason)
      return reason
    }
    const loadProject = async (id, quiet = false) => {
      if (!live || changed) return
      if (!quiet) setProject(id, { state: 'loading' })
      try {
        const answer = await actions.vaultItems('', provider, id)
        if (!live || !check(answer)) return
        const items = [...answer.items].sort(sortVaultNames)
        setCopies(previous => items.reduce((next, item) => ownCopies(next, item.id, Array.isArray(item.copies) ? item.copies : []), previous))
        setProject(id, { state: 'ready', items, more: answer.more })
        return items
      } catch (error) {
        if (!live) return
        const reason = refusedListing(error)
        if (!quiet) setProject(id, { state: 'failed', reason })
        // A quiet read hands a credential refusal to the import that asked for it, so its row shows the reason.
        else if (reason !== undefined) return { refused: error }
      }
    }
    const load = async () => {
      try {
        const answer = await actions.vaultItems('', provider)
        if (!live || !check(answer)) return
        const projects = [...answer.projects].sort(sortVaultNames)
        const { identity, registration, generation } = answer
        setListing({ projects, proof: { identity, registration, generation } })
        for (const project of projects) await loadProject(project.id)
      } catch (error) {
        if (live) setListing({ failed: true, reason: refusedListing(error) })
      }
    }
    let queue = load()
    retryProject.current = id => {
      setProject(id, { state: 'loading' })
      queue = queue.then(() => loadProject(id))
    }
    // Read one project again without unmounting its rows; resolves to its items, { refused }
    // for a credential refusal, or undefined.
    rereadProject.current = id => (queue = queue.then(() => loadProject(id, true)))
    return () => { live = false; retryProject.current = null; rereadProject.current = null }
  }, [status.identity, status.registration, status.generation, reload])

  const store = roster.secretSources?.store
  const saved = roster.secrets ?? []
  const unavailable = store?.unavailable ?? []
  const occupied = new Set([...saved.map(row => row.name), ...unavailable.map(row => row.name),
    ...(roster.secretSources?.rows ?? []).map(row => row.name), ...(store?.conflicts ?? [])])
  const imported = new Map([...unavailable, ...saved].filter(row => row.importedFrom !== undefined).map(row => [row.name, row]))
  // A copy counts here only when it comes from this provider (a personal Bitwarden copy can reuse a freed name).
  const copiedHere = item => (copies.get(item.id) ?? []).some(name => {
    const copy = imported.get(name)
    return copy !== undefined && store?.sources?.some(row => row.id === copy.importedFrom && row.provider === provider) === true
  })
  const names = new Set([...occupied, ...fallbackNames.current.values()])
  for (const result of results.values()) {
    for (const item of result.items ?? []) names.add(suggestedVaultName(item.name))
  }
  let fallback = 1
  const suggest = item => {
    const name = suggestedVaultName(item.name)
    if (name) return name
    if (fallbackNames.current.has(item.id)) return fallbackNames.current.get(item.id)
    while (names.has('BITWARDEN_SECRETS_ITEM_' + fallback)) fallback++
    const next = 'BITWARDEN_SECRETS_ITEM_' + fallback++
    names.add(next)
    fallbackNames.current.set(item.id, next)
    return next
  }
  const write = async (id, action, finish) => {
    if (writing.current || storeChanged) return
    writing.current = true
    refusedRow.current = null
    setRefused(null)
    setBusy(id)
    onHold(true)
    let message = null
    try {
      await action()
    } catch (error) {
      message = hostText(error?.message ?? String(error))
    } finally {
      writing.current = false
      if (mounted.current) {
        finish(message)
        setBusy(null)
        refusedRow.current = message === null ? null : id
        setRefused(refusedRow.current)
        onHold(message !== null)
      }
    }
  }
  // `project` is the project whose list rendered the row, so a retry re-reads it even after a re-read dropped the key.
  const importKey = (project, item, name, purpose, finish) => {
    if (occupied.has(name)) { finish(t('Choose a name that is not already saved.')); return }
    if (!sameVaultProof(listing?.proof, status)) { finish(t(changedVaultProvider)); return }
    submitted.current = { project, item }
    return write(item.id, async () => {
      try {
        const answer = await actions.secretImport({ store: current, connection: status.connection, provider, ...listing.proof,
          items: [{ name, item: item.id, field: 'value', purpose }] })
        if (answer.refused > 0 || answer.copied !== 1) throw new Error('Some selected items could not be copied.')
      } catch (error) {
        // The store may have saved the copy and lost the reply: read the project's copies again before a retry.
        const reread = project === undefined ? undefined : await rereadProject.current?.(project)
        if (Array.isArray(reread) && reread.some(row => row.id === item.id && Array.isArray(row.copies) && row.copies.length > 0)) return
        throw reread?.refused ?? error
      }
      if (mounted.current) setCopies(previous => ownCopies(previous, item.id, [name]))
    }, finish)
  }
  const dismissRefusal = id => {
    if (refusedRow.current !== id) return
    submitted.current = null
    refusedRow.current = null
    setRefused(null)
    onHold(false)
  }

  const hint = (key, message, vars) => h('div', { key, className: 'bt-set-row' },
    h('span', { className: 'bt-set-hint', role: 'status' }, t(message, vars)))
  const failed = (key, retry, reason) => h('div', { key, className: 'bt-set-row' },
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-set-hint', role: 'status' }, reason ?? t('The vault items could not be listed.'))),
    h('div', { className: 'bt-secret-row-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: retry }, t('Try again'))))
  const rows = storeChanged ? [hint('store', 'The secrets changed; reload and try again.')] : []
  if (listing === null) return [...rows, hint('projects', 'Loading…')]
  if (listing.changed) return [...rows, hint('projects', changedVaultProvider)]
  if (listing.failed) return [...rows, failed('projects', () => setReload(value => value + 1), listing.reason)]
  if (listing.projects.length === 0) return [...rows, hint('projects', 'No items')]
  for (const { id, name } of listing.projects) {
    const result = results.get(id)
    if (listing.projects.length > 1) rows.push(h('div', { key: id, className: 'bt-set-row' },
      h('span', { className: 'bt-secret-edit-label', role: 'heading', 'aria-level': 4 }, name)))
    if (!result || result.state === 'loading') rows.push(hint('loading:' + id, 'Loading…'))
    else if (result.state === 'failed') rows.push(failed('failed:' + id, () => retryProject.current?.(id), result.reason))
    else {
      // A copied key lives in the Secrets list, not here; it comes back, off, when its last copy is removed.
      // The row being saved, or showing its refusal, stays until that is settled, even if a re-read dropped its key.
      const held = submitted.current
      const keep = held?.project === id && (held.item.id === busy || held.item.id === refused)
        && !result.items.some(item => item.id === held.item.id)
      const items = keep ? [...result.items, held.item].sort(sortVaultNames) : result.items
      const listed = items.filter(item => item.id === busy || item.id === refused || !copiedHere(item))
      if (listed.length === 0) rows.push(hint('empty:' + id, 'No items'))
      for (const item of listed) rows.push(h(ManagerKeyRow, { key: item.id, item, suggested: suggest(item),
        busy: busy !== null, active: busy === item.id, blocked: storeChanged,
        Switch, onImport: (...args) => importKey(id, ...args), onDismiss: dismissRefusal }))
      if (result.more > 0) rows.push(hint('more:' + id, 'and {count} more', { count: result.more }))
    }
  }
  return rows
}

function ManagedVaultSection({ provider, roster, actions, run, Section, Switch }) {
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [importing, setImporting] = useState(false)
  const [replacing, setReplacing] = useState(false)
  const [statusVersion, setStatusVersion] = useState(0)
  const [server, setServer] = useState('us')
  const [step, setStep] = useState(null)
  const [address, setAddress] = useState('')
  const credential = useRef(null)
  const email = useRef(null)
  const verification = useRef(null)
  const importOpen = useRef(false)
  const importHeld = useRef(false)
  const importReview = useRef(null)
  const machine = provider === 'bitwarden-secrets'
  const readOnly = roster.readOnly != null
  const local = !insecure() && !readOnly
  const unlocked = status?.state === 'unlocked' && status.identity !== undefined
  const importPanel = local && importing && unlocked && step === null
  importOpen.current = importPanel
  if (!importPanel || !sameVaultProof(importReview.current, status)) {
    importHeld.current = false
    importReview.current = importPanel ? status : null
  }
  const review = importReview.current
  const onHold = value => { if (importReview.current === review) importHeld.current = value }
  const connected = status?.connected === true
  const proof = storeProof(roster)
  const credentialVersion = JSON.stringify([status?.state, status?.identity, status?.credentialRevision])

  useEffect(() => {
    if (credential.current) credential.current.value = ''
  }, [credentialVersion])

  useEffect(() => {
    if (busy || readOnly) return
    const control = new AbortController()
    let timer
    let failed = 0
    const poll = async () => {
      let answer
      try { answer = await actions.vaultStatus(control.signal, provider) } catch { answer = { state: 'unavailable' } }
      if (control.signal.aborted) return
      // Keep an open import across one failed poll, and a pressed switch or its result across any.
      // A lock, sign-out or other definite answer replaces it at once.
      if (importOpen.current && answer.state === 'unlocked' && answer.identity !== importReview.current?.identity) setImporting(false)
      failed = answer.state === 'unavailable' ? failed + 1 : 0
      setStatus(previous => importOpen.current && failed > 0 && (failed === 1 || importHeld.current)
        && previous?.state === 'unlocked' ? previous : answer)
      timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => { control.abort(); clearTimeout(timer) }
  }, [actions, busy, provider, readOnly, statusVersion])

  const perform = async action => {
    if (!local || busy) return
    setError(null)
    setBusy(true)
    try {
      if (!machine) return await run(action())
      await action()
      return true
    } catch (failure) {
      if (!machine) throw failure
      setError({ message: failure?.message ?? String(failure) })
      return false
    } finally {
      setBusy(false)
      setStatusVersion(version => version + 1)
    }
  }
  const cancelImport = () => {
    if (step !== null) void actions.vaultLogin({ provider, attempt: step.attempt, cancel: true }).catch(() => {})
    setError(null)
    setStep(null)
    setImporting(false)
  }
  const login = async payload => {
    try {
      const answer = await actions.vaultLogin({ provider, ...payload })
      setStep(answer?.step ? answer : null)
    } catch (error) {
      if (error?.reason !== 'code') setStep(null)
      throw error
    }
  }
  const submit = event => {
    event.preventDefault()
    if (step !== null) {
      const input = verification.current
      const value = input?.value
      if (!value) return
      if (step.step !== 'method') input.value = ''
      return perform(() => login({ attempt: step.attempt,
        ...(step.step === 'method' ? { method: Number(value) } : { code: value }) }))
    }
    const input = credential.current
    const entered = input?.value
    const enteredEmail = email.current?.value
    if (!entered || !machine && !connected && !enteredEmail) return
    input.value = ''
    if (!machine && !connected) setAddress(enteredEmail)
    return perform(() => machine ? actions.vaultTokenSet(provider, entered.trim(), undefined, server, status?.credentialRevision, proof)
      : connected ? actions.vaultUnlock(entered, undefined, provider)
        : login({ email: enteredEmail, password: entered, server, store: proof })).then(ok => {
      if (ok !== false) setReplacing(false)
    })
  }
  const signout = () => {
    cancelImport()
    const account = status?.identity === undefined ? {} : {
      identity: status.identity, registration: status.registration, generation: status.generation,
    }
    return perform(() => actions.vaultSignout({ provider, ...account, credentialRevision: status?.credentialRevision, store: proof }))
  }
  const unavailable = status?.state === 'unavailable'
  const statusText = status === null ? 'Checking vault status…' : status.reason ?? (connected
    ? vaultStates[status.state] : unavailable ? vaultStates.unavailable : 'Connect an account')
  const entry = machine ? 'Import from Bitwarden Secrets Manager' : 'Import from Bitwarden'
  const canImport = local && status !== null && !unavailable
  const locked = status?.state === 'locked'
  const refused = machine && status?.refused === true
  // A connected Secrets Manager comes back with Unlock in the status row; Import no longer leads to it.
  const connecting = canImport && importing && !unlocked && !(machine && connected)
  const stepping = local && importing && step !== null && !machine
  const methodLabels = { 0: 'Authenticator app', 1: 'Email', 3: 'YubiKey' }
  const codeHints = {
    0: 'Enter the code from your authenticator app.',
    1: 'Bitwarden sent a code to your email. Enter it here.',
    3: 'Touch your YubiKey.',
  }

  const credentialForm = !stepping && canImport && (replacing || connecting && (!machine || !connected))
  // A refused token's reason is already the status line; say it once.
  const statusSays = refused && typeof status.reason === 'string'
    && [status.reason, t(status.reason), hostText(status.reason)].includes(error?.message)
  const errorLine = error?.message && !(importPanel && error.listing) && !statusSays
    ? h('div', { className: 'bt-error', role: 'alert' }, error.message) : null
  const unlockSaved = local && machine && connected && locked && !replacing
    ? h('button', { key: 'unlock', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
      onClick: () => perform(() => actions.vaultUnlockSaved(provider, undefined, status.credentialRevision)) }, t('Unlock')) : null
  const rowButtons = [
    refused ? null : unlockSaved,
    local && machine && connected && !replacing && !unavailable ? h('button', { key: 'replace', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
      onClick: () => { setError(null); setImporting(false); setReplacing(true) } }, t('Replace token')) : null,
    refused ? unlockSaved : null,
    local && connected ? h('button', { key: 'signout', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: signout }, t('Sign out')) : null,
    local && unlocked ? h('button', { key: 'lock', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
      onClick: () => { cancelImport(); return perform(() => actions.vaultLock(provider)) } }, t('Lock')) : null,
    // An open import without a form keeps Cancel in the status row.
    !stepping && connecting && !credentialForm ? h('button', { key: 'cancel', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: cancelImport }, t('Cancel')) : null,
    canImport && !replacing && !importing && !(machine && connected && locked) ? h('button', { key: 'import', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
      onClick: () => setImporting(true) }, t(entry)) : null,
    machine && importPanel ? h('button', { key: 'hide', type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
      onClick: cancelImport }, t('Hide')) : null,
  ].filter(Boolean)
  const cancel = h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: cancelImport }, t('Cancel'))

  return h(Section, { title: t(vaultProviders[provider]) },
    h('div', { className: 'bt-set-row' },
      h('div', { className: 'bt-set-copy' },
        h('span', { role: 'status' }, t(statusText)),
        !local && !readOnly ? h('span', { className: 'bt-set-hint' }, t('Unlock the vault in Settings on this computer.')) : null,
        credentialForm ? null : errorLine),
      rowButtons.length > 0 ? h('div', { className: 'bt-secret-row-actions' }, rowButtons) : null),
    stepping ? h('form', { key: step.step, className: 'bt-set-row bt-set-paste bt-secret-add', onSubmit: submit },
      h('span', { className: 'bt-set-hint' }, t(step.step === 'method' ? 'Choose how to get the Bitwarden code.'
        : step.step === 'device' ? 'Bitwarden sent a code to your email to confirm this new device. Enter it here.'
          : codeHints[step.method] ?? 'Enter the Bitwarden verification code.')),
      step.step === 'method' ? h('select', { ref: verification, className: 'bt-input',
        'aria-label': t('Verification method'), defaultValue: step.methods[0] },
        step.methods.map(value => h('option', { key: value, value }, t(methodLabels[value]))))
        : h('input', { ref: verification, className: 'bt-input', autoFocus: true, autoComplete: 'off', required: true,
          inputMode: step.method === 0 || step.method === 1 ? 'numeric' : undefined,
          'aria-label': t('Bitwarden verification code'), placeholder: t('Bitwarden verification code') }),
      h('div', { className: 'bt-secret-row-actions' },
        cancel,
        h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: busy }, t(step.step === 'method' ? 'Continue' : 'Connect')))) : null,
    credentialForm ? h('form', { className: 'bt-set-row bt-set-paste bt-secret-add', onSubmit: submit },
      !machine && !connected ? h('input', { ref: email, type: 'email', className: 'bt-input', required: true,
        defaultValue: address, autoComplete: 'off', 'aria-label': t('Email'), placeholder: t('Email') }) : null,
      h('input', { ref: credential, type: 'password', className: 'bt-input', required: true, autoComplete: 'new-password',
        'aria-label': t(machine ? 'Bitwarden Secrets Manager access token' : 'Bitwarden master password'),
        placeholder: t(machine ? 'Bitwarden Secrets Manager access token' : 'Bitwarden master password') }),
      h('div', { className: 'bt-secret-row-actions' },
        machine || !connected ? h('label', { className: 'bt-set-hint' }, t('Region'), ' ',
          h('select', { className: 'bt-input', 'aria-label': t('Region'), value: server, onChange: event => setServer(event.target.value) },
            h('option', { value: 'us' }, 'US'), h('option', { value: 'eu' }, 'EU'))) : null,
        connecting ? cancel : machine && replacing ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
          onClick: () => { setError(null); setReplacing(false) } }, t('Cancel')) : null,
        h('button', { type: 'submit', className: 'bt-soft bt-soft-sm', disabled: busy }, t(replacing ? 'Set token' : connected ? 'Unlock' : 'Connect'))),
      errorLine) : null,
    canImport && importPanel ? machine
      ? h(ManagerKeys, { key: JSON.stringify([status.identity, status.registration, status.generation]), provider, status, roster, actions, Switch, onHold,
        // The adapter locks on a refused token, which closes this list: keep the reason in the provider's row.
        onRefused: reason => { setError({ message: reason, listing: true }); setStatusVersion(version => version + 1) },
      })
      : h(ImportBitwarden, { provider, managed: true, roster, actions, run, onHold,
        onDone: () => { if (importReview.current === review) cancelImport() } }) : null)
}

export function SecretsPage({ roster, actions, run, Section, Switch }) {
  const [open, setOpen] = useState(null)
  const [adding, setAdding] = useState(false)
  const [importing, setImporting] = useState(false)
  const sources = roster.secretSources?.rows ?? []
  const store = roster.secretSources?.store
  const providers = roster.secretSources?.providers
  const managed = Array.isArray(providers)
  const mapped = new Set(sources.map(source => source.name))
  const rows = new Map((roster.secrets ?? []).map(secret => [secret.name, secret]))
  for (const entry of store?.unavailable ?? []) rows.set(entry.name, { ...entry, unavailable: true })
  for (const name of store?.conflicts ?? []) rows.set(name, { ...rows.get(name), name, scope: [], conflict: true })
  const vaultOff = roster.secretSourcesPresent === false
  const secrets = [...rows.values()].filter(secret => !mapped.has(secret.name))
    .map(secret => vaultOff ? { ...secret, unavailable: true } : secret)
  const count = secrets.length + sources.length
  const toggle = name => () => setOpen(open === name ? null : name)
  return [
    h('p', { key: 'about', className: 'bt-secret-about' },
      t('Keys your Bots asked for. Bots never see the values: they use them as '), h('code', null, '$DSH_SECRET_NAME'),
      t(' in their shell, and every value is replaced by '), h('code', null, '[secret:NAME]'), t(' before anything goes to a model.')),
    h(Section, { key: 'list', title: t('Secrets · {count}', { count }) },
      vaultOff ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint', role: 'status' }, t(roster.vaultInstalled
          ? 'Vault is off. Your keys are kept but cannot be used until you turn Vault on.'
          : 'Vault is not installed. Install Vault in Settings > Plugins to save and use keys.'))) : null,
      !vaultOff && store?.keyStore === 'file' ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint', role: 'status' },
          t('No system keychain found. Your secrets are encrypted with a key file in the Bot team folder, which is weaker.'))) : null,
      !vaultOff && store?.keyUnavailable ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint', role: 'status' },
          t('The system keychain that holds the key for your secrets is not answering. Unlock it and reload.'))) : null,
      !vaultOff && store?.conflicts?.length > 0 ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint', role: 'status' },
          t('Some saved secrets could not be moved to the encrypted file and are not used: {names}. Save or delete each one again.', { names: store.conflicts.join(', ') }))) : null,
      !vaultOff && roster.secretSources?.broken ? h('div', { className: 'bt-secret-warn', role: 'note' }, h(WarnIcon),
        t('The vault mapping file could not be read; no secret can be used until it is fixed.')) : null,
      !vaultOff && count === 0 && !adding ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No keys yet. When a Bot needs one, it shows a card in its chat.'))) : null,
      secrets.map(secret => h(SecretRow, { key: reviewedKey(roster, secret.name, secret.conflict, secret.unavailable), secret, roster, actions, run, open: open === secret.name, onToggle: toggle(secret.name) })),
      sources.map(source => h(VaultSourceRow, { key: reviewedKey(roster, source.name, source.definedTwice), source, present: roster.secretSourcesPresent, roster, actions, run, open: open === source.name, onToggle: toggle(source.name) })),
      !vaultOff && adding ? h(AddSecret, { key: reviewedKey(roster), roster, actions, run, onDone: () => setAdding(false) }) : null),
    vaultOff || adding ? null : h('div', { key: 'add', className: 'bt-actions' }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setAdding(true) }, t('Add a key'))),
    !vaultOff && store && ((!managed && roster.secretSourcesPresent) || store.sources?.length > 0) ? h(Section, { key: 'copies', title: t(managed ? 'Imported secrets' : 'Bitwarden copies') },
      store.sources?.length > 0 ? h('div', { className: 'bt-set-row' },
        h('span', { className: 'bt-set-hint' }, t('Copies keep their saved values until you press Update.'))) : null,
      store.sources?.map(source => h(CopiedSource, { key: reviewedKey(roster, source.id), source, roster, actions, run })),
      !vaultOff && !managed && importing ? h(ImportBitwarden, { roster, actions, run, onDone: () => setImporting(false) })
        : !managed && roster.secretSourcesPresent && roster.readOnly == null ? h('div', { className: 'bt-set-row' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setImporting(true) }, t('Import from Bitwarden'))) : null) : null,
    ...(managed ? providers.map(provider => h(ManagedVaultSection, { key: provider, provider, roster, actions, run, Section, Switch }))
      : roster.secretSourcesPresent ? [h(VaultSection, { key: 'vault', roster, actions, run, Section })] : []),
  ]
}

export const SECRET_CSS = `
.bt-secret-head{align-items:center;gap:10px}
.bt-secret-who{position:relative;flex:none;display:inline-flex}
.bt-secret-lock{position:absolute;right:-5px;bottom:-4px;width:16px;height:16px;border-radius:50%;background:var(--bt-main);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;box-shadow:0 0 0 1.5px var(--bt-bubble)}
.bt-secret-lock svg{width:11px;height:11px}
.bt-secret-name{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:16px;padding:1px 6px;border-radius:6px;background:var(--bt-hover);color:var(--bt-ink)}
.bt-secret-body{display:flex;flex-direction:column;gap:8px}
.bt-secret-field{align-items:center;min-height:36px}
.bt-secret-input{flex:1;width:100%;min-width:0;margin:0;padding:0;border:0;outline:none;background:transparent;color:var(--bt-ink);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:20px;letter-spacing:.04em}
.bt-secret-input[data-masked]{-webkit-text-security:disc}
.bt-secret-input::placeholder{color:var(--bt-ink-3);font-family:var(--bt-font);letter-spacing:0}
.bt-secret-scope{position:relative;display:inline-grid;grid-template-columns:1fr 1fr;align-self:flex-start;padding:2px;border-radius:999px;background:var(--bt-hover)}
.bt-secret-glide{position:absolute;top:2px;bottom:2px;left:2px;width:calc(50% - 2px);border-radius:999px;background:var(--bt-main);box-shadow:0 1px 3px rgba(20,20,20,.08),inset 0 0 0 .5px color-mix(in srgb,var(--bt-ink) 6%,transparent);transition:${spring(SPRING_SHAPE, 'transform')}}
.bt-secret-glide[data-at="1"]{transform:translateX(100%)}
.bt-secret-seg{position:relative;z-index:1;height:28px;padding:0 14px;border:0;border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;white-space:nowrap;cursor:pointer;transition:color .16s ease}
.bt-secret-seg[aria-checked=true]{color:var(--bt-ink);font-weight:500}
.bt-secret-seg:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
/* A key card asks the user to act, so the process group carrying it stays open in every
   work-details mode (same override as .bt-group-replies in styles.js). */
[data-step-process]:has(.bt-secret)>div:first-child{display:none!important}
[data-step-process]:has(.bt-secret)>[data-step-process-body]{display:block!important;content-visibility:visible!important;max-height:none!important;overflow:visible!important;mask-image:none!important;scrollbar-gutter:auto!important}
.bt-secret-ok{display:flex;align-items:center;gap:4px;margin-top:6px;animation:bt-secret-in .22s cubic-bezier(.22,1,.36,1)}
.bt-secret-ok svg{width:13px;height:13px;color:#16a34a}
@keyframes bt-secret-in{from{opacity:0;transform:translateY(-2px)}}
.bt-secret-saved{display:flex;align-items:center;gap:6px;font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-secret-note{font-size:12px;line-height:17px;color:var(--bt-ink-3)}
.bt-secret-steps{font-size:12.5px;line-height:18px;color:var(--bt-ink-2)}
.bt-secret-steps ol{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:3px}
.bt-secret-steps ul{margin:2px 0 0;padding-left:16px}
.bt-secret-steps a{color:inherit;text-decoration:underline;text-underline-offset:2px}
.bt-secret-steps code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.bt-secret-note code,.bt-secret-about code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}
.bt-secret-warn{display:flex;align-items:center;gap:6px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:16px;color:#b25e09;background:color-mix(in srgb,#f59e0b 12%,transparent)}
.bt-secret-error{font-size:12px;line-height:16px;color:var(--st-bad-strong,var(--bt-danger))}
.bt-secret .bt-q-btn:disabled{opacity:.5;cursor:default}
.bt-secret-done .bt-q-head{align-items:center}
.bt-secret-done .bt-q-title{font-size:13px;line-height:18px;color:var(--bt-ink-2);font-weight:500}
.bt-secret-scope-tag{font-weight:400;color:var(--bt-ink-3)}
.bt-secret-check{color:var(--bt-green,#22a06b);animation:bt-secret-pop ${SPRING_POP.duration}ms ${SPRING_POP.easing} backwards}
.bt-secret-done{animation:bt-secret-settle .32s cubic-bezier(.22,1,.36,1) backwards}
@keyframes bt-secret-pop{from{opacity:0;transform:scale(.4)}}
@keyframes bt-secret-settle{from{opacity:.4;transform:scale(.985)}}
.bt-secret-event{display:inline-flex;align-items:center;gap:5px}
.bt-secret-dock{flex-direction:column;align-items:center}
.bt-secret-dock .bt-q{max-width:min(550px,calc(100% - 32px))}
.bt-secret-about{margin:0 0 12px;padding:0 4px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-secret-title{display:flex;align-items:center;gap:6px;min-width:0;color:var(--bt-ink)}
.bt-secret-title svg{flex:none;color:var(--bt-ink-2)}
.bt-secret-purpose{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bt-ink-2)}
.bt-secret-faces{display:inline-flex}
.bt-secret-faces>*+*{margin-left:-6px}
.bt-secret-edit{display:flex;flex-direction:column;gap:14px;padding:4px 12px 14px;animation:bt-q-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing} backwards,bt-veil-in .2s ease-out backwards}
.bt-secret-edit-block{display:flex;flex-direction:column;gap:8px}
.bt-secret-edit-label{font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-secret-radios{display:flex;gap:16px;font-size:13px}
.bt-secret-radio{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.bt-secret-bots{display:flex;flex-wrap:wrap;gap:6px}
.bt-secret-bot{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px 0 5px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-secret-bot[aria-pressed=true]{background:var(--bt-active);color:var(--bt-ink);border-color:var(--bt-line-2)}
.bt-secret-bot svg{width:13px;height:13px}
.bt-secret-inline{display:flex;gap:8px;align-items:center}
.bt-secret-inline .bt-input{flex:1;height:34px}
.bt-secret-row-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.bt-secret-row-actions .bt-set-hint{flex:1}
.bt-secret-row-actions .bt-input{width:auto}
.bt-secret-item .bt-connector-name{overflow-wrap:anywhere}
.bt-secret-item .bt-connector-mark{box-sizing:border-box}
.bt-secret-danger{color:var(--st-bad-strong,var(--bt-danger));display:inline-flex;align-items:center;gap:4px}
.bt-secret-danger svg{width:13px;height:13px}
.bt-secret-add .bt-input{height:34px}
@media (prefers-reduced-motion:reduce){.bt-secret-glide{transition:none}.bt-secret-check,.bt-secret-done,.bt-secret-ok,.bt-secret-edit{animation:none}}
`
