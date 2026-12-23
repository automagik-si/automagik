// #2635: profiles written under DSH 0.2.2-rc.2 hold full copies of its four agent presets. The
// fixtures are the profile patches writeShippedProfilePatch produced for app v3.203.5 (the last
// on DSH 0.2.2-rc.2) and for DSH 0.3.0-rc.2, from each release's own presets.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installProfile, mergeProfilePatch, reconcileSandboxRow } from '../src/dsh.js'
import { mergePatch } from '../src/profile-patch.mjs'

const yaml = createRequire(import.meta.url)('yaml')
const fixture = name => readFileSync(new URL(`fixtures/preset-upgrade/${name}`, import.meta.url), 'utf8')
const old = fixture('dsh-0.2.2-rc.2.patch.yml')
const shipped = fixture('dsh-0.3.0-rc.2.patch.yml')
const bot = '@automagik/bots-dsh'
const IDS = ['preset-standard', 'preset-ptc', 'preset-cordis', 'preset-minimal']
const RETIRED = /@deepseek-ai\/dsh-tool-(office|executor-ptc)/

// `!!js` values keep their tag here, so an expression never equals the same plain text.
const js = { tag: 'tag:yaml.org,2002:js', resolve: text => ({ js: text }) }
const parse = text => {
  const document = yaml.parseDocument(text, { customTags: [js] })
  // The first error only: diffing a long error list can exhaust the test's memory.
  assert.equal(document.errors.length, 0, document.errors[0]?.message)
  return document.toJS()
}
const presetIn = (text, id) => parse(text).findLast(row => row.id === id && row.config).config
const rowsOf = list => list.flatMap(row => [row, ...(row.group ? rowsOf(row.config) : [])])
const pluginIn = (text, preset, id) => rowsOf(presetIn(text, preset).plugins).find(row => row.id === id)
const others = text => parse(text).filter(row => !IDS.includes(row.id))

function edit(text, from, to) {
  assert.equal(text.split(from).length, 2, `one match expected for ${from}`)
  return text.replace(from, () => to)
}

// Change one preset's block and leave the other three as they are.
function inPreset(text, id, change) {
  const start = text.indexOf(`- id: ${id}\n`)
  const next = text.indexOf('\n- ', start)
  const end = next === -1 ? text.length : next + 1
  assert.notEqual(start, -1)
  return text.slice(0, start) + change(text.slice(start, end)) + text.slice(end)
}

// What an untouched profile must end with: the shipped presets, with the old `applyPatch: false`.
// DSH 0.3 mounts apply_patch when the key is absent, so an upgrade never drops it.
function expectedPreset(id) {
  const config = presetIn(shipped, id)
  if (id !== 'preset-minimal') config.plugins.find(row => row.id === 'tool-fs').config = { applyPatch: false }
  return config
}

function assertUpgraded(text) {
  for (const id of IDS) assert.deepEqual(presetIn(text, id), expectedPreset(id), id)
}

test('the fixtures are the two releases the upgrade crosses', () => {
  assert.equal(old.match(new RegExp(RETIRED, 'g')).length, 3)
  assert.doesNotMatch(shipped, RETIRED)
})

test('an app update moves the four presets to the new runtime and keeps the sandbox and owner rows', async t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-presets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runtime = join(root, 'runtime')
  const source = join(root, 'shipped')
  const packageAt = (dir, name, exports) => {
    const folder = join(dir, 'node_modules', name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'index.js'), 'export default {}\n')
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, exports, type: 'module' }))
  }
  const build = (id, patch) => {
    writeFileSync(join(source, '.build-id'), id)
    writeFileSync(join(source, 'cordis.patch.yml'), patch)
  }
  packageAt(source, bot, { './sandbox-local': './index.js' })
  for (const name of ['dsh-sandbox-local', 'dsh-sandbox']) packageAt(runtime, `@deepseek-ai/${name}`, { '.': './index.js' })
  writeFileSync(join(source, 'package.json'), '{}')
  build('old', old)
  const dshHome = join(root, 'dsh')
  const { target } = await installProfile({ dshHome, source })
  assert.ok(reconcileSandboxRow({ profile: target, runtime }))
  const file = join(target, 'cordis.patch.yml')
  const owner = '# My model.\n- id: provider\n  config: { model: my-model } # keep\n'
  const before = readFileSync(file, 'utf8') + owner
  writeFileSync(file, before)

  build('new', shipped)
  await installProfile({ dshHome, source })
  const after = readFileSync(file, 'utf8')
  assertUpgraded(after)
  assert.doesNotMatch(after, RETIRED)
  assert.deepEqual(others(after), others(before))
  assert.equal(parse(after).filter(row => row.id === 'sandbox').length, 1)
  assert.ok(after.endsWith(owner))
  assert.equal(reconcileSandboxRow({ profile: target, runtime }), null)

  build('newer', shipped)
  await installProfile({ dshHome, source })
  assert.equal(readFileSync(file, 'utf8'), after)
})

test('the read-scope adapters stay in every preset, also when the old copy still names the stock tools', () => {
  const stock = old.replaceAll(`${bot}/read-scope-files`, '@deepseek-ai/dsh-tool-fs')
    .replaceAll(`${bot}/read-scope-search`, '@deepseek-ai/dsh-tool-fs-search')
  for (const text of [old, stock]) {
    const merged = mergeProfilePatch(text, shipped)
    for (const id of IDS) {
      assert.equal(pluginIn(merged, id, 'tool-fs').name, `${bot}/read-scope-files`)
      if (id !== 'preset-minimal') assert.equal(pluginIn(merged, id, 'tool-fs-search').name, `${bot}/read-scope-search`)
    }
  }
})

test('an owner’s changes inside the presets survive, and a second merge changes nothing', () => {
  let text = inPreset(old, 'preset-standard', block => {
    block = edit(block, 'prefix: You are a coding agent powered by the {{model}} model.', 'prefix: Answer in Portuguese. # mine')
    block = edit(block, "        name: '@deepseek-ai/dsh-tool-office'\n",
      "        name: '@deepseek-ai/dsh-tool-office' # no documents\n        disabled: true\n        config: { maxImages: 5 }\n")
    block = edit(block, '          applyPatch: false\n', '          applyPatch: true\n')
    block = edit(block, "      - id: tool-schedule\n        name: '@deepseek-ai/dsh-tool-schedule'\n", '')
    return block + "      # My own tool.\n      - id: my-tool\n        name: my-tool\n"
  })
  text = inPreset(text, 'preset-ptc', block => {
    block = edit(block, '    order: 2\n', '    order: 9\n')
    return edit(block, "        name: '@deepseek-ai/dsh-skill-filesystem'\n",
      "        name: '@deepseek-ai/dsh-skill-filesystem'\n        config: { customSkillDirs: [my-skills] }\n")
  })
  text = inPreset(text, 'preset-cordis', block => edit(block, "        name: '@deepseek-ai/dsh-tool-skill'\n",
    "        name: '@deepseek-ai/dsh-tool-skill'\n        config: { excludedSkills: [] }\n"))
  const merged = mergeProfilePatch(text, shipped)

  assert.doesNotMatch(merged, RETIRED)
  const standard = expectedPreset('preset-standard')
  const row = id => standard.plugins.find(plugin => plugin.id === id)
  row('persona').config.prefix = 'Answer in Portuguese.'
  row('tool-fs').config.applyPatch = true
  Object.assign(row('tool-document'), { disabled: true, config: { maxImages: 5 } })
  standard.plugins = standard.plugins.filter(plugin => plugin.id !== 'tool-schedule')
  standard.plugins.push({ id: 'my-tool', name: 'my-tool' })
  assert.deepEqual(presetIn(merged, 'preset-standard'), standard)
  const ptc = expectedPreset('preset-ptc')
  ptc.order = 9
  ptc.plugins.find(plugin => plugin.id === 'skill-filesystem').config = { customSkillDirs: ['my-skills'] }
  assert.deepEqual(presetIn(merged, 'preset-ptc'), ptc)
  const cordis = expectedPreset('preset-cordis')
  cordis.plugins.find(plugin => plugin.id === 'tool-skill').config = { excludedSkills: [] }
  assert.deepEqual(presetIn(merged, 'preset-cordis'), cordis)
  for (const comment of ['# mine\n', '# no documents\n', '      # My own tool.\n']) assert.ok(merged.includes(comment), comment)
  assert.equal(mergeProfilePatch(merged, shipped), null)
})

test('a retired tool beside its replacement is dropped, and the replacement keeps the owner’s settings', () => {
  const own = "      - id: documents\n        name: '@deepseek-ai/dsh-tool-document'\n        config: { maxImages: 3 }\n"
  for (const first of [true, false]) {
    const text = inPreset(old, 'preset-ptc', block => {
      const at = first ? block.indexOf('      - id: tool-office\n') : block.length
      return block.slice(0, at) + own + block.slice(at)
    })
    const merged = mergeProfilePatch(text, shipped)
    assert.doesNotMatch(merged, RETIRED)
    const documents = rowsOf(presetIn(merged, 'preset-ptc').plugins).filter(row => row.name === '@deepseek-ai/dsh-tool-document')
    assert.deepEqual(documents, [{ id: 'documents', name: '@deepseek-ai/dsh-tool-document', config: { maxImages: 3 } }])
    assert.equal(mergeProfilePatch(merged, shipped), null)
  }
})

test('a comment closing a row keeps the rows after it intact', () => {
  const setting = '          # searchTimeoutMs: 60000\n'
  const commented = inPreset(old, 'preset-standard', block => edit(block, '          searchTimeoutMs: 60000\n', setting))
  const upgraded = mergeProfilePatch(commented, shipped)
  const standard = expectedPreset('preset-standard')
  standard.plugins.find(row => row.id === 'tool-web').config = { fetch: true }
  assert.deepEqual(presetIn(upgraded, 'preset-standard'), standard)
  assert.ok(upgraded.includes(setting))
  const name = "        name: '@deepseek-ai/dsh-tool-office'\n"
  const beside = inPreset(old, 'preset-standard', block => edit(block, name,
    `${name}        # disabled: true\n      - id: tool-document\n        name: '@deepseek-ai/dsh-tool-document'\n`))
  const dropped = mergeProfilePatch(beside, shipped)
  assertUpgraded(dropped)
  for (const text of [upgraded, dropped]) assert.equal(mergeProfilePatch(text, shipped), null)
})

test('an old stock value the owner anchored stays, with the rows that take it', () => {
  const text = inPreset(old, 'preset-ptc', block => {
    block = edit(block, "        name: '@deepseek-ai/dsh-plugin-manager/tools'\n        disabled: true\n",
      "        name: '@deepseek-ai/dsh-plugin-manager/tools'\n        disabled: &off true\n")
    return edit(block, "        name: '@deepseek-ai/dsh-plugin-market/tools'\n        disabled: true\n",
      "        name: '@deepseek-ai/dsh-plugin-market/tools'\n        disabled: *off\n")
  })
  const ptc = expectedPreset('preset-ptc')
  ptc.plugins.find(row => row.id === 'tool-plugin-manager').disabled = true
  const merged = mergeProfilePatch(text, shipped)
  assert.deepEqual(presetIn(merged, 'preset-ptc'), ptc)
  assert.equal(mergeProfilePatch(merged, shipped), null)
})

// The desktop merge and the server's read-scope merge take the same upgrade path.
const merges = [
  ['desktop', text => mergeProfilePatch(text, shipped)],
  ['read-scope', text => mergePatch(yaml, text, shipped, { readScopeOnly: true })],
]
const office = "        name: '@deepseek-ai/dsh-tool-office'\n"
const manager = "        name: '@deepseek-ai/dsh-plugin-manager/tools'\n        disabled: true\n"
const market = "        name: '@deepseek-ai/dsh-plugin-market/tools'\n        disabled: true\n"
const managerTakes = alias => text => inPreset(text, 'preset-ptc', block =>
  edit(block, manager, manager.replace('true', alias)))

test('an old stock value that follows an owner’s anchor elsewhere stays an alias', () => {
  const anchors = [
    ['on a kept row', text => inPreset(text, 'preset-standard', block => edit(block, market, market.replace('true', '&off true')))],
    ['on a renamed row', text => inPreset(text, 'preset-standard', block => edit(block, office, `${office}        disabled: &off true\n`))],
  ]
  for (const [where, anchor] of anchors) {
    const text = managerTakes('*off')(anchor(old))
    for (const [path, merge] of merges) {
      const label = `${where}, ${path}`
      const merged = merge(text)
      assert.doesNotMatch(merged, RETIRED, label)
      assert.match(merged, /\n {8}disabled: \*off\n/, label)
      const ptc = expectedPreset('preset-ptc')
      ptc.plugins.find(row => row.id === 'tool-plugin-manager').disabled = true
      assert.deepEqual(presetIn(merged, 'preset-ptc'), ptc, label)
      const standard = expectedPreset('preset-standard')
      if (where === 'on a renamed row') standard.plugins.find(row => row.id === 'tool-document').disabled = true
      assert.deepEqual(presetIn(merged, 'preset-standard'), standard, label)
      assert.equal(merge(merged), null, label)
    }
  }
})

test('what takes its value from a dropped retired row keeps that value', () => {
  const beside = (anchored, alias) => text => inPreset(text, 'preset-standard', block => edit(block, office,
    `${office}${anchored}      - id: tool-document\n        name: '@deepseek-ai/dsh-tool-document'\n${alias}`))
  const cases = [
    ['a switch', beside('        disabled: &docsOff true\n', '        disabled: *docsOff\n'), { disabled: true }],
    // A block value with comments and a literal string still fits where the alias stood.
    ['settings', beside('        config: &docsOff # mine\n          maxImages: 3 # mine too\n          note: |\n            two\n            lines\n',
      '        config: *docsOff\n'), { config: { maxImages: 3, note: 'two\nlines\n' } }],
    ['a literal string', beside('        config:\n          note: &docsOff |\n            two\n            lines\n',
      '        config:\n          note: *docsOff\n'), { config: { note: 'two\nlines\n' } }],
  ]
  for (const [what, change, settings] of cases) {
    // A second alias, in another preset, keeps the value too.
    const text = managerTakes(what === 'a switch' ? '*docsOff' : 'true')(change(old))
    for (const [path, merge] of merges) {
      const label = `${what}, ${path}`
      const merged = merge(text)
      assert.doesNotMatch(merged, RETIRED, label)
      const standard = expectedPreset('preset-standard')
      Object.assign(standard.plugins.find(row => row.id === 'tool-document'), settings)
      assert.deepEqual(presetIn(merged, 'preset-standard'), standard, label)
      const ptc = expectedPreset('preset-ptc')
      if (what === 'a switch') {
        ptc.plugins.find(row => row.id === 'tool-plugin-manager').disabled = true
      }
      assert.deepEqual(presetIn(merged, 'preset-ptc'), ptc, label)
      assert.equal(merge(merged), null, label)
    }
  }
})

test('a value taken from a dropped row keeps what it takes from another dropped row', () => {
  // The Tester's chain on 9e6f11a6: &settings, in a dropped row, holds *limit, whose anchor was dropped too.
  const document = "      - id: tool-document\n        name: '@deepseek-ai/dsh-tool-document'\n"
  const cases = [
    ['the chain', '{ maxImages: *limit }', { maxImages: 3 }],
    ['repeated aliases', '{ maxImages: *limit, again: *limit, size: &inner 2, more: *inner }',
      { maxImages: 3, again: 3, size: 2, more: 2 }],
  ]
  for (const [what, settings, config] of cases) {
    const text = inPreset(inPreset(old, 'preset-standard', block => edit(block, office,
      `${office}        config: { maxImages: &limit 3 }\n${document}`)), 'preset-ptc', block => edit(block, office,
      `${office}        config: &settings ${settings}\n${document}        config: *settings\n`))
    assert.deepEqual(pluginIn(text, 'preset-ptc', 'tool-document').config, config, what)
    for (const [path, merge] of merges) {
      const label = `${what}, ${path}`
      const merged = merge(text)
      assert.doesNotMatch(merged, RETIRED, label)
      const ptc = expectedPreset('preset-ptc')
      ptc.plugins.find(row => row.id === 'tool-document').config = config
      assert.deepEqual(presetIn(merged, 'preset-ptc'), ptc, label)
      for (const id of IDS.filter(id => id !== 'preset-ptc')) assert.deepEqual(presetIn(merged, id), expectedPreset(id), `${id}, ${label}`)
      assert.deepEqual(others(merged), others(text), label)
      assert.equal(merge(merged), null, label)
    }
  }
})

const ownRow = (id, config) => `      - id: ${id}\n        name: ${id}\n        config: ${config}\n`

test('anchors of one name in dropped and kept rows never swap values', () => {
  const row = ownRow
  const document = "      - id: tool-document\n        name: '@deepseek-ai/dsh-tool-document'\n        config: *cfg\n"
  const moved = '        config: { limit: &cap 3, docs: &cfg { maxImages: *cap } }\n'
  const around = (before, between, after) => inPreset(old, 'preset-standard', block => edit(block,
    `      - id: tool-office\n${office}`, `${before}      - id: tool-office\n${office}${moved}${between}${document}${after}`))
  // An earlier anchor of the same name: the taken value still follows its own.
  const reused = around(row('mine', '{ c: &cap 60000 }'), '', '')
  // A kept anchor of the same name between them, and a later alias that means that one.
  const shadowed = around('', row('kept', '{ c: &cap 7 }'), row('later', '{ n: *cap }'))
  assert.equal(pluginIn(reused, 'preset-standard', 'tool-document').config.maxImages, 3)
  assert.equal(pluginIn(shadowed, 'preset-standard', 'later').config.n, 7)
  // An alias inside the taken value that means an owner's anchor another one of the same name
  // stands before where the value goes.
  const hidden = inPreset(old, 'preset-standard', block => edit(block, `      - id: tool-office\n${office}`,
    `${row('mine', '{ c: &cap 3 }')}      - id: tool-office\n${office}        config: &cfg { maxImages: *cap }\n`
    + `${row('kept', '{ c: &cap 7 }')}${document}`))
  assert.equal(pluginIn(hidden, 'preset-standard', 'tool-document').config.maxImages, 3)
  // An anchor inside the taken value that other rows take too.
  const inner = inPreset(old, 'preset-standard', block => edit(block, office, `${office}        config: &cfg { size: &cap 2 }\n`
    + `${row('first', '{ n: *cap }')}${document}${row('last', '{ n: *cap }')}`))
  for (const [path, merge] of merges) {
    const merged = merge(reused)
    assert.doesNotMatch(merged, RETIRED, path)
    assert.deepEqual(pluginIn(merged, 'preset-standard', 'tool-document').config, { maxImages: 3 }, path)
    assert.deepEqual(pluginIn(merged, 'preset-standard', 'mine').config, { c: 60000 }, path)
    assert.equal(merge(merged), null, path)
    const unshadowed = merge(shadowed)
    assert.doesNotMatch(unshadowed, RETIRED, path)
    const values = { 'tool-document': { maxImages: 3 }, kept: { c: 7 }, later: { n: 7 } }
    for (const [id, config] of Object.entries(values)) {
      assert.deepEqual(pluginIn(unshadowed, 'preset-standard', id).config, config, `${id}, ${path}`)
    }
    for (const id of IDS.filter(id => id !== 'preset-standard')) assert.deepEqual(presetIn(unshadowed, id), expectedPreset(id), `${id}, ${path}`)
    assert.equal(merge(unshadowed), null, path)
    const seen = merge(hidden)
    assert.doesNotMatch(seen, RETIRED, path)
    for (const [id, config] of Object.entries({ mine: { c: 3 }, kept: { c: 7 }, 'tool-document': { maxImages: 3 } })) {
      assert.deepEqual(pluginIn(seen, 'preset-standard', id).config, config, `${id}, ${path}`)
    }
    assert.equal(merge(seen), null, path)
    const once = merge(inner)
    for (const id of ['first', 'last']) assert.deepEqual(pluginIn(once, 'preset-standard', id).config, { n: 2 }, `${id}, ${path}`)
    assert.deepEqual(pluginIn(once, 'preset-standard', 'tool-document').config, { size: 2 }, path)
    assert.equal(merge(once), null, path)
  }
})

test('regrouped, renamed and removed rows keep the owner’s layout', () => {
  const office = "      - id: tool-office\n        name: '@deepseek-ai/dsh-tool-office'\n"
  const grouped = "      - id: mine\n        name: cordis:group\n        group: true\n        config:\n"
    + "          - id: tool-office\n            name: '@deepseek-ai/dsh-tool-office'\n"
  const nested = mergeProfilePatch(inPreset(old, 'preset-ptc', block => edit(block, office, grouped)), shipped)
  assert.equal(pluginIn(nested, 'preset-ptc', 'mine').config[0].name, '@deepseek-ai/dsh-tool-document')

  const taken = "      - id: tool-document\n        name: my-documents\n"
  const kept = mergeProfilePatch(inPreset(old, 'preset-ptc', block => block + taken), shipped)
  assert.equal(pluginIn(kept, 'preset-ptc', 'tool-office').name, '@deepseek-ai/dsh-tool-document')
  assert.equal(pluginIn(kept, 'preset-ptc', 'tool-document').name, 'my-documents')

  const web = /      - id: tool-web\n[^]*?(?=      - id: )/
  const last = mergeProfilePatch(inPreset(old, 'preset-standard', block => block.replace(web, '')), shipped)
  assert.equal(presetIn(last, 'preset-standard').plugins.at(-1).id, 'tool-cordis')

  const cordis = "      - id: my-cordis\n        name: '@deepseek-ai/dsh-tool-cordis'\n"
  const own = mergeProfilePatch(inPreset(old, 'preset-standard', block => block + cordis), shipped)
  const found = presetIn(own, 'preset-standard').plugins.filter(row => row.name === '@deepseek-ai/dsh-tool-cordis')
  assert.deepEqual(found, [{ id: 'my-cordis', name: '@deepseek-ai/dsh-tool-cordis' }])
  for (const text of [nested, kept, last, own]) {
    assert.doesNotMatch(text, RETIRED)
    assert.equal(mergeProfilePatch(text, shipped), null)
  }
})

test('choices made after the upgrade are not undone by the next one', () => {
  let text = mergeProfilePatch(old, shipped)
  text = inPreset(text, 'preset-standard', block =>
    edit(block, "      - id: tool-cordis\n        name: '@deepseek-ai/dsh-tool-cordis'\n", ''))
  text = inPreset(text, 'preset-ptc', block =>
    edit(block, `        disabled: !!js "!ctx.get('profileContext')"\n`, '        disabled: true\n'))
  assert.equal(mergeProfilePatch(text, shipped), null)
  // An order alone is no sign of the old release: the owner may have set the old one again.
  const ptc = block => edit(edit(block, '    order: 3\n', '    order: 2\n'),
    `        disabled: !!js "!ctx.get('profileContext')"\n`, '        disabled: true\n')
  for (const text of [mergeProfilePatch(old, shipped), shipped]) {
    for (const [path, merge] of merges) assert.equal(merge(inPreset(text, 'preset-ptc', ptc)), null, path)
  }
})

test('a preset of the owner’s own and a shipped patch from the old runtime are left alone', () => {
  const mine = "- insert:\n    - id: preset-mine\n      name: '@deepseek-ai/dsh-agent-preset'\n      config:\n"
    + "        id: mine\n        order: 2\n        plugins:\n          - id: tool-office\n            name: '@deepseek-ai/dsh-tool-office'\n"
  const merged = mergeProfilePatch(old + mine, shipped)
  assert.ok(merged.endsWith(mine))
  assertUpgraded(merged)
  assert.equal(mergeProfilePatch(old, old), null)
})

test('CRLF, flow style and a preset registered by insert upgrade too', () => {
  const windows = mergeProfilePatch(old.replaceAll('\n', '\r\n'), shipped)
  assert.doesNotMatch(windows, /(?<!\r)\n/)
  assertUpgraded(windows)
  const document = yaml.parseDocument(old, { customTags: [{ tag: js.tag, resolve: text => text }] })
  const flow = document.toString({ collectionStyle: 'flow', lineWidth: 0 })
  assertUpgraded(mergeProfilePatch(flow, shipped))
  const start = old.indexOf('- id: preset-standard\n')
  const rows = old.slice(start).trimEnd().split('\n').map(line => `    ${line}`).join('\n')
  const inserted = mergeProfilePatch(`${old.slice(0, start)}- insert:\n${rows}`, shipped)
  const plugins = parse(inserted).flatMap(row => row.insert ?? [])
  for (const id of IDS) assert.deepEqual(plugins.find(plugin => plugin.id === id).config, expectedPreset(id))
  for (const text of [windows, inserted]) assert.equal(mergeProfilePatch(text, shipped), null)
})

test('the server’s read-scope merge repairs the same presets', () => {
  const merged = mergePatch(yaml, old, shipped, { readScopeOnly: true })
  assertUpgraded(merged)
  assert.deepEqual(others(merged), others(old))
})

// The Reviewer's, Tester's and Fixer's four blockers on 34e61659: rows two presets share, an
// explicit tag, and an anchored row in a flow list.
const officeRow = `      - id: tool-office\n${office}`
const documentRow = "      - id: tool-document\n        name: '@deepseek-ai/dsh-tool-document'\n"
const managerRow = `      - id: tool-plugin-manager\n${manager}`
const stockManager = "      - id: tool-plugin-manager\n        name: '@deepseek-ai/dsh-plugin-manager/tools'\n"
  + "        disabled: !!js \"!ctx.get('profileContext')\"\n"
const toFlow = text => yaml.parseDocument(text, { customTags: [{ tag: js.tag, resolve: value => value }] })
  .toString({ collectionStyle: 'flow', lineWidth: 0 })
const withPlugin = (id, preset, settings) => {
  const config = expectedPreset(id)
  Object.assign(rowsOf(config.plugins).find(row => row.id === preset), settings)
  return config
}

// The Fixer's fixture on 3f829536: tool-office, moved before tool-web, holds &cfg and an inner
// &cap 3; tool-web holds the owner's own &cap 60000, which PTC's tool-web takes, and tool-document
// stands where tool-office stood and takes *cfg.
const webRow = "      - id: tool-web\n        name: '@deepseek-ai/dsh-tool-web'\n        config:\n          fetch: true\n"
  + '          searchTimeoutMs: 60000\n'
const beforeWeb = (settings, web, ptcWeb) => inPreset(inPreset(old, 'preset-standard', block => edit(edit(block, officeRow,
  `${documentRow}        config: *cfg\n`), webRow, `${officeRow}        config: &cfg ${settings}\n${webRow.replace('60000', web)}`)),
'preset-ptc', block => edit(block, '          searchTimeoutMs: 60000\n', `          searchTimeoutMs: ${ptcWeb}\n`))
const shadowCases = [
  ['an inner anchor no alias follows', beforeWeb('{maxImages: &cap 3}', '&cap 60000', '*cap'),
    { maxImages: 3 }],
  ['its literal control', beforeWeb('{maxImages: 3}', '60000', '60000'), { maxImages: 3 }],
  ['an inner anchor an alias in the moved value follows', beforeWeb('{maxImages: &cap 3, again: *cap}', '&cap 60000', '*cap'),
    { maxImages: 3, again: 3 }],
  ['its literal control', beforeWeb('{maxImages: 3, again: 3}', '60000', '60000'), { maxImages: 3, again: 3 }],
  ['a free name past one the owner uses', beforeWeb('{maxImages: &cap 3, again: *cap, size: &cap2 4, more: *cap2}',
    '&cap 60000', '*cap'), { maxImages: 3, again: 3, size: 4, more: 4 }],
  ['its literal control', beforeWeb('{maxImages: 3, again: 3, size: 4, more: 4}', '60000', '60000'),
    { maxImages: 3, again: 3, size: 4, more: 4 }],
]

test('an inner anchor of a dropped row never stands for the owner’s own of the same name', () => {
  for (const [what, text, config] of shadowCases) {
    assert.deepEqual(pluginIn(text, 'preset-standard', 'tool-document').config, config, what)
    for (const id of ['preset-standard', 'preset-ptc']) assert.equal(pluginIn(text, id, 'tool-web').config.searchTimeoutMs, 60000, what)
    const results = merges.map(([path, merge]) => {
      const label = `${what}, ${path}`
      const merged = merge(text)
      assert.doesNotMatch(merged, RETIRED, label)
      const standard = expectedPreset('preset-standard')
      standard.plugins.find(row => row.id === 'tool-document').config = config
      assert.deepEqual(presetIn(merged, 'preset-standard'), standard, label)
      for (const id of IDS.filter(id => id !== 'preset-standard')) assert.deepEqual(presetIn(merged, id), expectedPreset(id), `${id}, ${label}`)
      assert.deepEqual(others(merged), others(text), label)
      assert.equal(merge(merged), null, label)
      return merged
    })
    assert.equal(results[0], results[1], what)
  }
})

// The Fixer's fixture on 68224ed6: the same move, PTC left as shipped, and a setting outside the
// presets whose *cap means tool-web's &cap. The upgrade leaves that alias as text, so the copy's
// &cap must not take it, also when the two hold the same number.
const outsideWeb = '- {id: custom-web, config: {searchTimeoutMs: *cap}}\n'
const outsideCases = [
  ['60000/3', beforeWeb('{maxImages: &cap 3}', '&cap 60000', '60000') + outsideWeb, 60000],
  ['7/3', beforeWeb('{maxImages: &cap 3}', '&cap 7', '60000') + outsideWeb, 7],
  ['3/3', beforeWeb('{maxImages: &cap 3}', '&cap 3', '60000') + outsideWeb, 3],
  ['3/3 without the first &cap', beforeWeb('{maxImages: 3}', '&cap 3', '60000') + outsideWeb, 3],
].flatMap(([what, text, timeout]) => [[`${what}, block`, text, timeout], [`${what}, flow`, toFlow(text), timeout]])
const presetNode = (document, preset, id, key) => document.contents.items
  .findLast(row => row.get('id') === preset && row.has('config')).getIn(['config', 'plugins'], true).items
  .find(row => row.get('id') === id).getIn(['config', key], true)

function assertOutsideKept(label, merged, timeout) {
  const document = yaml.parseDocument(merged, { customTags: [js] })
  const alias = document.contents.items.at(-1).getIn(['config', 'searchTimeoutMs'], true)
  assert.ok(yaml.isAlias(alias), label)
  assert.equal(alias.resolve(document), presetNode(document, 'preset-standard', 'tool-web', 'searchTimeoutMs'), label)
  assert.equal(merged.split('&cap ').length, 2, label)
  assert.deepEqual(others(merged).at(-1), { id: 'custom-web', config: { searchTimeoutMs: timeout } }, label)
  // The owner's next change to tool-document's images leaves the outside timeout as it was.
  const five = edit(merged, 'config: {maxImages: 3}', 'config: {maxImages: 5}')
  assert.deepEqual(pluginIn(five, 'preset-standard', 'tool-document').config, { maxImages: 5 }, label)
  assert.equal(others(five).at(-1).config.searchTimeoutMs, timeout, label)
  assert.equal(pluginIn(five, 'preset-standard', 'tool-web').config.searchTimeoutMs, timeout, label)
}

test('an outside alias the upgrade keeps as text still names the anchor it named', () => {
  for (const [what, text, timeout] of outsideCases) {
    assert.equal(others(text).at(-1).config.searchTimeoutMs, timeout, what)
    const results = merges.map(([path, merge]) => {
      const label = `${what}, ${path}`
      const merged = merge(text)
      assert.doesNotMatch(merged, RETIRED, label)
      const standard = expectedPreset('preset-standard')
      standard.plugins.find(row => row.id === 'tool-document').config = { maxImages: 3 }
      standard.plugins.find(row => row.id === 'tool-web').config.searchTimeoutMs = timeout
      assert.deepEqual(presetIn(merged, 'preset-standard'), standard, label)
      for (const id of IDS.filter(id => id !== 'preset-standard')) assert.deepEqual(presetIn(merged, id), expectedPreset(id), `${id}, ${label}`)
      assert.deepEqual(others(merged), others(text), label)
      assertOutsideKept(label, merged, timeout)
      assert.equal(merge(merged), null, label)
      return merged
    })
    assert.equal(results[0], results[1], what)
  }
})

// The Reviewer's fixture on 68224ed6: the same move, tool-web's fetch holds the owner's &cap, and
// PTC's tool-office row sits in a group whose switch takes *cap, tool-web's. The moved copy of the
// inner &cap lands after tool-web's before PTC is upgraded, so PTC must still read its group as
// on and drop tool-office from it in the first pass. Each case has a literal control.
const groupedOffice = group => `      - id: own\n        name: 'cordis:group'\n        group: ${group}\n        config:\n`
  + "          - id: tool-office\n            name: '@deepseek-ai/dsh-tool-office'\n"
const switchedGroup = (settings, fetch, group, ptcFetch = 'true') => inPreset(inPreset(old, 'preset-standard', block => edit(
  edit(block, officeRow, `${documentRow}        config: *cfg\n`), webRow, `${officeRow}        config: &cfg ${settings}\n`
  + webRow.replace('fetch: true', `fetch: ${fetch}`))), 'preset-ptc', block => edit(edit(block, officeRow, groupedOffice(group)),
  '          fetch: true\n', `          fetch: ${ptcFetch}\n`))
const capTaken = '{maxImages: &cap 3, again: *cap, size: &cap2 4, more: *cap2}'
const groupCases = [
  ['the Reviewer’s group switch', switchedGroup('{maxImages: &cap 3}', '&cap !!bool true', '*cap'),
    switchedGroup('{maxImages: 3}', '!!bool true', 'true'), { maxImages: 3 }],
  ['the same switch without the tag', switchedGroup('{maxImages: &cap 3}', '&cap true', '*cap'),
    switchedGroup('{maxImages: 3}', 'true', 'true'), { maxImages: 3 }],
  ['the switch and PTC’s fetch both taking it', switchedGroup('{maxImages: &cap 3}', '&cap true', '*cap', '*cap'),
    switchedGroup('{maxImages: 3}', 'true', 'true'), { maxImages: 3 }],
  ['the switch beside a moved &cap an alias follows, with &cap2 taken', switchedGroup(capTaken, '&cap true', '*cap'),
    switchedGroup('{maxImages: 3, again: 3, size: 4, more: 4}', 'true', 'true'), { maxImages: 3, again: 3, size: 4, more: 4 }],
].flatMap(([what, text, control, config]) => [
  [`${what}, block`, text, control, config],
  [`${what}, flow`, toFlow(text), toFlow(control), config],
])
const ptcGrouped = () => {
  const config = expectedPreset('preset-ptc')
  config.plugins.splice(config.plugins.findIndex(row => row.id === 'tool-document'), 1, { id: 'own', name: 'cordis:group',
    group: true, config: [{ id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' }] })
  return config
}

function assertGroupKept(label, merged, config) {
  assert.doesNotMatch(merged, RETIRED, label)
  const standard = expectedPreset('preset-standard')
  standard.plugins.find(row => row.id === 'tool-document').config = config
  assert.deepEqual(presetIn(merged, 'preset-standard'), standard, label)
  assert.deepEqual(presetIn(merged, 'preset-ptc'), ptcGrouped(), label)
  for (const id of ['preset-cordis', 'preset-minimal']) assert.deepEqual(presetIn(merged, id), expectedPreset(id), `${id}, ${label}`)
  // Each alias still names tool-web's fetch, and the owner's next change to tool-document's images
  // moves nothing else.
  const document = yaml.parseDocument(merged, { customTags: [js] })
  const fetch = presetNode(document, 'preset-standard', 'tool-web', 'fetch')
  const ptc = document.contents.items.findLast(row => row.get('id') === 'preset-ptc' && row.has('config'))
  const switches = [ptc.getIn(['config', 'plugins'], true).items.find(row => row.get('id') === 'own').get('group', true),
    presetNode(document, 'preset-ptc', 'tool-web', 'fetch')].filter(node => yaml.isAlias(node))
  for (const alias of switches) assert.equal(alias.resolve(document), fetch, label)
  presetNode(document, 'preset-standard', 'tool-document', 'maxImages').value = 5
  const five = document.toJS()
  const plugins = id => rowsOf(five.findLast(row => row.id === id && row.config).config.plugins)
  assert.equal(plugins('preset-standard').find(row => row.id === 'tool-document').config.maxImages, 5, label)
  assert.equal(plugins('preset-standard').find(row => row.id === 'tool-web').config.fetch, true, label)
  assert.equal(plugins('preset-ptc').find(row => row.id === 'own').group, true, label)
  assert.equal(plugins('preset-ptc').find(row => row.id === 'tool-web').config.fetch, true, label)
}

test('a group switch that takes an owner’s anchor a moved one shares a name with is read as written', () => {
  for (const [what, text, control, config] of groupCases) {
    assert.deepEqual(parse(text), parse(control), what)
    assert.equal(rowsOf(presetIn(text, 'preset-ptc').plugins).find(row => row.id === 'own').group, true, what)
    const results = merges.map(([path, merge]) => {
      const label = `${what}, ${path}`
      const merged = merge(text)
      assertGroupKept(label, merged, config)
      assert.equal(merged.split('&cap ').length, 2, label)
      assert.deepEqual(others(merged), others(text), label)
      assert.equal(merge(merged), null, label)
      const literal = merge(control)
      assertGroupKept(`control, ${label}`, literal, config)
      assert.deepEqual(parse(merged), parse(literal), label)
      return merged
    })
    assert.equal(results[0], results[1], what)
  }
})

const sharedCases = [
  // 1. A retired row another preset takes by alias leaves both presets in the first pass.
  ['a retired row a later preset takes by alias', inPreset(inPreset(old, 'preset-standard', block => edit(block, officeRow,
    `      - &docs\n        id: tool-office\n${office}        disabled: true\n${documentRow}`)),
  'preset-ptc', block => edit(block, officeRow, '      - *docs\n')),
  { 'preset-ptc': withPlugin('preset-ptc', 'tool-document', { disabled: true }) }, []],
  ['a retired row a later preset takes by alias, beside its own replacement', inPreset(inPreset(old, 'preset-standard',
    block => edit(block, officeRow, `      - &docs\n        id: tool-office\n${office}        disabled: true\n`)),
  'preset-ptc', block => edit(block, officeRow, `      - *docs\n${documentRow}`)),
  { 'preset-standard': withPlugin('preset-standard', 'tool-document', { disabled: true }) }, ['      - &docs\n        id: tool-document\n']],
  ['a retired name a later preset takes by alias', inPreset(inPreset(old, 'preset-standard', block => edit(block, office,
    `        name: &pkg '@deepseek-ai/dsh-tool-office'\n${documentRow}`)), 'preset-ptc', block => edit(block, office, '        name: *pkg\n')),
  {}, []],
  // 2. An old stock value on a row two presets share is the owner's.
  ['a switch two presets share', inPreset(inPreset(old, 'preset-standard', block => edit(block, stockManager,
    `      - &mgr\n        id: tool-plugin-manager\n${manager}`)), 'preset-ptc', block => edit(block, managerRow, '      - *mgr\n')),
  {
    'preset-standard': withPlugin('preset-standard', 'tool-plugin-manager', { disabled: true }),
    'preset-ptc': withPlugin('preset-ptc', 'tool-plugin-manager', { disabled: true }),
  }, ['      - *mgr\n']],
  ['a switch a later preset takes from the old one', inPreset(inPreset(old, 'preset-ptc', block => edit(block, managerRow,
    `      - &mgr\n        id: tool-plugin-manager\n${manager}`)), 'preset-cordis', block => edit(block, stockManager, '      - *mgr\n')),
  {
    'preset-ptc': withPlugin('preset-ptc', 'tool-plugin-manager', { disabled: true }),
    'preset-cordis': withPlugin('preset-cordis', 'tool-plugin-manager', { disabled: true }),
  }, ['      - *mgr\n']],
  // 3. An explicit tag keeps the owner's value, and never gets a second tag.
  ['an explicitly tagged old value', inPreset(old, 'preset-ptc', block => edit(block, manager, manager.replace('true', '!!bool true'))),
    { 'preset-ptc': withPlugin('preset-ptc', 'tool-plugin-manager', { disabled: true }) }, ['        disabled: !!bool true\n']],
  // 4. An anchored row cut from a flow list takes its anchor with it.
  ['an anchored row in a flow list', toFlow(inPreset(old, 'preset-standard', block => edit(block, officeRow,
    `      - &office\n        id: tool-office\n${office}${documentRow}`))), {}, []],
  ['an anchored row in a flow list that a later preset takes', toFlow(inPreset(inPreset(old, 'preset-standard',
    block => edit(block, officeRow, `      - &office\n        id: tool-office\n${office}        disabled: &off true\n${documentRow}`
      + '        disabled: *off\n')), 'preset-ptc', block => edit(block, officeRow, '      - *office\n'))),
  {
    'preset-standard': withPlugin('preset-standard', 'tool-document', { disabled: true }),
    'preset-ptc': withPlugin('preset-ptc', 'tool-document', { disabled: true }),
  }, []],
]

// The preservation blockers on ca75e8f3: a retired row an alias brings into a preset that ships no
// replacement, a shared name or row the upgrade must not double or take another row's id for, and
// a value a setting outside the presets takes, which keeps what the owner wrote.
const documentName = '@deepseek-ai/dsh-tool-document'
const presetWith = (id, change) => {
  const config = expectedPreset(id)
  change(config.plugins)
  return config
}
const rowsBefore = (at, ...rows) => list => list.splice(list.findIndex(row => row.id === at), 0, ...rows)
// The shared row keeps its id when the replacement's id is taken in a preset that holds it.
const keepsId = (settings, ...after) => list => list.splice(list.findIndex(row => row.id === 'tool-document'), 1,
  { id: 'tool-office', name: documentName, ...settings }, ...after)
const outside = alias => `- id: owner\n  config: { kept: ${alias} }\n`
const sharedOffice = settings => `      - &docs\n        id: tool-office\n${office}${settings}`
const mine = "{id: tool-document, name: my-documents}"
sharedCases.push(
  // 1. A retired row an alias takes into presets that ship no replacement.
  ['a retired row cordis and minimal take by alias', inPreset(inPreset(inPreset(old, 'preset-standard', block => edit(block,
    officeRow, sharedOffice(documentRow))), 'preset-cordis', block => edit(block, '      - id: present\n', '      - *docs\n      - id: present\n')),
  'preset-minimal', block => edit(block, '      - id: persona\n', '      - *docs\n      - id: persona\n')), {
    'preset-cordis': presetWith('preset-cordis', rowsBefore('present', { id: 'tool-document', name: documentName })),
    'preset-minimal': presetWith('preset-minimal', rowsBefore('persona', { id: 'tool-document', name: documentName })),
  }, []],
  // 2. A name that follows a renamed row's anchor still names the retired tool for its own row.
  ['a retired name a later preset with its own switched-off replacement takes by alias', inPreset(inPreset(old,
    'preset-standard', block => edit(block, office, "        name: &pkg '@deepseek-ai/dsh-tool-office'\n")),
  'preset-ptc', block => edit(block, office, `        name: *pkg\n${documentRow}        disabled: true\n`)),
  { 'preset-ptc': withPlugin('preset-ptc', 'tool-document', { disabled: true }) }, ["name: &pkg '@deepseek-ai/dsh-tool-document'"]],
  // 3. The replacement's id, taken in one preset that holds the row, keeps the old id only there.
  ['a shared retired row whose replacement id another preset uses', inPreset(inPreset(old, 'preset-standard', block => edit(block,
    officeRow, sharedOffice('        disabled: !!bool true\n'))), 'preset-ptc', block => edit(block, officeRow, `      - *docs\n      - ${mine}\n`)),
  {
    'preset-standard': withPlugin('preset-standard', 'tool-document', { disabled: true }),
    'preset-ptc': presetWith('preset-ptc', keepsId({ disabled: true }, { id: 'tool-document', name: 'my-documents' })),
  }, ['        disabled: !!bool true\n', `      - ${mine}\n`]],
  // 4. A preset's config a setting outside the presets takes: that setting keeps the old one.
  ['a preset config a setting outside the presets takes', inPreset(old, 'preset-ptc', block => edit(block, '  config:\n    id: ptc\n',
    '  config: &custom\n    id: ptc\n')) + outside('*custom'), {}, ['  config: &custom\n    id: ptc\n']],
  // 5. One retired row in two presets and an outside setting, the replacement's id taken in one.
  ['a retired row two presets and an outside setting share', inPreset(inPreset(old, 'preset-standard', block => edit(block,
    officeRow, sharedOffice(''))), 'preset-ptc', block => edit(block, officeRow, `      - *docs\n      - ${mine}\n`)) + outside('*docs'),
  {
    'preset-ptc': presetWith('preset-ptc', keepsId({}, { id: 'tool-document', name: 'my-documents' })),
  }, ['      - &docs\n        id: tool-document\n']],
  // 6. A row whose anchor sits outside the presets is copied into the preset, not changed there.
  ['a retired row a preset takes from a setting outside the presets', outside(`&docs {id: tool-office, name: '@deepseek-ai/dsh-tool-office'`
    + ', disabled: true}') + inPreset(old, 'preset-ptc', block => edit(block, officeRow, '      - *docs\n')),
  { 'preset-ptc': withPlugin('preset-ptc', 'tool-document', { disabled: true }) }, []],
  // 7. A whole preset row an outside setting takes.
  ['a preset row a setting outside the presets takes', edit(old, '- id: preset-ptc\n', '- &row\n  id: preset-ptc\n') + outside('*row'),
    {}, []],
)
// 8. A config two presets share is the owner's, as a shared row is: only its retired tools change.
const sharedConfig = inPreset(inPreset(old, 'preset-ptc', block => edit(block, '  config:\n    id: ptc\n',
  '  config: &custom\n    id: ptc\n')), 'preset-cordis', block => `${block.slice(0, block.indexOf('  config:\n'))}  config: *custom\n`)
  + outside('*custom')
const renamedOnly = JSON.parse(JSON.stringify(presetIn(old, 'preset-ptc')).replace(/(tool-)(office|executor-ptc)/g,
  (_, tool, old) => tool + (old === 'office' ? 'document' : 'registry-ptc')))
sharedCases.push(['a preset config another preset and an outside setting share', sharedConfig,
  { 'preset-ptc': renamedOnly, 'preset-cordis': renamedOnly }, ['  config: &custom\n    id: ptc\n']])

// The consumer blockers on 0be7ccd9: an id other rows take by alias is renamed row by row, so only
// a row beside the replacement's id keeps the old one; and an outside list a preset takes, with the
// retired row inside it by alias, becomes the preset's own copy whole. Each literal control resolves
// to the same input.
const levelled = { id: 'tool-document', name: 'my-documents', config: { level: 5 } }
const levelledRow = '      - {id: tool-document, name: my-documents, config: {level: 5}}\n'
const idAnchored = inPreset(old, 'preset-standard', block => edit(block, officeRow, `      - id: &docid tool-office\n${office}`))
const idTaken = after => block => edit(block, officeRow, `      - id: *docid\n${office}${after}`)
const ptcKeeps = presetWith('preset-ptc', keepsId({}, levelled))
const ownerList = (list, take) => `- id: owner\n  config:\n    row: &source {id: tool-office, name: '@deepseek-ai/dsh-tool-office'}\n${list}`
  + inPreset(old, 'preset-ptc', block => edit(block, officeRow, `      - {id: own, name: 'cordis:group', group: true, config: ${take}}\n`))
const group = (id, config) => ({ id, name: 'cordis:group', group: true, config })
const ptcGroup = config => presetWith('preset-ptc', list => list.splice(list.findIndex(row => row.id === 'tool-document'), 1,
  group('own', config)))
const documentOnly = [{ id: 'tool-document', name: documentName }]
sharedCases.push(
  // 1. The id's consumer holds the replacement's id: only that row keeps the old one.
  ['an id a later preset beside the replacement id takes by alias', inPreset(idAnchored, 'preset-ptc', idTaken(levelledRow)),
    { 'preset-ptc': ptcKeeps }, ['      - id: &docid tool-document\n']],
  ['the same ids written out', inPreset(old, 'preset-ptc', block => edit(block, officeRow, officeRow + levelledRow)),
    { 'preset-ptc': ptcKeeps }, [levelledRow]],
  // 2. No consumer holds the replacement's id: each is renamed.
  ['an id a later preset takes by alias', inPreset(idAnchored, 'preset-ptc', idTaken('')), {},
    ['      - id: &docid tool-document\n']],
  // 3. The anchor in the preset that holds the replacement id: a consumer elsewhere renames its own.
  ['an id a preset beside the replacement id lends to one that ships none', inPreset(inPreset(old, 'preset-ptc', block =>
    edit(block, officeRow, `      - id: &docid tool-office\n${office}${levelledRow}`)), 'preset-cordis', block => edit(block,
    '      - id: present\n', `      - {id: *docid, name: '@deepseek-ai/dsh-tool-office'}\n      - id: present\n`)), {
    'preset-ptc': ptcKeeps,
    'preset-cordis': presetWith('preset-cordis', rowsBefore('present', ...documentOnly)),
  }, ['      - id: &docid tool-office\n']],
  // 4. A setting outside the presets keeps the id the owner wrote.
  ['an id a setting outside the presets takes', idAnchored + outside('*docid'), {}, ['      - id: &docid tool-document\n']],
  // 5. A list outside the presets that holds the retired row by alias.
  ['an outside list a preset group takes, with the retired row in it by alias', ownerList('    list: &list [*source]\n', '*list'),
    { 'preset-ptc': ptcGroup(documentOnly) }, ['    list: &list [*source]\n']],
  ['the same group with the row taken directly', ownerList('    list: &list [*source]\n', '[*source]'),
    { 'preset-ptc': ptcGroup(documentOnly) }, ['    list: &list [*source]\n']],
  ['an outside list one group further away', ownerList('    list: &list [*source]\n    outer: &outer [{id: inner, name: '
    + "'cordis:group', group: true, config: *list}]\n", '*outer'), { 'preset-ptc': ptcGroup([group('inner', documentOnly)]) },
  ['    outer: &outer [{id: inner, ']],
)

// The preservation blockers on 17285c59: a group two presets share whose retired row only one of
// them drops beside its replacement, in both orders; and an id a custom row that stays takes by
// alias, in a preset that holds the replacement's id: the retired row is renamed and the custom row
// keeps the id it had. Each literal control resolves to the same input.
const sharedGroup = "{id: own, name: 'cordis:group', group: true, config: [{id: tool-office, name: '@deepseek-ai/dsh-tool-office', "
  + 'disabled: !!bool true, config: {maxImages: 5}}]}'
const ownDocument = "      - {id: tool-document, name: '@deepseek-ai/dsh-tool-document', disabled: true, config: {maxImages: 3}}\n"
const replaceDocument = (...rows) => list => list.splice(list.findIndex(row => row.id === 'tool-document'), 1, ...rows)
const groupKeeps = replaceDocument(group('own', [{ id: 'tool-document', name: documentName, disabled: true,
  config: { maxImages: 5 } }]))
const groupDrops = replaceDocument(group('own', []), { id: 'tool-document', name: documentName, disabled: true, config: { maxImages: 3 } })
const groupIn = (standard, ptc, beside) => inPreset(inPreset(old, 'preset-standard', block => edit(block, officeRow,
  `      - ${standard}\n${beside === 'standard' ? ownDocument : ''}`)), 'preset-ptc', block => edit(block, officeRow,
  `      - ${ptc}\n${beside === 'ptc' ? ownDocument : ''}`))
for (const beside of ['standard', 'ptc']) {
  const expected = {
    'preset-standard': presetWith('preset-standard', beside === 'standard' ? groupDrops : groupKeeps),
    'preset-ptc': presetWith('preset-ptc', beside === 'ptc' ? groupDrops : groupKeeps),
  }
  sharedCases.push(
    [`a group two presets share, its replacement beside it in ${beside} only`, groupIn(`&shared ${sharedGroup}`, '*shared', beside),
      expected, ['      - &shared {id: own, ', 'disabled: !!bool true']],
    [`the same groups written out, the replacement in ${beside}`, groupIn(sharedGroup, sharedGroup, beside), expected, []],
  )
}
for (const name of ['my-office', "'@deepseek-ai/dsh-tool-cordis'"]) {
  const custom = `{id: *docid, name: ${name}, config: {level: 5}}`
  const ptc = presetWith('preset-ptc', replaceDocument({ id: 'tool-office', name: yaml.parse(name), config: { level: 5 } },
    { id: 'tool-document', name: documentName, disabled: true, config: { maxImages: 3 } }))
  sharedCases.push(
    [`an id ${name} takes by alias beside the replacement's id`, inPreset(idAnchored, 'preset-ptc', block => edit(block, officeRow,
      `      - ${custom}\n${ownDocument}`)), { 'preset-ptc': ptc },
    ['      - id: &docid tool-document\n', `      - ${custom.replace('*docid', 'tool-office')}\n`]],
    [`the same id written out for ${name}`, inPreset(old, 'preset-ptc', block => edit(block, officeRow,
      `      - ${custom.replace('*docid', 'tool-office')}\n${ownDocument}`)), { 'preset-ptc': ptc }, []],
  )
}

// The blocker on c46aa3b3: the same group with its list in block style. A block list that loses
// its last row is written `[]`, after its key and the key's anchor and comment, never left to read
// null. A row of the owner's own left in the group keeps the list as it was.
const blockGroup = (head, { list = '', after = '' } = {}) => `${head}id: own\n        name: 'cordis:group'\n        group: true\n`
  + `        config:${list}\n          - id: tool-office\n            name: '@deepseek-ai/dsh-tool-office'\n`
  + `            disabled: !!bool true\n            config: {maxImages: 5}\n${after}`.replace(/\n$/, '')
const keepRow = { id: 'keep', name: 'keep' }
const keepLine = '          - {id: keep, name: keep}\n'
const groupWith = (rows, ...after) => replaceDocument(group('own', rows), ...after)
const ownDocumentRow = { id: 'tool-document', name: documentName, disabled: true, config: { maxImages: 3 } }
const groupDocument = { id: 'tool-document', name: documentName, disabled: true, config: { maxImages: 5 } }
for (const beside of ['standard', 'ptc']) {
  const pick = (drops, keeps) => ({
    'preset-standard': presetWith('preset-standard', beside === 'standard' ? drops : keeps),
    'preset-ptc': presetWith('preset-ptc', beside === 'ptc' ? drops : keeps),
  })
  const emptied = pick(groupDrops, groupKeeps)
  const remaining = pick(groupWith([keepRow], ownDocumentRow), groupWith([groupDocument, keepRow]))
  const anchored = ' &tools # mine'
  const commented = ' # theirs'
  const [emptiedList, keptList] = beside === 'standard' ? [anchored, commented] : [commented, anchored]
  sharedCases.push(
    [`a block group two presets share, its replacement beside it in ${beside} only`,
      groupIn(blockGroup('&shared\n        '), '*shared', beside), emptied, ['disabled: !!bool true']],
    [`the same block groups written out, the replacement in ${beside}`, groupIn(blockGroup(''), blockGroup(''), beside), emptied,
      ['        config: []\n']],
    [`a block group with an anchored, commented list, the replacement in ${beside}`, groupIn(blockGroup('', { list: anchored }),
      blockGroup('', { list: commented }), beside), emptied,
      [`        config:${emptiedList.replace(/ (?=#)/, ' [] ')}\n`, `        config:${keptList}\n          - id: tool-document\n`]],
    [`a block group that keeps a row of its own, the replacement in ${beside}`,
      groupIn(blockGroup('&shared\n        ', { after: keepLine }), '*shared', beside), remaining, [keepLine]],
    [`the same block groups with a row of their own written out, the replacement in ${beside}`,
      groupIn(blockGroup('', { after: keepLine }), blockGroup('', { after: keepLine }), beside), remaining,
      [`        config:\n${keepLine}`]],
  )
}

function assertShared(label, text, merged, expected, kept) {
  // A setting outside the presets is the owner's, and may name a retired tool.
  if (RETIRED.test(JSON.stringify(others(text)))) {
    assert.doesNotMatch(JSON.stringify(IDS.map(id => presetIn(merged, id))), RETIRED, label)
  } else assert.doesNotMatch(merged, RETIRED, label)
  for (const id of IDS) {
    assert.deepEqual(presetIn(merged, id), expected[id] ?? expectedPreset(id), `${id}, ${label}`)
    const ids = rowsOf(presetIn(merged, id).plugins).map(row => row.id)
    assert.equal(new Set(ids).size, ids.length, `unique ids in ${id}, ${label}`)
  }
  assert.deepEqual(others(merged), others(text), label)
  for (const part of kept) assert.ok(merged.includes(part), `${part}, ${label}`)
  // Each anchor stays one.
  for (const anchor of new Set(text.match(/&\w+/g))) {
    const count = merged.match(new RegExp(`${anchor}\\b`, 'g'))?.length ?? 0
    assert.ok(count <= 1, `${anchor}, ${label}`)
  }
}

test('rows two presets share, a tagged value and a flow anchor upgrade in one pass, in both merges', () => {
  for (const [what, text, expected, kept] of sharedCases) {
    parse(text)
    for (const [path, merge] of merges) {
      const label = `${what}, ${path}`
      const merged = merge(text)
      assertShared(label, text, merged, expected, kept)
      assert.equal(merge(merged), null, label)
    }
  }
})

async function installedUpgrade(t, before) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-presets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'shipped')
  mkdirSync(source)
  writeFileSync(join(source, 'package.json'), '{}')
  const build = (id, patch) => {
    writeFileSync(join(source, '.build-id'), id)
    writeFileSync(join(source, 'cordis.patch.yml'), patch)
  }
  const dshHome = join(root, 'dsh')
  build('old', old)
  const { target } = await installProfile({ dshHome, source })
  const file = join(target, 'cordis.patch.yml')
  writeFileSync(file, before)
  build('new', shipped)
  const marker = () => readFileSync(join(target, '.omni-desktop-profile'), 'utf8')
  const install = () => installProfile({ dshHome, source })
  return { file, marker, install, build }
}

test('an installed profile with those rows is upgraded once, and the next build leaves it', async t => {
  for (const [what, text, expected, kept] of sharedCases) {
    const { file, marker, install, build } = await installedUpgrade(t, text)
    assert.deepEqual(await install().then(result => result.installed), true, what)
    const after = readFileSync(file, 'utf8')
    assert.equal(marker(), 'new', what)
    assert.equal(after, mergeProfilePatch(text, shipped), what)
    assertShared(what, text, after, expected, kept)
    build('newer', shipped)
    await install()
    assert.equal(readFileSync(file, 'utf8'), after, what)
  }
})

test('an installed profile whose moved anchor shadowed the owner’s is upgraded once', async t => {
  const document = `${documentRow}        config: *cfg\n`
  const shadowed = inPreset(old, 'preset-standard', block => edit(block, officeRow, `${officeRow}`
    + '        config: { limit: &cap 3, docs: &cfg { maxImages: *cap } }\n'
    + `${ownRow('kept', '{ c: &cap 7 }')}${document}${ownRow('later', '{ n: *cap }')}`))
  for (const text of [shadowed, ...shadowCases.map(([, text]) => text)]) {
    const { file, marker, install, build } = await installedUpgrade(t, text)
    assert.equal((await install()).installed, true)
    const after = readFileSync(file, 'utf8')
    assert.equal(marker(), 'new')
    assert.equal(after, mergeProfilePatch(text, shipped))
    assert.equal(mergeProfilePatch(after, shipped), null)
    build('newer', shipped)
    await install()
    assert.equal(readFileSync(file, 'utf8'), after)
  }
})

test('an installed profile with an outside alias the upgrade keeps is upgraded once, on the same anchor', async t => {
  for (const [what, text, timeout] of outsideCases) {
    const { file, marker, install, build } = await installedUpgrade(t, text)
    assert.equal((await install()).installed, true, what)
    const after = readFileSync(file, 'utf8')
    assert.equal(marker(), 'new', what)
    assert.equal(after, mergeProfilePatch(text, shipped), what)
    assertOutsideKept(what, after, timeout)
    assert.equal(mergeProfilePatch(after, shipped), null, what)
    build('newer', shipped)
    await install()
    assert.equal(readFileSync(file, 'utf8'), after, what)
  }
})

test('an installed profile whose group switch takes that anchor is upgraded once, and stays', async t => {
  for (const [what, text, control, config] of groupCases) {
    for (const [label, before] of [[what, text], [`control, ${what}`, control]]) {
      const { file, marker, install, build } = await installedUpgrade(t, before)
      assert.equal((await install()).installed, true, label)
      const after = readFileSync(file, 'utf8')
      assert.equal(marker(), 'new', label)
      assert.equal(after, mergeProfilePatch(before, shipped), label)
      assertGroupKept(label, after, config)
      assert.equal(mergeProfilePatch(after, shipped), null, label)
      assert.equal((await install()).installed, false, label)
      assert.equal(readFileSync(file, 'utf8'), after, label)
      build('newer', shipped)
      await install()
      assert.equal(readFileSync(file, 'utf8'), after, label)
      assert.equal(marker(), 'newer', label)
    }
  }
})

test('an upgrade the merge refuses leaves the profile and its build marker as they were', async t => {
  // A list that holds itself has no written form for the preset to take.
  const endless = ownerList("    list: &list [*source, {id: g, name: 'cordis:group', group: true, config: *list}]\n", '*list')
  const { file, marker, install } = await installedUpgrade(t, endless)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(install(), /A value a managed preset takes by alias holds itself/)
    assert.equal(readFileSync(file, 'utf8'), endless)
    assert.equal(marker(), 'old')
  }
})

test('an outside list a preset takes that holds itself is refused, not copied without end', () => {
  const text = ownerList("    list: &list [*source, {id: g, name: 'cordis:group', group: true, config: *list}]\n", '*list')
  parse(text)
  for (const [path, merge] of merges) assert.throws(() => merge(text), /A value a managed preset takes by alias holds itself/, path)
})

test('a comment after a flow row stays on that row when the upgrade adds one after it', () => {
  const web = "{ id: tool-web, name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },"
  const flow = toFlow(old)
  // The first tool-web row is preset-standard's, where tool-cordis goes in after it.
  const at = flow.indexOf(web) + web.length
  assert.ok(at > flow.indexOf('id: preset-standard') && at < flow.indexOf('id: preset-ptc'))
  const text = `${flow.slice(0, at)} # mine${flow.slice(at)}`
  for (const [path, merge] of merges) {
    const merged = merge(text)
    assert.ok(merged.includes(`${web} # mine\n`), path)
    assertUpgraded(merged)
    assert.equal(merge(merged), null, path)
  }
})

// The independent review of 9efbbf91: three ways a valid profile lost a setting or failed to upgrade.
const bothMerges = [['desktop', {}], ['read scope', { readScopeOnly: true }]]
const retiredIn = config => rowsOf(config.plugins).filter(row => RETIRED.test(row.name))
function upgradeOnce(input, options, check) {
  parse(input)
  const merged = mergePatch(yaml, input, shipped, options)
  check(merged)
  assert.equal(mergePatch(yaml, merged, shipped, options), null, 'a second merge changes nothing')
}

// The preset written once in an owner's row, and the text around it.
const templated = (place, anchored = 'myPtc: &mine') => {
  const start = old.indexOf('- id: preset-ptc\n')
  const end = old.indexOf('\n- id: preset-cordis\n') + 1
  const body = old.slice(start, end).trimEnd().split('\n').map((line, index) => `      ${index ? line : `  ${line.slice(2)}`}`)
  return `${old.slice(0, start)}- id: owner-template\n  config:\n    ${anchored}\n${body.join('\n')}\n${place}${old.slice(end)}`
}
for (const [name, input, presetOf] of [
  ['an insert item', templated('- insert:\n    - *mine\n'), rows => rows.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-ptc')],
  ['an item of a list on one line', templated('- insert: [*mine]\n'), rows => rows.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-ptc')],
  ['a top-level row', templated('- *mine\n'), rows => rows.find(row => row.id === 'preset-ptc')],
  ['an insert list', templated('- insert: *list\n', 'rows: &list\n      -').replace('      -\n        ', '      - '),
    rows => rows.flatMap(row => row.id === undefined ? row.insert ?? [] : []).find(row => row.id === 'preset-ptc')],
]) {
  test(`a preset an owner's template gives by alias is upgraded where it stands: ${name}`, () => {
    for (const [mode, options] of bothMerges) {
      upgradeOnce(input, options, merged => {
        const template = text => parse(text).find(row => row.id === 'owner-template')
        assert.deepEqual(template(merged), template(input), mode)
        assert.deepEqual(presetOf(parse(merged)).config, expectedPreset('preset-ptc'), mode)
      })
    }
  })
}

test('a template preset whose rows take a name from another preset is upgraded with it', () => {
  const input = edit(inPreset(templated('- *mine\n'), 'preset-standard', block => edit(block, officeRow,
    "      - id: tool-office\n        name: &pkg '@deepseek-ai/dsh-tool-office'\n")),
  "            - id: tool-office\n              name: '@deepseek-ai/dsh-tool-office'\n",
  '            - id: tool-office\n              name: *pkg\n            - {id: my-custom, name: my-custom, config: {x: *pkg}}\n')
  for (const [mode, options] of bothMerges) {
    upgradeOnce(input, options, merged => {
      const template = text => parse(text).find(row => row.id === 'owner-template')
      assert.deepEqual(template(merged), template(input), mode)
      for (const id of IDS) assert.deepEqual(retiredIn(presetIn(merged, id)), [], `${mode} ${id}`)
      assert.deepEqual(customOf(merged, 'preset-ptc').config, { x: '@deepseek-ai/dsh-tool-office' })
    })
  }
})

test('a template preset the upgrade has nothing to change in keeps its alias', () => {
  const start = shipped.indexOf('- id: preset-ptc\n')
  const end = shipped.indexOf('\n- id: preset-cordis\n') + 1
  const body = shipped.slice(start, end).trimEnd().split('\n').map((line, index) => `      ${index ? line : `  ${line.slice(2)}`}`)
  const input = `${shipped.slice(0, start)}- id: owner-template\n  config:\n    myPtc: &mine\n${body.join('\n')}\n- *mine\n${shipped.slice(end)}`
  for (const [, options] of bothMerges) assert.equal(mergePatch(yaml, input, shipped, options), null)
  // Another preset still on the old release changes the file, and the alias stays in it.
  const mixed = inPreset(input, 'preset-cordis', () => inPreset(old, 'preset-cordis', block => block)
    .slice(old.indexOf('- id: preset-cordis\n'), old.indexOf('- id: preset-minimal\n')))
  const pending = inPreset(mixed, 'preset-standard', block => edit(block, "@deepseek-ai/dsh-tool-document'", "@deepseek-ai/dsh-tool-office'"))
  for (const [, options] of bothMerges) upgradeOnce(pending, options, merged => assert.match(merged, /^- \*mine$/m))
})

test('a comment after a flow row’s comma stays valid when the row after it is dropped', () => {
  const web = "{ id: tool-web, name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },"
  for (const twice of [false, true]) {
    for (const last of [false, true]) {
      const rows = webRow + officeRow + (twice ? officeRow : '')
      const block = inPreset(old, 'preset-standard', text => {
        const without = edit(edit(text, webRow, ''), officeRow, last ? documentRow : rows + documentRow)
        return last ? without + rows : without
      })
      for (const gap of [' # web comment\n    ', '\n    ', '\n    # web comment\n    ']) {
        const input = toFlow(block).replace(web, () => web + gap)
        for (const [mode, options] of bothMerges) {
          upgradeOnce(input, options, merged => {
            const config = presetIn(merged, 'preset-standard')
            assert.deepEqual(retiredIn(config), [], mode)
            assert.deepEqual(rowsOf(config.plugins).map(row => row.id).toSorted(),
              rowsOf(expectedPreset('preset-standard').plugins).map(row => row.id).toSorted())
            assert.equal(merged.includes('# web comment'), gap.includes('#'))
          })
        }
      }
    }
  }
})

const anchoredId = `      - id: &docid tool-office\n${office}`
const anchoredName = "      - id: tool-office\n        name: &pkg '@deepseek-ai/dsh-tool-office'\n"
const custom = settings => `      - id: my-custom\n        name: my-custom\n        config: ${settings}\n`
const inStandard = rows => inPreset(old, 'preset-standard', block => edit(block, officeRow, rows))
const customOf = (text, preset = 'preset-standard') => rowsOf(presetIn(text, preset).plugins).find(row => row.name === 'my-custom')
const ownerRow = text => parse(text).find(row => row.id === 'owner-out')
for (const [name, input, settingOf] of [
  ['a plugin id in another preset', inPreset(inStandard(anchoredId), 'preset-cordis', block => `${block}      - id: *docid\n        name: my-custom\n`),
    text => customOf(text, 'preset-cordis')],
  ['a plugin id in the same preset', inStandard(`${anchoredId}      - id: g\n        group: true\n        config:\n          - id: *docid\n            name: my-custom\n`), customOf],
  ['a config value by id', inStandard(anchoredId + custom('{ target: *docid }')), customOf],
  ['a config value by name', inStandard(anchoredName + custom('{ x: [*pkg] }')), customOf],
  ['a config key', inStandard(anchoredId + custom('{ *docid : 1 }')), customOf],
  ['a config that takes the whole row', inStandard(`      - &row\n        id: tool-office\n${office}${custom('{ x: *row }')}`), customOf],
  ['an adapter’s name in a config', inPreset(old, 'preset-standard', block => edit(block, `'${bot}/read-scope-files'`,
    "&fs '@deepseek-ai/dsh-tool-fs'") + custom('{ x: *fs }')), customOf],
  ['a key outside the presets', `${inStandard(anchoredId)}- id: owner-out\n  config:\n    *docid : 123\n`, ownerRow],
  ['a key outside the presets, of a dropped row', `${inStandard(anchoredId + documentRow)}- id: owner-out\n  config:\n    *docid : 123\n`, ownerRow],
]) {
  test(`renaming an anchored retired row leaves what else takes its text: ${name}`, () => {
    for (const [mode, options] of bothMerges) {
      upgradeOnce(input, options, merged => {
        assert.ok(settingOf(input), 'the fixture holds the setting')
        assert.deepEqual(settingOf(merged), settingOf(input), mode)
        for (const id of IDS) assert.deepEqual(retiredIn(presetIn(merged, id)), [], `${mode} ${id}`)
        assert.equal(pluginIn(merged, 'preset-standard', 'tool-document').name, '@deepseek-ai/dsh-tool-document')
        assert.equal(pluginIn(merged, 'preset-standard', 'tool-fs').name, `${bot}/read-scope-files`)
      })
    }
  })
}

test('retired rows that share an anchored id and name are each renamed', () => {
  const both = `      - id: &docid tool-office\n        name: &pkg '@deepseek-ai/dsh-tool-office'\n`
  const input = inPreset(inPreset(old, 'preset-standard', block => edit(block, officeRow, both)), 'preset-ptc',
    block => edit(block, officeRow, '      - id: *docid\n        name: *pkg\n'))
  for (const [, options] of bothMerges) {
    upgradeOnce(input, options, merged => {
      assertUpgraded(merged)
    })
  }
})

// The independent review of 8a8aa9ae: aliases two levels away, and settings beside a preset's plugins.
const ptcOf = rows => rows.flatMap(row => row.insert ?? [row]).find(row => row.id === 'preset-ptc' && row.config)
const allInserted = text => parse(text).flatMap(row => row.insert ?? [])
const oldCordis = old.slice(old.indexOf('- id: preset-cordis\n'), old.indexOf('- id: preset-minimal\n'))
for (const [name, extra, place] of [
  ['a list that holds the alias', '    list: &list [*mine]\n', '- insert: *list\n'],
  ['a list that holds the alias beside a preset', `    list: &list\n      - *mine\n${oldCordis.replace(/^(?=.)/gm, '      ')}`, '- insert: *list\n'],
  ['a row that inserts the alias', '    ins: &ins { insert: [*mine] }\n', '- *ins\n'],
  ['a row that inserts a list of the alias', '    list: &list [*mine]\n    ins: &ins { insert: *list }\n', '- *ins\n'],
]) {
  test(`a preset an owner's template gives through two aliases is upgraded where it stands: ${name}`, () => {
    const input = templated(extra + place)
    for (const [mode, options] of bothMerges) {
      upgradeOnce(input, options, merged => {
        const template = text => parse(text).find(row => row.id === 'owner-template')
        assert.deepEqual(template(merged), template(input), mode)
        assert.deepEqual(ptcOf(parse(merged)).config, expectedPreset('preset-ptc'), mode)
        assert.equal(allInserted(merged).length, allInserted(input).length)
        for (const row of allInserted(merged).filter(row => IDS.includes(row.id))) assert.deepEqual(retiredIn(row.config), [], `${mode} ${row.id}`)
      })
    }
  })
}

test('settings beside a preset’s plugins keep what they take from a renamed row', () => {
  const input = inPreset(inStandard(`      - id: &docid tool-office\n        name: &pkg '@deepseek-ai/dsh-tool-office'\n`), 'preset-ptc', block =>
    edit(block, '    order: 2\n', '    order: 2\n    ownerNote: *pkg\n    meta: { origId: *docid, *docid : 1 }\n'))
  for (const [mode, options] of bothMerges) {
    upgradeOnce(input, options, merged => {
      assert.deepEqual(presetIn(merged, 'preset-ptc'), { ...expectedPreset('preset-ptc'), ownerNote: '@deepseek-ai/dsh-tool-office',
        meta: { origId: 'tool-office', 'tool-office': 1 } }, mode)
      assert.deepEqual(presetIn(merged, 'preset-standard'), expectedPreset('preset-standard'), mode)
    })
  }
})

test('a custom row that takes a renamed id inside a preset config an outside setting takes', () => {
  for (const flow of [false, true]) {
    const text = `${inPreset(inStandard(anchoredId + custom('{ target: *docid }')), 'preset-standard', block =>
      edit(block, '  config:\n    id: standard\n', '  config: &stdCfg\n    id: standard\n'))}- id: owner-out\n  config: { all: *stdCfg }\n`
    const input = flow ? toFlow(text) : text
    for (const [mode, options] of bothMerges) {
      upgradeOnce(input, options, merged => {
        assert.deepEqual(ownerRow(merged), ownerRow(input), mode)
        assert.deepEqual(customOf(merged).config, { target: 'tool-office' }, mode)
        const config = presetIn(merged, 'preset-standard')
        assert.deepEqual({ ...config, plugins: config.plugins.filter(row => row.id !== 'my-custom') }, expectedPreset('preset-standard'), mode)
      })
    }
  }
})

test('aliases inside a row the upgrade drops do not stop it, and one in a row it renames keeps its value', () => {
  const itself = inStandard(`${officeRow}        config: &self { me: *self, near: 1 }\n${documentRow}`)
  // The same row, dropped beside a replacement in one preset and renamed in the other.
  const shared = inPreset(inStandard(`      - &docs\n        id: &docid tool-office\n${office}        config: { target: *docid }\n`),
    'preset-ptc', block => edit(block, officeRow, `      - *docs\n${documentRow}`))
  for (const [mode, options] of bothMerges) {
    upgradeOnce(itself, options, assertUpgraded)
    upgradeOnce(shared, options, merged => {
      assert.deepEqual(presetIn(merged, 'preset-ptc'), expectedPreset('preset-ptc'), mode)
      assert.deepEqual(pluginIn(merged, 'preset-standard', 'tool-document').config, { target: 'tool-office' }, mode)
    })
  }
})

// The independent review of d10e82a7: a copy inside a value others take, a repeated anchor name, and
// text on more than one line.
const officeSource = `- id: owner-src\n  config:\n    row: &docRow { id: tool-office, name: '@deepseek-ai/dsh-tool-office' }\n`
const groupTakes = `      - id: grp\n        name: 'cordis:group'\n        group: true\n        config: &grpList\n          - *docRow\n`
for (const [name, rows, inGroup] of [
  ['renamed', groupTakes, [{ id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' }]],
  ['dropped', groupTakes + documentRow, []],
]) {
  test(`a setting that takes a list whose own aliased row is ${name} keeps the old row`, () => {
    const input = `${officeSource}${inStandard(rows)}- id: owner-out\n  config: { saved: *grpList }\n`
    for (const [mode, options] of bothMerges) {
      upgradeOnce(input, options, merged => {
        assert.deepEqual(ownerRow(merged), ownerRow(input), mode)
        assert.deepEqual(parse(merged)[0], parse(input)[0], mode)
        assert.deepEqual(pluginIn(merged, 'preset-standard', 'grp').config, inGroup, mode)
        assert.deepEqual(retiredIn(presetIn(merged, 'preset-standard')), [], mode)
      })
    }
  })
}

test('a group an owner’s template gives keeps its meaning beside a later anchor of the same name', () => {
  const input = `- id: owner-tpl
  config:
    on: &flag true
    list: &grpList [{ id: tool-office, name: '@deepseek-ai/dsh-tool-office' }]
    group: &myGroup { id: grp, name: 'cordis:group', group: *flag, config: *grpList }
- id: owner-other
  config: { off: &flag false }
${inPreset(old, 'preset-ptc', block => edit(block, officeRow, '      - *myGroup\n'))}`
  for (const [mode, options] of bothMerges) {
    upgradeOnce(input, options, merged => {
      assert.deepEqual(parse(merged).slice(0, 2), parse(input).slice(0, 2), mode)
      assert.deepEqual(pluginIn(merged, 'preset-ptc', 'grp'), { id: 'grp', name: 'cordis:group', group: true,
        config: [{ id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' }] }, mode)
    })
  }
})

test('text on several lines taken from a dropped row fits wherever the alias stood', () => {
  for (const [text, value] of [['|\n            two\n            lines\n', 'two\nlines\n'], ['|+\n            two\n            lines\n\n\n', 'two\nlines\n\n\n'],
    ['|2\n             lead\n            two\n', ' lead\ntwo\n'], ['>-\n            one\n            line\n\n            next\n', 'one line\nnext'],
    ['one\n            line\n\n            next\n', 'one line\nnext']]) {
    for (const taken of ['        config: { note: *n }\n', '        config:\n          note: *n # keep\n', '        config:\n          note: *n\n          more: [*n, 1]\n']) {
      const input = inStandard(`${officeRow}        config:\n          note: &n ${text}${documentRow}${taken}`)
      assert.equal(pluginIn(input, 'preset-standard', 'tool-document').config.note, value)
      for (const [mode, options] of bothMerges) {
        upgradeOnce(input, options, merged => {
          assert.deepEqual(pluginIn(merged, 'preset-standard', 'tool-document').config, pluginIn(input, 'preset-standard', 'tool-document').config, mode)
          assert.equal(merged.includes('# keep'), taken.includes('# keep'), mode)
          assert.deepEqual(retiredIn(presetIn(merged, 'preset-standard')), [], mode)
        })
      }
    }
  }
})

test('an outside alias to an anchored order stays, as the order does', () => {
  const input = `${inPreset(old, 'preset-cordis', block => edit(block, '    order: 4\n', '    order: &ord 4\n'))}- id: owner-out\n  config: { at: *ord }\n`
  for (const [, options] of bothMerges) upgradeOnce(input, options, merged => {
    assert.ok(merged.includes('config: { at: *ord }'))
    assert.equal(presetIn(merged, 'preset-cordis').order, 4)
  })
})

test('a row written out with an alias as a key in it fits where its alias stood', () => {
  const input = `- id: owner-src\n  config: { key: &k other }\n${inStandard(`      - &row\n        id: tool-office\n${office}        config:\n          *k : 1\n${
    custom('\n          deep:\n            - row: *row')}`)}`
  for (const text of [input, input.replaceAll('\n', '\r\n')]) for (const [mode, options] of bothMerges) {
    upgradeOnce(text, options, merged => {
      assert.deepEqual(customOf(merged), customOf(text), mode)
      assert.deepEqual(pluginIn(merged, 'preset-standard', 'tool-document').config, { other: 1 }, mode)
    })
  }
})
