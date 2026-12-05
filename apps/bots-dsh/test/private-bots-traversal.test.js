import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  walkRealPosixSync,
  matchGlobSegment,
  globSegmentCouldMatch,
  globPathCouldMatch,
  install as installPrivateBots,
} from '../src/host/private-bots.js'
import { createSecretRefs } from '../src/host/secret-refs.js'
import { fakeContext } from './fake-ctx.js'

test('walkRealPosixSync resolves symlinks before collapsing .. segments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'walk-real-'))
  const realOuter = join(dir, 'real-outer')
  const privateTarget = join(realOuter, 'vault-area')
  const decoyBase = join(dir, 'workspace', 'sub')
  mkdirSync(privateTarget, { recursive: true })
  mkdirSync(decoyBase, { recursive: true })
  writeFileSync(join(realOuter, '.env'), 'SECRET=1')
  const escapeLink = join(decoyBase, 'escape-link')
  symlinkSync(privateTarget, escapeLink)

  // Raw string traversal before path.join collapses `..`: symlink resolves to realOuter first!
  const traversed = `${escapeLink}/../.env`
  assert.equal(resolve(traversed), join(decoyBase, '.env'))
  assert.equal(walkRealPosixSync(traversed), walkRealPosixSync(join(realOuter, '.env')))

  rmSync(dir, { recursive: true, force: true })
})

test('glob matching handles wildcards, character classes, and ** in linear time', () => {
  assert.equal(matchGlobSegment('*.env', 'prod.env'), true)
  assert.equal(matchGlobSegment('.env*', '.env.local'), true)
  assert.equal(matchGlobSegment('sec[a-z]et', 'secret'), true)
  assert.equal(matchGlobSegment('sec[!r]et', 'secret'), false)
  assert.equal(globSegmentCouldMatch('{foo,bar}*', 'barbaz'), true)
  assert.equal(globPathCouldMatch(['workspace', '**', '*.txt'], ['workspace', 'a', 'b', 'note.txt']), true)
  assert.equal(globPathCouldMatch(['workspace', '*', '.env'], ['workspace', 'sub', '.env']), true)
  assert.equal(globPathCouldMatch(['other', '*'], ['workspace', 'sub']), false)
  // Pathological repetition completes quickly without backtracking hang.
  assert.equal(matchGlobSegment('*a*a*a*a*a*a*a*b', 'a'.repeat(200)), false)
})

test('private-bots fences .env, secret-refs, secret-files, glob symlinks, and symlink-.. traversals', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pb-harden-'))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const spaces = join(root, 'spaces')
  const pubWork = join(spaces, 'pub-work')
  const privWork = join(spaces, 'priv-work')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(pubWork, { recursive: true })
  mkdirSync(privWork, { recursive: true })

  writeFileSync(join(home, '.env'), 'HOST_SECRET=1')
  writeFileSync(join(dshHome, '.env'), 'DSH_SECRET=1')
  writeFileSync(join(dshHome, '.credentials.yaml'), 'token: x')
  writeFileSync(join(privWork, 'notes.txt'), 'diary private')
  writeFileSync(join(privWork, '.env'), 'DIARY_SECRET=1')

  // Workspace symlink pointing inside private Bot's subfolder, plus `..` escape attempt.
  const nestedPriv = join(privWork, 'sub')
  mkdirSync(nestedPriv, { recursive: true })
  symlinkSync(nestedPriv, join(pubWork, 'jump'))

  // Ephemeral secret-refs & secret-files for priv vs pub.
  const refs = createSecretRefs({ dir: home })
  const issued = refs.issueRef({ value: 'ref-secret-val', name: 'T', botId: 'priv' })
  const privFile = refs.savePastedFile({ value: 'priv-file-val', name: 'K', botId: 'priv' })
  const pubFile = refs.savePastedFile({ value: 'pub-file-val', name: 'K2', botId: 'pub' })
  const opFile = refs.savePastedFile({ value: 'op-file-val', name: 'OP', botId: '_op' })
  t.after(() => {
    refs.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const ctx = fakeContext()
  const bots = {
    pub: { id: 'pub', name: 'Public', workDir: pubWork, private: false },
    priv: { id: 'priv', name: 'Private', workDir: privWork, private: true },
  }
  const rt = {
    ctx,
    home,
    dshHome,
    statePath: join(home, 'state.json'),
    state: { bots, rooms: {} },
    botOf: id => bots[id],
    selfOf: id => id,
    chatOf: id => id,
    groupSessionsOf: () => [],
    teamFolder: () => pubWork,
    defaultTeamFolder: () => pubWork,
    workDirOf: ({ botId }) => bots[botId]?.workDir,
    sessionFolder: session => bots[session?.id]?.workDir ?? pubWork,
    realBeyond: async p => walkRealPosixSync(p),
    teamTools: [],
    onReply: () => () => {},
    deliver: async () => {},
    warn: () => {},
  }
  installPrivateBots(rt)

  const execTool = (botId, name, args) => {
    const exec = {
      name,
      arguments: args,
      agent: { id: botId, session: { id: botId, header: { cwd: bots[botId].workDir } } },
    }
    const hooks = [...(ctx.listeners.get('tools/execute') ?? [])]
    const next = i => () => (i < hooks.length ? hooks[i](exec, next(i + 1)) : 'RAN')
    return next(0)()
  }

  // 1. symlink/.. traversal into private Bot's .env and notes is blocked.
  await assert.rejects(execTool('pub', 'read', { file_path: `${join(pubWork, 'jump')}/../.env` }), /private Bot/i)
  await assert.rejects(execTool('pub', 'bash', { command: `cat ${join(pubWork, 'jump')}/../notes.txt` }), /private Bot/i)

  // 2. Glob across workspace symlink pointing into private Bot is blocked.
  await assert.rejects(execTool('pub', 'glob', { path: pubWork, pattern: '**/*' }), /private Bot/i)
  await assert.rejects(execTool('pub', 'glob', { path: spaces, pattern: '*/notes.txt' }), /private Bot/i)

  // 3. Host .env, dshHome .env, .credentials.yaml, secret-refs, and _op secret-files blocked for ALL bots.
  await assert.rejects(execTool('pub', 'read', { file_path: join(home, '.env') }), /host/i)
  await assert.rejects(execTool('priv', 'read', { file_path: join(home, '.env') }), /host/i)
  await assert.rejects(execTool('pub', 'read', { file_path: join(dshHome, '.env') }), /host/i)
  await assert.rejects(execTool('pub', 'read', { file_path: join(dshHome, '.credentials.yaml') }), /host/i)
  await assert.rejects(execTool('pub', 'read', { file_path: join(refs.refsDir, `${issued.token}.json`) }), /host/i)
  await assert.rejects(execTool('pub', 'read', { file_path: opFile.path }), /host/i)
  await assert.rejects(execTool('pub', 'read', { file_path: privFile.path }), /host/i)
  await assert.rejects(execTool('pub', 'write', { file_path: pubFile.path, content: 'overwrite' }), /host/i)

  // 4. Bot can still read its OWN delivery:'file' temp secret file!
  assert.equal(await execTool('pub', 'read', { file_path: pubFile.path }), 'RAN')
  assert.equal(await execTool('priv', 'read', { file_path: privFile.path }), 'RAN')

  // 5. Relative `..` glob traversals into private Bot workspace and host secret-refs/home are blocked.
  await assert.rejects(execTool('pub', 'glob', { pattern: '../priv-work/*' }), /private Bot/i)
  await assert.rejects(execTool('pub', 'glob', { pattern: '../priv-*' }), /private Bot/i)
  await assert.rejects(execTool('pub', 'glob', { pattern: 'jump/../*' }), /private Bot/i)
  await assert.rejects(execTool('pub', 'glob', { pattern: '../../home/*' }), /host/i)
  await assert.rejects(execTool('pub', 'glob', { pattern: '../../home/secret-refs/*' }), /host/i)

  // 6. Brace expansion past 16 alternatives does not silently drop trailing alternatives or bypass glob checks.
  const twenty = `{${Array.from({ length: 19 }, (_, i) => `dir${i}`).join(',')},priv-work}`
  assert.equal(globSegmentCouldMatch(twenty, 'priv-work'), true)
  const overCap = `{${Array.from({ length: 70 }, (_, i) => `d${i}`).join(',')},priv-work}`
  assert.equal(globSegmentCouldMatch(overCap, 'priv-work'), true)
  await assert.rejects(execTool('pub', 'glob', { path: spaces, pattern: `${twenty}/*` }), /private Bot/i)
})
