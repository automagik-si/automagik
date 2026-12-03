import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { AgentRun } from './acp.js'
import { choose } from './adapter.js'
import { decodeImage } from './agent-image.js'
import { AGY_OFF_SETTINGS, agyExtensionRefusal, agyOffPaths, readAgyLog } from './agy-off.js'
import { assertGeneration } from './cli-generations.js'
import { HOME_ENV } from './cli-homes.js'
import { FAILED, MAX_IMAGE_BYTES, REFUSED, SIGNED_OUT, STOPPED, UNAVAILABLE, USAGE_LIMIT } from './image.js'
import { isAuthRequired } from './names.js'

const TOOL = 'generate_image'
const SUBAGENT = 'image-generator'
const EXTENSIONS = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp']])
const SIZES = new Map([['1024x1024', 'square (1:1)'], ['1536x1024', 'landscape (3:2)'], ['1024x1536', 'portrait (2:3)']])

/** A fixed, displayable refusal. Adapter diagnostics must never be used as its message. */
export class AgyImageFailure extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const unavailable = () => new AgyImageFailure(UNAVAILABLE, 'Antigravity could not start drawing. Try again.')
const refused = () => new AgyImageFailure(REFUSED, 'Antigravity used a tool outside the image profile or asked for permission. The image stopped.')
/** Refuse work queued for a different Bot account generation. */
export const agyAccountChanged = () => new AgyImageFailure(SIGNED_OUT, 'The Bot account changed. Start the image again.')

const agentProfile = profile => `---
name: ${profile}
description: Automagik draws or edits one image in this session.
tools: ["${TOOL}"]
excludeDefaultComponents: true
mainAgent: true
subagent: false
hidden: true
commandExecutionPolicy: "off"
---

Use only generate_image.
`

async function profileDirectory(path) {
  try { await mkdir(path, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!(await lstat(path)).isDirectory()) throw unavailable()
}

const savedCandidate = path => typeof path === 'string' && path.length <= 4096 && !path.includes('\0') && isAbsolute(path)
const inside = (path, root) => {
  if (!root) return false
  const part = relative(root, path)
  return part !== '' && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

async function sessionBrain(home, sessionId) {
  if (!home || typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId) ||
      sessionId === '.' || sessionId === '..') return undefined
  const root = join(home, '.gemini', 'antigravity-cli', 'brain')
  for (const dir of [dirname(dirname(root)), dirname(root), root]) {
    if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return undefined
  }
  const path = join(root, sessionId)
  if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return undefined
  const [real, parent] = await Promise.all([realpath(path), realpath(root)])
  if (inside(real, parent)) return path
}

async function readSavedImage(path, roots, trace, brainRoot) {
  let file
  try {
    const real = await realpath(path)
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) {
      trace.saved = 'link'
      return
    }
    const match = roots.find(([, dir]) => inside(real, dir))
    if (!match) {
      const brain = brainRoot && await realpath(brainRoot).catch(() => undefined)
      trace.saved = inside(real, brain) ? 'other session' : 'outside'
      return
    }
    trace.saved = 'not an image'
    if (!stat.isFile()) return
    file = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = await file.stat()
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return
    if (opened.size > MAX_IMAGE_BYTES) {
      trace.saved = 'too large'
      return
    }
    const bytes = Buffer.alloc(opened.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > MAX_IMAGE_BYTES) {
      trace.saved = 'too large'
      return
    }
    const base64 = bytes.subarray(0, length).toString('base64')
    for (const mimeType of ['image/png', 'image/jpeg']) {
      const image = { base64, mimeType }
      if (decodeImage(image, MAX_IMAGE_BYTES)) {
        trace.saved = match[0]
        return image
      }
    }
  } catch {
    if (trace.saved === 'none') trace.saved = 'not an image'
  } finally {
    await file?.close().catch(() => {})
  }
}

// ACP has no separate tool listing on initialize. The profile limits the offer to the model.
// The wire guard sees every announced call (including pending offers and child-session calls).
class AgyImageRun extends AgentRun {
  calls = new Map()
  children = new Set()

  onPermission({ options } = {}) {
    this.spec.trace.denied = true
    this.spec.refuse(refused())
    const reject = options?.find(option => option.kind === 'reject_once')
    return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } }
  }

  onElicitation() {
    this.spec.refuse(refused())
    return { action: 'cancel' }
  }

  onUpdate(update, sessionId) {
    if (update.sessionUpdate === 'subagent_update') {
      const child = update.sessionId
      if (sessionId !== this.sessionId || child === this.sessionId ||
          (update.title === undefined ? !this.children.has(child) : update.title !== SUBAGENT)) {
        this.spec.refuse(refused())
      } else {
        this.children.add(child)
      }
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (!this.busy || !update.toolCallId || (sessionId !== this.sessionId && !this.children.has(sessionId))) {
      this.spec.refuse(refused())
      return
    }
    const key = JSON.stringify([sessionId, update.toolCallId])
    const call = this.calls.get(key)
    const name = update.name ?? call?.name
    const title = update.title ?? call?.title
    const kind = update.kind ?? call?.kind
    const generating = typeof title === 'string' && /^(?:generating image|generating image using prompt:.*)$/is.test(title.trim())
    if (update._meta?.is_mcp_tool_call === true || (name != null ? name !== TOOL :
      !generating || (kind != null && kind !== 'other'))) {
      this.spec.refuse(refused())
      return
    }
    const status = update.status ?? call?.status
    let image = call?.image
    let saved = call?.saved
    let textBlocks = 0
    let imageBlocks = 0
    const texts = typeof update.rawOutput === 'string' ? [update.rawOutput] : []
    if (Array.isArray(update.content)) {
      image = undefined
      for (const item of update.content) {
        const block = item?.type === 'content' ? item.content : item
        if (block?.type === 'text' && typeof block.text === 'string') {
          textBlocks++
          texts.push(block.text)
        }
        if (block?.type !== 'image') continue
        imageBlocks++
        if (image || !['image/png', 'image/jpeg'].includes(block.mimeType)) continue
        const picture = { base64: block.data, mimeType: block.mimeType }
        if (!decodeImage(picture, MAX_IMAGE_BYTES)) {
          this.spec.refuse(new AgyImageFailure(FAILED, 'Antigravity returned an invalid image or one larger than 12 MiB. Try again.'))
          return
        }
        image = picture
      }
    }
    for (const text of texts) {
      for (const match of text.matchAll(/Generated image is saved at (.+?)\.?\s*$/gm)) {
        if (savedCandidate(match[1])) saved = match[1]
      }
      if (status === 'failed' && /denied|not allowed|permission/i.test(text)) this.spec.trace.denied = true
    }
    if (Array.isArray(update.locations)) {
      for (const location of update.locations) {
        if (savedCandidate(location?.path)) saved = location.path
      }
    }
    this.calls.set(key, { name, title, kind, status, image, saved,
      textBlocks: (call?.textBlocks ?? 0) + textBlocks, imageBlocks: (call?.imageBlocks ?? 0) + imageBlocks })
  }

  result() {
    let saved
    for (const call of this.calls.values()) {
      if (call.status !== 'completed') continue
      if (call.image) return call.image
      if (call.saved) saved = call.saved
    }
    if (saved) return { saved }
  }

  summarize(trace) {
    trace.calls = this.calls.size
    for (const call of this.calls.values()) {
      if (call.status === 'completed') trace.completed++
      if (call.status === 'failed') trace.failed++
      trace.text += call.textBlocks
      trace.images += call.imageBlocks
      const kind = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode'].includes(call.kind)
        ? call.kind : 'other'
      trace.kinds.set(kind, (trace.kinds.get(kind) ?? 0) + 1)
    }
  }
}

export const agyImageTrace = () => ({
  calls: 0, completed: 0, failed: 0, kinds: new Map(), text: 0, images: 0,
  saved: 'none', denied: false, cleanup: 'ok',
})

/** Draw or edit one image with a fresh image-only agy session in the selected Bot CLI home. */
export async function drawAgyImage({ launch, check, prompt, size, input, model, effort, signal: stop, trace = agyImageTrace() }) {
  if (typeof prompt !== 'string') throw unavailable()
  const denied = new AbortController()
  const signal = AbortSignal.any([denied.signal, ...(stop ? [stop] : [])])
  let cwd
  let home
  let settingsDir
  let agentFile
  let run
  let result
  const dispatch = () => {
    signal.throwIfAborted()
    check()
    try { assertGeneration(launch.env) } catch { throw agyAccountChanged() }
  }
  try {
    try {
      dispatch()
      home = launch.env?.[HOME_ENV]
      if (typeof home !== 'string' || launch.env.HOME !== home || agyExtensionRefusal(home)) throw unavailable()
      cwd = await mkdtemp(join(tmpdir(), `automagik-agy-image-${process.pid}-`))
      const file = input ? `input.${EXTENSIONS.get(input.mimeType)}` : undefined
      if (file) {
        const path = join(cwd, file)
        await writeFile(path, input.data, { flag: 'wx', mode: 0o400 })
        await chmod(path, 0o400)
      }
      const defaults = agyOffPaths(home)
      const settingsRoot = dirname(defaults.settingsDir)
      await profileDirectory(dirname(settingsRoot))
      await profileDirectory(settingsRoot)
      const profile = `automagik-image-${process.pid}-${randomUUID()}`
      const paths = agyOffPaths(home, profile)
      await mkdir(paths.settingsDir, { mode: 0o700 })
      settingsDir = paths.settingsDir
      const agentText = agentProfile(profile)
      await profileDirectory(dirname(paths.agentDir))
      await profileDirectory(paths.agentDir)
      const handle = await open(paths.agentFile, 'wx', 0o600)
      agentFile = paths.agentFile
      try { await handle.writeFile(agentText) } finally { await handle.close() }
      await writeFile(paths.settingsFile, AGY_OFF_SETTINGS, { flag: 'wx', mode: 0o600 })
      const verify = async () => {
        dispatch()
        if (agyExtensionRefusal(home) || await readFile(agentFile, 'utf8') !== agentText ||
            await readFile(paths.settingsFile, 'utf8') !== AGY_OFF_SETTINGS) throw unavailable()
        dispatch()
      }
      await verify()
      // Capture the directories before the connector starts. A replaced directory cannot
      // turn an unrelated location into an allowed root.
      const [cwdRoot, profileRoot] = await Promise.all([realpath(cwd), realpath(settingsDir)])
      const spawnedAt = trace.spawned = Date.now()
      run = new AgyImageRun({
        command: launch.command, args: [...launch.args, '--agent', profile, '--cli_dir_name', profile, '--disable-telemetry'],
        env: { ...launch.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        provider: 'acp-antigravity', name: 'Antigravity', cwd, mcpServers: [],
        refuse: error => denied.abort(error), trace,
        beforeSession: dispatch,
      })
      await run.start({ signal })
      if (model !== undefined || effort !== undefined) {
        await choose(run, model ?? 'default', effort, undefined, { signal })
        if (model !== undefined && model !== 'default' && run.option('model')?.currentValue !== model) throw unavailable()
      }
      await run.setMode('default', { signal })
      await verify()
      if (readAgyLog(home, run.child.pid, spawnedAt, { profile }) !== 'clean') throw unavailable()
      const task = file ? `Edit the reference with ImagePaths set to ["./${file}"].` : 'Draw the image described below.'
      const shape = SIZES.get(size)
      const text = [`Use only generate_image. ${task}`,
        ...(shape ? [`Aspect ratio: ${shape}.`] : []), '', prompt].join('\n')
      dispatch()
      trace.prompted = Date.now()
      void run.prompt([{ type: 'text', text }])
      const end = await run.next(signal)
      dispatch()
      if (isAuthRequired(end)) throw end
      if (end.usageLimit) throw new AgyImageFailure(USAGE_LIMIT, 'Antigravity reached its usage limit. Try again when it resets.')
      result = end.type === 'end' && end.stopReason === 'end_turn' ? run.result() : undefined
      if (result?.saved) {
        const brain = await sessionBrain(home, run.sessionId)
        const brainRoot = brain && await realpath(brain)
        result = await readSavedImage(result.saved, [['cwd', cwdRoot], ['profile', profileRoot], ['brain', brainRoot]],
          trace, join(home, '.gemini', 'antigravity-cli', 'brain'))
      }
      if (!result) throw new AgyImageFailure(FAILED, 'Antigravity ended without an inline image. Try again.')
    } finally {
      trace.ended = Date.now()
      run?.summarize(trace)
      const partial = () => { trace.cleanup = 'partial' }
      if (run?.alive && run.busy) await run.held(() => run.cancel(), { ms: 500 }).catch(() => {})
      if (run?.alive && run.sessionId !== undefined) {
        await run.held(() => run.conn.closeSession({ sessionId: run.sessionId }), { ms: 500 }).catch(() => {})
      }
      await run?.stop().catch(partial)
      const brain = await sessionBrain(home, run?.sessionId).catch(partial)
      if (brain) await rm(brain, { recursive: true, force: true }).catch(partial)
      if (agentFile) await rm(agentFile, { force: true }).catch(partial)
      if (settingsDir) await rm(settingsDir, { recursive: true, force: true }).catch(partial)
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(partial)
    }
    dispatch()
    return Object.defineProperty(result, 'trace', { value: trace })
  } catch (error) {
    const withTrace = failure => Object.defineProperty(failure, 'trace', { value: trace })
    if (denied.signal.aborted) throw withTrace(denied.signal.reason)
    if (stop?.aborted) throw withTrace(new AgyImageFailure(STOPPED, 'The image was stopped before it was finished.'))
    try { check() } catch (changed) { throw withTrace(changed) }
    if (error instanceof AgyImageFailure) throw withTrace(error)
    if (isAuthRequired(error)) throw withTrace(new AgyImageFailure(SIGNED_OUT, 'Sign in to Antigravity in Settings, then try again.'))
    throw withTrace(unavailable())
  }
}
