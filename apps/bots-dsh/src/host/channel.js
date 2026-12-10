import { HERMES_REMOTE_NOTICE, RETIREMENT_DETAIL } from '../shared/hermes-retirement.js'
// Client channel: the team view the browser renders, and the POST /api/omni-ui endpoints.
import { teamToolOf } from './approvals.js'
import { DENY_MAX, isTerminalToolName } from './tool-deny.js'
import { FILE_TOOLS, filesDenyMirror, filesMirrorState, switchPatch, switchesOf } from '../shared/computer-settings.js'
import { createHash, randomUUID } from 'node:crypto'
import { withGrantHold } from './grants.js'
import { shellHoldModelOf } from '../shared/routes.js'
import { carriesLegacyOmniStrip, coverLegacyOmni, fullAccessSeat, hasLegacyOmniCoverage, holdsOrchestratorRole, releaseLegacyOmni } from './positions.js'
import { registryAttachment } from '../shared/roles.js'
import { createSpaceReads } from './agent-space.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { AGENT_ACCESS_PROVENANCE_RECORD, MCP_PATH, AGENT_TOOLS, botConfig, roomConfig, createAgentAccess } from './agent-access.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { install as installBtw } from './btw.js'
import { createPrivacy } from './privacy.js'
import { createPets } from './pets.js'
import { createPetStudio } from './pet-studio/studio.js'
import { CODE_REFUSED } from './cli-login.js'
import { install as installSide } from './side.js'
import { handoffReply, questionReply, viewReply } from './parts.js'
import { validateViewAnswer } from 'deep-view/core'
import { previewText } from '../shared/plain-text.js'
import { effectiveMarkOf } from '../shared/native-tools.js'
import { normalizeAddressList } from './browser/address-policy.js'
import { revokeWindowProof, windowProof } from './desktop-window.js'
import { isWindowEndpoint } from './extend.js'
import { appBrowserBridge, COLORS, EXTRA_COLORS, IMAGE_ROUTE, inWebHost, PET_CODEX_ROUTE, PET_ROUTE, ROUTE, SOURCE_KIND } from './constants.js'
import { nativeWorkersView } from './native-workers.js'
import { installRoles } from './roles.js'
import { ROLES_OFF_REASON } from '../shared/roles.js'
import { SOLVER_ROLE_ID } from '../shared/solver-method.js'
import { CHECK_READ_ONLY, newerCheckedCandidate, savedCheckSummary } from './self-update-check.js'
import { readUpdateRecovery } from './self-update-recovery.js'
import { rollbackCapable, supervisorOf } from './self-update.js'
import { appVersions } from './app-versions.js'
import { promptingEndpoint } from './caller-policy.js'
import { callerService, multiuserMode } from './multiuser.js'
import { callerJson } from './caller-routes.js'
import { isSkillEndpoint, SKILL_PERSON_ONLY } from './skill-library.js'
import { peopleOf } from './people.js'
import { claimGrant } from './approvals.js'
import { bindTicketDesk, createTicketDesk } from './grant-ticket.js'
import { isSolverLooks } from '../shared/solver-look-policy.js'
import { SOLVER_WEARS, solverDefaultShape } from '../shared/solver-looks.js'
import { isGuardGroupRefusal, refusal } from './refusal.js'
import { tokenProviders } from './secrets.js'
import { cloudOwner, cloudWorkspace, createBitwardenSetup, forwardedPrincipal, OWNER_ONLY, SECRETS_MANAGER, SETUP_LOCAL_ONLY, tokenAction } from './bitwarden-cloud.js'

const publicBot = bot => {
  if (!bot || (!Object.hasOwn(bot, 'waitingRole') && !Object.hasOwn(bot, 'reviewerMade') && !Object.hasOwn(bot, 'reviewerModelChoices'))) return bot
  const { waitingRole, reviewerMade, reviewerModelChoices, ...view } = bot
  return view
}

// The pinned Omni provider trims these Files tools; the rest still depend on
// host restrictions, including an owner's full Files-off switch.
const LEGACY_OMNI_FILE_TRIM = new Set(['read', 'write', 'edit', 'glob', 'grep'])
const STAGED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const STAGED_MS = 30 * 60_000
const VOICE_ACTIONS = new Set(['voice-pane', 'voice-wait', 'voice-spoken'])

const LANGUAGES = {
  zh: 'Chinese (简体中文)',
  'zh-tw': 'Traditional Chinese (繁體中文)',
  'zh-hk': 'Traditional Chinese (繁體中文)',
  'zh-mo': 'Traditional Chinese (繁體中文)',
  'zh-hant': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  es: 'Spanish (Español)',
  fr: 'French (Français)',
  de: 'German (Deutsch)',
}
const RUN_STATS = ['sessionStats', 'tokenUsage', 'contextPressure']
// Where the English interface allows an MCP server: the words the Bot names until a browser
// reports its own (rt.allowPlace below).
const DEFAULT_ALLOW_PLACE = 'Settings > Capabilities > Allow'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
// Programming and file system errors are Omni's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
const isInternal = error => error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
  || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
const MEMORY_LIMIT_SCOPES = new Set(['group', 'bot', 'team'])
const MEMORY_LIMIT_MIN = 1_000
const MEMORY_LIMIT_MAX = 200_000

export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  return isInternal(error) ? 'bot/internal' : 'bot/refused'
}
// The codes whose message this code itself wrote for the user. A provider or file
// system error carries no such code, so its message is never answered.
const exposition = error => (typeof error?.code === 'string' && /^(?:bot|memory)\//.test(error.code) ? error.code : undefined)
// The error's kind, for a log line and a reply: a code or a class name, never text
// that can carry a path, a request or a key.
const errorKind = error => [error?.code, error?.name].find(value => typeof value === 'string' && /^[\w./-]{1,40}$/.test(value)) ?? 'error'

export function install(rt) {
  const { mint, desk } = createTicketDesk(rt.ctx.connection)
  bindTicketDesk(rt, desk)
  installBtw(rt)
  installSide(rt)
  const { ctx, state } = rt
  const browserSend = new AsyncLocalStorage()
  ctx.on('connection/request', async (req, res, next) => {
    if (req.method !== 'POST' || req.url?.split('?')[0] !== ROUTE) return next()
    const connection = ctx.connection
    const peer = rt.humanSecretAdmission?.browserPeer(connection, req)
    if (peer === undefined) return next()
    let open = true
    const current = () => open && !peer.signal.aborted && !res.destroyed
      && rt.humanSecretAdmission?.browserPeer(ctx.connection, req) === peer
    try { return await browserSend.run(current, next) } finally { open = false }
  })
  installRoles(rt)
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    rt.roleRuntime?.event?.(sessionId, event, session)
    rt.publishChatEvent?.(sessionId, event)
  })

  // The DSH interface language of the last browser that asked for the team.
  let uiLocale
  rt.uiLocale = () => uiLocale
  rt.uiLanguage = () => {
    if (uiLocale === undefined) return undefined
    const lower = uiLocale.toLowerCase()
    return LANGUAGES[lower] ?? LANGUAGES[lower.split('-')[0]] ?? uiLocale
  }
  // Where the user allows an MCP server, in that browser's words (places.js builds it from the
  // interface's own strings, "Configurações > Recursos > Permitir" in pt-BR), so the Bot names
  // the place as the user sees it. Until a browser says, the English interface's words.
  // The reported words are stripped, not rewritten: invisible format marks (Cf: zero-width
  // spaces, bidi controls such as U+202E, the BOM; also U+200D, so an emoji ZWJ sequence
  // splits) and line and paragraph separators (Zl U+2028, Zp U+2029) are removed and nothing
  // is put in their place; the rest is trimmed. Text that still holds a control character (Cc,
  // a newline or tab) is not one short line and is ignored whole, keeping the previous words;
  // so is anything empty or over 120 characters after the strip. So allowPlace() never holds
  // a Cc, Cf, Zl or Zp character.
  let uiAllowPlace
  rt.allowPlace = () => uiAllowPlace ?? DEFAULT_ALLOW_PLACE

  // Photos staged by `stage-image`, kept until the message that names them is sent.
  const staged = new Map()
  const ok = value => ({ ok: true, value })
  const okBot = bot => {
    const { reviewTrack, ...view } = publicBot(bot)
    return ok({ ...view, effectiveSwitches: rt.effectiveBotSwitches(bot) })
  }
  const fail = (message, code = 'bot/error', reason, endpoint) => ({
    ok: false,
    error: { code, message, details: {},
      ...(isGuardGroupRefusal({ code, reason })
        || (code === 'bot/refused' && (['needs-new-conversation', 'reply-running', ROLES_OFF_REASON].includes(reason)
          || endpoint === 'vault-login' && reason === 'code'
          || endpoint === 'bitwarden-setup' && typeof reason === 'string' && /^setup-[a-z]+$/.test(reason)))
        ? { reason } : {}) },
  })
  // Keep native holds and releases for one Bot in order across all browser controls.
  const browserChanges = new Set()
  async function changeBrowser(botId, body, change) {
    if (browserChanges.has(botId)) return fail('Control of this browser is already changing. Try again.', 'bot/refused')
    const clientId = body.viewClientId ?? rt.browserChannel?.nativeClient()
    if (clientId === undefined && !appBrowserBridge()) return change()
    const holdView = held => rt.browserChannel.holdView(clientId, botId, held)
    browserChanges.add(botId)
    try { return await change(holdView) } finally { browserChanges.delete(botId) }
  }
  const runningOf = (bot) => {
    try {
      if (rt.hostOwned?.(bot)) return {}
      // A pick names the model before the Session takes it. This reading would show a switch
      // the person did not see the chat make (#1319).
      if (rt.pickingModel?.(bot.id) || rt.switchingChat?.(bot.id)) return {}
      const sessionId = rt.chatOf(bot.id)
      const agent = ctx.get?.('agents')?.get?.(sessionId)
      let selection
      if (agent != null) selection = agent.model?.current?.()
      else {
        selection = rt.recordedModelSelection?.(sessionId)
        if (selection === undefined) {
          const session = ctx.sessions?.list?.().find(session => session.id === sessionId)
          if (session !== undefined) selection = ctx.get?.('sessionProjections')?.snapshot(session, ['modelSelection']).values.modelSelection?.next
        }
      }
      if (typeof selection?.provider !== 'string' || typeof selection?.model !== 'string') return {}
      // The attached serve answers on its one row whatever ref the chat carries
      // (models.js applyModel keeps a carried route; remote-chat-adapter.js serves rows[0]).
      // Once the Bot's pick is that row, the chat runs on the row, not on the carried-over ref:
      // reporting the old ref here would label the chat and every answer with a model the Bot
      // is no longer on, and keep the switch notice up beside it.
      const carried = selection.provider === 'hermes-remote' && bot.model === 'hermes-remote/attach'
      return {
        runningModel: carried ? 'hermes-remote/attach' : `${selection.provider}/${selection.model}`,
        ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort !== '' ? { runningEffort: selection.reasoningEffort } : {}),
      }
    } catch { return {} }
  }
  rt.runningOf = runningOf
  const ownTools = ref => rt.ownToolsRoute?.(ref) === true
  // Antigravity's Details lines (#1564), from acp-dsh's `nativeOffNotes`: the agy version native
  // tools off was checked on when another runs, and whether its home holds hooks or plugins (an
  // OFF start refuses) with the Switch account way out. Read once per view build (a build is
  // synchronous: the read is kept until the next microtask); a failure, an older acp-dsh, another
  // agent or a hidden row (`unoffered`, `multiuser`) has none.
  let agyNotesRead
  const agyNotes = () => {
    if (agyNotesRead === undefined) {
      let notes
      try { notes = ctx.get?.('acpAgents')?.nativeOffNotes?.('acp-antigravity') } catch { notes = undefined }
      agyNotesRead = { notes }
      queueMicrotask(() => { agyNotesRead = undefined })
    }
    return agyNotesRead.notes
  }
  const antigravityNotes = (bot, block = rt.nativeToolsBlock(bot)) => {
    if (effectiveMarkOf(bot) !== 'acp-antigravity' || block === 'unoffered' || block === 'multiuser') return {}
    const notes = agyNotes()
    if (notes === null || typeof notes !== 'object') return {}
    return {
      ...(typeof notes.unchecked === 'string' ? { nativeToolsUnchecked: notes.unchecked } : {}),
      ...(notes.hooks === true ? { nativeToolsHooks: true } : {}),
      ...(notes.plugins === true ? { nativeToolsPlugins: true } : {}),
      ...(notes.fresh === true ? { nativeToolsFresh: true } : {}),
      ...(notes.skillsUnavailable === true ? { nativeToolsSkillsUnavailable: true } : {}),
    }
  }
  // Models come from DSH, not state.json, so a provider added in Harness settings
  // changes the view without a new revision. So do the permission presets DSH offers and
  // the Bots and groups whose Auto runs as workspace-write (permissions.js).
  // Per served model ref, the native-tools block a Bot the person makes there now reads (null:
  // none), for the New Solver dialog's tick (RFC 0048). Read only, never stored; built once per
  // answer for both the comparison and the view.
  const nativeToolsNewMap = () => Object.fromEntries(rt.cachedCatalog().map(entry => [entry.ref, rt.nativeToolsNewBotBlock(entry.ref) ?? null]))
  const modelsKey = (newBlocks = nativeToolsNewMap()) => [
    rt.cachedCatalog().map(entry => [
      entry.ref, entry.needsKey ? '!' : '', entry.needsSignIn ? '?' : '',
      entry.needsAccount ? '~' : '', entry.covered ? '=' : '',
      entry.via ? `@${entry.via}` : '',
      entry.reasoning ? `:${JSON.stringify(entry.reasoning)}` : '',
    ].join('')).join(','),
    rt.cachedDefault() ?? '', rt.cachedBackground?.() ?? '', rt.permissionKey?.() ?? '',
    rt.modelsEpoch?.() ?? 0,
    Object.values(state.bots).map(bot => [bot.nativeTools === true || rt.nativeToolsDefaultOn?.(bot) === true, rt.nativeToolsBlock(bot) ?? ''].join('/')).join(','),
    // Antigravity's Details lines (the checked agy version, hooks, plugins, Switch account).
    Object.values(state.bots).map(bot => {
      const notes = antigravityNotes(bot)
      return [notes.nativeToolsUnchecked ?? '', notes.nativeToolsHooks ? 1 : 0, notes.nativeToolsPlugins ? 1 : 0,
        notes.nativeToolsFresh ? 1 : 0, notes.nativeToolsSkillsUnavailable ? 1 : 0].join('')
    }).join(','),
    // Which models run their own tools whatever the Denied tools say (#2026): Codex can measure
    // a model as kept with no new revision.
    rt.cachedCatalog().map(entry => ownTools(entry.ref) ? 1 : 0).join(''),
    Object.values(state.bots).map(bot => ownTools(bot.model ?? bot.appliedModel) ? 1 : 0).join(''),
    // Fresh reads each poll catch selection changes and Agents appearing or going, without a listener or state revision.
    Object.values(state.bots).map(bot => {
      const running = runningOf(bot)
      return running.runningModel === undefined ? '' : `${bot.id}=${running.runningModel}:${running.runningEffort ?? ''}`
    }).join(','),
    // What installed.js last said about each Bot's crew plugin (below): a change there is a
    // new view even when the team's revision and the models did not move. Each window keeps
    // its own modelsKey, so every window catches up, and a restarted host compares it too.
    installationKey(),
    // Only the blocked refs: a flip between none and a block adds or removes an entry.
    Object.entries(newBlocks).filter(([, block]) => block !== null).map(([ref, block]) => `${ref}=${block}`).join(','),
  ].join('|')
  // What the client draws for each Bot: the saved Bot plus what DSH says about the plugin
  // that runs it (installed.js). A crew Bot whose plugin is missing is not an idle Bot.
  const installationKey = () => Object.values(state.bots).map((bot) => {
    const installation = rt.installationOf?.(bot)
    return `${bot.id}:${installation?.installed === false ? `0:${installation.reason}` : '1'}`
  }).join('|')
  const retirementView = () => {
    const connection = state.prefs?.hermesRemote
    const bot = rt.botOf(connection?.pairedBotId)
    const computer = connection?.ssh?.host || connection?.address
    return { id: HERMES_REMOTE_NOTICE, reason: RETIREMENT_DETAIL,
      ...(bot && computer ? { pairing: { bot: bot.name, computer } } : {}) }
  }
  const positionView = (ownerOnly = true) => ({
    remoteHermes: { shown: rt.hermesRemote?.shown() === true },
    chiefId: rt.chiefOf?.() ?? null,
    positionReadiness: rt.positionReadiness?.() ?? null,
    positionReadinessDetail: rt.positionReadiness?.() == null ? null : rt.positionCredentialReason?.() ?? null,
    teams: state.teams ?? {},
    ...(ownerOnly ? { migrationNotices: [
      ...(rt.migrationNoticesView?.() ?? []),
      ...(rt.hermesRemote?.shown() === true && state.prefs?.hermesRemoteNotice?.dismissed !== true ? [retirementView()] : []),
    ] } : {}),
    chiefRecovery: rt.chiefRecovery?.() ? {
      reason: rt.positionCredentialReason?.() ?? 'Pick the chief again.',
      choices: Object.values(state.bots).filter(bot => !bot.private).map(({ id, name }) => ({ id, name })),
    } : null,
  })
  const stripNonOwner = (obj, ownerOnly) => {
    if (!ownerOnly) delete obj.migrationNotices
    return obj
  }
  const view = (roles, newBlocks = nativeToolsNewMap(), ownerOnly = true) => stripNonOwner({
    revision: state.revision,
    workspaceId: state.workspaceId ?? null,
    // `mainBotId` is the first Main Bot, which the sidebar shows as its tile.
    mainBotId: state.mainBotIds[0] ?? null,
    mainBotIds: state.mainBotIds,
    // What other Omni plugins add to the view (extend.js): the automations, for one.
    ...rt.extended.view(),
    ...positionView(ownerOnly),
    // Tasks a Bot started (agents.js), for their live cards in the chat.
    tasks: Object.fromEntries(Object.entries(state.tasks ?? {}).map(([id, task]) => {
      const { title, from, at, status, said, tool, steps, endedAt, summary } = task
      return [id, { title, from, at, status, said, tool, steps, endedAt, summary }]
    })),
    // `sessionId` is the Bot's current own-chat part; `parts` its earlier ones.
    // `waiting`: the Bot holds its greeting until the user picks its model or fixes
    // what failed it. `blocked`: the facts of a failure only the user can fix (turns.js).
    // `adoptionHistoryMatches` (adopted originals only): rollback's history guard
    // (agents.js rollbackAdoption) would pass, so the menu offers rollback only then.
    // `installed`/`reason` come from installed.js: a false `installed` means the plugin
    // that runs this kind is missing, switched off or did not load, and the Bot cannot run.
    bots: Object.values(state.bots).map(source => {
      const { segments, kickoff, reviewTrack, ...bot } = publicBot(source)
      const history = segments?.findLast(part => part.hermesMoveTo !== undefined)
      const remoteHermesHistory = history?.hermesHistory === true ? history.sessionId : undefined
      const tail = rt.chatTail(rt.chatOf(bot.id))
      const nativeToolsBlock = rt.nativeToolsBlock(bot)
      const agyNotes = antigravityNotes(bot, nativeToolsBlock)
      return {
        ...bot, ...(remoteHermesHistory === undefined ? {} : { remoteHermesHistory }), chief: rt.isChief?.(bot.id) === true, teams: [], effectiveSwitches: rt.effectiveBotSwitches(bot), ...(rt.installationOf?.(bot) ?? { installed: true }), sessionId: rt.chatOf(bot.id), parts: (segments ?? []).map(segment => segment.sessionId), cleanParts: (segments ?? []).filter(segment => segment.cleanPart === true).map(segment => segment.sessionId), ...(kickoff ? { waiting: true } : {}),
        ...(source.waitingRole?.id === SOLVER_ROLE_ID ? { canCancelSolverWait: true } : {}),
        ...(bot.dshAgentId === undefined ? {} : { adoptionHistoryMatches: rt.adoptionHistoryMatches(bot.id) }),
        ...rt.permissionFallbackOf('bot', bot),
        ...rt.autoViewOf?.(bot),
        ...runningOf(bot),
        ...(nativeToolsBlock === undefined ? {} : { nativeToolsBlock }),
        // A default ON reads as the switch ON (native-tools.js nativeByDefault).
        ...(rt.nativeToolsDefaultOn?.(source) === true ? { nativeTools: true, nativeToolsAgent: effectiveMarkOf(source) } : {}),
        ...agyNotes,
        ...(ownTools(bot.model ?? bot.appliedModel) ? { ownTools: true } : {}),
        // A Solver's last delivery: which review the host saw (review-mark.js).
        ...rt.reviewMarkOf?.(bot, reviewTrack),
        // A guarded Solver waiting for its plan's verdict: since when (review-guard.js).
        ...rt.reviewGuardViewOf?.(bot, reviewTrack),
        ...rt.solverStatusOf?.(bot, reviewTrack),
        ...(tail ? { lastAt: tail.lastAt, preview: tail.preview } : {}),
      }
    }),
    // `sessionId` is the group's own Session's current part, `ownParts` its earlier
    // ones; `parts` the members' hidden group Sessions and their earlier segments,
    // for usage. `lateRounds` and `relays` are what an older team's rooms may still hold.
    rooms: Object.values(state.rooms).map(({ log, seen, paused, sessions, segments, parts: ownParts, scoped: _scoped, legacySpeakers: _legacySpeakers, legacyUnproven: _legacyUnproven, ...room }) => {
      const parts = [...Object.values(sessions ?? {}), ...Object.values(segments ?? {}).flat().map(segment => segment.sessionId), ...(ownParts ?? []).map(segment => segment.sessionId)]
      const last = (log ?? []).filter(line => line.kind === undefined).at(-1)
      // The row's one line: the start of the last message, without its markdown marks (#1155).
      const said = last ? previewText(last.text) : ''
      return { ...room, sessionId: rt.sessionOfRoom(room), ownParts: (ownParts ?? []).map(segment => segment.sessionId), parts, ...rt.permissionFallbackOf('room', room), ...(last ? { lastAt: last.time } : {}), ...(said ? { preview: last.who === 'User' ? said : `${last.who}：${said}` } : {}) }
    }),
    // Deleted private Bots whose folder, memory and chats stay closed to the others.
    privateArchives: rt.archivesView(),
    // Deleted Sessions whose composer state this page removes, then names (`drafts-swept`).
    ...(state.draftSweep?.length > 0 ? { draftSweep: state.draftSweep } : {}),
    exchangeTurns: state.exchangeTurns,
    questions: state.questions,
    views: state.views ?? {},
    closedCards: state.closedCards ?? {},
    // Aside answers of each Bot's current part, newest first. Not part of the
    // model-visible history; earlier parts send their cards on their own pages.
    btwCards: rt.btwView?.() ?? {},
    // Browser holds (handoffs and takeovers) per Bot, so the phone can show
    // the same cards the desktop toolbar shows.
    browserHolds: rt.browserChannel?.holdSnapshot?.() ?? {},
    // Each Bot's side chats, in creation order. The answers never join the
    // model-visible history; the side panel reads them here.
    sideChats: rt.sideView?.() ?? {},
    // The DSH bots (`kind: 'dsh'`) and the tasks record (`kind: 'tasks'`): plain dsh
    // Sessions, not Bots.
    agents: Object.values(state.agents).filter(agent => agent.adoptedBotId === undefined && agent.pendingCreation !== true),
    // Sidebar sections that group Bots, group chats and the DSH Agent by workflow.
    sections: state.sections ?? [],
    // Key names and who may use them; values never leave the host.
    secrets: rt.secretsView(),
    capabilities: rt.capabilityLibraryView(),
    secretRequests: state.secretRequests ?? {},
    connectorRequests: state.connectorRequests ?? {},
    mailRequests: state.mailRequests ?? {},
    colors: [...COLORS, ...EXTRA_COLORS],
    // `ownTools`: the model runs its own tools whatever the Bot's Denied tools say (#2026).
    models: rt.cachedCatalog().map(entry => ownTools(entry.ref) ? { ...entry, ownTools: true } : entry),
    defaultModel: rt.cachedDefault() ?? null,
    backgroundModel: rt.cachedBackground?.() ?? null,
    permissions: rt.permissionCatalog?.() ?? null,
    newBotPermission: rt.newBotPermission?.() ?? null,
    nativeToolsNew: newBlocks,
    modelsKey: modelsKey(newBlocks),
    prefs: state.prefs,
    roles,
    // Whether a Desktop window should serve Bot browser reads (see browser.js).
    browser: rt.browserEnabled,
    // Each Bot's saved tabs (browser/tabs.js): the panel lists them in the Automagik app.
    browserTabs: rt.browserTabsView?.() ?? {},
    // False when config.memory turns memory off: no Memory row or panel.
    memory: rt.memoryEnabled !== false,
    // Set while another dsh host holds the team (store.js): why this one cannot change it.
    readOnly: rt.readOnly() ?? null,
    // Which selector routes each bot type may use (shared/routes.js); absent: all three.
    ...(rt.routePolicy === undefined ? {} : { routePolicy: rt.routePolicy }),
    // The computer-use switch, the provider it mounts, and each Bot's level and app grants.
    computer: rt.computerView?.() ?? { enabled: false },
  }, ownerOnly)
  const currentView = async (ownerOnly = true) => view(await rt.roleRecordsView(), undefined, ownerOnly)
  // What changes without a new revision, sent with every state answer. `learning`:
  // each Bot's pending skill proposals; `learningSettled`: the answered ones of its
  // current chat part. `memoryNews`:
  // per Bot or group chat, its latest memory change; `memoryReviews`: memory reviews waiting or
  // running; `work`: per Bot, the turn it runs and its tool; per group, the members whose
  // turn there runs; the approvals waiting; permission stops; per Bot, who it waits for to hand back work;
  // and per Session, when its running turn began.
  // Claude Code's native subagents, per Bot (native-workers.js): acp-dsh's run groups each
  // subagent's calls under its Agent/Task call; the sidebar draws them under the Bot's row.
  const nativeWorkers = () => {
    let acp
    try { acp = ctx.get?.('acpAgents') } catch { acp = undefined }
    return nativeWorkersView(rt, acp)
  }
  const live = (roles, roleRuntime, vaultInstalled, ownerOnly = true) => ({
    activity: rt.activityView(),
    roomActivity: rt.roomActivityView?.() ?? {},
    // The web self-update holds new work (update-hold.js): the composer says so.
    updateHold: rt.updateHoldView?.() === true,
    work: { bots: rt.workView(), rooms: rt.roomWorkView(), approvals: rt.approvalsView({ ownerOnly }), grants: rt.grantsView?.() ?? [], withdrawn: rt.withdrawnView?.() ?? [], unanswered: rt.unansweredView?.() ?? [], stops: rt.stopsView?.() ?? [], waiting: rt.waitingView?.() ?? {}, turns: rt.turnsView?.() ?? {}, failed: rt.failedView?.() ?? {}, failures: rt.failureCounts?.() ?? {}, steered: rt.steeredView?.() ?? {}, noting: rt.notingView?.() ?? {}, models: rt.modelStateView?.() ?? {}, native: nativeWorkers() },
    memoryNews: rt.memoryNews(),
    memoryReviews: rt.memoryReviews(),
    learning: rt.learningView(),
    learningSettled: rt.learningSettledView(),
    connectors: rt.connectorsView(),
    secretSources: { ...rt.secretSourcesView(), store: rt.secretStoreView?.() },
    secretSourcesPresent: rt.secretSourcesPresent(),
    vaultInstalled,
    capabilityStatuses: rt.capabilityStatusesView(),
    inbox: rt.inboxView?.({ ownerOnly }) ?? null,
    ...rt.extended.live(),
    // Per Bot whose model menu a plugin owns, that menu (host-models.js); absent otherwise.
    ...rt.hostModelsView?.(),
    // Per plan route whose Bots wait for its CLI (subscription-move.js), why; absent otherwise.
    ...rt.subscriptionWaitingView?.(),
    // Channels moved to their own plugin: a team linked to an Omni (omni.json, which that
    // plugin keeps, or the older omni.url on this row) whose DSH has only this plugin
    // learns where they went.
    channelsMoved: ctx.get?.('omniChannels') === undefined && (typeof rt.config?.omni?.url === 'string' || existsSync(join(rt.home, 'omni.json'))),
    // Whether the channels plugin operates an Omni here. Then a Bot that operates it (every
    // Main Bot, and the Omni Bot) works through Omni's tools and has no computer: that plugin
    // takes DSH's shell and file tools from its Sessions (omni-channels-dsh grants.js
    // operatesHere). Its runtime is its own child of this one, so it is read from the service.
    omniLinked: omniLinked(),
    // Computer use live state: per-Bot control, leases, pending app cards and holds.
    // Named apart from the state view's `computer`: the live answer merges into the
    // same object and would wipe its `enabled` and `provider` fields.
    computerLive: rt.computerLive?.() ?? {},
    roleCatalog: rt.roleCatalogView(),
    roleDetails: rt.roleDetailsView(),
    roleRuntime,
    roleRuntimeByRole: rt.roleRuntime.viewByRole(),
    roleProviders: rt.roleRegistry.all().map(({ id, name, version, tools, capabilities, order }) =>
      ({ id, name, version, tools, capabilities, order })),
    // File checks may change a record's status without a state write.
    roles,
  })
  const omniFileLinked = () => typeof rt.config?.omni?.url === 'string' || existsSync(join(rt.home, 'omni.json'))
  const legacyOmniHistory = () => (state.legacyOmniFromRetired !== true
    && (state.positionsFrom?.omni?.linked === true || (state.positionsFrom?.omni?.operators?.length ?? 0) > 0))
    || Object.values(state.bots).some(bot => bot?.legacyOmniCovered === true)
  const readOmniLink = () => {
    try {
      const channels = ctx.get?.('omniChannels')
      if (channels === undefined || channels === null) return false
      return Boolean(channels.omniNamed?.() ?? channels.config?.omni?.url)
    } catch {
      return undefined
    }
  }
  rt.positionOmniLink = () => {
    try {
      if (ctx.get?.('omniChannels') == null && (legacyOmniHistory() || omniFileLinked())) return undefined
      return readOmniLink()
    } catch {
      return undefined
    }
  }
  ctx.on('internal/service', name => {
    if (name === 'omniChannels') return rt.refresh()
      .then(() => rt.refreshPositionTools())
      .catch(error => rt.warn('ds-bot: checking Omni linkage failed: %s', error))
  })
  const omniLinked = () => readOmniLink() === true
  rt.omniLinked = omniLinked
  const omniProvider = () => {
    try { return ctx.get?.('omniChannels') } catch { return undefined }
  }
  rt.positionOmniProvider = () => {
    const provider = omniProvider()
    if (typeof provider?.omniNamed !== 'function') return undefined
    // This is the measured legacy policy used for coverage. The linked service
    // may additionally report its installed identity.
    return { policy: 'omni-channels-legacy',
      ...(typeof provider.version === 'string' ? { version: provider.version } : {}),
      identity: omniPolicyIdentity(provider) ?? null }
  }
  const omniConfirmedUnlinked = () => rt.positionOmniProvider() !== undefined
    && readOmniLink() === false
    && !omniFileLinked()
  rt.omniConfirmedUnlinked = omniConfirmedUnlinked
  const omniPolicyIdentity = service => {
    try {
      if (!service || !Object.hasOwn(service, 'operatorPolicyIdentity')) return undefined
      const identity = service.operatorPolicyIdentity?.()
      const fields = ['version', 'source', 'archive']
      if (!identity || !fields.every(key => typeof identity[key] === 'string'
        && identity[key].length > 0 && identity[key].length <= 128)) return undefined
      return Object.fromEntries(fields.map(key => [key, identity[key]]))
    } catch { return undefined }
  }
  const sameOmniIdentity = (left, right) => left !== undefined && right !== undefined
    && JSON.stringify(left) === JSON.stringify(right)
  let handoffInProgress = false
  let incompleteHandoff
  const operatorPolicyReady = operator => {
    if (incompleteHandoff && incompleteHandoff.botId === operator.botId && incompleteHandoff.linkAttempt === operator.linkAttempt) return false
    try {
      const service = omniProvider()
      return sameOmniIdentity(omniPolicyIdentity(service), operator.provider)
        && Object.hasOwn(service, 'operatorPolicyReady')
        && service.operatorPolicyReady?.(operator.linkAttempt, Object.freeze({
          botId: operator.botId, version: operator.version, linkAttempt: operator.linkAttempt,
          provider: Object.freeze({ ...operator.provider }),
        })) === true
    } catch { return false }
  }
  rt.omniRolePolicyReady = id => !handoffInProgress && state.positions === 1 && state.omniOperator?.botId === id
    && rt.hasCommittedRole?.(id, 'omni') === true
    && !Object.values(state.bots).some(bot => bot.id !== id && Array.isArray(bot.roles) && bot.roles.some(pin => pin?.id === 'omni'))
    && rt.roleRegistry?.of('omni')?.version === state.omniOperator.version
    && operatorPolicyReady(state.omniOperator)
    && rt.teamAvailable?.() === true && (rt.stateWriteProof?.() ?? 'steady') === 'steady'
  // The chief (any Main Bot) and an Orchestrator keep full access: never a legacy operator.
  const fullAccess = id => fullAccessSeat(state, id)
  rt.fullAccessSeat = fullAccess
  const legacyOperator = id => {
    const bot = rt.botOf(id)
    return bot !== undefined && bot.kind === 'omni' && !fullAccess(id) && !rt.omniRolePolicyReady(id)
  }
  const legacyOmniRecorded = id => !fullAccess(id) && ((state.legacyOmniFromRetired !== true
    && state.positionsFrom?.omni?.operators?.includes(id) === true)
    || rt.botOf(id)?.legacyOmniCovered === true)
  rt.recordedOmniOperator = id => legacyOmniRecorded(id) && !rt.omniRolePolicyReady(id)
  rt.legacyOmniRestrictions = id => rt.recordedOmniOperator(id) || (legacyOperator(id)
    && (omniLinked() || omniFileLinked()))
  rt.omniPolicyUnavailable = id => state.positions === 1
    ? (legacyOperator(id) && rt.positionOmniLink() === undefined && !hasLegacyOmniCoverage(rt.botOf(id)))
      || (rt.legacyOmniRestrictions(id) && !hasLegacyOmniCoverage(rt.botOf(id)))
    : legacyOperator(id) && readOmniLink() === undefined
  rt.omniTaskPolicyHeld = id => state.positions === 1 && id !== undefined && !rt.omniRolePolicyReady(id)
    && (rt.recordedOmniOperator(id) || rt.omniPolicyUnavailable(id) || (legacyOperator(id) && omniLinked()))
  const certifiedOmniActive = () => state.omniOperator?.botId !== undefined
    && rt.omniRolePolicyReady(state.omniOperator.botId)
  const legacyReconcileBlocked = () => handoffInProgress || incompleteHandoff !== undefined || certifiedOmniActive()
  let overflowMemo = { revision: null, ids: new Set() }
  let failedReconcileKey = null
  const overflowedIds = () => {
    if (overflowMemo.revision !== state.revision) overflowMemo = { revision: state.revision, ids: new Set() }
    return overflowMemo.ids
  }
  const needsLegacyOmniLinkReconcile = () => !legacyReconcileBlocked()
    && rt.positionOmniProvider() !== undefined
    && rt.positionOmniLink() === true
    && Object.keys(state.bots).some(id => legacyOperator(id)
      && !overflowedIds().has(id)
      && (!hasLegacyOmniCoverage(state.bots[id]) || !rt.recordedOmniOperator(id)))
  const needsLegacyOmniUnlinkReconcile = () => !legacyReconcileBlocked()
    && omniConfirmedUnlinked()
    && legacyOmniHistory()
  // A team saved while the strip covered its chief or an Orchestrator gets it back once.
  const releaseCandidates = () => Object.keys(state.bots).filter(id => fullAccess(id) && carriesLegacyOmniStrip(state, id))
  const reconcileMode = () => !handoffInProgress && releaseCandidates().length > 0 ? 'release'
    : needsLegacyOmniLinkReconcile() ? 'link'
      : needsLegacyOmniUnlinkReconcile() ? 'unlink' : null
  rt.needsLegacyOmniReconcile = () => state.positions === 1 && reconcileMode() !== null
  const securityWatchOf = ids => ids.map(id => {
    const bot = rt.botOf(id)
    return bot && [id, bot.permissionRev, bot.shell, bot.filesMirror, bot.denyTools, bot.legacyOmniCovered, rt.omniRolePolicyReady(id)]
  })
  const reconcileLegacyOmniOnce = async () => {
    if (state.positions !== 1 || rt.chiefRecovery?.() || rt.holdsLock?.() !== true
      || rt.teamAvailable?.() !== true || (rt.stateWriteProof?.() ?? 'steady') !== 'steady') return false
    const mode = reconcileMode()
    if (mode === null) return false
    const attemptKey = `${state.revision}:${mode}`
    if (mode === 'release') {
      const proof = rt.teamGeneration()
      const ids = releaseCandidates()
      const baseline = JSON.stringify(securityWatchOf(ids))
      const check = () => {
        if (state.positions !== 1 || rt.chiefRecovery?.() || !rt.sameTeam(proof) || handoffInProgress
          || (rt.stateWriteProof?.() ?? 'steady') !== 'steady'
          || JSON.stringify(securityWatchOf(ids)) !== baseline) {
          throw refusal('The team changed while lifting the legacy Omni strip.')
        }
      }
      const release = team => {
        const released = []
        for (const id of ids) {
          const bot = team.bots[id]
          if (!bot) continue
          const { bot: next, staleFiles } = releaseLegacyOmni(bot)
          for (const key of Object.keys(bot)) if (!Object.hasOwn(next, key)) delete bot[key]
          Object.assign(bot, next)
          released.push([id, staleFiles])
        }
        const operators = team.positionsFrom?.omni?.operators
        if (Array.isArray(operators)) team.positionsFrom.omni.operators = operators.filter(id => !ids.includes(id))
        return released
      }
      let released = []
      try {
        await withGrantHold(rt, { all: true }, () => securityWatchOf(ids), async () => {
          await rt.saveCopy(copy => { check(); release(copy) }, { durable: true, beforeCommit: check, afterWrite: () => {
            released = release(state)
            for (const [id] of released) rt.dropGrantsForBot?.(id)
          } })
        })
      } catch (error) {
        failedReconcileKey = attemptKey
        rt.warn('ds-bot: lifting the legacy Omni strip from the chief failed: %s', error)
        return false
      }
      failedReconcileKey = null
      for (const [id, staleFiles] of released) {
        if (staleFiles) {
          rt.warn('ds-bot: %s keeps its file denials: their Files provenance is stale, so only the legacy Omni denials were lifted. Review the Advanced denied tools list.', id)
        }
      }
      await rt.refreshPositionTools()
      return true
    }
    if (legacyReconcileBlocked()) return false
    if (mode === 'link') {
      const proof = rt.teamGeneration()
      const candidates = Object.keys(state.bots).filter(id => legacyOperator(id)
        && !overflowedIds().has(id)
        && (!hasLegacyOmniCoverage(state.bots[id]) || !rt.recordedOmniOperator(id)))
      if (candidates.length === 0) return false
      const baseline = JSON.stringify(securityWatchOf(candidates))
      const patches = new Map()
      const check = () => {
        if (state.positions !== 1 || rt.chiefRecovery?.() || !rt.sameTeam(proof)
          || (rt.stateWriteProof?.() ?? 'steady') !== 'steady'
          || legacyReconcileBlocked()
          || !rt.positionOmniProvider() || rt.positionOmniLink() !== true
          || JSON.stringify(securityWatchOf(candidates)) !== baseline) {
          throw refusal('Omni linkage changed while reconciling legacy coverage.')
        }
      }
      const applyFieldPatch = (target, patch) => {
        if (patch.denyTools !== undefined) target.denyTools = structuredClone(patch.denyTools)
        if (patch.filesMirror !== undefined) target.filesMirror = structuredClone(patch.filesMirror)
        if (patch.legacyOmniDenials !== undefined) target.legacyOmniDenials = structuredClone(patch.legacyOmniDenials)
        if (patch.permissionRev !== undefined) target.permissionRev = patch.permissionRev
        target.legacyOmniCovered = true
      }
      let wrote = false
      const nativeBefore = new Set()
      try {
        await withGrantHold(rt, { all: true }, () => securityWatchOf(candidates), async () => {
          const planned = new Map()
          const skipped = []
          for (const id of candidates) {
            const bot = rt.botOf(id)
            if (!bot || bot.kind !== 'omni' || fullAccess(id) || rt.omniRolePolicyReady(id)) continue
            if (hasLegacyOmniCoverage(bot)) {
              if (!rt.recordedOmniOperator(id)) planned.set(id, {})
              continue
            }
            try {
              const covered = coverLegacyOmni(bot, DENY_MAX)
              planned.set(id, {
                denyTools: covered.denyTools,
                filesMirror: covered.filesMirror,
                legacyOmniDenials: covered.legacyOmniDenials,
                permissionRev: (Number.isInteger(bot.permissionRev) ? bot.permissionRev : 0) + 1,
              })
            } catch (error) {
              if (error?.code === 'bot/invalid') {
                skipped.push([id, error])
                continue
              }
              throw error
            }
          }
          for (const [id, error] of skipped) {
            overflowedIds().add(id)
            rt.warn('ds-bot: could not apply legacy Omni coverage to %s: %s', id, error.message)
          }
          if (planned.size === 0) return
          for (const id of planned.keys()) {
            const bot = rt.botOf(id)
            if (bot?.nativeTools === true || rt.nativeToolsBotOn?.(id) === true) nativeBefore.add(id)
          }
          await rt.saveCopy(copy => {
            check()
            patches.clear()
            for (const [id, patch] of planned) {
              const bot = copy.bots[id]
              if (!bot) continue
              applyFieldPatch(bot, patch)
              patches.set(id, patch)
            }
          }, { durable: true, beforeCommit: check, afterWrite: () => {
            for (const [id, patch] of patches) {
              if (state.bots[id]) applyFieldPatch(state.bots[id], patch)
              rt.dropGrantsForBot?.(id)
            }
          } })
          wrote = patches.size > 0
        })
      } catch (error) {
        failedReconcileKey = attemptKey
        rt.warn('ds-bot: reconciling legacy Omni coverage failed: %s', error)
        return false
      }
      if (!wrote) return false
      failedReconcileKey = null
      for (const id of patches.keys()) {
        const bot = rt.botOf(id)
        if (bot !== undefined && nativeBefore.has(id)) rt.endNativeTools?.(bot)
        if (bot?.permissionAuto) rt.endAuto?.(bot)
      }
      await rt.refreshPositionTools()
      return true
    }
    if (mode === 'unlink') {
      const proof = rt.teamGeneration()
      const check = () => {
        if (state.positions !== 1 || rt.chiefRecovery?.() || !rt.sameTeam(proof)
          || (rt.stateWriteProof?.() ?? 'steady') !== 'steady'
          || legacyReconcileBlocked()
          || !omniConfirmedUnlinked()) {
          throw refusal('Omni linkage changed while clearing legacy coverage.')
        }
      }
      try {
        await rt.saveCopy(copy => {
          check()
          copy.legacyOmniFromRetired = true
          for (const bot of Object.values(copy.bots)) delete bot.legacyOmniCovered
        }, { durable: true, beforeCommit: check, afterWrite: () => {
          state.legacyOmniFromRetired = true
          for (const bot of Object.values(state.bots)) delete bot.legacyOmniCovered
        } })
      } catch (error) {
        failedReconcileKey = attemptKey
        rt.warn('ds-bot: clearing legacy Omni coverage after unlink failed: %s', error)
        return false
      }
      failedReconcileKey = null
      await rt.refreshPositionTools()
      return true
    }
    return false
  }
  let reconcilingOmni
  rt.reconcileLegacyOmniCoverage = async () => {
    for (let pass = 0; pass < 2; pass++) {
      if (reconcilingOmni) {
        await reconcilingOmni
        if (!rt.needsLegacyOmniReconcile()) return false
        const key = `${state.revision}:${reconcileMode()}`
        if (key === failedReconcileKey) return false
        continue
      }
      const run = reconcileLegacyOmniOnce().finally(() => { if (reconcilingOmni === run) reconcilingOmni = undefined })
      reconcilingOmni = run
      const changed = await run
      if (!rt.needsLegacyOmniReconcile()) return changed
      const nextKey = `${state.revision}:${reconcileMode()}`
      if (nextKey === failedReconcileKey) return changed
    }
    return false
  }
  const removedRoomScopes = new Set()
  rt.holdRemovedRoomScopes = ids => {
    for (const id of ids) removedRoomScopes.add(id)
    return () => { for (const id of ids) removedRoomScopes.delete(id) }
  }
  ctx.on('tools/execute', async function omniTaskGuard(exec, next) {
    const id = exec.agent?.session?.id ?? exec.agent?.id
    if (removedRoomScopes.has(id) && !rt.isBotSession(id)) throw refusal('This Session no longer belongs to the group.')
    if (teamToolOf(exec?.name ?? '') === 'start_task') {
      const bot = rt.botOfSession?.(id, exec.agent)
      if (rt.omniTaskPolicyHeld(bot?.id)) throw refusal('The installed Omni policy does not allow this task to start.')
    }
    return next()
  })
  const taskMasks = new Map()
  const clearTaskMask = id => {
    const held = taskMasks.get(id)
    taskMasks.delete(id)
    try { held?.lift?.() } catch { /* A disposed Agent already lost its scope. */ }
  }
  const refreshTaskMask = agent => {
    const id = agent?.session?.id ?? agent?.id
    if (typeof id !== 'string') return
    const bot = rt.botOfSession?.(id, agent)
    const held = taskMasks.get(id)
    if (rt.omniTaskPolicyHeld(bot?.id)) {
      if (held?.agent === agent) return
      clearTaskMask(id)
      try {
        const lift = agent.ctx?.tools?.restrict?.({ deny: ['start_task'] })
        if (typeof lift === 'function') taskMasks.set(id, { agent, lift })
      } catch (error) {
        rt.warn('ds-bot: start_task mask could not be refreshed: %s', error)
      }
      return
    }
    clearTaskMask(id)
  }
  rt.refreshPositionTools = async () => {
    if (state.positions !== 1) {
      for (const id of taskMasks.keys()) clearTaskMask(id)
      return
    }
    let agents
    try { agents = ctx.get?.('agents')?.list?.() ?? [] } catch { return }
    const live = new Set(agents.map(agent => agent.session?.id ?? agent.id))
    for (const id of taskMasks.keys()) if (!live.has(id)) clearTaskMask(id)
    await Promise.all(agents.map(async agent => {
      const applied = rt.applyToolDenyToAgent?.(agent.session?.id ?? agent.id, agent)
      refreshTaskMask(agent)
      await applied
    }))
    rt.reapplyToolMasks?.()
  }
  ctx.on('agent/created', async ({ agent } = {}) => {
    await rt.load()
    await rt.reconcileLegacyOmniCoverage()
    refreshTaskMask(agent)
  })
  ctx.effect(() => {
    const update = () => {
      void rt.reconcileLegacyOmniCoverage()
        .then(() => rt.refreshPositionTools())
        .catch(error => rt.warn('ds-bot: refreshing position tools failed: %s', error))
    }
    const offAdopted = rt.onAdopted?.(update)
    const offLock = rt.onLockGained?.(update)
    return () => {
      offAdopted?.()
      offLock?.()
      for (const id of taskMasks.keys()) clearTaskMask(id)
    }
  }, 'ds-bot: Omni task masks')
  rt.coverNewOmni = bot => {
    if (state.positions !== 1 || bot.kind !== 'omni' || holdsOrchestratorRole(bot)) return
    const linked = rt.positionOmniLink()
    if (linked === undefined || (linked && !rt.positionOmniProvider())) throw refusal('Omni linkage could not be verified.')
    if (linked) {
      if (!hasLegacyOmniCoverage(bot)) Object.assign(bot, coverLegacyOmni(bot, DENY_MAX))
      bot.legacyOmniCovered = true
    }
  }
  const preparedOmni = new Map()
  const prepareOmniOperator = async ({ botId, switches, linkAttempt }) => {
    await rt.load()
    await rt.refresh()
    if (state.positions !== 1 || rt.chiefRecovery?.() || !rt.holdsLock()
      || handoffInProgress || typeof linkAttempt !== 'string' || linkAttempt.length === 0 || linkAttempt.length > 128) {
      throw refusal('Omni operator setup is unavailable.')
    }
    const bot = rt.botOf(botId)
    const service = omniProvider()
    const identity = omniPolicyIdentity(service)
    const prior = state.omniOperator
    const provider = rt.roleRegistry?.of('omni')
    const settings = switchPatch({ switches })
    if (!bot || bot.private || !provider || !identity || !Object.hasOwn(service, 'prepareOperator') || typeof service.prepareOperator !== 'function'
      || (prior && rt.omniRolePolicyReady(prior.botId)) || prior?.linkAttempt === linkAttempt
      || settings.shell !== false || settings.files !== false || settings.level === undefined
      || (Object.hasOwn(bot, 'roles') && !Array.isArray(bot.roles))) throw refusal('Choose an eligible Bot and approve its Omni switches.')
    const savedRoles = bot.roles ?? []
    const replace = pin => pin.id === 'omni' && prior?.botId === botId && pin.version === prior.version
    const roles = savedRoles.filter(pin => !replace(pin))
    if (savedRoles.some(pin => !registryAttachment(pin) || (!replace(pin) && (pin.id === 'omni'
      || rt.roleRegistry.of(pin.id)?.version !== pin.version)))) throw refusal('This Bot already has a role that needs review.')
    const existing = roles.map(pin => rt.roleRegistry.of(pin.id))
    const toolName = tool => typeof tool === 'string' ? tool : tool.name
    const names = new Set(provider.tools.map(toolName))
    if (existing.some(role => role.tools.some(tool => names.has(toolName(tool))))) throw refusal('The Omni role conflicts with an existing role.')
    const proof = rt.teamGeneration()
    let serialized = JSON.stringify(bot)
    const computer = rt.prepareComputerSwitch?.(bot, settings)
    if (!computer) throw refusal('Computer containment is unavailable.')
    const projected = { ...bot, ...filesDenyMirror(bot, false, undefined, DENY_MAX), shell: false,
      permissionRev: (Number.isInteger(bot.permissionRev) ? bot.permissionRev : 0) + 1,
      computer: structuredClone(computer.next),
      roles: [...roles, { id: 'omni', version: provider.version, source: 'registry',
        attachedAt: new Date().toISOString(), grants: [] }] }
    const request = { botId, switches: { ...switches }, linkAttempt }
    const check = () => {
      for (const other of Object.values(state.bots)) {
        if (other.id !== botId && Array.isArray(other.roles) && other.roles.some(pin =>
          pin?.id === 'omni' && !(other.id === prior?.botId && registryAttachment(pin) && pin.version === prior.version))) {
          throw refusal('Detach the existing Omni role before choosing another operator.')
        }
      }
      if (!rt.sameTeam(proof) || !rt.teamCurrent() || rt.botOf(botId) !== bot || JSON.stringify(bot) !== serialized
        || rt.roleRegistry.of('omni') !== provider || omniProvider() !== service || state.omniOperator !== prior
        || !sameOmniIdentity(omniPolicyIdentity(service), identity)
        || roles.some((pin, i) => rt.roleRegistry.of(pin.id) !== existing[i])
        || rt.chiefRecovery?.() || provider.attachable === false
        || (typeof provider.attachable === 'function' && provider.attachable(projected) !== undefined)) {
        throw refusal('The Omni operator selection changed. Try again.')
      }
      rt.assertOwnToolsDeny?.(bot, { next: projected.denyTools })
      if (rt.nativeModelKeepsTools?.(bot) || shellHoldModelOf(projected) !== undefined) throw refusal('Choose a Bot whose model uses DeepSeek Harness tools.')
    }
    check()
    if (await service.prepareOperator(structuredClone(request)) !== true) throw refusal('Omni could not prepare this Bot.')
    check()
    preparedOmni.clear()
    const token = randomUUID()
    preparedOmni.set(token, {
      service, identity, expires: Date.now() + 60_000, linkAttempt, check, projected, provider, bot, computer,
      contained: () => { serialized = JSON.stringify(bot) },
    })
    return { token }
  }
  rt.commitOmniOperator = async (token, linkAttempt) => {
    const pending = preparedOmni.get(token)
    if (handoffInProgress || !pending || pending.expires <= Date.now() || pending.linkAttempt !== linkAttempt
      || pending.service !== omniProvider()) throw refusal('Prepare the owner’s Omni selection again.')
    preparedOmni.delete(token)
    const { check, projected, provider, bot, computer, contained, identity } = pending
    const operator = { botId: bot.id, version: provider.version, linkAttempt, provider: identity }
    const priorId = state.omniOperator?.botId
    const retirePriorPin = team => {
      const prior = rt.own(team.bots, priorId)
      if (prior && priorId !== bot.id && Array.isArray(prior.roles)) {
        prior.roles = prior.roles.filter(pin => pin?.id !== 'omni')
      }
    }
    const ids = ['w1-registry-pin-v1', ...(projected.roles.length > 1 ? ['w1-role-stack-v1'] : [])]
    handoffInProgress = true
    try {
      await withGrantHold(rt, { botId: bot.id }, () => [bot.permissionRev, bot.shell, bot.filesMirror, bot.denyTools, bot.computer], async () => {
        check()
        const nativeBefore = bot.nativeTools === true || rt.nativeToolsBotOn?.(bot.id) === true
        try {
          computer.contain()
          contained()
          await rt.commitStateActivation(ids, team => {
            check()
            retirePriorPin(team)
            team.bots[bot.id] = projected
            team.omniOperator = operator
          }, { beforeCommit: check, afterWrite: () => {
            retirePriorPin(state)
            Object.assign(bot, projected)
            state.omniOperator = operator
            incompleteHandoff = operator
            rt.dropGrantsForBot?.(bot.id)
            rt.roleRuntime?.reconcile?.()
            rt.syncScopedTools?.()
          } })
        } finally {
          await computer.finish()
        }
        if (nativeBefore) rt.endNativeTools?.(bot)
        if (bot.permissionAuto) rt.endAuto?.(bot)
        await rt.applyToolDeny?.(bot)
        try { await rt.revokeNewSchedules?.(bot.id) }
        catch (error) { rt.warn('ds-bot: the fresh-Session tasks of %s were not paused: %s', bot.name, error) }
        incompleteHandoff = undefined
      })
    } finally {
      handoffInProgress = false
      await rt.refreshPositionTools()
    }
    return { botId: bot.id }
  }
  const legacyTerminal = (bot, denied) => {
    try {
      const id = rt.chatOf(bot.id)
      const agent = ctx.get?.('agents')?.get?.(id)
      if (!agent || (agent.session?.id ?? agent.id) !== id) return 'unknown'
      const schemas = ctx.tools?.schemas?.(agent)
      if (!Array.isArray(schemas)) return 'unknown'
      return schemas.some(({ name }) => name !== 'bash' && isTerminalToolName(name) && !denied.has(name))
        ? 'partial' : false
    } catch { return 'unknown' }
  }
  rt.effectiveBotSwitches = bot => {
    const switches = switchesOf(bot)
    if (filesMirrorState(bot) === 'stale') switches.filesDiagnostic = 'Files denial provenance is stale. Review the Advanced denied tools list.'
    if (rt.omniPolicyUnavailable(bot.id)) return { ...switches, terminal: switches.terminal ? 'unknown' : false, files: 'unknown' }
    const denied = new Set(Array.isArray(bot.denyTools) ? bot.denyTools : [])
    if (!rt.legacyOmniRestrictions(bot.id)) {
      if (filesMirrorState(bot) === 'stale' && FILE_TOOLS.some(name => !denied.has(name))) {
        switches.files = 'partial'
      }
      return switches
    }
    const partial = FILE_TOOLS.some(name => !LEGACY_OMNI_FILE_TRIM.has(name) && !denied.has(name))
    // The held bash is the strip's, not the owner's: Terminal reads the other terminal tools.
    const shell = bot.shell !== false
    return { ...switches, terminal: shell && (omniLinked() || rt.recordedOmniOperator(bot.id)) ? legacyTerminal(bot, denied) : switches.terminal,
      files: partial ? 'partial' : false,
      ...(partial ? { filesHeldByOmni: [...LEGACY_OMNI_FILE_TRIM] } : {}) }
  }
  // The live fields' sources are spread across the host with no single change
  // counter, so the serialized answer itself is the detector: a poll whose `live`
  // still names it gets only the key back, not the fields again. The key carries
  // a per-run prefix: a window can outlive the host, and a counter that restarts
  // at 1 would let its stale key name a different answer.
  const liveRun = randomUUID()
  let liveSeq = 0
  let liveCache = { owner: null, nonOwner: null }
  const liveAnswer = (roles, roleRuntime, vaultInstalled, ownerOnly = true) => {
    const mode = state.positions === 1 ? reconcileMode() : null
    if (mode !== null && `${state.revision}:${mode}` !== failedReconcileKey) {
      void rt.reconcileLegacyOmniCoverage().catch(error => rt.warn('ds-bot: reconciling legacy Omni coverage failed: %s', error))
    }
    const slot = ownerOnly ? 'owner' : 'nonOwner'
    const value = stripNonOwner({ ...live(roles, roleRuntime, vaultInstalled, ownerOnly), ...positionView(ownerOnly) }, ownerOnly)
    const json = JSON.stringify(value)
    if (liveCache[slot]?.json === json) return liveCache[slot]
    return liveCache[slot] = { key: `${liveRun}:${slot}:${++liveSeq}`, value, json }
  }
  // What a host that only reads the team may still answer.
  // Updates change the dsh profile, not the team, so a reading host may run them too.
  const privacy = createPrivacy()
  let pets
  const teamPets = () => pets ??= createPets({ home: () => rt.home, codexHome: rt.codexHome,
    canRecover: () => rt.readOnly() === undefined, warn: (...args) => rt.warn?.(...args) })
  rt.studioPetOf = (source, id) => teamPets().verifiedStudioPet(source, id)
  let petChanges = Promise.resolve()
  function changePet(action) {
    const generation = rt.teamGeneration()
    const home = rt.home
    const check = () => {
      if (rt.home !== home || rt.sameTeam(generation) !== true || rt.readOnly() !== undefined) {
        throw refusal('This draft belongs to another window.')
      }
    }
    const result = petChanges.then(() => {
      check()
      return action(check)
    })
    petChanges = result.catch(() => undefined)
    return result
  }
  async function updatePetWearers(id, check, revised) {
    const wearsPet = bot => bot?.avatar?.pet?.source === 'team' && bot.avatar.pet.id === id
    for (const idOfBot of Object.keys(state.bots)) {
      check()
      if (!wearsPet(rt.botOf(idOfBot))) continue
      await rt.withLookHold(idOfBot, async () => {
        check()
        const bot = rt.botOf(idOfBot)
        if (!wearsPet(bot) || (revised && bot.avatar.pet.rev === revised.rev)) return
        const patch = revised ? { avatar: { ...bot.avatar, pet: { ...bot.avatar.pet, rev: revised.rev } } }
          : isSolverLooks(bot) ? { avatar: { shape: solverDefaultShape(bot.id) } } : { avatar: null, color: null }
        await rt.updateBot(bot.id, patch, undefined, undefined, { admit: ({ bot: live }) => {
          check()
          if (!wearsPet(live)) throw refusal('The pet changed. Try again.')
        } })
      })
    }
  }
  let studio
  const petStudio = () => studio ??= createPetStudio({ rt, pets: teamPets(),
    syncWearers: (pet, check) => updatePetWearers(pet.id, check, pet) })
  const PET_STUDIO = new Set([
    'pet-studio-sources', 'pet-studio-start', 'pet-studio-reference', 'pet-studio-draw', 'pet-studio-progress',
    'pet-studio-cancel', 'pet-studio-compose', 'pet-studio-save', 'pet-studio-discard',
    'pet-studio-read', 'pet-studio-edit', 'pet-rename', 'pet-delete',
  ])
  const READS = new Set(['people-seen', 'people-share', 'privacy', 'pets', 'pets-browse', 'image-access', 'image-progress', 'state', 'models', 'efforts', 'speed', 'providers', 'provider-models', 'earlier', 'chat', 'run-stats', 'context-status', 'usage-stats', 'memory-review-status', 'room-progress', 'exchange', 'exchange-text', 'file-text', 'usage', 'schedules', 'memory-view', 'browser-wait', 'browser-result', 'diagnostics', 'diagnostics-log', 'diagnostics-clear', 'diagnostics-permissions', 'update-check', 'update-install', 'dsh-update-install', 'repo-stars', 'approval-answer', 'thinking', 'agent-presets', 'avatar-library', 'model-state', 'cli-login-current', 'cli-login-status', 'cli-login-connections', 'cli-login-accounts', 'cli-login-noticed', 'group-rows', 'computer-system-status', 'computer-shot', 'browser-frame', 'secret-source-detail'])
  READS.add('role-catalog')
  READS.add('skill-library')
  READS.add('skill-library-get')
  READS.add('pet-studio-sources')
  READS.add('pet-studio-progress')
  READS.add('alex-login-status')
  // Sign-in (cli-login.js): its replies are never cached by the browser.
  const CLI_LOGIN = new Set([
    'cli-login-start', 'cli-login-current', 'cli-login-status', 'cli-login-answer',
    'cli-login-cancel', 'cli-login-connections', 'cli-login-confirm', 'cli-login-accounts',
    'cli-login-noticed', 'cli-login-switch', 'cli-login-signout', 'cli-login-reset',
    'cli-login-reserve', 'cli-login-release',
  ])
  // Automagik Alex sign-in (alex-login.js): the device login runs host-side, and a reply carries only the
  // Automagik ID link, the user code and the state; never cached by the browser.
  const ALEX_LOGIN = new Set(['alex-login-status', 'alex-login-start', 'alex-login-cancel', 'alex-login-key'])
  const VAULT_LOCAL = new Set(['vault-unlock', 'vault-token-set', 'vault-token-clear', 'vault-login', 'vault-signout'])
  const VAULT = new Set(['vault-status', 'vault-lock', 'vault-items', 'vault-fields', ...VAULT_LOCAL])
  // RFC 0034 Q10 amendment: the token actions a Cloud owner session may take for Bitwarden Secrets Manager. Endpoint
  // names stay literal in this file so the caller inventory (test/caller-policy.test.js) reads every owner endpoint.
  const BITWARDEN_TOKEN = new Set(['vault-token-set', 'vault-token-clear', 'vault-signout'])
  // The endpoints whose text reaches a Bot or a model: one that carries a Claude sign-in state
  // acp-dsh showed is refused before anything is queued (cli-login.js, loginTextMatches).
  const CODE_GUARDED = new Set(['send', 'side-ask', 'answer-question', 'view-reply', 'memory-ask',
    'pet-studio-draw', 'pet-studio-reference', 'pet-studio-save', 'pet-studio-read', 'pet-studio-edit', 'pet-rename', 'pet-delete'])
  // Every string of the payload, at any depth and width, its keys included (#871): the walk
  // stops at nothing, so no nesting hides a text. The payload is the parsed JSON body of one
  // buffered request, so the walk is linear in a size DSH already bounds, and has no cycle
  // (`seen` only keeps another caller's object from looping). Studio references carry PNG
  // bytes and a file name here. Bot attachments use DSH's own composer.
  const textsOf = (payload) => {
    const out = []
    const seen = new Set()
    const stack = [payload]
    while (stack.length > 0) {
      const value = stack.pop()
      if (typeof value === 'string') out.push(value)
      else if (value !== null && typeof value === 'object' && !seen.has(value)) {
        seen.add(value)
        if (Array.isArray(value)) for (const item of value) stack.push(item)
        else for (const key of Object.keys(value)) stack.push(key, value[key])
      }
    }
    return out
  }

  async function setPrefs(body) {
    const roles = body.roles
    if (body.theme !== undefined) {
      if (typeof body.theme !== 'string' || !/^[a-z][\w-]{0,31}$/.test(body.theme)) throw invalid('Unknown theme')
      state.prefs.theme = body.theme
    }
    if (body.accent !== undefined) {
      if (body.accent === null || body.accent === '') delete state.prefs.accent
      else if (/^#[0-9a-f]{6}$/i.test(body.accent)) state.prefs.accent = body.accent
      else throw invalid('Accent must be a #rrggbb color')
    }
    if (body.motion !== undefined) {
      if (body.motion === null || body.motion === 'normal') delete state.prefs.motion
      else if (body.motion === 'quiet' || body.motion === 'lively') state.prefs.motion = body.motion
      else throw invalid('Motion must be quiet, normal or lively')
    }
    if (body.layout !== undefined) {
      if (body.layout === null || body.layout === 'bubble') delete state.prefs.layout
      else if (body.layout === 'flat') state.prefs.layout = body.layout
      else throw invalid('Layout must be bubble or flat')
    }
    if (body.width !== undefined) {
      if (body.width === null || body.width === 80) delete state.prefs.width
      else if (Number.isInteger(body.width) && body.width >= 50 && body.width <= 100) state.prefs.width = body.width
      else throw invalid('Width must be a whole percent from 50 to 100')
    }
    if (body.flatWidth !== undefined) {
      if (body.flatWidth === null || body.flatWidth === 100) delete state.prefs.flatWidth
      else if (Number.isInteger(body.flatWidth) && body.flatWidth >= 50 && body.flatWidth <= 100) state.prefs.flatWidth = body.flatWidth
      else throw invalid('Flat text width must be a whole percent from 50 to 100')
    }
    if (body.defaultBotModel !== undefined) {
      // The model new Bots start on when a create names none. It resolves now, so the
      // saved ref is one the catalog served at save time; a create still re-checks it.
      if (body.defaultBotModel === null || body.defaultBotModel === '') delete state.prefs.defaultBotModel
      else state.prefs.defaultBotModel = await rt.resolveModel(body.defaultBotModel)
    }
    if (body.thinking !== undefined) {
      // A value this version does not know is ignored, not refused: the toggle
      // may grow more states later.
      if (body.thinking === true) state.prefs.thinking = true
      else if (body.thinking === false || body.thinking === null) delete state.prefs.thinking
    }
    // The Bot browser's and web_fetch's address lists. Both default to empty, which
    // allows every address, including localhost, LAN and tailnet targets.
    for (const [key, label] of [['browserAllow', 'Allow list'], ['browserDeny', 'Deny list']]) {
      if (body[key] === undefined) continue
      if (body[key] === null) {
        delete state.prefs[key]
        continue
      }
      try {
        state.prefs[key] = normalizeAddressList(body[key], label)
      } catch (error) {
        throw invalid(error.message)
      }
    }
    // The team default: the permission level a new Bot starts with.
    if (body.permission !== undefined) {
      if (body.permission === null || body.permission === '') delete state.prefs.permission
      else state.prefs.permission = rt.checkPreset(body.permission)
    }
    // The team default agent preset a new Bot starts with when createBot names none.
    if (body.defaultBotPreset !== undefined) {
      if (body.defaultBotPreset === null || body.defaultBotPreset === '') delete state.prefs.defaultBotPreset
      else if (typeof body.defaultBotPreset !== 'string') throw invalid('An agent preset must be named by its id')
      else state.prefs.defaultBotPreset = await rt.checkedPreset(body.defaultBotPreset.trim())
    }
    // The background jobs' model (models.js backgroundModel): a model DSH serves, with its key
    // set, that answers beside the chats, never an agent over ACP. None: DSH's default model.
    if (body.backgroundModel !== undefined) {
      if (body.backgroundModel === null || body.backgroundModel === '') delete state.prefs.backgroundModel
      else {
        const ref = String(body.backgroundModel)
        if (!rt.answersAside(ref)) throw invalid('An agent over ACP answers only in its own chat, so it cannot run background jobs')
        const entry = (await rt.catalog({ fresh: true })).find(item => item.ref === ref)
        if (entry === undefined) throw invalid(`Model ${ref.slice(0, 80)} is not available`)
        if (entry.needsKey) throw invalid(`Model ${ref.slice(0, 80)} has no key yet: add one in Connect AI first`)
        state.prefs.backgroundModel = ref
      }
    }
    if (body.enterToSend !== undefined) {
      if (body.enterToSend === false) state.prefs.enterToSend = false
      else if (body.enterToSend === true || body.enterToSend === null) delete state.prefs.enterToSend
    }
    if (body.memoryAutoRecall !== undefined) {
      if (body.memoryAutoRecall === false) state.prefs.memoryAutoRecall = false
      else delete state.prefs.memoryAutoRecall
    }
    if (body.memoryLimits !== undefined) {
      const sizes = Object.entries(body.memoryLimits ?? {}).filter(([scope, size]) => MEMORY_LIMIT_SCOPES.has(scope) && Number.isInteger(size) && size >= MEMORY_LIMIT_MIN && size <= MEMORY_LIMIT_MAX)
      if (sizes.length === 0) delete state.prefs.memoryLimits
      else state.prefs.memoryLimits = { ...state.prefs.memoryLimits, ...Object.fromEntries(sizes) }
    }
    const saved = await rt.save()
    if (roles === false || roles === true || roles === null) await rt.setRolesPreference(roles)
    return saved
  }

  // UI edits retain their existing concurrency. An MCP audit excludes UI config edits
  // for its entire before/handler/after interval, so attribution cannot absorb an owner edit.
  const adminContext = new AsyncLocalStorage()
  const inTransaction = async (fn, agent = false) => {
    const scope = { active: true, agent }
    try { return await adminContext.run(scope, fn) }
    finally { scope.active = false }
  }
  rt.agentCaller = () => adminContext.getStore()?.active === true && adminContext.getStore()?.agent === true
  let adminQueue = Promise.resolve()
  let pendingAgents = 0
  let activeOwners = 0
  let ownersIdle
  const adminTransaction = fn => {
    pendingAgents += 1
    const job = adminQueue.then(async () => {
      if (activeOwners > 0) await new Promise(resolve => { ownersIdle = resolve })
      return inTransaction(fn, true)
    }).finally(() => { pendingAgents -= 1 })
    adminQueue = job.catch(() => {})
    return job
  }
  const ownerTransaction = async fn => {
    if (adminContext.getStore()?.active) return fn()
    while (pendingAgents > 0) await adminQueue
    activeOwners += 1
    try { return await inTransaction(fn) }
    finally {
      activeOwners -= 1
      if (activeOwners === 0) { ownersIdle?.(); ownersIdle = undefined }
    }
  }
  // Internal Bot tools call these same runtime mutators directly. They participate as
  // owners; nested calls from an already admitted handler reuse its admission.
  const ownershipMutators = new Set(['createBot', 'updateBot', 'switchRoute', 'addAgent', 'removeAgent',
    'adoptAgentSession', 'adoptBotSession', 'adoptAsBot', 'rollbackAdoption'])
  for (const name of ['createBot', 'duplicateBot', 'updateBot', 'deleteBot', 'setMain',
    'createRoom', 'updateRoom', 'deleteRoom', 'setFlags', 'bootstrap', 'switchRoute',
    'addAgent', 'removeAgent', 'adoptAgentSession', 'adoptBotSession', 'adoptAsBot',
    'rollbackAdoption']) {
    const original = rt[name]
    if (typeof original === 'function') {
      const execute = (...args) => ownerTransaction(() => name === 'switchRoute'
        ? rt.withModelChange(args[0], () => original(...args)) : original(...args))
      rt[name] = ownershipMutators.has(name) || name === 'updateRoom' ? async (...args) => {
        const leave = name !== 'updateRoom' || args[1]?.workDir !== undefined || args[1]?.extraDirs !== undefined ? rt.enterOwnership() : undefined
        try { return await execute(...args) } finally { leave?.() }
      } : execute
    }
  }
  const ownershipEndpoints = new Set(['create-bot', 'update-bot', 'switch-route', 'add-agent', 'agent-session',
    'agent-adopt', 'bot-session-adopt', 'agent-bot-adopt', 'agent-bot-rollback', 'agent-archive', 'remove-agent',
    'bot-fresh', 'bot-new-part', 'bot-open-part'])
  const enterRequestOwnership = (endpoint, payload) => ownershipEndpoints.has(endpoint)
    || (endpoint === 'update-room' && (payload?.workDir !== undefined || payload?.extraDirs !== undefined)) ? rt.enterOwnership() : undefined
  const adminActions = new Set([...AGENT_TOOLS.map(tool => tool.endpoint),
    'state', 'switch-route', 'duplicate-bot', 'add-agent', 'remove-agent', 'set-flags', 'set-main', 'set-chief', 'set_chief', 'dismiss-migration-notice', 'prepare-omni-operator',
    'agent-adopt', 'bot-session-adopt', 'agent-bot-adopt', 'agent-bot-rollback', 'role-attach', 'role-detach',
    'role-install', 'role-uninstall', 'role-grant', 'role-settings', 'role-settings-set'])
  const spaceReads = rt.spaceReads ?? createSpaceReads(rt)
  const bitwardenSetup = createBitwardenSetup(rt, { ctx })
  const handle = async (endpoint, payload, signal, windowSeen = false, ticket, caller, updateRole, actor) => {
    try {
      const body = payload ?? {}
      const web = inWebHost()
      const updateOwner = updateRole === 'owner'
      const updatesOff = rt.config?.selfUpdate === false
      const ownerOnly = caller?.role === undefined || caller.role === 'owner'
      const callerView = () => currentView(ownerOnly)
      if (endpoint === 'update-bot' && Object.hasOwn(body, 'skills')) {
        await rt.skillLibrary?.refuse(endpoint, body, caller?.role ?? 'agent')
        return fail(SKILL_PERSON_ONLY, 'bot/refused')
      }
      if ((endpoint === 'create-bot' || endpoint === 'duplicate-bot') && Object.hasOwn(body, 'people')) {
        return fail('Only the user can choose who may talk to a Bot, in its settings', 'bot/refused')
      }
      if (endpoint === 'update-bot' && Object.hasOwn(body, 'people')) {
        if (Object.hasOwn(body, 'nativeTools')) throw invalid('Change native tools on their own.')
        if (Object.keys(body).some(key => key !== 'id' && key !== 'people' && key !== 'expect')) {
          return fail('Save who may talk to a Bot on its own', 'bot/refused')
        }
        if (!callerService(ctx)) return fail('Sharing needs multiuser mode', 'bot/refused')
      }
      // The permission section of the diagnostics page (permission-diagnostics.js): answered
      // from memory before the refresh below, which may load the team or take its lock. It
      // takes no input.
      if (endpoint === 'diagnostics-permissions') return ok(rt.permissionDiagnostics())
      if (web && endpoint === 'app-versions') {
        if (!updateOwner && updateRole !== 'admin') return fail('This is not available to you.', 'bot/refused')
        return ok(await appVersions(rt, { fresh: body.fresh === true }))
      }
      // RFC 0034 Q10 amendment: a Secrets Manager token action the Cloud owner's session took, audited (bitwarden-cloud.js).
      // A local Settings action keeps its own path below, unchanged.
      if (BITWARDEN_TOKEN.has(endpoint) && body.provider === SECRETS_MANAGER && actor?.route === 'cloud-owner') {
        const readOnly = endpoint === 'vault-signout' ? rt.readOnly() : undefined
        if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
        return ok(await rt.vaultTokenAction(endpoint, body, actor))
      }
      if (endpoint === 'bitwarden-setup') {
        if (actor === undefined) return fail(SETUP_LOCAL_ONLY, 'bot/refused')
        const readOnly = rt.readOnly()
        if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
        if (rt.updateHoldView?.() === true) return fail('An update is running. Try again when it is done.', 'bot/update-running')
        return ok(await bitwardenSetup.run({ signal }))
      }
      if (endpoint === 'vault-unlock' || endpoint === 'vault-token-set'
        || (endpoint === 'vault-token-clear' && tokenProviders.has(body.provider))) {
        return ok(await rt.vaultEndpoint(endpoint, body, true))
      }
      const healthForm = body.health === true && Object.keys(body).length === 1
      if (endpoint === 'state' && healthForm) {
        await rt.load()
        const health = rt.teamHealth()
        return health ? ok(health) : fail('The saved team could not be read.', 'bot/team-unread')
      }
      await rt.refresh()
      // The web self-update (RFC 0041): owner routes of the window that holds the team, never READS, never a Bot tool.
      if (endpoint === 'self-update-status' || endpoint === 'self-update-check' || endpoint === 'self-update-check-result'
        || endpoint === 'self-update-start' || (web && endpoint === 'self-update-auto')) {
        if (rt.holdsLock() !== true) return fail(CHECK_READ_ONLY, 'bot/read-only')
        if (web && endpoint !== 'self-update-status' && !updateOwner) {
          return fail('Only the owner can update Automagik.', 'bot/refused')
        }
        if (web && updatesOff && (endpoint === 'self-update-check' || endpoint === 'self-update-check-result')) {
          return fail('Updates are off in this copy of Automagik.', 'bot/refused')
        }
        if (web && endpoint === 'self-update-auto') {
          if (updatesOff || typeof rt.selfUpdateAutoSet !== 'function' || typeof body.auto !== 'boolean') {
            return fail('Automatic updates cannot be changed here.', 'bot/refused')
          }
          return ok(rt.selfUpdateAutoSet(body.auto))
        }
        if (endpoint === 'self-update-check-result' && (typeof body.runId !== 'string' || body.runId === '')) {
          return fail('An update check run ID is required.', 'bot/invalid')
        }
        const generation = rt.teamGeneration()
        const status = endpoint === 'self-update-status' ? rt.selfUpdateStatus() : undefined
        const ownerStatus = () => {
          const profileDir = rt.ctx.get?.('profileContext')?.dir
          const check = healthForm ? null : savedCheckSummary(profileDir)
          const recovery = healthForm ? null : readUpdateRecovery(profileDir, status.run)
          const reply = { ...status, ...(healthForm ? rt.selfUpdateHealth() : {}) }
          if (check !== null) reply.check = { ...check, newer: newerCheckedCandidate(check, status.current) }
          if (recovery !== null) reply.recovery = recovery
          if (web ? updateOwner && !updatesOff && (supervisorOf() !== null || rt.config.selfUpdate === true) : rt.config.selfUpdate === true) {
            reply.startEnabled = true
            reply.startRefusal = rt.selfUpdateStartRefusal(status)
            reply.forceRefusal = rt.selfUpdateStartRefusal(status, true)
          }
          return reply
        }
        const result = endpoint === 'self-update-status'
          ? ownerStatus()
          : endpoint === 'self-update-check-result' ? rt.selfUpdateCheckResult(body.runId)
            : endpoint === 'self-update-start' ? await rt.selfUpdateStart(() => rt.sameTeam(generation), {
              force: body.force === true,
              ...(Object.hasOwn(body, 'runId') ? { runId: body.runId } : {}),
              ...(Object.hasOwn(body, 'reinstall') ? { reinstall: body.reinstall } : {}),
            })
              : body.reinstall === true ? await rt.selfUpdateCheck(true) : await rt.selfUpdateCheck()
        return rt.sameTeam(generation) ? ok(result) : fail(CHECK_READ_ONLY, 'bot/read-only')
      }
      if (web && (endpoint === 'update-install' || endpoint === 'dsh-update-install') && (!updateOwner || updatesOff)) {
        return fail('Updates are unavailable for this viewer.', 'bot/refused')
      }
      // A plugin install while the web self-update holds the team would race the supervisor's switch.
      if ((endpoint === 'update-install' || endpoint === 'dsh-update-install') && rt.updateHoldView?.() === true) {
        return fail('An update is running. Try again when it is done.', 'bot/update-running')
      }
      const readOnly = rt.readOnly()
      // An endpoint another Omni plugin serves (extend.js) says itself whether it only reads.
      const added = rt.extended.endpointOf(endpoint)
      if (readOnly !== undefined && !READS.has(endpoint) && !AGENT_TOOLS.some(tool => tool.read
        && tool.endpoint === endpoint) && added?.read !== true) {
        if (PET_STUDIO.has(endpoint)) return fail('This host can only read the team.', 'bot/read-only')
        // A window endpoint's refusal never carries the reason itself: it names the team's files and host.
        const fixed = { 'accounts-claude-use': 'This host can only read accounts.', 'accounts-claude-add': 'This host can only read accounts.',
          'accounts-claude-remove': 'This host can only read accounts.', 'code-start': 'This host can only read the team.',
          'connector-retry': 'Try again in the window that can edit the Bot team.' }
        return fail(Object.hasOwn(fixed, endpoint) ? fixed[endpoint] : readOnly, 'bot/read-only')
      }
      if (CODE_GUARDED.has(endpoint) && textsOf(body).some(text => rt.loginTextMatches?.(text) === true)) return fail(CODE_REFUSED, 'bot/refused')
      if (CLI_LOGIN.has(endpoint)) return ok(await rt.cliLoginActions[endpoint](body))
      if (ALEX_LOGIN.has(endpoint)) return ok(await rt.alexLoginActions[endpoint](body))
      if (VAULT.has(endpoint)) return ok(await rt.vaultEndpoint(endpoint, body))
      if (endpoint.startsWith('space-')) return ok(await spaceReads.read(endpoint, body, handle))
      switch (endpoint) {
        case 'agent-access':
          return ok(await agentAccess.owner('view'))
        case 'agent-token-create':
          return ok(await agentAccess.owner('create', body))
        case 'agent-token-revoke':
          return ok(await agentAccess.owner('revoke', body))
        case 'list-bots':
          return ok(Object.values(state.bots).map(bot => botConfig(bot, state.mainBotIds, rt.chiefOf?.())))
        case 'get-bot':
          return ok(botConfig(rt.own(state.bots, body.id), state.mainBotIds, rt.chiefOf?.()))
        case 'list-rooms':
          return ok(Object.values(state.rooms).map(roomConfig))
        case 'get-room': {
          const room = rt.own(state.rooms, body.id)
          if (room !== undefined) void rt.openRoomCold?.(rt.sessionOfRoom(room))
          return ok(roomConfig(room))
        }
        case 'state': {
          if (typeof body.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)) uiLocale = body.locale
          if (typeof body.allowPlace === 'string') {
            const place = body.allowPlace.replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
            if (/^[^\p{Cc}]{1,120}$/u.test(place)) uiAllowPlace = place
          }
          if (readOnly === undefined) await rt.bootstrap()
          await rt.catalog()
          await rt.loadSecrets()
          // The roster's `installed` is read now, at most once per installed.js's own TTL:
          // the client must not keep drawing an idle Bot after its plugin was removed, nor a
          // missing one after it was installed. modelsKey carries that answer, so a change in
          // it is a new view even when the team's revision did not move (and each window, and
          // a host restarted under an open window, compares the same key).
          await rt.refreshInstallation?.()
          const roles = await rt.roleRecordsView()
          await rt.prepareLearning()
          let vaultInstalled = rt.secretSourcesPresent()
          if (!vaultInstalled) {
            try {
              const bundles = await ctx.get?.('pluginManager')?.listBundles?.()
              vaultInstalled = bundles?.some(bundle => bundle.name === '@automagik/vault-dsh' && bundle.installed === true) === true
            } catch {}
          }
          const answer = liveAnswer(roles, await rt.roleRuntime.publicView(), vaultInstalled, ownerOnly)
          const newBlocks = nativeToolsNewMap()
          if (body.since === state.revision && (body.models === undefined || body.models === modelsKey(newBlocks))) {
            if (body.live === answer.key) return ok({ revision: state.revision, unchanged: true, liveKey: answer.key })
            return ok({ revision: state.revision, unchanged: true, liveKey: answer.key, ...answer.value })
          }
          return ok({ ...view(roles, newBlocks, ownerOnly), liveKey: answer.key, ...answer.value })
        }
        case 'models':
          await rt.refreshHostModels?.()
          await rt.catalog({ fresh: true })
          return ok({ modelsKey: modelsKey() })
        case 'efforts':
          return ok(await rt.reasoningOf(String(body.ref ?? '')) ?? { efforts: [] })
        // Whether a model offers Standard / Fast (models.js speedOf).
        case 'speed':
          return ok(rt.speedOf?.(String(body.ref ?? '')) ?? { offered: null })
        // What one Bot's model really did (model-state.js): the pick, the model it goes back
        // to, the last call started, the last answer and failure, and whether it can run now.
        case 'model-state': {
          const view = await rt.modelStateOf(String(body.id ?? ''))
          if (view === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/refused' })
          return ok(view)
        }
        // A Turn's exact thinking time, from the timed stream in its events; `ms`
        // omitted when the stream carries no reasoning records.
        case 'thinking': {
          const sessionId = String(body.sessionId ?? '')
          const turn = Number(body.turn)
          if (!Number.isFinite(turn) || rt.selfOf(sessionId) === undefined) return ok(null)
          await rt.load()
          const ms = await rt.thinkingOf(sessionId, turn)
          return ok(ms === undefined ? {} : { ms })
        }
        // Model providers and their keys, for a window without DSH's own Models page.
        case 'providers':
          return ok(await rt.providersView())
        case 'provider-key':
          if (body.value === null) await rt.clearProviderKey(String(body.provider ?? ''))
          else await rt.setProviderKey(String(body.provider ?? ''), body.value)
          return ok(await rt.providersView())
        case 'provider-add':
          return ok(await rt.addProvider(body))
        case 'provider-models':
          return ok(await rt.discoverModels(body))
        case 'provider-remove':
          return ok(await rt.removeProvider(String(body.provider ?? '')))
        case 'duplicate-bot':
          await rt.load()
          return okBot(await rt.duplicateBot(body.id))
        case 'set-prefs':
          await rt.load()
          await setPrefs(body)
          return ok(state.prefs)
        case 'exchange': {
          await rt.load()
          return ok(rt.exchangesOf(body.a, body.b))
        }
        case 'exchange-text': {
          await rt.load()
          const entry = (body.a !== undefined && body.b !== undefined ? rt.exchangeOf(body.id, body.a, body.b) : undefined)
            ?? state.exchanges.find(item => item.id === body.id)
          if (entry === undefined) return fail('This message is no longer kept', 'bot/stale')
          return ok(await rt.exchangeText(entry))
        }
        // A long Bot post's file (attachLong), for the group chat's "Show all".
        case 'file-text': {
          if (typeof body.file?.attachmentId !== 'string') return fail('No file named', 'bot/invalid')
          const read = await rt.fileText(body.file)
          return read === undefined ? fail('This file cannot be read here', 'bot/unavailable') : ok(read)
        }
        case 'earlier': {
          await rt.load()
          const sessionId = String(body.sessionId ?? '')
          const room = rt.roomOf(sessionId) ?? rt.roomOf(rt.pastOwners.get(sessionId)?.roomId)
          if (room !== undefined) void rt.openRoomCold?.(rt.sessionOfRoom(room))
          return ok(await rt.earlierPage(sessionId, body.cursor ?? undefined))
        }
        case 'chat':
          await rt.load()
          return ok(await rt.chatPage(String(body.botId ?? ''), body.cursor ?? undefined, body.steps === true))
        // Advanced queries never activate a Session or run a model. The usage query
        // may refresh its own derived ledger; checkpoint is deliberately NOT a read.
        case 'context-status':
          await rt.load()
          return ok(await rt.contextStatus(body.botId))
        case 'usage-stats':
          await rt.load()
          return ok(await rt.usageStats(body.botId, { sessionId: body.sessionId }))
        case 'memory-review-status':
          await rt.load()
          if (typeof body.botId !== 'string' || body.botId === '') return fail('A Bot id is required', 'bot/invalid')
          if (rt.botOf(body.botId) === undefined) return fail('Unknown Bot', 'bot/not-found')
          // The Advanced page reads both memory switches of the Bot in one call.
          return ok({ ...rt.memoryReviewStatus(body.botId), tidy: rt.memoryTidyStatus(body.botId) })
        case 'checkpoint-bot':
          await rt.load()
          return ok(await rt.checkpointBot(body.botId, { sessionId: body.sessionId }))
        // DSH's own whole-log figures for the current part of a Bot's chat, the ones its
        // status bar shows; a window without that bar shows them in the Bot's details.
        case 'run-stats': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          const projections = ctx.get?.('sessionProjections')
          if (projections === undefined) return ok(null)
          const chatId = rt.chatOf(bot.id)
          const inspected = rt.inspectSession !== undefined
            ? await rt.inspectSession(chatId, session => projections.snapshot(session, RUN_STATS).values).catch(() => undefined)
            : undefined
          if (inspected?.ok) return ok(inspected.value)
          const agent = await rt.resolveAgent(chatId)
          return ok(projections.snapshot(agent.session, RUN_STATS).values)
        }
        case 'usage':
          await rt.load()
          return ok(await rt.usageView({ timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : undefined }))
        case 'room-progress': {
          // Any part id of the group's own Session means the group itself.
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          if (room !== undefined) void rt.openRoomCold?.(rt.sessionOfRoom(room))
          return ok([...rt.roomProgress.entries()].filter(([, entry]) => entry.roomId === (room?.id ?? body.roomId)).map(([callId, entry]) => ({
            callId, replies: rt.groupRowsView(entry.roomId, entry.from, undefined, entry.relayAnchor, true, { live: true }).rows,
            speaking: entry.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id),
          })))
        }
        // The rows a settled round of a group chat shows, from its book.
        case 'group-rows': {
          await rt.load()
          const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
          const from = Number(body.from)
          const to = body.to === undefined ? undefined : Number(body.to)
          if (room === undefined || !Number.isInteger(from) || (to !== undefined && !Number.isInteger(to))) return ok({ rows: [], open: false, speaking: [] })
          void rt.openRoomCold?.(rt.sessionOfRoom(room))
          const view = rt.groupRowsView(room.id, from, to, typeof body.anchor === 'string' ? body.anchor : undefined)
          // The newest call's rows grow while the group works; who is answering shows under them.
          const active = view.open && rt.roomActive(room.id)
          const speaking = active ? [...rt.roomProgress.values()].filter(round => round.roomId === room.id).flatMap(round => round.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id)) : []
          return ok({ ...view, active, speaking })
        }
        case 'create-bot': {
          // `private` and `shell` are the user's own create fields (no acting Bot here):
          // a Bot created private starts without a shell unless `shell` says otherwise.
          const options = { name: body.name, role: body.role, color: body.color, instructions: body.instructions, brief: body.brief, avatar: body.avatar, model: body.model, effort: body.effort, workDir: body.workDir, extraDirs: body.extraDirs, section: body.section, sectionId: body.sectionId, private: body.private, shell: body.shell, reviewerId: body.reviewerId, reviewGuard: body.reviewGuard,
            waitingRole: body.waitingRole === SOLVER_ROLE_ID ? SOLVER_ROLE_ID : undefined, reviewerMade: body.reviewerMade === true,
            solverAuto: body.solverAuto === true, solverModelChoice: body.solverModelChoice === true }
          await rt.load()
          const preparedModel = await rt.prepareCreate(options)
          await rt.bootstrap()
          const pet = options.avatar?.pet
          const bot = pet?.source === 'team' && pet.made === true ? await changePet(async check => {
            const kept = await teamPets().adopt('team', pet.id)
            check()
            return rt.createBot({ ...options, avatar: { ...options.avatar, pet: kept } }, { preparedModel })
          }) : await rt.createBot(options, { preparedModel })
          return okBot(bot)
        }
        case 'set-bot-auto':
          await rt.load()
          return okBot(await rt.setBotAuto(String(body.id ?? ''), body.rev))
        case 'people-seen': {
          const service = callerService(ctx)
          return service ? ok(service.seen()) : fail('Sharing needs multiuser mode', 'bot/refused')
        }
        case 'people-share': {
          if (!callerService(ctx)) return fail('Sharing needs multiuser mode', 'bot/refused')
          await rt.load()
          const id = String(body.id ?? '')
          const bot = rt.botOf(id)
          if (!bot) return fail('Unknown Bot', 'bot/not-found')
          return ok({ state: rt.shareState(id) ?? null, people: peopleOf(bot, { main: rt.isMain(id) }) })
        }
        case 'update-bot':
          if (caller?.role !== undefined && caller.role !== 'owner'
            && ['switches', 'shell', 'denyTools', 'computer', 'apps'].some(key => Object.hasOwn(body, key))) {
            throw refusal('Only the owner can change Bot switches.')
          }
          if (Object.hasOwn(body, 'people')) {
            await rt.load()
            return ok(await rt.setPeople(String(body.id ?? ''), body.people, { expect: body.expect }))
          }
          if (Object.hasOwn(body, 'roles')) throw invalid("A Bot's role changes with role-attach and role-detach")
          await rt.load()
          // `stopReply` is the person's answer to the running-reply question of an agent switch,
          // not a field of the Bot: it never reaches the patch.
          if (Object.hasOwn(body, 'stopReply')) {
            const { stopReply, ...patch } = body
            return okBot(await rt.updateBot(patch.id, patch, undefined, undefined, { stopReply: stopReply === true }))
          }
          return okBot(await rt.updateBot(body.id, body))
        case 'role-attach':
          if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
          if (body.role === 'omni') throw refusal('Choose the Omni Bot from the Omni link.')
          return ok(await rt.attachRole(body.id, body.role))
        case 'role-detach':
          if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
          return ok(await rt.detachRole(body.id, body.role))
        case 'role-catalog':
          return ok(await rt.roleCatalog())
        case 'role-install':
          if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
          return ok(await rt.installRole(body.id))
        case 'role-uninstall':
          if (readOnly !== undefined) return fail(readOnly, 'bot/read-only')
          return ok(await rt.uninstallRole(body.id))
        case 'role-grant':
          return ok(await rt.grantRole(body))
        case 'role-settings':
          return ok(await rt.roleSettings(body))
        case 'role-settings-set':
          return ok(await rt.setRoleSettings(body))
        // A model on another route (parts.js): a chat with history moves to a new part with a
        // handoff; while a reply runs, only with `stopReply` (the person's answer).
        case 'switch-route': {
          await rt.load()
          const args = [String(body?.id ?? ''), String(body?.model ?? ''), body?.effort]
          if (Object.hasOwn(body, 'hermesMove')) {
            const team = rt.teamGeneration()
            const checkActor = () => {
              if (!rt.sameTeam(team)) throw refusal('The Bot team changed. Open Move to Hermes again.')
            }
            return ok(await rt.switchRoute(...args, { hermesMove: body.hermesMove, stopReply: body.stopReply === true, checkActor, signal }))
          }
          return ok(await rt.switchRoute(...args, ...(body?.stopReply === true ? [{ stopReply: true }] : [])))
        }
        // Give up one wait for a hand-off that will not come back: only that sub-work
        // closes, with an explicit result for the work above it.
        case 'abandon-work':
          await rt.load()
          if (await rt.abandonWork?.(String(body.id ?? '')) !== true) return fail('That wait is no longer open', 'bot/stale')
          return ok(true)
        // The repair card's Retry, once the user fixed what failed the Bot's turn.
        case 'resume': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          await rt.resumeBot(bot)
          return ok(true)
        }
        // The avatar library: photos the user imported once, kept beside the team.
        case 'avatar-library':
          await rt.load()
          return ok(await rt.avatarLibraryView({ offset: body.offset, limit: body.limit }))
        case 'avatar-import':
          await rt.load()
          return ok(await rt.avatarLibraryImport(Array.isArray(body.items) ? body.items : []))
        case 'avatar-delete':
          await rt.load()
          return ok(await rt.avatarLibraryDelete(String(body.id ?? '')))
        case 'delete-bot': {
          await rt.load()
          // The deleted Bot's parts, whose composer state the page removes.
          const deletedParts = await rt.deleteBot(body.id)
          return ok({ ...(await callerView()), deletedParts })
        }
        case 'drafts-swept':
          await rt.load()
          return ok(await rt.draftsSwept(body.ids))
        case 'private-release':
          await rt.load()
          await rt.releaseArchive(String(body.id ?? ''))
          return ok(await callerView())
        case 'prepare-omni-operator':
          if (caller?.role !== undefined && caller.role !== 'owner') throw refusal('Only the owner can select an Omni operator.')
          return ok(await prepareOmniOperator(body))
        case 'set-chief':
        case 'set_chief':
          if (caller?.role !== undefined && caller.role !== 'owner') throw refusal('Only the owner can select the chief.')
          await rt.setChief(body.id)
          return ok(await callerView())
        case 'dismiss-migration-notice':
          if (caller?.role !== undefined && caller.role !== 'owner') throw refusal('Only the owner can dismiss a Bot team update.')
          await rt.load()
          if (body.id === HERMES_REMOTE_NOTICE) await rt.dismissRemoteHermesNotice()
          else await rt.dismissMigrationNotice(String(body.id ?? ''))
          return ok(await callerView())
        case 'set_main':
        case 'set-main':
          if (!ownerOnly && (caller?.role === 'admin' || body.primary === true || typeof body.replace === 'string'
            || (body.main === false && rt.isChief?.(body.id))
            || (body.main !== false && state.positions === 1 && !rt.chiefOf?.()))) {
            throw refusal('Only the owner can select the chief.')
          }
          await rt.load()
          await rt.setMain(body.id, body.main !== false, {
            primary: body.primary === true,
            replace: typeof body.replace === 'string' ? body.replace : undefined,
          })
          return ok(await callerView())
        case 'create-room': {
          await rt.load()
          const room = await rt.createRoom({ members: Array.isArray(body.members) ? body.members : [], name: body.name, section: body.section, sectionId: body.sectionId, ...(typeof body.admin === 'string' ? { admin: body.admin } : {}) })
          if (body.greet === true) await rt.greetRoom(room.id).catch(error => rt.warn('omni-ui: greeting in %s failed: %s', room.name, error))
          return ok(room)
        }
        case 'update-room': {
          await rt.load()
          const { room, changes } = await rt.updateRoom(body.id, {
            name: body.name,
            notice: body.notice,
            mode: body.mode,
            admin: body.admin,
            members: Array.isArray(body.members) ? body.members : undefined,
            add: Array.isArray(body.add) ? body.add : undefined,
            remove: Array.isArray(body.remove) ? body.remove : undefined,
            workDir: body.workDir,
            extraDirs: body.extraDirs,
            permission: body.permission,
            section: body.section,
            sectionId: body.sectionId,
          })
          return ok({ room: (await callerView()).rooms.find(entry => entry.id === room.id), changes })
        }
        case 'folders':
        case 'folder-probe':
        case 'folder-pick':
        case 'folder-list':
          await rt.load()
          return ok(await rt.folderEndpoint(endpoint, body, signal))
        case 'team-workspace':
          await rt.load()
          return ok({ team: await rt.setTeamWorkspace(String(body.path ?? '')) })
        case 'add-agent':
          await rt.load()
          return ok(await rt.addAgent(body))
        case 'update-agent':
          await rt.load()
          return ok(await rt.updateAgent(body.agentId, body))
        case 'agent-presets':
          return ok(await rt.presets())
        case 'agent-session':
          await rt.load()
          return ok({ sessionId: await rt.createAgentSession(body.agentId, body.workspaceId) })
        case 'agent-adopt':
          await rt.load()
          return ok({ sessionId: await rt.adoptAgentSession(body.agentId, body.sessionId) })
        case 'bot-session-adopt':
          await rt.load()
          return ok({ sessionId: await rt.adoptBotSession(body.botId, body.sessionId, body.sourceSessionId) })
        // A DSH bot becomes a Bot of the team, keeping its Session, folder and name.
        case 'agent-bot-adopt':
          await rt.load()
          return ok(await rt.adoptAsBot(body.agentId))
        case 'agent-bot-rollback':
          await rt.load()
          return ok(await rt.rollbackAdoption(body.agentId))
        case 'agent-archive':
          await rt.load()
          await rt.archiveAgentSession(body.agentId, body.sessionId)
          return ok(true)
        case 'agent-rename':
          await rt.load()
          await rt.renameAgentSession(body.agentId, body.sessionId, body.title)
          return ok(true)
        case 'remove-agent':
          await rt.load()
          await rt.removeAgent(body.agentId)
          return ok(await callerView())
        case 'set-flags':
          await rt.load()
          return ok(await rt.setFlags(body.id, body))
        case 'section-save':
          await rt.load()
          return ok(await rt.saveSection(body))
        case 'section-order':
          await rt.load()
          await rt.reorderSections(body.ids)
          return ok(await callerView())
        case 'section-delete':
          await rt.load()
          await rt.deleteSection(body.id)
          return ok(await callerView())
        case 'delete-room':
          await rt.load()
          await rt.deleteRoom(body.id)
          return ok(await callerView())
        case 'approval-answer':
          rt.answerApproval(body.id, body.choice, body.client, { ownerOnly })
          return ok(true)
        case 'grant-approval': {
          if (typeof body.id !== 'string' || typeof body.offer !== 'string'
            || Object.keys(body).some(key => key !== 'id' && key !== 'offer')) {
            return fail('Choose one approval', 'bot/invalid')
          }
          const result = await claimGrant(rt, ticket)
          if (result.allowed === 'unknown') {
            return fail('The answer was not confirmed. Look again.', 'bot/unconfirmed')
          }
          if (result.allowed !== true) {
            return fail('This approval is no longer open', 'bot/stale')
          }
          return ok(result.live ? { grantId: result.grantId } : { allowedOnce: true })
        }
        case 'grant-revoke':
          if (typeof body.id !== 'string' || Object.keys(body).length !== 1) {
            return fail('Choose one grant', 'bot/invalid')
          }
          if (rt.holdsLock?.() !== true) {
            return fail(rt.readOnly?.() ?? 'This host cannot save the Bot team.', 'bot/read-only')
          }
          return rt.revokeGrant?.(body.id) === true
            ? ok(true) : fail('This grant has ended', 'bot/stale')
        // A stop that fails partway still parks the goal, or it wakes the admin again.
        case 'stop-member-work':
          try {
            return ok(await rt.stopMemberWork(String(body.roomId ?? ''), String(body.botId ?? '')))
          } finally {
            rt.goalUserStopped?.(String(body.roomId ?? ''))
          }
        case 'stop-room-work':
          try {
            return ok(await rt.stopRoomWork(String(body.roomId ?? '')))
          } finally {
            rt.goalUserStopped?.(String(body.roomId ?? ''))
          }
        case 'goal-draft': {
          await rt.load()
          const result = await rt.goalDraft(String(body.roomId ?? ''), body.text)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(await callerView())
        }
        case 'goal-control': {
          await rt.load()
          const result = await rt.goalControl(String(body.roomId ?? ''), body)
          return result.error !== undefined ? fail(result.error, result.code ?? 'bot/refused') : ok(await callerView())
        }
        case 'stop-chat':
          return ok(await rt.stopChat(String(body.botId ?? '')))
        case 'dismiss-question':
          await rt.load()
          if (rt.own(state.questions, body.sessionId) !== undefined) {
            rt.closeCard(body.sessionId, state.questions[body.sessionId], 'dismissed')
            delete state.questions[body.sessionId]
            await rt.save()
          }
          return ok(true)
        case 'dismiss-view':
          await rt.load()
          if (rt.own(state.views, body.sessionId) !== undefined) {
            rt.closeCard(body.sessionId, state.views[body.sessionId], 'dismissed')
            delete state.views[body.sessionId]
            await rt.save()
          }
          return ok(true)
        case 'secret-set':
        case 'secret-allow':
        case 'secret-cancel':
        case 'secret-update':
        case 'secret-delete':
        case 'secret-source-set':
        case 'secret-source-clear':
          await rt.load()
          return ok(await rt.settingsSecretEndpoint(endpoint, body))
        case 'connector-connect':
        case 'connector-disconnect':
        case 'connector-retry':
        case 'connector-sign-in-code':
        case 'connector-cancel':
        case 'connector-client':
        case 'connector-set':
        case 'connector-add':
        case 'connector-remove':
        case 'connector-import-scan':
        case 'connector-import':
        case 'connector-request-cancel':
        case 'mail-account-add':
        case 'mail-account-remove':
        case 'mail-rule-set':
        case 'mail-send-answer':
        case 'mail-sign-in-code':
          await rt.load()
          return ok(await rt.connectorEndpoint(endpoint, body))
        case 'bot-fresh':
          await rt.load()
          return ok(await rt.startFresh(String(body?.id ?? '')))
        case 'capability-save':
        case 'capability-delete':
        case 'capability-approve':
        case 'bot-capability':
          await rt.load()
          return ok(await rt.capabilityEndpoint(endpoint, body))
        case 'skill-library':
        case 'skill-library-get':
        case 'skill-library-save':
        case 'skill-library-delete':
        case 'bot-skill-add':
        case 'bot-skill-remove':
        case 'bot-skill-mode':
          await rt.load()
          return ok(await rt.skillLibrary.endpoint(endpoint, body, caller))
        case 'schedules':
        case 'schedule-create':
        case 'schedule-delete':
          await rt.load()
          return ok(await rt.scheduleEndpoint(endpoint, body))
        case 'memory-view':
        case 'memory-ask':
        case 'memory-pin':
        case 'memory-tidy-undo':
        case 'memory-layer':
        case 'memory-move':
        case 'memory-forget':
        case 'memory-history':
        case 'memory-restore':
          await rt.load()
          return ok(await rt.memoryEndpoint(endpoint, body))
        case 'learning-answer':
          await rt.load()
          return ok(await rt.learningEndpoint(endpoint, body))
        case 'answer-question': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          return ok(await rt.answerQuestion(
            body.sessionId,
            body.questionId,
            body.answer,
            body.requestId === undefined ? undefined : { requestId: body.requestId },
          ))
        }
        case 'view-reply': {
          if (typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          await rt.load()
          return ok(await rt.answerView(
            body.sessionId,
            body.viewId,
            body.action,
            body.values,
            body.requestId === undefined ? undefined : { requestId: body.requestId },
          ))
        }
        // A photo for the next `send`, one per call: a phone's link carries a few MB per
        // message, so photos travel one by one and the message names them.
        case 'stage-image': {
          const mediaType = String(body.mediaType ?? '')
          const data = typeof body.data === 'string' ? body.data : ''
          if (!STAGED_TYPES.has(mediaType) || data === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return fail('This is not a photo Omni can send', 'bot/invalid')
          const now = Date.now()
          for (const [id, entry] of staged) if (entry.at < now - STAGED_MS) staged.delete(id)
          const id = randomUUID()
          staged.set(id, { mediaType, data, at: now })
          return ok({ id })
        }
        case 'send': {
          const text = String(body.text ?? '').trim()
          const ids = Array.isArray(body.images) ? body.images.map(String) : []
          if ((text === '' && ids.length === 0) || typeof body.sessionId !== 'string') return fail('Nothing to send', 'bot/invalid')
          if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'steer') return fail('Choose queue or steer mode', 'bot/invalid')
          const images = ids.map(id => staged.get(id))
          if (images.some(entry => entry === undefined)) return fail('A photo did not arrive. Send it again.', 'bot/stale')
          await rt.load()
          const blocked = sendGuardFailure(text)
          if (blocked !== undefined) return fail(blocked.message, blocked.code)
          const admitted = browserSend.getStore()
          await rt.sendUser({
            sessionId: body.sessionId,
            voicePane: body.voicePane,
            ...(body.mode !== undefined ? { mode: body.mode } : {}),
            content: [
              ...(text === '' ? [] : [{ type: 'text', text }]),
              ...images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data })),
            ],
          }, admitted === undefined ? undefined : () => !signal?.aborted && admitted())
          for (const id of ids) staged.delete(id)
          return ok(true)
        }
        case 'btw-delete': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '' || typeof body.cardId !== 'string' || body.cardId === '') return fail('Nothing to delete', 'bot/invalid')
          await rt.load()
          return ok(await rt.btwDelete({ sessionId: body.sessionId, cardId: body.cardId }))
        }
        // Side chats in the Bot's panel: each question is an aside on a fresh
        // snapshot of this Bot's private chat; the earlier finished pairs of
        // that chat ride along. Nothing is written into the Session.
        case 'side-new': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to open', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideNew({ sessionId: body.sessionId }))
        }
        case 'side-ask': {
          if (typeof body.sessionId !== 'string' || body.sessionId === '') return fail('Nothing to ask', 'bot/invalid')
          if (body.chatId !== undefined && typeof body.chatId !== 'string') return fail('Nothing to ask', 'bot/invalid')
          if (String(body.text ?? '').trim() === '') return fail('Write a question.', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideAsk({ sessionId: body.sessionId, chatId: body.chatId, recent: body.recent === true, text: String(body.text) }))
        }
        case 'side-cancel': {
          if (typeof body.chatId !== 'string' || body.chatId === '' || typeof body.entryId !== 'string' || body.entryId === '') return fail('Nothing to cancel', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideCancel({ chatId: body.chatId, entryId: body.entryId }))
        }
        case 'side-close': {
          if (typeof body.chatId !== 'string' || body.chatId === '') return fail('Nothing to close', 'bot/invalid')
          await rt.load()
          return ok(await rt.sideClose({ chatId: body.chatId }))
        }
        case 'update-check': {
          const fresh = body.fresh === true
          const reply = { ...(await rt.updateCheck({ fresh })), dsh: (await rt.dshUpdateCheck?.({ fresh })) ?? null }
          if (web) {
            if (!updateOwner) reply.server = { updates: 'none' }
            else if (updatesOff) reply.server = { updates: 'off' }
            else if (supervisorOf() !== null) reply.server = { updates: 'owner', force: rollbackCapable(process.env) }
            else if (process.env.AUTOMAGIK_IMAGE_BUILD !== undefined) reply.server = { updates: 'none' }
          }
          return ok(reply)
        }
        case 'update-install':
          return ok(rt.updateStart())
        case 'dsh-update-install':
          return ok(rt.dshUpdateStart?.())
        case 'repo-stars':
          return ok(await rt.repoStars())
        case 'browser-frame': {
          if (rt.browserFrame === undefined && rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          const frame = typeof rt.browserFrame === 'function' ? await rt.browserFrame(String(body.botId ?? '')) : undefined
          if (frame === undefined) return fail('This Bot has no open browser', 'bot/not-found')
          return ok(frame)
        }
        // The Desktop window's long poll for read_browser, and its answers.
        // The panel's long poll: only where a window has the panel (browser.js).
        case 'browser-wait': {
          if (!rt.browserEnabled) return fail('Bot browsers are off on this host', 'bot/browser-off')
          const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : ''
          if (clientId === '') return fail('A browser poll needs a clientId', 'bot/invalid')
          await rt.load()
          const requests = await rt.browserChannel.wait(clientId, rt.browserOpen(body.open), body.native === true)
          return ok({ requests, holds: rt.browserChannel.holdSnapshot() })
        }
        case 'browser-result':
          if (!rt.browserEnabled) return fail('Bot browsers are off on this host', 'bot/browser-off')
          return ok(rt.browserChannel.result(body))
        case 'voice-pane':
          return ok(rt.roleRuntime.voice.presence(body))
        case 'voice-wait':
          return ok(await rt.roleRuntime.voice.wait(body, signal))
        case 'voice-spoken':
          return ok(rt.roleRuntime.voice.acknowledge(body))
        // The Privacy page (privacy.js): what the desktop app may share, all off until switched on.
        // Images (imagegen.js): how they are made here, and a generation's progress for its card.
        // `detail: true` also asks why an inherited key was skipped when nothing can draw.
        case 'image-access':
          return ok(body.detail === true ? await rt.images.accessDetail() : await rt.images.access())
        case 'image-progress':
          return ok(rt.images.progress(String(body.callId ?? ''), body.seen))
        // Pets (pets.js): the Codex-format avatars on this computer, and codex-pets.net's.
        case 'pets':
          return ok(await teamPets().list())
        case 'pet-studio-sources':
          return ok(await petStudio().sources(body, caller))
        case 'pet-studio-start':
          return ok(await petStudio().start(body, caller))
        case 'pet-studio-reference':
          return ok(await petStudio().reference(body, caller))
        case 'pet-studio-read':
          return ok(await petStudio().read(body, caller))
        case 'pet-studio-edit':
          return ok(await petStudio().edit(body, caller))
        case 'pet-studio-draw':
          return ok(await petStudio().draw(body, caller))
        case 'pet-studio-progress':
          return ok(await petStudio().progress(body, caller))
        case 'pet-studio-cancel':
          return ok(await petStudio().cancel(body, caller))
        case 'pet-studio-compose':
          return ok(await petStudio().compose(body, caller))
        case 'pet-studio-save':
          return await changePet(async () => ok(await petStudio().save(body, caller)))
        case 'pet-studio-discard':
          return ok(await petStudio().discard(body, caller))
        case 'pets-browse':
          return ok(await teamPets().browse({ query: body.query, page: body.page, sort: body.sort }))
        case 'pet-rename':
          return await changePet(async check => ok(await teamPets().rename(body.id, body.name, check)))
        case 'pet-delete': {
          await rt.load()
          return await changePet(async check => {
            await teamPets().remove(body.id, { check, releaseWearers: () => updatePetWearers(body.id, check) })
            return ok({})
          })
        }
        case 'pet-use': {
          await rt.load()
          return await changePet(async check => {
            const bot = rt.botOf(body.botId)
            if (!bot) return fail('Unknown Bot', 'bot/not-found')
            const source = String(body.source ?? ''), id = String(body.id ?? '')
            if (isSolverLooks(bot) && (source !== 'team' || !await rt.studioPetOf(source, id))) {
              throw refusal(SOLVER_WEARS)
            }
            const pet = await teamPets().adopt(source, id)
            check()
            return rt.withLookHold(bot.id, async () => {
              const admit = ({ bot: current }) => {
                check()
                if (isSolverLooks(current) && (source !== 'team' || pet.made !== true)) throw refusal(SOLVER_WEARS)
              }
              const current = rt.botOf(bot.id)
              if (!current) throw refusal('Unknown Bot')
              admit({ bot: current })
              const worn = { source: pet.source, id: pet.id, version: pet.version, ...(pet.sleep ? { sleep: true } : {}),
                ...(pet.rev ? { rev: pet.rev } : {}) }
              return okBot(await rt.updateBot(bot.id, { avatar: { ...current.avatar, image: undefined, pet: worn } },
                undefined, undefined, { admit }))
            })
          })
        }
        case 'privacy':
          return ok(privacy.view())
        case 'privacy-set':
          return ok(privacy.set(String(body.share ?? ''), body.on === true))
        case 'browser-state': {
          if (rt.browserControl === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          const state = await rt.browserControl(botId, 'state')
          if (state === undefined) return fail('This Bot has no open browser', 'bot/not-found')
          const hold = rt.browserChannel?.holdOf(botId) ?? null
          return ok({ ...state, hold: hold === null ? null : { by: hold.by, note: hold.note } })
        }
        // The person driving the page from the app panel: every action of theirs holds the
        // browser, so the Bot's own browser tools wait until it is given back.
        case 'browser-control': {
          if (rt.browserControl === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          const action = String(body.action ?? '')
          const args = body.args && typeof body.args === 'object' ? body.args : {}
          // The session refuses an action while a user hold is on (the Bot must wait), so the
          // person's own action takes the hold off for its duration and puts it back after:
          // the Bot never sees a window to act between their actions.
          return await changeBrowser(botId, body, async holdView => {
            const previous = rt.browserChannel?.holdOf(botId) ?? null
            if (rt.browserChannel !== undefined) rt.browserChannel.setHold(botId, null)
            let value
            try {
              value = await rt.browserControl(botId, action, args)
            } finally {
              if (rt.browserChannel !== undefined && (!holdView || rt.browserChannel.holdOf(botId) === null)) {
                rt.browserChannel.setHold(botId, previous !== null && previous.by === 'user'
                  ? previous
                  : { by: 'user', reason: 'takeover', note: 'The user is controlling this browser.', panel: true })
              }
            }
            if (value === undefined) return fail('This Bot has no open browser', 'bot/not-found')
            return ok({ action, value })
          })
        }
        case 'browser-takeover': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          return await changeBrowser(botId, body, async holdView => {
            // Taking over a handoff keeps its reason, note, and call, so its card stays up.
            const asked = rt.browserChannel.holdOf(botId)
            if (body.callId !== undefined && asked?.callId !== body.callId) return fail('This handoff is no longer open', 'bot/stale')
            const hold = rt.browserChannel.setHold(botId, asked?.callId !== undefined
              ? { by: 'user', reason: asked.reason, note: asked.note, callId: asked.callId }
              : { by: 'user', reason: 'takeover', note: 'The user is controlling this browser.' })
            if (holdView) {
              await holdView(true)
              if (rt.browserChannel.holdOf(botId) !== hold) return fail('This handoff is no longer open', 'bot/stale')
            }
            return ok(true)
          })
        }
        // A card's 'done' or 'skip' says how the handoff went. The panel's Give back
        // sends no outcome, so its reply only says that control returned to the Bot.
        case 'browser-give-back': {
          if (rt.browserChannel === undefined) return fail('Bot browsers are off on this host', 'bot/browser-off')
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          if (body.outcome !== undefined && !['done', 'skip', 'returned'].includes(body.outcome)) return fail('Nothing to send', 'bot/invalid')
          return await changeBrowser(botId, body, async holdView => {
            const hold = rt.browserChannel.holdOf(botId)
            if (hold === null) return fail('This browser is not held', 'bot/forbidden')
            if (body.callId !== undefined && body.callId !== (hold.callId ?? null)) return fail('This handoff is no longer open', 'bot/stale')
            // The native relay has its own hold. Leave the host hold in place until the
            // desktop window acknowledges release, then clear it before waking the Bot.
            let cleared = false
            let releaseStarted = false
            try {
              if (!holdView) {
                rt.browserChannel.setHold(botId, null)
                cleared = true
              }
              let agent, message
              if (hold.callId !== undefined) {
                const sessionId = rt.chatOf(botId)
                const reply = handoffReply(hold, body.outcome)
                await rt.ensureCapabilities(sessionId)
                agent = await rt.resolveAgent(sessionId)
                message = createUserMessage({ content: [{ type: 'text', text: reply.text }], source: reply.source })
              }
              if (holdView) {
                const stillHeld = () => rt.botOf(botId) && rt.browserChannel.holdOf(botId) === hold
                if (!stillHeld()) return fail('This handoff is no longer open', 'bot/stale')
                releaseStarted = true
                await holdView(false)
                if (!stillHeld()) return fail('This handoff is no longer open', 'bot/stale')
                rt.browserChannel.setHold(botId, null)
                cleared = true
              }
              if (agent !== undefined) {
                agent.followup(message)
                // A successful followup already queued the answer and woke the Bot. A
                // desktop flush failure must not take its browser away again.
                try { await ctx.sessions.flush(agent.session) } catch (error) {
                  if (!holdView) throw error
                  const kind = errorKind(error)
                  rt.noteFailure({ source: 'api', text: `${endpoint}: ${kind}`, code: kind, stack: error?.stack })
                }
              }
            } catch (error) {
              if (rt.botOf(botId)) {
                const current = rt.browserChannel.holdOf(botId)
                if (cleared && current === null) rt.browserChannel.setHold(botId, hold)
                if (releaseStarted && hold.by === 'user' && !hold.panel && (current === hold || (cleared && current === null))) {
                  await holdView(true).catch(() => {})
                }
              }
              throw error
            }
            return ok(true)
          })
        }
        case 'browser-stop': {
          await rt.load()
          const botId = String(body.botId ?? '')
          if (!rt.botOf(botId)) return fail('Unknown Bot', 'bot/not-found')
          return await changeBrowser(botId, body, async holdView => {
            const sessionId = rt.chatOf(botId)
            if (sessionId && rt.live.get(sessionId)?.turn !== undefined) {
              const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
              agent?.cancel({ kind: 'user' })
            }
            for (const room of Object.values(rt.state.rooms ?? {})) {
              if (room.members?.includes(botId)) await rt.stopMemberWork?.(room.id, botId)
            }
            rt.browserChannel?.setHold(botId, { by: 'user', reason: 'stopped', note: 'The user is controlling this browser.' })
            await holdView?.(true)
            return ok(true)
          })
        }
        case 'new-part': {
          await rt.load()
          return ok(await rt.recoverNewPart(String(body.botId ?? ''), body.sessionId === undefined ? undefined : String(body.sessionId)))
        }
        // "New session" and "open an earlier session" on an abot's chat: ordinary
        // parts moves (parts.js), the same mechanism every Bot's chat uses.
        case 'bot-new-part': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.newPart(rt.chatOf(bot.id)))
        }
        case 'bot-open-part': {
          await rt.load()
          const bot = rt.botOf(String(body.botId ?? ''))
          if (bot === undefined) return fail('Unknown Bot', 'bot/not-found')
          return ok(await rt.switchPart(bot.id, String(body.sessionId ?? '')))
        }
        case 'diagnostics':
          await rt.load()
          return ok(await rt.diagnostics.report(body))
        case 'diagnostics-log':
          return ok(await rt.diagnostics.logText())
        case 'diagnostics-clear':
          await rt.diagnostics.clear()
          return ok(true)
        default:
          if (added !== undefined) {
            if (isWindowEndpoint(added)) return ok(await added.fn(body, signal, windowSeen))
            const around = rt.extended.aroundOf(endpoint)
            if (around === undefined) return ok(await added.fn(body, signal, false))
            let canCall = true
            const next = (nextBody = body) => {
              if (!canCall) throw new Error('ds-bot: next can serve an endpoint once during its wrapper')
              canCall = false
              return added.fn(nextBody, signal, false)
            }
            try {
              const value = around(body, signal, next)
              return ok(typeof value?.then === 'function' ? await value : value)
            } finally {
              canCall = false
            }
          }
          if (endpoint.startsWith('computer-')) {
            if (caller?.role !== undefined && caller.role !== 'owner'
              && ['computer-set-level', 'computer-revoke-app', 'computer-set-enabled'].includes(endpoint)) {
              throw refusal('Only the owner can change Bot computer settings.')
            }
            await rt.load()
            return ok(await rt.computerEndpoint(endpoint.slice('computer-'.length), body))
          }
          return fail(`Unknown endpoint ${endpoint}`, 'bot/not-found')
      }
    } catch (error) {
      const code = errorCode(error)
      // A message meant for the user is opt-in: this code names it with its own `bot/`
      // or `memory/` code (memory writes `memory/*`). Any other error may be a
      // provider's, carrying its request or endpoint text, or a file system's, carrying
      // a path: neither the log nor the reply says its message, only its kind.
      if (code !== 'bot/internal' && exposition(error) !== undefined) return fail(error.message, code, error.reason, endpoint)
      if (PET_STUDIO.has(endpoint)) return fail('The pet studio could not complete this action. Try again.', 'bot/refused')
      if (VAULT.has(endpoint)) return fail('The vault did not answer.', 'bot/internal')
      const kind = errorKind(error)
      rt.noteFailure({ source: 'api', text: `${endpoint}: ${kind}`, code: kind, stack: error?.stack })
      return fail(`Something went wrong (${kind}).`, code)
    }
  }

  const sendGuardFailure = (text) => {
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) return { message: readOnly, code: 'bot/read-only' }
    if (rt.loginTextMatches?.(text) === true) return { message: CODE_REFUSED, code: 'bot/refused' }
    return undefined
  }

  const sendChat = async ({ sessionId, text, requestId, agentAccess }) => {
    const cleanText = String(text ?? '').trim()
    if (cleanText === '' || typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, error: Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' }) }
    }
    try {
      await rt.load()
      const blocked = sendGuardFailure(cleanText)
      if (blocked !== undefined) return { ok: false, error: Object.assign(new Error(blocked.message), { code: blocked.code }) }
      await rt.sendUser({
        sessionId,
        requestId,
        content: [{ type: 'text', text: cleanText }],
        ...(agentAccess !== undefined ? { agentAccess } : {}),
      })
      return { ok: true, value: true }
    } catch (error) {
      return { ok: false, error }
    }
  }
  const agentAccess = createAgentAccess(rt, handle, { transaction: adminTransaction, enterRequestOwnership, sendChat })
  rt.agentAccess = agentAccess
  ctx.effect(() => {
    void agentAccess.resume().catch(() => rt.warn('Agent access could not start'))
    return () => agentAccess.close()
  }, 'ds-bot: agent access')

  // A pet's sheet for the marks that wear it, and a character's baked sheet written into
  // Codex's own pets folder, as bytes rather than JSON. The write streams its body, which a
  // GET cannot have, so it has a route of its own. A failure says its kind only: the raw
  // message names the absolute path of the sheet or of Codex's folder, and the log gets
  // the kind and the stack's frames, never that message.
  const petFailure = (where, error) => {
    const kind = errorKind(error)
    rt.noteFailure({ source: 'api', text: `${where}: ${kind}`, code: kind, stack: error?.stack })
    return Response.json({ error: `Something went wrong (${kind}).` }, { status: error?.code === 'bot/invalid' ? 400 : 500 })
  }
  const gatedOwner = request => multiuserMode() || (callerService(ctx) && request.headers.has('x-automagik-principal'))
  ctx.effect(() => ctx.connection.fetch.register({
    path: PET_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const url = new URL(request.url)
      try {
        const source = url.searchParams.get('source') ?? ''
        const bytes = await teamPets().file(source, url.searchParams.get('id') ?? '', url.searchParams.get('part') === 'sleep' ? 'sleep' : 'sheet')
        if (!bytes) return new Response('Not found', { status: 404 })
        const headers = { 'content-type': 'image/webp', 'cache-control': 'private, max-age=3600' }
        if (source === 'team') {
          headers['cache-control'] = 'private, no-cache'
          const etag = '"' + createHash('sha256').update(bytes).digest('hex') + '"'
          headers.etag = etag
          if (request.headers.get('if-none-match')?.split(',').some(value => {
            const tag = value.trim().replace(/^W\//, '')
            return tag === '*' || tag === etag
          })) return new Response(null, { status: 304, headers })
        }
        return new Response(bytes, { status: 200, headers })
      } catch (error) {
        return petFailure('pet route', error)
      }
    },
  }), 'ds-bot: pet route')
  // A generated image (imagegen.js) for its card, by its id.
  ctx.effect(() => ctx.connection.fetch.register({
    path: IMAGE_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const bytes = await rt.images.imageFile(new URL(request.url).searchParams.get('id') ?? '').catch(() => undefined)
      if (!bytes) return new Response('Not found', { status: 404 })
      return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=86400' } })
    },
  }), 'ds-bot: image route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: PET_CODEX_ROUTE,
    methods: ['PUT'],
    requestBody: 'streaming',
    fetch: async (request) => {
      if (gatedOwner(request)) {
        const viewer = rt.ownerViewer(request)
        if (!viewer || request.headers.get('x-automagik-viewer') !== viewer.id) {
          return Response.json({ code: 'bot/viewer-changed', error: 'Your sign-in changed; reload this page.' },
            { status: 403, headers: { 'cache-control': 'no-store' } })
        }
        if (!callerService(ctx)) return new Response(null, { status: 503 })
      }
      const url = new URL(request.url)
      const id = url.searchParams.get('id') ?? ''
      try {
        const bytes = Buffer.from(await request.arrayBuffer())
        return Response.json(await teamPets().toCodex(id, { name: url.searchParams.get('name') ?? id, description: url.searchParams.get('description') ?? '', bytes, part: url.searchParams.get('part') === 'sleep' ? 'sleep' : 'sheet' }))
      } catch (error) {
        return petFailure('pet to Codex route', error)
      }
    },
  }), 'ds-bot: pet to Codex route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: MCP_PATH,
    methods: ['POST', 'GET', 'DELETE', 'OPTIONS'],
    requestBody: 'streaming',
    fetch: request => agentAccess.fetch(request),
  }), 'ds-bot: MCP route')

  // How a user message reaches a Session: a Bot id, a group chat's id, or an earlier
  // part of either resolves to its current part. `content` is the prompt blocks DSH
  // takes (text, image, file receipts); `requestId` lands on the message's source.
  const MAX_CARD_REQUESTS = 500
  const MAX_REQUEST_ID_LENGTH = 256
  const questionAnswers = new WeakSet()
  const viewAnswers = new WeakSet()
  const settledCardRequests = new Map()
  const inFlightCardRequests = new Map()

  const parseRequestId = (options) => {
    if (options === undefined) return undefined
    if (typeof options === 'string') {
      if (options.trim() === '' || options.length > MAX_REQUEST_ID_LENGTH) throw invalid('Invalid requestId')
      return options
    }
    if (options !== null && typeof options === 'object' && !Array.isArray(options)) {
      if (options.requestId === undefined) return undefined
      if (typeof options.requestId !== 'string' || options.requestId.trim() === '' || options.requestId.length > MAX_REQUEST_ID_LENGTH) {
        throw invalid('Invalid requestId')
      }
      return options.requestId
    }
    throw invalid('Invalid request options')
  }

  const resolveCardSession = (sessionRef) => {
    if (rt.botOf(sessionRef)) return rt.chatOf(sessionRef)
    const past = rt.pastOwners.get(sessionRef)
    if (past !== undefined) {
      if (past.roomId === undefined) return rt.chatOf(past.botId)
      const current = rt.roomOf(past.roomId)?.sessions?.[past.botId]
      if (current !== undefined) return current
    }
    return sessionRef
  }

  const hasValidGroupSeat = (card, sessionId) => {
    if (card?.roomId === undefined) return true
    const seatOwner = rt.groupOwners?.get?.(sessionId)
    return seatOwner?.roomId === card.roomId && seatOwner?.botId === card.botId
  }

  const withCardIdempotency = async (kind, cardId, requestId, run) => {
    if (requestId === undefined) return run()
    const settled = settledCardRequests.get(requestId)
    if (settled !== undefined) {
      if (settled.kind !== kind || settled.cardId !== cardId) {
        throw invalid('This requestId was already used for another card')
      }
      return true
    }
    const pending = inFlightCardRequests.get(requestId)
    if (pending !== undefined) {
      if (pending.kind !== kind || pending.cardId !== cardId) {
        throw invalid('This requestId is already in flight for another card')
      }
      return pending.promise
    }
    const promise = (async () => {
      const result = await run()
      settledCardRequests.set(requestId, { kind, cardId })
      while (settledCardRequests.size > MAX_CARD_REQUESTS) {
        settledCardRequests.delete(settledCardRequests.keys().next().value)
      }
      return result
    })()
    inFlightCardRequests.set(requestId, { kind, cardId, promise })
    try {
      return await promise
    } finally {
      if (inFlightCardRequests.get(requestId)?.promise === promise) inFlightCardRequests.delete(requestId)
    }
  }

  const isHiddenTurn = (sessionId) => {
    const info = rt.live?.get(sessionId)?.info
    if (info?.kind !== SOURCE_KIND) return false
    return info.role === 'stopped'
      || info.role === 'handoff-note'
      || (info.role === 'handoff' && info.resume !== true)
      || (info.role === 'request' && info.audience !== 'user')
  }

  async function sendUser({ sessionId: ref, content, requestId = randomUUID(), voicePane, agentAccess, mode = 'queue' }, humanCurrent) {
    if (mode !== 'queue' && mode !== 'steer') throw invalid('Choose queue or steer mode')
    rt.admitRequestPrincipal?.(requestId)
    const past = rt.pastOwners.get(ref)
    const room = rt.roomOf(ref)
    const sessionId = rt.botOf(ref) ? rt.chatOf(ref)
      : room !== undefined ? rt.sessionOfRoom(room)
        : past?.roomId === undefined && past !== undefined ? rt.chatOf(past.botId)
          : past !== undefined ? rt.sessionOfRoom(rt.roomOf(past.roomId)) : ref
    if (room !== undefined || past?.roomId !== undefined) await rt.openRoomCold?.(sessionId)
    await rt.ensureCapabilities(sessionId)
    if (voicePane !== undefined && ref === sessionId) rt.roleRuntime.voice.originate(sessionId, voicePane, requestId)
    const recordProvenance = async () => {
      if (agentAccess === undefined) return false
      const liveSession = ctx.get?.('agents')?.get?.(sessionId)?.session
        ?? ctx.sessions?.get?.(sessionId)
        ?? (await rt.resolveAgent?.(sessionId))?.session
      if (!liveSession) {
        throw Object.assign(new Error('Could not resolve a live session for agent-access provenance.'), { code: 'bot/refused' })
      }
      const data = {
        requestId,
        ...(typeof agentAccess.tokenId === 'string' ? { tokenId: agentAccess.tokenId } : {}),
        tokenName: String(agentAccess.tokenName ?? ''),
        scopes: Array.isArray(agentAccess.scopes) ? [...agentAccess.scopes] : [],
      }
      if (typeof liveSession.appendPluginRecord === 'function') {
        liveSession.appendPluginRecord(AGENT_ACCESS_PROVENANCE_RECORD, data)
      } else if (typeof liveSession.append === 'function') {
        appendPluginRecord(liveSession, AGENT_ACCESS_PROVENANCE_RECORD, data)
      } else {
        throw Object.assign(new Error('Could not persist agent-access provenance.'), { code: 'bot/refused' })
      }
      if (await ctx.sessions?.flush?.(liveSession) === false) {
        throw Object.assign(new Error('Could not persist agent-access provenance.'), { code: 'bot/refused' })
      }
      return true
    }
    const recordedBeforePrompt = await recordProvenance()
    // Never inject a user steer into a hidden Bot-to-Bot turn: degrade cleanly to queue.
    const promptMode = mode === 'steer' && !isHiddenTurn(sessionId) ? 'steer' : 'queue'
    const signal = AbortSignal.timeout(30_000)
    const promptBase = {
      requestId,
      sessionId,
      content,
      ...(agentAccess !== undefined ? { agentAccess } : {}),
    }
    const send = async () => {
      try {
        await ctx.sessionController.prompt({ ...promptBase, mode: promptMode }, signal)
      } catch (error) {
        if (promptMode !== 'steer' || error?.code !== 'session/steer-unavailable') throw error
        await ctx.sessionController.prompt({ ...promptBase, mode: 'queue' }, signal)
      }
    }
    const admission = rt.humanSecretAdmission
    if (admission === undefined || humanCurrent === undefined) await send()
    else await admission.dispatch({ id: sessionId, requestId, content,
      current: () => !signal.aborted && humanCurrent() }, send)
    if (!recordedBeforePrompt) await recordProvenance()
  }

  // The user's answer to an ask_user card, from the web or a channel chat. A Bot id or an
  // earlier part of its own chat (or group member session) means the current one.
  async function answerQuestion(sessionRef, questionId, answer, options) {
    const requestId = parseRequestId(options)
    const admitted = requestId === undefined ? undefined : rt.admitRequestPrincipal?.(requestId)
    const callerRole = admitted?.role ?? rt.ctx.get?.('automagikCaller')?.current?.()?.role
    const sessionId = resolveCardSession(sessionRef)
    return withCardIdempotency('question', questionId, requestId, async () => {
      const question = rt.own(state.questions, sessionId)
      if (question === undefined || question.id !== questionId || !hasValidGroupSeat(question, sessionId)) {
        throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
      }
      const reply = questionReply(question, answer)
      if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
      if (questionAnswers.has(question)) throw Object.assign(new Error('This question is already being answered'), { code: 'bot/stale' })
      questionAnswers.add(question)
      try {
        await rt.ensureCapabilities(sessionId)
        const agent = await rt.resolveAgent(sessionId)
        if (state.questions[sessionId] !== question || !hasValidGroupSeat(question, sessionId)) {
          throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
        }
        const owner = rt.chatOwners.get(sessionId)
        const solverRequest = owner === undefined ? undefined
          : await rt.reviewRequest?.(owner, { question: reply.source.callId, text: answer?.custom })
        if (state.questions[sessionId] !== question || !hasValidGroupSeat(question, sessionId)) {
          throw Object.assign(new Error('This question is no longer open'), { code: 'bot/stale' })
        }
        delete state.questions[sessionId]
        const source = {
          ...reply.source,
          ...(solverRequest ? { solverRequest } : {}),
          ...(callerRole === undefined ? {} : { principalRole: callerRole }),
          ...(requestId === undefined ? {} : { rpcId: requestId }),
        }
        try {
          agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source }))
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          state.questions[sessionId] ??= question
          throw error
        }
        await rt.save()
        return true
      } finally {
        questionAnswers.delete(question)
      }
    })
  }

  // The user's answer to an interactive show_view card, symmetric with answerQuestion.
  // Accepts either `(sessionRef, viewId, { action, values }, options)` or
  // `(sessionRef, viewId, action, values, options)`.
  async function answerView(sessionRef, viewId, actionOrAnswer, valuesOrOptions, maybeOptions) {
    let action
    let values
    let requestOptions
    if (actionOrAnswer !== null && typeof actionOrAnswer === 'object' && !Array.isArray(actionOrAnswer)) {
      action = actionOrAnswer.action
      values = actionOrAnswer.values
      requestOptions = valuesOrOptions
    } else {
      action = actionOrAnswer
      values = valuesOrOptions
      requestOptions = maybeOptions
    }
    const requestId = parseRequestId(requestOptions)
    const admitted = requestId === undefined ? undefined : rt.admitRequestPrincipal?.(requestId)
    const callerRole = admitted?.role ?? rt.ctx.get?.('automagikCaller')?.current?.()?.role
    const sessionId = resolveCardSession(sessionRef)
    return withCardIdempotency('view', viewId, requestId, async () => {
      const pending = rt.own(state.views, sessionId)
      if (pending === undefined || pending.id !== viewId || !hasValidGroupSeat(pending, sessionId)) {
        throw Object.assign(new Error('This view is no longer open'), { code: 'bot/stale' })
      }
      const checked = validateViewAnswer(pending.view, action, values)
      if (checked.error !== undefined) throw Object.assign(new Error(checked.error), { code: 'bot/invalid' })
      const reply = viewReply(pending, action, values)
      if (reply === undefined) throw Object.assign(new Error('Nothing to send'), { code: 'bot/invalid' })
      if (viewAnswers.has(pending)) throw Object.assign(new Error('This view is already being answered'), { code: 'bot/stale' })
      viewAnswers.add(pending)
      try {
        await rt.ensureCapabilities(sessionId)
        const agent = await rt.resolveAgent(sessionId)
        if (state.views[sessionId] !== pending || !hasValidGroupSeat(pending, sessionId)) {
          throw Object.assign(new Error('This view is no longer open'), { code: 'bot/stale' })
        }
        // Claim the view before queueing so a second answer is refused.
        delete state.views[sessionId]
        const source = {
          ...reply.source,
          ...(callerRole === undefined ? {} : { principalRole: callerRole }),
          ...(requestId === undefined ? {} : { rpcId: requestId }),
        }
        try {
          agent.followup(createUserMessage({ content: [{ type: 'text', text: reply.text }], source }))
          await ctx.sessions.flush(agent.session)
        } catch (error) {
          state.views[sessionId] ??= pending
          throw error
        }
        await rt.save()
        return true
      } finally {
        viewAnswers.delete(pending)
      }
    })
  }

  Object.assign(rt, { sendUser, answerQuestion, answerView })

  // An exact Fetch route on the shared /api channel; the browser authenticates with its session cookie.
  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try { body = await request.json() } catch { body = {} }
      const endpoint = String(body?.endpoint ?? '')
      const skillRequest = isSkillEndpoint(endpoint)
      let viewer
      const web = inWebHost()
      const payload = body?.payload
      // DSH authenticates the launch cookie before this route. The supervisor has no gate principal.
      const healthProbe = web && multiuserMode() && supervisorOf() !== null && !request.headers.has('x-automagik-principal') &&
        (endpoint === 'state' || endpoint === 'self-update-status') && body.endpoint === endpoint &&
        Object.keys(body).length === 2 && payload && typeof payload === 'object' && !Array.isArray(payload) &&
        Object.keys(payload).length === 1 && payload.health === true
      if (!healthProbe && (gatedOwner(request) || (endpoint === 'whoami' && callerService(ctx)))) {
        viewer = rt.ownerViewer(request)
        if (!viewer && skillRequest) await rt.skillLibrary?.refuse(endpoint, body?.payload, 'untrusted')
        if (!viewer || (!(endpoint === 'whoami' && body?.viewer === undefined) && body?.viewer !== viewer.id)) {
          return callerJson(fail('Your sign-in changed; reload this page.', 'bot/viewer-changed'))
        }
        if (!callerService(ctx)) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } })
        if (endpoint === 'whoami') return callerJson(ok({ role: 'owner', multiuser: true, viewer }))
      }
      if (skillRequest && viewer === undefined) viewer = rt.ownerViewer(request)
      const updateRole = web && !healthProbe ? (viewer ?? rt.ownerViewer?.(request))?.role : undefined
      if (updateRole !== undefined && promptingEndpoint(endpoint)) rt.lastPersonActivityAt = Date.now()
      // The proof goes only to endpoints; this route's own checks read it as a boolean.
      const proof = appBrowserBridge() ? windowProof(request) : false
      const desktopWindow = proof !== false
      const ticket = endpoint === 'grant-approval' ? mint(request, body?.payload) : undefined
      const dispatch = () => {
        const confirmingVaultSource = endpoint === 'secret-source-set' && body?.payload?.confirm === true
        // RFC 0034 Q10 amendment (owner, 2026-12-06): on Automagik Cloud, setting up Bitwarden and setting,
        // replacing or clearing the Secrets Manager token are taken remotely, and only from the team owner's
        // authenticated session for this workspace. Every other caller is refused, and the refusal is audited.
        const cloudBitwarden = cloudWorkspace() !== undefined && (endpoint === 'bitwarden-setup'
          || (BITWARDEN_TOKEN.has(endpoint) && body?.payload?.provider === SECRETS_MANAGER))
        if (cloudBitwarden) {
          const owner = cloudOwner(request)
          if (owner === undefined) {
            // The refusal is recorded (best effort) before it is answered; the setup holds no token and is not.
            const person = forwardedPrincipal(request)
            const recorded = endpoint === 'bitwarden-setup' ? undefined : rt.auditVaultToken?.({ action: tokenAction(endpoint),
              result: 'refused', actor: { route: 'cloud-refused', ...(person === undefined ? {} : { issuer: person.issuer, subject: person.subject }) } })
            return Promise.resolve(recorded).catch(() => {}).then(() => fail(OWNER_ONLY, 'bot/refused'))
          }
          return handle(endpoint, payload, request.signal, proof, ticket, viewer, updateRole, { route: 'cloud-owner', ...owner })
        }
        if (VAULT_LOCAL.has(endpoint) || confirmingVaultSource || endpoint === 'bitwarden-setup') {
          // DSH rebuilds the request on an internal URL (http://dsh.internal), so the page's own
          // origin is read from what the browser sent: Origin, else Host. Neither means refuse.
          let page
          try {
            const origin = request.headers.get('origin')
            const host = request.headers.get('host')
            page = origin && origin !== 'null' ? new URL(origin) : host ? new URL(`http://${host}`) : undefined
          } catch { page = undefined }
          // RFC 0034 Q10: Pocket and remote may approve but never unlock, so HTTPS from another host is
          // refused too; only the desktop's own window or a page on this computer unlocks.
          // The server gate rewrites its upstream Origin and Host to loopback.
          if (request.headers.has('x-automagik-principal') || (confirmingVaultSource && !desktopWindow)
            || (!desktopWindow && (page === undefined || !/^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(page.hostname)))) {
            return fail('Unlock the vault in Settings on this computer.', 'bot/refused')
          }
          // Clear must reach the adapter to end the activation even when deletion is unavailable.
          const provider = tokenProviders.get(body?.payload?.provider)
          if (endpoint !== 'vault-token-clear' && endpoint !== 'vault-signout' && provider !== undefined
            && process.env.AUTOMAGIK_GATE_CLOUD_WORKSPACE?.trim()) {
            return fail(provider.reasons.get('cloud'), 'bot/refused')
          }
        }
        return handle(endpoint, payload, request.signal, proof, ticket, viewer, updateRole,
          endpoint === 'bitwarden-setup' ? { route: 'local' } : undefined)
      }
      const leave = enterRequestOwnership(endpoint, body?.payload)
      let result
      try {
        result = await (adminActions.has(endpoint) ? ownerTransaction(dispatch) : dispatch())
      } finally {
        leave?.()
        desk.voidTicket(ticket)
        revokeWindowProof(proof)
      }
      const noStore = skillRequest || CLI_LOGIN.has(endpoint) || ALEX_LOGIN.has(endpoint) || VAULT.has(endpoint) || endpoint === 'bitwarden-setup' || VOICE_ACTIONS.has(endpoint) || PET_STUDIO.has(endpoint)
        || endpoint === 'secret-source-set' && body?.payload?.confirm === true
        || ['automations-entry', 'accounts-codex'].includes(endpoint)
        || ['secret-source-detail', 'secret-import', 'secret-import-update', 'secret-import-remove'].includes(endpoint)
        || ['accounts-claude', 'accounts-claude-use', 'accounts-claude-add', 'accounts-claude-remove'].includes(endpoint)
        || ['role-settings', 'role-settings-set'].includes(endpoint)
        || ['agent-access', 'agent-token-create', 'agent-token-revoke'].includes(body?.endpoint)
      return new Response(JSON.stringify(result), { status: 200, headers: {
        'content-type': 'application/json', ...(noStore ? { 'cache-control': 'no-store' } : {}),
      } })
    },
  }), 'omni-ui: api route')

  ctx.effect(() => {
    void rt.load()
    // Registered last, so this disposer runs before the state lock is released.
    // In-flight side questions abort here; their entries stay answering for the
    // next owner.
    return () => Promise.all([rt.btwDispose?.(), rt.sideDispose?.(), studio?.dispose()])
  }, 'omni-ui: load state')
}
