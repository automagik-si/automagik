// A shell started from the desktop app inherits its AUTOMAGIK_APP_BROWSER=1 and AUTOMAGIK_PNPM.
// With either set, apply() builds the real CliStore, whose checks ask the npm registry. The
// tests' harness must leave them out, so no test makes real registry calls because of the shell
// it ran from; a test that wants them sets them itself.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const harness = new URL('./harness-resolve.mjs', import.meta.url).href
const child = new URL('./fixtures/cli-store-child.mjs', import.meta.url).pathname

test("the tests' harness drops the desktop session's APP_BROWSER and PNPM: no real CliStore", async t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-harness-env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Harmless values: a pnpm that does not exist.
  const env = { ...process.env, AUTOMAGIK_APP_BROWSER: '1', AUTOMAGIK_PNPM: join(dir, 'missing-pnpm') }
  const { stdout } = await run(process.execPath, ['--import', harness, child], { env, timeout: 60_000 })
  const seen = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.deepEqual(seen, { cliState: 'missing', browser: null, pnpm: null, fetches: 0 })
})
