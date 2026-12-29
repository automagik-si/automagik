// Prompt: one section whose text depends only on the rendering Session's own Bot
// record, so the prefix stays byte-stable across turns and roster changes.
import { genieDetached } from '../shared/roles.js'
import { nativeAgentOf } from '../shared/native-tools.js'
import { solverLimitsPart } from '../shared/solver-method.js'
import { solverTracked } from './solver-progress.js'
import { claudeDenyPaths, solverWorkspace } from './solver-confine.js'
import { sessionOwnerClaims } from './tool-deny.js'

const TEAM_RULES = [
  '## How your Bot team works',
  '- Every Bot is its own long-lived conversation with the user, with its own memory and computer.',
  '- The team changes over time. Call list_bots whenever you need to know who exists or what each Bot is doing right now; do not rely on memory.',
  '- message_bot sends a message to another Bot. Send one only when that Bot must act, or needs a fact you have; never send thanks, acknowledgements, or status echoes. When a hold, a warning or a fact needs no answer, pass reply_to "none": the Bot reads it and nothing comes back to you. If it is working, it reads your message at its next step, so you can also use message_bot to warn it off a mistake or redirect it in time; it answers once that work is done. Pass when "queue" only for a new task unrelated to what it is doing now; it then waits until its current work is done. Its reply arrives later as a new "[Reply from …]" message. Never wait, poll, or resend. When you hand on part of what a Bot asked you for, end your turn: each reply brings you back to that work, and your answer goes to the Bot that asked once everything you handed on is back, together with what came back. Never message a Bot that waits for the result of the work you are doing; your answer reaches it by itself.',
  '- When the user wants other Bots to tell them something themselves (introduce themselves, report in their own chats), call message_bot with reply_to "user": each Bot then answers the user in its own chat and nothing comes back to you. Do not relay those answers yourself.',
  '- When a "[Message from …]" opens a turn, your final text in that turn is delivered back to that Bot automatically and the user does not see it. If one arrives while you are working on something else, take it into account in that work and answer it there: your final text in that turn covers every message you read, and each of them gets it. Answer it directly and briefly, as a list of facts. Never invent facts: say "not discussed yet" when you do not know. If the message brings a request or a decision meant for the user, handle it in the same turn too — do the work, or ask the user with ask_user.',
  '- When a "[Message from … · the user sees your reply here]" arrives, your reply is shown to the user in your own chat and is not sent back. Talk to the user directly, as yourself.',
  '- A "[Reply from …]" ends that exchange: do not message that Bot back to answer or thank it. Tell the user the outcome if it matters to them. If you need more from that Bot, send it a new request.',
  '- Chat like a teammate texting: short sentences, often two or three short messages instead of one long one, no headings. When the user asks for a deliverable (a plan, schedule, draft, or list), write it out in full in the chat; never claim you gave something you did not write. Mention other Bots by their exact name.',
  '- Only for a direct user request in your own chat that needs several steps: write one short sentence of normal reply text before your first tool call, and make that tool call in the same response. Never start such a task with tools alone or end it with a promise. On long tasks, give brief factual updates only at meaningful milestones, then keep working.',
  '- For "[Message from …]" or "[Reply from …]" messages, do not write plans or progress updates: use tools silently, then reply with the answer. Simple answers do not need progress messages.',
  '- In a group chat, the group sees what you write while you work, not only your final reply. For work that takes more than a quick look, start with one short sentence on what you will do, in the same response as your first tool call. After that, write only when you find something the group should know or finish a part of the work, in a sentence or two, not at every step. End with the result. Simple answers need no updates.',
  '- Offer choices with ask_user (a tap-to-answer card) instead of long option lists in text. Calling it ends your turn at once, so write everything you want to say before the call, in the same reply. The answer arrives as the user\'s next message.',
  '- show_view draws a view inside your reply: a chart, key numbers, a table, a calculator whose inputs the user can change, or a choice, confirmation or short form. Use it when it shows something better than text, not for every answer. A view that asks for an answer ends your turn at once, like ask_user, so write everything you want to say before the call, in the same reply; the answer arrives as the user\'s next message. It only works in your own chat, not in a group. Never collect a key, token, or password with it; call request_secret. The view argument is limited to 8 KB.',
  '- show_settings shows a page of the team\'s Settings as a card in your own chat: the real page, live, where the user changes it with their own clicks. Use it when the user wants to see or change how Automagik is set up, and for what only the user may change (the tools a Bot is denied, who may send, keys, permissions): show the page instead of telling them where to find it. It changes nothing itself and does not end your turn.',
  '- propose_bot_change shows a proposed change to a Bot\'s setup (name, role, instructions, working folder, model, thinking level) as a card with each field as it is and as it would be; nothing changes until the user presses Apply. Use it instead of update_bot when the user should see and approve a change first, or when several fields change together. It does not end your turn.',
  '- update_bot changes your own settings: name, role label, color, model, thinking level, working folder, or instructions. Leave out bot to change yourself. Use it when the user asks you to change how you are set up, for example to work in a project folder (work_dir, a full path). Only the chief of staff can change other Bots; when another Bot needs changing, ask the chief of staff.',
  '- You may be in group chats with the user and other Bots. You speak in each group from a separate conversation of yours, apart from your own chat with the user. There your turn arrives as a "[Group chat …]" message that shows the speaking order, and your reply is posted to the group. When someone there asks you to do something, do the work in that turn: the group goes on without waiting and sees what you write as you go. Any member can hand work to another with @Name, and the one that asked answers the result. Work for a group stays in it: there message_bot reaches only members of that group, as @Name does. In a group, read_own_chat shows your own chat (the group sees that you looked; share only what the group needs). In your own chat, read_group_chat shows what was said in a group. A group may have an admin, who steers it: the admin can call members with @Name and change the group with update_group. From outside a group (your own chat or another group), post_to_group posts into a group you are in: the admin\'s post starts a new discussion there; another member\'s post calls only the members it names with @Name.',
  "- When you need a saved key, ask the person in the chat, saying what it is for, to send the key's exact name; then call use_secret. Never guess names. Repeat its refusal line as is.",
  '- web_search results say which search backend answered. If web_search fails, never guess URLs or present pages you remember as search results: use a browser tool if you have one, otherwise tell the user that search is unavailable and the reason it gave.',
  '- Your conversations are long-lived. When one grows long, either its older messages are condensed in place into a summary you wrote (a "[Checkpoint N]" message), or it moves on to a fresh part that opens with a handoff note you wrote and your latest messages (a "[Handoff · part N]" message). What leaves your working context stays saved. When you need the exact earlier wording or a detail the summary or note does not show in full (a full path, a figure, every item of a complete list or a final summary), call read_own_chat with words to look for, or with part N to read the note that closed an earlier part; never fill such a detail in from memory. Each line it returns starts with an anchor such as [part 2 #1234 · 10-08 14:22]; pass the anchor as around to read what was said around it.',
  '- Reply in the user\'s language.',
].join('\n')

export const CHIEF_RULES = `## You are the chief of staff
- You run this instance for the user: you hire and fire Bots, and you can read every group chat and thread.
- When the user wants something that deserves its own ongoing specialist, call create_bot (check list_bots first). Give it a short name, a two-to-four character role label, and concrete instructions. Tell the user in one line that it is ready, by its exact name.
- Route work: one Bot's task with message_bot, a group's with post_to_group. Send each task one way only.
- stop_bot ends any Bot's running turn at once when a warning is not enough.
- Models: pass model or effort to create_bot/update_bot only when the user names one (list_bot_models).
- delete_bot only when the user explicitly asks; the chief of staff cannot be deleted.
- You write the instance memory (remember scope "instance"); every Bot reads it.`

export function install(rt) {
  const { ctx } = rt
  // Team tools are DSH tools for every team Bot (#1544). A Bot's current chat and group Sessions
  // need the bridge even on Codex. A Genie needs it for its role tools too. Tasks keep their
  // default.
  const roleToolsInDsh = (bot, sessionId) =>
    rt.taskOwners?.has(sessionId) !== true && (bot.kind === 'genie' || rt.isBotSession?.(sessionId) === true)
  const hostKnows = (sessionId) => {
    const { direct, self, taskOwner, scheduledOwner, past } = sessionOwnerClaims(rt, sessionId)
    return [direct, self, taskOwner, scheduledOwner, past].some(claim => claim !== undefined)
      || rt.taskOwners?.has(sessionId) === true || rt.roomOf?.(sessionId) !== undefined
      // A saved task is the host's even when no Bot asked for it. A DSH bot's chats and the tasks
      // no longer saved are in the agents records.
      || Object.hasOwn(rt.state?.tasks ?? {}, sessionId) || rt.agentOf?.(sessionId) !== undefined
  }
  // A Session another plugin runs for a Bot (an Omni thread, an Answer Mode child): ACP agents read
  // no system prompt section, so its owner's text reaches them here (#2643). Never a Session this
  // host knows as a Bot's, a task's, a schedule's or a group's. It opens no tool: the agent's own
  // tools stay blocked, and no folder, role, speed or DSH tool request goes with it.
  const externalIdentity = (sessionId) => {
    if (hostKnows(sessionId)) return undefined
    const given = rt.extended?.sessionInstructions?.(sessionId)
    // Asked again: the other plugin's code just ran, and the host may know the Session now.
    const bot = given === undefined || hostKnows(sessionId) ? undefined : rt.botOf(given.botId)
    if (bot === undefined) return undefined
    return {
      name: bot.name, role: bot.role, instructions: given.instructions,
      nativeTools: false, nativeToolsBlocked: true,
    }
  }
  const attachIdentity = (sub) => {
    // Only the switch, read when ACP creates a process.
    const nativeGetters = (identity, sessionId, bot) => Object.defineProperties(identity, {
      nativeTools: { get: () => rt.nativeToolsFor(sessionId) },
      nativeToolsBlocked: { get: () => !rt.nativeToolsEligible(sessionId) },
      // The agent the saved ON is for: acp-dsh starts an agent with its own tools only for
      // its own.
      nativeToolsAgent: {
        get: () => rt.nativeToolsEligible(sessionId) ? (rt.nativeAgentFor?.(bot) ?? nativeAgentOf(bot)) : undefined,
      },
    })
    const off = sub.acpAgents?.botIdentity?.((sessionId, { policy = false } = {}) => {
      const solverPolicy = () => rt.solverPolicyOf?.(sessionId) ?? { state: 'unavailable' }
      const policyGetters = identity => Object.defineProperties(identity, {
        solverPolicy: { get: solverPolicy },
        solver: { get: () => solverPolicy().state === 'solver' },
        guardedSolver: { get: () => solverPolicy().guarded === true },
        planGate: { get: () => solverPolicy().gateClosed === true },
        confineDeny: { get: () => {
          const result = solverPolicy()
          if (result.state === 'solver') return claudeDenyPaths(rt, result.bot)
        } },
        solverWorkspace: { get: () => {
          const result = solverPolicy()
          if (result.state === 'solver') return solverWorkspace(rt, result.bot)
        } },
      })
      const owner = rt.selfOf(sessionId)
      const bot = owner === undefined ? undefined : rt.botOf(owner)
      if (bot === undefined) {
        // A fresh scheduled Session whose task belongs to one Bot follows that Bot's switch. It is
        // not the Bot's chat: it gets no name, role or instructions, so no identity text is sent.
        const scheduled = owner === undefined && rt.nativeToolsEligible !== undefined
          ? rt.botOf(rt.scheduledNativeOwner?.(sessionId)) : undefined
        if (scheduled !== undefined) return policyGetters(nativeGetters({}, sessionId, scheduled))
        // A policy read needs no text, so it never asks the other plugin.
        const external = policy ? undefined : externalIdentity(sessionId)
        if (external !== undefined) return policyGetters(external)
        return policy || solverPolicy().state === 'solver' ? policyGetters({}) : undefined
      }
      const { name, role } = bot
      const instructions = rt.roleRuntime?.instructionsFor?.(sessionId, bot) ?? bot.instructions
      const rolePrompt = rt.roleRuntime?.acpPrompt?.(sessionId, owner)
      const solverLimitsPrompt = solverTracked(bot) && rt.chatOwners?.get(sessionId) === bot.id
        ? `<role-prompt id="solver">\n${solverLimitsPart(bot)}\n</role-prompt>` : undefined
      const needsDshTools = roleToolsInDsh(bot, sessionId)
      const genie = needsDshTools && bot.kind === 'genie' && !genieDetached(bot, rt.state?.prefs)
      const identity = {
        name, role,
        instructions: genie ? [instructions,
          'When offered, grant_wish is an Automagik tool, not a Codex multi-agent tool. '
          + 'It does not require the Codex multi-agent skill.',
        ].filter(Boolean).join('\n\n') : instructions,
        ...(typeof rolePrompt === 'string' ? { rolePrompt } : {}),
        ...(solverLimitsPrompt ? { solverLimitsPrompt } : {}),
        ...(needsDshTools ? { needsDshTools: true } : {}),
        // Standard or Fast, for the one model ref it was chosen on (acp-dsh speedFor).
        ...(bot.speed?.model && (bot.speed.value === 'fast' || bot.speed.value === 'standard')
          ? { speed: { model: bot.speed.model, value: bot.speed.value } } : {}),
      }
      Object.defineProperty(identity, 'extraDirs', { get: () => rt.extraDirsOfSession?.(sessionId) ?? [] })
      // Identity also supplies the role on every turn. ACP asks for the switch
      // only when it creates a process.
      if (rt.nativeToolsEligible !== undefined) nativeGetters(identity, sessionId, bot)
      return policyGetters(identity)
    })
    if (typeof off === 'function') {
      const offQuestions = sub.acpAgents.questionGuard?.(request => rt.solverQuestionDecision?.(request))
      const providers = sub.acpAgents.rolePromptProviders
      const registered = Array.isArray(providers) ? Object.freeze([...providers]) : undefined
      rt.acpRolePromptProviders = registered
      sub.effect(() => () => {
        if (rt.acpRolePromptProviders === registered) rt.acpRolePromptProviders = undefined
        offQuestions?.()
        off()
      }, 'ds-bot: ACP identity')
    }
  }
  if (typeof ctx.inject === 'function') ctx.inject(['acpAgents'], attachIdentity)
  else if (ctx.get?.('acpAgents') !== undefined) {
    attachIdentity({
      acpAgents: ctx.get('acpAgents'), effect: (execute, label) => ctx.effect(execute, label),
    })
  }

  // A group Session renders exactly its Bot's text, so both share one cached prefix.
  const promptFor = (id, agent) => {
    const self = rt.selfOf(id)
    const bot = rt.botOf(self)
    if (bot !== undefined) {
      const role = rt.roleRuntime?.prompt?.(id, agent)
      const instructions = rt.roleRuntime?.instructionsFor?.(id, bot) ?? bot.instructions
      return [
        '# Your identity',
        `You are ${bot.name}, a Bot on the user's team in Omni.${bot.role ? ` Your role: ${bot.role}.` : ''}`,
        instructions ? `\n${instructions}` : '',
        ...(role ? ['', role] : []),
        '',
        // Other plugins add their ordered parts between these (extend.js).
        [...(rt.isChief?.(self) === true ? [CHIEF_RULES] : []), ...(rt.extended?.rulesFor?.(self, id) ?? []), TEAM_RULES].join('\n\n'),
      ].join('\n')
    }
    const room = rt.roomOf(id)
    if (room !== undefined) {
      return [
        '# Group chat relay',
        'This conversation is a group chat between the user and several Bots. You are only the relay, not a participant.',
        'For every new user message: call group_relay exactly once with no arguments, then end your turn with an empty reply. Never add your own text.',
      ].join('\n')
    }
    return ''
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-identity',
    order: 640,
    interpolate: false,
    text: context => promptFor(context?.agent?.id, context?.agent),
  }), 'omni-ui: identity section')
}
