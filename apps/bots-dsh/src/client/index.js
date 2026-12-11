import { HERMES_REMOTE_CSS } from './hermes-remote.js'
import { RemoteComposerStrip, RemoteMoveOverlay } from './hermes-retirement.js'
import { HERMES_RETIREMENT_CSS } from './hermes-retirement-css.js'
import { createElement as h } from 'react'
import { SKILLS_PANEL, SkillsScreen } from './skills-screen.js'
import { SessionFileApproval, selectSessionFileApproval } from './session-file-approval.js'
import { call } from './api.js'
import { bootView, checkViewer, isRetired, mountedViewer, onRetire, requestViewer, revalidateViewerOnRefusal, startViewer } from './viewer.js'
import { OmniMark, installFavicon } from './logo.js'
import * as icons from './icons.js'
import { setCanvasRenderer } from './canvas-slot.js'
import {
  badges, botChannels, botChildren, botSettings, chatSuggestions, composerPacks, headerButtons,
  mountShellInstallers, nav, officialInstall, onShell, registerComposerPack, sidebarTools,
  toolCards,
} from './extend.js'
import { BUILTIN_PACKS, packCellSync, stepsAside } from './composer-packs.js'
import { COMPOSER_PACK_CSS, packModelCell } from './composer-pack-cells.js'
import { agentRowSessions, TASK_CSS } from './task-card.js'
import { LIVE_CSS, LiveTab } from './live-rail.js'
import { advancedBot, installLiveTab, installSimpleControls, sidebarActions } from './native-sidebar.js'
import { LAMP_CSS } from './lamp.js'
import { isHex, inkText, paintCss } from './inks.js'
import { CHARACTERS, DEFAULT_MASK, MAIN_LOOK, SHAPES, markupCache, maskOf } from './characters.js'
import { createSource, EMPTY_ROSTER, indexRoster, isAgentSession } from './sources.js'
import { clientRoles, ownRole, roleContributions, roleContributionVisible, teamActions } from './team-actions.js'
import { createDraftSweep, liveSessionIds, unarchivedSessionIds } from './draft-sweep.js'
import { themeCss, shellTokens, registry, registerShape, registerTheme, allThemes, layoutOf, widthOf, flatWidthOf } from './themes.js'
import { markConversation } from './stage.js'
import { MENTION_ORIGIN, currentPart, relativeShort } from './text.js'
import { SHELL_CSS, CONVERSATION_CSS, installStyles, installCompiledStyles } from './styles.js'
import { BotMark, lookOf } from './mark.js'
import { TeamSidebar, ChannelsMoved, YouAvatar, AccountLauncher, FooterAccount, RailToggle, BrandMark, BrandName, BotReturn, SIDEBAR_CSS, RETURN_CSS, holdShellShortcuts, openHarnessOnboarding, openHarnessSettings } from './sidebar.js'
import { frameLayout } from './frame-layout.js'
import { HeaderPill, NativeBotHeader, NativeControlsNote } from './header.js'
import { AdvancedStats } from './advanced-stats.js'
import { ComposerPermission, ComposerPlus, ComposerVoice, menuIcons } from './composer.js'
import { CHATS_SOURCE, atSources } from './at-menu.js'
import { BtwDock, BtwTurnTail } from './btw.js'
import { SIDE_CSS, sideSource } from './side-chat.js'
import { SEAT_CHAT_CSS, SEAT_CHAT_PANEL, SeatChatPanel, seatChatView, seatNavigation, useSeatRoster } from './seat-chat.js'
import { VOICE_BUNDLE, closingReplyText, requestPreparation } from './speech.js'
import { sameVersion } from './dsh-offer.js'
import { QuestionCard, QuestionDock } from './questions.js'
import { DesktopUpdate, DESKTOP_UPDATE_CSS } from './desktop-update.js'
import { WORK_CODE_SWITCH_CSS } from './work-code-switch.js'
import { CODE_PANEL, CodeMainPanel, clearSeatOrigin, codePanelNavigation, installCodeSide } from './code-side.js'
import { CodeStartMenu, CodeStartStatus } from './code-start-menu.js'
import { LEFT_BAR_CSS } from './left-bar-css.js'
import { installBarWidth } from './left-bar-width.js'
import { PRIVACY_CSS } from './privacy.js'
import { AGENT_ACCESS_CSS } from './agent-access.js'
import { PET_CSS } from './pet.js'
import { TITLE_HEADER_CSS } from './title-header.js'
import { SHEET_CSS } from './sheet.js'
import { CHARACTER_SELECT_CSS } from './character-select.js'
import { VOICE_SETTINGS_CSS } from './voice-settings.js'
import { IMAGE_CELL_CSS } from './image-cell.js'
import { ChildApprovalDock, TeamApproval, TEAM_APPROVAL_CSS, isTeamApproval } from './team-approval.js'
import { AnsweredReply, WidgetDock, WIDGET_CSS } from './widget-cell.js'
import { HandoffDock, HANDOFF_CSS } from './handoff-card.js'
import { AppAccessDock, ComputerHandoffDock, ComputerIndicator, COMPUTER_CSS } from './computer.js'
import { headerNavigation, installHeaderNavigation } from './header-navigation.js'
import { AssistantCell, GuardOffLine, TriggerCell, TurnProcessCell, Nothing, CellEmpty, registerSkillActivity, SkillActivityCell, SkillNoticeCell, TurnTailCell, OrderedToolCell, registerToolActivity, ToolActivityCell, roomOpeningTurn, useRoomOpeningTurn, watchRoomOpeningBinding, withoutOpeningTurn } from './cells.js'
import { installOnboardingGate } from './onboarding-gate.js'
import { TOOL_ACTIVITY } from '../shared/tool-activity.js'
import { SKILL_ACTIVITY } from '../shared/skill-activity.js'
import { FailureCell, TURN_ERROR_CSS } from './turn-error.js'
import { Overlays } from './overlays.js'
import { SETTINGS_CARD_CSS, setSettingsPages } from './settings-card.js'
import { PAGE_ICONS, PageBoundary, SettingsPage } from './settings.js'
import { BotBrowserBody, installBotBrowserTab } from './bot-browser-tab.js'
import { createBotBrowsers, serveBrowserReads } from './bot-browsers.js'
import { BROWSER_CSS } from './browser-pane.js'
import { SECRET_CSS, SecretDock } from './secret-card.js'
import { BITWARDEN_CARD_CSS } from './bitwarden-card.js'
import { ALEX_CARD_CSS } from './alex-card.js'
import { PermissionChoiceDock } from './permission-card.js'
import { MODEL_CSS, ModelChoiceDock, ModelChoiceTail, ModelLineTail, DeepSeekSignIn } from './model-menu.js'
import { MODEL_SWITCH_CSS, ModelSwitchNotice } from './model-switch.js'
import { announceCarried, CLI_LOGIN_CSS, CliLoginConversation, installCliLoginBridge, installKnownStateGuard } from './cli-login.js'
import { showSignInCodeNotice } from './cli-login-guard.js'
import { createCliLogin } from './cli-login-state.js'
import { cliLoginBotOf } from './cli-login-model.js'
import { installLoginCommand } from './login-command.js'
import { installNewPartCommand } from './new-part-command.js'
import { disposeBakedPets } from './pet-bake.js'
import { ConnectorDock, MailDock, CONNECTOR_CSS } from './connectors.js'
import { CONNECTORS_PAGE_CSS } from './connectors-page.js'
import { LearningDock, LearningTurnTail, LEARNING_CSS } from './learning-card.js'
import {
  BackfillCard, CANCEL_BACKFILL, CoverageRow, GENUI_CSS, PersonCard, ProgressRow, ProgressRows,
  READING_NOTE, START_BACKFILL, cancelBackfill, loadReadingNote, genuiRows, revisionOf, startBackfill,
} from './genui.js'
import {
  backfillDay, backfillRange, backfillSummaryText, backfillView, canCancel, coverageLine,
  coverageOf, countText, parseReadingNote, percentOf, personView, proposalView, rowView, runView,
  shortDate, spanOf, stateId, stateWord,
} from './genui-model.js'
import { BOT_SETTINGS_CSS } from './bot-settings.js'
import { AVATAR_LIBRARY_CSS } from './avatar-library.js'
import { GROUP_SETTINGS_CSS } from './group-settings.js'
import { FOLDER_CSS } from './folder-menu.js'
import { USAGE_CSS } from './usage-page.js'
import { SCHEDULE_CSS } from './schedules.js'
import { STORAGE, migrateStorage } from './storage.js'
import { armUpdateReopen, endUpdateReopen, ensureBotHome as goToBotHome, watchChatReopen } from './reopen.js'
import { noteLeft, setUnread, sharedMap, toggleReaction } from './shared-map.js'
import { freePriority, groupsFor, readMode, surfaceGroups, writeMode } from './surface.js'
import { addStrings, dateLocale, hostText, installLocale, language, t } from './i18n.js'
import { allowPlace } from './places.js'
import { noteClientError, quietly } from './diagnostics.js'
import { steerQueued } from './enter-steer.js'
import { RIGHTBAR_ATTRIBUTES, columnOpened, createSwitchWindow, drawerOpened, rightColumnOpen } from './right-panel.js'
import { ErrorToast, FEEDBACK_CSS } from './feedback.js'
import { ABOUT_CSS } from './about.js'
import { MEMBER_CSS, MemberDock } from './member-status.js'
import { SUGGEST_CSS, SuggestionDock } from './suggestions.js'
import { GOAL_CSS } from './goal.js'
import { USER_MESSAGE_CSS, UserMessageCell, canDrawUserMessages } from './user-message.js'
import { QueueDock, QUEUE_CSS } from './queue-dock.js'
import { noticeApprovals } from './approval-notices.js'
import { listedOpener } from './open-listed.js'
import { agentSessionToReuse, singleFlight } from './agent-new.js'
import { ReadScopeControl } from './read-scope.js'
import { installSelfUpdate } from './self-update.js'
import { installPeopleCard } from './bot-settings.js'
import * as gatedShared from './gated-shared.js'
import { MIGRATION_NOTICE_CSS, MigrationNotices, migrationFace } from './migration-notice.js'
import { DesktopAccount, DESKTOP_ACCOUNT_CSS } from './desktop-account.js'

export const inject = ['sessions', 'uiWorkspace', 'uiConversation', 'slots', 'theme', 'layout']
// What a state answer carries that is not roster data, or is kept apart from it.
const LIVE_OWN = new Set(['revision', 'unchanged', 'activity', 'work', 'memoryNews', 'memoryReviews', 'liveKey', 'computerLive'])

// rc.2 wraps its turn navigation immediately before the transcript's scroll
// container. Use the flow anchor and virtual row index, which survive locale and CSS builds.
const ROOM_RAIL = 'div:has(+ div > div > [data-chat-flow]) > nav'
const ROOM_OPENING_RAIL_CSS = `
html[data-bot-opening="rail"] ${ROOM_RAIL},
html[data-bot-opening="first"] ${ROOM_RAIL} button[data-index="0"] { display: none !important }
`

function installRoomOpeningRail({ roster, sessions, mainView, openingSessions = { list: sessions } }) {
  const root = document.documentElement
  const sync = () => {
    const id = mainView()
    if (roomOpeningTurn(roster.getSnapshot().roomsById?.[id], id, openingSessions) !== undefined) {
      const list = sessions.getSnapshot()
      const outline = list.projectionsBySession?.[id]?.values?.turnOutline ?? list.byId[id]?.projectionValues?.turnOutline
      if (Array.isArray(outline) && outline.length >= 2) {
        root.setAttribute('data-bot-opening', outline.length === 2 ? 'rail' : 'first')
        return
      }
    }
    root.removeAttribute('data-bot-opening')
  }
  const style = installStyles(ROOM_OPENING_RAIL_CSS, 'room-opening-rail')
  const offRoster = roster.subscribe(sync)
  const offSessions = watchRoomOpeningBinding(openingSessions, mainView, sync)
  return () => { offSessions(); offRoster(); root.removeAttribute('data-bot-opening'); style.remove() }
}

const RoomTurnProcess = withoutOpeningTurn(TurnProcessCell, ({ node }) => node?.location?.turn?.turn ?? node?.data?.turn)
const RoomTurnTail = withoutOpeningTurn(TurnTailCell, ({ turn }) => turn.turn)

function OpeningAwareHeader(props) {
  const { sessionId: id, useSessions, useTurnClock } = props
  const opened = useRoomOpeningTurn(props)
  // The header uses the same outline for its first visible time as TriggerCell.
  // Keep the projection unchanged everywhere else, including DSH's own rail.
  const useVisibleSessions = select => useSessions(list => {
    if (opened === undefined) return select(list)
    const projection = list.projectionsBySession?.[id]
    const summary = list.byId[id]
    const visible = outline => outline.filter(entry => entry.turn !== opened)
    if (Array.isArray(projection?.values?.turnOutline)) {
      const values = { ...projection.values, turnOutline: visible(projection.values.turnOutline) }
      return select({ ...list, projectionsBySession: { ...list.projectionsBySession, [id]: { ...projection, values } } })
    }
    if (Array.isArray(summary?.projectionValues?.turnOutline)) {
      const projectionValues = { ...summary.projectionValues, turnOutline: visible(summary.projectionValues.turnOutline) }
      return select({ ...list, byId: { ...list.byId, [id]: { ...summary, projectionValues } } })
    }
    return select(list)
  })
  const useVisibleClock = select => useTurnClock(state => {
    if (opened === undefined || state[id]?.[opened] === undefined) return select(state)
    const { [opened]: _opening, ...turns } = state[id]
    return select({ ...state, [id]: turns })
  })
  return h(HeaderPill, { ...props, useSessions: useVisibleSessions, useTurnClock: useVisibleClock })
}

// What other Omni plugins build on (the channels and canvas plugins, which require this
// bundle through `dsh.client.external`). They share this module instance: one interface
// dictionary, one roster, and the registries of extend.js.
let currentFace = null
const roleToolCards = Object.freeze({
  ...toolCards,
  register: (names, render, options) => toolCards.register(names, typeof render === 'function' ? props => {
    const bot = ownRole(props.roster?.byId, props.sessionId)
    return roleContributionVisible('toolCards', props.tool, bot, props.roster) ? render(props) : null
  } : render, options),
})
// Transcript cells already subscribe to the tool card source. Role contributions can
// arrive or dispose independently of an outlet's renderer.
roleContributions.source.subscribe(() => toolCards.source.set(cards => [...cards]))
export const omni = Object.freeze({
  // The host's POST /api/omni-ui, which their own host halves extend.
  call,
  // Copy in this plugin's namespace; addStrings brings a plugin's Chinese copy.
  t, addStrings, hostText, language, dateLocale,
  // The Bot surface: what runs while it is up, and what draws in its places.
  onShell, toolCards: roleToolCards, nav, badges, botChildren, botChannels, headerButtons, sidebarTools,
  botSettings, officialInstall, chatSuggestions, registerComposerPack, setCanvasRenderer, roles: clientRoles,
  // Parts of the Bot surface a plugin's own views are drawn with.
  ui: Object.freeze({ icons, OmniMark, BotMark, MAIN_LOOK, CHARACTERS, relativeShort, createSource }),
  // The shared gen-UI kit (#1326): live rows and the person card, drawn inside a plugin's
  // own tool card. `rows(roster, batchId)` reads the host's slice; the model is the same
  // words and number formats the kit's cards use, for a card of a plugin's own shape.
  genui: Object.freeze({
    PersonCard, ProgressRow, ProgressRows, CoverageRow, BackfillCard,
    rows: genuiRows, revisionOf, loadReadingNote, READING_NOTE,
    // The backfill card's actions (#1326 K2): one approval, and one job's stop.
    startBackfill, cancelBackfill, START_BACKFILL, CANCEL_BACKFILL, backfillView,
    model: Object.freeze({
      backfillDay, backfillRange, backfillSummaryText, backfillView, canCancel, coverageLine,
      coverageOf, countText, parseReadingNote, percentOf, personView, proposalView, rowView,
      runView, shortDate, spanOf, stateId, stateWord,
    }),
  }),
  // The roster and actions of the running surface, or null before it runs.
  face: () => currentFace?.() ?? null,
})

// DSH's own settings pages (its ui-settings plugins), which Harness settings already lists.
const DSH_SETTINGS = new Set(['general', 'account', 'models', 'agent-presets', 'plugins'])

export function apply(ctx) {
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const viewport = document.querySelector('meta[name="viewport"]')
    if (viewport) {
      const content = viewport.content.trim()
      const fit = /(^|[,;])\s*viewport-fit\s*=\s*[^,;]*/i
      if (!/(^|[,;])\s*viewport-fit\s*=\s*cover\s*(?=[,;]|$)/i.test(content)) {
        viewport.content = fit.test(content)
          ? content.replace(fit, (_, separator) => separator ? `${separator} viewport-fit=cover` : 'viewport-fit=cover')
          : [content.replace(/[,;]\s*$/, ''), 'viewport-fit=cover'].filter(Boolean).join(', ')
      }
    }
  }
  const boot = bootView()
  if (boot === undefined) return applyOwner(ctx)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'ds-bot: gated viewer')
  ctx.effect(() => installLocale(ctx.get('locale')), 'ds-bot: interface copy (gated)')
  let gated
  const prepare = async () => {
    const chunk = await globalThis.__dshChunk('./client.gated.js')
    gated = chunk.initialize(gatedShared)
  }
  const clearNativeDrafts = () => {
    for (const id of Object.keys(ctx.sessions.list.getSnapshot?.()?.byId ?? {})) {
      try { ctx.sessions.binding?.(id)?.props?.inputActions?.setDraft?.('') } catch { /* Storage may be unavailable. */ }
    }
  }
  startViewer(boot, lifetime.signal, prepare, clearNativeDrafts).then(viewer => {
    if (lifetime.signal.aborted || (ctx.fiber && ctx.fiber.state !== 2) || isRetired()) return
    const surface = ctx.inject([], scope => {
      if (viewer.role === 'member' || viewer.role === 'guest') gated.applyMember(scope)
      else {
        scope.effect(() => installPeopleCard(gated.PeopleCard), 'ds-bot: gated People card')
        applyOwner(scope, { gated: true })
      }
    })
    ctx.effect(() => onRetire(() => { void Promise.resolve().then(() => surface.dispose()) }), 'ds-bot: retire gated surface')
  }, () => {})
}

function applyOwner(ctx, { gated = false } = {}) {
  // ACP replaces its synthetic tool-call announcement with an empty developer
  // message. Claim it before Chat projects it as context, including plain tasks and Advanced Bots.
  ctx.uiConversation?.events?.register?.({
    kind: 'omni-acp-tool-marker',
    target: 'chat',
    match: {
      'developer/message': ({ data, seq }) => {
        const message = data?.message
        return message?.source?.kind === 'acp-bridge' && Array.isArray(message.content) && message.content.length === 0
          ? { id: String(seq), role: 'start', exclusive: true }
          : null
      },
    },
    start: () => null,
    update: ({ state }) => state,
    buildViewNode: () => null,
  })
  if (!gated) ctx.effect(() => installLocale(ctx.get('locale')), 'ds-bot: interface copy')
  // A Bot's own browser hold, from the team view, where no browser bridge reports holds.
  const hostHolds = createSource({})
  migrateStorage()
  // The window's cached prefs stand in until the first pull answers: a saved
  // `enterToSend: false` then already holds, instead of Enter sending meanwhile.
  const PREFS_KEY = STORAGE.prefs
  let savedPrefs = {}
  try { savedPrefs = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') ?? {} } catch { savedPrefs = {} }
  const roster = createSource({ ...EMPTY_ROSTER, prefs: savedPrefs })
  const unreadStore = sharedMap(STORAGE.unread)
  const reactionStore = sharedMap(STORAGE.reactions)
  // When each conversation was last left; a visit compares new turns against it.
  const seenStore = sharedMap(STORAGE.seen)
  let seenAt = seenStore.read()
  // `details` is the panel's subject (a Session id); `view` picks details or the
  // subject Bot's browser inside it.
  const emptyUi = { details: null, view: 'details', renaming: false, tab: null, side: null, newChat: null, exchange: null, menu: null, voice: null, palette: null, quote: null, settings: null, hermesMove: null, memory: null, toast: null, signIn: null, renameAgent: null, unread: {}, reactions: {}, visits: {}, panelYield: false, bootFailed: false, goalCompose: null, goalOpen: null }
  const ui = createSource({ ...emptyUi, unread: unreadStore.read(), reactions: reactionStore.read() })
  // The window's width, which the Bot panel's fit rule reads (frame-layout.js). The team's bar
  // sits in the shell's own sidebar, which keeps its own track: no column of ours takes room.
  const frame = createSource({ viewport: typeof window === 'undefined' ? 0 : window.innerWidth })
  // Bot mode paints the whole team surface; Agent mode withdraws every slot and
  // style so the shell's own interface returns. `plain` stays false until a Bot-mode
  // view hosts a plain session, which drops only the conversation replacements.
  const surface = createSource({ mode: readMode(), plain: false })
  // DSH Agent Session ids from the last pull, so a reload already knows the main
  // view is a plain Session before the team answers.
  let agentSessionCache = new Set()
  try { agentSessionCache = new Set(JSON.parse(localStorage.getItem(STORAGE.agentSessions) ?? '[]')) } catch { agentSessionCache = new Set() }
  // Sessions adopted on this window (workspace pick, fork) but not yet in the roster.
  const pendingAdopt = new Map()
  // Bot ownership is distinct from standalone Agent ownership and native rendering.
  const pendingBot = new Map()
  const adoption = createSource(0)
  const hasPendingAdoption = id => pendingBot.has(id) || pendingAdopt.has(id)
  const adoptionChanged = () => adoption.set(revision => revision + 1)
  const clearAdoption = (pending, id, operation) => {
    if (pending.get(id) !== operation) return
    pending.delete(id)
    adoptionChanged()
  }
  const reconcileAdoptions = (listed, snapshot) => {
    for (const [id, operation] of pendingAdopt) {
      if (snapshot?.agentOf[id] !== undefined || listed[id] === undefined) clearAdoption(pendingAdopt, id, operation)
    }
    for (const [id, operation] of pendingBot) {
      if (operation.awaitingRoster && (snapshot?.byId[id] !== undefined || listed[id] === undefined)) {
        clearAdoption(pendingBot, id, operation)
      }
    }
  }
  let nativeDestination
  // A create can finish before the DSH list publishes its Session (#1225).
  const pendingAgentSession = new Map()
  const agentNewInFlight = new Map()
  const isAgentSessionId = id => isAgentSession(roster.getSnapshot(), agentSessionCache, id) || pendingAdopt.has(id) || pendingBot.has(id) || (id !== undefined && id === nativeDestination)
  const agentOfSession = id => roster.getSnapshot().agentOf[id] ?? pendingAdopt.get(id)?.agentId
  // The workspace a Session lives in, for follow-up creates and switch detection.
  const workspaces = ctx.get('workspaces')
  const workspaceOf = (sessionId) => {
    const items = workspaces?.list?.getSnapshot()?.items ?? []
    return items.find(item => item.sessionIds?.includes(sessionId))?.workspaceId
  }
  // A navigation this plugin started: the surface effect trusts the id it lands on.
  let expected = null
  let navigationRevision = 0
  // The last Session opened through actions.openSession (a plugin's included): it stays on
  // screen while blank, where a blank DSH Session would land on the Main Bot.
  let chosen = null
  const setPlain = (plain) => surface.set(state => (state.plain === plain ? state : { ...state, plain }))
  // A DSH Agent Session shows the plain conversation: the Bot details and browser
  // panels would follow it and report it is not on the team, so they close.
  const dropPanels = () => ui.set(state => (state.details || state.renaming ? { ...state, details: null, view: 'details', renaming: false, tab: null } : state))
  // A Bot's chat spans several parts, so when it was last left is kept per Bot.
  const seenKey = id => roster.getSnapshot().byId?.[id]?.id ?? roster.getSnapshot().roomsById?.[id]?.id ?? id
  const leaveVisits = (ids) => {
    seenAt = seenStore.update(seen => noteLeft(seen, ids.map(seenKey), Date.now()), seenAt)
  }
  ctx.effect(() => {
    const onPageHide = () => leaveVisits(Object.keys(ui.getSnapshot().visits ?? {}))
    window.addEventListener('pagehide', onPageHide)
    return () => window.removeEventListener('pagehide', onPageHide)
  }, 'ds-bot: remember visits on page hide')
  // Unread marks, reactions and visits are shared by every window; one saved elsewhere
  // shows here at once. A `null` key is a cleared storage.
  ctx.effect(() => {
    const onStorage = (event) => {
      if (event.storageArea !== localStorage) return
      if (event.key === null || event.key === unreadStore.key) ui.set(state => ({ ...state, unread: unreadStore.read(state.unread) }))
      if (event.key === null || event.key === reactionStore.key) ui.set(state => ({ ...state, reactions: reactionStore.read(state.reactions) }))
      if (event.key === null || event.key === seenStore.key) seenAt = seenStore.read(seenAt)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, 'ds-bot: follow other windows')
  const activity = createSource({})
  // Per Bot, the turn it runs and its tool; and the approvals waiting for the user.
  const work = createSource({ bots: {}, approvals: [] })
  let workKey = ''
  // The version of the live fields this window last got; while it still names the
  // host's answer, the poll leaves those fields out.
  let liveKey
  // Per Session, what its transcript has in flight (running tools, a streaming reply).
  const live = createSource({})
  // Computer use: leases, per-Bot control, pending app cards and holds.
  const computer = createSource({})
  let computerKey = '{}'
  // Per Session, the ask_user and request_secret calls its transcript draws; the
  // docks carry the cards of the other calls.
  const cards = createSource({})
  // Edited dock cards keep their component when history arrives. This source
  // holds only request identities and counts, never drafts or secret values.
  const heldCards = createSource({})
  // Per Session, the first visible time and the end time of each turn the transcript
  // has rendered; time separators compare one turn's end with the next turn's start.
  const turnClock = createSource({})
  let activityKey = '{}'
  // Per Bot, its latest memory change, and `seen`: when this window first saw it, or 0
  // for a change made before the window opened, which is no news.
  const memoryNews = createSource({})
  let memoryNewsKey
  const noteMemoryNews = (next) => {
    const key = JSON.stringify(next)
    if (key === memoryNewsKey) return
    const opening = memoryNewsKey === undefined
    memoryNewsKey = key
    memoryNews.set(state => Object.fromEntries(Object.entries(next).map(([id, entry]) => [id,
      state[id]?.at === entry.at ? state[id] : { ...entry, seen: opening ? 0 : Date.now() }])))
  }
  const writeUnread = (id, value) => {
    const unread = unreadStore.update(marks => setUnread(marks, id, value), ui.getSnapshot().unread)
    ui.set(state => (JSON.stringify(state.unread) === JSON.stringify(unread) ? state : { ...state, unread }))
  }
  const refreshed = new Set()
  // Pulls can overlap (the poll and a navigation); an older answer never wins.
  let pulls = 0
  let applied = 0
  // Deleted Sessions' composer state, removed as the host lists them (draft-sweep.js).
  const drafts = createDraftSweep({ call, openSession: () => mainView(), unarchived: () => unarchivedSessionIds(ctx.sessions.list.getSnapshot(), workspaces?.list?.getSnapshot()) })
  const pull = async () => {
    const order = ++pulls
    const known = roster.getSnapshot()
    const value = await call('state', { since: known.revision, models: known.modelsKey ?? '', live: liveKey, locale: language(), allowPlace: allowPlace() })
    if (order < applied || (gated && isRetired())) return
    applied = order
    if (!value.unchanged) drafts.note(value.draftSweep, liveSessionIds(value))
    if (value.liveKey !== undefined) liveKey = value.liveKey
    if (value.activity !== undefined) {
      const nextActivity = JSON.stringify(value.activity)
      if (nextActivity !== activityKey) { activityKey = nextActivity; activity.set(value.activity) }
    }
    if (value.work !== undefined) {
      const nextWork = JSON.stringify(value.work)
      if (nextWork !== workKey) { workKey = nextWork; work.set(value.work) }
    }
    if (value.computerLive !== undefined) {
      const nextComputer = JSON.stringify(value.computerLive)
      if (nextComputer !== computerKey) { computerKey = nextComputer; computer.set(value.computerLive) }
    }
    if (value.memoryNews !== undefined) noteMemoryNews(value.memoryNews)
    const current = roster.getSnapshot()
    // Connector and capability states change without a new revision, and so does what
    // other Omni plugins add to every answer (the host's extend.js), such as the events
    // Omni listens to: an unchanged answer carries only those.
    const live = {}
    if (value.remoteHermes !== undefined && value.remoteHermes.shown !== current.remoteHermes?.shown) live.remoteHermes = value.remoteHermes
    if (value.connectors !== undefined && JSON.stringify(value.connectors) !== JSON.stringify(current.connectors ?? [])) live.connectors = value.connectors
    if (value.secretSources !== undefined && JSON.stringify(value.secretSources) !== JSON.stringify(current.secretSources)) live.secretSources = value.secretSources
    if (value.secretSourcesPresent !== undefined && value.secretSourcesPresent !== current.secretSourcesPresent) live.secretSourcesPresent = value.secretSourcesPresent
    // The web self-update holds new work while it runs (the host's self-update-hold.js); the composer says so.
    if (value.updateHold !== undefined && value.updateHold !== (current.updateHold === true)) live.updateHold = value.updateHold
    if (value.capabilityStatuses !== undefined && JSON.stringify(value.capabilityStatuses) !== JSON.stringify(current.capabilityStatuses ?? {})) live.capabilityStatuses = value.capabilityStatuses
    if (value.learning !== undefined && JSON.stringify(value.learning) !== JSON.stringify(current.learning ?? {})) live.learning = value.learning
    if (value.learningSettled !== undefined && JSON.stringify(value.learningSettled) !== JSON.stringify(current.learningSettled ?? {})) live.learningSettled = value.learningSettled
    if (value.imVia !== undefined && JSON.stringify(value.imVia) !== JSON.stringify(current.imVia ?? {})) live.imVia = value.imVia
    if (value.unchanged) {
      for (const [key, next] of Object.entries(value)) {
        if (!LIVE_OWN.has(key) && !(key in live) && JSON.stringify(next) !== JSON.stringify(current[key])) live[key] = next
      }
    }
    if (value.btwCards !== undefined && JSON.stringify(value.btwCards) !== JSON.stringify(current.btwCards ?? {})) live.btwCards = value.btwCards
    if (value.sideChats !== undefined && JSON.stringify(value.sideChats) !== JSON.stringify(current.sideChats ?? {})) live.sideChats = value.sideChats
    if (value.browserHolds !== undefined && JSON.stringify(value.browserHolds) !== JSON.stringify(hostHolds.getSnapshot())) hostHolds.set(value.browserHolds)
    if (Object.keys(live).length > 0 && current.ready) roster.set({ ...current, ...live })
    if (value.unchanged || (value.revision === current.revision && value.modelsKey === current.modelsKey)) {
      void drafts.run()
      return
    }
    // On a browser with no visit record yet, everything already there counts as seen.
    if (Object.keys(seenAt).length === 0) leaveVisits([...value.bots, ...value.rooms].map(entry => entry.id))
    const nextRoster = indexRoster(value)
    roster.set(nextRoster)
    void drafts.run()
    try {
      const ids = (value.agents ?? []).flatMap(agent => agent.sessions ?? [])
      localStorage.setItem(STORAGE.agentSessions, JSON.stringify(ids))
      agentSessionCache = new Set(ids)
    } catch { /* storage unavailable */ }
    // Adopted ids are known by the roster now; ones gone from the list were archived.
    const listed = ctx.sessions.list.getSnapshot().byId ?? {}
    reconcileAdoptions(listed, nextRoster)
    for (const [agentId, sessionId] of pendingAgentSession) {
      if (listed[sessionId] !== undefined || roster.getSnapshot().agentOf[sessionId] !== agentId) pendingAgentSession.delete(agentId)
    }
    for (const id of [...value.bots.map(currentPart), ...value.rooms.map(room => room.sessionId ?? room.id)]) {
      if (refreshed.has(id)) continue
      refreshed.add(id)
      void Promise.resolve(ctx.sessions.refreshProjections?.(id)).catch(quietly('refresh projections'))
    }
  }

  let selfUpdate
  const selfUpdateStatusSource = createSource(null)
  if (gated) ctx.effect(() => onRetire(() => {
    currentFace = null
    for (const [source, empty] of [[roster, EMPTY_ROSTER], [ui, emptyUi], [work, { bots: {}, approvals: [] }],
      ...[hostHolds, activity, live, computer, cards, heldCards, turnClock, memoryNews].map(source => [source, {}])]) {
      try { source.set(empty) } catch { /* Continue even if a subscriber is being removed. */ }
    }
    seenAt = savedPrefs = {}
    agentSessionCache.clear()
    for (const map of [pendingAdopt, pendingBot, pendingAgentSession, agentNewInFlight]) map.clear()
    adoptionChanged()
  }), 'ds-bot: clear owner state on retirement')

  ctx.effect(() => {
    let stopped = false
    let running = false
    let timer
    let misses = 0
    const loop = async () => {
      clearTimeout(timer)
      if (running || stopped) return
      running = true
      void selfUpdate?.refresh()
      try {
        await pull()
        misses = 0
        // A late-arriving API clears the failure the misses reported.
        ui.set(state => (state.bootFailed ? { ...state, bootFailed: false } : state))
      } catch (error) {
        if (!stopped) {
          console.warn('[ds-bot] state', error)
          // Only a missing Bot API counts toward a failed start: while the
          // host plugin stays unmounted the route answers 404. A network miss
          // is the host reconnecting, not a start-up failure (#516).
          if (error?.code === 'HTTP_404') {
            misses += 1
            if (misses >= 10 && !roster.getSnapshot().ready) ui.set(state => (state.bootFailed ? state : { ...state, bootFailed: true }))
          }
        }
      } finally { running = false }
      if (!stopped) timer = setTimeout(loop, document.hidden ? 10000 : 1500)
    }
    const wake = () => { if (!document.hidden) void loop() }
    document.addEventListener('visibilitychange', wake)
    void loop()
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', wake) }
  }, 'ds-bot: roster poll')

  // Plugin updates: each window asks the host on open, retries early misses, then
  // checks hourly and every two seconds while installing.
  const update = createSource({ available: false, phase: 'idle' })
  const takeUpdateReply = value => update.set(previous => ({ ...value, app: previous.app, hostAnswered: true }))
  let wakeUpdate = () => {}
  ctx.effect(() => {
    let stopped = false
    let timer
    const firstReplyBackoff = [5000, 15_000, 30_000]
    let request = 0
    const loop = async () => {
      clearTimeout(timer)
      if (stopped) return
      const current = ++request
      const value = await call('update-check', { fresh: false }).catch(() => null)
      if (stopped || current !== request) return
      if (value) takeUpdateReply(value)
      const retry = update.getSnapshot().hostAnswered ? undefined : firstReplyBackoff.shift()
      const installing = value?.phase === 'installing' || value?.dsh?.phase === 'installing'
      timer = setTimeout(loop, installing ? 2000 : retry ?? 60 * 60_000)
    }
    wakeUpdate = loop
    void loop()
    return () => { stopped = true; clearTimeout(timer); wakeUpdate = () => {} }
  }, 'ds-bot: update check')

  // A packaged DSH updates through its own updater; what that updater found is
  // kept beside the host's answer so the card can match it to the verified DSH.
  const appUpdates = window.dshDesktop?.protocolVersion === 1 ? window.dshDesktop.updates ?? null : null
  if (appUpdates?.status && appUpdates.subscribe) {
    ctx.effect(() => {
      let stopped = false
      const take = (app) => { if (!stopped && app) update.set(previous => ({ ...previous, app })) }
      void appUpdates.status().then(take, () => {})
      const unsubscribe = appUpdates.subscribe(take)
      return () => { stopped = true; unsubscribe?.() }
    }, 'ds-bot: app update status')
  }

  // Bot browsers need a webview bridge: DSH Desktop's, or a desktop app's of the same shape
  // (`views`: the Automagik app's, whose views are the Bot's own browser). The host turns the
  // panel on there (`browser` in the state).
  const bridge = (window.dshDesktop?.protocolVersion === 1 ? window.dshDesktop.browser : globalThis.dsBotApp?.browser) ?? null
  const browsers = bridge ? createBotBrowsers({ bridge, createSource, savedTabs: () => roster.getSnapshot().browserTabs }) : null
  const holdView = bridge?.views ? (botId, held) => bridge.views.hold(botId, held) : undefined
  const viewClientId = holdView ? globalThis.crypto.randomUUID() : undefined
  if (browsers) {
    ctx.effect(() => {
      let stopReads = null
      const sync = () => {
        const snapshot = roster.getSnapshot()
        if (!snapshot.ready) return
        const on = snapshot.browser === true
        if (on && !stopReads) stopReads = serveBrowserReads({ browsers, post: call, clientId: viewClientId, holdView })
        if (!on && stopReads) { stopReads(); stopReads = null }
        // A Bot deleted here or in another window takes its guests and saved tabs along.
        void browsers.retain(snapshot.bots.map(bot => bot.id))
        // A panel open on the browser view without a browsable subject falls back
        // to the details view.
        ui.set(state => (state.details && state.view === 'browser' && (!on || !snapshot.byId[state.details]) ? { ...state, view: 'details' } : state))
      }
      sync()
      const offRoster = roster.subscribe(sync)
      return () => { offRoster(); stopReads?.(); browsers.dispose() }
    }, 'ds-bot: Bot browsers')
  }

  ctx.effect(() => () => { markupCache.clear() }, 'ds-bot: character markup')

  // Mentions wear each Bot's color and character silhouette (or its photo). A message
  // DSH still draws itself, while it waits to be sent or to join a running turn, shows
  // "@Name" as a file reference; one whose label is a whole Bot name wears the Bot's
  // mark there too (a name with a space is cut by DSH, so it stays as DSH draws it).
  const installMentions = () => {
    const style = installStyles('', 'mentions')
    let last = ''
    const render = () => {
      const next = roster.getSnapshot().bots.map((bot) => {
        const anchor = `.bt-bubble a[href="${MENTION_ORIGIN}${bot.id}"]`
        const chip = /\s/.test(bot.name) ? '' : `[class*="_userRow"] [data-ref-chip="file"][title="@${bot.name.replace(/["\\]/g, '\\$&')}" i]`
        const look = lookOf(bot)
        const marks = chip ? `${anchor}::before,${chip}::before` : `${anchor}::before`
        const mark = look.image
          ? `${marks}{background:center/cover url("${look.image}");-webkit-mask:none;mask:none;border-radius:50%}`
          : `${marks}{background:${paintCss(look.color)};-webkit-mask-image:${maskOf(look.shape)};mask-image:${maskOf(look.shape)}}`
        const chipBase = chip ? `${chip}{color:inherit;font-weight:600}${chip}>svg{display:none}${chip}::before{content:"";display:inline-block;flex:none;width:16px;height:16px;margin-right:3px;vertical-align:-3px;-webkit-mask:${DEFAULT_MASK} center/contain no-repeat;mask:${DEFAULT_MASK} center/contain no-repeat}` : ''
        return `${anchor}{color:${inkText(look.color)}}${chipBase}${mark}`
      }).join('\n')
      if (next !== last) style.textContent = last = next
    }
    render()
    const offRoster = roster.subscribe(render)
    const offRegistry = registry.subscribe(render)
    return () => { offRoster(); offRegistry(); style.remove() }
  }

  // The chosen theme lives in the team state so every device shares it; the local
  // copy only avoids a flash of the default theme before the first state pull.
  const installTheme = () => {
    const style = installStyles('', 'theme')
    let key = ''
    let releaseTokens = null
    const render = () => {
      const snapshot = roster.getSnapshot()
      const prefs = snapshot.ready ? snapshot.prefs ?? {} : savedPrefs
      const themes = allThemes()
      const id = themes[prefs.theme] ? prefs.theme : 'deepseek'
      const accent = isHex(prefs.accent) ? prefs.accent : undefined
      const motion = prefs.motion === 'quiet' || prefs.motion === 'lively' ? prefs.motion : 'normal'
      const layout = layoutOf(prefs)
      const width = widthOf(prefs)
      const flatWidth = flatWidthOf(prefs)
      document.body.dataset.btMotion = motion
      document.body.dataset.btLayout = layout
      document.body.style.setProperty('--bt-msg-w', String(width / 100))
      document.body.style.setProperty('--bt-flat-w', String(flatWidth / 100))
      const next = `${id}|${accent ?? ''}|${motion}|${layout}|${width}|${flatWidth}|${registry.getSnapshot()}`
      if (next === key) return
      key = next
      style.textContent = themeCss(themes[id], accent)
      const release = releaseTokens
      releaseTokens = ctx.theme.overrideTokens('omni-ui', shellTokens(themes[id], accent))
      if (typeof release === 'function') release()
      if (snapshot.ready) {
        try { localStorage.setItem(PREFS_KEY, JSON.stringify({ theme: prefs.theme, accent: prefs.accent, motion: prefs.motion, layout: prefs.layout, width: prefs.width, flatWidth: prefs.flatWidth, thinking: prefs.thinking, defaultBotModel: prefs.defaultBotModel, enterToSend: prefs.enterToSend })) } catch { /* storage unavailable */ }
      }
    }
    render()
    const offRoster = roster.subscribe(render)
    const offRegistry = registry.subscribe(render)
    return () => {
      offRoster()
      offRegistry()
      try {
        if (typeof releaseTokens === 'function') releaseTokens()
      } finally {
        delete document.body.dataset.btMotion
        delete document.body.dataset.btLayout
        document.body.style.removeProperty('--bt-msg-w')
        document.body.style.removeProperty('--bt-flat-w')
        style.remove()
      }
    }
  }

  ctx.effect(() => {
    const hub = { registerShape, registerTheme, themes: () => Object.keys(allThemes()), shapes: () => Object.keys(SHAPES) }
    const queued = Array.isArray(window.omniUiQueue) ? window.omniUiQueue : []
    window.dshBot = hub
    window.omniUiQueue = { push: (task) => { try { task(hub) } catch (error) { console.warn('[ds-bot] registration', error); noteClientError('registration', error) } } }
    for (const task of queued) window.omniUiQueue.push(task)
    return () => {
      if (window.dshBot === hub) delete window.dshBot
      delete window.omniUiQueue
    }
  }, 'ds-bot: registry')

  ctx.inject(['shortcuts'], scope => { scope.effect(() => holdShellShortcuts(scope.shortcuts), 'ds-bot: settings shortcut') })

  const after = promise => promise.then(async (value) => { await pull().catch(() => {}); return value })
  // A Bot id or a group chat id, or any part of either's chat, opens the current part.
  const partFor = (id) => {
    const snapshot = roster.getSnapshot()
    const bot = snapshot.byId[id]
    if (bot !== undefined) return currentPart(bot)
    const room = snapshot.roomsById[id]
    return room === undefined ? id : (room.sessionId ?? room.id)
  }
  // Sessions owned by an Agent, including ones adopted before the roster caught up.
  const agentSessions = (agentId) => {
    const snapshot = roster.getSnapshot()
    const agent = snapshot.agentsById[agentId]
    const ids = agent === undefined ? [] : [...agentRowSessions(agent, snapshot, Date.now())]
    for (const [id, operation] of pendingAdopt) if (operation.agentId === agentId && !ids.includes(id)) ids.push(id)
    return ids
  }
  const latestAgentSession = (agentId, list) => agentSessions(agentId)
    .sort((a, b) => (list.byId[b]?.updatedAt ?? 0) - (list.byId[a]?.updatedAt ?? 0))[0]
  const mainView = () => Object.values(ctx.sessions.list.getSnapshot().byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id
  const show = listedOpener({ list: ctx.sessions.list, refresh: () => Promise.resolve(ctx.sessions.refresh?.()).catch(quietly('refresh sessions')), open: (target) => { expected = target; ctx.uiWorkspace.openSession(target) }, current: mainView })
  // Whether the open Bot panel is folded away for lack of room: its opener then
  // means "show it" (over the conversation), not "close it". A panel shown because
  // it was asked for that way is not folded, so its opener closes it.
  const panelFolded = (view) => {
    const state = ui.getSnapshot()
    if (state.details === null) return false
    return frameLayout({ viewport: frame.getSnapshot().viewport, sidebarWidth: 0, pref: 'hidden', panel: { view: view ?? state.view, yielded: state.panelYield === true } }).panel === 'folded'
  }
  const ensureBotHome = () => goToBotHome({ roster, mainView, openSession: actions.openSession })
  let cliLogin
  const codePanel = codePanelNavigation(ctx.layout, seatNavigation)
  const actions = {
    ...teamActions({ call, after, partFor, roster, ui, live, cards, heldCards, turnClock, openSession: id => actions.openSession(id), loginState: () => cliLogin, panelFolded, work }),
    selfUpdateStatusSource,
    learningAnswer: (id, approve) => after(call('learning-answer', { id, approve })),
    // The full-pane overlays sit above the conversation, so opening one must dismiss them
    // or the click appears to do nothing.
    isAgentSession: id => isAgentSessionId(id),
    openedOnPurpose: id => id === chosen,
    ownershipPending: id => pendingBot.has(id),
    openSession: (id) => {
      // A DSH Agent Session id lands on the plain surface, not the Bot skin.
      if (isAgentSessionId(id)) return actions.openAgentSession(partFor(id))
      ui.set(state => (state.newChat || state.exchange || state.menu || state.palette ? { ...state, newChat: null, exchange: null, menu: null, palette: null } : state))
      setPlain(false)
      const target = partFor(id)
      chosen = target
      show(target)
    },
    // The conversation replacements withdraw for a plain Session; set the surface
    // before the navigation so the Bot skin never flashes.
    openAgentSession: (sessionId) => {
      ui.set(state => ({ ...state, newChat: null, exchange: null, menu: null, palette: null, details: null, view: 'details', renaming: false, tab: null }))
      setPlain(true)
      show(sessionId)
    },
    // UI-created DSH bots join the team without replacing the native conversation.
    addAgent: async (fields) => {
      const agent = await after(call('add-agent', { ...fields, teamMember: true }))
      if (agent?.adoptedBotId !== undefined) actions.openSession(agent.adoptedBotId)
      else if (agent?.sessions?.[0] !== undefined) actions.openAgentSession(agent.sessions[0])
      return agent
    },
    updateAgent: (agentId, fields) => after(call('update-agent', { agentId, ...fields })),
    // A DSH bot the user wants on the team becomes a Bot: same Session, folder and name,
    // now with the team tools, messages, groups, capabilities and tasks.
    adoptAgentAsBot: async (agentId) => {
      const { botId } = await after(call('agent-bot-adopt', { agentId }))
      actions.openSession(botId)
      return botId
    },
    agentPresets: () => call('agent-presets'),
    openAgent: (agentId) => {
      const agent = roster.getSnapshot().agentsById[agentId]
      if (agent === undefined) return
      const list = ctx.sessions.list.getSnapshot()
      const latest = latestAgentSession(agentId, list)
      if (latest === undefined) return actions.newAgentSession(agentId)
      actions.openAgentSession(latest)
    },
    newAgentSession: async (agentId) => {
      const agent = roster.getSnapshot().agentsById[agentId]
      // Tasks come from the Bots that start them, never from the row.
      if (agent === undefined || agent.kind === 'tasks') return
      // One create per Agent at a time, so two clicks in a row make one Session.
      return singleFlight(agentNewInFlight, agentId, async () => {
        const list = ctx.sessions.list.getSnapshot()
        const latest = latestAgentSession(agentId, list)
        const pending = pendingAgentSession.get(agentId)
        if (pending !== undefined && list.byId[pending] !== undefined) pendingAgentSession.delete(agentId)
        const reuse = agentSessionToReuse(list, latest, pending)
        if (reuse !== undefined) {
          actions.openAgentSession(reuse)
          return reuse
        }
        const { sessionId } = await after(call('agent-session', { agentId, workspaceId: workspaceOf(latest) }))
        if (ctx.sessions.list.getSnapshot().byId[sessionId] === undefined) pendingAgentSession.set(agentId, sessionId)
        actions.openAgentSession(sessionId)
        return sessionId
      })
    },
    archiveAgentSession: async (agentId, sessionId) => {
      await after(call('agent-archive', { agentId, sessionId }))
      const list = ctx.sessions.list.getSnapshot()
      const main = Object.values(list.byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id
      if (main !== sessionId) return
      const rest = roster.getSnapshot().agentsById[agentId]?.sessions ?? []
      if (rest.length > 0) actions.openAgent(agentId)
      else if (roster.getSnapshot().mainBotId) actions.openSession(roster.getSnapshot().mainBotId)
    },
    renameAgentSession: (agentId, sessionId, title) => after(call('agent-rename', { agentId, sessionId, title })),
    beginAgentRename: sessionId => ui.set(state => ({ ...state, renameAgent: sessionId })),
    endAgentRename: () => ui.set(state => (state.renameAgent ? { ...state, renameAgent: null } : state)),
    // Removing the Agent archives every Session it owns; one of them may fill the
    // main view, and it must not stay there wearing the Bot surface afterwards.
    removeAgent: async (agentId) => {
      const owned = agentSessions(agentId)
      const result = await after(call('remove-agent', { agentId }))
      const list = ctx.sessions.list.getSnapshot()
      const main = Object.values(list.byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id
      if (main !== undefined && owned.includes(main) && roster.getSnapshot().mainBotId) actions.openSession(roster.getSnapshot().mainBotId)
      return result
    },
    // `last` is the Bot conversation the view held before it cleared: when that part
    // was archived for a fresh one, the view goes on in the fresh one.
    landOn: async (id, last, from = mainView() ?? null) => {
      if ((mainView() ?? null) !== from || pendingBot.has(from)) return
      const revision = navigationRevision
      if (last) await pull().catch(() => {})
      if ((mainView() ?? null) !== from || navigationRevision !== revision || pendingBot.has(from)) return
      const bot = last ? roster.getSnapshot().byId[last.botId] : undefined
      setPlain(false)
      const target = bot && currentPart(bot) !== last.sessionId ? currentPart(bot) : partFor(id)
      show(target)
    },
    // A seat is not a Session: the bar sets the seat and picks the keyed main panel
    // (RFC 0022 1L). Opening any Session returns the main panel to the conversation.
    openSeat: (seat, { fromCode = false } = {}) => {
      if (!fromCode) clearSeatOrigin()
      seatChatView.set({ seat })
      try { ctx.layout.selectPanel(SEAT_CHAT_PANEL) } catch (error) { noteClientError('seat-chat', error) }
    },
    openCodePane: (selected, options) => {
      try { codePanel.open(selected, options) } catch (error) { noteClientError('code-side', error) }
    },
    closeCodePane: codePanel.close,
    reshowCodePane: codePanel.reshow,
    seatList: () => call('seat-chat-list'),
    selectPanel: (id) => { ctx.layout.selectPanel(id) },
    toggleSidebar: () => { ctx.layout.toggleSidebar() },
    setPanelYield: (on) => ui.set(state => (state.panelYield === on ? state : { ...state, panelYield: on })),
    // Agent mode hands the surface back to the shell; everything open on the Bot
    // surface closes first so nothing stale reopens on the way back.
    surfaceMode: () => surface.getSnapshot().mode,
    setSurface: (mode) => {
      if (mode !== 'bot' && mode !== 'agent') return
      // Already there: still worth the landing check — a cold start never calls
      // setSurface, so this is also how a stuck Bot surface recovers itself.
      if (surface.getSnapshot().mode === mode) {
        if (mode === 'bot') ensureBotHome()
        return
      }
      if (mode === 'agent') {
        ui.set(state => ({ ...state, details: null, view: 'details', settings: null, palette: null, newChat: null, menu: null, voice: null, exchange: null, memory: null, toast: null }))
      }
      writeMode(mode)
      surface.set(state => ({ ...state, mode }))
      if (mode !== 'bot') return
      ensureBotHome()
    },
    markUnread: id => writeUnread(id, true),
    beginVisit: (id) => {
      // A conversation a Bot started, never opened here, is unread from its start.
      const made = roster.getSnapshot().byId[id] ?? roster.getSnapshot().roomsById[id]
      const seen = seenAt[seenKey(id)] ?? (made?.createdBy && Number.isFinite(made.createdAt) ? made.createdAt : null)
      ui.set(state => ({ ...state, visits: { ...state.visits, [id]: { seen, entered: Date.now() } } }))
    },
    endVisit: (id) => {
      leaveVisits([id])
      ui.set((state) => {
        if (!(id in (state.visits ?? {}))) return state
        const visits = { ...state.visits }
        delete visits[id]
        return { ...state, visits }
      })
    },
    toggleReaction: (key, index, emoji) => {
      const reactions = reactionStore.update(saved => toggleReaction(saved, key, index, emoji), ui.getSnapshot().reactions)
      ui.set(state => ({ ...state, reactions }))
    },
    clearUnread: id => writeUnread(id, false),
  }
  // Without the Desktop bridge these stay undefined, and no browser control renders.
  if (browsers) {
    Object.assign(actions, {
      // The globe button: the Bot's active tab in the browser view, or a new tab.
      openBrowser: (id) => {
        const bot = roster.getSnapshot().byId[id]
        if (!bot) return
        browsers.ensureTabs(bot.id)
        if (browsers.tabs.getSnapshot()[bot.id]?.active == null) browsers.openTab(bot.id)
        actions.showBrowserPanel(id, { resetDetails: true })
      },
      // '+' on the strip or the drawer's new-tab card: a blank tab in the browser view.
      browserNewTab: (id) => {
        const bot = roster.getSnapshot().byId[id]
        if (!bot) return null
        browsers.ensureTabs(bot.id)
        const tabId = browsers.openTab(bot.id)
        actions.showBrowserPanel(id, { resetDetails: true })
        return tabId
      },
      // A drawer card: its tab active, the panel on the browser view.
      browserPick: (id, tabId) => {
        const bot = roster.getSnapshot().byId[id]
        if (!bot) return
        browsers.activate(bot.id, tabId)
        actions.showBrowserPanel(id)
      },
      browserEnsure: botId => browsers.ensureTabs(botId),
      browserCloseTab: (botId, tabId) => browsers.closeTab(botId, tabId),
      browserActivate: (botId, tabId) => browsers.activate(botId, tabId),
      browserShow: (tabId, box) => browsers.show(tabId, box),
      browserNavigate: (tabId, input) => browsers.navigate(tabId, input),
      browserCommand: (tabId, name) => browsers.command(tabId, name),
      browserFocus: (tabId) => browsers.focus(tabId),
      browserTakeover: holdView ? (botId, callId) => call('browser-takeover', { botId, callId, viewClientId }) : undefined,
      browserStop: holdView ? botId => call('browser-stop', { botId, viewClientId }) : undefined,
      // `answer` is a handoff card's { callId, outcome }; the panel's Give back sends none.
      browserGiveBack: holdView ? (botId, answer = {}) => call('browser-give-back', { ...answer, botId, viewClientId }) : undefined,
      // Cookie imports, only where the bridge offers them (the desktop app): a file or an
      // installed browser's profile is previewed, then applied into the Bot's storage key.
      browserImport: typeof bridge.importSources === 'function' ? {
        sources: () => bridge.importSources(),
        pick: () => bridge.importPick(),
        live: (source, close) => bridge.importLive(source, close),
        apply: (botId, pending) => bridge.importApply(`bot:${botId}`, pending),
        cancel: (pending) => bridge.importCancel(pending),
      } : null,
    })
  } else {
    // Without the bridge a Bot's own browser is a window of the Chrome on this computer: it
    // still hands over to the user, through the host alone, and the team view carries the hold.
    Object.assign(actions, {
      browserTakeover: (botId, callId) => call('browser-takeover', { botId, callId }),
      browserStop: botId => call('browser-stop', { botId }),
      browserGiveBack: (botId, answer = {}) => call('browser-give-back', { botId, ...answer }),
    })
  }
  // The sign-in rows of the Bots' chats (cli-login.js): this page's views of the attempts the
  // host holds. Disposing them never cancels an attempt.
  cliLogin = createCliLogin({ actions, modelOf: botId => work.getSnapshot().models?.[botId]?.selected,
    botOf: botId => cliLoginBotOf(roster.getSnapshot(), botId) })
  actions.cliLogin = cliLogin
  // A sign-in row about a provider its Bot has left closes by itself (cli-login-state.js).
  ctx.effect(() => work.subscribe(() => cliLogin.followModels()), 'ds-bot: CLI sign-in rows follow the Bots\' models')
  // A turn refused because its agent's account waits for the person opens the row's account
  // step in that Bot's chat (#869).
  ctx.effect(() => work.subscribe(() => cliLogin.followFailures(work.getSnapshot().models)), 'ds-bot: CLI account step follows a refused turn')
  // Once per upgrade: which CLI sign-in the Bots already use, shared with the terminal.
  ctx.effect(() => {
    let told = false
    const tell = () => {
      if (told || roster.getSnapshot().ready !== true) return
      told = true
      void announceCarried({ actions })
    }
    const off = roster.subscribe(tell)
    tell()
    return off
  }, 'ds-bot: carried CLI sign-in notice')
  actions.inputActionsOf = sessionId => ctx.sessions.binding?.(sessionId)?.props?.inputActions
  ctx.effect(() => () => cliLogin.dispose(), 'ds-bot: CLI sign-in rows')
  ctx.effect(() => installKnownStateGuard({ onRefused: () => showSignInCodeNotice(actions) }), 'ds-bot: sign-in code guard')
  ctx.effect(() => installCliLoginBridge({
    selectedBot: () => cliLoginBotOf(roster.getSnapshot(), mainView()),
    mainBot: () => {
      const snapshot = roster.getSnapshot()
      return [...(snapshot.mainBotIds ?? []), snapshot.mainBotId].map(id => cliLoginBotOf(snapshot, id)).find(Boolean)
    },
    openLogin: (botId, provider, attemptId) => actions.openCliLogin(botId, provider, undefined, attemptId),
  }), 'ds-bot: CLI sign-in bridge')
  // Whether AccountLauncher holds the shell's settings seat; FooterAccount steps aside if so.
  actions.signInEntry = () => ctx.slots.entries?.('settings.models.sign-in')?.[0] ?? null
  actions.canSignIn = () => Boolean(actions.signInEntry())
  actions.signIn = () => ui.set(state => ({ ...state, signIn: (state.signIn ?? 0) + 1 }))
  actions.closeSignIn = () => ui.set(state => ({ ...state, signIn: null }))
  actions.accountT = () => ctx.get('locale').bind('settings.account')
  // DSH's Plugins page (bundle install and management): its navigation face is
  // absent where the peer may not list bundles, such as the app's own profile.
  actions.hasPlugins = () => ctx.get('pluginNavigation') !== undefined
  actions.openPlugins = () => ctx.get('pluginNavigation')?.openList()
  // The Voice Input plugin's speech Remote; absent while that plugin is off.
  actions.speech = () => ctx.get('remote.speech') ?? undefined
  // DSH's own settings: models, providers, keys and its plugins.
  actions.openHarnessSettings = openHarnessSettings
  // Pages other plugins add to DSH's settings (its settings.section slot), such as Omni's link:
  // Omni's settings list them too. DSH's own stay in Harness settings; a page that needs
  // DSH's injected props can only be drawn there.
  actions.pluginSettings = () => (ctx.slots.entries?.('settings.section') ?? [])
    .filter(({ component, options = {}, registrant }) => component && options.inject === undefined && !DSH_SETTINGS.has(options.id) && !/^@deepseek-ai\//.test(registrant ?? ''))
    .map(({ component, options }) => ({ id: options.id, order: options.order ?? 0, label: typeof options.label === 'function' ? options.label() : String(options.label ?? options.id), Component: component }))
    .sort((a, b) => a.order - b.order)
  actions.openHarnessOnboarding = openHarnessOnboarding
  // With the plugin manager mounted, setup is its bundle page (the model's size
  // and download notes live there). Where it is not mounted — the desktop app's
  // profile has no plugin manager — the speech Remote prepares the provider
  // itself, and the voice pane follows its progress.
  actions.voiceSetup = (providerId) => {
    const navigation = ctx.get('pluginNavigation')
    if (navigation !== undefined) return { navigate: () => navigation.openBundle(VOICE_BUNDLE) }
    const speech = ctx.get('remote.speech')
    return speech === undefined || providerId === undefined ? null : { prepare: () => requestPreparation(speech, providerId) }
  }
  // The full text the voice chat reads aloud: the turn's closing Assistant
  // message, not the turn outline's bounded preview. undefined while the chat
  // view has not materialized the turn; null when the Session is not bound.
  actions.closingReply = (sessionId, turn) => {
    try {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) return null
      return closingReplyText(ctx.uiConversation.binding(binding).target('chat').getSnapshot(), turn)
    } catch {
      return null
    }
  }
  actions.seatAccount = on => ui.set(state => (state.accountSeated === on ? state : { ...state, accountSeated: on }))
  // The install runs on the host; the check loop follows it every two seconds.
  actions.installUpdate = async () => {
    const value = await call('update-install')
    update.set(previous => ({ ...previous, ...value }))
    wakeUpdate()
  }
  // The DSH the newest released Omni verified installs the same way.
  actions.installDshUpdate = async () => {
    const dsh = await call('dsh-update-install')
    update.set(previous => ({ ...previous, dsh }))
    wakeUpdate()
  }
  // The app's panel installs whatever its updater found by now, so it opens only
  // while that is still the verified version.
  actions.openAppUpdates = async (verified) => {
    const app = await appUpdates?.status?.()
    if (app) update.set(previous => ({ ...previous, app }))
    if (sameVersion(app?.version, verified)) await appUpdates.open()
  }
  actions.checkUpdate = async () => {
    const value = await call('update-check', { fresh: true })
    takeUpdateReply(value)
    wakeUpdate()
  }
  actions.freshConversation = botId => after(call('bot-fresh', { id: botId }))
  // Each Bot's model state (the host's model-state.js), as the last state answer carried it.
  actions.subscribeWork = listener => work.subscribe(listener)
  actions.modelStateOf = botId => work.getSnapshot().models?.[botId]
  // Whether a Session runs a turn now (the host's live `turns`), read at the moment of a model
  // pick: a crossing that would stop a running reply asks first (RFC 0030, Handoff note).
  actions.turnRunning = sessionId => work.getSnapshot().turns?.[sessionId] !== undefined
  const browserPages = browsers?.pages ?? createSource({})
  const browserTabs = browsers?.tabs ?? createSource({})
  const browserHolds = browsers?.holds ?? hostHolds

  // The desktop app carries the floating indicator and the tray entries, and reads the
  // OS idle time for the foreground gate; the entries and the pushes ride its bridge.
  const appComputer = globalThis.dsBotApp
  if (typeof appComputer?.computer === 'function') {
    ctx.effect(() => {
      const nameOf = id => roster.getSnapshot().byId[id]?.name ?? 'a Bot'
      const sync = () => {
        const live = computer.getSnapshot()
        const name = id => nameOf(id)
        const look = id => lookOf(roster.getSnapshot().byId[id])
        const rows = (live.leases ?? []).map(entry => ({
          botId: entry.botId,
          name: name(entry.botId),
          app: entry.kind === 'foreground' ? t('In the foreground') : entry.appName,
          label: entry.kind === 'foreground' ? t('{name} · foreground', { name: name(entry.botId) }) : `${name(entry.botId)} · ${entry.appName}`,
          color: look(entry.botId).color,
          avatar: look(entry.botId).image,
        }))
        for (const [botId, entry] of Object.entries(live.bots ?? {})) {
          if (entry.waitingFor === 'user-idle') rows.push({ botId, waiting: true, name: name(botId), app: t('waits for the computer'), label: t('{name} waits for the computer', { name: name(botId) }), color: look(botId).color, avatar: look(botId).image })
        }
        appComputer.computer({
          rows,
          labels: { stop: t('Stop'), stopAll: t('Stop all'), letGo: t('Let it continue') },
        })
      }
      sync()
      return computer.subscribe(sync)
    }, 'omni-ui: computer indicator')
  }
  if (typeof appComputer?.computerCursor === 'function') {
    ctx.effect(() => {
      // Cursor events get their own long-poll: the shared state poll drops to
      // 10 s while the window is hidden, far too slow for an on-screen cursor.
      let dead = false
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
      const run = async () => {
        let after = 0
        while (!dead) {
          if (roster.getSnapshot().computer?.enabled !== true) { await pause(2000); continue }
          try {
            const reply = await call('computer-cursor-wait', { after })
            for (const event of reply?.events ?? []) {
              if (Number.isFinite(event.seq) && event.seq > after) after = event.seq
              if (Number.isFinite(event.t) && Number.isFinite(reply?.now) && reply.now - event.t > 3000) continue
              appComputer.computerCursor({ ...event, color: lookOf(roster.getSnapshot().byId[event.botId]).color, avatar: lookOf(roster.getSnapshot().byId[event.botId]).image })
            }
          } catch {
            await pause(2000)
          }
        }
      }
      void run()
      return () => { dead = true }
    }, 'omni-ui: computer cursor')
  }
  if (typeof appComputer?.idleSeconds === 'function') {
    ctx.effect(() => {
      const push = () => {
        if (roster.getSnapshot().computer?.enabled !== true) return
        void Promise.resolve(appComputer.idleSeconds()).then((idle) => {
          if (Number.isFinite(idle)) call('computer-user-active', { idleSeconds: idle }).catch(() => {})
        }).catch(() => {})
      }
      const timer = setInterval(push, 2000)
      return () => { clearInterval(timer) }
    }, 'omni-ui: computer user active')
  }
  if (typeof appComputer?.onComputerAction === 'function') {
    appComputer.onComputerAction(({ kind, botId }) => {
      if (kind === 'stop') void actions.computerStop(botId)
      else if (kind === 'stopall') void actions.computerStop(null, true)
      else if (kind === 'letgo') void actions.computerAllowForeground(botId)
    })
  }
  const face = () => ({ actions, hooks: { roster, ui, activity, work, memoryNews, registry, turnClock, live, computer, cards, heldCards, browserPages, browserTabs, browserHolds, surface, update, frame, panel: ctx.layout.panelInfo } })
  const openingFace = () => ({ ...face(), openingSessions: ctx.sessions })
  const ownerViewer = gated ? requestViewer('whoami') : undefined
  const updateQueue = async (sessionId, itemId, action) => {
    if (ownerViewer) {
      checkViewer(ownerViewer)
      try { await call('whoami') }
      catch (error) {
        revalidateViewerOnRefusal(ownerViewer, error)
        throw error
      }
    }
    const session = ctx.sessions.binding(sessionId)?.session
    checkViewer(ownerViewer)
    return (await session?.updateQueue(itemId, action)) ?? { ok: false }
  }
  // The queue dock's per-session verbs, supplied the way the shell's own dock
  // injects them (the session facade and the conversation service).
  const queueFace = (sessionId) => ({
    ...face(),
    updateQueue: (itemId, action) => updateQueue(sessionId, itemId, action),
    loadImage: (attachment) => ctx.uiConversation.imageUrl(sessionId, attachment),
  })
  ctx.effect(() => noticeApprovals({
    work,
    roster,
    shownSession: () => Object.values(ctx.sessions.list.getSnapshot().byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id,
    openSession: id => actions.openSession(id),
  }), 'ds-bot: approval notifications')
  const assistantFace = (sessionId) => {
    const binding = ctx.sessions.binding(sessionId)
    if (binding === undefined) throw new Error(`ds-bot: unknown session "${sessionId}"`)
    const chat = ctx.uiConversation.binding(binding).target('chat')
    return { ...face(), keyedHooks: {
      turnSteps: (turn) => {
        const snapshot = chat.getSnapshot()
        if (snapshot === undefined) throw new Error('ds-bot: Chat target is unavailable')
        return snapshot.nodes.turnDataSource(Number(turn), 'assistant-step')
      },
      turnContext: (turn) => {
        const snapshot = chat.getSnapshot()
        if (snapshot === undefined) throw new Error('ds-bot: Chat target is unavailable')
        return snapshot.nodes.turnDataSource(Number(turn), 'context')
      },
    } }
  }

  // The dock lives outside the chat snapshot, so it subscribes for the turn that
  // owns a card. Until that turn closes, the card stays by the composer.
  actions.turnFacts = (sessionId) => {
    try {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) return { turns: undefined, openTurn: undefined }
      const conversation = ctx.uiConversation.binding(binding)
      const chat = conversation.target('chat').getSnapshot()
      return { turns: chat?.timeline?.turns, openTurn: conversation.openTurn.getSnapshot() }
    } catch {
      return { turns: undefined, openTurn: undefined }
    }
  }
  actions.watchTurns = (sessionId, listener) => {
    try {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) return () => {}
      const conversation = ctx.uiConversation.binding(binding)
      const offChat = conversation.target('chat').subscribe(listener)
      const offOpen = conversation.openTurn.subscribe(listener)
      return () => { offChat(); offOpen() }
    } catch {
      return () => {}
    }
  }
  // Enter on an empty composer while the Bot works sends the user's queued
  // messages into the running turn (the "+" owns the key; #839).
  actions.steerQueued = async (sessionId) => {
    const session = ctx.sessions.binding(sessionId)?.session
    if (session === undefined) return
    if (await steerQueued(session, gated ? (id, action) => updateQueue(sessionId, id, action) : undefined) === 'failed') {
      actions.reportError(new Error(t('Couldn’t steer the queued messages. Try again.')), 'steer-queue')
    }
  }
  // A terminal tab in DSH's right column, only where the terminal plugin
  // registered its type and the column face is there.
  actions.canOpenTerminal = () => ctx.get('sidebarRight') !== undefined && ctx.get('sidebarRightTabs')?.get('terminal') !== undefined
  actions.newTerminal = () => {
    // The column takes the drawer's space: hand it over first.
    actions.closePanel()
    try {
      ctx.get('sidebarRight')?.openTab('terminal')
    } catch (error) {
      actions.reportError(error, 'right-sidebar')
    }
  }
  // The same hand-off for DSH's files tab, where that plugin registered it.
  actions.canOpenFiles = () => ctx.get('sidebarRight') !== undefined && ctx.get('sidebarRightTabs')?.get('files') !== undefined
  actions.openFiles = () => {
    actions.closePanel()
    try {
      ctx.get('sidebarRight')?.openTab('files')
    } catch (error) {
      actions.reportError(error, 'right-sidebar')
    }
  }

  // The drawer and DSH's right column never share the window: whichever the
  // user asked for last wins. The column's state is read off the frame's
  // attributes through a MutationObserver. `mounted` moves before the DOM of a
  // Session switch does, so a switch opens a timed window (createSwitchWindow):
  // an attribute batch inside it is the switch revealing that Session's own
  // column — the drawer wins and folds it back — while one outside it is the
  // user's own opening and takes the space.
  ctx.effect(() => {
    const sidebar = ctx.get('sidebarRight')
    if (!sidebar) return undefined
    let open = rightColumnOpen(document)
    // Long enough for a fullscreen panel's slide, which reports only once it ends.
    const switchWindow = createSwitchWindow(done => setTimeout(done, 400))
    const collapseColumn = () => {
      try {
        if (sidebar.isExpanded()) sidebar.toggleExpanded()
      } catch (error) {
        actions.reportError(error, 'right-sidebar')
      }
    }
    const observer = new MutationObserver(() => {
      const next = rightColumnOpen(document)
      const opening = next && !open
      open = next
      const verdict = opening ? columnOpened(ui.getSnapshot().details !== null, switchWindow.pending) : null
      if (verdict === 'close-drawer') actions.closePanel()
      else if (verdict === 'collapse-column') collapseColumn()
    })
    observer.observe(document.documentElement, {
      subtree: true, attributes: true, attributeFilter: RIGHTBAR_ATTRIBUTES,
    })
    const offMounted = sidebar.mounted.subscribe(() => switchWindow.moved())
    let drawer = ui.getSnapshot().details !== null
    const offUi = ui.subscribe(() => {
      const next = ui.getSnapshot().details !== null
      if (next && !drawer && drawerOpened(rightColumnOpen(document)) === 'collapse-column') collapseColumn()
      drawer = next
    })
    return () => { observer.disconnect(); offMounted(); offUi() }
  }, 'ds-bot: one right panel')

  // A Bot surface owns the cells it shadows. It starts far below the -10 that plugins
  // commonly use and goes below whatever already holds the cell, so a plugin that
  // shadows the same cell neither breaks the install nor shows through.
  const BOT_PRIORITY = -100
  const shadow = (name, options, component) => ctx.slots.inject(name, () => ctx.slots.register({
    name, ...options, ...(options.priority === undefined ? {} : { priority: freePriority(ctx.slots.entries(name), options) }),
  }, component))
  const controlSession = () => {
    const sidebar = ctx.get('sidebarRight')
    return sidebar ? sidebar.mounted.getSnapshot() : mainView()
  }
  const controlSources = () => [ctx.sessions.list, ctx.get('sidebarRight')?.mounted]
  const simpleOnly = install => installSimpleControls({ roster, sources: controlSources(), sessionId: controlSession, install })
  const installHeader = () => simpleOnly(() => ctx.slots.inject('conversation.session.header', () => installHeaderNavigation(ctx.slots, openingFace, OpeningAwareHeader, BOT_PRIORITY)))
  Object.assign(actions, sidebarActions({ sidebar: () => ctx.get('sidebarRight'), shown: mainView,
    teamSession: id => { const state = roster.getSnapshot(); return Boolean(state.byId[id] || state.roomsById[id] || state.tasks?.[id]) },
    closePanel: () => actions.closePanel(), reportError: (...args) => actions.reportError(...args) }))
  // These annotations only affect this plugin's scoped styles, never execution policy.
  const installAdvancedStyle = () => {
    const sync = () => {
      document.body.toggleAttribute('data-bt-advanced', advancedBot(roster.getSnapshot(), controlSession()) !== null)
    }
    const offs = [roster, ...controlSources()].filter(Boolean).map(source => source.subscribe(sync))
    sync()
    return () => { for (const off of offs) off(); document.body.removeAttribute('data-bt-advanced') }
  }
  const installNativeBotHeader = () => ctx.slots.inject('conversation.session.header.actions', () => {
    // Share only navigation injection/store. Native header retains exclusive children ownership.
    const navigation = headerNavigation(ctx.slots.entries('conversation.session.header').filter(entry => entry.component !== OpeningAwareHeader), face)
    return ctx.slots.register({ name: 'conversation.session.header.actions', id: 'bot-native-header', order: -100, ...navigation }, NativeBotHeader)
  })

  // The "@" menu's Bot group and the chats "+" references. The composer's controller
  // for a Session is the shell's own, so the chats open at its caret.
  let atMenu = null
  const installAtMenu = () => {
    const fiber = ctx.inject(['inputTriggers'], (scope) => {
      scope.effect(() => {
        const triggers = scope.inputTriggers
        const controllerOf = (sessionId) => {
          const binding = ctx.sessions.binding(sessionId)
          return binding === undefined ? undefined : triggers.sessionOf(binding.ctx)
        }
        const launched = sessionId => controllerOf(sessionId)?.launcher.getSnapshot() === CHATS_SOURCE
        const offs = [
          ...atSources({ roster, sessions: ctx.sessions, launched, iconFor: menuIcons(roster) }).map(source => triggers.registerSource(source)),
          triggers.registerSource(sideSource({ roster, actions })),
        ]
        atMenu = { controllerOf }
        return () => {
          atMenu = null
          for (const off of offs) off()
        }
      }, 'ds-bot: @ menu')
    })
    return () => fiber.dispose()
  }
  actions.canReferenceChat = () => atMenu !== null
  actions.referenceChat = (sessionId, span) => {
    const controller = atMenu?.controllerOf(sessionId)
    if (controller === undefined || span === undefined) return
    controller.toggleSource(CHATS_SOURCE, { trigger: '@', query: '', quoted: false, position: 'inline', span })
  }

  // The panel's yield flag follows the window: opening (or re-aiming) a panel that does not
  // fit shows it over the conversation; a panel that fits again, or is closed, drops the flag.
  const installFrameSync = () => {
    let lastDetails = ui.getSnapshot().details
    const sync = () => {
      const s = ui.getSnapshot()
      // Only a fresh open counts: a folded panel that just follows the chat to
      // another subject is not the user asking to see it — the openers in
      // team-actions carry the yield themselves.
      const opened = s.details !== null && lastDetails === null
      lastDetails = s.details
      const layout = frameLayout({ viewport: frame.getSnapshot().viewport, sidebarWidth: 0, pref: 'hidden', panel: s.details === null ? null : { view: s.view, yielded: false } })
      if (s.details === null) {
        if (s.panelYield) actions.setPanelYield(false)
      } else if (!s.panelYield && opened && layout.panel === 'folded') actions.setPanelYield(true)
      else if (s.panelYield && layout.panel === 'shown') actions.setPanelYield(false)
    }
    const offs = [ui.subscribe(sync), frame.subscribe(sync)]
    return () => { for (const off of offs) off() }
  }
  const installViewportWatch = () => {
    const read = () => frame.set(state => (state.viewport === window.innerWidth ? state : { ...state, viewport: window.innerWidth }))
    read()
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }

  // The shell group paints the team surface around the session; the conversation
  // group re-skins the session itself. Each step returns a disposer from slots.inject,
  // so a surface change withdraws the whole group and the outlets re-render.
  const installShell = () => [
    () => installCompiledStyles(SHELL_CSS, 'shell'),
    () => installCodeSide(ctx, { start: { Menu: CodeStartMenu, Status: CodeStartStatus } }),
    () => installCompiledStyles(SIDEBAR_CSS, 'sidebar'),
    () => installCompiledStyles(LEFT_BAR_CSS, 'left-bar'),
    () => installBarWidth(),
    () => installCompiledStyles(SECRET_CSS + BITWARDEN_CARD_CSS + ALEX_CARD_CSS + CONNECTOR_CSS + CONNECTORS_PAGE_CSS, 'secrets'),
    () => installCompiledStyles(LEARNING_CSS, 'learning'),
    () => installCompiledStyles(MODEL_CSS + CLI_LOGIN_CSS + FOLDER_CSS + BOT_SETTINGS_CSS + GROUP_SETTINGS_CSS + AVATAR_LIBRARY_CSS, 'models'),
    () => installCompiledStyles(USAGE_CSS, 'usage'),
    () => installCompiledStyles(SCHEDULE_CSS, 'schedules'),
    () => installCompiledStyles(FEEDBACK_CSS, 'feedback'),
    () => installCompiledStyles(MIGRATION_NOTICE_CSS, 'migration-notice'),
    () => installCompiledStyles(ABOUT_CSS, 'about'),
    () => installCompiledStyles(MEMBER_CSS, 'members'),
    () => installCompiledStyles(GOAL_CSS, 'goal'),
    () => installCompiledStyles(USER_MESSAGE_CSS, 'user-messages'),
    () => installCompiledStyles(TASK_CSS, 'tasks'),
    () => installCompiledStyles(SETTINGS_CARD_CSS, 'settings-card'),
    () => setSettingsPages({ PAGE_ICONS, PageBoundary, SettingsPage }),
    () => installCompiledStyles(DESKTOP_UPDATE_CSS, 'desktop-update'),
    () => installCompiledStyles(DESKTOP_ACCOUNT_CSS, 'desktop-account'),
    () => installCompiledStyles(WORK_CODE_SWITCH_CSS, 'work-code-switch'),
    () => installCompiledStyles(PRIVACY_CSS, 'privacy'),
    () => installCompiledStyles(AGENT_ACCESS_CSS, 'agent-access'),
    () => installCompiledStyles(PET_CSS, 'pet'),
    () => installCompiledStyles(TITLE_HEADER_CSS + SHEET_CSS, 'title-header'),
    () => installCompiledStyles(CHARACTER_SELECT_CSS, 'character-select'),
    () => installCompiledStyles(VOICE_SETTINGS_CSS, 'voice-settings'),
    () => installCompiledStyles(IMAGE_CELL_CSS, 'image-cell'),
    () => installCompiledStyles(SUGGEST_CSS, 'suggestions'),
    () => installCompiledStyles(GENUI_CSS, 'genui'),
    () => installCompiledStyles(LIVE_CSS, 'live'),
    () => {
      const fiber = ctx.inject(['sidebarRightTabs', 'sidebarRight'], scope => {
        scope.effect(() => installLiveTab({ tabs: scope.sidebarRightTabs, slots: scope.slots, sidebar: scope.sidebarRight, face, Body: LiveTab }), 'ds-bot: native Live tab')
      })
      return () => fiber.dispose()
    },
    // The Bot browser in the same right column: the person drives the Bot's own page, then
    // hands it back, so the Web app needs no Electron webview to show it.
    () => {
      const fiber = ctx.inject(['sidebarRightTabs', 'sidebarRight'], scope => {
        scope.effect(() => installBotBrowserTab({ tabs: scope.sidebarRightTabs, slots: scope.slots, sidebar: scope.sidebarRight, face, Body: BotBrowserBody }), 'ds-bot: native Bot browser tab')
      })
      return () => fiber.dispose()
    },
    () => installCompiledStyles(TEAM_APPROVAL_CSS, 'team-approval'),
    () => installCompiledStyles(LAMP_CSS, 'lamp'),
    // What other Omni plugins put on the surface (extend.js), where Omni's channels were.
    () => mountShellInstallers({ face, shadow, installStyles, installCompiledStyles }),
    () => installCompiledStyles(WIDGET_CSS, 'widgets'),
    () => installCompiledStyles(HANDOFF_CSS, 'handoff'),
    () => installCompiledStyles(SIDE_CSS, 'side'),
    () => installCompiledStyles(SEAT_CHAT_CSS, 'seat-chat'),
    // Strip and panel styles also serve the side-chat tabs, which need no bridge.
    () => installCompiledStyles(BROWSER_CSS, 'browser'),
    () => installViewportWatch(),
    () => installFrameSync(),
    () => installTheme(),
    () => installCompiledStyles(HERMES_REMOTE_CSS + HERMES_RETIREMENT_CSS, 'hermes-retirement'),
    () => shadow('sidebar.workspaces', { priority: BOT_PRIORITY, inject: face }, TeamSidebar),
    // The seat's rendered face is a keyed main panel, not a Session (RFC 0022 1L): the bar
    // picks it, and opening any Session (or Back) puts the conversation back.
    () => ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: SEAT_CHAT_PANEL,
      inject: () => ({ onBack: () => ctx.layout.selectPanel(null), onReshowCode: actions.reshowCodePane }),
    }, SeatChatPanel)),
    () => ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: SKILLS_PANEL,
      inject: () => ({ actions, rosterSource: roster, onBack: () => ctx.layout.selectPanel(null) }),
    }, SkillsScreen)),
    () => ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: CODE_PANEL,
      inject: () => ({ onBack: codePanel.close, openSeat: actions.openSeat, useSeatRoster }),
    }, CodeMainPanel)),
    () => shadow('sidebar.brand.mark', { priority: BOT_PRIORITY }, BrandMark),
    () => shadow('sidebar.brand.name', { priority: BOT_PRIORITY }, BrandName),
    // The desktop app's own update, above the account and Channels (desktop-update.js).
    () => shadow('sidebar.footer.action', { id: 'bot-desktop-update', order: -300 }, DesktopUpdate),
    () => shadow('sidebar.footer.action', { id: 'bot-desktop-account', order: -250 }, DesktopAccount),
    () => shadow('sidebar.footer.action', { id: 'bot-account', order: -200, inject: face }, FooterAccount),
    // Shown only when the team is linked to an Omni without the channels plugin.
    () => shadow('sidebar.footer.action', { id: 'bot-channels-moved', order: -100, inject: face }, ChannelsMoved),
    // The footer keeps the wide toggle below every entry, independent of the Bot list's height.
    () => shadow('sidebar.footer.action', { id: 'bot-rail-toggle', order: 0, inject: face }, RailToggle),
    () => shadow('settings.trigger', { priority: BOT_PRIORITY }, YouAvatar),
    // The whale wins the seat over a shell account plugin's own launcher (the
    // Desktop's "··· More"), which comes back in Agent mode.
    () => shadow('settings.launcher', { priority: BOT_PRIORITY, inject: face }, AccountLauncher),
    () => shadow('shell.overlay', { id: 'bot-computer', order: 40, inject: face }, ComputerIndicator),
    () => shadow('shell.overlay', { id: 'bot', order: 50, inject: face }, Overlays),
    () => shadow('shell.overlay', { id: 'bot-signin', order: 55, inject: face }, DeepSeekSignIn),
    () => shadow('shell.overlay', { id: 'bot-hermes-move', order: 57, inject: () => ({
      ...face(), canMove: () => !gated || ['owner', 'admin'].includes(mountedViewer()?.role),
    }) }, RemoteMoveOverlay),
    () => shadow('shell.overlay', { id: 'bot-migration', order: 58, inject: () => migrationFace({ actions, roster, ui, gated, mountedViewer, after }) }, MigrationNotices),
    () => shadow('shell.overlay', { id: 'bot-toast', order: 60, inject: face }, ErrorToast),
  ]
  // DSH draws the user's own messages itself here (no projectUserText), so each one gets the
  // time its turn began as an attribute, and CSS prints it under the bubble.
  const installUserTimes = () => {
    let frame = 0
    const paint = () => {
      frame = 0
      const list = ctx.sessions.list.getSnapshot()
      const shown = Object.values(list.byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id
      const turns = shown === undefined ? {} : turnClock.getSnapshot()[shown] ?? {}
      for (const row of document.querySelectorAll('[data-chat-flow-kind=user][data-chat-turn]')) {
        const first = turns[row.dataset.chatTurn]?.first
        const label = first === undefined ? '' : new Date(first).toLocaleTimeString(dateLocale(), { hour: 'numeric', minute: '2-digit' })
        if ((row.dataset.btTime ?? '') === label) continue
        if (label) row.dataset.btTime = label
        else delete row.dataset.btTime
      }
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(paint) }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true })
    const offs = [turnClock.subscribe(schedule), ctx.sessions.list.subscribe(schedule)]
    schedule()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      for (const off of offs) off()
      for (const row of document.querySelectorAll('[data-bt-time]')) delete row.dataset.btTime
    }
  }
  // Composer packs (composer-packs.js): the AI a Bot runs on decides what its composer
  // offers. The model cell draws per Session; the permission cell steps aside (its
  // registration withdrawn) while the Session in the main view runs on an AI whose pack
  // shows another plugin's control there, such as Claude Code's permission modes.
  const packEnv = { registrants: key => ctx.slots.entries(key).map(entry => entry.registrant) }
  const shownSessionId = () => Object.values(ctx.sessions.list.getSnapshot().byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id
  const PackModelCell = packModelCell(packEnv)
  const installPackCell = (key, cell) => {
    const sync = packCellSync({
      register: () => shadow(key, { priority: BOT_PRIORITY }, Nothing),
      wantHost: () => stepsAside({ roster: roster.getSnapshot(), sessionId: shownSessionId(), cell, key, env: packEnv }),
    })
    const offs = [
      roster.subscribe(sync.sync),
      ctx.sessions.list.subscribe(sync.sync),
      composerPacks.source.subscribe(sync.sync),
      ctx.slots.subscribe?.(key, sync.sync),
    ]
    sync.sync()
    return () => {
      for (const off of offs) off?.()
      sync.dispose()
    }
  }
  const installConversation = () => [
    // First on, last off: the page mark the Stage composer rules key on (stage.js), so a Bot
    // composer card is two-row from its first paint, before DSH mounts its input slots (#322).
    () => markConversation(),
    () => installUserTimes(),
    () => installRoomOpeningRail({ roster, sessions: ctx.sessions.list, mainView, openingSessions: ctx.sessions }),
    () => installCompiledStyles(COMPOSER_PACK_CSS, 'composer-packs'),
    () => installCompiledStyles(CONVERSATION_CSS, 'conversation'),
    () => installCompiledStyles(TURN_ERROR_CSS, 'turn-errors'),
    () => installCompiledStyles(QUEUE_CSS, 'queue'),
    () => installMentions(),
    () => installAtMenu(),
    () => installLoginCommand(ctx, { roster, actions, t }),
    () => installNewPartCommand(ctx, { roster, actions, t }),
    () => installAdvancedStyle(),
    installHeader,
    installNativeBotHeader,
    () => shadow('conversation.composer.dock', { id: 'bot-native-note', order: 20, inject: face }, NativeControlsNote),
    () => shadow('conversation.composer.dock', { id: 'bot-review-guard-off', order: 21, inject: face }, GuardOffLine),
    () => shadow('conversation.chat.node', { key: 'assistant-step', priority: BOT_PRIORITY, locale: 'chat', inject: assistantFace }, AssistantCell),
    () => registerSkillActivity(ctx),
    () => shadow('conversation.chat.node', { key: SKILL_ACTIVITY, priority: BOT_PRIORITY, locale: 'chat', inject: face }, SkillActivityCell),
    () => shadow('conversation.chat.node', { key: 'turn-trigger', priority: BOT_PRIORITY, locale: 'chat', inject: openingFace }, TriggerCell),
    () => registerToolActivity(ctx),
    () => shadow('conversation.chat.node', { key: TOOL_ACTIVITY, priority: BOT_PRIORITY, locale: 'chat', inject: face }, ToolActivityCell),
    () => shadow('conversation.chat.node', { key: 'tool-call', priority: BOT_PRIORITY, locale: 'chat', inject: face }, OrderedToolCell),
    () => simpleOnly(() => shadow('conversation.chat.node', { key: 'turn-process', priority: BOT_PRIORITY, locale: 'chat', inject: openingFace }, RoomTurnProcess)),
    // A failed turn shows what the user can do about it instead of the provider's raw text.
    () => shadow('conversation.chat.node', { key: 'turn-error', priority: BOT_PRIORITY, locale: 'chat', inject: openingFace }, FailureCell),
    // DSH's own turn tail stays, so what other plugins add there shows, such as the
    // cards of the files a turn delivered; its copy and branch row is hidden.
    () => shadow('conversation.chat.turnTail', { id: 'bot-turn-separators', order: 1000, inject: openingFace }, RoomTurnTail),
    // A side question is not a transcript row. After its snapshot turn closes it
    // sits on that turn's tail, ahead of the time separator.
    () => shadow('conversation.chat.turnTail', { id: 'bot-btw', order: 800, priority: BOT_PRIORITY, inject: face }, BtwTurnTail),
    () => shadow('conversation.chat.turnTail', { id: 'bot-learning', order: 850, priority: BOT_PRIORITY, inject: face }, LearningTurnTail),
    // While a Bot's chat holds only its greeting, the line under it names its model.
    () => shadow('conversation.chat.turnTail', { id: 'bot-model-line', order: 900, priority: BOT_PRIORITY, inject: face }, ModelLineTail),
    // A Bot with no model in a chat that already holds turns asks for one after the last
    // of them, below that turn's time; a chat with no turn yet asks in the dock (bot-model).
    () => shadow('conversation.chat.turnTail', { id: 'bot-model-choice', order: 1100, priority: BOT_PRIORITY, inject: face }, ModelChoiceTail),
    // A Bot condenses its conversation without telling anyone; the chat keeps showing
    // every message.
    () => shadow('conversation.chat.node', { key: 'question-reply', priority: BOT_PRIORITY, locale: 'chat' }, AnsweredReply),
    () => simpleOnly(() => shadow('conversation.chat.node', { key: 'compaction', priority: BOT_PRIORITY, locale: 'chat' }, CellEmpty)),
    // A Bot chat leaves DSH's context lines (tool updates, injected context) out; a Bot
    // message spliced in mid-turn gets an event line from the step that reads it instead.
    () => simpleOnly(() => shadow('conversation.chat.node', { key: 'context', priority: BOT_PRIORITY, locale: 'chat' }, SkillNoticeCell)),
    ...(canDrawUserMessages() ? ['user', 'steering'].map(key => () => shadow('conversation.chat.node', { key, priority: BOT_PRIORITY, locale: 'chat', inject: face }, UserMessageCell)) : []),
    () => installPackCell('conversation.input.permission', 'permission'),
    () => simpleOnly(() => shadow('conversation.input.plan', { priority: BOT_PRIORITY }, Nothing)),
    // The composer carries no run statistics, and DSH's model picker stays out: a Bot's
    // model lives on the Bot. Omni's own model menu shows it here in every Bot's chat.
    () => shadow('conversation.input.model', { priority: BOT_PRIORITY, inject: face }, PackModelCell),
    // DSH's two stat pills spell every figure out, and an ellipsis cuts them in a Bot's dock.
    // One compact pill stands for both: an Advanced Bot shows it, any other chat shows none.
    () => shadow('conversation.composer.dock', { id: 'activity', order: 0, priority: BOT_PRIORITY, inject: face }, AdvancedStats),
    () => shadow('conversation.composer.dock', { id: 'usage', order: 1, priority: BOT_PRIORITY }, Nothing),
    () => shadow('conversation.composer.dock', { id: 'btw', order: 2, priority: BOT_PRIORITY, inject: face }, BtwDock),
    () => shadow('conversation.input.overlay', { id: 'bot-hermes-retirement', order: -100, inject: face }, RemoteComposerStrip),
    () => shadow('conversation.input.left', { id: 'bot-plus', order: -100, inject: face }, ComposerPlus),
    () => shadow('conversation.input.left', { id: 'bot-permission-chip', order: -99, inject: face }, ComposerPermission),
    () => shadow('conversation.input.left', { id: 'session-read-scope', order: -98 }, ReadScopeControl),
    () => shadow('conversation.input.right', { id: 'bot-voice', order: 100, inject: face }, ComposerVoice),
    () => shadow('conversation.composer', {
      priority: BOT_PRIORITY,
      select: owner => (owner.pendingInteraction?.kind === 'question' ? owner.pendingInteraction : null),
    }, QuestionCard),
    // The team's own tools ask in the team's words (team-approval.js); other tools keep DSH's card.
    () => shadow('conversation.composer', {
      priority: BOT_PRIORITY,
      inject: face,
      select: owner => (isTeamApproval(owner.pendingInteraction) ? owner.pendingInteraction : null),
    }, TeamApproval),
    // shadow's freePriority places each later entry below the earlier ones. Keep this
    // strict selector last so it runs before the generic question and team cards.
    () => shadow('conversation.composer', {
      priority: BOT_PRIORITY - 1,
      select: owner => selectSessionFileApproval(owner.pendingInteraction),
    }, SessionFileApproval),
    () => shadow('conversation.input.dock', { id: 'bot-members', order: -120, inject: face }, MemberDock),
    () => shadow('conversation.input.dock', { id: 'bot-model', order: -110, inject: face }, ModelChoiceDock),
    // The person's own choice of a Bot's level (permission-card.js): raised by this window alone.
    () => shadow('conversation.input.dock', { id: 'bot-permission', order: -108, inject: face }, PermissionChoiceDock),
    // Draws nothing in the dock: it seats a Bot's sign-in row in its transcript (cli-login.js).
    () => shadow('conversation.input.dock', { id: 'bot-cli-login', order: -109, inject: face }, CliLoginConversation),
    () => shadow('conversation.input.dock', { id: 'bot-child-approval', order: -102, inject: face }, ChildApprovalDock),
    () => shadow('conversation.input.dock', { id: 'bot-question', order: -100, inject: face }, QuestionDock),
    () => shadow('conversation.input.dock', { id: 'bot-view', order: -95, inject: face }, WidgetDock),
    () => shadow('conversation.input.dock', { id: 'bot-secret', order: -90, inject: face }, SecretDock),
    () => shadow('conversation.input.dock', { id: 'bot-connector', order: -89, inject: face }, ConnectorDock),
    () => shadow('conversation.input.dock', { id: 'bot-mail', order: -88, inject: face }, MailDock),
    () => shadow('conversation.input.dock', { id: 'bot-suggest', order: -80, inject: face }, SuggestionDock),
    () => shadow('conversation.input.dock', { id: 'bot-handoff', order: -85, inject: face }, HandoffDock),
    () => shadow('conversation.input.dock', { id: 'bot-computer-handoff', order: -84, inject: face }, ComputerHandoffDock),
    () => shadow('conversation.input.dock', { id: 'bot-computer-app', order: -83, inject: face }, AppAccessDock),
    () => shadow('conversation.input.dock', { id: 'bot-learning', order: 850, priority: BOT_PRIORITY, inject: face }, LearningDock),
    // The shell's own queue dock lists every queued inbox row as the user's
    // drafts — including the team's relayed mail. Reusing its id puts ours in
    // its cell; it lists only the sends the user authored (#663).
    () => shadow('conversation.input.dock', { id: 'queue', order: 20, priority: BOT_PRIORITY, inject: queueFace }, QueueDock),
    // Keep the running-model mismatch visible just above the composer while it lasts.
    () => installCompiledStyles(MODEL_SWITCH_CSS, 'model-switch'),
    () => shadow('conversation.input.dock', { id: 'bot-model-switch', order: -70, inject: face }, ModelSwitchNotice),
  ]
  // The return button belongs to neither group: it renders only in Agent mode.
  ctx.effect(() => installCompiledStyles(RETURN_CSS, 'return'), 'ds-bot: return styles')
  ctx.effect(() => installCompiledStyles(COMPUTER_CSS, 'computer'), 'omni-ui: computer styles')
  shadow('sidebar.footer.action', { id: 'bot-return', order: -300, inject: face }, BotReturn)
  ctx.effect(() => installFavicon(), 'ds-bot: Omni tab icon')
  ctx.effect(() => {
    const offs = BUILTIN_PACKS.map(pack => registerComposerPack(pack))
    return () => { for (const off of offs) off() }
  }, 'ds-bot: composer packs')
  currentFace = face
  ctx.effect(() => () => { if (currentFace === face) currentFace = null }, 'ds-bot: face for other Omni plugins')

  // The main view decides `plain`: a DSH Agent Session keeps the Bot shell but
  // withdraws the conversation replacements, so the native dsh page shows. A jump
  // this plugin did not start — the hero's workspace picker or a fork — opens an
  // unowned Session; coming from a DSH Agent Session it is adopted into that Agent.
  ctx.effect(() => {
    let previous
    let observed
    const sync = () => {
      const list = ctx.sessions.list.getSnapshot()
      const main = Object.values(list.byId ?? {}).find(session => (session?.retainedBy?.mainView ?? 0) > 0)?.id
      if (main !== nativeDestination) nativeDestination = undefined
      const snapshot = roster.getSnapshot()
      const bot = snapshot.byId[previous]
      const pendingSource = pendingBot.get(previous)
      const botId = bot?.kind === 'dsh' && currentPart(bot) === previous ? bot.id : pendingSource?.botId
      const destination = list.byId[main]
      const parentId = destination?.parentId ?? destination?.parentSessionId
      const nativeCandidate = main !== undefined && main !== expected && surface.getSnapshot().mode === 'bot'
        && botId !== undefined && snapshot.byId[main] === undefined && snapshot.roomsById[main] === undefined
        && agentOfSession(main) === undefined && destination?.origin !== 'subagent'
        && (destination?.blank === true || parentId === previous)
      const plain = isAgentSessionId(main) || nativeCandidate
      setPlain(plain)
      if (plain) dropPanels()
      if (main !== observed) { navigationRevision += 1; observed = main }
      if (main === previous) return
      const before = previous
      // Clearing a source while native navigation attaches its destination is not
      // a new owner. Keep the source until a real destination arrives.
      if (main !== undefined) previous = main
      const ours = expected !== null && main === expected
      expected = null
      if (ours || main === undefined) return
      // Adoption is a Bot-mode affair: in Agent mode the native sidebar owns
      // navigation, and opening an existing Session there must not pull it in.
      if (surface.getSnapshot().mode !== 'bot') return
      if (pendingBot.has(main)) return
      if (nativeCandidate) {
        const operation = { botId, forkSource: destination?.blank !== true && parentId === before ? pendingSource : undefined }
        pendingBot.set(main, operation)
        nativeDestination = main
        setPlain(true)
        dropPanels()
        // A skipped queued pick carries the last registered source forward; it
        // must not poison the next pick or pretend its own Session was associated.
        operation.done = Promise.resolve(pendingSource?.done ?? before).then(async sourceSessionId => {
          // A selected nonblank fork needs its actual pending parents associated.
          // Follow only this operation chain; unrelated navigation still skips it.
          const current = mainView()
          let required = pendingBot.get(current)
          while (required !== undefined && required !== operation) required = required.forkSource
          if ((current !== undefined && current !== main && required !== operation) || surface.getSnapshot().mode !== 'bot') return sourceSessionId
          await call('bot-session-adopt', { botId, sessionId: main, sourceSessionId })
          operation.awaitingRoster = true
          await pull().catch(quietly('observe Bot adoption'))
          return main
        }).catch(error => {
          console.warn('[ds-bot] bot-session-adopt', error)
          // Failure must not hide a stranded native Session behind Main, and the reason
          // reaches the person even if the native view already moved on.
          if (mainView() === main) chosen = main
          actions.reportError(error, 'bot-session-adopt')
          throw error
        }).finally(() => {
          if (!operation.awaitingRoster || roster.getSnapshot().byId[main] !== undefined
            || ctx.sessions.list.getSnapshot().byId[main] === undefined) clearAdoption(pendingBot, main, operation)
        })
        // A later destination can await this operation; an abandoned one must not
        // leave an unhandled rejection or navigate back on completion.
        void operation.done.catch(() => {})
        adoptionChanged()
        return
      }
      const agentId = before !== undefined ? agentOfSession(before) : undefined
      if (agentId === undefined) return
      if (snapshot.byId[main] !== undefined || snapshot.roomsById[main] !== undefined || agentOfSession(main) !== undefined) return
      // Only a Session this jump created joins the Agent: a blank one from the
      // workspace picker, or a fork of a Session the same Agent owns. An existing
      // Session the user opened from the sidebar keeps its team tools and stays out.
      const row = list.byId[main]
      // A subagent child reports the Agent Session as its parent, but adopting it
      // would steal it from subagent routing — the Host refuses anyway, so skip.
      if (row?.origin === 'subagent') return
      // The client list maps the fork's parent to `parentId`; the raw field is
      // the fallback for shapes that skip the mapping.
      const parent = row?.parentId ?? row?.parentSessionId
      const forkedFromAgent = parent !== undefined && agentOfSession(parent) === agentId
      if (row?.blank !== true && !forkedFromAgent) return
      const operation = { agentId }
      pendingAdopt.set(main, operation)
      setPlain(true)
      adoptionChanged()
      void call('agent-adopt', { agentId, sessionId: main }).then(async () => {
        try { await pull() } catch (error) {
          quietly('observe Agent adoption')(error)
          return
        }
        // Only a successful association may retire the empty source it replaced.
        const next = workspaceOf(main)
        if (list.byId[before]?.blank === true && next !== undefined && workspaceOf(before) !== next) {
          await call('agent-archive', { agentId, sessionId: before }).then(() => pull()).catch(() => {})
        }
      }).catch((error) => {
        clearAdoption(pendingAdopt, main, operation)
        console.warn('[ds-bot] agent-adopt', error)
        // The Session never joined the Agent: the sync puts the team surface
        // back (a Map delete fires no subscription), and the user hears why.
        sync()
        actions.reportError(error, 'agent-adopt')
      })
    }
    const offList = ctx.sessions.list.subscribe(() => {
      sync()
      reconcileAdoptions(ctx.sessions.list.getSnapshot().byId ?? {})
    })
    const offRoster = roster.subscribe(sync)
    sync()
    return () => { offList(); offRoster() }
  }, 'ds-bot: agent surface')
  // The navigation observer marks a native destination pending before the gate classifies it.
  ctx.effect(() => installOnboardingGate(ctx, {
    roster, mainView, sessions: ctx.sessions.list, adoption, hasPendingAdoption,
  }), 'ds-bot: gate Settings onboarding')

  // A reload consumes the marker once. A web reconnect can use the same validated open path.
  let chatReopen
  ctx.effect(() => {
    chatReopen = watchChatReopen({
      roster, sessions: ctx.sessions.list, mainView, isAgentSession: isAgentSessionId, openSession: actions.openSession,
    })
    return () => { chatReopen.dispose(); chatReopen = undefined }
  }, 'ds-bot: keep the open chat across a DSH restart')

  ctx.effect(() => {
    const groups = surfaceGroups({ shell: installShell, conversation: installConversation }, {
      onError: (_group, error) => actions.reportError(new Error(t('Bot mode could not be set up here: {error}', { error: error?.message ?? String(error) })), 'surface'),
    })
    // A shadow step can mount "successfully" with nothing registered: when a
    // slot's inject callback throws inside the host, the host cancels the
    // declaration's subscription but the step's disposer still counts the group
    // as mounted. After the shell goes on, check that its sidebar entry really
    // landed; remount a few times when it did not (cold start race).
    let verifyTimer = 0
    let verifyAttempts = 0
    const verifySidebar = () => {
      if (!groupsFor(surface.getSnapshot()).shell) return
      let landed = false
      let declared = true
      try {
        landed = ctx.slots.entries('sidebar.workspaces').some(entry => entry.component === TeamSidebar)
        declared = ctx.slots.spec?.('sidebar.workspaces') !== undefined
      } catch {
        declared = false
      }
      if (landed) return
      if (!declared) {
        // The slot itself is not declared yet; keep watching for a while.
        if (verifyAttempts < 20) {
          verifyAttempts += 1
          verifyTimer = setTimeout(verifySidebar, 250)
        }
        return
      }
      if (verifyAttempts >= 3) return
      verifyAttempts += 1
      console.warn('[ds-bot] sidebar entry missing after shell mount; remounting')
      groups.remount('shell')
      verifyTimer = setTimeout(verifySidebar, 250)
    }
    const reconcile = () => {
      groups.reconcile(groupsFor(surface.getSnapshot()))
      clearTimeout(verifyTimer)
      verifyAttempts = 0
      verifyTimer = setTimeout(verifySidebar, 250)
    }
    reconcile()
    if (surface.getSnapshot().mode === 'bot') ensureBotHome()
    const unsub = surface.subscribe(reconcile)
    return () => {
      unsub()
      clearTimeout(verifyTimer)
      groups.dispose()
    }
  }, 'ds-bot: surface')
  ctx.effect(() => {
    const connection = ctx.get('connection')?.state
    const update = installSelfUpdate({
      readStatus: actions.selfUpdateStatus,
      startUpdate: actions.startSelfUpdate,
      connection,
      onStatus: selfUpdateStatusSource.set,
      desktop: window.dshDesktop?.protocolVersion === 1,
      keepChat(active, restore) {
        if (active) armUpdateReopen(chatReopen?.getPending() ?? mainView())
        else {
          const id = endUpdateReopen(restore)
          if (id !== null) chatReopen?.setPending(id)
        }
      },
    })
    selfUpdate = update
    return () => {
      disposeBakedPets()
      update?.dispose()
      if (selfUpdate === update) selfUpdate = null
    }
  }, 'ds-bot: web self-update')
}
