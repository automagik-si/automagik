// dev/install-adapters.mjs: once every built-in agent uses either native ACP or a native CLI
// driver (#1110, Phase 2), there are no npm adapter packages left to install and the script runs
// cleanly offline without calling fetch.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { AGENTS, hasNativeDriver, isNative } from '../src/host/agents.js'

const SCRIPT = resolve(import.meta.dirname, '..', 'dev', 'install-adapters.mjs')
const NO_NETWORK = 'no network in this test'
const BLOCK = `data:text/javascript,globalThis.fetch = () => { throw new Error(${JSON.stringify(NO_NETWORK)}) }`
const run = home => spawnSync(process.execPath, ['--import', BLOCK, SCRIPT, home], { encoding: 'utf8', timeout: 30_000 })
const scratch = () => mkdtempSync(join(tmpdir(), 'acp-dsh-install-adapters-'))

test('the script skips native ACP and native-driver agents without touching npm', () => {
  const native = Object.values(AGENTS).filter(isNative).map(spec => spec.key)
  const drivers = Object.values(AGENTS).filter(hasNativeDriver).map(spec => spec.key)
  assert.deepEqual(native, ['hermes', 'antigravity', 'omp', 'grok'])
  assert.deepEqual(drivers, ['claude', 'codex'])
  for (const spec of Object.values(AGENTS)) {
    assert.equal(spec.adapter, undefined)
    assert.equal(spec.legacyAdapter, undefined)
  }
  const home = scratch()
  try {
    const result = run(home)
    assert.equal(result.status, 0, `the script failed:\n${result.stderr}`)
    assert.equal(result.stdout, '')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
