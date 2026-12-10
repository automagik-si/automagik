import { createElement as h, Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { paintCss } from './inks.js'
import { CHARACTERS, PICKER_SHAPES, PICKER_COLUMNS, CHARACTER_COLORS, SHAPES, shapeOf, bodyOf, maskBox, holes, nextMarkSerial } from './characters.js'
import { CHARACTER_FIT, fitTransform } from './character-fit.js'
import { isMainOf } from './sources.js'
import { PencilIcon, ChevronRightIcon } from './icons.js'
import { BotMark } from './mark.js'
import { CharacterSelect } from './character-select.js'
import { ModelMenu, modelHint } from './model-menu.js'
import { settingsModelPicker } from './settings-model-picker.js'
import { FolderMenu } from './folder-menu.js'
import { BotSchedules } from './schedules.js'
import { BotCapabilitiesCard } from './capability-settings.js'
import { BotComputerCard } from './computer.js'
import { avatarImage } from './avatar-library.js'
import { botSettings, useEntries } from './extend.js'
import { useMemoryCount } from './memory-panel.js'
import { SPRING_SHAPE, SPRING_TAP, Segmented, spring } from './motion.js'
import { hostText, t } from './i18n.js'
import { useVoices } from './voice-settings.js'
import { cliProviderOf, signInProviderOf } from './cli-login-model.js'
import { OWN_TOOLS_DENY_TEXT, addsAcpToolDeny } from '../shared/own-tools.js'
import { CliAccounts } from './cli-accounts.js'
import { AdvancedSettings, ADVANCED_SETTINGS_CSS } from './advanced-settings.js'
import {
  attachedRoleIds, attachedRoles, attachmentStatus, BUILTIN_ROLES, CHOOSE_NONE_FIRST, effectiveRoleIds, GENIE_ATTACH_REFUSAL,
  isPackageRoleId, packageAttachment, packageDeclarations, packageRecoveryId, registryAttachment, ROLE_SOURCE_UNCONFIRMED, rolesOn, sameRolePin,
} from '../shared/roles.js'
import { ownRole, roleContributions, roleContributionVisible, roleName, roleProvider, roleTags, runtimeForRole, stackedRoles } from './team-actions.js'
let PeopleCard
export function installPeopleCard(component) {
  PeopleCard = component
  return () => { if (PeopleCard === component) PeopleCard = undefined }
}

const capitalize = word => word[0].toUpperCase() + word.slice(1)

// Settings save on blur or Enter, with no Save button; Escape puts the
// saved value back. A required field never saves empty.
export function InlineText({ label, value, placeholder, required = false, maxLength, multiline = false, onSave }) {
  const [draft, setDraft] = useState(null)
  const reverting = useRef(false)
  const commit = () => {
    const next = draft?.trim()
    setDraft(null)
    if (reverting.current) { reverting.current = false; return }
    if (next === undefined || next === (value ?? '') || (required && next === '')) return
    void onSave(next)
  }
  return h(multiline ? 'textarea' : 'input', {
    className: multiline ? 'bt-bs-input bt-bs-area' : 'bt-bs-input', value: draft ?? value ?? '', placeholder, maxLength, required, 'aria-label': label, spellCheck: false,
    onChange: event => setDraft(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); reverting.current = true; event.currentTarget.blur() }
      if (event.key === 'Enter' && !multiline && !event.nativeEvent.isComposing) event.currentTarget.blur()
    },
  })
}

// One labelled card row with its control on the right, or below when `stack`.
export function Row({ label, hint, stack = false, children }) {
  return h('label', { className: stack ? 'bt-set-row bt-bs-row bt-bs-stack' : 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label), hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
    children)
}

export function Card({ title, children }) {
  return h('section', { className: 'bt-set-section' }, title ? h('h3', null, title) : null, h('div', { className: 'bt-set-card' }, children))
}

export function Switch({ on, label, disabled, onChange }) {
  return h('button', { type: 'button', role: 'switch', className: 'bt-switch', 'aria-checked': on, 'aria-label': label, disabled, onClick: () => onChange(!on) },
    h('span', { className: 'bt-switch-knob', 'aria-hidden': true }))
}

// A row with a switch. Not a label: a click on the copy must not flip it twice.
export function SwitchRow({ label, controlLabel = label, hint, notes, on, disabled, onChange, details = false }) {
  const toggle = h(Switch, { on, label: controlLabel, disabled, onChange })
  // `notes`: more lines under the hint, with the hint's own class (Details only).
  if (details) return h('div', null,
    h('div', { className: 'bt-drawer-switch-head' }, h('span', null, label), toggle),
    hint ? h('div', { className: 'bt-note' }, hint) : null,
    ...(notes ?? []).map((note, index) => h('div', { key: `note-${index}`, className: 'bt-note' }, note)))
  return h('div', { className: 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label), hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
    toggle)
}

// The inline picker box overrides the old ring dimensions and shrinks in narrow cells.
const PICKER_ART_BOX = { width: 'min(48px, 100%)', height: 'auto', aspectRatio: '1' }

// The selection ring follows the fitted shape: a 1px line 3px outside it at 48px.
function ShapeRing({ shape, size }) {
  const maskId = useRef('')
  if (maskId.current === '') maskId.current = `bt-ring-${nextMarkSerial()}`
  const def = shapeOf(shape)
  const scale = Object.hasOwn(CHARACTER_FIT, shape) ? CHARACTER_FIT[shape][0] : 1
  const unit = def.size / (size * scale)
  const markup = `<defs><mask id="${maskId.current}" ${maskBox(def.size)}>${holes(def, `<g stroke="#000" stroke-width="${6 * unit}" stroke-linejoin="round">${bodyOf(def, '#000', true)}</g>`)}</mask></defs><g mask="url(#${maskId.current})" stroke="currentColor" stroke-width="${8 * unit}" stroke-linejoin="round">${bodyOf(def, 'currentColor', true)}</g>`
  const transform = fitTransform(shape)
  const html = transform ? `<g transform="${transform}">${markup}</g>` : markup
  return h('svg', { className: 'bt-ring', viewBox: `0 0 ${def.size} ${def.size}`, style: PICKER_ART_BOX, 'aria-hidden': true, dangerouslySetInnerHTML: { __html: html } })
}

// Every character shape, six to a row, then the color swatches.
export function CharacterGrid({ look, shapes, hasPhoto = false, onShape, onColor }) {
  const options = shapes === undefined
    ? [...PICKER_SHAPES, ...Object.keys(SHAPES).filter(id => !Object.hasOwn(CHARACTERS, id))]
    : [...shapes]
  if (shapes === undefined && !options.includes(look.shape)) options.push(look.shape)
  const rows = []
  for (let index = 0; index < options.length; index += PICKER_COLUMNS) rows.push(options.slice(index, index + PICKER_COLUMNS))
  return h(Fragment, null,
    h('div', { className: 'bt-shapes', role: 'group', 'aria-label': t('Character shape') }, rows.map((row, index) => h('div', { key: index, className: 'bt-shape-row' }, row.map(id => h('button', {
      key: id, type: 'button', className: 'bt-shape', 'aria-label': t(shapeOf(id).label), title: t(shapeOf(id).label), 'aria-pressed': !hasPhoto && look.shape === id,
      style: { minWidth: 0 }, onClick: () => onShape(id),
    }, h(ShapeRing, { shape: id, size: 48 }), h(BotMark, { look: { shape: id, color: look.color }, size: 48, fit: true, style: PICKER_ART_BOX })))))),
    h('div', { className: 'bt-colors', role: 'group', 'aria-label': t('Character color') }, CHARACTER_COLORS.map(color => h('button', {
      key: color, type: 'button', className: 'bt-color', 'aria-label': t(capitalize(color)), title: t(capitalize(color)), 'aria-pressed': look.color === color,
      onClick: () => onColor(color),
    }, h('span', { style: { background: paintCss(color) } })))))
}

function MemoryCard({ bot, actions }) {
  const count = useMemoryCount(bot.id, actions)
  const label = count === null ? t('Loading…') : count === 0 ? t('Nothing saved yet') : count === 1 ? t('1 entry') : t('{count} entries', { count })
  return h(Card, { title: t('Memory') },
    h('button', { type: 'button', className: 'bt-set-row bt-bs-row', 'aria-label': t("Manage {name}'s memory", { name: bot.name }), onClick: () => actions.openMemory(bot.id) },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label)),
      h('span', { className: 'bt-mem-row-go' }, t('Manage'), h(ChevronRightIcon))))
}

const noSubscribe = () => () => {}

// A Bot's deny list as the settings field edits it: one exact tool name per line. A Bot
// without a list shows an empty field, which means every tool is allowed.
export function denyToolsText(bot) {
  return (Array.isArray(bot?.denyTools) ? bot.denyTools : []).join('\n')
}

// Comma or newline separated, trimmed, case kept: the host takes exact tool names. Empty
// entries are dropped, as the host drops them; the list is deduplicated in the field too.
export function parseDenyTools(text) {
  return [...new Set(String(text ?? '').split(/[\n,]+/).map(name => name.trim()).filter(Boolean))]
}

export function useRolePackageAction(run) {
  const [result, setResult] = useState(null)
  const [pending, setPending] = useState(false)
  const change = (action, id) => {
    setPending(true)
    setResult(null)
    return run(action(id).then(value => {
      if (value?.warnings?.length || value?.leftover) setResult(value)
    }).finally(() => setPending(false)))
  }
  return { result, pending, change }
}

export function rolePackageResult(result) {
  return result ? h('div', { className: 'bt-bs-shell-note', role: 'status' },
    result.warnings?.map(field => h('div', { key: field }, t('Ignored role manifest field: {field}', { field }))),
    result.leftover ? h('div', null, t('Role package folder left at {folder}.', { folder: result.leftover })) : null) : null
}

function RolePackagesCard({ roster, actions, run }) {
  const { result, pending, change } = useRolePackageAction(run)
  const records = roster.roles ?? {}
  const roles = new Map((roster.roleCatalog?.roles ?? []).map(role => [role.id, role]))
  for (const id of Object.keys(records)) {
    if (!roles.has(id)) roles.set(id, { id, name: id })
  }
  if (roles.size === 0 && !result && !pending) return null

  const attached = new Set((roster.bots ?? Object.values(roster.byId ?? {})).flatMap(attachedRoleIds))
  const readOnly = roleReadOnly(roster)
  return h(Card, { title: t('Roles') },
    [...roles.values()].map(role => {
      const record = Object.hasOwn(records, role.id) ? records[role.id] : undefined
      const inUse = record && attached.has(role.id)
      const hints = [
        record?.status === 'broken' && t('Broken'),
        record?.status === 'damaged' && t('Damaged'),
        inUse && t('Detach this role from every Bot before uninstalling it.'),
        !record && role.reason === 'community' && t('Community: not installable yet'),
      ].filter(Boolean)
      const version = record ? record.version : role.version
      const button = record
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: pending || readOnly || inUse,
          onClick: () => change(actions.uninstallRole, role.id) }, t('Uninstall'))
        : role.installable && h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: pending || readOnly,
          onClick: () => change(actions.installRole, role.id) }, t('Install'))
      return h(Row, { key: role.id, label: [role.name, version].filter(Boolean).join(' · '), hint: hints.join(' · ') }, button || null)
    }),
    rolePackageResult(result))
}

const roleHealthLabels = { broken: 'Broken', damaged: 'Damaged', missing: 'Missing', 'version-mismatch': 'Version mismatch' }
export const roleHealth = status => t(roleHealthLabels[status] ?? 'Details unavailable')
export const roleReadOnly = roster => Boolean(roster.readOnly) || roster.roleCatalog?.reason === 'read-only'

function RoleControls({ bot, runtime, actions, run, readOnly, name }) {
  const { pin } = runtime
  const voices = useVoices()
  const [values, setValues] = useState()
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (readOnly || !runtime.settings.length) return
    let live = true
    void run(actions.roleSettings(bot.id, pin).then(value => { if (live) setValues(value) }))
    return () => { live = false }
  }, [bot.id, pin.id, pin.version, pin.attachedAt, readOnly])
  const change = (key, value) => {
    setValues(before => ({ ...before, [key]: value }))
    setDirty(true)
  }
  const save = () => {
    setSaving(true)
    void run(actions.setRoleSettings(bot.id, pin, values).then(value => {
      setValues(value)
      setDirty(false)
    }).finally(() => setSaving(false)))
  }
  const grants = bot.roles?.find(entry => sameRolePin(entry, pin))?.grants ?? []
  const taskStart = grants.includes('task-start')
  const routePolicy = grants.includes('route-policy')
  const grantLabel = label => name ? t('{label} ({name})', { label, name }) : label
  return h(Fragment, null,
    runtime.capabilities.includes('audio-out') ? h(SwitchRow, { label: t('Allow speech'), controlLabel: grantLabel(t('Allow speech')), on: grants.includes('audio-out'), disabled: readOnly,
      onChange: on => void run(actions.grantRole(bot.id, pin, 'audio-out', on)) }) : null,
    runtime.capabilities.includes('task-start') ? h(SwitchRow, {
      label: t('Allow starting tasks'), controlLabel: grantLabel(t('Allow starting tasks')), on: taskStart, disabled: readOnly,
      hint: bot.reviewGuard === true ? t('Tasks require the review guard to be off.') : undefined,
      onChange: on => void run(actions.grantRole(bot.id, pin, 'task-start', on)),
    }) : null,
    runtime.capabilities.includes('route-policy') ? h(SwitchRow, {
      label: t('Allow its tasks to run on another model'), controlLabel: grantLabel(t('Allow its tasks to run on another model')), on: routePolicy, disabled: readOnly || (!taskStart && !routePolicy),
      onChange: on => void run(actions.grantRole(bot.id, pin, 'route-policy', on)),
    }) : null,
    values ? runtime.settings.map(({ key, kind, label }) => {
      const name = label === 'Voice' ? t('Voice') : label === 'Speed' ? t('Speed') : label
      const value = values[key]
      return h(Row, { key, label: name },
        kind === 'voice'
          ? h('span', { className: 'bt-voice-set' },
            h('select', { className: 'bt-input', 'aria-label': name, value, disabled: readOnly || saving,
              onChange: event => change(key, event.target.value) },
            h('option', { value: '' }, t('Automatic, by language')),
            value && !voices.some(voice => voice.voiceURI === value) ? h('option', { value }, t('Saved voice unavailable')) : null,
            voices.map(voice => h('option', { key: voice.voiceURI, value: voice.voiceURI }, `${voice.name} (${voice.lang})`))))
          : h('span', { className: 'bt-voice-set' },
            h('input', { type: 'range', min: 0.5, max: 2, step: 0.1, value, 'aria-label': name, disabled: readOnly || saving,
              onChange: event => change(key, Number(event.target.value)) }),
            h('span', { className: 'bt-set-hint' }, `${Number(value.toFixed(2))}×`)))
    }) : null,
    dirty ? h(Row, null, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || saving, onClick: save }, t('Save'))) : null)
}

function PackageAttachmentCard({ roster, bot, pin, recoveryId, onDetach, actions, run, definitions }) {
  const registry = registryAttachment(pin)
  const legacyGenie = !registry && pin?.id === 'genie'
  const provider = registry && roleProvider(roster, pin.id)
  const declarations = registry ? (provider?.version === pin.version ? provider : undefined)
    : legacyGenie ? BUILTIN_ROLES.genie : pin && packageDeclarations(pin, roster)
  const runtime = pin && (registry || rolesOn(roster.prefs)) ? runtimeForRole(roster, bot.id, pin) : undefined
  const health = registry ? (runtime ? 'ok' : provider && provider.version !== pin.version ? 'version-mismatch' : 'missing')
    : legacyGenie ? 'ok' : pin && attachmentStatus(pin, roster.roles)
  const recover = !pin || health !== 'ok'
  const active = recover ? undefined : runtime
  // The legacy first-package view checks stored delivery routes for its Solver warning.
  const legacy = ownRole(roster.roleRuntime, bot.id)
  const diagnostic = active && sameRolePin(active.pin, legacy?.pin) ? legacy : active
  const healthReason = !registry && pin && ownRole(roster.roles, pin.id)?.reason
  const name = registry || legacyGenie ? roleName(roster, pin.id, pin, definitions) : declarations?.name
  const id = pin?.id ?? recoveryId
  return h(Card, { title: t('Role') },
    h(Row, {
      label: name ?? (pin ? `${id}@${pin.version}` : id),
      hint: [name && `${id}@${pin.version}`, recover && roleHealth(health ?? 'damaged')].filter(Boolean).join(' · '),
    }, h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: roleReadOnly(roster), 'aria-label': t('Detach {name}', { name: name ?? id }), onClick: onDetach }, t('Detach'))),
    h(Row, { label: active || legacyGenie ? t('Active tools') : t('Declared tools'), hint: active || legacyGenie ? undefined : t('Declared, not active yet'), stack: true },
      (active?.tools ?? declarations?.tools)?.join(', ') || (active || declarations?.tools ? t('None') : t('Details unavailable'))),
    active ? h(RoleControls, { bot, runtime: active, name: registry ? name : undefined, actions, run, readOnly: roleReadOnly(roster) })
      : h(Row, { label: t('Grants requested'), hint: declarations ? declarations.capabilities?.join(', ') || t('None') : t('Details unavailable') }),
    !active && declarations?.fromCatalog ? h(Row, { label: t('From the catalog') }) : null,
    diagnostic?.promptWarning ? h(Row, { label: hostText(diagnostic.promptWarning) })
      : diagnostic?.acp ? h(Row, { label: t('ACP coding agents do not receive this role’s prompt.') }) : null,
    !active && !legacyGenie ? h(Row, { label: healthReason ? hostText(healthReason) : t('Its tools arrive with the role runtime.'),
      hint: recover && !registry ? t('Detach it from every Bot, uninstall, then install again.') : undefined }) : null)
}

function StackedRolePicker({ bot, roster, pins, implicitGenie, actions, run, definitions }) {
  const readOnly = roleReadOnly(roster)
  const catalogOn = rolesOn(roster.prefs)
  const attached = attachedRoleIds(bot)
  const offered = new Map((roster.roleProviders ?? []).map(provider => [provider.id, provider]))
  if (catalogOn && !offered.has('genie')) offered.set('genie', BUILTIN_ROLES.genie)
  if (catalogOn) {
    for (const [id, record] of Object.entries(roster.roles ?? {})) {
      if (isPackageRoleId(id) && record.status === 'ok' && !offered.has(id)) {
        const proof = ownRole(roster.roleDetails, id)?.installed
        offered.set(id, { ...packageDeclarations({ id, version: record.version }, roster), unconfirmed: proof?.attachable !== true })
      }
    }
  }
  const choices = [...offered].filter(([id]) => !attached.includes(id)
    && (id !== 'genie' || !implicitGenie || offered.get(id) !== BUILTIN_ROLES.genie))
  if (!choices.length) return null
  return h(Card, { title: t('Add a role') },
    choices.map(([id, { tools, unconfirmed }]) => {
      const legacy = offered.get(id) === BUILTIN_ROLES.genie
      const clash = pins.flatMap(pin => (runtimeForRole(roster, bot.id, pin)?.tools ?? [])
        .filter(tool => tools?.includes(tool)).map(tool => ({ pin, tool })))[0]
      const reason = unconfirmed ? t(ROLE_SOURCE_UNCONFIRMED)
        : legacy && attached.length ? t('Detach {name} first.', { name: roleName(roster, attached[0], pins.find(pin => pin.id === attached[0]), definitions) })
          : legacy && bot.kind !== BUILTIN_ROLES.genie.kind ? t(GENIE_ATTACH_REFUSAL)
            : implicitGenie && id !== 'genie' ? (roleProvider(roster, 'genie')
              ? t('Attach Genie first to keep it, or detach it before choosing another role.')
              : t('Detach {name} first.', { name: t('Genie') }))
              : clash ? t('Tool {tool} is already supplied by {name}.', { tool: clash.tool, name: roleName(roster, clash.pin.id, clash.pin, definitions) }) : undefined
      const name = legacy ? t('Genie') : offered.get(id).name ?? roleName(roster, id, undefined, definitions)
      return h(Row, { key: id, hint: reason },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || Boolean(reason),
          'aria-label': t('Attach {name}', { name }), onClick: () => {
            if (!readOnly && !reason) void run(actions.attachRole(bot.id, id))
          } }, name))
    }))
}

// A Bot's settings as grouped cards: who it is (avatar, name, description, role), what it runs on
// (model), what it does (instructions), its memory and tasks, its Main Bot role, its
// sidebar place, and copies.
export function BotSettingsForm({ bot, roster = {}, actions, run }) {
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const closeEditor = useCallback(() => setEditing(false), [])
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const isMainBot = isMainOf(roster, bot.id)
  const onlyMain = isMainBot && (roster.mainBotIds ?? []).length === 1
  const isTile = roster.mainBotId === bot.id
  const inGroup = (roster.rooms ?? []).some(room => room.members?.includes(bot.id))
  const privateHint = t('Other Bots cannot read its folder, memory or chats, and you approve what it shares with them.')
  const privacyHint = bot.private === true ? privateHint : isMainBot ? t('A Main Bot cannot be private.') : inGroup ? t('Leave its group chats before making it private.') : !bot.workDir ? t('Choose a working folder of its own first.') : privateHint
  const save = patch => run(actions.updateBot(bot.id, patch))
  const teamBot = roster.bots?.some(item => item.id === bot.id)
    ?? (Object.hasOwn(roster.byId ?? {}, bot.id) && roster.byId[bot.id]?.id === bot.id)
  const showingRoles = teamBot && rolesOn(roster.prefs)
  const stacked = stackedRoles(roster)
  const canCancelSolverWait = teamBot && bot.canCancelSolverWait === true
  const requestedRoleCatalog = useRef()
  useEffect(() => {
    if (!showingRoles || !actions.roleCatalog || requestedRoleCatalog.current === bot.id) return
    requestedRoleCatalog.current = bot.id
    void run(actions.roleCatalog())
  }, [showingRoles, bot.id])
  const pin = teamBot ? packageAttachment(bot) : undefined
  const recoveryId = teamBot && !pin ? packageRecoveryId(bot) : undefined
  const definitions = useEntries(roleContributions)
  const tags = teamBot ? roleTags(roster, bot, definitions) : []
  const pins = teamBot ? attachedRoles(bot) : []
  const rawIds = showingRoles ? attachedRoleIds(bot) : []
  const effective = showingRoles ? effectiveRoleIds(bot, roster.prefs) : []
  const activeRole = effective[0] ?? pin?.id ?? rawIds[0]
  const detach = () => void run(actions.detachRole(bot.id))
  const detachPin = id => void run(id === undefined ? actions.detachRole(bot.id) : actions.detachRole(bot.id, id))
  const carrying = Array.isArray(bot.roles) && bot.roles.length > 0
  const implicitGenie = teamBot && !Object.hasOwn(bot, 'roles') && bot.kind === 'genie'
  const readOnly = roleReadOnly(roster)
  const detachReason = id => t('Detach {name} first.', {
    name: id === 'genie' ? t('Genie') : (pin?.id === id ? packageDeclarations(pin, roster)?.name : undefined) ?? id,
  })
  const genieOccupied = rawIds.find(id => id !== 'genie')
  const genieReason = genieOccupied !== undefined ? detachReason(genieOccupied)
    : bot.kind !== BUILTIN_ROLES.genie.kind ? t(GENIE_ATTACH_REFUSAL) : undefined
  const choices = new Map()
  if (showingRoles) {
    for (const [id, record] of Object.entries(roster.roles ?? {})) {
      if (isPackageRoleId(id) && record.status === 'ok') choices.set(id, record.version)
    }
    if (pin) choices.set(pin.id, pin.version)
  }
  const rolePicker = choices.size ? 'div' : Segmented
  const rolePickerProps = choices.size
    ? { className: 'bt-app-chips', role: 'group', 'aria-label': t('Role') }
    : { label: t('Role'), value: activeRole }
  // A model whose agent is signed out: the refusal shows as usual, and Sign in opens the sign-in
  // row in this Bot's chat (rule 2). The chat opens only on this click.
  const [signIn, setSignIn] = useState(null)
  useEffect(() => { setSignIn(null) }, [bot.id, bot.model])
  // A model whose agent is signed in to an account not confirmed for Bots (#869): the refusal
  // shows as usual, and Confirm account opens the row's account step in this Bot's chat.
  const [account, setAccount] = useState(null)
  useEffect(() => { setAccount(null) }, [bot.id, bot.model])
  const pickFailure = ref => (error) => {
    if (error?.code === 'bot/sign-in-required' && signInProviderOf(ref)) setSignIn(ref)
    if (error?.code === 'bot/account-confirm-required' && cliProviderOf(ref)) setAccount(ref)
    throw error
  }
  // A route or agent crossing is the host's new-conversation handoff, never an in-place
  // updateBot. The picker asks first; this is the confirmed pick.
  const picker = settingsModelPicker({ bot, roster, actions, run, onFailure: pickFailure })
  // What the model really did (the host's model state, with every state answer).
  const modelState = useSyncExternalStore(actions.subscribeWork ?? noSubscribe, () => actions.modelStateOf?.(bot.id))
  // Cards other Omni plugins add (extend.js), such as what the Bot may do on Omni.
  const extraCards = useEntries(botSettings)
  const duplicate = () => run(actions.duplicateBot(bot.id).then(copy => actions.openSession(copy.id)))
  const remove = () => { if (confirming) void run(actions.deleteBot(bot.id)); else setConfirming(true) }
  // DSH settings can change the model list at any time; the hint should match it.
  useEffect(() => { void actions.refreshModels?.() }, [bot.id])
  return h('div', { className: 'bt-bs' },
    h('div', { className: 'bt-bs-hero' },
      h('div', { className: 'bt-avatar-anchor' },
        h('button', { type: 'button', className: 'bt-avatar-trigger', 'aria-label': t('Choose a character'), 'aria-haspopup': 'dialog', 'aria-expanded': editing, onClick: () => setEditing(true) },
          h(BotMark, { bot, roster, size: 64, live: true }),
          h('span', { className: 'bt-avatar-pencil', 'aria-hidden': true }, h(PencilIcon))),
        editing ? h(CharacterSelect, { bot, actions, run, onClose: closeEditor, avatarImage }) : null),
      h('div', { className: 'bt-bs-who' },
        h('span', { className: 'bt-row-name' }, h('span', { className: 'bt-bs-name' }, bot.name),
          tags.map(tag => h('span', { key: tag.id, className: 'bt-tag' }, tag.name))),
        h('span', { className: 'bt-bs-sub' }, [bot.role, isMainBot ? t('Main Bot') : ''].filter(Boolean).join(' · ') || t('Bot')))),
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name') }, h(InlineText, { label: t('Name'), value: bot.name, placeholder: 'Bob', required: true, maxLength: 40, onSave: name => save({ name }) })),
      h(Row, { label: t('Description'), hint: t('A few words on what it does.') }, h(InlineText, { label: t('Description'), value: bot.role, placeholder: t('Research, admin…'), maxLength: 24, onSave: role => save({ role }) })),
      !stacked && (showingRoles || canCancelSolverWait) ? h('div', { className: choices.size ? 'bt-set-row bt-bs-row bt-bs-stack' : 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Role')),
          h('span', { className: 'bt-set-hint' }, t('What this Bot can do, on top of what every Bot has.'))),
        h(rolePicker, rolePickerProps,
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': activeRole === undefined && !canCancelSolverWait, disabled: readOnly,
            onClick: () => { if (!readOnly) detach() } }, t('None')),
          showingRoles ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': effective.includes('genie'),
            disabled: readOnly || Boolean(genieReason), title: genieReason,
            onClick: () => { if (activeRole === undefined && !genieReason && !readOnly) void run(actions.attachRole(bot.id, 'genie')) } }, t('Genie')) : null,
          ...[...choices].map(([id, version]) => {
            const installed = Object.hasOwn(roster.roleDetails ?? {}, id) ? roster.roleDetails[id].installed : undefined
            const pressed = pin?.id === id && activeRole === id
            const occupied = rawIds.find(rawId => rawId !== id) ?? (!pressed ? rawIds[0] : undefined)
            const reason = occupied !== undefined ? detachReason(occupied)
              : effective.includes('genie') ? t(CHOOSE_NONE_FIRST)
                : !pressed && installed?.attachable !== true ? t(ROLE_SOURCE_UNCONFIRMED) : undefined
            return h('button', { key: id, type: 'button', className: 'bt-soft bt-soft-sm', 'aria-pressed': pressed,
              disabled: readOnly || Boolean(reason), title: reason,
              onClick: () => { if (!pressed && !reason && !readOnly) void run(actions.attachRole(bot.id, id)) } },
            installed?.verified && installed.version === version ? installed.name : id)
          }))) : null,
      stacked && canCancelSolverWait && !implicitGenie && !pins.some(pin => pin.id === 'solver') ? h(Row, { label: t('Solver') },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => detachPin(carrying ? 'solver' : undefined) }, t('None'))) : null),
    ...pins.map(pin => h(PackageAttachmentCard, {
      key: JSON.stringify([bot.id, pin.id, pin.version, pin.attachedAt, pin.source]), roster, bot, pin, definitions, actions, run,
      onDetach: () => detachPin(stacked ? pin.id : undefined),
    })),
    recoveryId && !pins.some(pin => pin.id === recoveryId) ? h(PackageAttachmentCard, { roster, bot, recoveryId, onDetach: () => detachPin(stacked ? recoveryId : undefined), actions, run }) : null,
    stacked && implicitGenie && showingRoles ? h(Card, { title: t('Role') }, h(Row, { label: t('Genie') },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly || !showingRoles,
        'aria-label': t('Detach {name}', { name: t('Genie') }), onClick: () => detachPin('genie') }, t('Detach')))) : null,
    stacked && teamBot ? h(StackedRolePicker, { key: `role-picker:${bot.id}`, bot, roster, pins, implicitGenie, actions, run, definitions }) : null,
    showingRoles ? h(RolePackagesCard, { key: `role-packages:${bot.id}`, roster, actions, run }) : null,
    h(Card, { title: t('Model') },
      h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Model')), h('span', { className: 'bt-set-hint', role: modelState?.lastFailure?.kept ? 'status' : undefined }, modelHint(bot, roster, modelState))),
        h(ModelMenu, picker)),
      signIn && actions.openCliLogin ? h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, t('This model needs a sign-in to its coding agent.'))),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { actions.openCliLogin(bot.id, signInProviderOf(signIn), signIn); setSignIn(null) } }, t('Sign in'))) : null,
      account && actions.openCliLogin ? h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' }, t('This model needs you to confirm the account of its coding agent.'))),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { actions.openCliLogin(bot.id, cliProviderOf(account), account); setAccount(null) } }, t('Confirm account'))) : null),
    h(CliAccounts, { bot, actions }),
    h(Card, { title: t('Working folder') },
      h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Folder'))),
        h(FolderMenu, { value: bot.workDir, actions, run, onPick: workDir => save({ workDir }) }))),
    h(Card, { title: t('Privacy') },
      h(SwitchRow, {
        label: t('Private'),
        hint: privacyHint,
        on: bot.private === true,
        disabled: bot.private !== true && (isMainBot || inGroup || !bot.workDir),
        onChange: value => save({ private: value }),
      })),
    PeopleCard ? h(PeopleCard, { bot, roster }) : null,
    h(Card, { title: t('Instructions') },
      h(Row, { label: t('What this Bot does'), hint: t('Its job on the team. Part of the Bot\'s system prompt.'), stack: true },
        h(InlineText, { label: t('Instructions'), value: bot.instructions, multiline: true, placeholder: t('What this Bot is responsible for…'), onSave: instructions => save({ instructions }) }))),
    h(BotCapabilitiesCard, { bot, roster, actions, run, Card, SwitchRow }),
    h(Card, { title: t('Tools') },
      h(SwitchRow, {
        label: t('Shell access'),
        hint: t('A Bot with shell access can read what the operating-system user can read.'),
        // The effective deny list: a denied bash reads off, and turning it on lifts that denial.
        on: bot.shell !== false && !(Array.isArray(bot.denyTools) && bot.denyTools.includes('bash')),
        onChange: value => save({ shell: value }),
      }),
      h('div', { className: 'bt-bs-shell-note' },
        t('The Bot team enforces this at the tool grant: it removes the tools; it does not put a shell in an operating-system sandbox.')),
      h('div', { className: 'bt-bs-shell-note' },
        t('This removes this Bot\'s own shell tools; it does not stop another Bot with a shell, or the operating-system user, from reading files this Bot can read.')),
      h(Row, {
        label: t('Denied tools'),
        hint: t('Exact tool names, one per line or comma separated, case-sensitive. Empty allows every tool.'),
        stack: true,
      }, h(InlineText, {
        label: t('Denied tools'),
        value: denyToolsText(bot),
        multiline: true,
        placeholder: 'bash, write',
        onSave: (text) => {
          const names = parseDenyTools(text)
          // acp_tool is not added while the Bot runs on a model that runs its own tools
          // (#2026); the host refuses it too. Keeping or removing it saves.
          if (bot.ownTools === true && addsAcpToolDeny(bot.denyTools, names)) {
            return run(Promise.reject(new Error(t(OWN_TOOLS_DENY_TEXT))))
          }
          return save({ denyTools: names.length ? names : null })
        },
      }))),
    ...extraCards.filter(entry => roleContributionVisible('botSettings', entry.id, bot, roster, definitions))
      .map(entry => h(entry.Component, { key: entry.id, bot, roster, actions, run, Card, Row, SwitchRow })),
    h(BotComputerCard, { bot, roster, actions, run, Card, Row }),
    roster.memory === false ? null : h(MemoryCard, { bot, actions }),
    h(BotSchedules, { bot, roster, actions }),
    h(AdvancedSettings, { key: bot.id, bot, roster, actions, save, Card, Row, SwitchRow }),
    h(Card, { title: t('Main Bot') },
      onlyMain
        ? h('div', { className: 'bt-set-row bt-bs-row' },
            h('span', { className: 'bt-set-copy' },
              h('span', { className: 'bt-bs-label' }, t('Main Bot')),
              h('span', { className: 'bt-set-hint' }, t('The only Main Bot. To hand the role to another Bot, use Main Bot on the Bots page.'))),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('bots') }, t('Change')))
        : h(SwitchRow, {
          label: t('Main Bot'),
          hint: bot.private === true ? t('A private Bot cannot be a Main Bot.') : t('Can create and change Bots, and runs every group chat.'),
          on: isMainBot,
          disabled: bot.private === true,
          onChange: on => run(actions.setMain(bot.id, on)),
        })),
    // The Main Bot tile is always first and always shown, like in the context menu.
    isTile ? null : h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), hint: t('Kept above the other chats.'), on: bot.pinned === true, onChange: pinned => run(actions.setFlags(bot.id, { pinned })) }),
      isMainBot ? null : h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: bot.hidden === true, onChange: hidden => run(actions.setFlags(bot.id, { hidden })) })),
    h(Card, { title: t('Manage') },
      bot.private === true ? null : h('button', { type: 'button', className: 'bt-set-row bt-bs-row', onClick: duplicate },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Duplicate')), h('span', { className: 'bt-set-hint' }, t('A copy with the same job and model, and fresh memory.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon))),
      isMainBot ? null : h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', 'data-confirm': confirming || undefined, onClick: remove },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, confirming ? t('Delete {name}?', { name: bot.name }) : t('Delete Bot')),
          h('span', { className: 'bt-set-hint' }, confirming ? t('Click again to delete. Its chats are archived.') : t('Removes the Bot from the team.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))))
}

export const BOT_SETTINGS_CSS = ADVANCED_SETTINGS_CSS + `
.bt-bs{display:flex;flex-direction:column;gap:18px}
.bt-bs-hero{display:flex;align-items:center;gap:14px;padding:2px 4px}
.bt-bs-who{display:flex;flex-direction:column;min-width:0;gap:2px}
.bt-bs-who .bt-row-name{flex-wrap:wrap}
.bt-bs-name{font-size:17px;line-height:24px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-bs-sub{font-size:13px;line-height:18px;color:var(--bt-ink-2)}
@media (width > 640px){.bt-bs .bt-avedit{left:0;transform:none;width:min(284px,calc(100vw - 32px))}}
.bt-bs-row{min-height:48px}
.bt-bs-shell-note{font-size:12px;line-height:16px;padding:0 16px 12px;color:color-mix(in srgb,var(--bt-ink-2) 50%,var(--bt-ink-3))}
label.bt-bs-row{cursor:text}
.bt-bs-row>.bt-set-copy{flex:1 1 auto}
.bt-bs-label{font-size:13px;line-height:18px;font-weight:500}
.bt-bs-row .bt-model-trigger{flex:none;max-width:58%}
.bt-bs-input{flex:0 1 220px;width:0;min-width:96px;height:30px;box-sizing:border-box;margin:-4px -6px -4px 0;padding:0 8px;border:1px solid transparent;border-radius:8px;background:none;color:var(--bt-ink);font:inherit;font-size:13px;text-align:right;outline:none;transition:background-color .12s ease,border-color .12s ease}
.bt-bs-input:hover{background:var(--bt-hover)}
.bt-bs-input:focus{background:var(--bt-main);border-color:var(--bt-line-2);text-align:left}
.bt-bs-input::placeholder{color:var(--bt-ink-3)}
.bt-bs-input.bt-bs-num{flex:0 0 72px;min-width:0}
@media (max-width:640px){
  .bt-bs-input{flex:none;width:100%;min-width:0;text-align:left}
  .bt-bs-input.bt-bs-num{flex:none}
  .bt-bs-row .bt-model-trigger{max-width:100%;width:100%}
}
.bt-bs-stack{flex-direction:column;align-items:stretch;gap:8px}
.bt-bs-area{flex:none;width:auto;min-height:112px;height:auto;margin:0 -6px -4px;padding:8px;line-height:19px;text-align:left;resize:vertical;background:var(--bt-hover)}
.bt-bs-area:hover{background:var(--bt-active)}
.bt-bs-danger .bt-bs-label{color:var(--st-bad-strong,var(--bt-danger))}
.bt-bs-danger[data-confirm]{background:color-mix(in srgb,var(--bt-danger) 8%,transparent)}
.bt-bs-danger[data-confirm]:hover{background:color-mix(in srgb,var(--bt-danger) 12%,transparent)}
.bt-drawer-switch-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-switch{position:relative;flex:none;width:36px;height:20px;padding:0;border:0;border-radius:999px;background:var(--bt-line-2);cursor:pointer;transition:background-color .2s ease}
.bt-switch[aria-checked=true]{background:var(--bt-accent)}
.bt-switch:disabled{opacity:.45;cursor:default}
.bt-switch:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:999px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:${spring(SPRING_SHAPE, 'transform')},${spring(SPRING_TAP, 'width')}}
.bt-switch[aria-checked=true] .bt-switch-knob{transform:translateX(16px)}
.bt-switch:active:not(:disabled) .bt-switch-knob{width:21px}
.bt-switch[aria-checked=true]:active:not(:disabled) .bt-switch-knob{transform:translateX(11px)}
.bt-avedit :is(.bt-shapes,.bt-colors,.bt-dropzone){animation:bt-veil-in .18s ease-out}
@media (prefers-reduced-motion:reduce){.bt-switch,.bt-switch-knob{transition:none}.bt-avedit :is(.bt-shapes,.bt-colors,.bt-dropzone){animation:none}}
`
