// What a Bot's Sessions do not receive, read from the roster view: its coding agent's own
// tools while a policy locks them (nativeToolsBlock; switched off by the owner, the Bot still
// works through Automagik's own tools), the terminal (shell off or bash denied)
// and the file tools (any of them denied). A full-access level says what the Bot may do
// with the tools it has; Details names these so it never promises more. Pure: the client
// imports it.
import { FILE_TOOLS } from './file-tools.js'
import { effectiveMarkOf, NATIVE_AGENTS } from './native-tools.js'

export function accessCut(bot) {
  const denied = Array.isArray(bot?.denyTools) ? bot.denyTools : []
  const cut = []
  if (NATIVE_AGENTS.includes(effectiveMarkOf(bot)) && bot?.nativeToolsBlock !== undefined) cut.push('native')
  if (bot?.shell === false || denied.includes('bash')) cut.push('terminal')
  if (FILE_TOOLS.some(name => denied.includes(name))) cut.push('files')
  return cut
}
