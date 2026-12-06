// Extra folders: a Bot, or every member of a group, works in up to 8 folders beyond the
// one its Session was made in. DSH fences `workspace-write` to that one folder and names
// extra writable folders only for the whole deployment, so when a file tool asks to escalate
// a change that lands in the Session's folder or one of its authorized extra folders, the
// host approves it cleanly. Shell escalations still ask the user.
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { within } from './folders.js'
import { refusal } from './refusal.js'
import { unquote } from './text.js'
import { fileTargetsOf as targetsOf, patchParserAvailable } from './native-targets.js'

export const MAX_EXTRA_DIRS = 8

// The reason dsh-sandbox gives an escalation, up to the model's justification.
export const ESCALATION = 'escalate sandbox to danger-full-access:'

export function install(rt) {
  const { ctx } = rt

  // A group with a folder of its own holds every member to the group's folders; in one
  // without, a member keeps its own extra folders and adds the group's.
  const extraDirsOf = ({ botId, roomId } = {}) => {
    const room = rt.roomOf(roomId)
    const own = room?.workDir !== undefined ? [] : rt.botOf(botId)?.extraDirs ?? []
    return [...new Set([...own, ...(room?.extraDirs ?? [])])]
  }

  // A Bot on a hosted/ACP CLI manages its own file permissions through the CLI rather
  // than DSH's sandbox escalation, so DSH sandbox auto-approval applies only to
  // model-backed Sessions, while extra folders still reach the CLI prompt and `--add-dir`.
  const onLocalAgent = (bot) => {
    if (!bot) return false
    const ref = bot.model ?? bot.appliedModel
    return (typeof ref === 'string' && rt.ownToolsRoute?.(ref) === true) || rt.hostOwned?.(bot) === true
  }

  // A group's own Session only relays and has none.
  const extraDirsOfSession = (sessionId) => {
    const botId = sessionId === undefined ? undefined : rt.selfOf(sessionId)
    if (botId === undefined) return []
    return extraDirsOf({ botId, roomId: rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId })
  }

  // Returns verified, existing, unguarded, non-private real paths for a session's extra folders.
  async function verifiedExtraDirsOfSession(sessionId) {
    const dirs = extraDirsOfSession(sessionId)
    if (dirs.length === 0) return []
    const verified = []
    for (const dir of dirs) {
      if (!(await rt.isFolder(dir))) continue
      const realDir = await rt.real(dir)
      if (await isRootOrHome(realDir) || await rt.guarded(realDir)) continue
      if (await rt.privatePathOwner?.(realDir, { self: rt.selfOf(sessionId) })) continue
      if (!verified.includes(realDir)) verified.push(realDir)
    }
    return verified
  }

  // Propagates verified extraDirs onto session.header.extraDirs (consumed by acp-dsh).
  async function syncSessionExtraDirs(session) {
    const sessionId = session?.id
    if (sessionId === undefined || session?.header === null || typeof session?.header !== 'object') return []
    const dirs = await verifiedExtraDirsOfSession(sessionId)
    const current = Array.isArray(session.header.extraDirs) ? session.header.extraDirs : []
    if (current.length === dirs.length && current.every((dir, index) => dir === dirs[index])) return dirs
    try {
      const nextHeader = { ...session.header }
      if (dirs.length > 0) nextHeader.extraDirs = Object.freeze([...dirs])
      else delete nextHeader.extraDirs
      session.header = Object.freeze(nextHeader)
    } catch {}
    return dirs
  }

  // Saved as real paths, in the order given, without repeats. The team workspace may be one.
  async function cleanExtraDirs(input) {
    const items = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : []
    const paths = []
    for (const item of items) {
      const text = unquote(String(item ?? ''))
      if (text === '') continue
      const team = rt.teamFolder()
      const path = await rt.cleanWorkDir(text) ?? (team === undefined ? undefined : await rt.real(team))
      if (path !== undefined) {
        if (await isRootOrHome(path)) throw refusal('An extra folder cannot be a filesystem root or your home folder')
        if (!paths.includes(path)) paths.push(path)
      }
    }
    if (paths.length > MAX_EXTRA_DIRS) throw new Error(`A Bot or a group can have at most ${MAX_EXTRA_DIRS} extra folders`)
    return paths
  }

  // A Bot that adds folders asks for each new one, as it does for a working folder.
  async function approveExtraDirs(exec, { paths, before = [], who, ...places }) {
    for (const path of paths) {
      if (!before.includes(path)) await rt.approveFolder(exec, { path, ...places, who })
    }
  }

  // The file tool calls that ask for an escalation, while they run, by Session and call.
  const escalating = new Map()
  const callKey = (sessionId, callId) => `${sessionId}\n${callId}`
  ctx.on('tools/execute', async (exec, next) => {
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id
    if (exec.arguments?.sandbox_permissions === undefined || exec.callId === undefined || sessionId === undefined) return next()
    const targets = targetsOf(exec.name, exec.arguments)
    if (targets.length === 0) return next()
    const key = callKey(sessionId, exec.callId)
    escalating.set(key, { targets, session: exec.agent.session })
    try {
      return await next()
    } finally {
      escalating.delete(key)
    }
  })

  // Whether every path the call changes lies in the Session's own folder or in one of its
  // extra folders. Only a Session that may write its own folder writes the others too.
  async function covered(call, sessionId) {
    const botId = sessionId === undefined ? undefined : rt.selfOf(sessionId)
    if (botId !== undefined && onLocalAgent(rt.botOf(botId))) return false
    const extras = extraDirsOfSession(sessionId)
    const policy = ctx.get?.('sandboxPolicy')?.resolve?.({ session: call.session })
    const base = rt.sessionFolder(call.session)
    const fs = ctx.get?.('fs')
    if (extras.length === 0 || policy?.mode !== 'workspace-write' || base === undefined) return false
    if (typeof fs?.resolve !== 'function' || typeof fs.processPath !== 'function' || typeof fs.processPathFromHostPath !== 'function') return false
    const dirs = [policy.workspaceRoot ?? call.session?.header?.cwd, ...extras].filter(Boolean)
    const candidates = (await Promise.all(dirs.map(async dir => (await rt.isFolder(dir) ? rt.real(dir) : undefined)))).filter(Boolean)
    const roots = []
    for (const root of candidates) {
      if (!(await isRootOrHome(root))) roots.push(root)
    }
    if (roots.length === 0) return false
    for (const target of call.targets) {
      // Resolve as the file tool does, including ~ and physical symlink/.. traversal.
      const path = fs.processPath(await fs.resolve(target, { cwd: base }))
      if (fs.processPathFromHostPath(path) !== path || !roots.some(root => within(path, root)) || await rt.guarded(path)) return false
      if (await rt.privatePathOwner?.(path, { self: botId })) return false
    }
    return true
  }

  // Ahead of approvals.js, which would show the user a card for it.
  ctx.on('approval/request', async (request, next) => {
    const sessionId = request.agent?.session?.id ?? request.agent?.id
    const call = request.callId === undefined ? undefined : escalating.get(callKey(sessionId, request.callId))
    if (call === undefined || !String(request.reason ?? '').startsWith(ESCALATION)) return next()
    await rt.load()
    return (await covered(call, sessionId)) ? 'allowed-once' : next()
  }, { prepend: true })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (agent?.session !== undefined) {
      await rt.load()
      await syncSessionExtraDirs(agent.session)
    }
    return next()
  })

  const sectionFor = (sessionId) => {
    const extras = extraDirsOfSession(sessionId)
    if (extras.length === 0) return ''
    const bot = sessionId === undefined ? undefined : rt.botOf(rt.selfOf(sessionId))
    if (bot !== undefined && onLocalAgent(bot)) {
      const ref = String(bot.model ?? bot.appliedModel ?? '')
      const note = ref.startsWith('acp-antigravity/')
        ? 'Use full paths for files there. These folders are also passed to your CLI workspace via --add-dir.'
        : 'Use full paths for files there. Your local agent CLI applies its own permissions when working in these folders.'
      return [
        '## Your extra folders',
        `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
        ...extras.map(dir => `- ${dir}`),
        note,
      ].join('\n')
    }
    const fileTools = patchParserAvailable ? 'write, edit or apply_patch' : 'write or edit'
    return [
      '## Your extra folders',
      `Besides your working folder, you also work in ${extras.length === 1 ? 'this folder' : 'these folders'}:`,
      ...extras.map(dir => `- ${dir}`),
      `Use full paths for files there. When the sandbox denies a ${fileTools} there, retry that exact call once with sandbox_permissions "danger-full-access" and a justification: Omni approves it for these folders without asking the user. A shell command that changes files there asks the user, so change those files with the file tools. working_directory can take this conversation into one of these folders.`,
      ...(patchParserAvailable ? [] : ['This DSH version has no public patch parser, so apply_patch escalations still ask the user.']),
    ].join('\n')
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-extra-folders',
    order: 645,
    interpolate: false,
    text: context => sectionFor(context?.agent?.id ?? context?.agent?.session?.id),
  }), 'omni-ui: extra folders section')

  const normCase = path => (process.platform === 'win32' ? path.toLowerCase() : path)
  const containsPath = (inner, outer) => within(normCase(inner), normCase(outer))

  // Extra folders must never target a filesystem root, the user's home directory,
  // or any ancestor above homedir(), even when DSH_HOME is isolated outside $HOME.
  async function isRootOrHome(realDir) {
    if (typeof realDir !== 'string' || realDir === '' || dirname(realDir) === realDir) return true
    const home = await rt.real(homedir())
    if (containsPath(home, realDir)) return true
    return false
  }

  Object.assign(rt, {
    extraDirsOf,
    extraDirsOfSession,
    verifiedExtraDirsOfSession,
    syncSessionExtraDirs,
    cleanExtraDirs,
    approveExtraDirs,
    onLocalAgent,
  })
}
