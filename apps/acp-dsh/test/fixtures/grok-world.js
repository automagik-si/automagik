import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { fakeApproval, fakeContext } from '../../../bots-dsh/test/fake-ctx.js'
import { apply, SERVICE } from '../../index.js'
import { CliStore } from '../../src/host/clis.js'

export const GROK = 'acp-grok'
export const OFF_ARGS = ['--no-auto-update', '--no-subagents', '--disable-web-search', '--deny', '*',
  'agent', '--no-leader', 'stdio']
export const recordedLink = readFileSync(new URL(
  './grok-login-device-auth-stderr-2.0.13.redacted.txt', import.meta.url,
), 'utf8').match(/https:\/\/\S+/)[0]
const cli = join(import.meta.dirname, 'fake-grok-cli.mjs')
const quote = value => `'${value.replaceAll("'", "'\\''")}'`
export const cliBytes = (dir, version) => Buffer.from(`#!/bin/sh\nexec ${[
  process.execPath, cli, dir, version,
].map(quote).join(' ')} "$@"\n`)

export async function until(check, description) {
  const deadline = Date.now() + 10_000
  do {
    const result = await check()
    if (result) return result
    await sleep(20)
  } while (Date.now() < deadline)
  assert.fail(`Timed out waiting for ${description}`)
}

export function grokWorld(t, { grokUsageRule } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-grok-test-'))
  const bin = join(dir, 'path-bin')
  const home = join(dir, 'acp', 'clis')
  const path = join(dir, 'trace.jsonl')
  mkdirSync(bin)
  writeFileSync(join(bin, 'grok'), cliBytes(dir, '1.0.0'), { mode: 0o755 })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = String(url)
    const base = 'https://x.ai/cli/unified/'
    assert.ok(target.startsWith(base), 'only the fake Grok feed is available')
    assert.equal(options.redirect, 'error')
    const object = target.slice(base.length)
    feed.calls.push(object)
    if (object === 'latest') return new Response(`${feed.version}\n`)
    const bytes = cliBytes(dir, feed.version)
    const name = `agent-host-${feed.version}-linux-x86_64`
    if (object === `${name}.sha256`) {
      return new Response(`${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`)
    }
    assert.equal(object, `${name}.gz`)
    return new Response(gzipSync(bytes))
  })
  const feed = { version: '9.9.9', calls: [] }
  const originalPath = process.env.PATH
  const originalKey = process.env.XAI_API_KEY
  process.env.PATH = `${bin}${delimiter}${originalPath}`
  process.env.XAI_API_KEY = 'planted-test-key'
  const cliStore = new CliStore({ home, platform: { platform: 'linux', arch: 'x64', musl: false } })
  const jobs = []
  const ensure = cliStore.ensure.bind(cliStore)
  t.mock.method(cliStore, 'ensure', (...args) => {
    const job = ensure(...args)
    jobs.push(job)
    return job
  })

  const ctx = fakeContext({ services: { approval: fakeApproval() } })
  const session = { id: 'test-bot', header: { cwd: dir }, append: () => ({ seq: 1 }) }
  const agent = {
    ...ctx.scopeAgent(session.id), session, status: 'idle', options: { provider: GROK },
    model: { current: () => ({ provider: GROK, model: 'grok-4.7' }) },
  }
  ctx.agents = { get: id => id === session.id ? agent : undefined, list: () => [agent] }
  let adapter
  let routes = []
  ctx.llm = {
    registerAdapter(providers, value) {
      adapter = value
      routes = [...providers]
      return Object.assign(() => { routes = [] }, { replace: next => { routes = [...next] } })
    },
    listProviders: () => routes.map(id => ({ id, name: id })),
  }
  const config = { claude: false, codex: false, grok: false }
  t.after(async () => {
    await ctx.dispose()
    process.env.PATH = originalPath
    if (originalKey === undefined) delete process.env.XAI_API_KEY
    else process.env.XAI_API_KEY = originalKey
    rmSync(dir, { recursive: true, force: true })
  })
  apply(ctx, config, { cliStore, cliHome: join(dir, 'test-homes'), grokUsageRule })
  const service = ctx.provided.get(SERVICE)

  return {
    dir, home, feed, service, config, ctx, cliStore,
    trace: () => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse) : [],
    row: async () => (await service.status()).agents.find(row => row.id === GROK),
    confirm: () => writeFileSync(join(dir, 'confirm'), ''),
    async settle() {
      let seen = 0
      do {
        const pending = jobs.slice(seen)
        seen = jobs.length
        await Promise.allSettled(pending)
        await new Promise(resolve => setImmediate(resolve))
      } while (seen < jobs.length)
    },
    models: () => adapter.listModels(GROK),
    async turn(model, text = 'Hello') {
      const request = markAgentLoopRequest({
        provider: GROK, model, sessionId: session.id,
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }],
      })
      const chunks = []
      for await (const chunk of adapter.stream(request)) chunks.push(chunk)
      return chunks
    },
  }
}
