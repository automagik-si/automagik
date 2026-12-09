// What an agent offers as DSH models: its own model list and each model's effort levels, read
// from the agent itself over ACP (its session config options of category `model` and
// `thought_level`). A probe starts the agent once, opens a session that is never prompted (no
// turn, no tokens), reads the models, then picks each one to read the efforts it offers, since
// an agent rebuilds its effort list per model. The result is kept here and, for the real
// agents, on disk, so the next start lists them at once while a new probe runs behind it.
// Until a probe answers, a short list of the agent's well-known names stands in.
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AgentRun, isStopped, isUnanswered, mergeModelEvidence, parseModelListing, valuesOf } from './acp.js'
import { saidOf } from './agent-reason.js'
import { launchCommand, probeEnv, runProbeCommand } from './discover.js'
import { isAuthRequired } from './names.js'

/** DSH's model for "whatever the agent's own settings choose"; Sessions saved before models came from the agent use it. */
export const DEFAULT_MODEL = 'default'
// How long a model list waits on a first probe before the stand-in list answers: the picker
// waits on every provider at once.
export const LIST_WAIT_MS = 8000
const PROBE_TIMEOUT_MS = 120_000
const RETRY_MS = 10 * 60 * 1000
// A kept catalog older than this is read again in the background (the picker answers from it
// meanwhile): it carries the person's own effort settings, which they may have changed.
export const STALE_MS = 24 * 60 * 60 * 1000
// How many partial reads in a row (same release, whichever models were unread) are retried after
// RETRY_MS: after that the models left unread are taken as never readable, the partial list is
// kept and the next read waits STALE_MS (B4), so the probe does not come back every ten minutes.
export const PARTIAL_LIMIT = 3
// How long a sign-in question waits on the probe that answers it (`signedIn`): an agent's first
// start can take a while (Hermes loads its whole toolset).
export const ACCESS_WAIT_MS = 30_000

/**
 * The CLI as a catalog key, with no process spawned: the file it resolves to and when that file
 * last changed. A CLI on PATH is often a link to a versioned folder (Claude Code's installer)
 * or a file updated in place (npm), so the path alone stays the same across its updates.
 */
export function cliStamp(cli) {
  try {
    const real = realpathSync(cli)
    return `${real} ${statSync(real).mtimeMs}`
  } catch {
    return cli
  }
}

/**
 * The efforts a `thought_level` option offers, from least to most, as DSH reasoning metadata.
 * The agent's own "default" row is no level: DSH sends no effort for it. The option's current
 * value, the person's own setting for that model, is the default effort.
 */
export function reasoningOf(option) {
  const efforts = valuesOf(option).filter(choice => choice.value !== DEFAULT_MODEL).map(choice => ({ id: choice.value, name: choice.name || choice.value, ...(choice.description ? { description: choice.description } : {}) }))
  if (efforts.length === 0) return undefined
  return { efforts, ...(efforts.some(effort => effort.id === option.currentValue) ? { defaultEffort: option.currentValue } : {}) }
}

/**
 * Read what one agent offers. `seen` gets the model list as soon as the session is open (each
 * model with `probed: false` until its efforts are read) and again after each model.
 * @param {AgentRun} run - started, never prompted.
 * `failed` is told of each model the agent would not switch to; `known` gives what an earlier
 * catalog read for a model ({ reasoning, fast }), else undefined.
 * @param {{ defaultName: string, seen?(state: CatalogState): void, stopped?(): boolean, failed?(model: string, error: any): void }} options
 */
export async function readCatalog(run, { defaultName, includedModels, seen = () => {}, stopped = () => false, failed = () => {}, known = () => undefined }) {
  const modelOption = run.option('model')
  const startEffort = reasoningOf(run.option('thought_level'))
  // The models that offer a speed option (category `speed`: codex-acp's `fast-mode`,
  // claude-agent-acp's `fast`), as each model's options say. Kept beside the models, never in them.
  const startFast = run.option('speed') !== undefined
  if (modelOption === undefined) {
    const state = { models: includedModels ? [] : [{ id: DEFAULT_MODEL, name: defaultName, reasoning: startEffort, probed: true }],
      complete: true, start: null, fast: startFast && !includedModels ? [DEFAULT_MODEL] : [] }
    seen(state)
    return state
  }
  const start = run.startModel
  const models = valuesOf(modelOption).filter(choice => !includedModels || includedModels.includes(choice.value))
    .map(choice => ({ id: choice.value, name: choice.name || choice.value, ...(choice.description ? { description: choice.description } : {}), probed: false }))
  const own = models.find(model => model.id === start)
  const syntheticDefault = !includedModels && !models.some(model => model.id === DEFAULT_MODEL)
  if (syntheticDefault) {
    models.unshift({ id: DEFAULT_MODEL, name: defaultName, description: own ? `Its own setting: ${own.name}` : 'Its own setting', reasoning: startEffort, probed: true })
  }
  for (const model of models) {
    if (model.id === start) Object.assign(model, { reasoning: startEffort, probed: true })
  }
  // The model the agent itself starts on: what DSH's `default` is for it (adapter.js nativeKept).
  const state = { models, offered: true, complete: false, start: typeof start === 'string' && (!includedModels || own) ? start : null,
    ...(syntheticDefault && own ? { defaultModel: start } : {}),
    fast: startFast ? [...new Set([...(syntheticDefault ? [DEFAULT_MODEL] : []),
      ...(typeof start === 'string' && (!includedModels || own) ? [start] : [])])] : [] }
  seen(state)
  for (const model of models) {
    if (model.probed) continue
    if (stopped()) return state
    const cancelsBefore = run.turnlessCancels ?? 0
    try {
      await run.setOption('model', model.id)
    } catch (error) {
      // One model the agent will not switch to (Hermes: a guarded pick, whose question the probe
      // cancels, or a model it lists and cannot resolve) keeps what an earlier catalog read for
      // it, else it is listed with no effort levels and named unread; the others are still read.
      // A run that ended or lost its connection, a sign-in the agent asks for, a request it did
      // not answer (held: nothing more is asked) or a Stop is the probe's failure.
      if (stopped()) return state
      if (isAuthRequired(error) || isUnanswered(error) || isStopped(error)) throw error
      // The probe itself cancelled a question the agent asked during this switch (Hermes's
      // guarded pick, answered at once with no turn): that refusal is what every probe will
      // get, a settled answer, not a model left to read again (B4). It is never named unread.
      const settled = (run.turnlessCancels ?? 0) > cancelsBefore
      const kept = known(model.id)
      model.reasoning = kept?.reasoning
      model.probed = true
      if (kept === undefined && !settled) state.unread = [...(state.unread ?? []), model.id]
      else if (kept?.fast) state.fast.push(model.id)
      failed(model.id, error, kept !== undefined)
      seen(state)
      continue
    }
    if (stopped()) return state
    model.reasoning = reasoningOf(run.option('thought_level'))
    if (run.option('speed') !== undefined) state.fast.push(model.id)
    model.probed = true
    seen(state)
  }
  state.complete = true
  seen(state)
  return state
}

/**
 * @typedef {{ id: string, name: string, description?: string, reasoning?: { efforts: { id: string, name: string, description?: string }[], defaultEffort?: string }, probed?: boolean }} CatalogModel
 * @typedef {{ models: CatalogModel[], complete: boolean, start?: string | null, defaultModel?: string, unread?: string[] }} CatalogState
 */

const isText = value => typeof value === 'string' && value.length > 0
const isEffort = effort => isText(effort?.id) && isText(effort?.name) && (effort.description === undefined || typeof effort.description === 'string')
/** Whether a kept entry is a model as a probe writes it: DSH turns down any other shape. */
export function isModel(model) {
  if (!isText(model?.id) || !isText(model?.name)) return false
  if (model.description !== undefined && typeof model.description !== 'string') return false
  const reasoning = model.reasoning
  if (reasoning === undefined) return true
  if (!Array.isArray(reasoning?.efforts) || reasoning.efforts.length === 0 || !reasoning.efforts.every(isEffort)) return false
  const ids = reasoning.efforts.map(effort => effort.id)
  if (new Set(ids).size !== ids.length) return false
  return reasoning.defaultEffort === undefined || ids.includes(reasoning.defaultEffort)
}

// A model slug as Codex names it (codex-native.js modelPart).
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const slugsOf = models => [...new Set((Array.isArray(models) ? models : []).filter(slug => typeof slug === 'string' && SLUG.test(slug)))]

/** A measured set as `recordMeasured` keeps it ({ key, at, models }), else undefined. */
function measuredOf(value) {
  if (value === null || typeof value !== 'object' || !isText(value.key) || !Number.isFinite(value.at)) return undefined
  if (!Array.isArray(value.models) || slugsOf(value.models).length !== value.models.length) return undefined
  return { key: value.key, at: value.at, models: [...value.models] }
}

/** The partial reads in a row as `probe` keeps them ({ key, at, count, unread }), else undefined. */
function partialReadsOf(value) {
  if (value === null || typeof value !== 'object' || !isText(value.key) || !Number.isFinite(value.at)) return undefined
  if (!Number.isInteger(value.count) || value.count < 1) return undefined
  if (!Array.isArray(value.unread) || value.unread.length === 0 || !value.unread.every(isText)) return undefined
  return { key: value.key, at: value.at, count: value.count, unread: [...value.unread] }
}

// Why a switch failed, for the log: what the agent said (agent-reason.js, the one reader of the
// reason Hermes puts in an "Internal error"'s data; setOption's refusal already carries it), its
// first line with no link.
function switchWhy(error) {
  return saidOf(error).split('\n')[0].replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<link>').slice(0, 200)
}

export class Catalog {
  /**
   * @param {{
   *   id: string, name: string, defaultName: string, fallback: CatalogModel[],
   *   key(): string | undefined, spawn(): { command: string, args?: string[], env?: Record<string, string> } | Promise<any>,
   *   home?: string, log?(message: string): void, warn?(message: string): void, waitMs?: number, now?(): number, announceIdentity?: boolean,
   *   onChange?(catalog: Catalog): void,
   * }} spec - `key` names what the probe ran (the adapter's release); a new one probes again.
   */
  constructor(spec) {
    this.spec = spec
    this.now = spec.now ?? Date.now
    this.waitMs = spec.waitMs ?? LIST_WAIT_MS
    this.file = spec.home ? join(spec.home, `${spec.id}.json`) : undefined
    this.saved = this.read()
    // The models the last check of this agent with its own tools off measured with no tool block
    // (Codex, codex-native.js; #1564 B1-4): kept beside the start model, so the Details row reads
    // them right after a restart. Read for the release that measured them, and for a day.
    this.measured = measuredOf(this.saved?.measured)
    // How many reads in a row left the same models unread on the same release (B4), kept in the
    // file so a restart does not start the count over.
    this.partialReads = partialReadsOf(this.saved?.partialReads)
    this.live = undefined
    this.probing = undefined
    this.listed = undefined
    // A kept catalog read from the release and CLI installed now is not read again at start
    // unless it is a day old: a new adapter release or an updated CLI changes the key.
    this.probedKey = this.saved?.key
    // A file kept before the start model was recorded is read again once, so it gets one.
    this.readAt = typeof this.saved?.at === 'number' && this.saved.start !== undefined ? this.saved.at : undefined
    this.failedAt = undefined
    this.run = undefined
    this.disposed = false
    this.generation = 0
    this.refreshing = false
    this.releaseList = undefined
    this.identityListing = undefined
    this.notified = this.visibleKey()
    // What the agent's own session last said of its sign-in: true once a probe opened a
    // session, false when the agent refused one with ACP's auth_required, undefined until then.
    this.access = undefined
  }

  // A kept file that is not wholly what a probe writes is not used: the stand-ins answer until
  // the next probe writes it again.
  read() {
    if (this.file === undefined) return undefined
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'))
      const start = saved?.start === undefined || saved.start === null || isText(saved.start)
      const unread = saved?.unread === undefined || (Array.isArray(saved.unread) && saved.unread.every(isText))
      if (!Array.isArray(saved?.models) || saved.models.length === 0 || !saved.models.every(isModel) || !start || !unread) return undefined
      const included = this.spec.includedModels
      if (!included) return saved
      if (saved.key !== this.spec.key()) return undefined
      return { ...saved, models: saved.models.filter(model => included.includes(model.id)),
        start: included.includes(saved.start) ? saved.start : null,
        fast: Array.isArray(saved.fast) ? saved.fast.filter(id => included.includes(id)) : undefined,
        ...(Array.isArray(saved.unread) ? { unread: saved.unread.filter(id => included.includes(id)) } : {}) }
    } catch {
      return undefined
    }
  }

  write(key, models, start = null, at = this.now(), fast, unread) {
    if (this.file === undefined) return
    try {
      mkdirSync(this.spec.home, { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      const measured = this.measured === undefined ? {} : { measured: this.measured }
      const speeds = Array.isArray(fast) ? { fast } : {}
      // The models a probe could not read (their switch failed, nothing known for them): the
      // catalog is partial and is read again after RETRY_MS, not a day (kick), until
      // PARTIAL_LIMIT reads in a row of this release were partial (partialReads).
      const partial = Array.isArray(unread) && unread.length > 0 ? { unread } : {}
      const inRow = this.partialReads === undefined ? {} : { partialReads: this.partialReads }
      writeFileSync(tmp, `${JSON.stringify({ key, at, start, models: models.map(({ probed, ...model }) => model), ...speeds, ...partial, ...inRow, ...measured }, null, 2)}\n`)
      renameSync(tmp, this.file)
    } catch (error) {
      this.spec.log?.(`could not keep ${this.spec.name}'s models: ${error?.message ?? error}`)
    }
  }

  /** Probe again when nothing has, the agent's release changed, or the last try failed a while ago. */
  kick({ requireLive = false } = {}) {
    if (this.probing !== undefined || this.disposed) return
    const key = this.spec.key()
    if (key === undefined) return
    // PARTIAL_LIMIT partial reads in a row of this release: the next one waits a day (B4).
    const inRow = this.partialReads
    const fresh = this.failedAt !== undefined
      ? this.now() - this.failedAt < RETRY_MS
      : inRow?.key === key && inRow.count >= PARTIAL_LIMIT
        ? this.now() - inRow.at < STALE_MS
        : this.readAt !== undefined && this.now() - this.readAt < (this.saved?.unread?.length > 0 ? RETRY_MS : STALE_MS)
    if (this.probedKey === key && fresh && (!requireLive || this.identityListing || this.failedAt !== undefined)) return
    this.begin(key)
  }

  /** Read again after sign-in, keeping the last catalog while this read runs. */
  refresh() {
    if (this.disposed || this.refreshing) return this.probing
    const key = this.spec.key()
    if (key === undefined) return
    this.retire()
    return this.begin(key, true)
  }

  retire() {
    this.identityListing = undefined
    this.generation += 1
    this.run?.dispose()
    this.run = undefined
    this.releaseList?.()
    this.releaseList = undefined
    this.probing = undefined
    this.refreshing = false
  }

  begin(key, forced = false) {
    this.identityListing = undefined
    const generation = ++this.generation
    this.probedKey = key
    this.failedAt = undefined
    this.refreshing = forced
    let listed
    this.listed = new Promise((resolve) => { listed = resolve })
    this.releaseList = listed
    this.probing = this.probe(key, generation, listed).finally(() => {
      listed()
      if (this.disposed || this.generation !== generation) return
      this.probing = undefined
      this.refreshing = false
      this.releaseList = undefined
    })
    return this.probing
  }

  visibleKey() {
    const models = this.current().map(model => ({
      id: model.id, name: model.name,
      resolvesTo: model.resolvesTo ?? (model.id === DEFAULT_MODEL
        ? /^Its own setting: (.+)$/.exec(model.description ?? '')?.[1]?.trim() : undefined),
      reasoning: model.reasoning,
    }))
    return JSON.stringify([models, this.spec.announceIdentity === true && this.identityListing !== undefined])
  }

  changed() {
    const visible = this.visibleKey()
    if (visible === this.notified) return
    this.notified = visible
    try {
      this.spec.onChange?.(this)
    } catch (error) {
      this.spec.log?.(`could not publish ${this.spec.name}'s models: ${error?.message ?? error}`)
    }
  }

  async probe(key, generation, listed) {
    const current = () => !this.disposed && this.generation === generation
    let run
    let first = true
    const previous = this.live?.complete ? this.live : undefined
    const timer = setTimeout(() => run?.dispose(), PROBE_TIMEOUT_MS)
    timer.unref?.()
    try {
      const launch = await this.spec.spawn()
      if (!current()) return
      // Never prompted: a question the agent asks of it is answered cancelled at once (turnless).
      run = new AgentRun({ ...launch, turnless: true,
        cwd: launch.env?.AUTOMAGIK_BOT_CLI_HOME ?? homedir(), name: this.spec.name })
      this.run = run
      await run.start()
      if (!current()) return
      this.access = true
      const state = await readCatalog(run, {
        defaultName: this.spec.defaultName,
        includedModels: this.spec.includedModels,
        // A closed output or connection ends the whole probe, as an exit does: every switch
        // after it would fail the same way, and none of them is that model's refusal.
        stopped: () => !current() || !run.reachable,
        known: (id) => {
          for (const earlier of [previous, this.saved]) {
            const model = earlier?.models?.find(entry => entry.id === id)
            if (model === undefined || earlier.unread?.includes(id) || (earlier === previous && !model.probed)) continue
            return structuredClone({ reasoning: model.reasoning, fast: Array.isArray(earlier.fast) && earlier.fast.includes(id) })
          }
        },
        failed: (model, error, kept) => {
          if (!current()) return
          const line = `${this.spec.name} would not switch to ${model}, so it is listed with ${kept ? 'the effort levels last read for it' : 'no effort levels'}: ${switchWhy(error)}`
          try { (this.spec.warn ?? this.spec.log)?.(line) } catch {}
        },
        seen: (state) => {
          if (!current()) return
          // readCatalog mutates its state as efforts arrive. Retired reads own no live data.
          this.live = structuredClone(state)
          this.identityListing = { key, defaultModel: state.defaultModel, models: state.offered ? this.live.models : [] }
          listed()
          if (first || state.complete) this.changed()
          first = false
        },
      })
      if (!current()) return
      if (!state.complete) throw new Error('it stopped before every model was read')
      // Partial reads in a row: one more for each partial read of this release, whichever models
      // it left unread (transient failures can hit a different set each time); a new release
      // starts the count over and a whole read clears it. It is kept in the file with the latest
      // unread set (B4).
      const left = [...new Set(state.unread ?? [])].sort()
      const inRow = this.partialReads
      this.partialReads = left.length === 0 ? undefined
        : { key, at: this.now(), count: inRow?.key === key ? inRow.count + 1 : 1, unread: left }
      const atLimit = this.partialReads !== undefined && this.partialReads.count >= PARTIAL_LIMIT
      if (this.partialReads?.count === PARTIAL_LIMIT) {
        const line = `${this.spec.name} could not read ${left.join(', ')} in ${PARTIAL_LIMIT} reads in a row, so its models are read again in a day, not ten minutes`
        try { (this.spec.warn ?? this.spec.log)?.(line) } catch {}
      }
      // A partial read never replaces a whole one of this release: that one stays, and the
      // models are read again after RETRY_MS (failedAt), as after any failed probe. At the limit
      // the partial read replaces it (known() kept each model's known effort levels), so a model
      // the agent dropped goes and a new one shows, and the next read waits a day.
      const whole = earlier => earlier !== undefined && !(earlier.unread?.length > 0)
      if (left.length > 0 && !atLimit && (whole(previous) || (this.saved?.key === key && whole(this.saved)))) {
        const saved = this.saved
        if (saved !== undefined && saved.start !== undefined && typeof saved.at === 'number') this.write(saved.key, saved.models, saved.start, saved.at, saved.fast, saved.unread)
        throw new Error(`it could not read ${state.unread.join(', ')}, and the last whole list is kept`)
      }
      if (Array.isArray(this.spec.modelsArgs) && this.spec.modelsArgs.length > 0 && typeof launch.command === 'string') {
        const listLaunch = launchCommand(launch.command, this.spec.modelsArgs)
        const listing = await runProbeCommand(listLaunch.file, listLaunch.args, {
          timeoutMs: 10_000,
          env: probeEnv(launch.env),
          spawnOptions: listLaunch.options,
        }).catch(() => undefined)
        if (listing?.ok && current()) {
          state.models = mergeModelEvidence(state.models, parseModelListing(listing.stdout))
          this.live = structuredClone(state)
          this.identityListing = { key, defaultModel: state.defaultModel, models: state.offered ? this.live.models : [] }
          this.changed()
        }
      }
      this.readAt = this.now()
      const unread = state.unread?.length > 0 ? { unread: [...state.unread] } : {}
      this.saved = { key, at: this.readAt, start: state.start ?? null, models: structuredClone(state.models), fast: [...state.fast], ...unread }
      this.write(key, state.models, state.start ?? null, this.readAt, state.fast, state.unread)
    } catch (error) {
      if (!current()) return
      this.identityListing = undefined
      if (previous !== undefined) this.live = previous
      this.failedAt = this.now()
      // Signed out is the agent's own word; any other failure says nothing of the sign-in.
      if (isAuthRequired(error)) this.access = false
      this.changed()
      this.spec.log?.(`could not read ${this.spec.name}'s models, offering its usual ones: `
        + `${error?.message ?? error}`)
    } finally {
      clearTimeout(timer)
      run?.dispose()
      if (current() && this.run === run) this.run = undefined
    }
  }

  /** The models as best known now: a probe's, else the last one kept, else the stand-ins. */
  current() {
    const saved = this.saved?.models
    if (this.live === undefined) return saved ?? this.spec.fallback
    const provisional = this.live.models.find(model => model.id === DEFAULT_MODEL)?.reasoning
    return this.live.models.map((model) => {
      if (model.probed) return model
      // Efforts not read yet: the ones kept for it, else those of the model the agent started on.
      const kept = saved?.find(other => other.id === model.id)
      return { ...model, reasoning: kept ? kept.reasoning : provisional }
    })
  }

  // Only a session opened by this process on the currently installed connector can
  // establish a catalog identity. The kept list is still used for ordinary routes.
  identityModels() {
    const listing = this.identityListing
    return listing && listing.key === this.spec.key() ? listing.models : undefined
  }

  identityDefault() {
    if (this.identityModels() !== undefined) return this.identityListing.defaultModel
  }

  async probeIdentityModels() {
    this.kick({ requireLive: true })
    if (this.identityModels() === undefined && this.listed !== undefined) {
      let timer
      await Promise.race([this.listed, new Promise(resolve => { timer = setTimeout(resolve, this.waitMs); timer.unref?.() })])
      clearTimeout(timer)
    }
    return this.identityModels()
  }

  /** Every model the agent offers; a first probe is waited on briefly. */
  async models() {
    this.kick()
    if (this.saved === undefined && this.live === undefined && this.listed !== undefined) {
      let timer
      await Promise.race([this.listed, new Promise((resolve) => { timer = setTimeout(resolve, this.waitMs); timer.unref?.() })])
      clearTimeout(timer)
    }
    return this.current()
  }

  /**
   * Whether a model offers Standard / Fast, as its own options said when it was read:
   * true, false, or undefined while nothing has read it. Never waited for.
   */
  offersFast(id) {
    const live = this.live?.models.find(model => model.id === id)
    if (live?.probed && Array.isArray(this.live.fast)) return this.live.fast.includes(id)
    const kept = this.saved?.fast
    if (Array.isArray(kept) && this.saved.models.some(model => model.id === id)) return kept.includes(id)
    return undefined
  }

  /**
   * The effort the agent itself shows for a model, as read for that model: a probe's when it has
   * read that model, else what was kept, else undefined. Never a stand-in's, and never waited
   * for: a turn does not stall on a probe.
   */
  ownEffort(id) {
    const live = this.live?.models.find(model => model.id === id)
    if (live?.probed) return live.reasoning?.defaultEffort
    return this.saved?.models.find(model => model.id === id)?.reasoning?.defaultEffort
  }

  /**
   * Whether the agent is signed in, as its own ACP session says, for an agent whose CLI has no
   * status command (the native agents, agents.js): true when a probe opened a session (or the
   * kept catalog was read from this same CLI), false when the agent answered auth_required,
   * undefined when nothing says. It opens no session of its own: the answer is the catalog
   * probe's, which runs when the CLI changes and once a day, so no empty session is left in the
   * agent's history per check. `fresh` (the person asked to check again) runs the probe again
   * unless the last one opened a session; a signed-out agent refuses before it makes one.
   */
  async signedIn({ fresh = false, waitMs = ACCESS_WAIT_MS } = {}) {
    if (this.disposed) return undefined
    if (fresh && this.access !== true && this.probing === undefined) {
      this.probedKey = undefined
      this.failedAt = undefined
    }
    this.kick()
    if (this.probing !== undefined && this.access !== true) {
      let timer
      await Promise.race([this.listed, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.() })])
      clearTimeout(timer)
    }
    if (this.access !== undefined || this.probing !== undefined || this.failedAt !== undefined) return this.access
    return this.saved !== undefined && this.saved.key === this.spec.key() ? true : undefined
  }

  /** The agent said it is signed out in a turn (ACP auth_required): the next check probes again. */
  signedOut() {
    this.access = false
    if (this.probing === undefined) this.probedKey = undefined
  }

  /**
   * The model the agent itself starts on, as its last probe saw it (or as kept on disk), else
   * undefined. Never waited for.
   */
  ownModel() {
    const start = this.live?.start ?? this.saved?.start
    return typeof start === 'string' ? start : undefined
  }

  /**
   * What a turn's own session lists now. When the model this catalog says the agent starts on
   * (its `default` row's "Its own setting") is no longer on that list, the catalog is read again,
   * once for that list, so the menu stops naming a model the agent no longer offers.
   * @param {string[]} offered
   */
  noticeOffered(offered) {
    if (this.disposed || this.probing !== undefined || !Array.isArray(offered) || offered.length === 0) return
    const own = this.ownModel()
    if (own === undefined || offered.includes(own) || !this.current().some(model => model.id === own)) return
    const key = JSON.stringify([own, [...new Set(offered)].sort()])
    if (this.noticed === key) return
    this.noticed = key
    return this.refresh()
  }

  /**
   * The models measured kept now: recorded for the release installed now, less than a day ago.
   * `anyAge` (the Details row and the Bot team's ON eligibility, which can only block; #1564
   * BG-3) drops the day, never the release. Anything else, or a failure, is none.
   */
  measuredKept({ anyAge = false } = {}) {
    try {
      const measured = this.measured
      if (measured === undefined || measured.key !== this.spec.key()) return []
      if (anyAge) return [...measured.models]
      const age = this.now() - measured.at
      return age >= 0 && age < STALE_MS ? [...measured.models] : []
    } catch {
      return []
    }
  }

  /**
   * Record the models a check measured with no tool block, replacing the last record. It is
   * written into the kept file without changing the catalog's own age; with no kept file yet it
   * is held here and the next probe writes it.
   */
  recordMeasured(models) {
    let key
    try { key = this.spec.key() } catch { return }
    if (!isText(key)) return
    this.measured = { key, at: this.now(), models: slugsOf(models) }
    const saved = this.saved
    if (saved !== undefined && saved.start !== undefined && typeof saved.at === 'number') this.write(saved.key, saved.models, saved.start, saved.at, saved.fast, saved.unread)
  }

  /** One model by id, or undefined when the agent does not offer it. */
  async model(id) {
    return (await this.models()).find(model => model.id === id)
  }

  dispose() {
    this.disposed = true
    this.retire()
  }
}
