// A throwaway folder for tests that run a real CLI in it. `owned` takes each AgentRun that uses
// the folder. `after` hooks run in the order they were registered, and `dispose` only asks the
// CLI to end: one still writing here while the folder goes fails the removal with ENOTEMPTY. So
// one hook ends every run, waits for all they started, and only then removes the folder. `stop`
// waits for a run's current process; one the driver replaced earlier (a fork, a refused resume)
// is known only from its spawn. When something will not end, the test fails and the folder stays.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const GONE_MS = 10_000

function alive(child) {
  if (!Number.isInteger(child.pid)) return false
  if (child.exitCode === null && child.signalCode === null) return true
  if (process.platform === 'win32') return false
  // The group outlives its leader while anything in it runs. EPERM is a member not yet reaped.
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

export function runHome(t, prefix, { goneMs = GONE_MS } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const runs = []
  const children = []
  t.after(async () => {
    const stops = await Promise.allSettled(runs.map(run => run.stop().catch(() => run.stop())))
    const until = Date.now() + goneMs
    while (children.some(alive) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
    const failed = stops.find(stop => stop.status === 'rejected')
    if (failed !== undefined) throw failed.reason
    if (children.some(alive)) throw new Error(`A process the test started has not ended; its folder stays: ${root}`)
    rmSync(root, { recursive: true, force: true })
  })
  const owned = (run) => {
    const spawnChild = run.spawnChild.bind(run)
    run.spawnChild = (...args) => {
      const spawned = spawnChild(...args)
      children.push(spawned.child)
      return spawned
    }
    runs.push(run)
    return run
  }
  return { root, owned }
}
