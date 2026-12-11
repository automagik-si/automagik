import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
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

// Provider limits and safety rules often include generic permission wording.
const FAILURE_RULES = [
  ['quota', /\b(?:resource[ _-]exhausted|quota[ _-](?:exceeded|exhausted|limit)|rate[ _-]limit|usage[ _-]limit|too many requests|(?:http|status(?: code)?)\s*[:=]?\s*429)\b|^429$/i],
  ['safety', /\b(?:safety[ _-](?:policy|check|filter|block)|blocked (?:by|for|due to) safety|content[ _-](?:policy|filter|blocked)|responsible[ _-]ai|prohibited[ _-]content)\b|^safety$/i],
  ['missing input', /\b(?:enoent|file[ _-]not[ _-]found|no such file or directory|missing (?:input|reference|image)|(?:input|reference|image)(?: file)? (?:is )?(?:missing|not found)|imagepaths (?:is )?(?:empty|required))\b/i],
  ['permission', /\b(?:permission[ _-]denied|(?:access|authorization)[ _-]denied|insufficient permissions?|eacces|eperm|(?:tool|file access) (?:is )?not allowed)\b/i],
]

function imageFailure(texts, rawOutput, previous) {
  const diagnostics = [...texts]
  for (const item of [rawOutput, rawOutput?.error]) {
    if (!item || typeof item !== 'object') continue
    for (const value of [item.code, item.status, item.message, item.reason, item.error]) {
      if (typeof value === 'string') diagnostics.push(value.slice(0, 4096))
      else if (value === 429) diagnostics.push('429')
    }
  }
  // An empty status update keeps the evidence already seen for this call.
  for (const [reason, pattern] of FAILURE_RULES) {
    if (reason === previous || diagnostics.some(text => pattern.test(text))) return reason
  }
}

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

const sessionIdOk = id => typeof id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(id) && id !== '.' && id !== '..'
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex')
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino

async function brainEntries(root) {
  for (const dir of [dirname(dirname(root)), dirname(root), root]) {
    const stat = await lstat(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!stat) return new Set()
    if (!stat.isDirectory()) return undefined
  }
  return new Set(await readdir(root))
}

async function scanEntries(root, signal) {
  const files = new Set()
  let entries = 0
  async function walk(dir, depth) {
    signal.throwIfAborted()
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++entries > 4096 || depth > 8) throw unavailable()
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path, depth + 1)
      else files.add(path)
    }
  }
  await walk(root, 0)
  return files
}

function pathValue(value) {
  if (typeof value !== 'string' || value.length > 4096) return undefined
  try { if (value.startsWith('file://')) value = fileURLToPath(value) } catch { return undefined }
  return savedCandidate(value) ? value : undefined
}

function pathsInText(text) {
  const candidates = []
  for (const match of text.matchAll(/Generated image is saved at ([^\r\n]+?)\.?[ \t]*$/gm)) {
    const value = pathValue(match[1])
    if (value) candidates.push(value)
  }
  if (!candidates.length) {
    for (const match of text.matchAll(/file:\/\/[^\s<>"'`]+/g)) {
      const value = pathValue(match[0])
      if (value) candidates.push(value)
    }
  }
  return candidates.slice(0, 16)
}

function outputFields(output) {
  const candidates = []
  let count = 0
  let chars = 0
  function visit(value, depth) {
    for (const key in value) {
      if (++count > 16) return
      const item = value[key]
      chars += key.length + (typeof item === 'string' ? item.length : 0)
      if (chars > 4096) return
      if (item && typeof item === 'object' && depth < 2) visit(item, depth + 1)
      if (['savedPath', 'imageUri', 'ImageUri', 'path', 'uri'].includes(key)) {
        const path = pathValue(item)
        if (path) candidates.push(path)
      }
    }
  }
  visit(output, 0)
  return candidates
}

async function readSavedImage(path, roots, brainRoot, inputStat, sniff = false) {
  const location = path => inside(path, brainRoot) ? 'other session' : 'outside'
  if (!roots.some(([, dir]) => inside(path, dir))) return { saved: location(path) }
  let file
  try {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) return { saved: 'link' }
    const real = await realpath(path)
    const match = roots.find(([, dir]) => inside(real, dir))
    if (!match) return { saved: location(real) }
    if (real !== path) return { saved: 'link' }
    if (!stat.isFile()) return { saved: 'not an image' }
    file = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = await file.stat()
    if (!opened.isFile() || !sameFile(opened, stat)) return { saved: 'not an image' }
    if (sameFile(inputStat, opened)) return { saved: 'input' }
    const magic = Buffer.alloc(8)
    const header = await file.read(magic, 0, magic.length, 0)
    const mimeType = header.bytesRead === 8 && magic.equals(pngMagic) ? 'image/png'
      : header.bytesRead >= 3 && magic[0] === 0xff && magic[1] === 0xd8 && magic[2] === 0xff ? 'image/jpeg' : undefined
    if (!mimeType) return { saved: 'not an image' }
    if (opened.size > MAX_IMAGE_BYTES) return { saved: 'too large', modified: opened.mtimeMs }
    if (sniff) return { saved: match[0], modified: opened.mtimeMs }
    const bytes = Buffer.alloc(opened.size + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > MAX_IMAGE_BYTES) return { saved: 'too large' }
    const image = { base64: bytes.subarray(0, length).toString('base64'), mimeType }
    return decodeImage(image, MAX_IMAGE_BYTES) ? { image, saved: match[0] } : { saved: 'not an image' }
  } catch {
    return { saved: 'not an image' }
  } finally {
    await file?.close().catch(() => {})
  }
}

async function recoverImage(run, roots, baseline, brainRoot, inputStat, signal, trace) {
  const completed = [...run.calls.values()].filter(call => call.status === 'completed')
  if (!completed.length || run.permissionDenial() !== 'none') return undefined
  const inline = completed.find(call => call.image)?.image
  const messages = [...run.messages.values()].flatMap(pathsInText)
  const explicit = [
    ...completed.flatMap(call => call.fields.map(path => ['field', path])),
    ...completed.flatMap(call => call.paths.map(path => ['message', path])),
    ...messages.map(path => ['message', path]),
  ]
  let explicitResult
  for (const [channel, path] of explicit) {
    signal.throwIfAborted()
    const found = await readSavedImage(path, roots, brainRoot, inputStat, inline !== undefined)
    if (['outside', 'other session', 'link', 'input'].includes(found.saved)) {
      trace.saved = found.saved
      return undefined
    }
    if (!explicitResult || (!explicitResult.image && found.image)) explicitResult = { ...found, channel }
  }
  if (inline) {
    trace.found = 'inline'
    return inline
  }
  if (explicitResult) {
    trace.saved = explicitResult.saved
    if (explicitResult.image) trace.found = explicitResult.channel
    return explicitResult.image
  }
  let candidate
  for (const [kind, root] of roots) {
    for (const path of await scanEntries(root, signal)) {
      if (baseline.has(path)) continue
      const { modified } = await readSavedImage(path, roots, brainRoot, inputStat, true)
      if (modified === undefined) continue
      trace.files[kind]++
      if (!candidate || modified > candidate.modified || (modified === candidate.modified && path < candidate.path)) {
        candidate = { path, modified }
      }
    }
  }
  if (!candidate) return undefined
  signal.throwIfAborted()
  const result = await readSavedImage(candidate.path, roots, brainRoot, inputStat)
  if (!result.image) return undefined
  trace.saved = result.saved
  trace.found = 'scan:' + result.saved
  return result.image
}

// ACP has no separate tool listing on initialize. The profile limits the offer to the model.
// The wire guard sees every announced call (including pending offers and child-session calls).
class AgyImageRun extends AgentRun {
  calls = new Map()
  children = new Set()
  messages = new Map()

  onPermission({ options } = {}) {
    this.spec.trace.deniedBy = 'host'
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
      if (sessionId !== this.sessionId || child === this.sessionId || !sessionIdOk(child) ||
          (update.title === undefined ? !this.children.has(child) : update.title !== SUBAGENT)) {
        this.spec.refuse(refused())
      } else {
        this.children.add(child)
      }
      return
    }
    if (update.sessionUpdate === 'agent_message_chunk' && this.busy &&
        (sessionId === this.sessionId || this.children.has(sessionId)) &&
        update.content?.type === 'text' && typeof update.content.text === 'string') {
      this.spec.trace.messages++
      const saved = this.messages.get(sessionId) ?? ''
      const bytes = Buffer.from(saved + update.content.text.slice(0, 16_384))
      let end = Math.min(bytes.length, 16_384)
      while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--
      this.messages.set(sessionId, bytes.toString('utf8', 0, end))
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
    const fields = call?.fields ?? []
    const paths = call?.paths ?? []
    let textBlocks = 0
    let imageBlocks = 0
    const texts = []
    if (typeof update.rawOutput === 'string') {
      if (this.spec.trace.rawOutput === 'none') this.spec.trace.rawOutput = 'text'
      texts.push(update.rawOutput.slice(0, 16_384))
    } else if (update.rawOutput && typeof update.rawOutput === 'object') {
      this.spec.trace.rawOutput = 'object'
      fields.push(...outputFields(update.rawOutput))
    }
    if (Array.isArray(update.content)) {
      for (const item of update.content) {
        const block = item?.type === 'content' ? item.content : item
        if (block?.type === 'text' && typeof block.text === 'string') {
          textBlocks++
          texts.push(block.text.slice(0, 16_384))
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
    for (const text of texts) paths.push(...pathsInText(text))
    if (Array.isArray(update.locations)) {
      for (const location of update.locations.slice(0, 16)) {
        const path = pathValue(location?.path)
        if (path) fields.push(path)
      }
    }
    this.calls.set(key, { name, title, kind, status, image, fields: fields.slice(0, 16), paths: paths.slice(0, 16),
      failure: imageFailure(texts, update.rawOutput, call?.failure),
      textBlocks: (call?.textBlocks ?? 0) + textBlocks, imageBlocks: (call?.imageBlocks ?? 0) + imageBlocks })
  }

  permissionDenial() {
    if (this.spec.trace.deniedBy === 'host') return 'host'
    for (const call of this.calls.values()) {
      if (call.status === 'failed' && call.failure === 'permission') return 'agent'
    }
    return 'none'
  }

  summarize(trace) {
    trace.calls = this.calls.size
    trace.deniedBy = this.permissionDenial()
    for (const call of this.calls.values()) {
      if (call.status === 'completed') trace.completed++
      if (call.status === 'failed') {
        trace.failed++
        trace.failures[call.failure ?? 'other']++
      }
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
  saved: 'none', found: 'none', rawOutput: 'none', messages: 0, files: { brain: 0, profile: 0, cwd: 0 },
  deniedBy: 'none', failures: { permission: 0, quota: 0, safety: 0, 'missing input': 0, other: 0 }, cleanup: 'ok',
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
  let brainRoot
  let brainBeforeLaunch
  let brainIdentity
  let brainBeforePrompt
  const ownedBrain = new Map()
  async function findOwnedBrain() {
    if (!brainBeforeLaunch) return
    const existing = await brainEntries(brainRoot)
    const identity = await lstat(brainRoot).catch(() => undefined)
    if (!existing || (brainIdentity && !sameFile(identity, brainIdentity))) {
      ownedBrain.clear()
      return
    }
    if (!identity?.isDirectory()) return
    brainIdentity = identity
    for (const id of [run?.sessionId, ...(run?.children ?? [])]) {
      if (!sessionIdOk(id) || !existing.has(id) || brainBeforeLaunch.has(id) ||
          (id !== run.sessionId && brainBeforePrompt?.has(id))) continue
      const path = join(brainRoot, id)
      const stat = await lstat(path).catch(() => undefined)
      if (stat?.isDirectory() && await realpath(path) === path && !ownedBrain.has(path)) ownedBrain.set(path, stat)
    }
  }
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
      cwd = await realpath(await mkdtemp(join(tmpdir(), `automagik-agy-image-${process.pid}-`)))
      const file = input ? `input.${EXTENSIONS.get(input.mimeType)}` : undefined
      const inputPath = file && join(cwd, file)
      if (inputPath) {
        const path = inputPath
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
      const inputStat = inputPath && await lstat(inputPath)
      brainRoot = join(await realpath(home), '.gemini', 'antigravity-cli', 'brain')
      brainBeforeLaunch = await brainEntries(brainRoot)
      brainIdentity = await lstat(brainRoot).catch(() => undefined)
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
      const baseline = new Set([
        ...await scanEntries(cwdRoot, signal), ...await scanEntries(profileRoot, signal),
      ])
      brainBeforePrompt = await brainEntries(brainRoot)
      await findOwnedBrain()
      for (const dir of ownedBrain.keys()) {
        for (const path of await scanEntries(dir, signal)) baseline.add(path)
      }
      dispatch()
      trace.prompted = Date.now()
      void run.prompt([{ type: 'text', text }])
      const end = await run.next(signal)
      dispatch()
      if (isAuthRequired(end)) throw end
      if (end.usageLimit) throw new AgyImageFailure(USAGE_LIMIT, 'Antigravity reached its usage limit. Try again when it resets.')
      if (end.type === 'end' && end.stopReason === 'end_turn') {
        await findOwnedBrain()
        result = await recoverImage(run, [['cwd', cwdRoot], ['profile', profileRoot],
          ...[...ownedBrain.keys()].map(dir => ['brain', dir])], baseline, brainRoot, inputStat, signal, trace)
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
      await findOwnedBrain().catch(partial)
      for (const [path, stat] of ownedBrain) {
        if (sameFile(brainIdentity, await lstat(brainRoot).catch(() => undefined)) &&
            sameFile(stat, await lstat(path).catch(() => undefined))) {
          await rm(path, { recursive: true, force: true }).catch(partial)
        }
      }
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
