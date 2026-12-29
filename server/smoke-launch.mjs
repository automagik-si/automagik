// Shared by the smokes that sign in to a workspace: built-ins only, and nothing runs on import.
import { setTimeout as sleep } from 'node:timers/promises'

// Health can answer before the entrypoint has written the launch URL. The line it logs next comes
// from this container, so a URL left on the volume by an earlier start never passes for it.
export async function waitForLaunch(logs, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!/automagik-web: startup: http:\/\/127\.0\.0\.1:3081\//.test(await logs())) {
    if (Date.now() > deadline) throw new Error(`no startup line within ${timeoutMs} ms of a healthy report`)
    await sleep(250)
  }
}
