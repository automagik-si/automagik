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
function patchNodes(yaml, document, aliased = new Set(), resolve = node => yaml.isAlias(node) ? node.resolve(document) : node) {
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

/**
 * The retired tools this release replaces, by package name, and whether a managed preset still names
 * one. A tool is retired when no shipped preset names it and one names its replacement, so a preset
 * that ships no replacement still loses it. Only a profile that still names a retired tool is on the
 * old release: an old order or switch alone may be the owner's choice after the upgrade.
 */
function planUpgrade(yaml, nodes, presets, shipped) {
  const namesIn = configs => new Set(configs.flatMap(config => presetPlugins(yaml, nodes, config)
    .map(({ row }) => nodes.get(row, 'name'))))
  const shippedNames = namesIn([...shipped.values()])
  const retired = new Map()
  for (const [tool, successor] of RETIRED_TOOLS) {
    const name = `@deepseek-ai/dsh-${tool}`
    const next = `@deepseek-ai/dsh-${successor}`
    if (!shippedNames.has(name) && shippedNames.has(next)) retired.set(name, { tool, successor, next })
  }
  const names = namesIn(presets.map(preset => nodes.get(preset, 'config')))
  return { retired, pending: [...names].some(name => retired.has(name)) }
}

/**
 * Bring one managed preset from DSH 0.2.2-rc.2's stock values to the shipped preset's. Run after
 * detachPresets: no alias names anything this changes.
 */
function upgradePreset(yaml, nodes, id, config, shipped, edit, plan) {
  const { get } = nodes
  const old = OLD_PRESETS.get(id)
  const plugins = presetPlugins(yaml, nodes, config)
  const shippedPlugins = presetPlugins(yaml, nodes, shipped)
  const named = (rows, name) => rows.find(({ row }) => get(row, 'name') === name)
  const withId = (rows, id) => rows.find(({ row }) => get(row, 'id') === id)
  const set = (row, key, node) => {
    const value = node.clone()
    if (row.has(key)) edit.replaceValue(row, key, value)
    else edit.addPair(row, key, value)
    row.set(key, value)
  }
  // An anchored value is the owner's: other rows may take theirs from it. An alias is the
  // owner's too: it says this setting follows another one, whatever that one's value is. So is
  // an explicit tag, such as `!!bool true`: the stock value never carried one. A value written out
  // where such an alias stood is still the owner's.
  const owners = node => node && (node.anchor || node.tag || yaml.isAlias(node) || nodes.aliased.has(node))
  const holds = (row, key, value) => get(row, key) === value && !owners(row.get(key, true))

  let retired = false
  const dropped = new Map()
  for (const [name, { tool, successor, next }] of plan.retired) {
    const beside = named(plugins, next) !== undefined
    for (const { list, item, row } of plugins.filter(({ row }) => get(row, 'name') === name)) {
      retired = true
      if (beside) {
        dropped.set(list, (dropped.get(list) ?? new Set()).add(item))
        continue
      }
      // Rename in place, so the owner's switch, settings and comments on the row stay.
      edit.replaceText(row, 'name', next)
      row.set('name', next)
      if (get(row, 'id') === tool && !withId(plugins, successor)) {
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
 * Write out, as the values they hold, the aliases that touch what the preset upgrade changes, before
 * any step runs. Then each managed preset holds its own rows, and an edit in it reaches nothing else.
 * Two kinds are written out:
 *
 * - An alias a managed preset is built from, at any level (the preset's row, an insert, its config, a
 *   list, a plugin row, a group), when a row to upgrade is reached through it: the preset gets its own
 *   copy, and the owner's value it named stays as it is.
 * - Any other alias, a map key included, to a value the upgrade renames, drops or adds to: it keeps
 *   what the owner wrote.
 *
 * Every other alias stays. Returns the text and `owned`, the values in its document that stand where an
 * alias or an anchored value stood, or undefined when no alias is in the way.
 */
function detachPresets(yaml, user, shippedPresets) {
  const patch = parsePatch(yaml, user, { keepSourceTokens: true })
  // What each alias names, before a copy changes the document; a copy's aliases keep their entry.
  const targets = new Map()
  yaml.visit(patch, { Alias: (_, alias) => { targets.set(alias, alias.resolve(patch)) } })
  if (targets.size === 0) return undefined
  const aliased = new Set(targets.values())
  // Read by what each alias named in the owner's text: beside a copy, its name can stand for another.
  const nodes = patchNodes(yaml, patch, aliased, node => yaml.isAlias(node) ? targets.get(node) : node)
  const { get, getNode } = nodes
  const ids = new Set(shippedPresets.keys())
  const presets = profilePresets(yaml, patch, nodes, ids)
  const plan = planUpgrade(yaml, nodes, presets, shippedPresets)

  // The values the upgrade changes in these presets, wherever they stand, and the rows it drops.
  const changesIn = presets => {
    const changed = new Set()
    const leaving = new Set()
    const change = node => { if (node) changed.add(node) }
    for (const preset of presets) {
      const config = get(preset, 'config')
      const plugins = presetPlugins(yaml, nodes, config)
      const names = new Set(plugins.map(({ row }) => get(row, 'name')))
      for (const { row } of plugins) {
        const name = get(row, 'name')
        const retired = plan.retired.get(name)
        if (!retired && ![...ADAPTERS.keys()].some(id => name === `@deepseek-ai/dsh-${id}`)) continue
        change(row)
        change(getNode(row, 'name'))
        if (!retired) continue
        change(getNode(row, 'id'))
        // A dropped row takes every anchor in it along.
        if (!names.has(retired.next)) continue
        leaving.add(row)
        yaml.visit(row, { Node: (_, node) => change(node) })
      }
      const old = OLD_PRESETS.get(get(preset, 'id'))
      if (!plan.pending || !yaml.isMap(config)) continue
      // An order or a list with an anchor is the owner's: the upgrade leaves it.
      const order = getNode(config, 'order')
      if (old.order !== undefined && get(config, 'order') === old.order && !aliased.has(order)) change(order)
      const list = getNode(config, 'plugins')
      if (old.added && !aliased.has(list)) change(list)
    }
    return { changed, leaving }
  }
  const touched = changesIn(presets).changed
  if (touched.size === 0) return undefined

  const some = (root, test) => {
    let found = false
    yaml.visit(root, {
      Node: (_, node) => {
        found ||= test(node)
        return found ? yaml.visit.BREAK : undefined
      },
    })
    return found
  }
  const reaches = (root, seen = new Set()) => some(root, node => {
    if (touched.has(node)) return true
    const target = targets.get(node)
    if (!target || seen.has(target)) return false
    seen.add(target)
    return reaches(target, seen)
  })

  const owned = new Set()
  const written = []
  // The values each copy was made inside of: one that holds itself has no written form.
  const within = new Map()
  const copy = alias => {
    const target = targets.get(alias)
    const outer = within.get(alias) ?? []
    if (outer.includes(target)) throw new Error('A value a managed preset takes by alias holds itself')
    const from = []
    yaml.visit(target, { Node: (_, node) => { from.push(node) } })
    const value = target.clone()
    let index = 0
    yaml.visit(value, {
      Node: (_, node) => {
        const source = from[index++]
        if (yaml.isAlias(source)) {
          targets.set(node, targets.get(source))
          within.set(node, [...outer, target])
        } else if (source.anchor || owned.has(source)) owned.add(node)
        delete node.anchor
        node.srcToken = undefined
      },
    })
    owned.add(value)
    // An alias inside a copy has no text of its own: the copy around it is written out whole.
    if (alias.srcToken) written.push({ token: alias.srcToken, value })
    return value
  }

  // The first kind: follow what each managed preset is built from.
  const own = (parent, key) => {
    const node = parent[key]
    if (!yaml.isAlias(node) || !reaches(targets.get(node))) return
    // Two presets, or a preset and its owner's template, share this value: it is the owner's in both.
    owned.add(targets.get(node))
    parent[key] = copy(node)
    own(parent, key)
  }
  const pairOf = (row, key) => yaml.isMap(row) ? row.items.find(pair => (pair.key?.value ?? pair.key) === key) : undefined
  const inPlace = new Set()
  const ownRows = list => {
    if (!yaml.isSeq(list)) return
    for (const index of list.items.keys()) {
      own(list.items, index)
      const row = list.items[index]
      const pair = get(row, 'group') === true && pairOf(row, 'config')
      if (!pair) continue
      own(pair, 'value')
      ownRows(pair.value)
    }
  }
  const ownPreset = preset => {
    if (!yaml.isMap(preset)) return
    inPlace.add(preset)
    const config = pairOf(preset, 'config')
    if (!config) return
    own(config, 'value')
    const plugins = pairOf(config.value, 'plugins')
    if (!plugins) return
    own(plugins, 'value')
    ownRows(plugins.value)
  }
  const items = patch.contents.items
  const managed = new Set(presets)
  for (const index of items.keys()) {
    const inserted = presetRegistrations(yaml, nodes, items[index]).some(plugin => managed.has(plugin))
    if (!inserted && !managed.has(items[index])) continue
    own(items, index)
    if (!inserted) {
      ownPreset(items[index])
      continue
    }
    const insert = pairOf(items[index], 'insert')
    if (!insert) continue
    own(insert, 'value')
    if (!yaml.isSeq(insert.value)) continue
    for (const [place, plugin] of insert.value.items.entries()) {
      if (get(plugin, 'name') !== PRESET_NAME || !ids.has(get(plugin, 'id'))) continue
      own(insert.value.items, place)
      ownPreset(insert.value.items[place])
    }
  }

  // The second kind: what the upgrade changes in the presets' own text, for whoever else takes it.
  // A row it drops takes along the aliases in it that name a part of it.
  const { changed: changing, leaving } = changesIn(inPlace)
  yaml.visit(patch, {
    Alias: (_, alias, path) => {
      const target = targets.get(alias)
      if (path.some(row => leaving.has(row) && some(row, node => node === target))) return undefined
      // In a copy, the same name can stand for another anchor.
      return some(target, node => changing.has(node)) || alias.resolve(patch) !== target ? copy(alias) : undefined
    },
  })
  if (written.length === 0) return undefined

  const text = patchSource(yaml, patch, user).writeOut(written)
  const result = parsePatch(yaml, text)
  if (!isDeepStrictEqual(result.toJS(), patch.toJS())) throw new Error('The profile patch would not hold the same settings without its aliases')
  // The same places in the two documents: `owned` names the ones in the text just written.
  const places = document => {
    const list = []
    yaml.visit(document, { Node: (_, node) => { list.push(node) } })
    return list
  }
  const before = places(patch)
  return { text, owned: document => new Set(places(document).filter((_, index) => owned.has(before[index]))) }
}

// Use the parsed document for merge decisions and the original source for owner text.
function patchSource(yaml, patch, text) {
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

  function applied() {
    let offset = 0
    let result = ''
    for (const { start, end, value } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
      // Two edits over one stretch of text would write a file no step meant.
      if (start < offset) throw new Error('The profile patch upgrade overlapped its own edits')
      result += text.slice(offset, start) + value
      offset = end
    }
    return result + text.slice(offset)
  }

  function insertBlock(end, body, indent) {
    const offset = blockEnd(end)
    const prefix = offset > startLine(offset) ? '\n' : ''
    insert(offset, prefix + indentLines(body, indent))
  }

  // Flow style in place of an alias, with every line break in a string escaped, and no comments.
  function writeAt(token, node) {
    yaml.visit(node, {
      Node: (_, part) => {
        delete part.comment
        delete part.commentBefore
        delete part.spaceBefore
        if (yaml.isScalar(part) && (part.type?.startsWith('BLOCK_') || String(part.value).includes('\n'))) part.type = 'QUOTE_DOUBLE'
      },
    })
    fragment.contents = node
    const body = fragment.toString({
      directives: false, verifyAliasOrder: false, lineWidth: 0, collectionStyle: 'flow', flowCollectionPadding: false,
      doubleQuotedMinMultiLineLength: Infinity,
    }).trimEnd()
    // An alias as a key still starts a new line: it goes deeper than the innermost row or key on the
    // line the value is written on.
    const indent = ' '.repeat(/^[ \t]*(?:- +)*/.exec(text.slice(startLine(token.offset)))[0].length + 2)
    replace(token.offset, token.offset + token.source.length, body.replaceAll('\n', newline + indent))
  }

  function appendFlow(token, body, count) {
    const trailingComma = token.items.length > count && token.items.at(-1).start.some(part => part.type === 'comma')
    const separator = count > 0 && !trailingComma ? ', ' : ''
    insert(token.end[0].offset, separator + body.replaceAll('\n', '\n' + ' '.repeat(token.indent)))
  }

  return {
    // The text with each alias in `values` replaced by its value, and nothing else changed.
    writeOut(values) {
      for (const { token, value } of values) writeAt(token, value.clone())
      return applied()
    },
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
      const result = applied()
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
  if (!readScopeOnly && user.trim() === '[]') return shipped
  const shippedPresets = new Map(rows.filter(row => PRESET_IDS.has(row.get('id'))).map(row => [row.get('id'), row.get('config')]))
  const detached = detachPresets(yaml, user, shippedPresets)
  const text = detached?.text ?? user
  const patch = parsePatch(yaml, text, { keepSourceTokens: true })

  const items = patch.contents.items
  const sourceText = patchSource(yaml, patch, text)
  // The values an owner alias names, or named before it was written out: the owner's, not stock ones.
  const aliased = detached?.owned(patch) ?? new Set()
  yaml.visit(patch, { Alias: (_, node) => { aliased.add(node.resolve(patch)) } })
  const nodes = patchNodes(yaml, patch, aliased)
  const { resolve: rowOf, get, getNode } = nodes
  const isOverride = node => yaml.isMap(rowOf(node)) && !rowOf(node).has('insert')
  const overridesOf = (id, name) => items.filter(node => isOverride(node) && get(node, 'id') === id
    && (get(node, 'name') === undefined || get(node, 'name') === name))
  const presetIds = new Set(shippedPresets.keys())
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

  const presets = profilePresets(yaml, patch, nodes, presetIds)
  const plan = planUpgrade(yaml, nodes, presets, shippedPresets)
  for (const preset of presets) {
    const id = get(preset, 'id')
    if (upgradePreset(yaml, nodes, id, get(preset, 'config'), shippedPresets.get(id), sourceText, plan)) changed = true
  }
  const replaceName = (row, name) => sourceText.replaceText(row, 'name', name)
  if (adaptProfilePresets(yaml, patch, nodes, presetIds, true, replaceName)) changed = true
  if (!changed) return null
  return sourceText.finish({ same: true })
}
