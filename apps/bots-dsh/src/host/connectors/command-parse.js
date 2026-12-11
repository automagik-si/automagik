import { existsSync } from 'node:fs'
import { refusal } from '../refusal.js'

export const INVALID_COMMAND = 'Enter a valid command and arguments.'
export const MISSING_COMMAND = 'Enter an address or a command'
export const hasFieldControls = text => text.includes('\0') || /[\r\n]/.test(text)
const validText = value => typeof value === 'string' && !hasFieldControls(value)
const checkedInput = input => {
  if (!validText(input)) throw refusal(INVALID_COMMAND)
  if (input.trim() === '') throw refusal(MISSING_COMMAND)
  return input
}

export function parseCommandLine(input) {
  const text = checkedInput(input).trimStart()
  const end = text.trimEnd().length
  const words = []
  let word = ''
  let quote = ''
  let started = false
  for (let i = 0; i < end; i++) {
    const char = text[i]
    if (quote === '' && (char === ' ' || char === '\t')) {
      if (started) words.push(word)
      word = ''
      started = false
      continue
    }
    started = true
    if (char === quote) {
      quote = ''
    } else if (quote === '' && (char === "'" || char === '"')) {
      quote = char
    } else if (char === '\\' && quote !== "'") {
      const next = text[i + 1]
      if (next === undefined) throw refusal(INVALID_COMMAND)
      const escapes = quote === '"' ? '\\"$`' : "\\ \t\"'$`"
      // Preserve the UNC prefix at the start of a word, including inside quotes.
      if (word === '' && next === '\\' && /[^\\\s'"]/.test(text[i + 2] ?? '')) {
        word += '\\\\'
        i++
      } else if (escapes.includes(next)) {
        word += next
        i++
      } else {
        word += char
      }
    } else {
      word += char
    }
  }
  if (quote !== '') throw refusal('Close the quote in the command.')
  if (started) words.push(word)
  if (!words[0]?.trim()) throw refusal(MISSING_COMMAND)
  return words
}

export function checkedArguments(args) {
  if (!Array.isArray(args)) throw refusal(INVALID_COMMAND)
  const checked = []
  for (let i = 0; i < args.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(args, i)
    if (!validText(descriptor?.value)) throw refusal(INVALID_COMMAND)
    checked.push(descriptor.value)
  }
  return checked
}

export function resolveCommandSpec(command, explicitArgs) {
  const literal = checkedInput(command).trim()
  const [executable, ...inline] = existsSync(literal) ? [literal] : parseCommandLine(command)
  const args = arguments.length < 2 ? [] : checkedArguments(explicitArgs)
  return { command: executable, args: [...inline, ...args] }
}

export function normalizeStoredCommand(custom) {
  const { command, commandParsed } = custom
  const args = custom.args ?? []
  const stored = { command, args }
  if (!validText(command) || command.trim() === '') return { ...stored, ambiguous: true, about: '' }
  if (commandParsed === true || args.length > 0 || existsSync(command)) return { ...stored, about: command }
  try {
    const [executable, ...inline] = parseCommandLine(command)
    return { command: executable, args: inline, about: executable, ambiguous: executable !== command || inline.length > 0 }
  } catch {
    return { ...stored, ambiguous: true, about: '' }
  }
}
