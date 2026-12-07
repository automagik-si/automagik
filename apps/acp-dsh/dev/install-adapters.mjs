#!/usr/bin/env node
// Install any npm ACP adapters declared on AGENTS into a home of the caller's choosing.
// Built-in agents now use either native ACP (Hermes, Antigravity, omp) or integrated native
// CLI drivers (Claude Code stream-json, Codex app-server), so none declares `spec.adapter`
// and this script exits cleanly offline without touching npm.
//
//   node dev/install-adapters.mjs <home>
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { AGENTS } from '../src/host/agents.js'
import { AdapterStore } from '../src/host/install.js'

const home = process.argv[2]
if (!home) {
  console.error('usage: node dev/install-adapters.mjs <home>')
  process.exit(2)
}
mkdirSync(resolve(home), { recursive: true })
const store = new AdapterStore({ home: resolve(home), log: message => console.error(`install-adapters: ${message}`) })
for (const spec of Object.values(AGENTS)) {
  if (typeof spec.adapter !== 'string') continue
  const found = await store.update(spec.adapter, spec.bin)
  const key = spec.key.toUpperCase()
  console.log(`AUTOMAGIK_TEST_${key}_ACP=${found.path}`)
  console.log(`ACP_${key}_VERSION=${found.version}`)
}
