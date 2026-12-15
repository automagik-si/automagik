// omni.openWorkspaceFile: other plugins (Workit's DSH plugin among them) open a Session's
// workspace file in DSH's right column. The address is DSH's dsh-resource://file/session/…
// grammar, and only a relative path inside the workspace is accepted.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { sessionFileAddress, workspaceFileOpener } from '../src/client/workspace-file.js'
import { browserFixture, source } from './onboarding-gate.test.js'

const PREFIX = 'dsh-resource://file/session/'

test('a workspace-relative path becomes DSH\'s session file address, segment by segment', () => {
  assert.equal(sessionFileAddress('s1', '.workit/docs/report.docx'), `${PREFIX}s1/.workit/docs/report.docx`)
  assert.equal(sessionFileAddress('s1', 'dir/my file #1?.xlsx'), `${PREFIX}s1/dir/my%20file%20%231%3F.xlsx`)
  assert.equal(sessionFileAddress('s1', 'nested\\doc.md'), `${PREFIX}s1/nested/doc.md`)
  assert.equal(sessionFileAddress('s1', './a/./b//c.md'), `${PREFIX}s1/a/b/c.md`)
  assert.equal(sessionFileAddress('s1', '././x.md'), `${PREFIX}s1/x.md`)
  // As DSH encodes: `:` stays literal, everything else is component-encoded, the id included.
  assert.equal(sessionFileAddress('s1', 'notes/a:b.md'), `${PREFIX}s1/notes/a:b.md`)
  assert.equal(sessionFileAddress('team/s 1', 'café/ü.md'), `${PREFIX}team%2Fs%201/caf%C3%A9/%C3%BC.md`)
})

test('absolute, drive, traversal, control-character and empty inputs are refused', () => {
  for (const path of [
    '', '.', './', '/', '//', '/etc/passwd', '\\\\server\\share\\x.md', '\\x.md', 'C:\\x.md', 'c:x.md', 'C:/x.md',
    '..', '../x.md', 'a/../../x.md', 'a\\..\\x.md', 'a/..', 'a/\u0000b.md', 'a\nb.md', 'a\u007fb.md', 'a\tb.md',
    'a/\ud800.md',
  ]) {
    assert.equal(sessionFileAddress('s1', path), null, JSON.stringify(path))
  }
  for (const id of ['', 'a\nb', '\u0000', 'x\u007f', '\udfff']) assert.equal(sessionFileAddress(id, 'a.md'), null, JSON.stringify(id))
  for (const value of [undefined, null, 1, {}, ['a.md'], new String('a.md')]) {
    assert.equal(sessionFileAddress(value, 'a.md'), null)
    assert.equal(sessionFileAddress('s1', value), null)
  }
})

test('a drive behind leading `.` segments is refused as a drive, a later colon is not', () => {
  const DOTTED_DRIVES = ['./C:/example.docx', '././c:/a/b', '.\\C:\\a.docx', './C:relative.docx', './/./Z:x', './/C:']
  for (const path of DOTTED_DRIVES) assert.equal(sessionFileAddress('s1', path), null, JSON.stringify(path))
  const opened = []
  const open = workspaceFileOpener(() => ({ openResource: (...args) => { opened.push(args) } }))
  for (const path of DOTTED_DRIVES) assert.equal(open('s1', path), false, JSON.stringify(path))
  assert.equal(opened.length, 0, 'no dotted drive reaches openResource')
  // A colon in a later segment, or a segment that only starts with letters, stays a file name.
  assert.equal(sessionFileAddress('s1', './notes/C:x.md'), `${PREFIX}s1/notes/C:x.md`)
  assert.equal(sessionFileAddress('s1', './ab:c.md'), `${PREFIX}s1/ab:c.md`)
})

test('the opener hands the address and options to openResource, and answers false instead of throwing', () => {
  const opened = []
  const column = { openResource: (address, options) => { opened.push([address, options]) } }
  const open = workspaceFileOpener(() => column)
  const options = { destination: 'sidebar' }
  assert.equal(open('s1', '.workit/docs/report.docx', options), true)
  assert.equal(open('s1', 'dir/my file #1?.xlsx'), true)
  assert.deepEqual(opened, [
    [`${PREFIX}s1/.workit/docs/report.docx`, options],
    [`${PREFIX}s1/dir/my%20file%20%231%3F.xlsx`, undefined],
  ])
  assert.equal(opened[0][1], options, 'the options object is passed as given')

  opened.length = 0
  for (const [id, path] of [['s1', '../x.md'], ['s1', '/abs.md'], ['s1', 'C:\\x.md'], ['', 'a.md'], ['s1', 'a\u0000.md'], ['s1', '']]) {
    assert.equal(open(id, path), false)
  }
  assert.deepEqual(opened, [], 'a refused path never reaches the column')

  for (const missing of [() => undefined, () => null, () => ({}), () => ({ openResource: 'no' }), () => { throw new Error('gone') }]) {
    assert.equal(workspaceFileOpener(missing)('s1', 'a.md'), false)
  }
  const refusing = workspaceFileOpener(() => ({ openResource: () => { throw new Error('no type opens this address') } }))
  assert.equal(refusing('s1', 'a.md'), false)
})

test('omni.openWorkspaceFile reaches the right column only while the surface is up', async t => {
  const browser = browserFixture(t)
  const { window, load, cleanups } = browser
  if (window.document.readyState !== 'complete') {
    await new Promise(resolve => window.addEventListener('load', resolve, { once: true }))
  }
  let client
  window.__ModuleLoader__ = { load: ({ id, factory }) => {
    if (id === '@automagik/bots-dsh') client = factory(name => browser.seeds[name] ?? load(name))
  } }
  browser.evaluate(readFileSync(new URL('../client.js', import.meta.url), 'utf8'))
  assert.equal(client.omni.openWorkspaceFile('s1', 'a.md'), false, 'no surface, no column')

  const opened = []
  const sidebarRight = { openResource: (address, options) => { opened.push({ address, options }) } }
  const disposers = []
  const ctx = new browser.seeds['@deepseek-ai/cordis'].Context()
  cleanups.push(() => ctx.fiber.dispose())
  client.apply({
    sessions: { list: source({ phase: 'ready', byId: {} }) },
    uiWorkspace: {},
    layout: { panelInfo: source({}) },
    theme: { overrideTokens: () => () => {} },
    slots: { inject: () => () => {} },
    get: name => (name === 'sidebarRight' ? sidebarRight : undefined),
    inject: () => ({ dispose() {} }),
    effect(fn, label) {
      if (label === 'ds-bot: right column for other Omni plugins') disposers.push(fn())
    },
  })
  assert.equal(disposers.length, 1)
  assert.equal(client.omni.openWorkspaceFile('session-a', '.workit/docs/report.docx', { destination: 'float' }), true)
  assert.equal(client.omni.openWorkspaceFile('session-a', '../escape.md'), false)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].address, `${PREFIX}session-a/.workit/docs/report.docx`)
  assert.equal(opened[0].options.destination, 'float')

  for (const dispose of disposers) dispose?.()
  assert.equal(client.omni.openWorkspaceFile('session-a', 'a.md'), false, 'disposed: the column is not reached')
  assert.equal(opened.length, 1)
})
