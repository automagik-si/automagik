// Codex with its own tools off (#1564 PR B; RFC 0003, Amendment: Codex native tools). OFF means
// Codex works with DSH's tools through the bridge and has none of its own: it is not Read only,
// and DSH's tools keep the Session's permission level. A config checked on every spawn removes
// every Codex tool but the bridge's transport (`exec`, `wait` and the three MCP resource
// readers); a spawn whose check does not hold is refused, never opened unchecked (LQ1).
//
// What the config cannot change it removes through the model catalog: `apply_patch` comes only
// from a model's `apply_patch_tool_type` (Codex spec_plan.rs), so the process gets a generated
// copy of `codex debug models` with that field cleared. Each model in the copy is checked once
// per spawn; one that fails is not offered while OFF. A model on the agent row's
// `nativeKeptModels` (Codex shows its tools for it nowhere a check can read) never reaches this
// path: it launches as today, with Codex's own tools. A copy model whose read answers with no
// tool block at all is the same kind, measured (B1-4 (b)): the setup returns it beside the
// checked models, the adapter keeps it like `nativeKeptModels` and its turns run as today. When
// every copy model answers so, the setup rejects with `acp/native-off-unverifiable` instead of
// refusing. Only that exact answer counts: an exit code, a form this code cannot read, a
// forbidden tool, a deadline or a Stop still refuse (LQ1). The checks never read the Codex
// home's own default model (it may be a kept one): each prompt read names a model of the copy,
// and the process's config names none, so DSH's `default` stays Codex's own start model.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable'
import { AgentRun } from './acp.js'
import { checkFeatures, checkOffered, codexCli, configArgs, IMAGE_TITLE, MCP_LIST_TIMEOUT_MS, mcpServerNames, readFeatures, readOffered, toToml } from './image.js'
import { lineSplitter } from './lines.js'
import { BRIDGE_NAME, mcpName } from './names.js'

/** Listed, not removed and off, each proven by its effect on every spawn. */
export const NATIVE_OFF_REQUIRED = Object.freeze(['shell_tool', 'view_image'])
/** Sent only when this Codex lists them and has not removed them. */
export const NATIVE_OFF_ALSO = Object.freeze(['unified_exec', 'image_generation', 'multi_agent', 'apps', 'plugins',
  'remote_plugin', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'skill_search',
  'tool_suggest', 'goals', 'code_mode', 'js_repl', 'sleep_tool', 'apply_patch_freeform', 'send_message_to_user_async',
  'request_permissions_tool', 'default_mode_request_user_input', 'standalone_web_search'])
/** The tools an OFF Codex may offer, exactly: the bridge's transport. */
export const NATIVE_OFF_TOOLS = Object.freeze(['functions.exec', 'functions.wait'])
/** The tools `exec` may reach: Codex's MCP resource readers (DSH's bridge serves none). */
export const NATIVE_OFF_NESTED = Object.freeze(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
/** Dropped from each model's `experimental_supported_tools` in the catalog copy. */
export const CATALOG_DROPS = Object.freeze(['send_message_to_user_async', 'clock'])
export const NATIVE_OFF_UNAVAILABLE = 'acp/native-off-unavailable'
/** Every copy model answered with no tool block: nothing to check, the models run as today. */
export const NATIVE_OFF_UNVERIFIABLE = 'acp/native-off-unverifiable'
export const NATIVE_OFF_DEADLINE_MS = 60_000
export const CATALOG_MAX_AGE_MS = 24 * 3600_000

const off = names => Object.fromEntries(names.map(name => [name, false]))
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CATALOG_FILE = /^models-[0-9a-f]{64}\.json$/

/**
 * A refusal of the OFF spawn: the turn shows the unavailable text with `reason`. A cause's
 * `unverified` (the models measured with no tool block before another reason refused, BG-1)
 * travels with it.
 */
export function unavailable(reason, cause) {
  const text = String(reason ?? 'the check failed').slice(0, 200)
  return Object.assign(new Error(text), {
    code: NATIVE_OFF_UNAVAILABLE, reason: text,
    ...(cause?.stopped === true ? { stopped: true } : {}),
    ...(Array.isArray(cause?.unverified) ? { unverified: [...cause.unverified] } : {}),
  })
}

/** The deadline of a setup: never carries the models measured before it (BG-1). */
const lateCheck = () => Object.assign(unavailable('the checks could not be made in time'), { deadline: true })

/**
 * A setup's refusal after `slugs` answered with no tool block (BG-1): the refusal carries them,
 * so their turns run as today. Only Codex's own answer (`unsupported`) or this setup's refusal
 * does; a deadline, a Stop, Codex's `Invalid configuration` or an unreadable call carries none
 * and refuses as it is.
 */
function carrying(error, slugs) {
  if (slugs.length === 0) return error
  const carries = error?.kind === 'unsupported'
    || (error?.code === NATIVE_OFF_UNAVAILABLE && error.stopped !== true && error.deadline !== true)
  return carries ? Object.assign(error, { unverified: [...slugs] }) : error
}

/** Every model of the copy answered with no tool block: `models` run as today (B1-4). */
function unverifiable(models) {
  return Object.assign(new Error('no model of this Codex shows its tools'), { code: NATIVE_OFF_UNVERIFIABLE, models: [...models] })
}

/** A read Codex answered with no tool block at all (image.js readOffered), and nothing else. */
const noBlock = error => error?.kind === 'unsupported' && error.noBlock === true

/**
 * The catalog slug of a codex-acp `model` option value. codex-acp 2.9.0 offers bare slugs
 * (test/fixtures/codex-acp-2.9.0-models.json), so a bare slug is its own; any other shape is
 * undefined: not checked, never kept.
 */
export function modelPart(value) {
  return typeof value === 'string' && SLUG.test(value) ? value : undefined
}

/** Whether a slug is on the agent row's kept list (the one source of "unverifiable"). */
export function keptModel(agent, slug) {
  return Array.isArray(agent?.nativeKeptModels) && typeof slug === 'string' && agent.nativeKeptModels.includes(slug)
}

/** The config overrides of an OFF process, one object for both CODEX_CONFIG and the checks. */
export function nativeOffOverrides({ servers = [], extras = [], skills = [], project, catalog } = {}) {
  return {
    features: { ...off(NATIVE_OFF_REQUIRED), ...off(extras), multi_agent_v2: { enabled: false } },
    agents: { enabled: false },
    tools: { experimental_request_user_input: { enabled: false } },
    web_search: 'disabled',
    ...(catalog === undefined ? {} : { model_catalog_json: catalog }),
    mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])),
    skills: { bundled: { enabled: false }, config: skills.map(name => ({ name, enabled: false })) },
    ...(project === undefined ? {} : { projects: { [project]: { trust_level: 'trusted' } } }),
  }
}

/**
 * The OFF copy of `codex debug models`: every model's `apply_patch_tool_type` cleared, the
 * catalog drops taken out of its `experimental_supported_tools`, and the slugs of `drop` (the
 * kept models) removed. Throws when the catalog is not a model list or nothing is left.
 */
export function offCatalog(json, { drop = [] } = {}) {
  const list = Array.isArray(json) ? json : json?.models
  if (!Array.isArray(list) || list.length === 0) throw unavailable('the model catalog could not be read')
  if (!list.every(model => model !== null && typeof model === 'object' && typeof model.slug === 'string' && SLUG.test(model.slug))) {
    throw unavailable('the model catalog could not be read')
  }
  const models = list.filter(model => !drop.includes(model.slug)).map(model => ({
    ...model,
    apply_patch_tool_type: null,
    ...(Array.isArray(model.experimental_supported_tools)
      ? { experimental_supported_tools: model.experimental_supported_tools.filter(name => !CATALOG_DROPS.includes(name)) }
      : {}),
  }))
  if (models.length === 0) throw unavailable('no model is left to check')
  return Array.isArray(json) ? { models } : { ...json, models }
}

/** Write bytes to `path` with mode 0600 through a private temp file and an atomic rename. */
export function writePrivate(path, bytes) {
  const posix = process.platform !== 'win32'
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
    if (posix) chmodSync(temp, 0o600)
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Write one catalog copy into `dir`, named by its own sha256, and answer where and what. */
export function writeCatalog(dir, copy) {
  const bytes = `${JSON.stringify(copy)}\n`
  const digest = sha256(bytes)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = resolve(dir, `models-${digest}.json`)
  writePrivate(path, bytes)
  return { path, bytes, sha256: digest }
}

/**
 * The checked catalog is where a fork reads it: missing or changed, its exact bytes are
 * written back first. Throws when that write fails.
 */
export function ensureCatalog(catalog) {
  if (catalog === undefined || typeof catalog.path !== 'string' || typeof catalog.bytes !== 'string') throw unavailable('the checked model catalog is gone')
  let same = false
  try { same = sha256(readFileSync(catalog.path)) === catalog.sha256 } catch {}
  if (same) return
  writePrivate(catalog.path, catalog.bytes)
}

/**
 * Remove catalog copies older than `maxAgeMs` from `dir`, never `keepPath`. Files of other
 * names are left alone. Never throws.
 */
export function pruneCatalogs(dir, { now = Date.now, keepPath, maxAgeMs = CATALOG_MAX_AGE_MS } = {}) {
  let names
  try { names = readdirSync(dir) } catch { return }
  const keep = keepPath === undefined ? undefined : resolve(keepPath)
  for (const name of names) {
    if (!CATALOG_FILE.test(name)) continue
    const path = resolve(dir, name)
    if (path === keep) continue
    try {
      if (now() - statSync(path).mtimeMs > maxAgeMs) unlinkSync(path)
    } catch {}
  }
}

// Each removal, undone alone, must offer the tools it removes: a removal Codex ignores stops OFF.
const EFFECTS = Object.freeze([
  { name: 'shell_tool', undo: o => ({ ...o, features: { ...o.features, shell_tool: true } }), gains: /(^|[._])(exec_command|write_stdin|shell|local_shell|unified_exec)$/ },
  { name: 'view_image', undo: o => ({ ...o, features: { ...o.features, view_image: true } }), gains: /(^|[._])view_image$/ },
  { name: 'model_catalog_json', undo: ({ model_catalog_json: _, ...o }) => o, gains: /(^|[._])apply_patch$/ },
  { name: 'agents.enabled', undo: o => ({ ...o, agents: { enabled: true } }),
    gains: /^collaboration\./ },
  { name: 'experimental_request_user_input', undo: o => ({ ...o, tools: { ...o.tools, experimental_request_user_input: { enabled: true } } }), gains: /(^|[._])request_user_input(_async)?$/ },
])

const gained = (base, shown, pattern) => [...shown.tools, ...shown.nested]
  .filter(name => !base.tools.includes(name) && !base.nested.includes(name))
  .some(name => pattern.test(name))

const OFF_RULES = { tools: NATIVE_OFF_TOOLS, nested: NATIVE_OFF_NESTED, hosted: false, run: 'Codex with its own tools off' }

/** The models `codex debug models` lists (JSON), or a refusal. */
function readModels(stdout) {
  try { return JSON.parse(String(stdout ?? '')) } catch { throw unavailable('the model catalog was not JSON') }
}

async function setupOnce(launch, { cwd, dir, kept = [], signal, run = execFile, now = Date.now, listServers = mcpServerNames, deadlineMs = NATIVE_OFF_DEADLINE_MS, timeoutMs = MCP_LIST_TIMEOUT_MS, log = () => {} } = {}) {
  if (typeof dir !== 'string' || dir === '') throw unavailable('it has no settings folder')
  let project
  try { project = await realpath(cwd) } catch { throw unavailable('its folder could not be resolved') }
  const until = now() + deadlineMs
  const left = () => {
    if (signal?.aborted) throw unavailable('the check was stopped', { stopped: true })
    const ms = Math.min(timeoutMs, until - now())
    if (ms <= 0) throw lateCheck()
    return ms
  }
  // 1. The person's own MCP servers, each turned off by name. One named like the bridge would
  // replace it (codex-acp skips a session server whose name the home already defines).
  const servers = await listServers(launch, { run, timeoutMs: left(), cwd: project, signal })
  if (servers.includes(BRIDGE_NAME)) throw unavailable(`its Codex settings define a server named ${BRIDGE_NAME}`)
  // One CLI call at a time (B1-5): never two against the shared Codex home.
  const cli = (args, what, config) => codexCli(launch, [...args, ...configArgs(config)], { run, timeoutMs: left(), cwd: project, signal, what, refusal: 'unsupported' })
  // 2. The features, read with the required switches set.
  const extras = checkFeatures(readFeatures(await cli(['features', 'list'], 'the feature list', { features: off(NATIVE_OFF_REQUIRED) })),
    { required: NATIVE_OFF_REQUIRED, also: NATIVE_OFF_ALSO, on: null })
  // 3. The catalog copy, kept models removed: they never reach an OFF process.
  const listed = readModels(await cli(['debug', 'models'], 'the model catalog', nativeOffOverrides({ servers, extras, project })))
  const listedCount = (Array.isArray(listed) ? listed : listed?.models)?.length ?? 0
  let copy = offCatalog(listed, { drop: kept })
  let catalog = writeCatalog(dir, copy)
  // 4. The person's own skills, from two reads of a prompt, each off by name. Skills are not per
  // model: the reads name the first model of the copy whose prompt shows a tool block, never the
  // home's default. A read Codex answered and refused moves to the next model; a deadline or a
  // Stop refuses at once. When every model answered with no tool block, none can be checked and
  // none is refused (B1-4); any other end is a refusal (LQ1) that carries the models with no
  // tool block (BG-1).
  let skills = []
  const skillRead = slug => cli(['debug', 'prompt-input'], `the offered tools of ${slug}`, { ...nativeOffOverrides({ servers, extras, skills, project, catalog: catalog.path }), model: slug })
  let reader
  let first
  const blockless = []
  for (const model of copy.models) {
    try {
      first = readOffered(await skillRead(model.slug))
      reader = model.slug
      break
    } catch (error) {
      if (error?.kind !== 'unsupported') throw error
      if (signal?.aborted) throw unavailable('the check was stopped', { stopped: true })
      if (noBlock(error)) blockless.push(model.slug)
    }
  }
  if (reader === undefined && blockless.length === copy.models.length) {
    log(`acp-dsh: Codex shows no tools to check for ${blockless.join(', ')}; they run with Codex's own tools, as before`)
    throw unverifiable(blockless)
  }
  if (reader === undefined) throw carrying(unavailable('no model could be checked with its own tools off'), blockless)
  for (let pass = 0; pass < 2; pass += 1) {
    const offered = pass === 0 ? first : readOffered(await skillRead(reader))
    const more = offered.skills.filter(name => !skills.includes(name))
    if (more.length === 0) break
    skills = [...skills, ...more]
  }
  // 5. Every model in the copy, under the whole config with that model. One that offers anything
  // but the transport, or that Codex refused, is not offered while OFF (LQ1). One that answered
  // with no tool block is measured kept (B1-4 (b)): not in the copy the process gets, returned
  // in `unverified`, so its turns run as today. A deadline or a Stop refuses at once.
  const models = []
  const unverified = []
  for (const model of copy.models) {
    const config = { ...nativeOffOverrides({ servers, extras, skills, project, catalog: catalog.path }), model: model.slug }
    let failed
    try {
      checkOffered(readOffered(await cli(['debug', 'prompt-input'], `the offered tools of ${model.slug}`, config)), OFF_RULES)
    } catch (error) {
      if (error?.kind !== 'unsupported') throw error
      if (signal?.aborted) throw unavailable('the check was stopped', { stopped: true })
      failed = error
    }
    if (failed === undefined) models.push(model.slug)
    else if (noBlock(failed)) {
      unverified.push(model.slug)
      log(`acp-dsh: Codex model ${model.slug} shows no tools to check; it runs with Codex's own tools, as before`)
    } else log(`acp-dsh: Codex model ${model.slug} could not be checked with its own tools off; it is not offered while they are off`)
  }
  if (models.length === 0 && unverified.length === copy.models.length) throw unverifiable(unverified)
  if (models.length === 0) throw carrying(unavailable('no model could be checked with its own tools off'), unverified)
  // Steps 6-8. A refusal here is not the no-block models' answer: it carries them (BG-1).
  try {
    // 6. The final copy holds the checked models only; older copies go after a day.
    if (models.length !== copy.models.length) {
      copy = { ...copy, models: copy.models.filter(model => models.includes(model.slug)) }
      catalog = writeCatalog(dir, copy)
    }
    pruneCatalogs(dir, { now, keepPath: catalog.path })
    // 7. A checked model under the final config, and the switches under it. The probe is a checked
    // model whose own catalog entry has `apply_patch_tool_type`, so undoing the catalog copy can
    // show `apply_patch` (step 8). The returned overrides name no model.
    const overrides = nativeOffOverrides({ servers, extras, skills, project, catalog: catalog.path })
    const source = new Map(((Array.isArray(listed) ? listed : listed?.models) ?? []).map(model => [model?.slug, model]))
    const probe = models.find(slug => (source.get(slug)?.apply_patch_tool_type ?? null) !== null) ?? models[0]
    const offered = readOffered(await cli(['debug', 'prompt-input'], `the offered tools of ${probe}`, { ...overrides, model: probe }))
    checkOffered(offered, OFF_RULES)
    checkFeatures(readFeatures(await cli(['features', 'list'], 'the feature list', overrides)), { required: NATIVE_OFF_REQUIRED, also: [], on: null })
    // 8. Each removal proven by its effect, on the same model.
    for (const effect of EFFECTS) {
      const shown = readOffered(await cli(['debug', 'prompt-input'], `the ${effect.name} switch`, { ...effect.undo(overrides), model: probe }))
      if (!gained(offered, shown, effect.gains)) throw unavailable(`Codex ignores ${effect.name}`)
    }
    log(`acp-dsh: Codex runs with its own tools off; it offers ${offered.tools.join(', ')} (exec reaches ${offered.nested.join(', ')}); models ${models.length}/${listedCount}`)
    return { overrides, offered, models, unverified, catalog }
  } catch (error) {
    throw carrying(error, unverified)
  }
}

// One setup at a time per Codex home: several OFF spawns at once never run their CLI calls
// side by side against it. A setup's deadline starts when it is its turn; its Stop works while
// it waits.
const chains = new Map()

/**
 * The checks an OFF spawn rests on, against the Codex this spawn starts (its env, its home)
 * from the Session's real folder. Nothing is cached: every spawn checks again. Resolves
 * `{ overrides, offered, models, unverified, catalog: { path, bytes, sha256 } }` (`unverified`:
 * the copy models measured with no tool block); rejects with `code: 'acp/native-off-unavailable'`
 * and the reason (with `unverified` when models were measured with no tool block before another
 * reason refused, never for a deadline, a Stop, Codex's `Invalid configuration` or an unreadable
 * call), or with
 * `code: 'acp/native-off-unverifiable'` and `models` when every copy model answered with no tool
 * block.
 * @param {{ command: string, args?: string[], env?: Record<string, string> }} launch
 */
export function nativeOffSetup(launch, options = {}) {
  const key = String(launch?.env?.CODEX_HOME ?? '')
  const previous = chains.get(key) ?? Promise.resolve()
  let release
  const mine = new Promise(done => { release = done })
  const tail = previous.then(() => mine)
  chains.set(key, tail)
  const { signal } = options
  return (async () => {
    try {
      await new Promise((done, fail) => {
        if (signal?.aborted) return fail(unavailable('the check was stopped', { stopped: true }))
        const onAbort = () => fail(unavailable('the check was stopped', { stopped: true }))
        signal?.addEventListener('abort', onAbort, { once: true })
        previous.then(() => { signal?.removeEventListener('abort', onAbort); done() })
      })
      return await setupOnce(launch, options)
    } catch (error) {
      if (error?.code === NATIVE_OFF_UNAVAILABLE || error?.code === NATIVE_OFF_UNVERIFIABLE) throw error
      throw unavailable(error?.message ?? error, error)
    } finally {
      release()
      if (chains.get(key) === tail) chains.delete(key)
    }
  })()
}

/**
 * The launch of an OFF Codex process: the checked overrides as its CODEX_CONFIG, and what the
 * adapter verifies before it starts it (the folder the checks ran in, the checked models and
 * the catalog bytes a fork may need again), with the models measured kept (`unverified`).
 */
export async function nativeOffLaunch(launch, { cwd, ...options }) {
  const { overrides, models, unverified, catalog } = await nativeOffSetup(launch, { cwd, ...options })
  return {
    command: launch.command, args: launch.args,
    ...(launch.driver === undefined ? {} : { driver: launch.driver }),
    env: { ...launch.env, CODEX_CONFIG: JSON.stringify(overrides) },
    nativeOff: true, checkedCwd: cwd, models, unverified, offCatalog: catalog,
  }
}

// --- Native Codex app-server driver (`codex app-server --listen stdio://`) ----------------------

const PROFILE_PREFIX = 'permission-profile:'
const CODEX_BASE_MODES = Object.freeze([
  { id: 'read-only', name: 'Read only' },
  { id: 'workspace-write', name: 'Workspace write' },
  { id: 'agent', name: 'Auto' },
  { id: 'agent-full-access', name: 'Full access' },
])

export function toCodexUserInputs(blocks = []) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      out.push({ type: 'text', text: String(block.text ?? ''), text_elements: [] })
    } else if (block.type === 'image' && typeof block.data === 'string' && block.data !== '') {
      const mime = block.mimeType || block.mediaType || 'image/png'
      out.push({ type: 'image', url: `data:${mime};base64,${block.data}` })
    } else if (block.type === 'resource' && block.resource?.text !== undefined) {
      out.push({ type: 'text', text: String(block.resource.text), text_elements: [] })
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '', text_elements: [] }]
}

export function codexMcpConfigArgs(mcpServers = [], baseEnv = {}) {
  const extraArgs = []
  const envAdditions = {}
  const bridgeNames = new Set()
  const excludedSet = new Set()
  const serverEntries = []
  for (const server of Array.isArray(mcpServers) ? mcpServers : []) {
    if (!server || typeof server.name !== 'string' || server.name === '') continue
    const name = server.name
    if (name === BRIDGE_NAME || /^dsh[a-z2-7]{10}$/.test(name)) bridgeNames.add(name)
    if (typeof server.command === 'string' && server.command !== '') {
      const serverArgs = Array.isArray(server.args) ? [...server.args] : []
      if (serverArgs.some(arg => typeof arg === 'string' && arg.endsWith('bridge.js')) && !serverArgs.includes('--no-notification-stream')) {
        serverArgs.push('--no-notification-stream')
      }
      const ownEnv = {}
      for (const entry of Array.isArray(server.env) ? server.env : []) {
        if (typeof entry?.name !== 'string' || typeof entry?.value !== 'string') continue
        ownEnv[entry.name] = entry.value
        if (entry.name !== 'NO_PROXY' && entry.name !== 'no_proxy') excludedSet.add(entry.name)
      }
      serverEntries.push({ name, command: server.command, args: serverArgs, ownEnv })
    } else if (typeof server.httpUrl === 'string' && server.httpUrl !== '') {
      extraArgs.push('-c', `mcp_servers.${name}.url=${toToml(server.httpUrl)}`)
      const headers = {}
      for (const entry of Array.isArray(server.headers) ? server.headers : []) {
        if (typeof entry?.name === 'string' && typeof entry?.value === 'string') headers[entry.name] = entry.value
      }
      if (Object.keys(headers).length > 0) extraArgs.push('-c', `mcp_servers.${name}.http_headers=${toToml(headers)}`)
      extraArgs.push('-c', `mcp_servers.${name}.startup_timeout_sec=30`)
      extraArgs.push('-c', `mcp_servers.${name}.tool_timeout_sec=300`)
    }
  }
  const collisions = []
  for (const entry of serverEntries) {
    const envVarNames = []
    let hasCollision = false
    for (const [k, v] of Object.entries(entry.ownEnv)) {
      if (Object.hasOwn(envAdditions, k) && envAdditions[k] !== v) {
        hasCollision = true
        break
      }
    }
    if (hasCollision) {
      collisions.push(entry)
      continue
    }
    for (const [k, v] of Object.entries(entry.ownEnv)) {
      envAdditions[k] = v
      envVarNames.push(k)
    }
    if (envAdditions.NO_PROXY === undefined && baseEnv.NO_PROXY === undefined) envAdditions.NO_PROXY = '127.0.0.1,localhost'
    if (envAdditions.no_proxy === undefined && baseEnv.no_proxy === undefined) envAdditions.no_proxy = '127.0.0.1,localhost'
    for (const k of ['NO_PROXY', 'no_proxy']) {
      if (!envVarNames.includes(k)) envVarNames.push(k)
    }
    extraArgs.push('-c', `mcp_servers.${entry.name}.command=${toToml(entry.command)}`)
    extraArgs.push('-c', `mcp_servers.${entry.name}.args=${toToml(entry.args)}`)
    if (envVarNames.length > 0) extraArgs.push('-c', `mcp_servers.${entry.name}.env_vars=${toToml(envVarNames)}`)
    extraArgs.push('-c', `mcp_servers.${entry.name}.startup_timeout_sec=30`)
    extraArgs.push('-c', `mcp_servers.${entry.name}.tool_timeout_sec=300`)
  }
  const excludedEnvVars = [...excludedSet]
  if (excludedEnvVars.length > 0) {
    extraArgs.push('-c', 'shell_environment_policy.ignore_default_excludes=false')
    extraArgs.push('-c', `shell_environment_policy.exclude=${toToml(excludedEnvVars)}`)
  }
  return { args: extraArgs, env: envAdditions, bridgeNames, excludedEnvVars, collisions }
}

function hasMultiAgentSkill(home) {
  try {
    const skill = statSync(join(home, 'skills', 'multi-agent', 'SKILL.md'))
    return skill.isFile() && skill.size > 0
  } catch {
    return false
  }
}

function codexConfigFromEnv(env = {}, extraExcluded = []) {
  const raw = env?.CODEX_CONFIG
  let parsed = {}
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const obj = JSON.parse(raw)
      if (obj !== null && typeof obj === 'object') parsed = obj
    } catch {}
  }
  if (extraExcluded.length > 0) {
    const existingPolicy = parsed.shell_environment_policy && typeof parsed.shell_environment_policy === 'object'
      ? parsed.shell_environment_policy : {}
    const prevExclude = Array.isArray(existingPolicy.exclude) ? existingPolicy.exclude : []
    const mergedExclude = [...new Set([...prevExclude, ...extraExcluded])]
    parsed = {
      ...parsed,
      shell_environment_policy: {
        ignore_default_excludes: false,
        ...existingPolicy,
        exclude: mergedExclude,
      },
    }
  }
  return Object.keys(parsed).length > 0 ? configArgs(parsed) : []
}

function buildCodexModelOptions(models = [], currentModelId, currentEffort, fastOn = false, { allowTransient = false } = {}) {
  if (!Array.isArray(models) || models.length === 0) return []
  const modelChoices = models.map(m => ({
    value: String(m.id ?? m.model ?? ''),
    name: String(m.displayName ?? m.id ?? m.model ?? ''),
    ...(typeof m.description === 'string' && m.description !== '' ? { description: m.description } : {}),
  })).filter(c => c.value !== '')
  if (allowTransient && currentModelId && !modelChoices.some(c => c.value === currentModelId)) {
    modelChoices.push({ value: currentModelId, name: currentModelId })
  }
  const fallbackDefault = models.find(m => m.isDefault === true)
  const currentValue = currentModelId && modelChoices.some(c => c.value === currentModelId)
    ? currentModelId
    : (fallbackDefault?.id ?? fallbackDefault?.model ?? modelChoices[0]?.value)
  const active = models.find(m => (m.id ?? m.model) === currentValue) ?? models[0]
  const options = [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    options: modelChoices,
  }]
  const efforts = Array.isArray(active?.supportedReasoningEfforts) ? active.supportedReasoningEfforts : []
  if (efforts.length > 0) {
    const effortChoices = efforts.map(e => ({
      value: String(e.reasoningEffort ?? ''),
      name: String(e.reasoningEffort ?? ''),
      ...(typeof e.description === 'string' && e.description !== '' ? { description: e.description } : {}),
    })).filter(e => e.value !== '')
    const chosenEffort = currentEffort && effortChoices.some(e => e.value === currentEffort)
      ? currentEffort
      : (active.defaultReasoningEffort && effortChoices.some(e => e.value === active.defaultReasoningEffort)
        ? active.defaultReasoningEffort : effortChoices[0]?.value)
    if (effortChoices.length > 0) {
      options.push({
        id: 'thought_level',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: chosenEffort,
        options: effortChoices,
      })
    }
  }
  const hasFast = (Array.isArray(active?.additionalSpeedTiers) && active.additionalSpeedTiers.includes('fast'))
    || (Array.isArray(active?.serviceTiers) && active.serviceTiers.some(t => t?.id === 'priority' || t?.id === 'fast'))
  if (hasFast) {
    options.push({
      id: 'fast-mode',
      name: 'Fast mode',
      category: 'speed',
      type: 'select',
      currentValue: fastOn ? 'on' : 'off',
      options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }],
    })
  }
  return options
}

function codexAvailableModes(spec = {}) {
  const out = CODEX_BASE_MODES.map(m => ({ ...m }))
  const seen = new Set(out.map(m => m.id))
  const addMode = id => {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return
    seen.add(id)
    out.push({ id, name: id })
  }
  for (const id of Object.values(spec.profileModes ?? {})) addMode(id)
  addMode(spec.initialMode)
  const hex = /^permission-profile:automagik-read-([0-9a-f]{32})$/.exec(spec.profileModes?.['read-only'])?.[1]
  if (hex) {
    addMode(`permission-profile:automagik-gate-${hex}`)
    addMode(`permission-profile:automagik-image-${hex}`)
  }
  return out
}

function codexModePolicy(modeId, cwd, extraDirs = []) {
  const roots = [cwd, ...(Array.isArray(extraDirs) ? extraDirs : [])].filter(r => typeof r === 'string' && r !== '')
  if (typeof modeId === 'string' && modeId.startsWith(PROFILE_PREFIX)) {
    const profileId = modeId.slice(PROFILE_PREFIX.length)
    const isRead = /^automagik-(?:read|gate|image)-/.test(profileId)
    return {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: isRead ? 'read-only' : 'workspace-write',
      sandboxPolicy: isRead
        ? { type: 'readOnly', networkAccess: false }
        : { type: 'workspaceWrite', writableRoots: roots, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      permissionProfileId: profileId,
    }
  }
  switch (modeId) {
    case 'agent-full-access':
      return {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
        permissionProfileId: undefined,
      }
    case 'agent':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'guardian_subagent',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: roots, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        permissionProfileId: undefined,
      }
    case 'workspace-write':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots: roots, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        permissionProfileId: undefined,
      }
    case 'read-only':
    default:
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        permissionProfileId: undefined,
      }
  }
}

export function classifyCodexError(err) {
  const code = err?.code
  const message = String(err?.message ?? err ?? 'Codex error')
  const info = err?.data?.codexErrorInfo ?? err?.codexErrorInfo
  if (info === 'usageLimitExceeded' || (info && typeof info === 'object' && Object.hasOwn(info, 'usageLimitExceeded'))
    || /usage limit|usage_limit/i.test(message)) {
    return Object.assign(new Error(message), {
      ...(Number.isInteger(code) ? { code } : {}),
      data: { codexErrorInfo: info ?? 'usageLimitExceeded' },
    })
  }
  if (code === -32000 || /\b(?:unauthorized|authentication required|not logged in|sign in|login required|auth_required|401)\b/i.test(message)) {
    const authMessage = /^authentication required/i.test(message) ? message : `Authentication required: ${message}`
    return Object.assign(new Error(authMessage), { code: -32000 })
  }
  return Object.assign(new Error(message), Number.isInteger(code) ? { code } : {})
}

function parseItemStatus(status) {
  switch (status) {
    case 'completed':
    case 'applied':
      return 'completed'
    case 'failed':
    case 'declined':
    case 'error':
      return 'failed'
    case 'inProgress':
    case 'in_progress':
    case 'running':
      return 'in_progress'
    default:
      return 'pending'
  }
}

function approvalOptionsFor(kind = 'standard') {
  return [
    { optionId: 'accept', name: 'Allow once', kind: 'allow_once' },
    ...(kind === 'command' || kind === 'file' ? [{ optionId: 'acceptForSession', name: 'Allow for session', kind: 'allow_always' }] : []),
    { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
  ]
}

const RESUME_WRITER_WAIT_MS = 4_000
const RESUME_WRITER_STEP_MS = 100
const isActiveWriterRefusal = err => err?.code === -32600
  && typeof err?.message === 'string'
  && /already has an active writer/i.test(err.message)

export function attachCodexDriver(run) {
  let child
  let splitter
  let disposed = false
  let initialized = false
  let seq = 0
  const pendingRpc = new Map()
  let activeThreadId
  let activeTurnId
  let activePrompt
  let modelsData = []
  let currentModelId
  let reportedModelId
  let currentEffort
  let currentFast = false
  const baseMode = run.spec.nativeOff === true ? 'read-only' : 'workspace-write'
  let currentMode = run.spec.initialMode ?? run.spec.profileModes?.[baseMode] ?? baseMode
  let activeProfileApplied
  let resumedThread = false
  let sessionMcpServers = []
  let developerInstructions
  let bridgeServerNames = new Set()
  let turnUsage
  let activeCompactWaiter
  const resumeWaiters = new Set()
  let requiresSignIn = false

  const cancelResumeWaiters = () => {
    for (const waiter of [...resumeWaiters]) waiter.cancel()
  }
  const waitResumeRetry = (ms) => new Promise((resolve) => {
    if (disposed || !initialized || !child || child.killed) return resolve(false)
    const wake = (ok) => {
      if (!resumeWaiters.delete(entry)) return
      run.timers.clearTimeout(entry.timer)
      resolve(ok)
    }
    const entry = {
      cancel: () => wake(false),
      timer: run.timers.setTimeout(() => wake(true), ms),
    }
    entry.timer.unref?.()
    resumeWaiters.add(entry)
  })

  const sendJson = msg => {
    if (!child || child.killed || !child.stdin?.writable) {
      throw new Error(`${run.spec.name} is not running`)
    }
    child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  const rpc = (method, params) => {
    const id = ++seq
    return new Promise((resolve, reject) => {
      pendingRpc.set(id, { resolve, reject, method })
      try {
        sendJson({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        pendingRpc.delete(id)
        reject(err)
      }
    })
  }

  const notify = (method, params) => {
    sendJson({ jsonrpc: '2.0', method, params })
  }

  const respond = (id, result, error) => {
    try {
      sendJson(error !== undefined ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result })
    } catch {}
  }

  let mcpTempDir
  const cleanupMcpTemp = () => {
    if (mcpTempDir !== undefined) {
      try { rmSync(mcpTempDir, { recursive: true, force: true }) } catch {}
      mcpTempDir = undefined
    }
  }

  const teardownProcess = () => {
    cancelResumeWaiters()
    for (const entry of pendingRpc.values()) {
      entry.reject(new Error(`${run.spec.name} stopped`))
    }
    pendingRpc.clear()
    if (typeof run.clearChild === 'function') run.clearChild()
    else if (child) {
      try { child.stdin.end() } catch {}
      try { child.kill('SIGTERM') } catch {}
    }
    child = undefined
    splitter = undefined
    initialized = false
    cleanupMcpTemp()
  }

  const spawnProcess = async (mcpServers) => {
    teardownProcess()
    const baseEnv = run.spec.env ?? {}
    const mcp = codexMcpConfigArgs(mcpServers, baseEnv)
    bridgeServerNames = mcp.bridgeNames
    run.bridgeStartup = undefined
    const cfgArgs = codexConfigFromEnv(baseEnv, mcp.excludedEnvVars)
    // Codex 0.172 can require the multi-agent skill before delegation even in a
    // fresh ACP home. Keep unrelated features and any stricter own-tools policy.
    if (baseEnv.CODEX_HOME && !hasMultiAgentSkill(baseEnv.CODEX_HOME)) {
      cfgArgs.push('-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2.enabled=false',
        '-c', 'agents.enabled=false')
    }
    // Remove standalone shell_environment_policy overrides from mcp.args when merged via cfgArgs
    const mcpArgsFiltered = mcp.excludedEnvVars.length > 0
      ? (() => {
        const out = []
        for (let i = 0; i < mcp.args.length; i += 1) {
          if (mcp.args[i] === '-c' && typeof mcp.args[i + 1] === 'string' && mcp.args[i + 1].startsWith('shell_environment_policy.')) {
            i += 1
            continue
          }
          out.push(mcp.args[i])
        }
        return out
      })()
      : mcp.args
    const collisionArgs = []
    if (mcp.collisions.length > 0) {
      mcpTempDir = mkdtempSync(join(tmpdir(), 'acp-codex-mcp-'))
      chmodSync(mcpTempDir, 0o700)
      for (const entry of mcp.collisions) {
        const safeName = entry.name.replace(/[^A-Za-z0-9_-]/g, '_')
        const envFile = join(mcpTempDir, `${safeName}.env.json`)
        writeFileSync(envFile, JSON.stringify({
          command: entry.command,
          args: entry.args,
          env: { NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...entry.ownEnv },
        }), { mode: 0o600 })
        const shim = join(mcpTempDir, `${safeName}.mjs`)
        writeFileSync(shim, [
          "import { readFileSync } from 'node:fs'",
          "import { spawn } from 'node:child_process'",
          `const cfg = JSON.parse(readFileSync(${JSON.stringify(envFile)}, 'utf8'))`,
          'const c = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: "inherit" })',
          'c.on("exit", (code, sig) => { if (sig) process.kill(process.pid, sig); else process.exit(code ?? 1) })',
        ].join('\n'), { mode: 0o600 })
        collisionArgs.push(
          '-c', `mcp_servers.${entry.name}.command=${toToml(process.execPath)}`,
          '-c', `mcp_servers.${entry.name}.args=${toToml([shim])}`,
          '-c', `mcp_servers.${entry.name}.env_vars=${toToml(['ELECTRON_RUN_AS_NODE', 'NO_PROXY', 'no_proxy'])}`,
          '-c', `mcp_servers.${entry.name}.startup_timeout_sec=30`,
          '-c', `mcp_servers.${entry.name}.tool_timeout_sec=300`,
        )
      }
    }
    const { CODEX_CONFIG: _cc, ...restEnv } = baseEnv
    const childEnv = {
      ...restEnv,
      ...mcp.env,
      ...(mcp.collisions.length > 0 ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      NO_COLOR: '1',
    }
    const rawArgs = Array.isArray(run.spec.args) ? run.spec.args : []
    const baseArgs = rawArgs.filter((a, i) => !(a === 'app-server' && rawArgs[i + 1] === '--listen')
      && !(a === '--listen' && rawArgs[i - 1] === 'app-server')
      && !(a === 'stdio://' && rawArgs[i - 1] === '--listen'))
    // CODEX_CONFIG first (#2483). Codex applies `-c` in order and a whole-table override replaces
    // what earlier dotted keys built: own tools off sends `mcp_servers={...}`, which wiped the
    // bridge when it came last. The dotted `mcp_servers.<name>.*` keys after it add to that table.
    const args = [...baseArgs, ...cfgArgs, ...mcpArgsFiltered, ...collisionArgs, 'app-server', '--listen', 'stdio://']

    let spawned
    try {
      spawned = run.spawnChild(run.spec.command, args, { env: childEnv, cwd: run.spec.cwd })
    } catch (err) {
      cleanupMcpTemp()
      throw err
    }
    const currentChild = spawned.child
    child = currentChild
    const cleanOnExit = () => {
      if (child === currentChild) {
        cancelResumeWaiters()
        cleanupMcpTemp()
      }
    }
    spawned.gone.then(cleanOnExit, cleanOnExit)
    splitter = lineSplitter(handleLine)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => splitter?.push(chunk))
    child.stdout.on('end', () => splitter?.flush())

    const initResp = await Promise.race([
      rpc('initialize', {
        clientInfo: { name: 'automagik-acp-dsh', version: '1.0' },
        capabilities: { experimentalApi: true },
      }),
      spawned.gone.then(
        () => { throw new Error(`${run.spec.name} exited during initialize`) },
        err => { throw err },
      ),
    ])
    notify('initialized', {})
    initialized = true
    return initResp
  }

  const mapItemToUpdate = (item, phase) => {
    const id = String(item.id ?? '')
    if (!id) return undefined
    const status = parseItemStatus(item.status ?? (phase === 'completed' ? 'completed' : 'in_progress'))
    switch (item.type) {
      case 'commandExecution':
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          title: String(item.command || 'Run command'),
          kind: 'execute',
          status,
          rawInput: { command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) },
          ...(item.aggregatedOutput != null ? {
            rawOutput: item.aggregatedOutput,
            _meta: { terminal_output: { data: item.aggregatedOutput } },
          } : {}),
        }
      case 'fileChange': {
        const changes = Array.isArray(item.changes) ? item.changes : []
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          title: changes.map(c => c.path).filter(Boolean).join(', ') || 'File change',
          kind: 'edit',
          status,
          locations: changes.filter(c => typeof c.path === 'string').map(c => ({ path: c.path })),
          content: changes.filter(c => typeof c.path === 'string').map(c => ({
            type: 'diff', path: c.path, oldText: null, newText: String(c.diff ?? ''),
          })),
          rawInput: { changes },
        }
      }
      case 'mcpToolCall': {
        const server = String(item.server ?? '')
        const toolName = String(item.tool ?? '')
        const isBridge = bridgeServerNames.has(server)
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          ...(isBridge ? { name: mcpName(server, toolName) } : {}),
          title: server && toolName ? `${server}/${toolName}` : (toolName || 'MCP tool'),
          kind: 'other',
          status,
          rawInput: {
            server,
            serverName: server,
            tool: toolName,
            toolName,
            ...(item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
              ? item.arguments : item.arguments !== undefined ? { arguments: item.arguments } : {}),
          },
          ...(item.result !== undefined && item.result !== null ? { rawOutput: item.result } : {}),
          _meta: {
            is_mcp_tool_call: true,
            ...(isBridge ? { claudeCode: { toolName: mcpName(server, toolName) } } : {}),
          },
        }
      }
      case 'imageGeneration': {
        const base64 = typeof item.result === 'string' ? item.result
          : typeof item.image === 'string' ? item.image
            : typeof item.data === 'string' ? item.data : undefined
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          title: IMAGE_TITLE,
          kind: 'other',
          status,
          ...(base64 ? {
            content: [{ type: 'content', content: { type: 'image', data: base64, mimeType: 'image/png' } }],
            rawOutput: { result: base64 },
          } : {}),
        }
      }
      case 'imageView':
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          title: item.path ? `View ${item.path}` : 'View image',
          kind: 'read',
          status,
          ...(item.path ? { locations: [{ path: item.path }], rawInput: { path: item.path } } : {}),
        }
      case 'webSearch':
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          title: String(item.query || 'Web search'),
          kind: 'fetch',
          status,
          rawInput: { query: item.query },
        }
      case 'collabAgentToolCall':
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          name: 'Agent',
          title: String(item.prompt || item.tool || 'Subagent'),
          kind: 'other',
          status,
          rawInput: { tool: item.tool, prompt: item.prompt, model: item.model },
          _meta: { claudeCode: { toolName: 'Agent' } },
        }
      case 'enteredReviewMode':
      case 'exitedReviewMode':
        return {
          sessionUpdate: phase === 'started' ? 'tool_call' : 'tool_call_update',
          toolCallId: id,
          title: item.review || 'Review',
          kind: 'other',
          status,
        }
      default:
        return undefined
    }
  }

  const handleServerRequest = async (id, method, params) => {
    try {
      if (method === 'mcpServer/elicitation/request') {
        const serverName = params?.serverName
        if (bridgeServerNames.has(serverName)) {
          respond(id, { action: 'accept' })
          return
        }
        const answer = await run.onElicitation({
          sessionId: activeThreadId,
          message: params?.message ?? 'Input requested',
          requestedSchema: params?.requestedSchema,
        }, new AbortController().signal)
        respond(id, answer)
        return
      }

      if (method === 'item/tool/requestUserInput') {
        const rawQuestions = Array.isArray(params?.questions) ? params.questions : []
        const properties = {}
        const required = []
        rawQuestions.forEach((q, i) => {
          const key = String(q?.id ?? `q_${i}`)
          const opts = Array.isArray(q?.options) ? q.options : []
          properties[key] = opts.length > 0
            ? { type: 'string', title: String(q.header ?? q.question ?? key), description: q.question, enum: opts.map(o => String(o.label ?? o)) }
            : { type: 'string', title: String(q.header ?? q.question ?? key), description: q.question }
          required.push(key)
        })
        const answer = await run.onElicitation({
          sessionId: activeThreadId,
          message: rawQuestions[0]?.question ?? 'Input requested',
          requestedSchema: { type: 'object', properties, required },
        }, new AbortController().signal)
        const answers = {}
        if (answer?.action === 'accept' && answer.content) {
          rawQuestions.forEach((q, i) => {
            const key = String(q?.id ?? `q_${i}`)
            const val = answer.content[key]
            if (typeof val === 'string') answers[key] = { answers: [val] }
          })
        }
        respond(id, { answers })
        return
      }

      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval') {
        const isCmd = method === 'item/commandExecution/requestApproval'
        const isFile = method === 'item/fileChange/requestApproval'
        const isPerm = method === 'item/permissions/requestApproval'
        const callId = String(params?.itemId ?? `approval_${id}`)
        const options = approvalOptionsFor(isCmd ? 'command' : isFile ? 'file' : 'standard')
        const fsPerm = params?.permissions?.fileSystem
        const permPaths = Array.isArray(fsPerm?.read) && fsPerm.read.length > 0
          ? fsPerm.read
          : Array.isArray(fsPerm?.entries)
            ? fsPerm.entries.map(e => e?.path?.path).filter(p => typeof p === 'string')
            : []
        const permLocations = permPaths.filter(p => typeof p === 'string').map(path => ({ path }))
        const permRawInput = {
          ...(params?.permissions !== undefined ? { permissions: params.permissions } : {}),
          ...(params?.cwd !== undefined ? { cwd: params.cwd } : {}),
          ...(params?.environmentId !== undefined ? { environmentId: params.environmentId } : {}),
        }
        const answer = await run.onPermission({
          sessionId: activeThreadId,
          toolCall: {
            toolCallId: callId,
            title: isPerm ? (params?.reason ?? 'Permission request') : (params?.command ?? params?.reason ?? (isFile ? 'Apply file changes' : 'Permission request')),
            kind: isCmd ? 'execute' : isFile ? 'edit' : 'other',
            status: 'pending',
            ...(isPerm ? {
              ...(permLocations.length > 0 ? { locations: permLocations } : {}),
              rawInput: permRawInput,
              _meta: { claudeCode: { toolName: 'request_permissions' } },
            } : {
              rawInput: params?.command ? { command: params.command, ...(params.cwd ? { cwd: params.cwd } : {}) } : (params ?? {}),
            }),
          },
          options,
        }, new AbortController().signal)
        const chosen = answer?.outcome?.outcome === 'selected' ? answer.outcome.optionId : 'cancel'
        if (isPerm) {
          respond(id, { permissions: chosen === 'accept' || chosen === 'acceptForSession' ? (params?.permissions ?? {}) : {} })
        } else {
          respond(id, { decision: chosen })
        }
        return
      }

      respond(id, undefined, { code: -32601, message: `Unsupported request: ${method}` })
    } catch (err) {
      respond(id, undefined, { code: -32603, message: err?.message ? String(err.message) : 'Request handler failed' })
    }
  }

  const handleNotification = (method, params) => {
    switch (method) {
      case 'turn/started':
        activeTurnId = params?.turn?.id ?? activeTurnId
        break
      case 'item/agentMessage/delta':
        if (typeof params?.delta === 'string' && params.delta !== '') {
          void run.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.delta } }, activeThreadId)
        }
        break
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (typeof params?.delta === 'string' && params.delta !== '') {
          void run.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: params.delta } }, activeThreadId)
        }
        break
      case 'item/commandExecution/outputDelta':
        if (typeof params?.itemId === 'string' && typeof params?.delta === 'string') {
          void run.onUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId: params.itemId,
            _meta: { terminal_output: { data: params.delta } },
          }, activeThreadId)
        }
        break
      case 'item/started': {
        const update = params?.item ? mapItemToUpdate(params.item, 'started') : undefined
        if (update !== undefined) void run.onUpdate(update, activeThreadId)
        break
      }
      case 'item/completed': {
        if (params?.item?.type === 'contextCompaction' && activeCompactWaiter) {
          const resolve = activeCompactWaiter
          activeCompactWaiter = undefined
          resolve(true)
          break
        }
        if (params?.item?.type === 'plan' && typeof params.item.text === 'string') {
          void run.onUpdate({ sessionUpdate: 'plan', entries: [{ content: params.item.text, status: 'in_progress' }] }, activeThreadId)
          break
        }
        const update = params?.item ? mapItemToUpdate(params.item, 'completed') : undefined
        if (update !== undefined) void run.onUpdate(update, activeThreadId)
        break
      }
      case 'turn/plan/updated':
        if (Array.isArray(params?.plan)) {
          void run.onUpdate({
            sessionUpdate: 'plan',
            entries: params.plan.map(step => ({
              content: String(step.step ?? step.content ?? ''),
              status: step.status === 'completed' ? 'completed' : step.status === 'inProgress' ? 'in_progress' : 'pending',
            })),
          }, activeThreadId)
        }
        break
      case 'thread/tokenUsage/updated': {
        const last = params?.tokenUsage?.last
        if (last && typeof last === 'object') {
          turnUsage = {
            inputTokens: last.inputTokens ?? 0,
            outputTokens: last.outputTokens ?? 0,
            ...(Number.isInteger(last.cachedInputTokens) ? { cachedReadTokens: last.cachedInputTokens } : {}),
            ...(Number.isInteger(last.reasoningOutputTokens) ? { thoughtTokens: last.reasoningOutputTokens } : {}),
            totalTokens: last.totalTokens ?? ((last.inputTokens ?? 0) + (last.outputTokens ?? 0)),
          }
        }
        break
      }
      case 'thread/compacted':
        if (activeCompactWaiter) {
          const resolve = activeCompactWaiter
          activeCompactWaiter = undefined
          resolve(true)
        }
        break
      case 'item/autoApprovalReview/started': {
        const key = params?.reviewId ?? params?.targetItemId ?? params?.itemId ?? randomUUID()
        const assessId = `guardian_assessment:${key}`
        void run.onUpdate({
          sessionUpdate: run.tools.has(assessId) ? 'tool_call_update' : 'tool_call',
          toolCallId: assessId,
          title: 'Guardian Review',
          kind: 'think',
          status: 'in_progress',
          ...(params && typeof params === 'object' ? { rawInput: params } : {}),
        }, activeThreadId)
        break
      }
      case 'item/autoApprovalReview/completed':
      case 'guardian/assessment':
      case 'guardianAssessment': {
        const key = params?.reviewId ?? params?.targetItemId ?? params?.itemId ?? randomUUID()
        const assessId = `guardian_assessment:${key}`
        const rawStatus = params?.review?.status ?? params?.review?.decision ?? params?.status ?? params?.decision
        if (rawStatus === 'pending' || rawStatus === 'inProgress' || rawStatus === 'in_progress') {
          void run.onUpdate({
            sessionUpdate: run.tools.has(assessId) ? 'tool_call_update' : 'tool_call',
            toolCallId: assessId,
            title: 'Guardian Review',
            kind: 'think',
            status: rawStatus === 'pending' ? 'pending' : 'in_progress',
            ...(params && typeof params === 'object' ? { rawInput: params } : {}),
          }, activeThreadId)
          break
        }
        const reviewStatus = rawStatus === 'approved' || params?.approved === true
          ? 'approved'
          : rawStatus === 'denied' || params?.approved === false
            ? 'denied'
            : typeof rawStatus === 'string' && rawStatus !== ''
              ? rawStatus
              : 'completed'
        void run.onUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: assessId,
          title: 'Guardian Review',
          kind: 'think',
          status: reviewStatus === 'denied' ? 'failed' : 'completed',
          rawOutput: {
            ...(params && typeof params === 'object' ? params : {}),
            review: {
              ...(params?.review && typeof params.review === 'object' ? params.review : {}),
              status: reviewStatus,
            },
          },
        }, activeThreadId)
        break
      }
      case 'model/rerouted': {
        if (typeof params?.threadId === 'string' && params.threadId !== activeThreadId) {
          break
        }
        const toModel = params?.toModel ?? params?.model
        if (typeof toModel === 'string' && toModel !== '' && reportedModelId !== toModel) {
          reportedModelId = toModel
          const built = buildCodexModelOptions(modelsData, toModel, currentEffort, currentFast, { allowTransient: true })
          void run.onUpdate({ sessionUpdate: 'config_option_update', configOptions: built }, activeThreadId)
        }
        break
      }
      case 'turn/completed': {
        if (typeof params?.threadId === 'string' && activeThreadId !== undefined && params.threadId !== activeThreadId) {
          break
        }
        activeTurnId = undefined
        const settle = activePrompt
        activePrompt = undefined
        if (!settle) break
        const turn = params?.turn ?? {}
        if (turn.status === 'failed') {
          settle.reject(classifyCodexError(turn.error ?? { message: 'Codex turn failed' }))
        } else if (turn.status === 'interrupted') {
          settle.resolve({ stopReason: 'cancelled', usage: turnUsage })
        } else {
          settle.resolve({ stopReason: run.cancelled ? 'cancelled' : 'end_turn', usage: turnUsage })
        }
        break
      }
      case 'mcpServer/startupStatus/updated':
        // Codex's last word on the bridge's start, for the adapter's one warn line when the
        // bridge never lists its tools (#2483). Kept in memory, never sent on.
        if (bridgeServerNames.has(params?.name)) run.bridgeStartup = { status: params.status, error: params.error }
        break
      default:
        break
    }
  }

  const handleLine = line => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (!msg || typeof msg !== 'object') return

    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = pendingRpc.get(msg.id)
      if (!waiter) return
      pendingRpc.delete(msg.id)
      if (msg.error !== undefined) waiter.reject(classifyCodexError(msg.error))
      else waiter.resolve(msg.result ?? {})
      return
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      void handleServerRequest(msg.id, msg.method, msg.params).catch(err => {
        respond(msg.id, undefined, { code: -32603, message: err?.message ? String(err.message) : 'Request handler failed' })
      })
      return
    }

    if (typeof msg.method === 'string') {
      handleNotification(msg.method, msg.params)
    }
  }

  const applyOptions = () => {
    const built = buildCodexModelOptions(modelsData, currentModelId, currentEffort, currentFast)
    run.modes = {
      currentModeId: currentMode,
      availableModes: codexAvailableModes(run.spec),
    }
    run.takeOptions(built, undefined)
  }

  const startThread = async ({ mode, sourceId, fork = false, resumeId, cwd, developerText }) => {
    const policy = codexModePolicy(mode, cwd ?? run.spec.cwd, run.spec.extraDirs)
    const common = {
      cwd: cwd ?? run.spec.cwd,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      ...(policy.permissionProfileId ? { config: { default_permissions: policy.permissionProfileId } } : { sandbox: policy.sandbox }),
      ...(currentModelId ? { model: currentModelId } : {}),
      ...(currentFast ? { serviceTier: 'fast' } : {}),
      ...(developerText ? { developerInstructions: developerText } : {}),
    }
    let resp
    if (resumeId) {
      resp = await rpc('thread/resume', { threadId: resumeId, ...common })
    } else if (fork && sourceId) {
      resp = await rpc('thread/fork', { threadId: sourceId, ...common })
    } else {
      resp = await rpc('thread/start', common)
    }
    activeThreadId = resp?.thread?.id ?? resp?.thread?.sessionId
    activeProfileApplied = policy.permissionProfileId
    reportedModelId = undefined
    if (!currentModelId && typeof resp?.model === 'string') currentModelId = resp.model
    if (!currentEffort && typeof resp?.reasoningEffort === 'string') currentEffort = resp.reasoningEffort
    return resp
  }

  const conn = {
    async initialize() {
      sessionMcpServers = run.spec.mcpServers ?? []
      await spawnProcess(sessionMcpServers)
      try {
        const listed = await rpc('model/list', {})
        modelsData = Array.isArray(listed?.data) ? listed.data : []
      } catch {
        modelsData = []
      }
      try {
        const acct = await rpc('account/read', {})
        requiresSignIn = Boolean(acct && acct.account == null && acct.requiresOpenaiAuth === true)
      } catch {
        requiresSignIn = false
      }
      const supportsImage = modelsData.length === 0
        || modelsData.some(m => !Array.isArray(m?.inputModalities) || m.inputModalities.includes('image'))
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'codex', version: 'app-server' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: supportsImage, embeddedContext: true },
          mcpCapabilities: {},
          sessionCapabilities: { resume: {}, fork: {}, systemPrompt: {} },
        },
        authMethods: [],
      }
    },

    async resumeSession(params) {
      if (requiresSignIn) {
        const err = new Error('Authentication required: sign in to Codex first')
        err.code = -32000
        throw err
      }
      const wantPromptText = params?.systemPrompt?.content?.map(b => b?.text ?? '').join('')
      developerInstructions = wantPromptText || developerInstructions
      resumedThread = true
      const budgetMs = Number.isFinite(run.spec.resumeWriterWaitMs) && run.spec.resumeWriterWaitMs >= 0
        ? run.spec.resumeWriterWaitMs
        : RESUME_WRITER_WAIT_MS
      const stepMs = Number.isFinite(run.spec.resumeWriterStepMs) && run.spec.resumeWriterStepMs > 0
        ? run.spec.resumeWriterStepMs
        : RESUME_WRITER_STEP_MS
      const deadline = Date.now() + budgetMs
      for (;;) {
        try {
          await startThread({
            resumeId: params.sessionId,
            mode: currentMode,
            cwd: params.cwd,
            developerText: developerInstructions,
          })
          break
        } catch (err) {
          const remaining = deadline - Date.now()
          if (!isActiveWriterRefusal(err) || disposed || !initialized || !child || child.killed
            || remaining <= 0) {
            throw err
          }
          const ok = await waitResumeRetry(Math.min(stepMs, remaining))
          if (!ok) throw err
        }
      }
      applyOptions()
      return { modes: run.modes, configOptions: run.options }
    },

    async newSession(params) {
      if (requiresSignIn) {
        const err = new Error('Authentication required: sign in to Codex first')
        err.code = -32000
        throw err
      }
      const wantPromptText = params?.systemPrompt?.content?.map(b => b?.text ?? '').join('')
      developerInstructions = wantPromptText || developerInstructions
      const nextServers = params?.mcpServers ?? sessionMcpServers
      const sameServers = JSON.stringify(codexMcpConfigArgs(nextServers, run.spec.env).args)
        === JSON.stringify(codexMcpConfigArgs(sessionMcpServers, run.spec.env).args)
      if (!sameServers || !initialized) {
        sessionMcpServers = nextServers
        await spawnProcess(sessionMcpServers)
      }
      resumedThread = false
      await startThread({ mode: currentMode, cwd: params?.cwd ?? run.spec.cwd, developerText: developerInstructions })
      applyOptions()
      return { sessionId: activeThreadId, modes: run.modes, configOptions: run.options }
    },

    async forkSession(params) {
      const source = params.sessionId
      const nextServers = params?.mcpServers ?? sessionMcpServers
      const wantPromptText = params?.systemPrompt?.content?.map(b => b?.text ?? '').join('')
      if (wantPromptText) developerInstructions = wantPromptText
      sessionMcpServers = nextServers
      await spawnProcess(sessionMcpServers)
      try {
        const listed = await rpc('model/list', {})
        if (Array.isArray(listed?.data) && listed.data.length > 0) modelsData = listed.data
      } catch {}
      resumedThread = false
      await startThread({
        mode: currentMode,
        sourceId: source,
        fork: run.prompts > 0,
        cwd: params?.cwd ?? run.spec.cwd,
        developerText: developerInstructions,
      })
      applyOptions()
      return { sessionId: activeThreadId, modes: run.modes, configOptions: run.options }
    },

    async closeSession(params) {
      const target = params?.sessionId ?? activeThreadId
      if (target !== undefined && target === activeThreadId) {
        activeTurnId = undefined
        if (initialized && !disposed && child && !child.killed) {
          await rpc('thread/unsubscribe', { threadId: target }).catch(() => {})
        }
        if (activeThreadId === target) activeThreadId = undefined
      }
    },

    async setSessionMode({ modeId }) {
      const nextPolicy = codexModePolicy(modeId, run.spec.cwd, run.spec.extraDirs)
      const prevMode = currentMode
      const prevProfile = activeProfileApplied
      if (initialized && (nextPolicy.permissionProfileId !== undefined || prevProfile !== undefined) && nextPolicy.permissionProfileId !== prevProfile) {
        let unsubscribed = false
        try {
          if (resumedThread || run.prompts > 0) {
            if (activeThreadId) {
              await rpc('thread/unsubscribe', { threadId: activeThreadId })
              unsubscribed = true
            }
            await startThread({ resumeId: activeThreadId, mode: modeId, cwd: run.spec.cwd, developerText: developerInstructions })
          } else {
            await startThread({ mode: modeId, cwd: run.spec.cwd, developerText: developerInstructions })
            if (activeThreadId) run.sessionId = activeThreadId
          }
        } catch (err) {
          currentMode = prevMode
          activeProfileApplied = unsubscribed ? undefined : prevProfile
          throw err
        }
      }
      currentMode = modeId
      run.modes = { ...run.modes, currentModeId: modeId }
      return activeThreadId ? { sessionId: activeThreadId } : {}
    },

    async setSessionConfigOption({ configId, value }) {
      if (configId === 'model') {
        currentModelId = value
        reportedModelId = undefined
        const found = modelsData.find(m => (m.id ?? m.model) === value)
        const supported = (found?.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort)
        if (currentEffort && !supported.includes(currentEffort)) currentEffort = found?.defaultReasoningEffort
      } else if (configId === 'thought_level') {
        currentEffort = value
      } else if (configId === 'speed' || configId === 'fast-mode') {
        currentFast = value === 'on'
      }
      applyOptions()
      return { configOptions: run.options }
    },

    async prompt({ sessionId, prompt }) {
      if (activePrompt !== undefined) throw new Error(`${run.spec.name} is already answering`)
      const threadId = sessionId || activeThreadId
      if (!threadId) throw new Error(`${run.spec.name} thread is not open`)
      turnUsage = undefined
      reportedModelId = undefined
      const policy = codexModePolicy(currentMode, run.spec.cwd, run.spec.extraDirs)
      return new Promise((resolve, reject) => {
        activePrompt = { resolve, reject }
        void rpc('turn/start', {
          threadId,
          input: toCodexUserInputs(prompt),
          cwd: run.spec.cwd,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          ...(policy.permissionProfileId ? {} : { sandboxPolicy: policy.sandboxPolicy }),
          ...(currentModelId ? { model: currentModelId } : {}),
          ...(currentEffort ? { effort: currentEffort } : {}),
          serviceTier: currentFast ? 'fast' : null,
        }).then(res => {
          if (res?.turn?.id) activeTurnId = res.turn.id
        }, err => {
          if (activePrompt?.resolve === resolve) {
            activePrompt = undefined
            reject(err)
          }
        })
      })
    },

    async steer({ sessionId, prompt }) {
      const threadId = sessionId || activeThreadId
      if (activePrompt === undefined || !threadId || !activeTurnId) {
        throw new Error('No active turn to steer')
      }
      await rpc('turn/steer', {
        threadId,
        expectedTurnId: activeTurnId,
        input: toCodexUserInputs(prompt),
      })
      return true
    },

    async compact({ sessionId }) {
      const threadId = sessionId || activeThreadId
      if (!initialized || !threadId || activePrompt !== undefined) return false
      const compacted = new Promise(resolve => { activeCompactWaiter = resolve })
      try {
        await rpc('thread/compact/start', { threadId })
        await Promise.race([
          compacted,
          new Promise(resolve => run.timers.setTimeout(() => resolve(true), 5_000).unref?.()),
        ])
        return true
      } catch {
        return false
      } finally {
        activeCompactWaiter = undefined
      }
    },

    async cancel() {
      if (!activePrompt || !activeThreadId || !activeTurnId) return
      await rpc('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }).catch(() => {})
    },

    dispose() {
      if (disposed) return
      disposed = true
      cancelResumeWaiters()
      for (const entry of pendingRpc.values()) {
        entry.reject(new Error(`${run.spec.name} disposed`))
      }
      pendingRpc.clear()
      if (activePrompt) {
        const settle = activePrompt
        activePrompt = undefined
        settle.reject(new Error(`${run.spec.name} disposed`))
      }
      cleanupMcpTemp()
    },
  }

  return conn
}

export class CodexNativeRun extends AgentRun {
  constructor(spec) {
    super({ ...spec, driver: 'codex-native' })
  }
}
