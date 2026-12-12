import { countCards, createSource, detailsSubject, heldCardKey } from './sources.js'
import { noteClientError } from './diagnostics.js'
import { CROSSING_DEADLINE_MS, crossesHarness, routeOfRef } from '../shared/routes.js'
import { SIGN_IN_NAMES, cliLoginBotOf, signInProviderOf } from './cli-login-model.js'
import { checkViewer, mountedViewer, requestViewer } from './viewer.js'
import {
  attachedRoles, BUILTIN_ROLES, effectiveRoleIds, isRoleId, packageDeclarations, registryAttachment, rolesOn, sameRolePin,
} from '../shared/roles.js'
import { t } from './i18n.js'
import { createServerUpdates } from './server-updates.js'

export const ownRole = (table, id) => Object.hasOwn(table ?? {}, id) ? table[id] : undefined
export const stackedRoles = roster => Object.hasOwn(roster ?? {}, 'roleRuntimeByRole')
export const roleProvider = (roster, id) => roster?.roleProviders?.find(provider => provider.id === id)

export function runtimeForRole(roster, botId, pin) {
  const candidate = stackedRoles(roster)
    ? ownRole(ownRole(roster.roleRuntimeByRole, botId), pin.id)
    : ownRole(roster?.roleRuntime, botId)
  return sameRolePin(pin, candidate?.pin) && !candidate.status ? candidate : undefined
}

const roleDefinitions = createSource(Object.freeze([]))
const outlets = ['botChildren', 'botSettings', 'suggestions', 'toolCards']
const allRoles = roleDefinitions.getSnapshot
const clientRole = id => allRoles().find(def => def.id === id)

function holdsRole(roster, bot, id) {
  if (!bot) return false
  const pin = attachedRoles(bot).find(pin => pin.id === id)
  if (id === 'genie' && !registryAttachment(pin)) return effectiveRoleIds(bot, roster?.prefs).includes(id)
  if (pin) return (registryAttachment(pin) || rolesOn(roster?.prefs)) && Boolean(runtimeForRole(roster, bot.id, pin))
  return id === 'omni' && !roleProvider(roster, id) && bot.kind === 'omni'
}

export const clientRoles = Object.freeze({
  register(def) {
    const { id, name } = def ?? {}
    if (!isRoleId(id) || typeof name !== 'string' || !name.trim() || clientRole(id)) {
      throw new Error('Invalid or duplicate Bot role contribution')
    }
    const contribution = { id, name }
    for (const outlet of outlets) {
      if (!Object.hasOwn(def, outlet)) continue
      const ids = def[outlet]
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.length) || new Set(ids).size !== ids.length) {
        throw new Error(`Invalid Bot role outlet: ${outlet}`)
      }
      contribution[outlet] = Object.freeze([...ids])
    }
    Object.freeze(contribution)
    roleDefinitions.set(list => Object.freeze([...list, contribution]))
    return () => {
      if (clientRole(id) === contribution) roleDefinitions.set(list => Object.freeze(list.filter(item => item !== contribution)))
    }
  },
  all: allRoles,
  of: clientRole,
  hasRole: (roster, botId, id) => holdsRole(roster,
    ownRole(roster?.byId, botId) ?? roster?.bots?.find(bot => bot.id === botId), id),
})

export const roleContributions = { source: roleDefinitions }

export function roleContributionVisible(outlet, id, bot, roster, definitions = allRoles()) {
  const owners = definitions.filter(role => role[outlet]?.includes(id))
  if (owners.length) return owners.some(role => holdsRole(roster, bot, role.id))
  // Current Genie bundles use the existing outlets without a client registration.
  const genie = BUILTIN_ROLES.genie
  // Legacy tool cards render historical calls even after a Bot loses the role.
  const legacyIds = genie[outlet]
  return !roster || !rolesOn(roster.prefs) || !legacyIds?.includes(id) || holdsRole(roster, bot, genie.id)
}

export function roleName(roster, id, pin, definitions = allRoles()) {
  const fallback = id === 'genie' ? t('Genie') : id
  if (pin && !registryAttachment(pin)) return packageDeclarations(pin, roster)?.name ?? fallback
  return roleProvider(roster, id)?.name ?? definitions.find(def => def.id === id)?.name ?? fallback
}

export function roleTags(roster, bot, definitions) {
  const pins = attachedRoles(bot).filter(pin => registryAttachment(pin) || rolesOn(roster.prefs))
  const tags = pins.map(pin => ({ id: pin.id, name: roleName(roster, pin.id, pin, definitions) }))
  if (rolesOn(roster.prefs) && effectiveRoleIds(bot, roster.prefs).includes('genie') && !tags.some(tag => tag.id === 'genie')) {
    tags.unshift({ id: 'genie', name: roleName(roster, 'genie', undefined, definitions) })
  }
  return tags
}

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
const unfinishedSave = error => error.code === 'NETWORK' || error.code === 'bot/retired' || /^HTTP_50[234]$/.test(error.code ?? '') ||
  error.name === 'AbortError' || error instanceof SyntaxError

// The actions every window that draws the Bot views shares: dialogs and panels (the `ui`
// source), requests to the host, and the notes the transcript keeps. The shell around the
// views adds navigation and its own panels. `after` reads the team again once a request
// is done; `partFor` maps a Bot id, or any part of its chat, to its current part.
export function teamActions({ call, after, partFor, roster, ui, live, cards, heldCards, turnClock, openSession, loginState, panelFolded, work,
  storage = (() => { try { return globalThis.localStorage } catch { return null } })(),
  skillStorage = (() => { try { return globalThis.sessionStorage } catch { return null } })() }) {
  const skillSaves = new Map()
  const updateBridges = new Map()
  const skillScope = () => `automagik.skill-saves.${mountedViewer()?.id ?? 'local'}`
  function storedSaves(scope) {
    try {
      const jobs = JSON.parse(skillStorage?.getItem(scope) ?? '[]')
      if (Array.isArray(jobs)) return jobs.filter(job => job && /^[a-f0-9]{32}$/.test(job.id))
    } catch { /* Site storage may be unavailable. */ }
    return []
  }
  function rememberSave(scope, job, keep = true) {
    try {
      const jobs = storedSaves(scope).filter(entry => entry.id !== job.id)
      if (keep) jobs.push(job)
      if (jobs.length) skillStorage?.setItem(scope, JSON.stringify(jobs))
      else skillStorage?.removeItem(scope)
    } catch { /* The current client still has its operation. */ }
  }
  async function finishSave(scope, job, input, signal, viewerGuard) {
    const poll = { operation: job.id, poll: true, ...(input === undefined ? { recover: true } : {}) }
    const check = () => {
      signal?.throwIfAborted()
      // A newer mount can have the same viewer ID. It owns recovery of this Save.
      checkViewer(viewerGuard)
      if (scope !== skillScope()) throw Object.assign(new Error('The team viewer changed.'), { code: 'bot/retired' })
    }
    const request = body => {
      check()
      return call('skill-library-save', body, signal)
    }
    try {
      let result = await request(input && !job.started ? { ...input, operation: job.id } : poll)
      while (result.pending) {
        signal?.throwIfAborted()
        if (!job.started) {
          job.started = true
          rememberSave(scope, job)
        }
        await new Promise(resolve => setTimeout(resolve, 750))
        result = await request(poll)
      }
      check()
      rememberSave(scope, job, false)
      return result
    } catch (error) {
      if (!unfinishedSave(error) && !signal?.aborted) rememberSave(scope, job, false)
      throw error
    }
  }
  async function saveSkill(skill, signal) {
    signal?.throwIfAborted()
    const viewerGuard = requestViewer('skill-library-save')
    const scope = skillScope()
    // A held skill is reviewed from storage. Only its identity and confirmation are sent.
    const input = skill.reviewHash === undefined ? skill : Object.fromEntries(
      Object.entries(skill).filter(([field]) => ['name', 'edit', 'reviewHash', 'confirm'].includes(field)),
    )
    const key = JSON.stringify(input)
    const existing = storedSaves(scope)
    const digest = skillStorage && globalThis.crypto.subtle
      ? hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))) : undefined
    signal?.throwIfAborted()
    let job = skillSaves.get(key) ?? (digest && [...existing, ...storedSaves(scope)].find(entry => entry.digest === digest))
    if (!job) {
      // Only an operation ID and a request digest enter browser storage.
      job = { id: hex(globalThis.crypto.getRandomValues(new Uint8Array(16))), digest, started: false }
      rememberSave(scope, job)
    }
    skillSaves.set(key, job)
    try {
      const result = await finishSave(scope, job, input, signal, viewerGuard)
      skillSaves.delete(key)
      return result
    } catch (error) {
      if (!signal?.aborted && !unfinishedSave(error)) skillSaves.delete(key)
      throw error
    }
  }
  function resumeSkillSaves(signal) {
    const scope = skillScope()
    return Promise.allSettled(storedSaves(scope).map(async job => {
      const result = await finishSave(scope, job, undefined, signal, requestViewer('skill-library-save'))
      for (const [key, current] of skillSaves) if (current.id === job.id) skillSaves.delete(key)
      return result
    }))
  }
  // A deleted Bot's composer state (DSH's `dsh.conversation.<part>`), removed once the
  // host answered that it is deleted. The host's sweep list (draft-sweep.js) also covers
  // a key DSH writes again while the chat is still open.
  const forgetDrafts = (ids) => {
    if (!Array.isArray(ids)) return
    for (const id of ids) {
      if (typeof id !== 'string' || id === '') continue
      try { storage?.removeItem(`dsh.conversation.${id}`) } catch { /* storage unavailable */ }
    }
  }
  // The person's own agent switch in this window (F4): from the host's answer on, the part it
  // leaves draws no activity row for the outgoing agent's note turn, before the state poll
  // brings the host's `noting`. Only an outgoing agent over ACP writes its note in the chat.
  // Every refusal is a rejection, so a refused pick never marks.
  const picks = createSource({})
  const pickEntries = new Map()
  let unwatchPicks
  const dropPick = (part, entry) => {
    if (pickEntries.get(part) !== entry) return
    clearTimeout(entry.timer)
    pickEntries.delete(part)
    picks.set((state) => {
      const next = { ...state }
      delete next[part]
      return next
    })
    if (pickEntries.size === 0 && unwatchPicks !== undefined) {
      const stop = unwatchPicks
      unwatchPicks = undefined
      stop()
    }
  }
  // The host's `noting` takes over; an answered call whose switch is not (or no longer) under
  // way ends the mark too (a commit, a failure, a go-back, an answer that crossed nothing).
  const syncPicks = () => {
    const snapshot = work?.getSnapshot?.()
    for (const [part, entry] of pickEntries) {
      const noting = snapshot?.noting?.[part] === true
      if (noting || (entry.settled && snapshot?.models?.[entry.botId]?.switching === undefined)) dropPick(part, entry)
    }
  }
  const noPick = { mark: () => {}, end: () => {} }
  // Read at the pick (the Bot the person crosses from); `mark` runs when the host answers,
  // before the pull, and `end` once the pull is done.
  const pickFor = (id, ref) => {
    if (typeof ref !== 'string') return noPick
    const bot = roster?.getSnapshot?.()?.byId?.[id]
    const current = bot?.model ?? bot?.appliedModel
    if (typeof current !== 'string' || ref === current || !crossesHarness(current, ref)) return noPick
    if (routeOfRef(current).route !== 'acp') return noPick
    const part = partFor(id)
    let entry
    return {
      mark: () => {
        const older = pickEntries.get(part)
        if (older !== undefined) clearTimeout(older.timer)
        const own = { botId: bot.id, settled: false, timer: undefined }
        entry = own
        // The client timer starts at the answer, after the host's `job.since` (parts.js:1630),
        // so it can outlive the host's deadline by the answer's latency; the poll that shows
        // `switching` gone drops the mark first.
        own.timer = setTimeout(() => dropPick(part, own), CROSSING_DEADLINE_MS)
        own.timer?.unref?.()
        pickEntries.set(part, own)
        if (older === undefined && pickEntries.size === 1 && typeof work?.subscribe === 'function') unwatchPicks = work.subscribe(syncPicks)
        picks.set(state => (state[part] === true ? state : { ...state, [part]: true }))
      },
      end: (ok) => {
        if (entry === undefined) return
        if (ok === true) {
          entry.settled = true
          syncPicks()
        } else dropPick(part, entry)
      },
    }
  }
  // A call that crosses nothing goes as it always did.
  const picked = (pick, request) => (pick === noPick ? after(request)
    : after(request.then((value) => { pick.mark(); return value }))
      .then((value) => { pick.end(true); return value }, (error) => { pick.end(false); throw error }))
  // The sign-in row of a Bot's chat (cli-login.js): an explicit entry opens that Bot's chat and
  // its row; `ref` is the model the person chose, applied by the host once signed in.
  // `attemptId` is a Switch account's own attempt (#2064): the row reads that one.
  const openCliLogin = (botId, provider, ref, attemptId, { fresh } = {}) => {
    const bot = cliLoginBotOf(roster.getSnapshot(), botId)
    const manager = loginState?.()
    if (!bot || !manager || !Object.hasOwn(SIGN_IN_NAMES, provider)) return false
    openSession?.(bot.id)
    void manager.open({ botId: bot.id, provider, ref: signInProviderOf(ref) === provider ? ref : undefined,
      ...(typeof attemptId === 'string' ? { attemptId } : {}), ...(fresh === true ? { fresh } : {}) })
    return true
  }
  const loginPayload = (botId, provider, extra = {}) => ({ botId, provider, ...extra })
  const stopping = options => (options?.stopReply === true ? { stopReply: true } : {})
  const routeOptions = options => options?.hermesMove === undefined ? stopping(options) : { hermesMove: options.hermesMove }
  // A memory is a Bot's or a group chat's; both are opened by id.
  const memoryOf = id => (roster.getSnapshot().roomsById[id] ? { roomId: id } : { botId: id })
  // An action that shows the panel lands the yield with it: when a folded
  // panel's explicit opener fires, the column gives way in the same set.
  // `view` is the next view, since its minimum decides what fits; a yield already
  // given stays.
  const yieldTo = (state, view) => state.panelYield === true || panelFolded?.(view) === true
  // Give each new panel scope its own identity before the UI source notifies listeners.
  let panelInstance
  const openPanel = update => ui.set(state => {
    const next = update(state)
    if (next !== state) panelInstance = {}
    return next
  })
  // The panel on a side chat's view, on the chat the strip tab or menu named.
  const openSideChat = (sessionId, chatId) => {
    openPanel(state => ({ ...state, details: sessionId, view: 'side', side: chatId ?? null, renaming: false, tab: null, panelYield: yieldTo(state, 'side') }))
  }
  // `id` opens one Bot (page 'bots') or one group chat (page 'groups').
  const openSettings = (page = 'general', id = null) => { ui.set(state => ({ ...state, settings: { page, id }, menu: null, palette: null, newChat: null })) }
  let nextMove = 0
  return {
    hermesRoster: () => roster?.getSnapshot(),
    openHermesMove: botId => ui.set(state => ({ ...state,
      hermesMove: { token: ++nextMove, botId, team: roster?.getSnapshot().workspaceId, fromSettings: state.settings }, settings: null, menu: null, palette: null })),
    closeHermesMove: (sheet, openChat = false) => ui.set(state => state.hermesMove === sheet
      ? { ...state, hermesMove: null, settings: openChat ? null : sheet.fromSettings }
      : state),
    hermesMoveSetup: sheet => {
      if (ui.getSnapshot().hermesMove === sheet) openSettings('plugin:acp-agents', 'acp-hermes')
    },
    returnToHermesMove: () => ui.set(state => state.hermesMove && state.settings?.page === 'plugin:acp-agents'
      ? { ...state, settings: null } : state),
    // The pane starts at the rail's edge, so a floating drawer would stick out from under it.
    // The instance distinguishes two opens on the same mode and section.
    openNewChat: (mode, sectionId = null) => { ui.set(state => ({ ...state, newChat: mode, newChatInstance: {}, newChatSection: sectionId ?? null, menu: null, palette: null })) },
    closeNewChat: (mode, sectionId, instance) => {
      ui.set(state => (state.newChat === mode && (state.newChatSection ?? null) === sectionId && state.newChatInstance === instance
        ? { ...state, newChat: null, newChatSection: null } : state))
    },
    openPalette: (query = '') => { ui.set(state => ({ ...state, palette: { query, token: Date.now() }, newChat: null, menu: null })) },
    // The token keeps a late exit timer from closing a palette opened again since.
    closePalette: (token, palette) => {
      ui.set(state => (state.palette && (token === undefined || state.palette.token === token)
        && (palette === undefined || state.palette === palette) ? { ...state, palette: null } : state))
    },
    openExchange: (a, b) => { if (a && b) ui.set(state => ({ ...state, exchange: [a, b] })) },
    closeExchange: (pair) => { ui.set(state => (state.exchange === pair ? { ...state, exchange: null } : state)) },
    openVoice: (id) => { if (id) ui.set(state => ({ ...state, voice: id, voiceInstance: {}, menu: null })) },
    closeVoice: (id, instance) => {
      ui.set(state => (state.voice && (id === undefined || (state.voice === id && state.voiceInstance === instance))
        ? { ...state, voice: null } : state))
    },
    getPanelInstance: () => panelInstance,
    toggleDetails: (id, force) => {
      ui.set((state) => {
        // Any part of the open Bot closes it, as its header shows it expanded.
        const snap = roster?.getSnapshot?.()
        const same = state.details != null && detailsSubject(snap, state.details) === detailsSubject(snap, id)
        const details = force || !same || state.view !== 'details' ? id : null
        // A folded panel is open but not shown: its opener then means "show it"
        // (it takes the room it needs), not "close it".
        if (details === null && panelFolded?.('details') === true) {
          panelInstance = {}
          return { ...state, renaming: false, tab: null, details: id, view: 'details', panelYield: true }
        }
        panelInstance = details ? {} : null
        return { ...state, renaming: false, tab: null, details, view: 'details' }
      })
    },
    // The open panel follows the main view; a subject with no browser (a group
    // chat, an outside Session) settles on the details view. So does one that
    // does not own the open side chat.
    followPanel: (id) => {
      openPanel((state) => {
        if (!state.details || state.details === id) return state
        const snap = roster.getSnapshot()
        const view = state.view === 'browser' && snap.byId[id] === undefined ? 'details'
          : state.view === 'side' && !(snap.sideChats?.[snap.byId[id]?.id] ?? []).some(chat => chat?.id === state.side) ? 'details'
            : state.view
        return { ...state, details: id, view, renaming: false, tab: null }
      })
    },
    showDetails: (id, tab = null) => { openPanel(state => ({ ...state, details: id, view: 'details', renaming: false, tab, panelYield: yieldTo(state, 'details') })) },
    // Opening the conversation would move focus to its composer and blur the name field.
    renameBot: (id) => { openPanel(state => ({ ...state, details: id, view: 'details', renaming: true, tab: null, panelYield: yieldTo(state, 'details') })) },
    showBrowserPanel: (id, { resetDetails = false } = {}) => {
      ui.set(state => {
        const next = { ...state, details: id, view: 'browser', panelYield: yieldTo(state, 'browser') }
        if (resetDetails) { next.renaming = false; next.tab = null }
        panelInstance = state.details === id && state.view === 'browser' ? panelInstance ?? {} : {}
        return next
      })
    },
    openSettings,
    // Omni's own Models page: the providers DSH serves, their keys and models.
    openModels: () => openSettings('models'),
    closeSettings: (settings) => {
      ui.set(state => (state.settings && (settings === undefined || state.settings === settings) ? { ...state, settings: null } : state))
    },
    openMemory: (id) => { ui.set(state => ({ ...state, memory: id, memoryInstance: {}, menu: null, palette: null })) },
    closeMemory: (id, instance) => {
      ui.set(state => (state.memory && (id === undefined || (state.memory === id && state.memoryInstance === instance))
        ? { ...state, memory: null } : state))
    },
    openConnectors: (id = null) => { ui.set(state => ({ ...state, settings: { page: 'connectors', id: typeof id === 'string' ? id : null }, menu: null, palette: null, newChat: null })) },
    setPanelView: (view) => {
      if (view !== 'details' && view !== 'browser' && view !== 'side') return
      ui.set(state => (state.details && state.view !== view ? { ...state, view, panelYield: yieldTo(state, view) } : state))
    },
    // A side chat on the panel's own view, opened from the strip, the `···`
    // menus or `/side`. Closing the panel keeps the chats; only a tab's × deletes.
    openSideChat,
    // The roster is pulled before the panel opens on a new chat: a view on a chat
    // the roster does not hold yet folds back into details.
    newSideChat: async (sessionId) => {
      const value = await after(call('side-new', { sessionId }))
      openSideChat(sessionId, value?.chatId)
      return value
    },
    sideCall: (name, body) => after(call(name, body)),
    askSide: (sessionId, chatId, text) => after(call('side-ask', { sessionId, chatId, text })),
    cancelSide: (chatId, entryId) => after(call('side-cancel', { chatId, entryId })),
    closeSideChat: (chatId) => {
      ui.set(state => (state.details && state.view === 'side' && state.side === chatId ? { ...state, view: 'details', side: null } : state))
      return after(call('side-close', { chatId }))
    },
    closePanel: (pane) => {
      ui.set(state => {
        if (!state.details) return state
        if (pane !== undefined && (panelInstance !== pane.instance || state.details !== pane.id
          || (state.view ?? 'details') !== pane.view || state.renaming !== pane.renaming
          || state.tab !== pane.tab || state.side !== pane.side)) return state
        return { ...state, details: null, view: 'details', renaming: false, tab: null, side: null }
      })
    },
    quote: (sessionId, text) => ui.set(state => ({ ...state, quote: { sessionId, text, token: Date.now() } })),
    clearQuote: token => ui.set(state => (state.quote?.token === token ? { ...state, quote: null } : state)),
    setFlags: (id, flags) => after(call('set-flags', { id, ...flags })),
    saveSection: payload => after(call('section-save', payload)),
    reorderSections: ids => after(call('section-order', { ids })),
    deleteSection: id => after(call('section-delete', { id })),
    beginSectionRename: id => ui.set(state => ({ ...state, renameSection: id })),
    endSectionRename: () => ui.set(state => (state.renameSection ? { ...state, renameSection: null } : state)),
    deleteRoom: id => after(call('delete-room', { id })),
    openMenu: (menu) => { ui.set(state => ({ ...state, menu, palette: null })) },
    closeMenu: (menu) => {
      ui.set(state => (state.menu && (menu === undefined || state.menu === menu) ? { ...state, menu: null } : state))
    },
    closeOverlay: () => { ui.set(state => ({ ...state, newChat: null, newChatSection: null, exchange: null, details: state.newChat || state.exchange ? state.details : null })) },
    createBot: payload => after(call('create-bot', payload)),
    // The team's full view, read once with no pull after it (the New Solver dialog's check of what a
    // failed create left behind).
    teamState: () => call('state', {}),
    // genie-dsh's: the folder's repository's Genie, made in a free color when it has none.
    createGenie: folder => after(call('genie-create', { folder })),
    // welcome-dsh's: the Omni Bot again, after it was deleted (the team view's omniAddable).
    addOmni: () => after(call('omni-add')),
    // The avatar library: photos the user imported once, kept by the host.
    avatarLibrary: (options = {}) => call('avatar-library', options),
    importAvatars: items => call('avatar-import', { items }),
    deleteAvatar: id => call('avatar-delete', { id }),
    createRoom: (members, options = {}) => after(call('create-room', { members, ...options })),
    setBotAuto: (id, rev) => after(call('set-bot-auto', { id, rev })),
    updateBot: (id, patch) => picked(pickFor(id, patch?.model), call('update-bot', { id, ...patch })),
    attachRole: (id, role) => after(call('role-attach', { id, role })),
    detachRole: (id, role) => after(call('role-detach', role === undefined ? { id } : { id, role })),
    roleCatalog: () => after(call('role-catalog')),
    installRole: id => after(call('role-install', { id })),
    uninstallRole: id => after(call('role-uninstall', { id })),
    grantRole: (id, role, capability, on) => after(call('role-grant', { id, role, capability, on })),
    roleSettings: (id, role) => call('role-settings', { id, role }),
    setRoleSettings: (id, role, values) => call('role-settings-set', { id, role, values }),
    voicePane: (sessionId, paneId, open, active) => call('voice-pane', { sessionId, paneId, open, active }),
    voiceWait: (sessionId, paneId, callId, signal) => call('voice-wait', { sessionId, paneId, callId }, signal),
    voiceSpoken: (sessionId, paneId, callId, outcome) => call('voice-spoken', { sessionId, paneId, callId, outcome }),
    // A model on another route: the host changes it in place on a chat with nothing said, else
    // in a new part with a handoff (RFC 0030, Handoff note). `patch` carries the thinking level
    // picked with it. `options.stopReply`: the person's Switch on "This stops the current reply",
    // the only consent that lets the host stop a running reply; without it the host answers
    // reason reply-running while one runs.
    switchRoute: (id, ref, patch = {}, options) => picked(pickFor(id, ref), call('switch-route', { id, ...patch, model: ref, ...stopping(options) })),
    switchRouteInChat: async (id, ref, patch = {}, options) => {
      try {
        const request = call('switch-route', { id, ...patch, model: ref, ...routeOptions(options) })
        return options?.hermesMove === undefined ? await picked(pickFor(id, ref), request) : await after(request)
      } catch (error) {
        // A signed-out agent opens its sign-in row; the pick is made again after it.
        const provider = signInProviderOf(ref)
        if (['bot/sign-in-required', 'bot/account-confirm-required'].includes(error?.code) && provider && openCliLogin(id, provider)) {
          if (options?.hermesMove) ui.set(state => ({ ...state, hermesMove: null }))
          return undefined
        }
        throw error
      }
    },
    // A model chosen in a Bot's chat (rule 2): an agent that is signed out opens the sign-in row
    // in that chat instead of failing; the Bot keeps its model until the sign-in is done.
    // `patch` goes with the model in the same update (its thinking level); `options.stopReply`
    // as for switchRoute.
    chooseModelInChat: async (id, ref, patch = {}, options) => {
      try { return await picked(pickFor(id, ref), call('update-bot', { id, ...patch, model: ref, ...stopping(options) })) } catch (error) {
        const provider = signInProviderOf(ref)
        if (error?.code === 'bot/sign-in-required' && provider && openCliLogin(id, provider, ref)) return undefined
        // An agent already signed in on this computer, to an account the person has not
        // confirmed for Bots (#869): the same row, at its account step.
        if (error?.code === 'bot/account-confirm-required' && provider && openCliLogin(id, provider, ref)) return undefined
        throw error
      }
    },
    // The activity row reads the mark like the host's `noting`.
    subscribePicks: listener => picks.subscribe(listener),
    picking: part => picks.getSnapshot()[part] === true,
    openCliLogin,
    async recoverCliLogin(botId, provider) {
      const bot = cliLoginBotOf(roster.getSnapshot(), botId)
      const manager = loginState?.()
      if (!bot || !manager || !Object.hasOwn(SIGN_IN_NAMES, provider)) return false
      const recovered = await manager.recover({ botId: bot.id, provider })
      if (recovered && cliLoginBotOf(roster.getSnapshot(), bot.id)) openSession?.(bot.id)
      return recovered
    },
    cliLoginStart: (botId, provider, model) => call('cli-login-start', loginPayload(botId, provider, model === undefined ? {} : { model })),
    cliLoginCurrent: (botId, provider, { fresh } = {}) => call('cli-login-current', loginPayload(botId, provider, fresh === true ? { fresh } : {})),
    cliLoginStatus: (botId, provider, attemptId, signal) => call('cli-login-status', loginPayload(botId, provider, { attemptId }), signal),
    cliLoginAnswer: (botId, provider, attemptId, value) => call('cli-login-answer', loginPayload(botId, provider, { attemptId, value })),
    cliLoginCancel: (botId, provider, attemptId) => call('cli-login-cancel', loginPayload(botId, provider, { attemptId })),
    cliLoginConnections: () => call('cli-login-connections', {}),
    cliLoginConfirm: (botId, provider, ref, model) => call('cli-login-confirm', loginPayload(botId, provider, { ...(ref === undefined ? {} : { ref }), ...(model === undefined ? {} : { model }) })),
    cliLoginDetails: provider => call('cli-login-accounts', { details: provider }),
    cliLoginAccounts: options => call('cli-login-accounts', options?.reservations === true ? { reservations: true } : {}),
    cliLoginReserve: (offerId, label, claim) => call('cli-login-reserve', {
      offerId, label, ...(claim?.machineId ? { machineId: claim.machineId }
        : claim === undefined ? {} : { claimId: claim.claimId, rev: claim.rev }),
    }),
    cliLoginRelease: (claimId, rev) => call('cli-login-release', { claimId, rev }),
    cliLoginReleaseMachine: machineId => call('cli-login-release', { machineId }),
    cliLoginSwitch: (botId, provider, { keep, fresh } = {}, { confirmed, model } = {}) => call('cli-login-switch', loginPayload(botId, provider, {
      ...(keep === undefined ? {} : { keep }), ...(fresh === true ? { fresh } : {}),
      ...(confirmed === false ? { withoutWarning: true } : {}), ...(model ? { model } : {}),
    })),
    cliLoginReset: (botId, provider) => call('cli-login-reset', loginPayload(botId, provider)),
    cliLoginSignOut: (botId, provider) => call('cli-login-signout',
      loginPayload(botId, provider)),
    cliLoginNoticed: provider => call('cli-login-noticed', { provider }),
    contextStatus: botId => call('context-status', { botId }),
    usageStats: (botId, sessionId) => call('usage-stats', { botId, sessionId }),
    memoryReviewStatus: botId => call('memory-review-status', { botId }),
    // Do not remap the expected Session: the backend must reject a stale snapshot.
    checkpointBot: (botId, sessionId) => after(call('checkpoint-bot', { botId, sessionId })),
    // Give up one wait the Bot has on a hand-off that will not come back.
    abandonWork: id => after(call('abandon-work', { id })),
    refreshModels: () => after(call('models')).catch(() => {}),
    efforts: ref => call('efforts', { ref }),
    speed: ref => call('speed', { ref }),
    // Model providers and their API keys; DSH keeps them, and a key only travels to the host.
    providers: () => call('providers'),
    setProviderKey: (provider, value) => after(call('provider-key', { provider, value })),
    addProvider: body => after(call('provider-add', body)),
    providerModels: body => call('provider-models', body),
    removeProvider: provider => after(call('provider-remove', { provider })),
    // After a failed turn: the Bot answers the user's last unanswered message, which is never sent again.
    resume: botId => after(call('resume', { botId })),
    newPartClean: (botId, sessionId) => after(call('new-part', { botId, ...(sessionId === undefined ? {} : { sessionId }) })),
    folders: () => call('folders'),
    folderProbe: path => call('folder-probe', { path: path ?? '' }),
    folderPick: () => call('folder-pick'),
    folderList: path => call('folder-list', { path: path ?? '' }),
    setTeamWorkspace: path => after(call('team-workspace', { path })),
    deleteBot: id => after(call('delete-bot', { id })).then((value) => { forgetDrafts(value?.deletedParts); return value }),
    rollbackAdoption: agentId => after(call('agent-bot-rollback', { agentId })),
    releasePrivate: id => after(call('private-release', { id })),
    duplicateBot: id => after(call('duplicate-bot', { id })),
    setPrefs: prefs => after(call('set-prefs', prefs)),
    setMain: (id, main = true, options = {}) => after(call('set-main', { id, main, ...options })),
    updateRoom: (id, patch) => after(call('update-room', { id, ...patch })),
    send: (sessionId, text, voicePane) => after(call('send', { sessionId: partFor(sessionId), text, ...(voicePane ? { voicePane } : {}) })),
    answerQuestion: (sessionId, questionId, answer) => after(call('answer-question', { sessionId: partFor(sessionId), questionId, answer })),
    dismissQuestion: sessionId => after(call('dismiss-question', { sessionId })),
    answerView: (sessionId, viewId, action, values) => after(call('view-reply', { sessionId: partFor(sessionId), viewId, action, values })),
    dismissView: sessionId => after(call('dismiss-view', { sessionId: partFor(sessionId) })),
    deleteBtw: (sessionId, cardId) => after(call('btw-delete', { sessionId, cardId })),
    grantApproval: (id, offer) => after(call('grant-approval', { id, offer })),
    revokeGrant: id => after(call('grant-revoke', { id })),
    answerApproval: (id, choice) => after(call('approval-answer', { id, choice, client: 'web' })),
    computerSetEnabled: enabled => after(call('computer-set-enabled', { enabled })),
    computerSetLevel: (botId, level) => after(call('computer-set-level', { botId, level })),
    computerRevokeApp: (botId, appKey) => after(call('computer-revoke-app', { botId, appKey })),
    computerProviderRetry: () => after(call('computer-provider-retry', {})),
    computerSystemStatus: () => call('computer-system-status', {}),
    computerPermission: permission => call('computer-permission', { permission }),
    computerStop: (botId, all = false) => after(call('computer-stop', all ? { all: true } : { botId })),
    computerTakeover: botId => after(call('computer-takeover', { botId })),
    computerHandback: botId => after(call('computer-handback', { botId })),
    computerAllowForeground: botId => call('computer-allow-foreground', { botId }),
    computerAppAnswer: (id, answer) => call('computer-app-answer', { id, answer }),
    computerHoldAnswer: (botId, { callId, outcome } = {}) => after(call('computer-hold-answer', { botId, ...(callId !== undefined ? { callId } : {}), outcome })),
    computerShot: attachmentId => call('computer-shot', { attachmentId }),
    computerUserActive: idleSeconds => call('computer-user-active', { idleSeconds }),
    stopMemberWork: (roomId, botId) => after(call('stop-member-work', { roomId, botId })),
    stopRoomWork: roomId => after(call('stop-room-work', { roomId })),
    goalDraft: (roomId, text) => after(call('goal-draft', { roomId, text })),
    goalControl: (roomId, goalId, action, stopWork) => after(call('goal-control', { roomId, goalId, action, ...(stopWork ? { stopWork: true } : {}) })),
    // The goal island: `goalCompose` holds the room whose draft form is open,
    // `goalOpen` the room whose panel is open.
    composeGoal: roomId => ui.set(state => ({ ...state, goalCompose: roomId, goalOpen: roomId })),
    closeGoalCompose: () => ui.set(state => (state.goalCompose ? { ...state, goalCompose: null } : state)),
    toggleGoal: roomId => ui.set(state => ({ ...state, goalOpen: state.goalOpen === roomId ? null : roomId })),
    closeGoal: () => ui.set(state => (state.goalOpen ? { ...state, goalOpen: null } : state)),
    // Values go out in these requests and never come back in a response.
    secretSet: payload => after(call('secret-set', payload)),
    secretAllow: payload => after(call('secret-allow', payload)),
    vaultStatus: (signal, provider) => call('vault-status', provider === undefined ? undefined : { provider }, signal),
    vaultLogin: payload => after(call('vault-login', payload)),
    vaultSignout: payload => after(call('vault-signout', payload)),
    // Bitwarden setup (host/bitwarden-cloud.js): Vault on, bws fetched, the Secrets Manager provider on. No token.
    bitwardenSetup: signal => call('bitwarden-setup', {}, signal),
    // Automagik Alex sign-in (host/alex-login.js): the host runs the Automagik ID device login and answers
    // with the link, the user code and the state only. A pasted key goes out here and never comes back.
    alexLoginStatus: (attemptId, signal) => call('alex-login-status', attemptId === undefined ? {} : { attemptId }, signal),
    alexLoginStart: () => call('alex-login-start', {}),
    alexLoginCancel: attemptId => call('alex-login-cancel', attemptId === undefined ? {} : { attemptId }),
    alexLoginKey: apiKey => call('alex-login-key', { apiKey }),
    vaultUnlock: (password, connection, provider = 'bitwarden') => call('vault-unlock', { provider, password, connection }),
    vaultUnlockSaved: (provider, connection, credentialRevision) => call('vault-unlock', { provider, connection,
      ...(credentialRevision === undefined ? {} : { credentialRevision }) }),
    vaultLock: provider => provider === undefined ? call('vault-lock') : call('vault-lock', { provider }),
    vaultItems: (search, provider, project) => call('vault-items', { search, ...(provider === undefined ? {} : { provider }),
      ...(project === undefined ? {} : { project }) }),
    vaultTokenSet: (provider, token, connection, server, credentialRevision, store) => {
      const result = call('vault-token-set', { provider, token, connection, ...(server === undefined ? {} : { server }),
        ...(credentialRevision === undefined ? {} : { credentialRevision }), ...(store === undefined ? {} : { store }) })
      return store === undefined ? result : after(result)
    },
    vaultTokenClear: (provider, connection, credentialRevision) => call('vault-token-clear', { provider,
      ...(connection === undefined ? {} : { connection }), ...(credentialRevision === undefined ? {} : { credentialRevision }) }),
    secretSourceSet: mapping => after(call('secret-source-set', mapping)),
    secretCancel: requestId => after(call('secret-cancel', { requestId })),
    secretUpdate: (name, { scope, purpose, store } = {}) => after(call('secret-update', { name, scope, purpose, ...(store === undefined ? {} : { store }) })),
    secretDelete: (name, store) => after(call('secret-delete', { name, ...(store === undefined ? {} : { store }) })),
    async secretImport(payload) {
      // A refused import can reveal a name saved since the last roster read.
      const result = await after(call('secret-import', payload).then(value => ({ value }), error => ({ error })))
      if ('error' in result) throw result.error
      return result.value
    },
    secretImportUpdate: payload => after(call('secret-import-update', payload)),
    secretImportRemove: payload => after(call('secret-import-remove', payload)),
    secretSourceClear: name => after(call('secret-source-clear', { name })),
    connectorConnect: (id, payload = {}) => after(call('connector-connect', { id, ...payload })),
    connectorDisconnect: id => after(call('connector-disconnect', { id })),
    connectorRetry: id => after(call('connector-retry', { id })),
    connectorSignInCode: (id, input) => after(call('connector-sign-in-code', { id, input })),
    connectorCancel: id => after(call('connector-cancel', { id })),
    connectorClient: (id, clientId, clientSecret) => after(call('connector-client', { id, clientId, clientSecret })),
    connectorSet: (id, patch) => after(call('connector-set', { id, ...patch })),
    connectorAdd: spec => after(call('connector-add', spec)),
    connectorRemove: id => after(call('connector-remove', { id })),
    connectorImportScan: () => call('connector-import-scan', {}),
    connectorImport: items => after(call('connector-import', { items })),
    connectorRequestCancel: requestId => after(call('connector-request-cancel', { requestId })),
    mailAccountAdd: payload => after(call('mail-account-add', payload)),
    mailAccountRemove: id => after(call('mail-account-remove', { id })),
    mailRuleSet: payload => after(call('mail-rule-set', payload)),
    mailSendAnswer: (requestId, choice, extra = {}) => after(call('mail-send-answer', { requestId, choice, ...extra })),
    mailSignInCode: payload => after(call('mail-sign-in-code', payload)),
    skillLibrary: signal => call('skill-library', {}, signal),
    getSkill: (name, signal) => call('skill-library-get', { name }, signal),
    // The panel-scoped Check refreshes its own rows. Hand it the result before a team pull can delay delivery.
    saveSkill: (skill, signal) => signal ? saveSkill(skill, signal) : after(saveSkill(skill)),
    resumeSkillSaves,
    deleteSkill: name => {
      const acknowledgement = call('skill-library-delete', { name })
      void after(acknowledgement).catch(() => {})
      return acknowledgement
    },
    setBotSkill: (id, name, attached, mode) => after(call(attached ? 'bot-skill-add' : 'bot-skill-remove', { id, name, mode })),
    setBotSkillMode: (id, name, mode) => after(call('bot-skill-mode', { id, name, mode })),
    saveCapability: capability => after(call('capability-save', capability)),
    deleteCapability: name => after(call('capability-delete', { name })),
    approveCapability: name => after(call('capability-approve', { name })),
    setBotCapability: (botId, name, attached) => after(call('bot-capability', { botId, name, attached })),
    schedules: () => call('schedules'),
    scheduleCreate: task => call('schedule-create', task),
    scheduleDelete: (sessionId, id) => call('schedule-delete', { sessionId, id }),
    exchange: (a, b) => call('exchange', { a, b }).catch(() => []),
    exchangeText: (id, a, b) => call('exchange-text', { id, ...(a !== undefined && b !== undefined ? { a, b } : {}) }).catch(() => undefined),
    fileText: file => call('file-text', { file }).catch(() => undefined),
    roomProgress: roomId => call('room-progress', { roomId }).catch(() => []),
    groupRows: (roomId, from, to, anchor) => call('group-rows', { roomId, from, ...(to === undefined ? {} : { to }), ...(anchor === undefined ? {} : { anchor }) }).catch(() => null),
    earlier: (sessionId, cursor) => call('earlier', { sessionId, cursor: cursor ?? null }),
    // Hours come back in this browser's time zone, so days start at local midnight.
    usage: () => call('usage', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    // `summarize` starts a summary when the entries changed; `regenerate` always does.
    memoryView: (id, flags = {}) => call('memory-view', { ...memoryOf(id), ...flags }),
    memoryAsk: (id, text) => call('memory-ask', { ...memoryOf(id), text }),
    memoryLayer: (id, entry, always) => call('memory-layer', { ...memoryOf(id), topic: entry.topic, text: entry.text, always }),
    memoryMove: (id, entry, to) => call('memory-move', { ...memoryOf(id), scope: entry.scope, topic: entry.topic, text: entry.text, to }),
    memoryTidyUndo: (id, scope, batch) => call('memory-tidy-undo', { ...memoryOf(id), scope, batch }),
    memoryPin: (id, entry, pin) => call('memory-pin', { ...memoryOf(id), scope: entry.scope, topic: entry.topic, text: entry.text, pin }),
    memoryForget: (id, entry) => call('memory-forget', { ...memoryOf(id), scope: entry.scope, topic: entry.topic, text: entry.text }),
    memoryHistory: (id, before) => call('memory-history', { ...memoryOf(id), ...(before === undefined ? {} : { before }) }),
    memoryRestore: (id, rowId) => call('memory-restore', { ...memoryOf(id), id: rowId }),
    diagnostics: payload => call('diagnostics', payload),
    // Pets (pets.js): those on this computer, a page of codex-pets.net, and one put on a Bot.
    pets: () => call('pets'),
    petsBrowse: (query, page, sort) => call('pets-browse', { query, page, sort }),
    petUse: (botId, source, id) => after(call('pet-use', { botId, source, id })),
    agentAccess: () => call('agent-access'),
    agentTokenCreate: name => call('agent-token-create', { name }),
    agentTokenRevoke: id => call('agent-token-revoke', { id }),
    privacy: () => call('privacy'),
    privacySet: (share, on) => call('privacy-set', { share, on }),
    diagnosticsLog: () => call('diagnostics-log'),
    diagnosticsClear: () => call('diagnostics-clear'),
    diagnosticsPermissions: () => call('diagnostics-permissions'),
    repoStars: () => call('repo-stars'),
    checkSelfUpdate: body => call('self-update-check', body),
    selfUpdateResult: runId => call('self-update-check-result', { runId }),
    selfUpdateStatus: signal => call('self-update-status', undefined, signal),
    startSelfUpdate: body => call('self-update-start', body),
    serverUpdates: ({ updates, force: rollback }) => {
      const key = `${updates}:${rollback === true}`
      if (!updateBridges.has(key)) updateBridges.set(key, createServerUpdates({ call, updates, rollback, storage }))
      return updateBridges.get(key)
    },
    // A failed action away from any form (a menu, the palette) shows as a toast.
    reportError: (error, where = 'action') => {
      noteClientError(where, error)
      ui.set(state => ({ ...state, toast: { text: error?.message ?? String(error), token: Date.now() } }))
    },
    // A notice that is no failure (a refused paste of a sign-in code): a toast, not a diagnostic.
    showNotice: text => ui.set(state => ({ ...state, toast: { text, token: Date.now() } })),
    dismissToast: token => ui.set(state => (state.toast && (token === undefined || state.toast.token === token) ? { ...state, toast: null } : state)),
    noteTurnTime: (sessionId, turn, key, time) => {
      if (sessionId === undefined || !Number.isFinite(turn) || !Number.isFinite(time)) return
      turnClock.set((state) => {
        const turns = state[sessionId] ?? {}
        const entry = turns[turn] ?? {}
        const next = key === 'first' && entry.first !== undefined ? Math.min(entry.first, time) : time
        if (entry[key] === next) return state
        return { ...state, [sessionId]: { ...turns, [turn]: { ...entry, [key]: next } } }
      })
    },
    noteTurnPeer: (sessionId, turn, peerId) => {
      if (sessionId === undefined || !Number.isFinite(turn)) return
      turnClock.set((state) => {
        const turns = state[sessionId] ?? {}
        const entry = turns[turn] ?? {}
        if (entry.peer === peerId) return state
        return { ...state, [sessionId]: { ...turns, [turn]: { ...entry, peer: peerId } } }
      })
    },
    noteLive: (sessionId, id, entry) => {
      if (sessionId === undefined) return
      live.set((state) => {
        const own = state[sessionId] ?? {}
        const prev = own[id]
        if (entry === null ? prev === undefined : prev !== undefined && JSON.stringify({ ...prev, at: 0 }) === JSON.stringify({ ...entry, at: 0 })) return state
        const next = { ...own }
        if (entry === null) delete next[id]
        else next[id] = { ...entry, at: prev?.at ?? Date.now() }
        return { ...state, [sessionId]: next }
      })
    },
    noteCards: (sessionId, callIds, delta) => {
      if (sessionId !== undefined) cards.set(state => countCards(state, sessionId, callIds, delta))
    },
    noteHeldCard: (sessionId, kind, requestId, delta) => {
      if (sessionId !== undefined) heldCards.set(state => countCards(state, sessionId, [heldCardKey(kind, requestId)], delta))
    },
    clearLive: sessionId => live.set((state) => {
      if (!state[sessionId]) return state
      const next = { ...state }
      delete next[sessionId]
      return next
    }),
  }
}
