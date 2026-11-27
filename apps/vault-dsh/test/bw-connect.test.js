import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBitwardenRunner, loginBitwarden, sweepBitwardenScratch } from '../src/bw/connect.js'

const digest = value => createHash('sha256').update(value).digest('hex')

test('password and one-time code reach only the approved child channels', async () => {
  const password = 'synthetic password used once'
  const code = '718254'
  const session = Buffer.alloc(32, 73).toString('base64')
  const commands = []
  const run = async (args, options) => {
    commands.push({ args, options })
    return { code: 0, stdout: session, stderr: '' }
  }
  const answer = await loginBitwarden({ email: 'fixture@example.invalid', password, code, method: 0 }, run)
  assert.equal(digest(answer.session), digest(session))
  assert.equal(commands.length, 1)
  const [{ args, options }] = commands
  assert.deepEqual(args.slice(0, 4), ['login', 'fixture@example.invalid', '--passwordenv', 'BW_PASSWORD'])
  assert.equal(args[args.indexOf('--code') + 1] === code, true)
  assert.equal(args.includes(password), false)
  assert.equal(digest(options.password), digest(password))
  assert.equal(options.sensitive, true)
})

test('the managed CLI state is removed before publication and after sign-out', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-state-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const password = randomBytes(20).toString('hex')
  const data = randomBytes(64)
  const session = randomBytes(32).toString('base64')
  const userId = randomUUID()
  const checkout = { storeId: 'fixture', record: undefined }
  const commandFolders = []
  const results = { code: 0, stderr: '' }
  const bridge = () => ({
    checkout: async () => ({ ...checkout }),
    async commit(previous, next) {
      assert.equal(previous.record === checkout.record, true)
      assert.equal(commandFolders.every(folder => !existsSync(folder)), true)
      checkout.record = next
      return true
    },
  })
  const run = createBitwardenRunner({
    home, bridge, systemTemp: home, env: {},
    launch: { file: join(home, 'fake-node'), prefix: [], node: true },
    run: async (args, options) => {
      const folder = options.dataDir
      const file = join(folder, 'data.json')
      commandFolders.push(folder)
      if (args[0] === 'login') {
        assert.equal(options.password === password, true)
        assert.equal(args.includes(password), false)
        writeFileSync(file, data, { mode: 0o600 })
        return { ...results, stdout: session }
      }
      assert.equal(digest(readFileSync(file)), digest(data))
      if (args[0] === 'status') return { ...results,
        stdout: JSON.stringify({ success: true, data: { template: { status: 'unlocked', serverUrl: null, userId } } }) }
      return { ...results, stdout: '' }
    },
  })
  assert.equal((await loginBitwarden({ email: 'fixture@example.invalid', password }, run)).ok, true)
  assert.equal(digest(Buffer.from(checkout.record.value.data, 'base64')), digest(data))
  assert.equal((await run(['status'])).code, 0)
  assert.equal((await run(['logout'])).code, 0)
  assert.equal(checkout.record, undefined)
  assert.equal(commandFolders.every(folder => !existsSync(folder)), true)
})

test('startup removes a tracked abandoned command and preserves unrelated folders', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bw-cleanup-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const scratch = mkdtempSync(join(home, 'automagik-bw-'))
  const other = mkdtempSync(join(home, 'automagik-bw-'))
  const proof = randomUUID()
  const index = join(home, 'bw-scratch')
  mkdirSync(index, { mode: 0o700 })
  writeFileSync(join(index, proof), JSON.stringify({ pid: process.pid, folder: scratch }), { mode: 0o600 })
  writeFileSync(join(scratch, '.automagik-owner'), proof, { mode: 0o600 })
  writeFileSync(join(scratch, 'data.json'), randomBytes(60), { mode: 0o600 })
  await sweepBitwardenScratch({ home })
  assert.equal(existsSync(scratch), false)
  assert.equal(existsSync(other), true)
})
