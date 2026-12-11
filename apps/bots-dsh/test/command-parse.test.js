import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeStoredCommand, parseCommandLine, resolveCommandSpec } from '../src/host/connectors/command-parse.js'

test('splits command words while preserving quoted and literal characters', () => {
  for (const [input, expected] of [
    ['  npx\t-y some-mcp  ', ['npx', '-y', 'some-mcp']],
    [`"node" file" name".mjs --label='two words' "" ''`, ['node', 'file name.mjs', '--label=two words', '', '']],
    ['node file\\ name \\"quoted\\" \\$ref \\`literal', ['node', 'file name', '"quoted"', '$ref', '`literal']],
    ['node one\\\ttwo end\\ ', ['node', 'one\ttwo', 'end ']],
    ['node "a\\"b \\\\c \\$d \\`e"', ['node', 'a"b \\c $d `e']],
    [`node '$DSH_SECRET_EXAMPLE' $(whoami) *.mjs ; | && >`, ['node', '$DSH_SECRET_EXAMPLE', '$(whoami)', '*.mjs', ';', '|', '&&', '>']],
    [String.raw`"C:\Program Files\node.exe" C:\src\fixture.mjs`, ['C:\\Program Files\\node.exe', 'C:\\src\\fixture.mjs']],
    [String.raw`C:\tools\node.exe "\\host\share name\file.mjs" \\host\share\file.mjs`, ['C:\\tools\\node.exe', '\\\\host\\share name\\file.mjs', '\\\\host\\share\\file.mjs']],
    [String.raw`node 'C:\folder\' "C:\other\\"`, ['node', 'C:\\folder\\', 'C:\\other\\']],
  ]) {
    assert.deepEqual(parseCommandLine(input), expected, JSON.stringify(input))
  }
})

test('refuses invalid input without any partial argv', () => {
  const missing = 'Enter an address or a command'
  const invalid = 'Enter a valid command and arguments.'
  const quote = 'Close the quote in the command.'
  for (const [input, message] of [
    ['', missing], ['  \t', missing], ['"" --flag', missing], ["'  ' arg", missing],
    ['node "open', quote], ["node 'open", quote], ['node slash\\', invalid],
    ['node "slash\\', invalid], ['node\n', invalid], ['\rnode', invalid],
    ['node \0arg', invalid], [null, invalid], [22, invalid],
  ]) {
    assert.throws(() => parseCommandLine(input), { code: 'bot/refused', message })
  }
  const accessor = Object.defineProperty([], 0, { get: () => assert.fail('argv getter ran') })
  for (const args of [undefined, null, {}, 'args', [0], [null], ['line\n'], ['\r'], ['\0'], Array(1), accessor]) {
    assert.throws(() => resolveCommandSpec('node', args), { code: 'bot/refused', message: invalid })
  }
})

test('recognizes whole existing paths and appends exact explicit arguments', t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-command-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const literal = join(root, "server one's executable")
  writeFileSync(literal, '')
  assert.deepEqual(resolveCommandSpec(literal), { command: literal, args: [] })
  assert.deepEqual(resolveCommandSpec(literal, ['', ' two words ']), { command: literal, args: ['', ' two words '] })
  assert.deepEqual(resolveCommandSpec('"node" "file name.mjs" --flag', ['two words', '', ' "kept" ', ' \t']), {
    command: 'node', args: ['file name.mjs', '--flag', 'two words', '', ' "kept" ', ' \t'],
  })
  assert.deepEqual(resolveCommandSpec('"node"', ['--version']), { command: 'node', args: ['--version'] })
  assert.equal(normalizeStoredCommand({ command: literal, args: [] }).about, literal)
})

test('normalizes old rows without mutation and keeps parsed executables literal', t => {
  for (const custom of [{ command: 'node "file name.mjs"' }, { command: 'node "file name.mjs"', args: [] }]) {
    const before = structuredClone(custom)
    const { command, args, about } = normalizeStoredCommand(custom)
    assert.deepEqual({ command, args, about }, { command: 'node', args: ['file name.mjs'], about: 'node' })
    assert.deepEqual(custom, before)
  }
  const structured = { command: 'offline executable', args: ['one'] }
  assert.deepEqual(normalizeStoredCommand(structured), { ...structured, about: structured.command })
  const malformed = { command: 'node "old inline argument', args: [] }
  assert.deepEqual(normalizeStoredCommand(malformed), { ...malformed, ambiguous: true, about: '' })
  const root = mkdtempSync(join(tmpdir(), 'mcp-command-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const missing = join(root, "offline 'quoted' executable")
  writeFileSync(missing, '')
  const parsed = resolveCommandSpec(`"${missing}"`)
  rmSync(missing)
  const marked = { ...parsed, commandParsed: true }
  assert.deepEqual(normalizeStoredCommand(marked), { command: missing, args: [], about: missing })
})
