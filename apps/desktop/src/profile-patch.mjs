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

// `shared` marks a row that is also another row's: it, or a list it sits in, is an alias or named by one.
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
  if (yaml.isMap(nodes.resolve(config))) visit(nodes.resolve(config).get('plugins', true), false)
  return plugins
}

/**
 * Bring one managed preset from DSH 0.2.2-rc.2's stock values to the shipped preset's.
 * `renamed` maps each row an earlier preset renamed to its old name: a row two presets share is
 * renamed once, and a preset that has the replacement beside it drops its share of that row.
 */
function upgradePreset(yaml, nodes, id, config, shipped, edit, renamed) {
  const { get } = nodes
  const old = OLD_PRESETS.get(id)
  const plugins = presetPlugins(yaml, nodes, config)
  const shippedPlugins = presetPlugins(yaml, nodes, shipped)
  const named = (rows, name) => rows.find(({ row }) => get(row, 'name') === name)
  const nameOf = row => renamed.get(row) ?? get(row, 'name')
  const withId = (rows, id) => rows.find(({ row }) => get(row, 'id') === id)
  const set = (row, key, node) => {
    const value = node.clone()
    if (row.has(key)) edit.replaceValue(row, key, value)
    else edit.addPair(row, key, value)
    row.set(key, value)
  }
  // An anchored value is the owner's: other rows may take theirs from it. An alias is the
  // owner's too: it says this setting follows another one, whatever that one's value is. So is
  // an explicit tag, such as `!!bool true`: the stock value never carried one.
  const holds = (row, key, value) => {
    const node = row.get(key, true)
    return get(row, key) === value && !node?.anchor && !node?.tag && !yaml.isAlias(node)
  }

  let retired = false
  const dropped = new Map()
  for (const [tool, successor] of RETIRED_TOOLS) {
    const name = `@deepseek-ai/dsh-${tool}`
    const successorName = `@deepseek-ai/dsh-${successor}`
    if (named(shippedPlugins, name) || !named(shippedPlugins, successorName)) continue
    const beside = plugins.some(({ row }) => nameOf(row) === successorName)
    for (const { list, item, row } of plugins.filter(({ row }) => nameOf(row) === name)) {
      retired = true
      if (beside) {
        dropped.set(list, (dropped.get(list) ?? new Set()).add(item))
        continue
      }
      // A row reached twice, through an alias, is renamed once.
      if (renamed.has(row)) continue
      renamed.set(row, name)
      // Rename in place, so the owner's switch, settings and comments on the row stay.
      edit.replaceText(row, 'name', successorName)
      row.set('name', successorName)
      if (get(row, 'id') === tool && !withId(plugins, successor)) {
        edit.replaceText(row, 'id', successor)
        row.set('id', successor)
      }
    }
  }
  for (const [list, items] of dropped) {
    edit.removeItems(list, items)
    list.items = list.items.filter(item => !items.has(item))
  }

  // Only a preset still on the old release gets the rest: later owner choices are not redone.
  const newOrder = get(shipped, 'order')
  const oldOrder = old.order !== undefined && newOrder !== undefined && newOrder !== old.order
    && yaml.isMap(config) && holds(config, 'order', old.order)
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
  for (const plugin of old.added ?? []) {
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
  // What keepAnchors moved back: the copy of each node (`copyOf`), the node each copy was made from
  // (`madeFrom`), and the aliases whose place a copy took (`slots`). `moved` holds every node of a
  // value already copied back: a value is copied at most once, so a chain of removed anchors, or
  // a value that names its own anchor, expands only as far as it reaches.
  const relocation = { copyOf: new Map(), madeFrom: new Map(), moved: new Set(), slots: [], check: () => {} }
  const original = new Map(patch.contents.items.map((row, index) => [row, root?.items[index]]))

  function insertBlock(end, body, indent) {
    const offset = blockEnd(end)
    const prefix = offset > startLine(offset) ? '\n' : ''
    insert(offset, prefix + indentLines(body, indent))
  }

  function appendFlow(token, body, count) {
    const trailingComma = token.items.length > count && token.items.at(-1).start.some(part => part.type === 'comma')
    const separator = count > 0 && !trailingComma ? ', ' : ''
    insert(token.end[0].offset, separator + body.replaceAll('\n', '\n' + ' '.repeat(token.indent)))
  }

  return {
    // A list, row or value without a source token was moved back from a removed row: it is
    // written out whole where its alias stood (keepAnchors), so it takes no edit of its own here.
    removeItems(sequence, removed, managedComment) {
      const token = sequence.srcToken
      if (!token) return
      const commaAt = index => token.items[index]?.start.find(part => part.type === 'comma')
      const flow = token.type === 'flow-collection'
      let kept = 0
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
          if (comma) {
            if (/^[ \t]*$/.test(text.slice(comma.offset + 1, start))) start = comma.offset
            else replace(comma.offset, comma.offset + 1, '')
          }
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
    // that follows another's removed row upgrades the value it now holds.
    relocate(targets, aliased) {
      const { copyOf, madeFrom, moved, slots } = relocation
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
    },
    keepAnchors(targets, aliased) {
      this.relocate(targets, aliased)
      const present = new Set()
      yaml.visit(patch, { Node: (_, node) => { present.add(node) } })
      for (const { parent, key, token, value } of relocation.slots) {
        // A moved value stays at its alias, or the value a later step put there in its place.
        const node = yaml.isPair(parent) ? parent[key] : value
        if (!present.has(node) || (yaml.isSeq(parent) && !parent.items.includes(node))) continue
        // One line in place of the alias: flow style, which also quotes multi-line strings, and no comments.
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
        replace(token.offset, token.offset + token.source.length, body.trimEnd())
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
  const sourceText = patchSource(yaml, patch, user)
  // What each owner alias names, before an upgrade drops a retired row that holds its anchor.
  const aliasTargets = new Map()
  yaml.visit(patch, { Alias: (_, node) => { aliasTargets.set(node, node.resolve(patch)) } })
  const aliased = new Set(aliasTargets.values())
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
  const renamed = new Map()
  for (const preset of profilePresets(yaml, patch, nodes, presetIds)) {
    const id = get(preset, 'id')
    // A row an earlier preset removed, and this one takes by alias, is this one's to upgrade now.
    sourceText.relocate(aliasTargets, aliased)
    if (upgradePreset(yaml, nodes, id, get(preset, 'config'), shippedPresets.get(id), sourceText, renamed)) changed = true
  }
  sourceText.relocate(aliasTargets, aliased)
  const replaceName = (row, name) => sourceText.replaceText(row, 'name', name)
  if (adaptProfilePresets(yaml, patch, nodes, presetIds, true, replaceName)) changed = true
  if (!changed) return null
  sourceText.keepAnchors(aliasTargets, aliased)
  return sourceText.finish({ same: true })
}
