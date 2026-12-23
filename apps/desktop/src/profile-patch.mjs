import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const BOT_PACKAGE = '@automagik/bots-dsh'
const ADAPTERS = new Map([
  ['tool-fs', 'read-scope-files'],
  ['tool-fs-search', 'read-scope-search'],
])
const STOCK_IDS = new Map([...ADAPTERS].map(([id, name]) => [`automagik-${name}`, id]))
const PRESETS = new Map([
  ['standard', ['tool-fs', 'tool-fs-search']],
  ['ptc', ['tool-fs', 'tool-fs-search']],
  ['cordis', ['tool-fs', 'tool-fs-search']],
  ['minimal', ['tool-fs']],
])
const PRESET_IDS = new Set([...PRESETS.keys()].map(id => `preset-${id}`))
const PRESET_NAME = '@deepseek-ai/dsh-agent-preset'
// DSH 0.3.0-rc.2 replaced these packages. A preset that still names one cannot mount (#2635).
const RETIRED_TOOLS = new Map([
  ['tool-office', 'tool-document'],
  ['tool-executor-ptc', 'tool-registry-ptc'],
])
// The other stock values 0.3.0-rc.2 changed in the presets that earlier builds copied into
// profiles, all from DSH 0.2.2-rc.2: [plugin id, key, old value]. A value the owner changed stays.
// `applyPatch: false` stays too: 0.3 mounts apply_patch when that key is absent.
const OLD_PRESETS = new Map([
  ['preset-standard', { added: ['tool-cordis'] }],
  ['preset-ptc', { order: 2, values: [['skill-filesystem', 'config', undefined], ['tool-plugin-manager', 'disabled', true]] }],
  ['preset-cordis', { order: 4, values: [['tool-skill', 'config', undefined]] }],
  ['preset-minimal', { order: 3 }],
])
const JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: text => text }
const PATCH_FILE = 'cordis.patch.yml'
const SANDBOX_ID = 'automagik-sandbox'
const SANDBOX_ADAPTER = `${BOT_PACKAGE}/sandbox-local`
const STOCK_SANDBOX = '@deepseek-ai/dsh-sandbox-local'
const SANDBOX_COMMENT = '# Automagik (#2024): DSH\'s sandbox with the system ssh drop-ins readable under bwrap.'

export function parsePatch(yaml, text, { allowOpaque = false, keepSourceTokens = false } = {}) {
  const document = yaml.parseDocument(text, { customTags: [JS_TAG], keepSourceTokens })
  document.contents ??= document.createNode([])
  if (document.errors.length || !yaml.isSeq(document.contents)) {
    if (allowOpaque) return null
    throw new Error('Expected a profile patch sequence')
  }
  return document
}

// `aliased` holds every node an owner alias names: a value other rows take theirs from.
function patchNodes(yaml, document, aliased = new Set()) {
  const resolve = node => yaml.isAlias(node) ? node.resolve(document) : node
  const getNode = (node, key) => {
    const row = resolve(node)
    return yaml.isMap(row) ? resolve(row.get(key, true)) : undefined
  }
  const get = (node, key) => {
    const value = getNode(node, key)
    return yaml.isScalar(value) ? value.value : value
  }
  return { resolve, getNode, get, aliased }
}

function readScopeRow(yaml, row) {
  if (!yaml.isMap(row)) return false
  const insert = row.get('insert')
  if (yaml.isSeq(insert)) {
    return insert.items.some(plugin => yaml.isMap(plugin) && STOCK_IDS.has(plugin.get('id')))
  }
  const id = row.get('id')
  return PRESET_IDS.has(id) || (ADAPTERS.has(id) && row.get('disabled') === true)
}

// Keep the adapters a pair. Resolve their exports in the installed Bot release without loading it.
export function hasReadScopeAdapters(profile) {
  const manifest = JSON.parse(readFileSync(join(profile, 'node_modules', BOT_PACKAGE, 'package.json'), 'utf8'))
  if (manifest.exports == null) return false
  const require = createRequire(join(profile, 'package.json'))
  const available = [...ADAPTERS.values()].map(name => {
    try {
      require.resolve(`${BOT_PACKAGE}/${name}`)
      return true
    } catch (error) {
      if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
      return false
    }
  })
  if (available.some(Boolean) && !available.every(Boolean)) throw new Error('The Bot release exports only one file-scope adapter')
  return available.every(Boolean)
}

export function hasSandboxAdapter(profile, runtime) {
  const requireProfile = createRequire(join(profile, 'package.json'))
  const requireRuntime = createRequire(join(runtime, 'package.json'))
  try {
    // A lane swap keeps the same package path. Node caches package.json and resolution
    // results, so read the installed manifest again and resolve its file target by path.
    const folder = join(profile, 'node_modules', BOT_PACKAGE)
    const { exports } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
    const target = exports?.['./sandbox-local']
    if (typeof target !== 'string' || !target.startsWith('./')) return false
    const file = resolve(folder, target)
    if (!file.startsWith(folder + sep) || !statSync(file).isFile()) return false
    requireProfile.resolve(file)
    return [STOCK_SANDBOX, '@deepseek-ai/dsh-sandbox'].every(peer => {
      if (!existsSync(join(runtime, 'node_modules', peer, 'package.json'))) return false
      return existsSync(requireRuntime.resolve(peer))
    })
  } catch (error) {
    if (['ENOENT', 'MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) return false
    throw error
  }
}

function adaptPresetTools(yaml, nodes, config, available, replaceName) {
  const { resolve, get } = nodes
  const replaced = new Set()
  const visited = new Set()
  function visit(list) {
    if (!yaml.isSeq(list) || visited.has(list)) return
    visited.add(list)
    for (const node of list.items) {
      const row = resolve(node)
      if (!yaml.isMap(row)) continue
      for (const [tool, adapter] of ADAPTERS) {
        const stockName = `@deepseek-ai/dsh-${tool}`
        const adapterName = `${BOT_PACKAGE}/${adapter}`
        if (get(row, 'name') !== (available ? stockName : adapterName)) continue
        const name = available ? adapterName : stockName
        replaceName?.(row, name)
        row.set('name', name)
        replaced.add(tool)
      }
      if (get(row, 'group') === true) visit(get(row, 'config'))
    }
  }
  visit(get(config, 'plugins'))
  return replaced
}

function presetRegistrations(yaml, nodes, row) {
  const insert = nodes.get(row, 'insert')
  return yaml.isSeq(insert) ? insert.items.filter(plugin => nodes.get(plugin, 'name') === PRESET_NAME) : []
}

function profilePresets(yaml, patch, nodes, ids) {
  return patch.contents.items.flatMap(row => {
    const override = yaml.isMap(nodes.resolve(row)) && !nodes.resolve(row).has('insert')
    const name = nodes.get(row, 'name')
    const presets = override && (name === undefined || name === PRESET_NAME)
      ? [row] : presetRegistrations(yaml, nodes, row)
    return presets.filter(preset => ids.has(nodes.get(preset, 'id')))
  })
}

function adaptProfilePresets(yaml, patch, nodes, ids, available, replaceName) {
  let changed = false
  for (const preset of profilePresets(yaml, patch, nodes, ids)) {
    if (adaptPresetTools(yaml, nodes, nodes.get(preset, 'config'), available, replaceName).size > 0) changed = true
  }
  return changed
}

// `shared` marks a row that is also another row's: it, or a list or config it sits in, is an alias
// or named by one.
function presetPlugins(yaml, nodes, config) {
  const plugins = []
  const visited = new Set()
  const sharing = node => yaml.isAlias(node) || nodes.aliased.has(nodes.resolve(node))
  function visit(node, inherited) {
    const list = nodes.resolve(node)
    if (!yaml.isSeq(list) || visited.has(list)) return
    visited.add(list)
    const listShared = inherited || sharing(node)
    for (const item of list.items) {
      const row = nodes.resolve(item)
      if (!yaml.isMap(row)) continue
      const shared = listShared || sharing(item)
      plugins.push({ list, item, row, shared })
      if (nodes.get(row, 'group') === true) visit(row.get('config', true), shared)
    }
  }
  if (yaml.isMap(nodes.resolve(config))) visit(nodes.resolve(config).get('plugins', true), sharing(config))
  return plugins
}

// The values of a preset row the upgrade renames in place: a retired tool's id and name, and the
// name of a stock tool a read-scope adapter replaces.
function renamedParts(nodes, row, retired) {
  const name = nodes.get(row, 'name')
  const tool = retired.get(name)?.tool
  const stock = [...ADAPTERS.keys()].some(id => name === `@deepseek-ai/dsh-${id}`)
  return new Set([...tool || stock ? ['name'] : [], ...tool !== undefined && nodes.get(row, 'id') === tool ? ['id'] : []])
}

/**
 * The aliases inside the presets that take a renamed value, or a row that holds one, for something
 * the upgrade does not rename: another row's id, a key, or a setting in a plugin's own config. They
 * keep what the owner wrote, as a setting outside the presets does.
 */
function bystanders(yaml, patch, nodes, presets, retired) {
  const rows = new Set(presets.flatMap(preset => presetPlugins(yaml, nodes, nodes.get(preset, 'config')).map(({ row }) => row)))
  const renamed = new Set()
  for (const row of rows) {
    const parts = renamedParts(nodes, row, retired)
    if (parts.size > 0) renamed.add(row)
    for (const key of parts) renamed.add(nodes.getNode(row, key))
  }
  const reaches = (node, seen = new Set()) => {
    let found = false
    yaml.visit(node, {
      Node: (_, part) => {
        if (renamed.has(part)) found = true
        else if (yaml.isAlias(part) && !seen.has(part)) found = reaches(part.resolve(patch), seen.add(part))
        return found ? yaml.visit.BREAK : undefined
      },
    })
    return found
  }
  const found = new Set()
  for (const row of rows) {
    const follows = renamedParts(nodes, row, retired)
    const group = nodes.get(row, 'group') === true
    for (const pair of row.items) {
      const key = yaml.isScalar(pair.key) ? pair.key.value : undefined
      if (yaml.isAlias(pair.key) && reaches(pair.key)) found.add(pair.key)
      if (follows.has(key) || (group && key === 'config')) continue
      yaml.visit(pair.value, { Alias: (_, alias) => { if (reaches(alias)) found.add(alias) } })
    }
  }
  return found
}

/**
 * Read the managed presets as the owner wrote them, before any step changes one: a row two presets
 * share, or a name a row takes by alias, is decided on what it was, whichever preset comes first.
 * A tool is retired when no shipped preset names it and one names its replacement, so a preset that
 * ships no replacement still loses it. Only a profile that still names a retired tool is on the old
 * release: an old order or switch alone may be the owner's choice after the upgrade.
 */
function planUpgrade(yaml, nodes, presets, shipped) {
  const { get } = nodes
  const shippedNames = new Set([...shipped.values()].flatMap(config => presetPlugins(yaml, nodes, config)
    .map(({ row }) => get(row, 'name'))))
  const retired = new Map()
  for (const [tool, successor] of RETIRED_TOOLS) {
    const name = `@deepseek-ai/dsh-${tool}`
    const next = `@deepseek-ai/dsh-${successor}`
    if (!shippedNames.has(name) && shippedNames.has(next)) retired.set(name, { tool, successor, next })
  }
  const names = new Map()
  // The presets that hold each row, and the rows in each preset that take each id value.
  const holders = new Map()
  const consumers = new Map()
  const rowsIn = new Map()
  for (const preset of presets) {
    const rows = presetPlugins(yaml, nodes, get(preset, 'config')).map(({ row }) => row)
    rowsIn.set(preset, { rows, names: new Set(rows.map(row => get(row, 'name'))) })
    for (const row of rows) {
      names.set(row, get(row, 'name'))
      holders.set(row, (holders.get(row) ?? new Set()).add(preset))
      const id = renamedParts(nodes, row, retired).has('id') && nodes.getNode(row, 'id')
      if (id) consumers.set(id, [...consumers.get(id) ?? [], { preset, row }])
    }
  }
  const nameOf = row => names.has(row) ? names.get(row) : get(row, 'name')
  // A retired row beside its replacement leaves its preset; every other row stays there.
  const drops = (preset, row) => {
    const replacement = retired.get(nameOf(row))
    return replacement !== undefined && rowsIn.get(preset).names.has(replacement.next)
  }
  return {
    retired,
    pending: [...names.values()].some(name => retired.has(name)),
    nameOf,
    drops,
    // An id other retired rows take by alias is renamed in each of them with the row that holds it,
    // and a row that takes its id by alias renames its own. Each of those rows that stays in a preset
    // must not meet another row there that stays with the replacement's id.
    idFree: (row, id, { successor }) => {
      const takers = yaml.isAlias(id) ? [...holders.get(row) ?? []].map(preset => ({ preset, row })) : consumers.get(id) ?? []
      return takers.every(({ preset, row }) => drops(preset, row) || !rowsIn.get(preset).rows
        .some(other => get(other, 'id') === successor && !drops(preset, other)))
    },
  }
}

/**
 * Bring one managed preset from DSH 0.2.2-rc.2's stock values to the shipped preset's. A row two
 * presets share is renamed once, and a preset that has the replacement beside it drops its share.
 * Where one preset drops a row inside a value another keeps, each already holds its own (split).
 */
function upgradePreset(yaml, nodes, id, config, shipped, edit, plan) {
  const { get } = nodes
  const old = OLD_PRESETS.get(id)
  const plugins = presetPlugins(yaml, nodes, config)
  const shippedPlugins = presetPlugins(yaml, nodes, shipped)
  const named = (rows, name) => rows.find(({ row }) => get(row, 'name') === name)
  const nameOf = row => plan.nameOf(edit.origin(row))
  const withId = (rows, id) => rows.find(({ row }) => get(row, 'id') === id)
  const set = (row, key, node) => {
    const value = node.clone()
    if (row.has(key)) edit.replaceValue(row, key, value)
    else edit.addPair(row, key, value)
    row.set(key, value)
  }
  // An anchored value is the owner's: other rows may take theirs from it. An alias is the
  // owner's too: it says this setting follows another one, whatever that one's value is. So is
  // an explicit tag, such as `!!bool true`: the stock value never carried one. A copy of such a
  // value, one an upgrade step made, is still the owner's.
  const owners = node => node && [node, edit.origin(node)].some(part => part.anchor || part.tag || yaml.isAlias(part))
  const holds = (row, key, value) => get(row, key) === value && !owners(row.get(key, true))

  let retired = false
  const dropped = new Map()
  for (const [name, replacement] of plan.retired) {
    const { tool, successor, next } = replacement
    const beside = plugins.some(({ row }) => nameOf(row) === next)
    for (const { list, item, row } of plugins.filter(({ row }) => nameOf(row) === name)) {
      retired = true
      if (beside) {
        dropped.set(list, (dropped.get(list) ?? new Set()).add(item))
        continue
      }
      // Rename in place, so the owner's switch, settings and comments on the row stay. A row
      // reached twice, or whose name follows a value another preset renamed, is renamed once.
      if (get(row, 'name') !== next) {
        edit.replaceText(row, 'name', next)
        row.set('name', next)
      }
      const free = () => plan.idFree(edit.origin(row), edit.origin(row.get('id', true)), replacement)
      if (get(row, 'id') === tool && !withId(plugins, successor) && free()) {
        edit.replaceText(row, 'id', successor)
        row.set('id', successor)
      }
    }
  }
  for (const [list, items] of dropped) {
    edit.removeItems(list, items, undefined, { keepList: true })
    list.items = list.items.filter(item => !items.has(item))
  }

  // Only a preset still on the old release gets the rest: later owner choices are not redone.
  const newOrder = get(shipped, 'order')
  // A config another preset or setting shares is the owner's, as a shared row is.
  const oldOrder = plan.pending && old.order !== undefined && newOrder !== undefined && newOrder !== old.order
    && yaml.isMap(config) && !nodes.aliased.has(config) && holds(config, 'order', old.order)
  if (!retired && !oldOrder) return false
  if (oldOrder) set(config, 'order', shipped.get('order', true))
  for (const [plugin, key, value] of old.values ?? []) {
    const next = withId(shippedPlugins, plugin)?.row
    const mine = withId(plugins, plugin)
    // A row another preset or setting shares is the owner's: its old value may be theirs there.
    const own = mine?.shared ? undefined : mine?.row
    if (own && next?.has(key) && get(own, 'name') === get(next, 'name') && holds(own, key, value)) {
      set(own, key, next.get(key, true))
    }
  }
  // A list another preset or setting shares takes no new row: it would appear there too.
  const list = yaml.isMap(config) ? config.get('plugins', true) : undefined
  const sharedList = nodes.aliased.has(config) || yaml.isAlias(list) || nodes.aliased.has(list)
  for (const plugin of sharedList ? [] : old.added ?? []) {
    const index = shippedPlugins.findIndex(({ row }) => get(row, 'id') === plugin)
    if (index === -1 || withId(plugins, plugin) || named(plugins, get(shippedPlugins[index].row, 'name'))) continue
    const { list } = shippedPlugins[index]
    const before = list.items[list.items.indexOf(shippedPlugins[index].item) - 1]
    const rows = get(config, 'plugins')
    const place = rows.items.find(item => get(item, 'id') === get(before, 'id')) ?? rows.items.at(-1)
    const added = shippedPlugins[index].row.clone()
    edit.insertAfter(rows, place, added)
    rows.items.splice(rows.items.indexOf(place) + 1, 0, added)
  }
  return true
}

function removeUnavailableAdapters(yaml, patch) {
  const nodes = patchNodes(yaml, patch)
  const { get, resolve } = nodes
  const removed = new Set()
  const kept = new Set()
  const inserts = new Map()
  for (const row of patch.contents.items) {
    const insert = get(row, 'insert')
    if (!yaml.isSeq(insert) || inserts.has(insert)) continue
    const remaining = insert.items.filter(plugin => {
      const id = get(plugin, 'id')
      const stockId = STOCK_IDS.get(id)
      if (stockId !== undefined && get(plugin, 'name') === `${BOT_PACKAGE}/${ADAPTERS.get(stockId)}`) {
        removed.add(id)
        return false
      }
      kept.add(id)
      return true
    })
    if (remaining.length < insert.items.length) inserts.set(insert, remaining)
  }

  const items = patch.contents.items.filter(row => {
    if (inserts.get(get(row, 'insert'))?.length === 0) return false
    if (!yaml.isMap(resolve(row)) || resolve(row).has('insert')) return true
    const id = get(row, 'id')
    const stockId = STOCK_IDS.get(id)
    if (stockId === undefined) return true
    const name = get(row, 'name')
    if (name === undefined) return !removed.has(id) || kept.has(id)
    return name !== `${BOT_PACKAGE}/${ADAPTERS.get(stockId)}`
  })
  const removedRows = inserts.size > 0 || items.length !== patch.contents.items.length
  if (removedRows) {
    const aliases = new Map()
    yaml.visit(patch, { Alias: (_, node) => { aliases.set(node, resolve(node)) } })
    for (const [insert, remaining] of inserts) {
      if (remaining.length > 0) insert.items = remaining
    }
    patch.contents.items = items
    // Move an anchor from a retired row to the first setting that still uses it.
    yaml.visit(patch, { Alias: (_, node) => aliases.get(node) !== resolve(node) ? aliases.get(node) : undefined })
  }
  const changed = adaptProfilePresets(yaml, patch, nodes, PRESET_IDS, false)
  return removedRows || changed ? patch.toString() : null
}

function configureReadScopePatch(yaml, text, available, presetDirectory) {
  const patch = parsePatch(yaml, text)
  if (!available) {
    patch.contents.items = patch.contents.items.filter(row => !readScopeRow(yaml, row))
    return patch.toString()
  }
  // The preset list lives under config, which Cordis patches replace wholesale.
  // Derive that config from the installed preset and change only the tool module names.
  for (const [preset, tools] of PRESETS) {
    const id = `preset-${preset}`
    const source = parsePatch(yaml, readFileSync(join(presetDirectory, `${preset}.patch.yml`), 'utf8'))
    const config = source.getIn([0, 'insert', 0, 'config'], true)
    const replaced = adaptPresetTools(yaml, patchNodes(yaml, source), config, true)
    if (source.getIn([0, 'insert', 0, 'id']) !== id || replaced.size !== tools.length || !tools.every(tool => replaced.has(tool))) {
      throw new Error(`Unexpected DSH file tool registrations in the ${preset} preset`)
    }
    patch.add({ id, name: PRESET_NAME, config })
  }
  return patch.toString()
}

export function writeShippedProfilePatch(source, profile, runtime, { requireAdapters = false } = {}) {
  const available = hasReadScopeAdapters(profile)
  if (requireAdapters && !available) throw new Error('The desktop Bot release is missing the file-scope adapters')
  const yaml = createRequire(join(runtime, 'package.json'))('yaml')
  const text = readFileSync(join(source, PATCH_FILE), 'utf8')
  const presets = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'presets')
  writeFileSync(join(profile, PATCH_FILE), configureReadScopePatch(yaml, text, available, presets))
}

export function replaceProfilePatch(file, text, mode) {
  const scratch = mkdtempSync(join(dirname(file), '.profile-patch-'))
  try {
    const replacement = join(scratch, PATCH_FILE)
    writeFileSync(replacement, text, { mode: mode ?? 0o644 })
    if (mode !== undefined) chmodSync(replacement, mode)
    renameSync(replacement, file)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// Where each alias in a document stands and where the value it names stands, as paths of keys and
// indexes: the same for the file DSH reads and for the document the merge meant to write.
function aliasPlaces(yaml, document) {
  const place = new Map()
  const aliases = []
  const walk = (node, at) => {
    if (!yaml.isNode(node)) return
    place.set(node, at)
    if (yaml.isAlias(node)) aliases.push(node)
    else if (yaml.isMap(node)) {
      for (const [index, pair] of node.items.entries()) {
        const key = yaml.isScalar(pair.key) ? JSON.stringify(pair.key.value) : `#${index}`
        walk(pair.key, `${at}/${key}?`)
        walk(pair.value, `${at}/${key}`)
      }
    } else if (yaml.isSeq(node)) node.items.forEach((item, index) => walk(item, `${at}/${index}`))
  }
  walk(document.contents, '')
  return new Map(aliases.map(alias => [place.get(alias), place.get(alias.resolve(document))]))
}

/**
 * Give each managed preset that stands in the patch by alias, or in an insert or a list taken by
 * alias, its own copy there, so no step reaches the owner's template it came from. Run first, on
 * the parsed document. Each copy is written out at its alias only if the upgrade changes it.
 */
function ownPresets(yaml, patch) {
  const nodes = patchNodes(yaml, patch)
  const adopted = []
  const managed = node => PRESET_IDS.has(nodes.get(node, 'id')) && [undefined, PRESET_NAME].includes(nodes.get(node, 'name'))
  // The template in full, without anchors. An alias in it stays only where it names the same value.
  const copyAt = (alias, put, targets, seen) => {
    const target = targets.get(alias)
    if (seen.has(target)) throw new Error('A preset the profile takes by alias holds itself')
    const value = target.clone()
    const inner = []
    yaml.visit(target, { Alias: (_, node) => { inner.push(targets.get(node) ?? node.resolve(patch)) } })
    const taken = new Map()
    yaml.visit(value, {
      Node: (_, node) => {
        node.srcToken = undefined
        delete node.anchor
        if (yaml.isAlias(node)) taken.set(node, inner[taken.size])
      },
    })
    put(value)
    yaml.visit(value, {
      Alias: (key, node, path) => {
        if (!taken.has(node) || node.resolve(patch) === taken.get(node)) return undefined
        const parent = path.at(-1)
        const place = part => { if (yaml.isPair(parent)) parent[key] = part; else parent.items[key] = part }
        return copyAt(node, place, taken, new Set([...seen, target]))
      },
    })
    return value
  }
  const adopt = (alias, put, at) => {
    const target = alias.resolve(patch)
    const was = target.toJS(patch)
    const value = copyAt(alias, put, new Map([[alias, target]]), new Set())
    value.range = alias.range
    const write = present => {
      const now = at()
      return present.has(now) && !isDeepStrictEqual(now.toJS(patch), was) ? now : undefined
    }
    adopted.push({ alias, target, value, token: alias.srcToken, write })
  }
  const items = patch.contents.items
  for (const [index, item] of items.entries()) {
    const insert = nodes.get(item, 'insert')
    const inserted = yaml.isSeq(insert) && insert.items.some(plugin => nodes.get(plugin, 'name') === PRESET_NAME && managed(plugin))
    if (!inserted && !(yaml.isMap(nodes.resolve(item)) && !nodes.resolve(item).has('insert') && managed(item))) continue
    if (yaml.isAlias(item)) {
      adopt(item, value => { items[index] = value }, () => adopted.find(({ alias }) => alias === item).value)
      continue
    }
    if (!inserted) continue
    const pair = item.items.find(({ value }) => nodes.resolve(value) === insert)
    if (yaml.isAlias(pair.value)) {
      adopt(pair.value, value => { pair.value = value }, () => pair.value)
      continue
    }
    for (const [place, plugin] of insert.items.entries()) {
      if (!yaml.isAlias(plugin) || !managed(plugin)) continue
      adopt(plugin, value => { insert.items[place] = value }, () => adopted.find(({ alias }) => alias === plugin).value)
    }
  }
  return adopted
}

// Use the parsed document for merge decisions and the original source for owner text.
function patchSource(yaml, patch, text, adopted = []) {
  const edits = []
  const newline = text.match(/\r?\n/)?.[0] ?? '\n'
  const replace = (start, end, value) => edits.push({ start, end, value })
  const insert = (offset, value) => replace(offset, offset, value.replace(/\r?\n/g, newline))
  const fragment = new yaml.Document(undefined, { schema: patch.schema })
  fragment.directives = patch.directives.clone()
  const render = (node, flow) => {
    fragment.contents = node
    const value = fragment.toString({
      directives: false,
      verifyAliasOrder: false,
      lineWidth: 0,
      collectionStyle: flow ? 'flow' : undefined,
      flowCollectionPadding: false,
      trailingComma: flow,
    })
    return flow ? value.slice(1, -2) : value
  }
  const beforeNext = body => body.endsWith('\n') ? body : `${body}, `
  const indentLines = (body, indent) => body.replace(/^(?=.)/gm, ' '.repeat(indent))
  const startLine = offset => Math.max(text.charCodeAt(0) === 0xfeff ? 1 : 0, text.lastIndexOf('\n', offset - 1) + 1)
  // A node that ends in a comment at its keys' indentation also takes in the next line's indent.
  const blockEnd = offset => /^[ \t]*$/.test(text.slice(startLine(offset), offset)) ? startLine(offset) : offset
  const root = patch.contents.srcToken
  // What keepAnchors moved back: the copy of each node (`copyOf`), the node each copy was made from
  // (`madeFrom`), and the aliases whose place a copy took (`slots`). `moved` holds every node of a
  // value already copied back: a value is copied at most once, so a chain of removed anchors, or
  // a value that names its own anchor, expands only as far as it reaches.
  // `splits` holds what separate set apart, each written out at its alias only if the upgrade changed it.
  // `made` holds every node of those copies: they are written out from the document, never kept as text.
  const relocation = {
    copyOf: new Map(), madeFrom: new Map(), moved: new Set(), made: new Set(), slots: [], splits: [...adopted],
    check: () => {}, unshadow: () => {},
  }
  const original = new Map(patch.contents.items.map((row, index) => [row, root?.items[index]]))

  // The tokens before a block collection inside the patch: its key's colon or its dash, then its
  // anchor, tag and comments. The patch's own top list has none.
  function blockProps(token) {
    const find = parent => {
      for (const item of parent.items ?? []) {
        if (item.value === token) return item.sep ?? item.start
        if (item.value?.type === 'block-map' || item.value?.type === 'block-seq') {
          const found = find(item.value)
          if (found) return found
        }
      }
    }
    return root ? find(root) : undefined
  }

  function insertBlock(end, body, indent) {
    const offset = blockEnd(end)
    const prefix = offset > startLine(offset) ? '\n' : ''
    insert(offset, prefix + indentLines(body, indent))
  }

  // One line in place of an alias: flow style, which also quotes multi-line strings, and no comments.
  function writeAt(token, node) {
    yaml.visit(node, {
      Node: (_, part) => {
        delete part.comment
        delete part.commentBefore
      },
    })
    fragment.contents = node
    const body = fragment.toString({
      directives: false, verifyAliasOrder: false, lineWidth: 0, collectionStyle: 'flow', flowCollectionPadding: false,
    })
    // A long or multi-line value takes more lines: each goes deeper than the innermost row or key on
    // the line the alias is on.
    const indent = ' '.repeat(/^[ \t]*(?:- +)*/.exec(text.slice(startLine(token.offset)))[0].length + 2)
    replace(token.offset, token.offset + token.source.length, body.trimEnd().replaceAll('\n', newline + indent))
  }

  // A copy of `node` and its parts. `own` keeps its place in the text: the copy stands where the
  // node stood, takes its edits and keeps its anchors. Otherwise the copy is written out whole.
  // `shared` says which parts other rows still take: their copies join `aliased`.
  function duplicate(node, own, aliased, shared) {
    const { madeFrom, copyOf } = relocation
    const value = node.clone()
    const parts = root => {
      const list = []
      yaml.visit(root, { Node: (_, part) => { list.push(part) }, Pair: (_, part) => { list.push(part) } })
      return list
    }
    const from = parts(node)
    for (const [index, part] of parts(value).entries()) {
      if (yaml.isPair(part)) {
        if (own) part.srcToken = from[index].srcToken
        continue
      }
      madeFrom.set(part, from[index])
      if (shared(from[index])) aliased.add(part)
      if (own) copyOf.set(from[index], part)
      else {
        part.srcToken = undefined
        delete part.anchor
      }
    }
    return value
  }

  function appendFlow(token, body, count) {
    const trailingComma = token.items.length > count && token.items.at(-1).start.some(part => part.type === 'comma')
    const separator = count > 0 && !trailingComma ? ', ' : ''
    insert(token.end[0].offset, separator + body.replaceAll('\n', '\n' + ' '.repeat(token.indent)))
  }

  return {
    // The owner's node a step's copy was made from.
    origin(node) {
      while (relocation.madeFrom.has(node)) node = relocation.madeFrom.get(node)
      return node
    },
    /**
     * Set apart, before any step changes the document, each value a managed preset shares with a
     * setting outside the managed presets (`roots`: each preset's config pair). The outside setting
     * keeps the value as the owner wrote it: a value whose home is in a preset stays there for the
     * upgrade, and each outside alias that reaches it takes a copy; a collection a preset takes by
     * alias from outside becomes the preset's own copy. Each is written out only if the upgrade
     * changes it, so an unchanged profile keeps its aliases. The aliases in `apart` stand inside a
     * preset and are kept the same way (bystanders).
     */
    separate(roots, targets, aliased, apart) {
      const configs = new Set(roots.map(pair => pair.value))
      const targetOf = alias => targets.get(alias) ?? alias.resolve(patch)
      // What a setting outside the presets holds or reaches by alias.
      const external = new Set()
      const outside = []
      yaml.visit(patch, {
        Node: (key, node, path) => {
          if (configs.has(node)) return yaml.visit.SKIP
          external.add(node)
          if (yaml.isAlias(node)) outside.push({ alias: node, parent: path.at(-1), key })
          return undefined
        },
      })
      for (const pair of roots) {
        yaml.visit(pair, {
          Alias: (key, node, path) => { if (apart.delete(node)) outside.push({ alias: node, parent: path.at(-1), key }) },
        })
      }
      const kept = new Set(outside.map(({ alias }) => alias))
      // An alias to a preset's row or list reaches into its config too.
      const reached = new Set()
      const reach = node => yaml.visit(node, {
        Node: (_, part) => {
          if (reached.has(part)) return yaml.visit.SKIP
          reached.add(part)
          external.add(part)
          if (yaml.isAlias(part)) reach(targetOf(part))
          return undefined
        },
      })
      for (const { alias } of outside) reach(targetOf(alias))

      // Within the presets: values outside settings reach (`homes`), and the aliases (`taken`).
      const homes = []
      const taken = []
      const inside = new Set()
      const walk = (node, put, at) => {
        if (kept.has(node)) return undefined
        if (yaml.isAlias(node)) return taken.push({ alias: node, put, at })
        if (external.has(node)) return homes.push({ node, put, was: node.toJS(patch), parts: new Set() })
        if (yaml.isMap(node)) {
          for (const pair of node.items) walk(pair.value, value => { pair.value = value }, () => pair.value)
        } else if (yaml.isSeq(node)) {
          const at = value => node.items.includes(value) ? value : undefined
          for (const [index, item] of node.items.entries()) walk(item, value => { node.items[index] = value }, at)
        }
        return undefined
      }
      for (const pair of roots) {
        yaml.visit(pair.value, { Alias: (_, alias) => { if (!kept.has(alias)) inside.add(targetOf(alias)) } })
        walk(pair.value, value => { pair.value = value }, () => pair.value)
      }
      for (const home of homes) yaml.visit(home.node, { Node: (_, part) => { home.parts.add(part) } })
      const reaches = (node, parts) => {
        let found = false
        yaml.visit(node, {
          Node: (_, part) => {
            found = parts.has(part)
            return found ? yaml.visit.BREAK : undefined
          },
        })
        return found
      }
      // A copy as the owner wrote it, made before any step changes the preset's value: an alias
      // inside it that also reaches that value takes a copy too.
      const asWritten = (target, seen) => {
        if (seen.has(target)) throw new Error('A preset value a setting outside the presets takes holds itself')
        const value = duplicate(target, false, aliased, () => false)
        yaml.visit(value, {
          Alias: (_, alias) => {
            const inner = targetOf(relocation.madeFrom.get(alias) ?? alias)
            return homes.some(home => reaches(inner, home.parts)) ? asWritten(inner, new Set([...seen, target])) : undefined
          },
        })
        return value
      }
      const copies = []
      for (const { alias, parent, key } of outside) {
        const hit = homes.filter(home => reaches(targetOf(alias), home.parts))
        if (hit.length > 0) copies.push({ alias, parent, key, hit, value: asWritten(targetOf(alias), new Set()) })
      }
      for (const home of homes) {
        home.copy = duplicate(home.node, true, aliased, part => inside.has(part))
        home.put(home.copy)
      }
      for (const { alias, parent, key, hit, value } of copies) {
        if (yaml.isPair(parent)) parent[key] = value
        else parent.items[key] = value
        const changed = nodes => hit.some(({ copy, was }) => !nodes.has(copy) || !isDeepStrictEqual(copy.toJS(patch), was))
        // An alias inside a preset's own copy has no text of its own: the copy is written out whole.
        if (alias.srcToken) {
          relocation.splits.push({ alias, value, token: alias.srcToken, write: nodes => changed(nodes) ? value : undefined })
        }
      }
      // A preset's own copy of an outside collection: an outside collection the copy takes by alias,
      // at any depth, becomes part of the copy too, so no step reaches the outside one through it.
      const ownCopy = (target, seen) => {
        if (seen.has(target)) throw new Error('An outside value a preset takes holds itself')
        const value = duplicate(target, false, aliased, part => aliased.has(part))
        yaml.visit(value, {
          Alias: (_, alias) => {
            const inner = targetOf(relocation.madeFrom.get(alias) ?? alias)
            return external.has(inner) && yaml.isCollection(inner) ? ownCopy(inner, new Set([...seen, target])) : undefined
          },
        })
        return value
      }
      for (const { alias, put, at } of taken) {
        const target = alias.resolve(patch)
        if (!external.has(target) || !yaml.isCollection(target)) continue
        const was = target.toJS(patch)
        const value = ownCopy(target, new Set())
        value.range = alias.range
        put(value)
        if (!alias.srcToken) continue
        relocation.splits.push({
          alias,
          value,
          token: alias.srcToken,
          write: nodes => {
            const now = at(value)
            return now && nodes.has(now) && (now !== value || !isDeepStrictEqual(now.toJS(patch), was)) ? now : undefined
          },
        })
      }
    },
    /**
     * Give a preset (`roots`: each preset's config pair and the preset) its own copy of a value it
     * takes by alias from another preset's config when a row inside that value would leave one of
     * the two and stay in the other (`differs`, on the rows as the owner wrote them). Each preset
     * then upgrades its own, and the copy is written out at the alias only if the upgrade changed it.
     * Run after separate, before any step changes the document.
     */
    split(roots, targets, aliased, differs) {
      const { copyOf, madeFrom } = relocation
      const origin = node => {
        while (madeFrom.has(node)) node = madeFrom.get(node)
        return node
      }
      const latest = node => {
        while (copyOf.has(node)) node = copyOf.get(node)
        return node
      }
      const targetOf = alias => latest(targets.get(origin(alias)) ?? alias.resolve(patch))
      const home = new Map()
      for (const [pair, preset] of roots) yaml.visit(pair.value, { Node: (_, node) => { home.set(node, preset) } })
      // The rows a value holds, at any depth and through its aliases; not the value itself.
      const rowsIn = value => {
        const rows = []
        const seen = new Set([value])
        const visit = node => {
          const part = yaml.isAlias(node) ? targetOf(node) : node
          if (!yaml.isCollection(part) || seen.has(part)) return
          seen.add(part)
          if (yaml.isMap(part)) rows.push(part)
          for (const item of part.items) visit(yaml.isPair(item) ? item.value : item)
        }
        for (const item of value.items) visit(yaml.isPair(item) ? item.value : item)
        return rows
      }
      const walk = (node, put, at, preset, seen) => {
        if (yaml.isAlias(node)) {
          const target = targetOf(node)
          const from = home.get(target)
          if (from === undefined || from === preset || !yaml.isCollection(target)) return
          if (!rowsIn(target).some(row => differs(preset, from, origin(row)))) return
          if (seen.has(target)) throw new Error('A preset value another preset takes holds itself')
          const was = target.toJS(patch)
          const value = duplicate(target, false, aliased, part => aliased.has(part))
          value.range = node.range
          put(value)
          // An alias inside a copy has no text of its own: the copy around it is written out whole.
          if (node.srcToken) {
            relocation.splits.push({
              alias: node,
              value,
              token: node.srcToken,
              write: nodes => {
                const now = at(value)
                return now && nodes.has(now) && (now !== value || !isDeepStrictEqual(now.toJS(patch), was)) ? now : undefined
              },
            })
          }
          walk(value, put, at, preset, new Set([...seen, target]))
        } else if (yaml.isMap(node)) {
          for (const pair of node.items) walk(pair.value, value => { pair.value = value }, () => pair.value, preset, seen)
        } else if (yaml.isSeq(node)) {
          const at = value => node.items.includes(value) ? value : undefined
          for (const [index, item] of node.items.entries()) walk(item, value => { node.items[index] = value }, at, preset, seen)
        }
      }
      for (const [pair, preset] of roots) walk(pair.value, value => { pair.value = value }, () => pair.value, preset, new Set())
    },
    // A list, row or value without a source token was moved back from a removed row: it is
    // written out whole where its alias stood (keepAnchors), so it takes no edit of its own here.
    // `keepList`: a block list that loses every item is written `[]`, after its key or its dash
    // and their anchor or tag: with no value at all, its key would read null.
    removeItems(sequence, removed, managedComment, { keepList = false } = {}) {
      const token = sequence.srcToken
      if (!token) return
      const commaAt = index => token.items[index]?.start.find(part => part.type === 'comma')
      const flow = token.type === 'flow-collection'
      let kept = 0
      const gone = new Set()
      for (const [index, item] of sequence.items.entries()) {
        if (!removed.has(item)) {
          if (flow && kept === 0 && index > 0) {
            const comma = commaAt(index)
            if (comma) replace(comma.offset, comma.offset + 1, '')
          }
          kept += 1
          continue
        }
        // A flow item's anchor and tag come before its value: they go with it.
        const props = part => part.type === 'seq-item-ind' || (flow && (part.type === 'anchor' || part.type === 'tag'))
        let start = token.items[index].start.find(props)?.offset ?? item.range[0]
        if (flow) {
          const comma = commaAt(index)
          if (comma && !gone.has(comma) && /^[ \t]*$/.test(text.slice(comma.offset + 1, start))) start = comma.offset
          else if (comma && kept > 0) {
            // A comment or a new line follows the comma of the row before: that comma stays, for
            // the row that comes next, and the one after the removed row goes.
            const next = commaAt(index + 1)
            if (next) replace(next.offset, next.offset + 1, '')
            gone.add(next)
          } else if (comma) replace(comma.offset, comma.offset + 1, '')
        } else {
          const line = startLine(start)
          if (/^[ \t]*$/.test(text.slice(line, start))) start = line
          if (managedComment?.(item) && start > 0) {
            const previous = startLine(start - 1)
            if (text.slice(previous, start).trim() === SANDBOX_COMMENT) start = previous
          }
        }
        replace(start, flow ? item.range[1] : blockEnd(item.range[2]), '')
      }
      const trailingComma = commaAt(sequence.items.length)
      if (flow && kept === 0 && trailingComma) replace(trailingComma.offset, trailingComma.offset + 1, '')
      if (!flow && kept === 0 && keepList && sequence.items.length > 0) {
        const props = blockProps(token)
        const last = props?.findLast(part => ['map-value-ind', 'seq-item-ind', 'anchor', 'tag'].includes(part.type))
        if (!last) throw new Error('The profile patch upgrade cannot write an emptied list')
        insert(last.offset + last.source.length, ' []')
      }
    },
    insertAfter(sequence, item, added) {
      const token = sequence.srcToken
      if (!token) return
      const flow = token.type === 'flow-collection'
      const fragment = new yaml.YAMLSeq(patch.schema)
      fragment.items = [added]
      const body = render(fragment, flow)
      if (!flow) return insertBlock(item.range[1], body, token.indent)
      const row = body.trim().replace(/,$/, '').replaceAll('\n', '\n' + ' '.repeat(token.indent))
      // A comment on the comma's line still describes the row before it: the new row starts the next line.
      const comment = /^[ \t]*,[ \t]*#[^\n]*\n([ \t]*)/.exec(text.slice(item.range[1]))
      if (comment) insert(item.range[1] + comment[0].length, `${row},${newline}${comment[1]}`)
      else insert(item.range[1], `, ${row}`)
    },
    replaceValue(row, key, value) {
      const node = row.get(key, true)
      const source = node.srcToken
      if (!source) return
      // The old value's tag goes with it: the new value brings its own.
      const pair = row.items.find(pair => pair.value === node)
      const tag = pair?.srcToken?.sep?.find(part => part.type === 'tag')
      const start = tag && tag.offset < source.offset ? tag.offset : source.offset
      replace(start, source.offset + source.source.length, render(value, false).trimEnd())
    },
    replaceText(row, key, text) {
      const source = row.get(key, true)?.srcToken
      if (!source) return
      const token = structuredClone(source)
      yaml.CST.setScalarValue(token, text, { afterKey: true, inFlow: row.flow })
      if (token.type === 'block-scalar') token.source = token.source.replaceAll('\n', newline)
      replace(source.offset, source.offset + yaml.CST.stringify(source).length, yaml.CST.stringify(token))
    },
    addPair(plugin, key, value) {
      const token = plugin.srcToken
      if (!token) return
      const flow = token.type === 'flow-collection'
      const body = render(patch.createNode({ [key]: value }), flow)
      if (flow) appendFlow(token, body, plugin.items.length)
      else insertBlock(plugin.range[1], body, token.indent)
    },
    addAnchor(row, anchor) {
      const pair = row.items.find(pair => pair.key?.value === 'config')
      const colon = pair?.srcToken?.sep?.find(token => token.type === 'map-value-ind')
      if (!colon) return
      const offset = colon.offset + 1
      const space = /\S/.test(text.charAt(offset)) ? ' ' : ''
      insert(offset, ` &${anchor}${space}`)
    },
    // `targets` maps each alias to the node it named before any row was removed, and `aliased`
    // holds those nodes. When a node left with a removed row, the first alias still in the
    // document takes its value and anchor, so the later aliases keep resolving to the same value.
    // Run before each step that reads the document, so the step reads the moved value: a preset
    // that follows another's removed row upgrades the value it now holds. A moved anchor in the way
    // of another alias is dropped or renamed then too (unshadow), before any step reads through
    // that alias, and an alias still naming another value refuses the merge (check): a step that
    // read it would upgrade, or leave, rows the owner never put there.
    relocate(targets, aliased) {
      const { copyOf, madeFrom, moved, made, slots } = relocation
      const present = new Set()
      yaml.visit(patch, { Node: (_, node) => { present.add(node) } })
      const latest = node => {
        while (copyOf.has(node)) node = copyOf.get(node)
        return node
      }
      const targetOf = alias => {
        let node = alias
        while (madeFrom.has(node)) node = madeFrom.get(node)
        const target = targets.get(node)
        return target && latest(target)
      }
      const lost = target => target && !present.has(target)
      const take = target => {
        const nodes = []
        yaml.visit(target, { Node: (_, node) => { nodes.push(node) } })
        const value = target.clone()
        const copies = []
        yaml.visit(value, { Node: (_, node) => { copies.push(node) } })
        for (const [index, copy] of copies.entries()) {
          const node = nodes[index]
          madeFrom.set(copy, node)
          present.add(copy)
          made.add(copy)
          // Written out whole at the end, from the value as the upgrade leaves it.
          copy.srcToken = undefined
          if (aliased.has(node)) aliased.add(copy)
          // A node already moved back keeps its one anchor there; this copy is an equal plain value.
          if (moved.has(node)) delete copy.anchor
          else {
            moved.add(node)
            copyOf.set(node, copy)
          }
        }
        // An alias in the value whose anchor also left with a removed row takes that value too.
        yaml.visit(value, {
          Alias: (_, node) => {
            const inner = targetOf(node)
            return lost(inner) ? take(inner) : undefined
          },
        })
        return value
      }
      yaml.visit(patch, {
        Alias: (key, node, path) => {
          const target = targetOf(node)
          if (!lost(target)) return undefined
          const value = take(target)
          // Where the alias stood, for a removal that later takes the moved row out again.
          value.range = node.range
          if (node.srcToken) slots.push({ parent: path.at(-1), key, token: node.srcToken, value })
          return value
        },
      })
      // A moved anchor lands where its first alias stood, which can be after another of the owner's
      // anchors of the same name, and then takes the aliases after it that mean that one. When the
      // anchor in the copy is the one in the way: with no alias left that follows it, the copy drops
      // it; when some still follow it, and all of them are written out from the document too, the
      // anchor and those aliases take a name no one uses. Any other mix is left to check, to refuse.
      relocation.unshadow = () => {
        const done = new Set()
        for (;;) {
          const aliases = []
          yaml.visit(patch, { Alias: (_, node) => { aliases.push(node) } })
          const wrong = aliases.find(node => {
            const target = targetOf(node)
            return target && node.resolve(patch) !== target
          })
          const shadow = wrong?.resolve(patch)
          if (!shadow || !made.has(shadow) || shadow.srcToken || done.has(shadow)) return
          done.add(shadow)
          const followers = aliases.filter(node => targetOf(node) === shadow)
          if (followers.some(node => !made.has(node) || node.srcToken)) return
          if (followers.length === 0) {
            delete shadow.anchor
            continue
          }
          const used = new Set()
          yaml.visit(patch, { Node: (_, node) => { used.add(yaml.isAlias(node) ? node.source : node.anchor) } })
          let name
          for (let n = 2; !name; n++) {
            const next = `${shadow.anchor}${n}`
            if (!used.has(next) && !text.includes(`&${next}`) && !text.includes(`*${next}`)) name = next
          }
          shadow.anchor = name
          for (const node of followers) node.source = name
        }
      }
      relocation.check = () => yaml.visit(patch, {
        // A moved anchor can share its name with another of the owner's anchors. Refuse the merge
        // rather than let an alias after it follow another value.
        Alias: (_, node) => {
          const target = targetOf(node)
          if (target && node.resolve(patch) !== target) {
            throw new Error(`Alias *${node.source} would name another value after the upgrade`)
          }
        },
      })
      relocation.unshadow()
      relocation.check()
    },
    keepAnchors(targets, aliased) {
      const nodesIn = () => {
        const present = new Set()
        yaml.visit(patch, { Node: (_, node) => { present.add(node) } })
        return present
      }
      const latest = node => {
        while (relocation.copyOf.has(node)) node = relocation.copyOf.get(node)
        return node
      }
      // What separate and split set apart and the upgrade left as it was keeps its alias in the
      // text. The document takes that alias back in place of the copy, so a moved anchor that would
      // take it is seen and dropped or renamed like any other (unshadow), and check refuses what is
      // left: an alias kept as text still names the value it named, also when the two hold the same.
      // A copy that no longer holds what its alias names stays a copy, for finish to refuse.
      let present = nodesIn()
      const writes = []
      for (const { alias, value, token, write } of relocation.splits) {
        const node = write(present)
        if (node) {
          writes.push({ token, write })
          continue
        }
        const target = latest(targets.get(alias))
        if (!present.has(value) || !present.has(target)) continue
        if (!isDeepStrictEqual(target.toJS(patch), value.toJS(patch))) continue
        yaml.visit(patch, { Node: (_, node) => node === value ? alias : undefined })
        // A top-level row back at its alias is still the owner's row, not one the merge adds.
        if (original.has(value)) original.set(alias, original.get(value))
      }
      this.relocate(targets, aliased)
      present = nodesIn()
      for (const { parent, key, token, value } of relocation.slots) {
        // A moved value stays at its alias, or the value a later step put there in its place.
        const node = yaml.isPair(parent) ? parent[key] : value
        if (!present.has(node) || (yaml.isSeq(parent) && !parent.items.includes(node))) continue
        writeAt(token, node)
      }
      for (const { token, write } of writes) {
        const node = write(present)
        if (node) writeAt(token, node)
      }
      relocation.check()
    },
    // `same`: the text must also mean what the merged document holds.
    finish({ same = false } = {}) {
      // A rendered fragment can refer to an anchor elsewhere in the merged document.
      const anchors = new Set()
      yaml.visit(patch, {
        Node: (_, node) => { if (node.anchor) anchors.add(node.anchor) },
        Alias: (_, node) => {
          if (!anchors.has(node.source)) throw new Error(`Unresolved alias (the anchor must be set before the alias): ${node.source}`)
        },
      })
      const flow = root?.type === 'flow-collection'
      const added = new yaml.YAMLSeq(patch.schema)
      const flush = next => {
        if (added.items.length === 0) return
        const body = render(added, flow)
        if (flow) {
          const comma = next?.start.find(token => token.type === 'comma')
          if (!next) appendFlow(root, body, original.size)
          else if (!comma) insert(root.offset + 1, beforeNext(body))
          else {
            // A comment on the comma's line still describes the preceding owner row.
            const offset = comma.offset + 1
            const comment = /^[ \t]*#[^\n]*\n/.exec(text.slice(offset))
            insert(offset + (comment?.[0].length ?? 0), beforeNext(body))
          }
        } else {
          let offset = patch.contents.range?.[1] ?? patch.range?.[1] ?? text.length
          if (next) {
            const first = next.start[0].offset
            const line = startLine(first)
            offset = /\S/.test(text.slice(line, first)) ? text.indexOf('\n', first) + 1 : line
          }
          insertBlock(offset, body, root?.indent ?? 0)
        }
        added.items = []
      }
      for (const row of patch.contents.items) {
        if (original.has(row)) flush(original.get(row))
        else added.items.push(row)
      }
      flush()
      let offset = 0
      let result = ''
      for (const { start, end, value } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
        // Two edits over one stretch of text would write a file no step meant.
        if (start < offset) throw new Error('The profile patch upgrade overlapped its own edits')
        result += text.slice(offset, start) + value
        offset = end
      }
      result += text.slice(offset)
      // Read the file as DSH will before anyone writes it: it parses, and every alias resolves.
      // `!!js` stays text here, never run.
      const written = yaml.parseDocument(result, { customTags: [JS_TAG] })
      if (written.errors.length) throw new Error(`The upgraded profile patch would not parse: ${written.errors[0].message}`)
      if (written.contents !== null && !yaml.isSeq(written.contents)) throw new Error('The upgraded profile patch is not a sequence')
      const value = written.toJS()
      if (same && !isDeepStrictEqual(value, patch.toJS() ?? [])) {
        throw new Error('The upgraded profile patch would not hold the upgraded settings')
      }
      // Equal values are not enough: an alias that names another value holding the same today
      // would follow that one after the owner's next change. Each alias in the file must stand
      // where the merged document has one and name the value that one names.
      if (same && !isDeepStrictEqual(aliasPlaces(yaml, written), aliasPlaces(yaml, patch))) {
        throw new Error('An alias in the upgraded profile patch would name another value')
      }
      return result
    },
  }
}

/** Reconcile the managed sandbox rows after the plugin lane has picked the Bot release. */
export function reconcileSandboxPatch(yaml, text, available, log = () => {}) {
  const patch = parsePatch(yaml, text, { allowOpaque: true, keepSourceTokens: true })
  if (!patch) return null
  const nodes = patchNodes(yaml, patch)
  const { get } = nodes
  const rows = patch.contents.items
  const inserts = new Map()
  const overrides = []
  let oursOff = false
  for (const row of rows) {
    const insert = get(row, 'insert')
    if (yaml.isSeq(insert)) {
      const ours = insert.items.filter(plugin => get(plugin, 'id') === SANDBOX_ID && get(plugin, 'name') === SANDBOX_ADAPTER)
      if (ours.length === 0) continue
      inserts.set(row, { insert, ours })
      oursOff ||= ours.some(plugin => get(plugin, 'disabled') === true)
    } else {
      const id = get(row, 'id')
      const name = get(row, 'name')
      if (id === 'sandbox' && (name === undefined || name === STOCK_SANDBOX)) overrides.push(row)
      if (id === SANDBOX_ID && get(row, 'disabled') === true) oursOff = true
    }
  }

  const ours = inserts.size > 0
  const managed = new Set(overrides.filter(row => ours && yaml.isMap(row)
    && row.items.length === 3 && row.get('name') === STOCK_SANDBOX && row.get('disabled') === true))
  const own = overrides.length > managed.size
  if (own) log("sandbox: the profile configures DSH's sandbox row; Automagik's ssh drop-in fix stays off")

  const edit = patchSource(yaml, patch, text)
  const removed = new Set()
  if (own || (ours && !available && !oursOff)) {
    for (const [row, { insert, ours }] of inserts) {
      if (ours.length === insert.items.length && yaml.isMap(row) && row.items.length === 1) removed.add(row)
      else edit.removeItems(insert, new Set(ours))
    }
  }
  if (own || !available || oursOff) {
    for (const row of managed) removed.add(row)
    if (removed.size > 0) edit.removeItems(patch.contents, removed, row => inserts.has(row))
    const updated = edit.finish()
    if (updated === text) return null
    if (!own && !available) log('sandbox: the Automagik adapter is unavailable; DSH uses its stock sandbox')
    return updated
  }

  if (managed.size > 0) return null
  const disable = { id: 'sandbox', name: STOCK_SANDBOX, disabled: true }
  if (!ours) {
    const adapter = patch.createNode({ insert: [{ id: SANDBOX_ID, name: SANDBOX_ADAPTER }] })
    if (!patch.contents.flow) adapter.commentBefore = SANDBOX_COMMENT.slice(1)
    rows.push(adapter)
  }
  rows.push(patch.createNode(disable))
  return edit.finish()
}

/** Merge registrations by insert target and plugin id, and settings by override operation. */
export function mergePatch(yaml, user, shipped, { readScopeOnly = false, readScopeAvailable = true } = {}) {
  if (!readScopeAvailable) {
    // Adapter-free upgrades have always carried opaque patches through unchanged.
    const patch = parsePatch(yaml, user, { allowOpaque: true })
    return patch === null ? null : removeUnavailableAdapters(yaml, patch)
  }
  const source = parsePatch(yaml, shipped)
  const rows = source.contents.items.filter(row => !readScopeOnly || readScopeRow(yaml, row))
  if (rows.length === 0) return null
  const patch = parsePatch(yaml, user, { keepSourceTokens: true })
  if (!readScopeOnly && user.trim() === '[]') return shipped

  const items = patch.contents.items
  const adopted = ownPresets(yaml, patch)
  const sourceText = patchSource(yaml, patch, user, adopted)
  // What each owner alias names, before an upgrade drops a retired row that holds its anchor.
  const aliasTargets = new Map()
  yaml.visit(patch, { Alias: (_, node) => { aliasTargets.set(node, node.resolve(patch)) } })
  const aliased = new Set(aliasTargets.values())
  for (const { alias, target } of adopted) aliasTargets.set(alias, target)
  const nodes = patchNodes(yaml, patch, aliased)
  const { resolve: rowOf, get, getNode } = nodes
  const isOverride = node => yaml.isMap(rowOf(node)) && !rowOf(node).has('insert')
  const overridesOf = (id, name) => items.filter(node => isOverride(node) && get(node, 'id') === id
    && (get(node, 'name') === undefined || get(node, 'name') === name))
  const presetIds = new Set(rows.map(row => row.get('id')).filter(id => PRESET_IDS.has(id)))
  let changed = false

  function retainStockSettings(plugin, defaults, added) {
    const id = get(plugin, 'id')
    const stockId = STOCK_IDS.get(id)
    if (stockId === undefined || get(plugin, 'name') !== `${BOT_PACKAGE}/${ADAPTERS.get(stockId)}`) return
    const stock = overridesOf(stockId, `@deepseek-ai/dsh-${stockId}`)
    const adapter = overridesOf(id, get(plugin, 'name'))
    if (added || !plugin.has('disabled')) {
      const disabled = getNode(stock.findLast(node => rowOf(node).has('disabled')), 'disabled') ?? defaults.get('disabled', true)
      if (yaml.isScalar(disabled)) {
        // Keep the !!js tag without evaluating it or introducing a forward alias.
        const value = disabled.clone()
        delete value.anchor
        if (!added) sourceText.addPair(plugin, 'disabled', value)
        plugin.set('disabled', value)
        changed = true
      }
    }
    if (!added) return
    if (adapter.some(node => rowOf(node).has('config'))) return
    const settings = stock.findLast(node => rowOf(node).has('config'))
    const config = rowOf(settings)?.get('config', true)
    if (!yaml.isNode(config)) return
    // Reuse the existing config node, including flags that disable native write tools.
    const anchor = config.anchor
    const reference = yaml.isAlias(config) ? config.clone() : patch.createAlias(config)
    if (anchor !== config.anchor) sourceText.addAnchor(rowOf(settings), config.anchor)
    items.push(patch.createNode({ id, config: reference }))
  }

  for (const row of rows) {
    const id = row.get('id')
    const insert = row.get('insert')
    if (yaml.isSeq(insert)) {
      const registered = new Map(items.flatMap(node => {
        const plugins = get(node, 'insert')
        return yaml.isSeq(plugins) && get(node, 'id') === id ? plugins.items.map(plugin => [get(plugin, 'id'), rowOf(plugin)]) : []
      }))
      const missing = insert.items.filter(plugin => !registered.has(plugin.get('id')))
      for (const defaults of insert.items) {
        const plugin = registered.get(defaults.get('id'))
        retainStockSettings(plugin ?? defaults, defaults, plugin === undefined)
      }
      if (missing.length === 0) continue
      const ids = new Set(missing.map(plugin => plugin.get('id')))
      const firstOverride = items.findIndex(node => isOverride(node) && ids.has(get(node, 'id')))
      insert.items = missing
      items.splice(firstOverride === -1 ? items.length : firstOverride, 0, row)
    } else {
      const preset = presetIds.has(id)
      const stockSwitch = ADAPTERS.has(id) && row.get('disabled') === true
      const targetName = preset ? PRESET_NAME : stockSwitch ? `@deepseek-ai/dsh-${id}` : row.get('name')
      const overrides = overridesOf(id, targetName)
      if (stockSwitch) {
        const lastSwitch = overrides.findLast(node => rowOf(node).has('disabled'))
        if (get(lastSwitch, 'disabled') === true) continue
        // The stock and adapter registrations cannot both mount in the global tool layer.
        items.push(row)
      } else {
        if (overrides.some(node => !preset || rowOf(node).has('config'))) continue
        if (preset && items.some(node => presetRegistrations(yaml, nodes, node).some(plugin => get(plugin, 'id') === id))) continue
        const firstOverride = items.indexOf(overrides[0])
        items.splice(firstOverride === -1 ? items.length : firstOverride, 0, row)
      }
    }
    changed = true
  }

  const shippedPresets = new Map(rows.filter(row => presetIds.has(row.get('id'))).map(row => [row.get('id'), row.get('config')]))
  const presets = profilePresets(yaml, patch, nodes, presetIds)
  const plan = planUpgrade(yaml, nodes, presets, shippedPresets)
  const configKey = pair => (yaml.isScalar(pair.key) ? pair.key.value : pair.key) === 'config'
  const roots = new Map(presets.map(preset => [rowOf(preset).items.find(configKey), preset]).filter(([pair]) => pair))
  const apart = bystanders(yaml, patch, nodes, presets, plan.retired)
  sourceText.separate([...roots.keys()], aliasTargets, aliased, apart)
  sourceText.split([...roots], aliasTargets, aliased, (preset, from, row) => plan.drops(preset, row) !== plan.drops(from, row))
  for (const preset of presets) {
    const id = get(preset, 'id')
    // A row an earlier preset removed, and this one takes by alias, is this one's to upgrade now.
    sourceText.relocate(aliasTargets, aliased)
    if (upgradePreset(yaml, nodes, id, get(preset, 'config'), shippedPresets.get(id), sourceText, plan)) changed = true
  }
  sourceText.relocate(aliasTargets, aliased)
  const replaceName = (row, name) => sourceText.replaceText(row, 'name', name)
  if (adaptProfilePresets(yaml, patch, nodes, presetIds, true, replaceName)) changed = true
  if (!changed) return null
  sourceText.keepAnchors(aliasTargets, aliased)
  return sourceText.finish({ same: true })
}
