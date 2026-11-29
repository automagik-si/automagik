import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { Session } from '@deepseek-ai/dsh-session'
import { verifiedSecretInput } from './verified-secret-input.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
export const needsName = /Ask the person in the chat to send the key's name/
export const managerRefusal = /I can't use .*: its password manager is off\./

export function installFakeShellExecutable(ctx) {
  const shell = new Map(['bash', 'pwsh'].map(name => [name, { name }]))
  ctx.tools.executable = (name, agent, toolSet) => toolSet === undefined
    ? shell.get(name) : toolSet.view(agent).get(name)
}

// Exercise named admission, assembly of the shell environment, audit and result
// masking while replacing execution of the command itself with an echo.
export function namedVaultUse(ctx, { id, cwd, name, value }) {
  let shellEnv
  installFakeShellExecutable(ctx)
  const services = {
    shell: { execute() {} },
    subprocess: { spawn() {} },
    shellEnv: { register(entry) { shellEnv = entry; return () => {} } },
  }
  const inject = ctx.inject?.bind(ctx)
  const get = ctx.get.bind(ctx)
  ctx.get = key => services[key] ?? get(key)
  ctx.inject = (names, mount) => {
    if (Array.isArray(names) && (names.every(key => Object.hasOwn(services, key))
      || (inject === undefined && names.every(key => ctx.get(key) !== undefined)))) {
      return mount({ ...Object.fromEntries(names.map(key => [key, ctx.get(key)])), get: ctx.get, effect: ctx.effect })
    }
    return inject?.(names, mount)
  }

  ctx.registry ??= new Map()
  const agents = new Map()
  function agent(sessionId = id) {
    if (!agents.has(sessionId)) {
      const session = Session.create(sessionId, undefined, { version: 4, id: sessionId, createdAt: 1, isSeeded: false, ...(cwd === undefined ? {} : { cwd }) })
      agents.set(sessionId, { id: sessionId, session })
    }
    return agents.get(sessionId)
  }
  let input
  const send = (text = name, sessionId = id) => {
    agent(sessionId)
    if (input === undefined) {
      input = verifiedSecretInput(ctx.get('omniTeam'), agents)
      const getService = ctx.get
      ctx.get = key => key === 'agents' ? agents : getService(key)
    }
    return input(sessionId, text)
  }
  const use = (key = name, sessionId = id) => ctx.registeredTools.get('use_secret')
    .execute({ name: key }, { agent: agent(sessionId) })
  const ask = (key = name, sessionId = id) => ctx.registeredTools.get('request_secret')
    .execute({ name: key, purpose: 'Fixture' }, { agent: agent(sessionId) })
  const execute = async ({ sessionId = id, key = name, command = 'echo "$DSH_SECRET_' + key + '"',
    name: toolName = 'bash', next, caller = agent(sessionId), signal } = {}) => {
    const exec = { name: toolName, arguments: { command }, agent: caller, signal }
    let observed
    let ran = false
    const prepare = ctx.listeners.get('tools/execute').find(listener => listener.name === 'prepareNamedShell')
    const result = await prepare(exec, () => {
      ran = true
      const entry = shellEnv?.resolve(exec)['DSH_SECRET_' + key]
      if (entry !== undefined) observed = digest(entry)
      return next?.(entry) ?? { content: [{ type: 'text', text: entry ?? '' }] }
    })
    return { ran, observed, result }
  }
  const assertRead = async (options) => {
    const outcome = await execute(options)
    const key = options?.key ?? name
    assert.equal(outcome.ran, true)
    assert.equal(outcome.observed === digest(options?.value ?? value), true, 'shell receives the selected synthetic value')
    assert.deepEqual(outcome.result, { content: [{ type: 'text', text: '[secret:' + key + ']' }] })
    return outcome
  }
  const assertNoRead = async options => {
    const outcome = await execute(options)
    assert.equal(outcome.observed, undefined)
    return outcome
  }
  return { agent, agents, send, use, ask, execute, assertRead, assertNoRead,
    declared: () => shellEnv,
    env: (exec = { name: 'bash', agent: agent(), arguments: {} }) => shellEnv?.resolve(exec) ?? {} }
}

export function pauseVaultFile(t, method, matches) {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const original = fsPromises[method]
  const pause = async (...args) => {
    if (matches(args[0])) {
      entered.resolve()
      await release.promise
    }
    return original(...args)
  }
  const hook = t.mock.method(fsPromises, method, pause)
  syncBuiltinESMExports()
  const resume = () => {
    if (fsPromises[method] === pause) hook.mock.restore()
    syncBuiltinESMExports()
    release.resolve()
  }
  t.after(resume)
  return { entered: entered.promise, resume }
}
