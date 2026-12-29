import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { omniJobFailure, omniSmokeErrorLines, untrustedOutput } from '../omni-smoke-report.mjs'

test('formats the failed job, step, diagnostic, next action and log', () => {
  assert.deepEqual(omniSmokeErrorLines(omniJobFailure({
    phase: 'failed', step: 'download', error: "GitHub's API rate limit was reached.", next: 'retry',
    mismatch: ['phase', 'report.version'], log: 'Checking the pin\nGit fallback failed',
  })), [
    "OMNI SMOKE FAILED: Omni job failed at download (next: retry): GitHub's API rate limit was reached.",
    'mismatch: phase, report.version',
    'job log:', 'Checking the pin', 'Git fallback failed',
  ])
})

test('reports the mismatch for a done job with no failed step or error', () => {
  assert.deepEqual(omniSmokeErrorLines(omniJobFailure({
    phase: 'done', step: null, error: null, next: null, mismatch: ['report.version'], log: '',
  })), [
    'OMNI SMOKE FAILED: Omni job done at no step (next: none): no error',
    'mismatch: report.version',
  ])
})

test('the container sends complete log lines so the host redacts before capping output', () => {
  const output = Array.from({ length: 19 }, (_, i) => ('output ' + i).padEnd(300, '.'))
  const secret = 'pwd="a SENTINEL' + ' '.repeat(5000) + '"'
  const long = 'x'.repeat(5000)
  const log = [...output, '', secret, '   ', long, ''].join('\r\n')
  const containerReport = runInNewContext(`(${omniJobFailure})`, { TextEncoder })
  const received = JSON.parse(JSON.stringify(containerReport({ phase: 'failed', log })))
  assert.deepEqual(received.lines.slice(1), [...output.slice(1), secret, long])
  assert.deepEqual(omniSmokeErrorLines(received), [
    'OMNI SMOKE FAILED: Omni job failed at no step (next: none): no error',
    'job log:', ...output.slice(1), 'pwd="<redacted>"', 'x'.repeat(299) + '…',
  ])
})

test('redacts unterminated credentials from the emitted job headline and log', () => {
  for (const key of ['private_key', 'pwd']) {
    const cut = key + '="a SENTINEL' + ' '.repeat(700)
    const lines = omniSmokeErrorLines(omniJobFailure({
      phase: 'failed', step: 'build', error: cut, next: 'retry', log: cut,
    }))
    assert.equal(lines[0], 'OMNI SMOKE FAILED: Omni job failed at build (next: retry): ' + key + '=<redacted>')
    assert.equal(lines.at(-1), key + '=<redacted>')
    assert.doesNotMatch(lines.join('\n'), /SENTINEL/)
  }
})

test('discards the first potentially partial line from a near-full legacy job log', () => {
  const containerReport = runInNewContext(`(${omniJobFailure})`, { TextEncoder })
  for (const filler of ['x'.repeat(8189), '界'.repeat(2729) + 'xx']) {
    const log = ['a SENTINEL"', ...Array(6).fill(filler), ''].join('\n')
    const lines = omniSmokeErrorLines(containerReport({ phase: 'failed', log }))
    assert.equal(lines.length, 8)
    assert.doesNotMatch(lines.join('\n'), /SENTINEL/)
  }
})

test('places untrusted diagnostic lines between workflow command stop and resume markers', () => {
  const lines = omniSmokeErrorLines('ordinary diagnostic\n::warning::x')
  const token = randomUUID().replaceAll('-', '')
  const output = untrustedOutput(lines, token)
  assert.match(output[0], /^::stop-commands::[a-f0-9]{32}$/)
  assert.deepEqual(output, [
    '::stop-commands::' + token, 'OMNI SMOKE FAILED: ordinary diagnostic', '::warning::x', '::' + token + '::',
  ])
})

test('the smoke reads the launch URL only after this container logged that it wrote it', { skip: process.platform === 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'omni-smoke-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A docker whose workspace is healthy at once and writes the launch URL before the third
  // read of its log. Only the container it was asked to run, seen healthy first, counts.
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs')
const [command, ...args] = process.argv.slice(2)
const file = name => ${JSON.stringify(dir)} + '/' + name
const read = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : ''
if (command === 'run') fs.writeFileSync(file('container'), args[args.indexOf('--name') + 1])
if (command === 'inspect') {
  if (args[0] === read('container') && !read('healthy')) fs.writeFileSync(file('healthy'), 'yes')
  console.log('running healthy')
}
if (command === 'logs') {
  if (args.at(-1) === read('container') && read('healthy') && !args.includes('--tail')) fs.appendFileSync(file('reads'), '.')
  const written = read('reads').length >= 3
  if (written) fs.writeFileSync(file('told'), 'yes')
  console.log(written ? 'automagik-web: startup: http://127.0.0.1:3081/ (token in /data/dsh/launch-url)' : 'automagik-web: no model key')
}
if (command === 'exec') console.log(JSON.stringify(!args.join(' ').includes('omni-github-install') ? { value: true }
  : { error: read('told') ? 'the install began signed in' : 'ENOENT launch-url' }))
`, { mode: 0o755 })
  // The stand-in and Node are all the smoke can start: never the machine's own docker.
  symlinkSync(process.execPath, join(dir, 'node'))
  const smoke = fileURLToPath(new URL('../omni-smoke.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [smoke, 'image:test'], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: dir },
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /OMNI SMOKE FAILED: the install began signed in/)
})
