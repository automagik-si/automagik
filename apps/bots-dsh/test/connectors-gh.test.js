// GitHub through the account the GitHub CLI (gh) is already signed in to on this machine.
// The row offers it by login only; the token is read on the user's click, checked with GitHub
// against the login the card showed, and goes straight to the secret store. It never reaches a
// view, the team file, an error or a log. No real gh, hosts.yml or network is touched.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { GITHUB_LOCAL_CHANGED, GITHUB_LOCAL_GONE } from '../src/host/connectors/index.js'
import { ghToken, hostsFile, parseHosts, readLocalGitHub, readLocalLogin } from '../src/host/connectors/github-local.js'
import { fakeContext } from './fake-ctx.js'

const fresh = () => `gho_${randomBytes(16).toString('hex')}`
const answer = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

// --- gh's hosts.yml and `gh auth token` ------------------------------------

test('hosts.yml: the active github.com account is read, other hosts and the per-account map are not', () => {
  assert.deepEqual(parseHosts('github.com:\n    user: octo\n    oauth_token: gho_abc\n    git_protocol: https\n'), { login: 'octo', token: 'gho_abc' })
  // gh 2.40+: a users map per account, the active one still straight under the host.
  assert.deepEqual(parseHosts([
    'github.com:',
    '    users:',
    '        other:',
    '            oauth_token: gho_other',
    '        octo:',
    '    git_protocol: https',
    '    user: octo',
  ].join('\n')), { login: 'octo' })
  assert.deepEqual(parseHosts('"github.com":\n  user: "octo"\n'), { login: 'octo' })
  assert.deepEqual(parseHosts('ghe.example.com:\n    user: corp\n    oauth_token: gho_corp\n'), {})
  assert.deepEqual(parseHosts(''), {})
  assert.deepEqual(parseHosts(undefined), {})
})

test('hosts.yml is found where gh keeps it', () => {
  assert.equal(hostsFile({ GH_CONFIG_DIR: '/g' }, '/h', 'linux'), join('/g', 'hosts.yml'))
  assert.equal(hostsFile({ XDG_CONFIG_HOME: '/x' }, '/h', 'linux'), join('/x', 'gh', 'hosts.yml'))
  assert.equal(hostsFile({}, '/h', 'darwin'), join('/h', '.config', 'gh', 'hosts.yml'))
  assert.equal(hostsFile({ AppData: 'C:\\A' }, 'C:\\h', 'win32'), join('C:\\A', 'GitHub CLI', 'hosts.yml'))
})

test('offering the account reads the login only and never runs gh', async () => {
  let ran = 0
  const read = async () => 'github.com:\n    user: octo\n    oauth_token: gho_secret\n'
  assert.deepEqual(await readLocalLogin({ env: {}, home: '/h', read }), { login: 'octo' })
  assert.equal(await readLocalLogin({ env: {}, home: '/h', read: async () => { throw Object.assign(new Error('no file'), { code: 'ENOENT' }) } }), undefined)
  assert.equal(await readLocalLogin({ env: {}, home: '/h', read: async () => 'github.com:\n    oauth_token: gho_x\n' }), undefined, 'no login, nothing to offer')
  assert.equal(ran, 0)
})

test('on the click, the token comes from hosts.yml or from gh, with no shell and no environment token', async () => {
  assert.deepEqual(await readLocalGitHub({ env: {}, home: '/h', read: async () => 'github.com:\n    user: octo\n    oauth_token: gho_file\n', run: () => { throw new Error('gh must not run') } }), { login: 'octo', token: 'gho_file' })
  const runs = []
  const run = (command, args, options, done) => { runs.push({ command, args, options }); done(null, 'gho_keyring\n') }
  const env = { PATH: '/bin', GH_TOKEN: 'env-token', GITHUB_TOKEN: 'env-token-2' }
  assert.deepEqual(await readLocalGitHub({ env, home: '/h', read: async () => 'github.com:\n    user: octo\n', run }), { login: 'octo', token: 'gho_keyring' })
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].args, ['auth', 'token', '--hostname', 'github.com'])
  assert.equal(runs[0].options.shell, false)
  assert.equal(runs[0].options.env.GH_TOKEN, undefined, 'an environment token is not a sign-in on this machine')
  assert.equal(runs[0].options.env.GITHUB_TOKEN, undefined)
  assert.equal(runs[0].options.env.GH_PROMPT_DISABLED, '1')
  // gh signed out: nothing, never a token.
  assert.equal(await readLocalGitHub({ env: {}, home: '/h', read: async () => '', run }), undefined)
  assert.equal(await readLocalGitHub({ env: {}, home: '/h', read: async () => 'github.com:\n    user: octo\n', run: (_c, _a, _o, done) => done(Object.assign(new Error('not logged in'), { code: 1 }), '') }), undefined)
})

test('gh missing from PATH tries the usual places, then gives up quietly', async () => {
  const tried = []
  const run = (command, _args, _options, done) => { tried.push(command); done(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })) }
  assert.equal(await ghToken({ env: {}, home: '/h', run }), undefined)
  assert.equal(tried[0], 'gh')
  assert.ok(tried.length > 1)
  // Output that is not one token is not taken.
  assert.equal(await ghToken({ env: {}, home: '/h', run: (_c, _a, _o, done) => done(null, 'two words\n') }), undefined)
})

// --- the row and the one-click connect --------------------------------------

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Omni', role: '', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}

function setup(local, github = {}, { team = TEAM, failFirstMount = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-connectors-gh-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const mounts = []
  const plugin = { name: 'mcp-client', apply() {} }
  const loader = { import: async () => ({ default: plugin }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader, secretSources: {} } })
  ctx.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    const attempt = mounts.push(mount)
    return {
      await: async () => { if (failFirstMount && attempt === 1) throw new Error('mount failed') },
      dispose: () => { mount.disposed = true },
    }
  }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  apply(ctx, { home, github: { api: 'https://gh.test', local, ...github } })
  return { ctx, home, mounts }
}
async function call(ctx, endpoint, payload) {
  const response = await ctx.route.fetch(new Request('http://localhost/api/omni-ui', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
  return response.json()
}
const githubRow = view => (view.connectors?.connectors ?? view.connectors).find(row => row.id === 'github')

test('the row names the gh account, adopts it only on the click for that login, and never shows its token', async (t) => {
  const token = fresh()
  const asked = []
  const local = async (options) => { asked.push(options); return options?.token === false ? { login: 'octo' } : { login: 'octo', token } }
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => { seen.push([String(url), init?.headers?.Authorization]); return answer(200, { login: 'octo' }) }
  t.after(() => { globalThis.fetch = realFetch })
  const { ctx, home, mounts } = setup(local)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await flush()

  const before = (await call(ctx, 'state', {})).value
  const offered = githubRow(before)
  assert.deepEqual(offered.local, { login: 'octo' })
  assert.equal(offered.state, 'off', 'shown, not adopted')
  assert.notEqual(offered.state, 'needs-client')
  assert.deepEqual(before.secrets, [])
  assert.equal(mounts.length, 0)
  assert.ok(asked.length > 0 && asked.every(options => options?.token === false), 'offering it never asks for the token')
  assert.deepEqual(seen, [], 'offering it asks GitHub nothing')
  assert.ok(!JSON.stringify(before).includes(token))

  // A click must name the login it showed.
  const unnamed = await call(ctx, 'connector-connect', { id: 'github', local: true })
  assert.equal(unnamed.ok, false)
  assert.equal(unnamed.error.message, GITHUB_LOCAL_CHANGED)
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])

  const connected = await call(ctx, 'connector-connect', { id: 'github', local: true, login: 'octo' })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const row = githubRow(connected.value)
  assert.equal(row.state, 'ready')
  assert.equal(row.account, 'octo')
  assert.equal(row.local, undefined, 'connected: the offer is gone')
  assert.deepEqual(seen.at(-1), ['https://gh.test/user', `Bearer ${token}`], 'GitHub said whose token it is')
  const state = await call(ctx, 'state', {})
  assert.deepEqual(state.value.secrets.map(secret => [secret.name, secret.scope]), [['GITHUB_TOKEN', []]])
  assert.ok(!JSON.stringify(state).includes(token))
  assert.ok(!JSON.stringify(connected).includes(token))
  assert.ok(!readFileSync(join(home, 'state.json'), 'utf8').includes(token))
  assert.equal(mounts.length, 1)
  assert.ok(!JSON.stringify(mounts[0].config).includes(token))
})

test('a gh account that changed since the card showed it is not taken', async (t) => {
  const token = fresh()
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => answer(200, { login: 'someone-else' })
  t.after(() => { globalThis.fetch = realFetch })
  const { ctx, home, mounts } = setup(async options => (options?.token === false ? { login: 'octo' } : { login: 'octo', token }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const result = await call(ctx, 'connector-connect', { id: 'github', local: true, login: 'octo' })
  assert.equal(result.ok, false)
  assert.equal(result.error.message, GITHUB_LOCAL_CHANGED)
  assert.ok(!JSON.stringify(result).includes(token))
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
  assert.equal(mounts.length, 0)
  assert.deepEqual(githubRow((await call(ctx, 'state', {})).value).local, { login: 'someone-else' }, 'the row now names who gh really is')
})

test('gh signed out between the offer and the click says so, saves nothing and withdraws the offer', async (t) => {
  let signedIn = true
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('no request may leave') }
  t.after(() => { globalThis.fetch = realFetch })
  const { ctx, home } = setup(async options => (signedIn ? (options?.token === false ? { login: 'octo' } : { login: 'octo', token: fresh() }) : undefined))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await flush()
  assert.deepEqual(githubRow((await call(ctx, 'state', {})).value).local, { login: 'octo' })
  signedIn = false
  const result = await call(ctx, 'connector-connect', { id: 'github', local: true, login: 'octo' })
  assert.equal(result.ok, false)
  assert.equal(result.error.message, GITHUB_LOCAL_GONE)
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
  assert.equal(githubRow((await call(ctx, 'state', {})).value).local, undefined)
})

test('a plain-http GitHub address refuses the click before the gh token is read', async (t) => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('no request may leave') }
  t.after(() => { globalThis.fetch = realFetch })
  for (const github of [{ url: 'http://mcp.gh.test/' }, { api: 'http://gh.test' }]) {
    const asked = []
    const { ctx, home, mounts } = setup(async (options) => {
      asked.push(options)
      return options?.token === false ? { login: 'octo' } : { login: 'octo', token: fresh() }
    }, github)
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await flush()
    const result = await call(ctx, 'connector-connect', { id: 'github', local: true, login: 'octo' })
    assert.equal(result.ok, false, JSON.stringify(github))
    assert.match(result.error.message, /must start with https:\/\//)
    assert.ok(asked.every(options => options?.token === false), 'the token was never read')
    assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
    assert.equal(mounts.length, 0)
  }
})

test('no gh login: no offer, and the row is off, never NOT SET UP', async (t) => {
  const { ctx, home } = setup(async () => undefined)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await flush()
  const row = githubRow((await call(ctx, 'state', {})).value)
  assert.equal(row.local, undefined)
  assert.equal(row.state, 'off')
  assert.equal(row.error, undefined)
})

test('github.local: false never offers or reads the machine login', async (t) => {
  const { ctx, home } = setup(false)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await flush()
  assert.equal(githubRow((await call(ctx, 'state', {})).value).local, undefined)
})

test('reconnecting via gh or a pasted token remounts and settles pending connector requests', async (t) => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  t.after(() => { globalThis.fetch = realFetch })
  for (const reconnect of [
    { id: 'github', local: true, login: 'octo' },
    { id: 'github', token: fresh() },
  ]) {
    const team = {
      ...TEAM,
      connectorRequests: {
        m1: [{ id: 'req-1', sessionId: 'm1', connectorId: 'github', name: 'GitHub', purpose: 'Read PRs', status: 'pending', askedAt: 1 }],
      },
    }
    const local = async options => (options?.token === false ? { login: 'octo' } : { login: 'octo', token: fresh() })
    const { ctx, home, mounts } = setup(local, {}, { team, failFirstMount: true })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await flush()

    // First attempt fails to mount, caching the mount fingerprint in error state.
    const first = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
    assert.equal(first.ok, true)
    assert.equal(githubRow(first.value).state, 'error')
    assert.equal(mounts.length, 1)
    assert.equal((await call(ctx, 'state', {})).value.connectorRequests.m1[0].status, 'pending')

    // Reconnecting must force a remount even though the fingerprint is unchanged, settling the request.
    const second = await call(ctx, 'connector-connect', reconnect)
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(githubRow(second.value).state, 'ready')
    assert.equal(mounts.length, 2)
    const state = (await call(ctx, 'state', {})).value
    assert.equal(state.connectorRequests.m1[0].status, 'connected')
  }
})
