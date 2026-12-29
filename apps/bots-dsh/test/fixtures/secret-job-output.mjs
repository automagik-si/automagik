import { enterSession } from '../session-fixture.mjs'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context, Service } from '@deepseek-ai/cordis'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import { PwshLocalExecutor } from '@deepseek-ai/dsh-pwsh-local'
import { SessionStore } from '@deepseek-ai/dsh-session-store'
import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as bash from '@deepseek-ai/dsh-tool-bash'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import * as native from '@deepseek-ai/dsh-tool-registry-native'
import * as jobs from '@deepseek-ai/dsh-tool-jobs'
import * as pwsh from '@deepseek-ai/dsh-tool-pwsh'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { installSecretShellCapture } from '../../src/host/secret-shell-capture.js'
import { redactDeep, redactor } from '../../src/host/secrets.js'

// Only subprocess I/O is simulated. The shell tool, job registry, collectors,
// job_output and the wrapper which masks output before retention are real.
export async function verifyJobOutput(t, tool) {
  const ctx = new Context()
  const home = mkdtempSync(join(tmpdir(), 'vault-job-test-'))
  const launches = new AsyncLocalStorage()
  const key = randomBytes(24).toString('hex')
  const name = 'JOB_KEY'
  const variable = 'DSH_SECRET_JOB_KEY'
  const marker = '[secret:JOB_KEY]'
  const command = tool === 'bash' ? 'echo "$DSH_SECRET_JOB_KEY"' : 'Write-Output $env:DSH_SECRET_JOB_KEY'
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const outcome = Promise.withResolvers()
  const exited = Promise.withResolvers()
  class Subprocess extends Service {
    constructor(ctx) { super(ctx, 'subprocess') }
    spawn(spec) {
      assert.deepEqual([spec.stdio.stdout, spec.stdio.stderr], ['pipe', 'pipe'])
      assert.equal(spec.env[variable] === key, true)
      return { stdout, stderr, done: outcome.promise, waitForExit: () => exited.promise, terminate() {} }
    }
  }
  class Agents extends Service {
    constructor(ctx) { super(ctx, 'agents') }
    get(id) { return this.agent?.id === id ? this.agent : undefined }
    turnBoundaryOf() { return { lastTurn: 1 } }
  }
  class Directory extends Service {
    constructor(ctx) { super(ctx, 'workingDirectory') }
    ensure() { return home }
  }
  t.after(async () => {
    outcome.resolve({ exitCode: 0, signal: null })
    exited.resolve(true)
    stdout.destroy()
    stderr.destroy()
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const shell = tool === 'bash' ? LocalBashExecutor : PwshLocalExecutor
  for (const [plugin, config] of [
    [MemorySessionDataService], [SessionStore], [SessionProjectionRegistry], [SystemPrompt, {}], [ToolsService, {}], [native], [Agents], [Directory], [Subprocess],
    [ShellEnvRegistry, { dshHome: home }],
    [LocalJobRegistry, { pumpPollMs: 5, retainBytes: 2304, settledRetainBytes: 2304 }],
    [shell, { cwd: home, maxOutputBytes: 2304, maxSpillBytes: 65536, pwshPath: process.execPath }],
    [jobs, { inlineOutputBytes: 2048 }], [tool === 'bash' ? bash : pwsh, {}],
  ]) await ctx.plugin(plugin, config).await()
  const session = enterSession(ctx.sessions, 'vault-job-' + tool)
  const notices = []
  const note = message => { notices.push(message); session.append('user/message', message, { surfaceOp: 'append' }) }
  const agent = { id: session.id, session, ctx, status: 'idle', followup: note, inject: note, inbox: { nextStep: [], remove() {} } }
  ctx.agents.agent = agent
  let capture
  const attachment = ctx.plugin({
    name: 'vault-job-capture-fixture',
    apply(sub) {
      capture = installSecretShellCapture(sub, { currentFrame: () => launches.getStore(), redact: redactDeep,
        failed: () => new Error('Capture unavailable') })
    },
  })
  await attachment.await()
  await ctx.fiber.await()
  assert.equal(capture(), true)
  const env = { [variable]: key }
  ctx.shellEnv.register({ name: 'vault-job-test', variables: { [variable]: { description: 'Fixture' } },
    resolve: exec => exec.agent === agent && launches.getStore() ? env : {} })
  const dispatch = async (name, id, args) => (await ctx.tools.execute({
    agent, calls: [{ name, id, arguments: JSON.stringify(args) }], signal: new AbortController().signal,
  })).results[0].result
  const mask = redactor([{ name, value: key }], { wholeWords: false })
  const frame = { command, values: new Map(Object.entries(env)), collected: true, current: () => true,
    capture: () => ({ mask, lookahead: mask.lookahead }) }
  const result = await launches.run(frame, () => dispatch(tool, 'run', { command, description: 'Fixture job', run_in_background: true }))
  assert.equal(result.isError, false, result.error?.message)
  const job = ctx.jobs.list(agent.id).find(job => job.status === 'running')
  assert.ok(job)
  const settled = Promise.withResolvers()
  const off = ctx.jobs.events.subscribe({ owners: 'all' }, event => {
    if (event.type === 'settled' && event.job.id === job.id) settled.resolve(event.job)
  })
  t.after(off)
  const prefix = 'x'.repeat(2290)
  stdout.write(prefix + key.slice(0, 14))
  outcome.resolve({ exitCode: 0, signal: null })
  await attachment.dispose()
  assert.equal(capture(), false, 'the detached provider cannot capture a subsequent job')
  const stdoutClosed = once(stdout, 'close')
  stdout.end(key.slice(14) + '\n')
  await stdoutClosed
  exited.resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.jobs.get(job.id, agent.id).status, 'running')
  stderr.end('end ' + key + '\n')
  await settled.promise
  const retained = ctx.jobs.get(job.id, agent.id)
  assert.equal(retained.status, 'completed')
  const ring = ctx.jobs.readAt(job.id, 0, agent.id)
  assert.equal(ring.lossy, true)
  assert.ok(ring.chunks.some(chunk => chunk.text.includes(marker)))
  const spill = retained.output.spillPaths
  assert.equal(spill.length, 1)
  if (process.platform !== 'win32') assert.equal(statSync(spill[0]).mode & 0o777, 0o600)
  assert.equal(readFileSync(spill[0], 'utf8') === prefix + marker + '\n', true, 'the complete stdout spill was masked')
  const later = await dispatch('job_output', 'read', { job_id: job.id })
  assert.equal(later.isError, false)
  assert.ok(JSON.stringify(later).includes(marker))
  for (const record of [ring, later, notices, session.snapshotEvents()]) {
    assert.equal(JSON.stringify(record).includes(key.slice(0, 14)), false, 'even the first chunk stays hidden')
    assert.equal(JSON.stringify(record).includes(key.slice(14)), false, 'late bytes stay hidden')
  }
}
