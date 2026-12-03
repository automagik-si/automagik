import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sweepImageLeftovers } from '../src/host/image-leftovers.js'

test('startup sweeps only scratch and profiles of dead processes', { skip: process.platform === 'win32' }, async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'acp-image-sweep-test-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const { pid: dead } = spawnSync(process.execPath, ['-e', ''])
  const home = join(tmp, 'fake-home')
  const outside = join(tmp, 'keep')
  const stale = [
    join(tmp, `automagik-image-${dead}-x`),
    join(tmp, `automagik-agy-image-${dead}-y`),
    join(home, '.gemini', 'antigravity-cli', `automagik-image-${dead}-p`),
  ]
  const keep = [join(tmp, `automagik-image-${process.pid}-z`), join(tmp, 'automagik-imagex'), outside]
  for (const dir of [...stale, ...keep]) mkdirSync(dir, { recursive: true })
  const agents = join(home, '.gemini', 'config', 'agents')
  mkdirSync(agents, { recursive: true })
  const agent = join(agents, `automagik-image-${dead}-p.md`)
  writeFileSync(agent, 'fixture')
  const link = join(tmp, `automagik-image-${dead}-l`)
  symlinkSync(outside, link)
  await sweepImageLeftovers({ tmp, agyHomes: [home] })
  for (const path of [...stale, agent, link]) assert.throws(() => lstatSync(path), { code: 'ENOENT' })
  for (const path of keep) assert.ok(existsSync(path))
})
