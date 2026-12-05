import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { findCommand, searchPath } from '../src/host/agents.js'

const windowsHome = 'C:\\Users\\Ada'
const windowsEnv = {
  APPDATA: `${windowsHome}\\AppData\\Roaming`,
  LOCALAPPDATA: `${windowsHome}\\AppData\\Local`,
}
const npmDir = `${windowsEnv.APPDATA}\\npm`
const winGetDir = `${windowsEnv.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`
const windowsDefaults = [
  `${windowsHome}\\.local\\bin`,
  `${windowsHome}\\.claude\\local`,
  `${windowsHome}\\.npm-global\\bin`,
  `${windowsHome}\\.bun\\bin`,
  `${windowsHome}\\.volta\\bin`,
  `${windowsHome}\\.cargo\\bin`,
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
]

test('Windows reads Path in order and appends the npm and WinGet directories', () => {
  const env = { ...windowsEnv, Path: 'C:\\Tools;;D:/CLI Tools;' }
  assert.deepEqual(searchPath(env, windowsHome, 'win32'), [
    'C:\\Tools', 'D:/CLI Tools', ...windowsDefaults, npmDir, winGetDir,
  ])
  assert.deepEqual(searchPath({ ...env, PATH: '' }, windowsHome, 'win32'), [
    ...windowsDefaults, npmDir, winGetDir,
  ])
})

test('Windows keeps the first spelling of equivalent paths', () => {
  const inherited = [
    'C:/USERS/ADA/AppData/Roaming/NPM/',
    'D:\\Tools',
    'c:\\users\\ada\\appdata\\local\\microsoft\\winget\\LINKS\\',
  ]
  const env = { ...windowsEnv, PATH: [...inherited, 'd:/tools/'].join(';') }
  assert.deepEqual(searchPath(env, windowsHome, 'win32'), [...inherited, ...windowsDefaults])
})

test('Windows deduplication preserves drive and UNC roots', () => {
  const env = { PATH: 'C:\\;c:/;C:;\\\\Server\\Share\\;//server/share;\\;/' }
  assert.deepEqual(searchPath(env, windowsHome, 'win32'), [
    'C:\\', 'C:', '\\\\Server\\Share\\', '\\', ...windowsDefaults,
  ])
})

test('Windows adds each fallback only when its base is a nonblank string', () => {
  for (const [env, expected] of [
    [{ APPDATA: windowsEnv.APPDATA }, [npmDir]],
    [{ LOCALAPPDATA: windowsEnv.LOCALAPPDATA }, [winGetDir]],
    [{}, []],
    [{ APPDATA: '', LOCALAPPDATA: '' }, []],
    [{ APPDATA: ' \t', LOCALAPPDATA: ' ' }, []],
    [{ APPDATA: 42, LOCALAPPDATA: {} }, []],
  ]) {
    assert.deepEqual(searchPath(env, windowsHome, 'win32'), [...windowsDefaults, ...expected])
  }
})

test('POSIX splits PATH on colons and removes only exact duplicates', () => {
  const defaults = [
    '/home/ada/.local/bin',
    '/home/ada/.claude/local',
    '/home/ada/.npm-global/bin',
    '/home/ada/.bun/bin',
    '/home/ada/.volta/bin',
    '/home/ada/.cargo/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]
  const env = { ...windowsEnv, PATH: '/Tools:/tools:/Tools' }
  assert.deepEqual(searchPath(env, '/home/ada', 'linux'), ['/Tools', '/tools', ...defaults])
  assert.deepEqual(searchPath({ Path: '/ignored' }, '/home/ada', 'linux'), defaults)
})

test('findCommand finds Windows npm and WinGet tools and prefers PATH', { skip: process.platform === 'win32' ? false : 'needs Windows' }, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'acp search path-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = {
    PATH: join(home, 'bin'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
  }
  const npm = join(env.APPDATA, 'npm')
  const winGet = join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')
  for (const dir of [env.PATH, npm, winGet]) mkdirSync(dir, { recursive: true })

  const npmName = `${basename(home)}-npm`
  const winGetName = `${basename(home)}-winget`
  const cmd = join(npm, `${npmName}.cmd`)
  const exe = join(winGet, `${winGetName}.exe`)
  writeFileSync(cmd, '')
  writeFileSync(exe, '')
  assert.equal(findCommand(npmName, { env, home }), cmd)
  assert.equal(findCommand(winGetName, { env, home }), exe)

  const onPath = join(env.PATH, `${npmName}.cmd`)
  writeFileSync(onPath, '')
  assert.equal(findCommand(npmName, { env, home }), onPath)
})
