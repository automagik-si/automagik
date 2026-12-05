import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { dshEnv, startDsh } from '../src/dsh.js'
import { hasInjectedGitConfigEnv, isInjectedGitConfigEnvKey, scrubGitConfigEnv } from '../src/git-config-env.js'
import { run as runHerdr, startDetached } from '../src/herdr.js'

test('scrubGitConfigEnv strips injected GIT_CONFIG_* keys while preserving global/system config', () => {
  const dirty = {
    PATH: '/usr/bin',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'user.name',
    GIT_CONFIG_VALUE_0: 'Bot',
    git_config_parameters: "'core.autocrlf=false'",
    git_config_key_12: 'credential.helper',
    git_config_value_12: '',
    GIT_CONFIG_GLOBAL: '/etc/gitconfig-global',
    GIT_CONFIG_SYSTEM: '/etc/gitconfig-system',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_COUNT'), true)
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_PARAMETERS'), true)
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_KEY_0'), true)
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_VALUE_99'), true)
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_GLOBAL'), false)
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_SYSTEM'), false)
  assert.equal(isInjectedGitConfigEnvKey('GIT_CONFIG_NOSYSTEM'), false)
  assert.equal(hasInjectedGitConfigEnv(dirty), true)

  const scrubbed = scrubGitConfigEnv(dirty)
  assert.deepEqual(scrubbed, {
    PATH: '/usr/bin',
    GIT_CONFIG_GLOBAL: '/etc/gitconfig-global',
    GIT_CONFIG_SYSTEM: '/etc/gitconfig-system',
    GIT_CONFIG_NOSYSTEM: '1',
  })
  assert.equal(dirty.GIT_CONFIG_COUNT, '2', 'input env object is never mutated')

  const clean = { PATH: '/usr/bin', GIT_CONFIG_GLOBAL: '/tmp/gc' }
  assert.equal(hasInjectedGitConfigEnv(clean), false)
  assert.equal(scrubGitConfigEnv(clean), clean, 'clean env passes through by identity')
})

test('dshEnv and startDsh scrub inherited command-line GIT_CONFIG_* vars at the spawn boundary', async () => {
  const base = {
    PATH: '/bin',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: 'x',
    GIT_CONFIG_PARAMETERS: "'a=b'",
    GIT_CONFIG_GLOBAL: '/tmp/global',
    GIT_CONFIG_SYSTEM: '/tmp/system',
  }
  const built = dshEnv({ base, home: '/tmp/desk', root: '/tmp/root' })
  assert.equal(built.GIT_CONFIG_COUNT, undefined)
  assert.equal(built.GIT_CONFIG_KEY_0, undefined)
  assert.equal(built.GIT_CONFIG_VALUE_0, undefined)
  assert.equal(built.GIT_CONFIG_PARAMETERS, undefined)
  assert.equal(built.GIT_CONFIG_GLOBAL, '/tmp/global')
  assert.equal(built.GIT_CONFIG_SYSTEM, '/tmp/system')

  let seenEnv
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
  const pending = startDsh({
    node: process.execPath,
    bin: '/tmp/dsh.js',
    env: base,
    port: 54321,
    cwd: '/tmp',
    spawn: (_node, _args, options) => {
      seenEnv = options.env
      return child
    },
  })
  child.stdout.emit('data', 'dsh web: http://127.0.0.1:54321/?token=abc')
  await pending
  assert.equal(seenEnv.GIT_CONFIG_COUNT, undefined)
  assert.equal(seenEnv.GIT_CONFIG_KEY_0, undefined)
  assert.equal(seenEnv.GIT_CONFIG_VALUE_0, undefined)
  assert.equal(seenEnv.GIT_CONFIG_PARAMETERS, undefined)
  assert.equal(seenEnv.GIT_CONFIG_GLOBAL, '/tmp/global')
  assert.equal(seenEnv.GIT_CONFIG_SYSTEM, '/tmp/system')
})

test('herdr run and startDetached scrub injected GIT_CONFIG_* vars at child spawn boundaries', async () => {
  const dirty = {
    PATH: '/usr/bin',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_GLOBAL: '/tmp/global',
  }
  let runEnv
  await runHerdr('/bin/herdr-app', ['status'], {
    env: dirty,
    execFile: (_file, _args, options, done) => {
      runEnv = options.env
      queueMicrotask(() => done(null, '{}', ''))
    },
  })
  assert.equal(runEnv.GIT_CONFIG_COUNT, undefined)
  assert.equal(runEnv.GIT_CONFIG_KEY_0, undefined)
  assert.equal(runEnv.GIT_CONFIG_VALUE_0, undefined)
  assert.equal(runEnv.GIT_CONFIG_GLOBAL, '/tmp/global')

  let detachedEnv
  const child = Object.assign(new EventEmitter(), { unref() {} })
  const started = startDetached('/bin/herdr-app', [], {
    platform: 'win32',
    env: dirty,
    spawn: (_file, _args, options) => {
      detachedEnv = options.env
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
  })
  await started
  assert.equal(detachedEnv.GIT_CONFIG_COUNT, undefined)
  assert.equal(detachedEnv.GIT_CONFIG_KEY_0, undefined)
  assert.equal(detachedEnv.GIT_CONFIG_VALUE_0, undefined)
  assert.equal(detachedEnv.GIT_CONFIG_GLOBAL, '/tmp/global')
})
