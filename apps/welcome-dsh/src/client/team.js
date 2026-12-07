import { createElement as h, useEffect, useRef, useState } from 'react'
import { call, callOmniUi } from './api.js'
import { characterSvg } from './companion-art.js'
import { OCTOPUS_SVG, omniFace } from './octopus.js'
import { CLAY_OMNI, LAMP, faceAt } from './vendor/clay-art.js'
import { ProductLockup } from './product-lockup.js'
import { Stage, reducedMotion, useFinish, useGate, useGlitch } from './stage.js'
import { InstallLog } from './terminal.js'
import { t } from './i18n.js'
import { WORKING, powerOf, powerSignal, runPower, showPower, startPower, stopPower, usePowerState } from './power-store.js'
import { whereOf } from './where.js'

// Step omni-team (order -270): who joins the companion's team. Each Bot type is a card with
// what it starts with (its model, plugins, tools, skills, folder and permissions), read from
// this DSH (src/host/bot-types.js), with a switch where the person sets it.
//
// Omni's card starts asleep. Its power button wakes it: when this DSH lacks the Omni plugins
// (a plain DSH; the desktop app ships them) it installs them through DSH's plugin manager,
// then it looks for an Omni to connect (the channels plugin's omni-discover) and offers
// what it found, or the ways to reach one. A link made here completes the Connect Omni step
// by itself; anything the card cannot finish waits for that step. Genie's power button
// installs its plugin (@automagik/genie-dsh, with the Bot team under it in a plain DSH), which
// puts the Genie Bot on the team. Alex's card is shown only in Alex's own instance
// (state.host 'alex'), where its unified harness bundle comes bundled: it installs nothing. Omni
// and Genie come bundled there too: Omni's card offers no new Omni of its own and Genie's no line
// to paste into a terminal. Its copy is the welcome.team namespace (i18n.js).

export const WAKE_MS = 1100
export const LOOK_MS = 1800
export const POLL_MS = 900
export const GITHUB_POLL_MS = 1000
export const CONNECT_POLL_MS = 2000
export const CONNECT_MS = 180_000
export const STATUS_RETRIES = 5
// After an install, how long the new plugins may take to come up before a restart is asked.
export const READY_POLLS = 20
const SANDBOX_START_MS = 15_000
const SANDBOX_START_POLLS = 15

const abortError = () => Object.assign(new Error('Omni was switched off'), { name: 'AbortError' })
export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(abortError())
  if (ms <= 0) return resolve()
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', abort)
    resolve()
  }, ms)
  const abort = () => {
    clearTimeout(timer)
    reject(abortError())
  }
  signal?.addEventListener('abort', abort, { once: true })
})

const serverDone = job => job?.phase === 'done' && job.acknowledged !== true
const isLinked = link => link?.linked === true || link?.configured === true
const hasStartingSandbox = found => Array.isArray(found?.omnis) && found.omnis.some(omni =>
  omni.source === 'sandbox' && omni.local === true && omni.reachable === false)

export function resumeServer(status, start = startPower, { passive = false } = {}) {
  const job = status?.server
  if (!job?.id || (job.phase !== 'running' && (passive || !serverDone(job))) || status.install?.phase === 'installing') return null
  const { phase, detail } = powerOf('omni')
  if (detail?.removed === true || WORKING.has(phase) || phase === 'pairing' || phase === 'linked') return null
  return start('omni', options => githubInstall({ ...options, resume: job, passive }))
}

/**
 * Pressing the power button. `show(phase, detail)` draws each step: waking, installing
 * ({ plugins }), starting ({ plugins }: installed, coming up), looking, then linked ({ origin }), found ({ omnis, sandbox }), none
 * ({ sandbox }), restart ({ plugins }) or failed ({ message }). Returns the last phase.
 * `signal` is the power going off; `quick` skips the animation and sandbox poll delays in tests.
 */
export async function powerOn({ show, signal, omniAi = call, omniUi = callOmniUi, wait = sleep, quick = false, resume = null, passive = false }) {
  const check = () => { if (signal?.aborted) throw abortError() }
  const skipAnimation = quick || reducedMotion()
  const pause = ms => wait(skipAnimation ? 0 : ms, signal)
  const end = (phase, detail) => {
    check()
    show(phase, detail)
    return phase
  }
  // `resume` is an omni-plugins answer whose install is already running on the host (one
  // started in another window, or before a reload): no wake, the poll picks it up.
  let plugins = resume
  if (plugins === null) {
    show('waking')
    await pause(WAKE_MS)
    check()
    plugins = await omniAi('omni-plugins')
    check()
  }
  if (!plugins.ready) {
    show('installing', { plugins })
    if (plugins.install?.phase !== 'installing') {
      try {
        plugins = await omniAi('omni-plugins-install')
      } catch (error) {
        return end('failed', { message: error.message })
      }
    }
    let polls = 0
    while (plugins.install?.phase === 'installing' || (plugins.install?.phase === 'done' && !plugins.ready && polls < READY_POLLS)) {
      check()
      // Installed, and DSH is bringing the plugins up.
      show(plugins.install?.phase === 'installing' ? 'installing' : 'starting', { plugins })
      await wait(POLL_MS, signal)
      plugins = await omniAi('omni-plugins')
      if (plugins.install?.phase !== 'installing') polls += 1
    }
    if (plugins.install?.phase === 'failed') return end('failed', { message: plugins.install.error })
    if (!plugins.ready) return end('restart', { plugins })
  }
  const server = plugins.server
  const finishLinked = link => {
    check()
    if (serverDone(server)) void claimJob(omniAi, server.id, signal).catch(() => {})
    return end('linked', { origin: link.origin ?? null })
  }
  if (server?.phase === 'running') return githubInstall({ show, signal, omniAi, omniUi, wait, resume: server, passive })
  if (passive && serverDone(server)) return end('asleep', null)
  if (serverDone(server)) show('looking', detailOf(server))
  else show('looking')
  const started = Date.now()
  // The channels plugin answers on the Omni plugins' route once it runs; a route that is not
  // there yet waits for DSH to restart.
  let link = null
  try {
    link = await omniUi('omni-link')
  } catch (error) {
    if (error?.code === 'HTTP_404') return end('restart', { plugins })
  }
  check()
  if (isLinked(link)) {
    await pause(LOOK_MS / 2)
    return finishLinked(link)
  }
  if (link && serverDone(server)) return githubInstall({ show, signal, omniAi, omniUi, wait, resume: server, linkChecked: true })
  let found = await omniUi('omni-discover').catch(() => null)
  check()
  // A local sandbox can be discovered from disk before its API has started answering.
  const deadline = Date.now() + SANDBOX_START_MS
  const read = endpoint => {
    const remaining = deadline - Date.now()
    return remaining > 0 ? readBefore(omniUi, endpoint, remaining, signal) : CONNECT_DEADLINE
  }
  for (let polls = 0; polls < SANDBOX_START_POLLS && hasStartingSandbox(found); polls += 1) {
    await wait(quick ? 0 : Math.min(POLL_MS, deadline - Date.now()), signal)
    check()
    link = await read('omni-link')
    check()
    if (link === CONNECT_DEADLINE) break
    if (isLinked(link)) return finishLinked(link)
    const next = await read('omni-discover')
    check()
    if (next === CONNECT_DEADLINE) break
    if (Array.isArray(next?.omnis)) found = next
  }
  await pause(Math.max(0, LOOK_MS - (Date.now() - started)))
  const omnis = Array.isArray(found?.omnis) ? found.omnis : []
  return end(omnis.length > 0 ? 'found' : 'none', { omnis, sandbox: found?.sandbox ?? null })
}

/**
 * Pressing Genie's power button: waking, installing ({ genie }), starting ({ genie }:
 * installed, coming up), then ready ({ bot }) once the Genie Bot is on the team, restart
 * ({ genie }) or failed ({ message }). Returns the last phase.
 */
export const geniePowerOn = ({ genieAi = call, ...options }) => botPowerOn('genie', { ...options, ai: genieAi })
// Alex's power button, as Genie's: its plugin installs, then the Alex Bot is ready.
export const alexPowerOn = ({ alexAi = call, ...options }) => botPowerOn('alex', { ...options, ai: alexAi })

// A Bot type that is one plugin making its own Bot (Genie, Alex): ready at once when the Bot
// is there, else its install, a few polls while DSH starts it, then ready or a restart.
async function botPowerOn(kind, { show, signal, ai, wait = sleep, quick = reducedMotion(), resume = null }) {
  const check = () => { if (signal?.aborted) throw abortError() }
  const end = (phase, detail) => {
    check()
    show(phase, detail)
    return phase
  }
  // `resume`: a running install's answer, picked up without a wake (as powerOn's).
  let reply = resume
  if (reply === null) {
    show('waking')
    await wait(quick ? 0 : WAKE_MS, signal)
    check()
    reply = await ai(`${kind}-plugin`)
    check()
  }
  if (reply.ready) return end('ready', { bot: reply.bot })
  show('installing', { [kind]: reply })
  if (reply.install?.phase !== 'installing') {
    try {
      reply = await ai(`${kind}-plugin-install`)
    } catch (error) {
      return end('failed', { message: error.message })
    }
  }
  let polls = 0
  while (!reply.ready && (reply.install?.phase === 'installing' || (reply.install?.phase === 'done' && polls < READY_POLLS))) {
    check()
    show(reply.install?.phase === 'installing' ? 'installing' : 'starting', { [kind]: reply })
    await wait(POLL_MS, signal)
    reply = await ai(`${kind}-plugin`)
    if (reply.install?.phase !== 'installing') polls += 1
  }
  if (reply.ready) return end('ready', { bot: reply.bot })
  if (reply.install?.phase === 'failed') return end('failed', { message: reply.install.error, [kind]: reply })
  return end('restart', { [kind]: reply })
}

/**
 * A new Omni of its own on this computer, from Omni's card: Omni's installer
 * (`omni install --sandbox --at-login`) runs in a terminal the Omni channels plugin owns
 * (omni-terminal-*), started at once since choosing the tile is the go-ahead, and what it
 * prints shows in the card ({ terminal, log, step }). It ends linked (exit 0 links the Bot
 * team to the new Omni), pairing, or failed ({ message, log }). Returns the last phase.
 */
export const SANDBOX_LOG_MAX = 48_000
const TERMINAL_ENDED = new Set(['done', 'exited', 'failed', 'cancelled', 'closed'])
const OMNI_COMMAND_VERSION = /(?:^|\s)@automagik\/omni@(\d+\.\d{6}\.\d+(?:-[0-9A-Za-z.]+)?)(?=\s|$)/
const OMNI_RELEASE_TAG = /^v?(\d+)\.(\d{6})\.(\d+)$/

function newerOmniTag(github, npm) {
  const left = OMNI_RELEASE_TAG.exec(github)?.slice(1).map(BigInt)
  const right = OMNI_RELEASE_TAG.exec(npm)?.slice(1).map(BigInt)
  if (!left || !right) return false
  const at = left.findIndex((part, i) => part !== right[i])
  return at !== -1 && left[at] > right[at]
}

function serverRefusal({ reason, version, npm, github, message }) {
  if (reason === 'already-installed') return t('An Omni installation already exists here. If it is running, connect to it. Otherwise, check the server logs.')
  if (reason === 'sandbox-refused') return message || t('Omni could not be installed here.')
  if (reason === 'lane-invalid') return t('Omni\'s signed release lane did not pass its check, so nothing was installed. Try again later, or use an Omni on another computer.')
  if (reason === 'no-systemd') return t('Omni\'s installer needs systemd on this computer, and it has none (a container, for example). Use an Omni on another computer.')
  const unpublished = t('Omni {version} is not on npm, where Omni\'s installer gets it. The newest there is {npm}.', { version, npm: npm ?? t('unknown') })
  const newer = newerOmniTag(github, npm) ? ` ${t('Omni {github} is out on GitHub and not on npm yet.', { github })}` : ''
  return `${unpublished}${newer} ${t('Power Omni off and on again to take the Omni plugins that work with it, or use an Omni on another computer.')}`
}

export async function sandboxInstall({ show, signal, omniAi = call, omniUi = callOmniUi, wait = sleep, poll = 400, check: checkVersion }) {
  const check = () => { if (signal?.aborted) throw abortError() }
  show('sandbox', { terminal: null, log: '', step: null })
  const payload = { kind: 'install', cols: 72, rows: 8 }
  let opened
  try {
    opened = await omniUi('omni-terminal-open', { ...payload, via: 'welcome' })
  } catch (error) {
    if (error?.code !== 'bot/invalid') throw error
    check()
    // Older teams give this request straight to Omni's strict open schema.
    opened = await omniUi('omni-terminal-open', payload)
  }
  const { terminal } = opened
  const close = () => omniUi('omni-terminal-close', { terminal }).catch(() => {})
  if (signal?.aborted) {
    await close()
    throw abortError()
  }
  let log = ''
  let from = 0
  show('sandbox', { terminal, log, step: null })
  const end = (phase, detail) => {
    void close()
    check()
    show(phase, detail)
    return phase
  }
  const switchToGithub = async ({ npm, ...start }) => {
    show('sandbox', { terminal: null, log: '', step: null })
    await close()
    check()
    return githubInstall({ show, signal, omniAi, omniUi, wait, start, npm })
  }
  let started = false
  let checked = false
  let checkedRun = null
  const start = async ({ state, command }) => {
    if (started || state !== 'ready') return
    check()
    const version = checkVersion && OMNI_COMMAND_VERSION.exec(command)?.[1]
    if (version && !checked) {
      checked = true
      let answer
      try { answer = await checkVersion(version) } catch { /* the lookup could not answer */ }
      check()
      checkedRun = { version, answer }
      if (answer?.ok === false) {
        if (answer.fallback || (answer.reason === 'no-systemd' && Object.hasOwn(answer, 'fallback') && answer.npmHas === true)) {
          return { github: { version, reason: answer.reason, npm: { version, latest: answer.npm ?? null, exitCode: null } } }
        }
        return { refusal: serverRefusal({ ...answer, version }) }
      }
    }
    // Install terminals open before Bun and the shell are ready. Keys sent while
    // preparing are rejected; only an accepted Enter starts this command once.
    const written = await omniUi('omni-terminal-write', { terminal, data: '\r' })
    check()
    started = written?.ok === true
  }
  const opening = await start(opened)
  check()
  if (opening?.github) return switchToGithub(opening.github)
  if (opening?.refusal) return end('failed', { message: opening.refusal })
  for (;;) {
    check()
    const read = await omniUi('omni-terminal-read', { terminal, from })
    check()
    log = `${log}${read.data ?? ''}`.slice(-SANDBOX_LOG_MAX)
    from = read.next ?? from
    if (read.result?.status === 'paired') return end('linked', { origin: read.result.origin ?? null })
    if (read.result?.status === 'pairing') return end('pairing', { pairing: read.result.pairing })
    const linking = read.exitCode === 0 && read.state === 'linking' && !read.error
    const exited = !linking && (typeof read.exitCode === 'number' || TERMINAL_ENDED.has(read.state))
    if (exited && read.exitCode === 0 && !read.error) return end('linked', { origin: null })
    if (exited && typeof read.exitCode === 'number' && read.exitCode !== 0 && read.exitCode !== 130 &&
        checkedRun?.answer?.ok === true && checkedRun.answer.fallback) {
      const { version } = checkedRun
      const { exitCode } = read
      return switchToGithub({ version, reason: 'npm-failed', exitCode, npm: { version, latest: null, exitCode } })
    }
    if (exited) return end('failed', { message: read.error ?? (read.exitCode === 130 ? t('The install was cancelled.') : t('Omni\'s installer stopped (exit code {code}). What it printed is above.', { code: read.exitCode ?? '?' })), log })
    show('sandbox', { terminal, log, step: read.step ?? null })
    const next = await start(read)
    check()
    if (next?.github) return switchToGithub(next.github)
    if (next?.refusal) return end('failed', { message: next.refusal })
    await wait(poll, signal)
  }
}

const claimAttempts = new WeakSet()

async function claimJob(omniAi, id, signal) {
  if (signal && claimAttempts.has(signal)) return
  if (signal) claimAttempts.add(signal)
  return omniAi('omni-github-ack', { id })
}

async function cancelJob(omniAi, id, signal) {
  const reply = await omniAi('omni-github-cancel', { id })
  if (reply?.job?.id === id && reply.job.phase !== 'running') await claimJob(omniAi, id, signal)
}

function showStoppedJobError(error, signal) {
  if (powerSignal('omni') === signal && powerOf('omni').detail?.removed === true) {
    showPower('omni', 'failed', { message: error.message, removed: true })
  }
}

const detailOf = ({ id, source, reason, npm, release, step, steps, log, error, fellBack, notice, phase, cancelRequested }) =>
  ({ job: id, source, reason, npm, release, step, steps, log, error: error ?? null, fellBack, notice: notice ?? null, phase, cancelRequested })

// Keep in sync with cleanOmniUrl in omni-channels-dsh.
function cleanUrl(text) {
  const value = String(text ?? '').trim()
  if (value === '') return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^https?:\/\//i.test(value)) return null
  let url
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password || url.search || url.hash) return null
  return `${url.origin}${url.pathname.replace(/\/api\/v2\/?$/, '').replace(/\/+$/, '')}`
}

const loopback = host => ['localhost', '127.0.0.1', '[::1]'].includes(host) ? 'localhost' : host
const effectivePort = url => url.port || (url.protocol === 'https:' ? '443' : '80')

function sameUrl(a, b) {
  const left = cleanUrl(a)
  const right = cleanUrl(b)
  if (!left || !right) return false
  const leftUrl = new URL(left)
  const rightUrl = new URL(right)
  return leftUrl.protocol === rightUrl.protocol && loopback(leftUrl.hostname) === loopback(rightUrl.hostname) &&
    effectivePort(leftUrl) === effectivePort(rightUrl) && leftUrl.pathname === rightUrl.pathname
}

// Omni exposes the pending pairing's origin as a host and port.
function sameOrigin(origin, target) {
  if (typeof origin !== 'string' || /[/\\?#@\s]/.test(origin)) return false
  const url = new URL(target)
  try {
    const candidate = new URL(`${url.protocol}//${origin}`)
    return loopback(candidate.hostname) === loopback(url.hostname) && candidate.port === url.port
  } catch { return false }
}

const CONNECT_DEADLINE = Symbol()

async function readBefore(omniUi, endpoint, remaining, signal) {
  let timer
  let abort
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(resolve, remaining, CONNECT_DEADLINE)
    abort = () => reject(abortError())
    signal?.addEventListener('abort', abort, { once: true })
  })
  try {
    const request = Promise.resolve().then(() => omniUi(endpoint)).catch(() => null)
    return await Promise.race([deadline, request])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function githubInstall({
  show, signal, omniAi = call, omniUi = callOmniUi, wait = sleep, now = Date.now,
  poll = GITHUB_POLL_MS, connectPoll = CONNECT_POLL_MS, connectMs = CONNECT_MS,
  start = null, npm = null, resume = null, linkChecked = false, passive = false,
}) {
  const check = () => { if (signal?.aborted) throw abortError() }
  const end = (phase, detail) => {
    check()
    show(phase, detail)
    return phase
  }
  const connectSandbox = async job => {
    const github = detailOf(job)
    const fail = message => end('failed', { message, github })
    const target = cleanUrl(job.report?.apiUrl)
    if (!target) return fail(t('Omni is installed, but its address is unknown. Power Omni on to try again.'))

    show('sandbox', { ...github, step: 'connect' })
    const deadline = now() + connectMs
    const read = endpoint => readBefore(omniUi, endpoint, deadline - now(), signal)
    let claimLost = false
    while (now() < deadline) {
      check()
      const found = claimLost ? null : await read('omni-discover')
      check()
      if (found === CONNECT_DEADLINE || now() >= deadline) break
      const omnis = Array.isArray(found?.omnis) ? found.omnis : []
      const entry = omnis.find(entry => entry.source === 'sandbox' && entry.reachable === true &&
        entry.version === job.report.version && sameUrl(entry.url, job.report.apiUrl))
      const link = entry || claimLost ? await read('omni-link') : null
      check()
      if (link === CONNECT_DEADLINE || now() >= deadline) break
      if (link?.linked === true || link?.configured === true) return end('linked', { origin: link.origin ?? null })
      if (link?.pairing && !sameOrigin(link.pairing.origin, target)) {
        return fail(t('Another Omni sign-in is waiting ({origin}). Finish or cancel it, then connect to the new Omni at {url} from the Omni list.', {
          origin: link.pairing.origin ?? t('unknown'), url: target,
        }))
      }
      if (link && entry) {
        let claim
        try {
          claim = await claimJob(omniAi, job.id, signal)
        } catch (error) {
          return end('failed', { message: error.message })
        }
        check()
        if (claim?.claimed === true) {
          let reply
          try {
            reply = await omniUi('omni-discover-use', { id: entry.id })
          } catch (error) {
            return fail(error.message)
          }
          check()
          if (reply.status === 'paired') return end('linked', { origin: reply.origin ?? null })
          if (reply.pairing) return end('pairing', { pairing: reply.pairing })
          return fail(reply.message)
        }
        claimLost = true
      }
      await wait(Math.min(connectPoll, deadline - now()), signal)
      check()
    }
    return fail(t('Omni is installed but did not answer at {url}. Power Omni on to try again.', { url: target }))
  }

  check()
  let job = resume
  if (resume === null) {
    show('sandbox', { job: null, source: start.reason === 'lane' ? 'lane' : 'github', reason: start.reason, npm, release: null, step: 'check', steps: [], log: '', fellBack: false })
    const { version, reason, exitCode } = start
    const payload = { version, reason }
    if (reason === 'npm-failed' && Number.isInteger(exitCode)) payload.exitCode = exitCode
    try {
      const reply = await omniAi('omni-github-install', payload)
      job = reply.job
    } catch (error) {
      return end('failed', { message: error.message })
    }
    if (signal?.aborted) void cancelJob(omniAi, job.id, signal).catch(error => showStoppedJobError(error, signal))
    check()
  } else if (job.phase === 'done' && !linkChecked && !passive) {
    show('sandbox', detailOf(job))
    let link
    try {
      link = await omniUi('omni-link')
    } catch {
      return end('asleep', null)
    }
    check()
    if (link?.linked === true || link?.configured === true) {
      void claimJob(omniAi, job.id, signal).catch(() => {})
      return end('linked', { origin: link.origin ?? null })
    }
  }

  let retries = 0
  let last
  while (job.phase === 'running') {
    last = detailOf(job)
    show('sandbox', last)
    await wait(poll, signal)
    check()
    let reply
    try {
      reply = await omniAi('omni-github-status', { id: job.id })
    } catch (error) {
      check()
      retries += 1
      if (retries === STATUS_RETRIES) return end('failed', { message: error.message, github: last, log: last.log })
      continue
    }
    check()
    retries = 0
    if (reply.job === null) {
      return end('failed', { message: t('The install\'s progress was lost (Automagik may have restarted). Power Omni on to try again.'), github: last, log: last.log })
    }
    job = reply.job
  }
  if (job.phase === 'done') return passive ? end('asleep', null) : connectSandbox(job)
  if (job.phase === 'cancelled') return end('failed', { message: t('The install was cancelled.') })
  return end('failed', {
    message: job.error ?? t('Omni could not be installed from GitHub.'), next: job.next ?? null, log: job.log, github: detailOf(job),
  })
}

// A translated sentence with an element where its {name} placeholder is.
const around = (text, name, node) => {
  const [before, after = ''] = text.split(`{${name}}`)
  return [before, node, after]
}
// "Your Omni on this Mac" inside a sentence: "Use your Omni on this Mac".
const titleIn = (omni, choice) => (omni.source === 'sandbox' ? choice.title.charAt(0).toLowerCase() + choice.title.slice(1) : choice.title)
// Without a where, name the workspace's computer without assuming the viewer sits at it.
const WORKSPACE = { at: 'unknown' }

/**
 * The sentences that name the machine DSH runs on, for a where from whereOf
 * (src/client/where.js): an Omni of its own on it, an Omni found on it, the line under a found
 * one, and the tile that sets a new one up. Whole sentences, so each language words them its own way.
 */
export function placeOf(where = WORKSPACE) {
  const install = { run: t('Install Omni here') }
  if (where?.at !== 'here') {
    return {
      ...install,
      sandbox: t('Your Omni on the computer this workspace runs on'),
      local: t('Omni on the computer this workspace runs on'),
      already: t('Already on the computer this workspace runs on'),
      on: t('On the computer this workspace runs on'),
    }
  }
  switch (where.os) {
    case 'macos': return {
      ...install, sandbox: t('Your Omni on this Mac'), local: t('Omni on this Mac'),
      already: t('Already on this Mac'), on: t('On this Mac'),
    }
    case 'windows': return {
      ...install, sandbox: t('Your Omni on this PC'), local: t('Omni on this PC'),
      already: t('Already on this PC'), on: t('On this PC'),
    }
    default: return {
      ...install, sandbox: t('Your Omni on this computer'), local: t('Omni on this computer'),
      already: t('Already on this computer'), on: t('On this computer'),
    }
  }
}
const hostOf = (url) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
const portOf = (url) => {
  try {
    return new URL(url).port
  } catch {
    return ''
  }
}

/**
 * One found Omni as a choice: its title, the line under it, and its one-click action — `use`
 * (this computer has its key), `connect` (approve this device from the phone) — or none,
 * with a note on what the Connect Omni step can do for it instead.
 */
export function foundChoice(omni, { where = WORKSPACE } = {}) {
  const place = placeOf(where)
  const title = omni.source === 'sandbox' ? place.sandbox : omni.local ? place.local : hostOf(omni.url)
  const port = omni.local ? portOf(omni.url) : ''
  const sub = [omni.version ? `v${omni.version}` : null, port ? t('port {port}', { port }) : null, !omni.local ? t('saved in your Omni CLI') : null].filter(Boolean).join(' · ')
  const row = (action, note = null) => ({ id: omni.id, title, sub, action, note })
  if (omni.local && omni.reachable === false) return row(null, t('Not answering right now.'))
  if (omni.updateTo || (omni.pairing === 'too-old' && !omni.hasKey)) return row(null, t('Needs an update first; Connect Omni, next, does it.'))
  if (omni.hasKey) return row('use')
  if (omni.pairing === 'off') return row(null, t('Sign-in from devices is off on it.'))
  return row('connect')
}

// The link an Omni sends its owner (https://<omni>/api/login/app?grant=…, or the
// omni://connect?url=…&grant=… it opens), the claim link an Omni nobody owns prints in its
// server log (https://<omni>/api/login/claim?token=…: opened on Omni's own page, never
// spent here), or an address to sign in to.
export function readRemote(text) {
  const value = String(text ?? '').trim()
  if (value === '') return null
  let link = null
  try {
    link = new URL(value)
  } catch { /* an address without a scheme */ }
  const grant = link?.searchParams.get('grant') ?? ''
  if (/^[A-Za-z0-9_-]{24}$/.test(grant)) {
    if (link.protocol === 'omni:') {
      const url = link.searchParams.get('url')
      return url ? { kind: 'grant', url, grant } : { kind: 'bad-link' }
    }
    if (/\/api\/login\/app\/?$/.test(link.pathname)) return { kind: 'grant', url: `${link.origin}${link.pathname.replace(/\/api\/login\/app\/?$/, '')}`, grant }
  }
  if (link && /^https?:$/.test(link.protocol) && /\/api\/login\/claim\/?$/.test(link.pathname) && link.searchParams.get('token')) {
    return { kind: 'claim', url: `${link.origin}${link.pathname.replace(/\/api\/login\/claim\/?$/, '')}`, claimUrl: link.href }
  }
  if (/^omni:/i.test(value) || /[?&]grant=/.test(value)) return { kind: 'bad-link' }
  return { kind: 'address', url: value }
}

// Omni channels refuses to sign in to an Omni nobody owns yet (omni-link.js start(), in
// the omni repository): "<host> has no owner yet. Claim it first…".
export const isUnowned = message => /has no owner yet/i.test(String(message ?? ''))

const TYPE_LABEL = { 'whatsapp-baileys': 'WhatsApp', 'whatsapp-cloud': 'WhatsApp Business', slack: 'Slack', telegram: 'Telegram', discord: 'Discord', gupshup: 'Gupshup' }
export const channelLabel = channel => TYPE_LABEL[channel.type] ?? channel.type ?? t('Channel')

// Genie's setup (genie-dsh in the genie repository). Its labels are English keys, read in the
// DSH language where they are drawn (Capabilities).
export const GENIE_TYPE = {
  type: 'genie',
  groups: [
    { id: 'plugins', label: 'Plugins', rows: [{ id: 'genie', label: 'Genie', detail: 'Installs when Genie powers on' }] },
    { id: 'tools', label: 'Tools', rows: [{ id: 'threads', label: 'A Task per wish', detail: 'Under Genie, with its report in Genie\'s chat' }, { id: 'computer', label: 'Shell, files and git', detail: 'In the wish\'s own copy of the project' }] },
    { id: 'setup', label: 'Setup', rows: [{ id: 'folder', label: 'Folder', detail: 'Its own, in your team workspace' }] },
  ],
}

// Alex's setup (alex-harness-dsh): one unified plugin bundle.
const ALEX_ROWS = [
  ['alex', 'Alex', 'The Alex Bot, sandboxed Alex inside Automagik'],
]
// In Alex's own instance a plugin is already here; elsewhere it installs when its Bot powers on.
const BUNDLED = 'Comes with this DSH'
export function alexTypeOf(host) {
  return {
    type: 'alex',
    groups: [
      { id: 'plugins', label: 'Plugins', rows: ALEX_ROWS.map(([id, label, what]) => ({ id, label, detail: `${t(what)} · ${host === 'alex' ? t(BUNDLED) : t('Installs when Alex powers on')}` })) },
      { id: 'setup', label: 'Setup', rows: [{ id: 'lead', label: 'Leads', detail: host === 'alex' ? 'Your Main Bot here' : 'Joins your team beside your Main Bot' }] },
    ],
  }
}
export const genieTypeOf = host => (host === 'alex'
  ? { ...GENIE_TYPE, groups: GENIE_TYPE.groups.map(group => (group.id === 'plugins' ? { ...group, rows: [{ id: 'genie', label: 'Genie', detail: BUNDLED }] } : group)) }
  : GENIE_TYPE)

// The switches the person sets: the tool groups that are not locked, as `{ id: on }`.
export const abilitiesOf = type => Object.fromEntries((type?.groups ?? []).find(group => group.id === 'tools')?.rows.filter(row => typeof row.on === 'boolean').map(row => [row.id, row.on]) ?? [])

// A long folder, shortened in the middle so it fits on one line: ~/…/workspace/omni.
export function shortPath(path, keep = 2) {
  const parts = String(path).split('/')
  const head = parts[0] === '~' ? '~' : ''
  const tail = parts.slice(-keep).filter(Boolean)
  return parts.length - (head ? 1 : 0) > keep + 1 ? `${head}/…/${tail.join('/')}` : path
}

const Check = () => h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true }, h('path', { d: 'M3 8.5l3 3 7-7', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }))

// The host's rows (src/host/bot-types.js) are English: each is a key, or one of these with a value
// in it. A folder, a model's name or a skill has no key and stays as it is.
const HOST_ROWS = [
  [/^(.+) · you confirm it in Omni's first chat$/, ref => t('{ref} · you confirm it in Omni\'s first chat', { ref })],
  [/^(.+) \(DSH's default\)$/, preset => t('{preset} (DSH\'s default)', { preset })],
]
export function rowText(text) {
  if (typeof text !== 'string') return text
  for (const [pattern, of] of HOST_ROWS) {
    const match = pattern.exec(text)
    if (match) return of(match[1])
  }
  return t(text)
}

/** A Bot type's preloaded setup, group by group, with a switch where it is tunable. */
export function Capabilities({ type, abilities = {}, onToggle, disabled = false }) {
  if (!type) return h('p', { className: 'oai-muted oai-caps-wait' }, t('Reading what it starts with…'))
  return h('div', { className: 'oai-caps' }, type.groups.map(group => h('section', { key: group.id, className: 'oai-cap-group', 'aria-label': rowText(group.label) },
    h('h3', null, rowText(group.label)),
    group.rows.length === 0
      ? h('p', { className: 'oai-muted oai-cap-empty' }, group.empty ? rowText(group.empty) : t('None'))
      : h('ul', null, group.rows.map((row) => {
        const on = typeof row.on === 'boolean' ? abilities[row.id] ?? row.on : null
        return h('li', { key: row.id, className: `oai-cap${on === false ? ' oai-off' : ''}`, 'data-cap': row.id },
          h('span', { className: 'oai-cap-what' },
            h('strong', null, rowText(row.label)),
            row.detail ? h('small', row.path ? { title: row.detail } : null, row.path ? shortPath(row.detail) : rowText(row.detail)) : null,
            row.installed === false ? h('small', null, t('Installs when Omni powers on')) : null,
            row.tools ? h('code', null, row.tools.join(' · ')) : null),
          row.version ? h('span', { className: `oai-version${row.installed === false ? ' oai-pending' : ''}` }, `v${row.version}`) : null,
          row.installed === true ? h('span', { className: 'oai-tick', title: t('Installed') }, h(Check)) : null,
          row.locked ? h('span', { className: 'oai-core', title: t('What this Bot is for: always on') }, t('Always on'))
            : on !== null && onToggle ? h('button', { type: 'button', role: 'switch', className: 'oai-switch', 'aria-checked': on, 'aria-label': t('{label} for this Bot', { label: rowText(row.label) }), disabled, onClick: () => onToggle(row.id, !on) })
              : null)
      })))))
}

const CLOSED_EYES = '<g class="oai-closed" fill="none" stroke="#06121f" stroke-width="3" stroke-linecap="round"><path d="M33 37Q40 42 47 37"/><path d="M53 37Q60 42 67 37"/></g>'
const PORTRAIT_SVG = OCTOPUS_SVG.replace('</svg>', `${CLOSED_EYES}</svg>`)

/**
 * Omni's face in its box, by the box's phase: asleep while powered off, focused while it
 * wakes, installs and looks, curious when it waits for the person (found, none, pairing,
 * restart), delighted once linked, sad when the install failed.
 */
export function omniFaceOf(phase) {
  if (phase === 'asleep') return 'asleep'
  if (phase === 'failed') return 'sad'
  if (phase === 'linked') return 'delighted'
  if (['waking', 'installing', 'starting', 'looking'].includes(phase)) return 'focused'
  return 'curious'
}
// The clay face, or the vector octopus (its eyes closed while asleep) with CLAY_OMNI off.
const portraitOf = phase => (CLAY_OMNI ? omniFace(omniFaceOf(phase)) : PORTRAIT_SVG)

/**
 * Genie's face on its card, by its box's phase: asleep while powered off, focused while it
 * wakes and installs, delighted once on the team, curious when a restart waits, sad when
 * the install failed.
 */
export function genieExpressionOf(phase) {
  if (phase === 'asleep') return 'asleep'
  if (phase === 'failed') return 'sad'
  if (phase === 'ready') return 'delighted'
  if (['waking', 'installing', 'starting'].includes(phase)) return 'focused'
  return 'curious'
}
const GeniePet = ({ expression }) => h('div', { className: 'oai-genie-pet oai-clay oai-clay-genie', 'data-face': expression, style: { '--oai-face-at': faceAt(expression) } })
// Alex's mark uses the standard character SVG without custom art.
const AlexPet = ({ expression }) => h('div', { className: 'oai-alex-pet', 'data-face': expression, dangerouslySetInnerHTML: { __html: characterSvg('star', 'cyan', 118) } })

// The power symbol, on each card's box.
export const PowerIcon = ({ size = 18, stroke = 2.4 } = {}) => h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true },
  h('path', { d: 'M12 3v8', fill: 'none', stroke: 'currentColor', strokeWidth: stroke, strokeLinecap: 'round' }),
  h('path', { d: 'M6.4 6.6a8 8 0 1 0 11.2 0', fill: 'none', stroke: 'currentColor', strokeWidth: stroke, strokeLinecap: 'round' }))

const titleOf = (plugins, name) => rowText(plugins?.plugins?.find(row => row.name === name)?.title ?? 'Omni')

// The one status line inside the box, under Omni.
export function statusOf(phase, detail) {
  if (phase === 'asleep') return detail?.removed ? t('Powered off · not on your team') : t('Powered off')
  if (phase === 'installing') {
    const rows = detail?.plugins?.plugins ?? []
    const install = detail?.plugins?.install
    const at = Math.min(rows.length, (install?.done?.length ?? 0) + 1)
    return install?.current ? t('Installing {title} · {at} of {count}', { title: titleOf(detail.plugins, install.current), at, count: rows.length }) : t('Installing Omni…')
  }
  if (phase === 'found') {
    const count = (detail?.omnis ?? []).filter(omni => foundChoice(omni).action).length
    return count === 1 ? t('Found an Omni') : count > 1 ? t('Found {count} Omnis', { count }) : t('Found Omnis, none ready to connect')
  }
  if (phase === 'linked') return detail?.origin ? t('Connected to {origin}', { origin: detail.origin }) : t('Connected')
  if (phase === 'sandbox' && detail && 'job' in detail) {
    const version = detail.release?.version ?? detail.npm?.version
    if (detail.step === 'check') return t('Checking Omni {version}…', { version })
    if (detail.step === 'download') return t('Downloading Omni {version} from GitHub…', { version })
    if (detail.step === 'build') return t('Building Omni {version}…', { version })
    if (detail.step === 'install') return detail.source === 'npm' ? t('Installing Omni {version} from npm…', { version }) : t('Installing Omni {version}…', { version })
    if (detail.step === 'connect') return t('Connecting to your Omni…')
    return t('Setting up your Omni…')
  }
  return {
    waking: t('Waking up…'),
    starting: t('Starting Omni in this DSH…'),
    looking: t('Looking for a connection…'),
    none: t('Where should Omni live?'),
    pairing: t('Approve this device on your phone'),
    sandbox: detail?.step === 'download-bun' ? t('Downloading Bun for Omni…') : t('Setting up your Omni…'),
    restart: t('Installed · restart DSH to start it'),
    failed: t('Could not install Omni'),
  }[phase] ?? ''
}

// Genie's status line, inside its box.
export function genieStatusOf(phase, detail) {
  if (phase === 'asleep') return detail?.removed ? t('Powered off · not on your team') : t('Powered off')
  return {
    waking: t('Waking up…'),
    installing: t('Installing Genie…'),
    starting: t('Starting Genie in this DSH…'),
    ready: t('Ready for a wish'),
    restart: t('Installed · restart DSH to start it'),
    failed: t('Could not install Genie'),
  }[phase] ?? ''
}
// Alex's status line, inside its box.
export function alexStatusOf(phase, detail) {
  if (phase === 'asleep') return detail?.removed ? t('Powered off · not on your team') : t('Powered off')
  return {
    waking: t('Waking up…'),
    installing: t('Installing Alex…'),
    starting: t('Starting Alex in this DSH…'),
    ready: t('On your team'),
    restart: t('Installed · restart DSH to start it'),
    failed: t('Could not install Alex'),
  }[phase] ?? ''
}
// Genie's lights: power, its plugin, and the Genie Bot on the team (Alex's are the same).
export function genieLightsOf(phase) {
  return [
    ['power', phase === 'asleep' ? 'off' : 'on'],
    ['plugins', phase === 'ready' ? 'on' : ['installing', 'starting'].includes(phase) ? 'busy' : phase === 'failed' || phase === 'restart' ? 'warn' : 'off'],
    ['team', phase === 'ready' ? 'on' : 'off'],
  ]
}

// The box's three lights: power, its plugins, its connection. Waking lights them one by one;
// then each shows what is true: on, working (a blink), or off.
export function lightsOf(phase) {
  const ready = ['looking', 'found', 'none', 'pairing', 'linked', 'sandbox'].includes(phase)
  return [
    ['power', phase === 'asleep' ? 'off' : 'on'],
    ['plugins', ready ? 'on' : ['installing', 'starting'].includes(phase) ? 'busy' : phase === 'failed' || phase === 'restart' ? 'warn' : 'off'],
    ['link', phase === 'linked' ? 'on' : ['looking', 'pairing', 'sandbox'].includes(phase) ? 'busy' : phase === 'found' ? 'warn' : 'off'],
  ]
}

function InstallProgress({ plugins }) {
  const install = plugins?.install
  const done = new Set(install?.done ?? [])
  return h('ol', { className: 'oai-install', 'aria-label': t('The Omni plugins') }, (plugins?.plugins ?? []).map((row) => {
    const state = done.has(row.name) || (row.installed && row.enabled !== false) ? 'done' : install?.current === row.name ? 'now' : 'next'
    return h('li', { key: row.name, className: `oai-install-${state}` },
      h('span', { className: 'oai-install-dot', 'aria-hidden': true }, state === 'done' ? h(Check) : null),
      t(row.title.replace(/^Omni /, '')))
  }))
}

function Pairing({ pairing, onCancel }) {
  return h('div', { className: 'oai-pairing', 'aria-live': 'polite' },
    h('code', { className: 'oai-pair-code' }, pairing.code),
    h('div', { className: 'oai-row' },
      pairing.waLink ? h('a', { className: 'oai-pill oai-pill-primary', href: pairing.waLink, target: '_blank', rel: 'noreferrer' }, t('Open WhatsApp')) : null,
      pairing.approveUrl ? h('a', { className: `oai-pill${pairing.waLink ? '' : ' oai-pill-primary'}`, href: pairing.approveUrl, target: '_blank', rel: 'noreferrer' }, t('Approve')) : null,
      h('button', { type: 'button', className: 'oai-pill', onClick: onCancel }, t('Cancel'))),
    pairing.waLink ? null : h('small', { className: 'oai-pair-hint' }, ...around(t('No WhatsApp on that Omni? Run {command} on its server.'), 'command', h('code', null, `omni approve ${pairing.code}`))))
}

// The command that makes an Omni nobody owns yet the operator's and prints a one-time
// link that connects this app (`omni connect` in Omni's CLI, which holds its primary key).
export const connectCommand = url => `omni connect --url ${url}`

// An Omni nobody owns yet: this app does not claim it (the claim token stays on Omni's own
// page). Its owner makes it theirs on the server, or opens the claim link from its log;
// the link `omni connect` prints connects here with no second sign-in.
function Unowned({ url, claimUrl, busy, onRemote, onBack }) {
  const [copied, setCopied] = useState(false)
  const command = connectCommand(url)
  let host = url
  try { host = new URL(url).host } catch { /* shown as typed */ }
  return h('div', { className: 'oai-remote oai-unowned' },
    h('strong', null, t('{host} has no owner yet', { host })),
    h('small', null, t('Make it yours on its server, then paste the link it prints below:')),
    h('div', { className: 'oai-cmd' },
      h('code', null, command),
      h('button', { type: 'button', className: 'oai-copy', onClick: () => navigator.clipboard?.writeText(command).then(() => setCopied(true), () => {}) }, copied ? t('Copied') : t('Copy'))),
    claimUrl
      ? h('small', null, ...around(t('Or {link}, click Claim this Omni, then connect its address again.'), 'link', h('a', { className: 'oai-link', href: claimUrl, target: '_blank', rel: 'noreferrer' }, t('open its claim page'))))
      : h('small', null, t('Or open the claim link from its server log in your browser, then connect its address again.')),
    h(Remote, { busy, onRemote, onBack, label: t('The link it printed') }))
}

const ICONS = {
  // A laptop: an Omni already on this computer.
  here: 'M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5V15H4zM2 17h20l-1 2H3z',
  // A box with a spark: a new Omni of its own, set apart on this computer.
  sandbox: 'M12 2l1.6 3.4L17 7l-3.4 1.6L12 12l-1.6-3.4L7 7l3.4-1.6zM4 13h16v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z',
  // A globe: an Omni somewhere else.
  remote: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20m0 2c1.1 1.4 2 3.8 2.2 7H9.8c.2-3.2 1.1-5.6 2.2-7M4.1 13h3.7c.1 2.4.7 4.6 1.6 6.1A8 8 0 0 1 4.1 13m12.1 0h3.7a8 8 0 0 1-5.3 6.1c.9-1.5 1.5-3.7 1.6-6.1M4.1 11a8 8 0 0 1 5.3-6.1C8.5 6.4 7.9 8.6 7.8 11zm12.1 0c-.1-2.4-.7-4.6-1.6-6.1a8 8 0 0 1 5.3 6.1zM9.8 13h4.4c-.2 3.2-1.1 5.6-2.2 7-1.1-1.4-2-3.8-2.2-7',
}
const Icon = ({ name }) => h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { d: ICONS[name], fill: 'currentColor' }))

/**
 * Where Omni comes from, as choices, the first time and every time nothing is linked yet:
 * each Omni found here or saved in the Omni CLI (use or connect it), a new Omni of its own on
 * this computer, or one somewhere else (only that one asks for an address). Found Omnis that
 * cannot be used yet stay listed, with why.
 */
export function destinyOf(omnis = [], { where = WORKSPACE, newOmni = true } = {}) {
  const place = placeOf(where)
  const rows = omnis.map(omni => ({ omni, choice: foundChoice(omni, { where }) }))
  const tiles = rows.filter(row => row.choice.action).map(({ omni, choice }) => ({
    id: omni.id, icon: omni.local ? 'here' : 'remote', omni,
    title: choice.action === 'use' ? t('Use {omni}', { omni: titleIn(omni, choice) }) : t('Connect {omni}', { omni: titleIn(omni, choice) }),
    sub: choice.sub || (omni.local ? place.already : t('Saved in your Omni CLI')),
  }))
  if (newOmni && !rows.some(row => row.omni.source === 'sandbox' && row.omni.reachable !== false)) {
    tiles.push({ id: 'local', icon: 'sandbox', title: place.run, sub: place.on })
  }
  tiles.push({ id: 'remote', icon: 'remote', title: t('An Omni somewhere else'), sub: t('On a server, or the link Omni sent you') })
  return { tiles, waiting: rows.filter(row => !row.choice.action).map(row => row.choice) }
}

function Destiny({ omnis, machine, busy, onUse, onLocal, onRemote }) {
  const [remote, setRemote] = useState(false)
  if (remote) return h(Remote, { busy, onRemote, onBack: () => setRemote(false) })
  // Without a way to set one up (Alex's own instance bundles its Omni), no new Omni is offered.
  const { tiles, waiting } = destinyOf(omnis, { where: whereOf({ machine }), newOmni: typeof onLocal === 'function' })
  const pick = tile => (tile.id === 'remote' ? setRemote(true) : tile.id === 'local' ? onLocal() : onUse(tile.omni))
  return h('div', { className: 'oai-destiny-box' },
    h('div', { className: 'oai-destiny', role: 'group', 'aria-label': t('Where your Omni is') }, tiles.map(tile => h('button', {
      key: tile.id, type: 'button', className: `oai-destiny-tile oai-destiny-${tile.icon}`, disabled: busy !== null, onClick: () => pick(tile),
    },
    h('span', { className: 'oai-destiny-icon' }, h(Icon, { name: tile.icon })),
    h('strong', null, busy === tile.id ? t('Connecting…') : tile.title),
    h('small', null, tile.sub)))),
    waiting.length > 0 ? h('ul', { className: 'oai-destiny-waiting' }, waiting.map(row => h('li', { key: row.id }, h('strong', null, row.title), ` · ${row.note}`))) : null)
}

// An Omni somewhere else: its address, or the link it sent its owner.
function Remote({ busy, onRemote, onBack, label = t('Where is your Omni?') }) {
  const [text, setText] = useState('')
  const wanted = readRemote(text)
  const submit = (event) => {
    event.preventDefault()
    if (wanted !== null && wanted.kind !== 'bad-link') onRemote(wanted)
  }
  return h('form', { className: 'oai-remote', onSubmit: submit },
    h('label', { htmlFor: 'oai-remote-url' }, label),
    h('div', { className: 'oai-remote-row' },
      h('input', { id: 'oai-remote-url', type: 'text', inputMode: 'url', autoComplete: 'off', spellCheck: false, autoFocus: true, value: text, placeholder: 'omni.example.com', onChange: event => setText(event.target.value) }),
      h('button', { type: 'submit', className: 'oai-pill oai-pill-primary', disabled: busy !== null || wanted === null || wanted.kind === 'bad-link' }, busy === 'remote' ? t('Connecting…') : t('Connect'))),
    h('small', null, wanted?.kind === 'bad-link' ? t('That link is cut short. Copy the whole link Omni sent you.') : wanted?.kind === 'claim' ? t('Its claim link: Omni opens it in your browser to make it yours.') : t('Its address, or paste the link Omni sent you on WhatsApp.')),
    h('button', { type: 'button', className: 'oai-textlink', onClick: onBack }, t('Back to the choices')))
}

const installStepLabel = step => ({
  check: t('Check'), download: t('Download'), build: t('Build'), install: t('Install'), connect: t('Connect'),
})[step]

function installReason({ reason, release, npm }) {
  if (reason === 'behind' && release?.version) return t('npm\'s newest Omni is {npm}, older than Omni {version}, which this Automagik installs.', { npm: npm.latest ?? npm.version, version: release.version })
  if (reason === 'unpublished') return t('Omni {version} is not on npm (the newest there is {npm}).', { version: npm.version, npm: npm.latest ?? t('unknown') })
  if (reason === 'no-systemd') return t('Omni\'s npm installer needs systemd, and this computer has none.')
  if (reason === 'npm-failed') return Number.isInteger(npm.exitCode)
    ? t('Installing Omni from npm failed (exit code {code}).', { code: npm.exitCode })
    : t('Installing Omni from npm failed.')
  return null
}

function installSource({ source, fellBack, release }) {
  if (!release) return source === 'lane' ? t('Installing Omni from its signed release on GitHub.') : t('Installing Omni from GitHub instead.')
  const { version } = release
  if (fellBack) return t('npm could not install it either. Installing Omni {version} from GitHub instead.', { version })
  if (source === 'lane') return t('Installing Omni {version} from its signed release on GitHub.', { version })
  return source === 'npm' ? t('Installing Omni {version} from npm.', { version }) : t('Installing Omni {version} from GitHub instead.', { version })
}

// Why the job installs as it always did, when Omni's signed release lane could not say.
function installNotice({ notice }) {
  if (notice === 'lane-unreachable') return t('Omni\'s signed release lane did not answer, so Omni installs as before.')
  if (notice === 'lane-unlisted') return t('Omni\'s signed release lane does not list this version, so Omni installs as before.')
  return null
}

const installLogLabel = source => source === 'npm' || source === 'lane' ? t('What Omni\'s installer printed') : t('What the GitHub install printed')

// What the box shows under the status line: one thing at a time, in the same place.
function Inside({ phase, detail, power, live }) {
  const channels = live?.configured ? live.channels ?? [] : []
  if (phase === 'installing') return h(InstallProgress, { plugins: detail?.plugins })
  if (phase === 'pairing') return h(Pairing, { pairing: detail.pairing, onCancel: power.cancelPairing })
  // The host's install job: why npm could not, where it installs from, and its steps. The box
  // has no room for its log as well: the log shows if it fails.
  if (phase === 'sandbox' && detail && 'job' in detail) {
    const reason = installReason(detail)
    const notice = installNotice(detail)
    const steps = [...detail.steps, { id: 'connect', state: detail.step === 'connect' ? 'now' : 'next' }]
    return h('div', null,
      reason ? h('p', { className: 'oai-inside-note oai-bad' }, reason) : null,
      notice ? h('p', { className: 'oai-inside-note' }, notice) : null,
      h('p', { className: 'oai-inside-note' }, detail.phase === 'running' && detail.cancelRequested ? t('Stopping after this step…') : installSource(detail)),
      h('ol', { className: 'oai-install', 'aria-label': t('The install steps') }, steps.filter(({ state }) => state !== 'skipped').map(({ id, state }) => {
        const style = state === 'done' || state === 'now' ? state : 'next'
        return h('li', { key: id, className: `oai-install-${style}` },
          h('span', { className: 'oai-install-dot', 'aria-hidden': true }, style === 'done' ? h(Check) : null),
          installStepLabel(id))
      })))
  }
  if (phase === 'sandbox') return h(InstallLog, { text: detail?.log ?? '', label: t('What Omni\'s installer printed') })
  if (phase === 'failed' && detail?.github) {
    const { github, message, next, log } = detail
    const reason = installReason(github)
    const stopped = github.steps.find(({ state }) => state === 'failed')
    const advice = {
      retry: t('Power Omni on to try again.'),
      update: t('Update Automagik, then power Omni on again.'),
      'other-omni': t('Use an Omni on another computer.'),
    }[next]
    const stoppedAt = stopped ? t('It stopped at the {step} step.', { step: installStepLabel(stopped.id) }) : null
    // The box's inside is one small screen, too small for a log and the host's words together.
    // The host's words say what went wrong; without them, the log does, with one note under it
    // as the terminal's own failure draws it.
    if (!github.error && log) {
      const words = [stoppedAt, message, advice].filter(Boolean).join(' ')
      return h('div', null,
        h(InstallLog, { text: log, label: installLogLabel(github.source) }),
        h('p', { className: 'oai-inside-note oai-bad', title: [reason, words].filter(Boolean).join(' ') }, words))
    }
    return h('div', null,
      reason ? h('p', { className: 'oai-inside-note oai-bad' }, reason) : null,
      h('p', { className: 'oai-inside-note oai-bad', title: message }, [stoppedAt, message].filter(Boolean).join(' ')),
      advice ? h('p', { className: 'oai-inside-note' }, advice) : null)
  }
  if (phase === 'failed' && detail?.log) return h('div', null, h(InstallLog, { text: detail.log, label: t('What Omni\'s installer printed') }), h('p', { className: 'oai-inside-note oai-bad', title: detail.message }, t('What went wrong is above. Power Omni on to try again.')))
  if ((phase === 'none' || phase === 'found') && power.unowned) return h(Unowned, { ...power.unowned, busy: power.busy, onRemote: power.remote, onBack: power.forgetUnowned })
  if (phase === 'none' || phase === 'found') return h(Destiny, { omnis: detail?.omnis ?? [], machine: power.machine, busy: power.busy, onUse: power.use, onLocal: power.local, onRemote: power.remote })
  // Once connected, its real channels, as they will sit in the menu.
  if (phase === 'linked' && channels.length > 0) {
    return h('div', { className: 'oai-menu' },
      h('span', { className: 'oai-menu-label' }, t('In your menu')),
      h('ul', { className: 'oai-menu-preview' }, channels.slice(0, 3).map(channel => h('li', { key: channel.id }, h('span', { className: `oai-dot ${channel.status === 'connected' ? 'ok' : 'warn'}` }), `${channelLabel(channel)} · ${channel.name}`))))
  }
  if (phase === 'restart') return h('p', { className: 'oai-inside-note' }, t('Restart DSH, then power Omni on again.'))
  if (phase === 'failed') return h('p', { className: 'oai-inside-note oai-bad', title: detail?.message }, detail?.message ?? t('Add the Omni plugins on DSH\'s Plugins page.'))
  return null
}

// Whether a box's power button is held: while its plugins install or start, and, for Genie and
// Alex, once on the team, since their plugins made their Bots and they stay.
export const powerLocked = (kind, phase) => phase === 'installing' || phase === 'starting' || (kind !== 'omni' && phase === 'ready')

/**
 * Powering a box off, from its button or a Bot's settings: its run stops, a sign-in waiting
 * on the phone is cancelled and Omni's installer gets Ctrl-C, and the box sleeps, not on the team.
 * Nothing more: a linked Omni stays linked and no Bot is removed (only the team step's Continue,
 * team-save, leaves Omni out of the team).
 */
export function powerOff(kind, { phase, detail } = powerOf(kind), omniUi = callOmniUi, omniAi = call) {
  const signal = powerSignal(kind)
  stopPower(kind)
  if (kind === 'omni' && phase === 'pairing') void omniUi('omni-pair-cancel').catch(() => {})
  if (kind === 'omni' && phase === 'sandbox' && detail?.terminal) void omniUi('omni-terminal-write', { terminal: detail.terminal, data: '\x03' }).catch(() => {})
  if (kind === 'omni') {
    const job = phase === 'failed' ? detail?.github : detail
    if (job?.job && (job.step === 'connect' || job.phase === 'done' || job.phase === 'failed')) {
      void claimJob(omniAi, job.job, signal).catch(error => showStoppedJobError(error, signal))
    } else if (phase === 'sandbox' && job?.job) {
      void cancelJob(omniAi, job.job, signal).catch(error => showStoppedJobError(error, signal))
    }
  }
  showPower(kind, 'asleep', { removed: true })
}

/**
 * The machine: one box of a fixed size, Omni inside it, a switch on its corner and three
 * lights. Asleep it is a powered-down screen; everything after happens inside, in place.
 */
export function Machine({ kind = 'omni', phase, detail, power, live, onPower, children }) {
  const awake = phase !== 'asleep'
  const omni = kind === 'omni'
  const alex = kind === 'alex'
  const title = omni ? 'Omni' : alex ? 'Alex' : 'Genie'
  const locked = powerLocked(kind, phase)
  // An Omni being set up can still be stopped (its installer gets Ctrl-C).
  return h('div', { className: `oai-box oai-box-${kind} oai-is-${phase}`, 'data-phase': phase },
    h('div', { className: 'oai-box-top' },
      h('span', { className: 'oai-lights', 'aria-hidden': true }, (omni ? lightsOf(phase) : genieLightsOf(phase)).map(([id, state]) => h('i', { key: id, className: `oai-light oai-light-${state}`, title: t(id) }))),
      h('button', { type: 'button', className: `oai-power${awake ? ' on' : ''}`, 'aria-pressed': awake, 'aria-label': awake ? t('Power {name} off', { name: title }) : t('Power {name} on', { name: title }), onClick: onPower, disabled: locked }, h(PowerIcon))),
    h('div', { className: 'oai-screen', 'aria-hidden': 'true' },
      phase === 'looking' ? h('div', { className: 'oai-scan' }, h('i'), h('i'), h('i')) : null,
      phase === 'asleep' ? h('div', { className: 'oai-zzz' }, h('i', null, 'z'), h('i', null, 'z'), h('i', null, 'z')) : null,
      children),
    h('p', { className: `oai-status${['waking', 'installing', 'starting', 'looking', 'sandbox'].includes(phase) ? ' oai-working' : ''}`, role: 'status', 'aria-live': 'polite' }, omni ? statusOf(phase, detail) : alex ? alexStatusOf(phase, detail) : genieStatusOf(phase, detail)),
    h('div', { className: 'oai-inside' },
      omni ? h(Inside, { phase, detail, power, live }) : alex ? h(AlexInside, { phase, detail }) : h(GenieInside, { phase, detail }),
      omni && power?.problem ? h('p', { className: 'oai-inside-note oai-bad', role: 'alert' }, power.problem) : null))
}

// Under Genie's status line: what its install is doing, as it prints it, and what to do when
// it could not start. The log stays on screen after a failure.
export const genieLogOf = (phase, detail) => (['installing', 'starting', 'restart', 'failed'].includes(phase) ? detail?.genie?.install?.log || null : null)
function GenieInside({ phase, detail }) {
  // A command line the instance bundled is there already: nothing to install by hand.
  if (phase === 'ready' && detail?.genie?.skills === false && detail.genie.cli && detail.genie.cliBundled !== true) return h(GenieSkillsOffer, { line: detail.genie.cli })
  const log = genieLogOf(phase, detail)
  const terminal = log === null ? null : h(InstallLog, { text: log, label: t('What the Genie install printed') })
  if (phase === 'restart') return h('div', null, terminal, h('p', { className: 'oai-inside-note' }, t('Restart DSH, then power Genie on again.')))
  if (phase === 'failed') return h('div', null, terminal, h('p', { className: 'oai-inside-note oai-bad', title: detail?.message }, terminal === null ? detail?.message ?? t('Add @automagik/genie-dsh on DSH\'s Plugins page.') : t('What went wrong is above. Power Genie on to try again.')))
  return terminal
}

// Under Alex's status line: what to do when it could not start.
function AlexInside({ phase, detail }) {
  if (phase === 'restart') return h('p', { className: 'oai-inside-note' }, t('Restart DSH, then power Alex on again.'))
  if (phase === 'failed') return h('p', { className: 'oai-inside-note oai-bad', title: detail?.message }, detail?.message ?? t('Add @automagik/alex-harness-dsh on DSH\'s Plugins page.'))
  return null
}

// Genie is on the team, but its skills (/wish and the rest) come with its command line: the
// one line that installs it, to run once in a terminal.
function GenieSkillsOffer({ line }) {
  const [copied, setCopied] = useState(false)
  const copy = () => { void navigator.clipboard?.writeText(line).then(() => setCopied(true), () => {}) }
  return h('div', { className: 'oai-genie-skills' },
    h('p', { className: 'oai-inside-note' }, t('Genie is ready for wishes. For its skills too, like /wish, install its command line once, in a terminal:')),
    h('div', { className: 'oai-cli-line' },
      h('code', null, line),
      h('button', { type: 'button', className: 'oai-copy', onClick: copy }, copied ? t('Copied') : t('Copy'))))
}

// What a Bot type starts with, behind one disclosure, closed until asked.
const StartsWith = props => h('details', { className: 'oai-starts' }, h('summary', null, t('What it starts with')), h(Capabilities, props))

// Omni's card: the machine, its name and one sentence. The rest waits behind the disclosure.
export function OmniCard({ power, onPower, type, abilities, onToggle, live }) {
  const { phase, detail } = power
  const awake = phase !== 'asleep'
  return h('article', { className: `oai-fighter oai-omni${awake ? ' oai-chosen' : ''}`, 'data-phase': phase },
    h(Machine, { phase, detail, power, live, onPower },
      h('div', { className: 'oai-octo-wrap', dangerouslySetInnerHTML: { __html: portraitOf(phase) } })),
    h('header', null,
      h(ProductLockup, { product: 'omni' }),
      awake && phase !== 'failed'
        ? h('span', { className: 'oai-team-line' }, h('span', { className: 'oai-on-team' }, h(Check), t('On your team')), h('button', { type: 'button', className: 'oai-remove', onClick: onPower, disabled: phase === 'installing' || phase === 'starting' }, t('Remove')))
        : null),
    h('p', { className: 'oai-about' }, t('Every chat on every channel, answered by your team.')),
    h(StartsWith, { type, abilities, onToggle, disabled: !awake }))
}

// Genie's card: its box, its name, the wish it grants. Joined once its Bot is on the team.
export function GenieCard({ power, host = null }) {
  const { phase, detail } = power
  const joined = phase === 'ready' || phase === 'restart'
  return h('article', { className: `oai-fighter oai-genie${joined ? ' oai-chosen' : ''}`, 'data-phase': phase },
    h(Machine, { kind: 'genie', phase, detail, onPower: power.toggle },
      h('div', { className: 'oai-genie-wrap' }, h(GeniePet, { expression: genieExpressionOf(phase) }))),
    h('header', null,
      h(ProductLockup, { product: 'genie' }),
      joined ? h('span', { className: 'oai-team-line' }, h('span', { className: 'oai-on-team' }, h(Check), t('On your team'))) : null),
    h('p', { className: 'oai-about oai-wish' },
      h('img', { className: 'oai-wish-lamp', src: LAMP, alt: '', draggable: false }),
      t('Give it a wish, get one delivery.')),
    h(StartsWith, { type: genieTypeOf(host) }))
}

// Alex's card: its box, its name, what it is. Joined once its Bot is on the team.
export function AlexCard({ power, host = null }) {
  const { phase, detail } = power
  const joined = phase === 'ready' || phase === 'restart'
  return h('article', { className: `oai-fighter oai-alex${joined ? ' oai-chosen' : ''}`, 'data-phase': phase },
    h(Machine, { kind: 'alex', phase, detail, onPower: power.toggle },
      h('div', { className: 'oai-alex-wrap' }, h(AlexPet, { expression: genieExpressionOf(phase) }))),
    h('header', null,
      h('h2', null, 'Alex'),
      joined ? h('span', { className: 'oai-team-line' }, h('span', { className: 'oai-on-team' }, h(Check), t('On your team'))) : null),
    h('p', { className: 'oai-about' }, t('Alex itself, working inside DSH.')),
    h(StartsWith, { type: alexTypeOf(host) }))
}

// Genie's power button: on installs and starts it; off, before it joined, leaves it out.
const useGeniePower = () => useBotPower('genie', geniePowerOn)
// Alex's, the same way.
const useAlexPower = () => useBotPower('alex', alexPowerOn)
function useBotPower(kind, powerOnOf) {
  // The phase lives in the power store (power-store.js): an install keeps running, and shows,
  // after this card closes, and a Bot's settings card reads the same one.
  const { phase, detail } = usePowerState(kind)
  // The Bot may already be on the team (installed before a restart or an update, or made by
  // its plugin in Alex's own instance): its card says so from the start, rather than asleep.
  useEffect(() => {
    let alive = true
    call(`${kind}-plugin`).then((reply) => {
      if (alive && reply?.ready && !WORKING.has(powerOf(kind).phase)) showPower(kind, 'ready', { bot: reply.bot })
    }, () => {})
    return () => { alive = false }
  }, [])
  const on = () => { runPower(kind, powerOnOf) }
  const off = () => powerOff(kind)
  return { phase, detail, toggle: () => (phase === 'asleep' ? on() : off()) }
}

// The power button's state, and the connecting a found Omni or a typed address does.
function usePower() {
  // Omni's phase lives in the power store, as Genie's does (useBotPower).
  const { phase, detail } = usePowerState('omni')
  const [busy, setBusy] = useState(null)
  const [problem, setProblem] = useState(null)
  // An Omni nobody owns yet, { url, claimUrl? }: how to make it yours comes first.
  const [unowned, setUnowned] = useState(null)
  const back = useRef(null)

  const show = (next, value = null) => showPower('omni', next, value)
  const on = () => {
    setProblem(null)
    runPower('omni', powerOn)
  }
  // Off is Remove: Omni sleeps again and does not join the team.
  const off = () => {
    setProblem(null)
    setBusy(null)
    powerOff('omni')
  }

  // Each connect answers `paired`, `pairing` (approve it on the phone) or a message.
  const connect = async (row, endpoint, payload) => {
    setBusy(row)
    setProblem(null)
    try {
      const reply = await callOmniUi(endpoint, payload)
      if (powerSignal('omni')?.aborted) return
      if (reply.status === 'paired' || reply.pairing) setUnowned(null)
      if (reply.status === 'paired') show('linked', { origin: reply.origin ?? null })
      else if (reply.pairing) {
        back.current = { phase, detail }
        show('pairing', { pairing: reply.pairing })
      } else setProblem(reply.message ?? t('That Omni cannot approve this app from here. Connect Omni, next, can use its API key.'))
    } catch (error) {
      if (endpoint === 'omni-pair-start' && isUnowned(error.message)) setUnowned(current => ({ url: payload.url, claimUrl: current?.claimUrl ?? null }))
      else setProblem(error.message)
    } finally {
      setBusy(null)
    }
  }

  // A sign-in waits for the person's phone.
  useEffect(() => {
    if (phase !== 'pairing') return undefined
    let timer = 0
    let alive = true
    const tick = async () => {
      try {
        const reply = await callOmniUi('omni-pair-poll')
        if (!alive) return
        if (reply.status === 'paired') return show('linked', { origin: reply.origin ?? null })
        if (reply.status !== 'pending') {
          setProblem(reply.status === 'denied' ? t('The sign-in was denied.') : t('The code expired. Try again for a new one.'))
          return show(back.current?.phase ?? 'none', back.current?.detail ?? null)
        }
      } catch (error) {
        if (alive) setProblem(error.message)
      }
      if (alive) timer = setTimeout(tick, detail?.pairing?.pollIntervalMs ?? 2000)
    }
    timer = setTimeout(tick, detail?.pairing?.pollIntervalMs ?? 2000)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [phase])

  return {
    phase, detail, busy, problem, unowned,
    forgetUnowned: () => setUnowned(null),
    toggle: () => (phase === 'asleep' ? on() : off()),
    use: omni => connect(omni.id, 'omni-discover-use', { id: omni.id }),
    sandbox: () => {
      setProblem(null)
      back.current = { phase, detail }
      runPower('omni', args => sandboxInstall({
        ...args,
        check: async version => {
          try {
            return await call('omni-server-check', { version, fallback: true })
          } catch (error) {
            if (error.code !== 'omni-ai/invalid' || args.signal.aborted) throw error
            return call('omni-server-check', { version })
          }
        },
      }))
    },
    remote: wanted => (wanted.kind === 'bad-link'
      ? setProblem(t('That is not a link your Omni sends. It looks like https://your-omni/api/login/app?grant=…'))
      : wanted.kind === 'claim'
        ? (setProblem(null), setUnowned({ url: wanted.url, claimUrl: wanted.claimUrl }), window.open(wanted.claimUrl, '_blank', 'noreferrer'))
      : wanted.kind === 'grant' ? connect('remote', 'omni-connect-grant', { url: wanted.url, grant: wanted.grant }) : connect('remote', 'omni-pair-start', { url: wanted.url })),
    cancelPairing: () => {
      void callOmniUi('omni-pair-cancel').catch(() => {})
      show(back.current?.phase ?? 'none', back.current?.detail ?? null)
    },
  }
}

// The product the desktop app was opened for (state.preload: 'omni', 'genie', 'alex' or null,
// from AUTOMAGIK_PRELOAD): its card comes first and starts chosen, Omni's by powering on through
// its box as a press would. The other cards stay there to add, then or later. Alex's card is
// shown only in Alex's own instance, which always opens for Alex (preload 'alex'), and
// comes first there.
const preloadList = (preload, preloads) => (Array.isArray(preloads) && preloads.length > 0 ? preloads : preload ? [preload] : [])

export function teamOrder(preload, preloads) {
  const list = preloadList(preload, preloads)
  if (list.includes('alex')) return ['alex', 'omni', 'genie']
  return list[0] === 'genie' ? ['genie', 'omni'] : ['omni', 'genie']
}
export const cardsOf = (preload, preloads) => teamOrder(preload, preloads)
export const preselected = (preload, preloads) => {
  const list = preloadList(preload, preloads)
  return { omni: list.includes('omni'), genie: list.includes('genie'), ...(list.includes('alex') ? { alex: true } : {}) }
}
// Whether a Bot card powers on by itself now: preloaded, still asleep, and never switched off here.
export const powersOnByItself = (preload, phase, detail, started, kind = 'omni', preloads) =>
  preselected(preload, preloads)[kind] === true && !started && phase === 'asleep' && detail?.removed !== true

// Who joins, in words, for the button.
export function joinedLabel({ omni, genie, alex = false }, name) {
  const who = [omni && 'Omni', genie && 'Genie', alex && 'Alex'].filter(Boolean)
  return who.length === 0 ? t('Continue with just {name}', { name }) : t('Continue with {who}', { who: who.join(t(' and ')) })
}

// The speech bubble, by Omni's phase.
const speechOf = (phase, name, origin) => ({
  asleep: t('{name} here! Omni is asleep. Click its power button to bring it along.', { name }),
  waking: t('Omni is waking up…'),
  installing: t('Bringing Omni into this DSH. One moment.'),
  starting: t('Omni is starting up…'),
  looking: t('Omni is looking for a connection…'),
  found: t('Omni found where your channels live!'),
  none: t('No Omni here yet. Tell Omni where yours lives.'),
  pairing: t('Approve this device, and Omni connects.'),
  sandbox: t('Omni is moving in. This takes a few minutes the first time.'),
  linked: origin ? t('Omni is connected to {origin}!', { origin }) : t('Omni is connected!'),
  restart: t('Omni is installed. Restart DSH to wake it.'),
  failed: t('Omni could not be installed here.'),
})[phase]
const alexSpeechOf = phase => ({
  waking: t('Alex is waking up…'),
  installing: t('Bringing Alex into this DSH. One moment.'),
  starting: t('Alex is starting up…'),
  ready: t('Alex is on your team.'),
  restart: t('Alex is installed. Restart DSH to wake it.'),
  failed: t('Alex could not be installed here.'),
})[phase]
const genieSpeechOf = phase => ({
  waking: t('Genie is waking up…'),
  installing: t('Bringing Genie into this DSH. One moment.'),
  starting: t('Genie is starting up…'),
  ready: t('Genie is on your team. Give it a wish once you are in!'),
  restart: t('Genie is installed. Restart DSH to wake it.'),
  failed: t('Genie could not be installed here.'),
})[phase]

// The step's opening: who leads, and the rule for code work. A Bot with Computer is one
// whose sidebar row and profile wear that pill (bots-dsh capability-pills.js).
export const TeamLede = ({ name }) => h('p', { className: 'oai-lede' },
  t('{name} leads. Who comes along?', { name }), h('br'),
  h('span', { className: 'oai-lede-rule' }, t('Code work goes to a Bot with Computer.')))

// Opened on purpose (DSH's `explicit`), the step is a place to power Bots on: Continue only
// closes it. It saves no team, so it never puts the companion's name back on the Main Bot
// (companion.js applyCompanion) nor skips Connect Omni.
export const explicitOf = props => props?.explicit === true

export function TeamStep(props) {
  const explicit = explicitOf(props)
  const state = useGate(explicit ? { ...props, explicit: true } : props)
  const finish = useFinish(props)
  const [glitching, glitch] = useGlitch()
  const power = usePower()
  const geniePower = useGeniePower()
  const alexPower = useAlexPower()
  // The speech follows whichever box was pressed last.
  const [lastPressed, setLastPressed] = useState('omni')
  const [omniType, setOmniType] = useState(null)
  const [abilities, setAbilities] = useState({})
  const [live, setLive] = useState(undefined)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState(null)
  const autoPowered = useRef(false)
  const genieAutoPowered = useRef(false)
  const alexAutoPowered = useRef(false)

  const { phase } = power
  // Read again once Omni is awake, when what it brings may have just been installed.
  const awakeNow = phase === 'looking' || phase === 'linked'
  useEffect(() => { call('bot-type', { type: 'omni' }).then(setOmniType, () => {}) }, [awakeNow])
  useEffect(() => { callOmniUi('omni-overview', {}).then(setLive, () => setLive(null)) }, [])
  useEffect(() => {
    if (phase !== 'linked') return
    callOmniUi('omni-overview', {}).then(setLive, () => setLive(null))
    glitch()
  }, [phase, glitch])
  useEffect(() => { if (state) glitch() }, [state, glitch])
  useEffect(() => {
    if (!state) return
    if (!explicit && powersOnByItself(state.preload, power.phase, power.detail, autoPowered.current, 'omni', state.preloads)) {
      autoPowered.current = true
      power.toggle()
    } else if (!autoPowered.current) {
      void call('omni-plugins').then(status => resumeServer(status)).catch(() => {})
    }
  }, [state, explicit])
  useEffect(() => {
    if (explicit || !state) return
    if (!powersOnByItself(
      state.preload, geniePower.phase, geniePower.detail, genieAutoPowered.current, 'genie', state.preloads,
    )) return
    genieAutoPowered.current = true
    setLastPressed('genie')
    geniePower.toggle()
  }, [state, explicit])
  useEffect(() => {
    if (explicit || !state) return
    if (!powersOnByItself(
      state.preload, alexPower.phase, alexPower.detail, alexAutoPowered.current, 'alex', state.preloads,
    )) return
    alexAutoPowered.current = true
    setLastPressed('alex')
    alexPower.toggle()
  }, [state, explicit])
  if (!state) return null

  const name = state.companionName ?? t('Your companion')
  const omni = phase !== 'asleep' && phase !== 'failed'
  const genie = geniePower.phase === 'ready' || geniePower.phase === 'restart'
  const genieWorking = ['waking', 'installing', 'starting'].includes(geniePower.phase)
  // Opened for Alex, Alex leads (it is the Main Bot); elsewhere it joins beside the others.
  const alex = state.preload !== 'alex' && (alexPower.phase === 'ready' || alexPower.phase === 'restart')
  const alexWorking = ['waking', 'installing', 'starting'].includes(alexPower.phase)
  const working = ['waking', 'installing', 'starting', 'looking', 'sandbox'].includes(phase)

  async function go({ omni: joined = omni } = {}) {
    if (explicit) {
      props.complete?.()
      return
    }
    setSaving(true)
    setProblem(null)
    try {
      await call('team-save', { omni: joined, genie, omniAbilities: { ...abilitiesOf(omniType), ...abilities } })
      // Omni's card is where Omni connects: Omni's own Connect step (omni-channels-dsh) does not
      // follow it. Unlinked, Omni connects later from Channels.
      if (joined) await call('done', { stepId: 'omni-connect' }).catch(() => {})
      finish()
    } catch (error) {
      setProblem(error.message)
      setSaving(false)
    }
  }
  // Alex's own instance bundles its Omni: no new Omni of its own is offered there. The machine
  // DSH runs on rides along, for the choices that name it.
  const omniPower = { ...power, local: state.host === 'alex' ? undefined : power.sandbox, machine: state.machine }
  const speech = (lastPressed === 'genie' && genieSpeechOf(geniePower.phase)) || (lastPressed === 'alex' && alexSpeechOf(alexPower.phase)) || speechOf(phase, name, power.detail?.origin)

  return h(Stage, {
    title: t('Grow your team'),
    speech,
    at: 'omni-team',
    glitching,
    wide: true,
  },
  h(TeamLede, { name }),
  h('div', { className: 'oai-select' },
    ...cardsOf(state.preload, state.preloads).map(id => (id === 'omni'
      ? h(OmniCard, { key: 'omni', power: omniPower, onPower: () => { setLastPressed('omni'); power.toggle() }, type: omniType, abilities, onToggle: (row, on) => setAbilities(rows => ({ ...rows, [row]: on })), live })
      : id === 'genie'
        ? h(GenieCard, { key: 'genie', host: state.host ?? null, power: { ...geniePower, toggle: () => { setLastPressed('genie'); geniePower.toggle() } } })
        : h(AlexCard, { key: 'alex', host: state.host ?? null, power: { ...alexPower, toggle: () => { setLastPressed('alex'); alexPower.toggle() } } })))),
  problem ? h('p', { className: 'oai-error', role: 'alert' }, problem) : null,
  h('div', { className: 'oai-actions' },
    h('button', { type: 'button', className: 'oai-primary oai-big', disabled: saving || working || genieWorking || alexWorking, onClick: () => go() },
      saving ? t('Bringing them in…') : phase === 'sandbox' ? t('Omni is moving in…') : working ? t('Omni is waking…') : genieWorking ? t('Genie is waking…') : alexWorking ? t('Alex is waking…') : joinedLabel({ omni, genie, alex }, name))))
}
