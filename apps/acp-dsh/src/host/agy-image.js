import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AgentRun } from './acp.js'
import { decodeImage } from './agent-image.js'
import { AGY_OFF_SETTINGS, agyExtensionRefusal, agyOffPaths, readAgyLog } from './agy-off.js'
import { agyVersion } from './agy-source.js'
import { assertGeneration } from './cli-generations.js'
import { HOME_ENV } from './cli-homes.js'
import { FAILED, IMAGE_TIMEOUT_MS, MAX_IMAGE_BYTES, REFUSED, SIGNED_OUT, STOPPED, TIMED_OUT, UNAVAILABLE, USAGE_LIMIT } from './image.js'
import { isAuthRequired } from './names.js'

// The app's installed agy version for #2289. The owner's draw and edit on that installed app
// are the live proof of the tool profile and inline results (PLAN-FINAL.md §3.11).
export const AGY_IMAGE_CHECKED = new Set(['1.5.15'])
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

/** Read the version of an unmanaged agy with the existing isolated, version-only probe. */
export async function agyImageVersion(command, platform) {
  const scratch = await mkdtemp(join(tmpdir(), 'automagik-agy-version-'))
  try { return (await agyVersion(command, { scratch, platform })).version } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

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

Use only generate_image and return one inline image.
`

async function profileDirectory(path) {
  try { await mkdir(path, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  if (!(await lstat(path)).isDirectory()) throw unavailable()
}

// ACP has no separate tool listing on initialize. The profile limits the offer to the model.
// The wire guard sees every announced call (including pending offers and child-session calls).
class AgyImageRun extends AgentRun {
  calls = new Map()
  children = new Set()

  onPermission({ options } = {}) {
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
    if (Array.isArray(update.content)) {
      image = undefined
      for (const item of update.content) {
        const block = item?.type === 'content' ? item.content : item
        if (block?.type !== 'image' || !['image/png', 'image/jpeg'].includes(block.mimeType)) continue
        const picture = { base64: block.data, mimeType: block.mimeType }
        if (!decodeImage(picture, MAX_IMAGE_BYTES)) {
          this.spec.refuse(new AgyImageFailure(FAILED, 'Antigravity returned an invalid image or one larger than 12 MiB. Try again.'))
          return
        }
        image = picture
        break
      }
    }
    this.calls.set(key, { name, title, kind, status, image })
  }

  result() {
    for (const call of this.calls.values()) {
      if (call.status === 'completed' && call.image) return call.image
    }
  }
}

/** Draw or edit one image with a fresh image-only agy session in the selected Bot CLI home. */
export async function drawAgyImage({ launch, check, prompt, size, input, signal: stop, timeoutMs = IMAGE_TIMEOUT_MS }) {
  if (typeof prompt !== 'string' || !Number.isFinite(timeoutMs) || timeoutMs < 0) throw unavailable()
  const timeout = AbortSignal.timeout(Math.min(IMAGE_TIMEOUT_MS, Math.ceil(timeoutMs)))
  const denied = new AbortController()
  const signal = AbortSignal.any([timeout, denied.signal, ...(stop ? [stop] : [])])
  let cwd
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
      const home = launch.env?.[HOME_ENV]
      if (typeof home !== 'string' || launch.env.HOME !== home || agyExtensionRefusal(home)) throw unavailable()
      cwd = await mkdtemp(join(tmpdir(), 'automagik-agy-image-'))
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
      const profile = `automagik-image-${randomUUID()}`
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
      const spawnedAt = Date.now()
      run = new AgyImageRun({
        command: launch.command, args: [...launch.args, '--agent', profile, '--cli_dir_name', profile, '--disable-telemetry'],
        env: { ...launch.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        provider: 'acp-antigravity', name: 'Antigravity', cwd, mcpServers: [],
        refuse: error => denied.abort(error),
        beforeSession(current) {
          dispatch()
          if (!AGY_IMAGE_CHECKED.has(current.init?.agentInfo?.version)) throw unavailable()
        },
      })
      await run.start({ signal })
      await run.setMode('default', { signal })
      await verify()
      if (readAgyLog(home, run.child.pid, spawnedAt, { profile }) !== 'clean') throw unavailable()
      const task = file ? `Edit the reference with ImagePaths set to ["./${file}"].` : 'Draw the image described below.'
      const shape = SIZES.get(size)
      const text = [`Use only generate_image. ${task} Return one inline image.`,
        ...(shape ? [`Aspect ratio: ${shape}.`] : []), '', prompt].join('\n')
      dispatch()
      void run.prompt([{ type: 'text', text }])
      const end = await run.next(signal)
      dispatch()
      if (isAuthRequired(end)) throw end
      if (end.usageLimit) throw new AgyImageFailure(USAGE_LIMIT, 'Antigravity reached its usage limit. Try again when it resets.')
      result = end.type === 'end' && end.stopReason === 'end_turn' ? run.result() : undefined
      if (!result) throw new AgyImageFailure(FAILED, 'Antigravity ended without an inline image. Try again.')
    } finally {
      if (run?.alive && run.busy) await run.held(() => run.cancel(), { ms: 500 }).catch(() => {})
      if (run?.alive && run.sessionId !== undefined) {
        await run.held(() => run.conn.closeSession({ sessionId: run.sessionId }), { ms: 500 }).catch(() => {})
      }
      await run?.stop().catch(() => {})
      if (agentFile) await rm(agentFile, { force: true }).catch(() => {})
      if (settingsDir) await rm(settingsDir, { recursive: true, force: true }).catch(() => {})
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {})
    }
    dispatch()
    return result
  } catch (error) {
    if (denied.signal.aborted) throw denied.signal.reason
    check()
    if (stop?.aborted) throw new AgyImageFailure(STOPPED, 'The image was stopped before it was finished.')
    if (timeout.aborted) throw new AgyImageFailure(TIMED_OUT, 'Antigravity did not finish the image in time. Try again.')
    if (error instanceof AgyImageFailure) throw error
    if (isAuthRequired(error)) throw new AgyImageFailure(SIGNED_OUT, 'Sign in to Antigravity in Settings, then try again.')
    throw unavailable()
  }
}
