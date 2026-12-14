// Sessions outside the Bot delivery ledger. With auto-resume installed, DSH
// owns ordinary Sessions, including the choice to leave one stopped.
import { AGENT_INTERRUPTED, cutByUpdate } from './constants.js'

const CUT_KEPT_MS = 24 * 60 * 60 * 1000
const RESUMES_MAX = 2
const EVENTS_SCANNED = 400
const TASKS_CHECKED = 12
const CUT_SUMMARY = 'A restart cut this task off and it was not picked up again.'

// ACP can receive SIGTERM before DSH disposes a turn. DSH clears its
// marker on this error and on the web update's explicit cancellation.
export const acpCut = reason => reason?.kind === 'error' && reason.error?.code === AGENT_INTERRUPTED
export const cutByRestart = reason => reason?.kind === 'interrupted'
  || (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')
  || acpCut(reason)
  || cutByUpdate(reason)

export function lastTurnOf(agent, scan = EVENTS_SCANNED) {
  const latest = (agent.session?.seq ?? 0) - 1
  for (let seq = latest; seq >= Math.max(0, latest - scan); seq -= 1) {
    const event = agent.session.eventAt?.(seq)
    if (event?.type === 'turn/end' || event?.type === 'turn/start') return event
  }
  return undefined
}

// Only profiles without native recovery need the old recent-Session window
// and restart counter. A web update bypasses both, including on rollback.
function legacyWindow(state, updated, recent) {
  for (const agent of Object.values(state.agents ?? {})) {
    for (const id of (agent.sessions ?? []).slice(-TASKS_CHECKED)) recent.add(id)
  }
  const resumes = state.restartResumes ??= {}
  for (const [id, entry] of Object.entries(resumes)) {
    if (!updated.has(id) && Date.now() - entry.at > CUT_KEPT_MS) delete resumes[id]
  }
  return resumes
}

export async function* interruptedSessions(rt, { skip, native, owners, ownsTeam, acp = [], updateCut = [], onlyUpdate }) {
  const { state } = rt
  const byUpdate = new Set(updateCut)
  const runs = new Map((state.subscriptionRuns ?? []).filter(run => run.sessionId).map(run => [run.sessionId, run]))
  const eligible = new Set(acp)
  const resumes = !onlyUpdate && !rt.ctx.get?.('sessionAutoResume') && legacyWindow(state, byUpdate, eligible)
  const candidates = new Set()
  if (!onlyUpdate) {
    // Include working tasks once, even outside the legacy window. An expired
    // task needs a terminal state (#164), an ACP error needs a continuation.
    for (const [id, task] of Object.entries(state.tasks ?? {})) if (task.status === 'working') candidates.add(id)
    for (const [id, run] of runs) if (run.task && run.status === 'working') eligible.add(id)
    if (resumes) for (const id of owners.keys()) eligible.add(id)
    for (const id of eligible) candidates.add(id)
  }
  for (const id of byUpdate) candidates.add(id)
  for (const id of candidates) {
    const updated = byUpdate.has(id)
    const task = state.tasks?.[id]
    const run = runs.get(id)
    const botId = run?.botId ?? task?.from
    const canSend = () => {
      if (!ownsTeam() || (!updated && native.has(id)) || rt.shellHoldOf?.(botId) !== undefined) return false
      try {
        rt.assertShellChoice?.(id, botId)
        return true
      } catch (error) {
        if (error?.code === 'bot/shell-off-cli') return false
        throw error
      }
    }
    if (skip.has(id) || !canSend()) continue
    const agent = await rt.resolveAgent(id).catch(() => undefined)
    if (!agent || agent.session?.header?.origin === 'subagent' || !canSend()) continue
    const running = agent.status === 'running'
    const last = running ? undefined : lastTurnOf(agent)
    if (running ? !updated : last?.type !== 'turn/end' || !cutByRestart(last.data?.reason)) continue
    const stoppedByPolicy = !updated && !resumes && !acpCut(last.data.reason)
    const limited = resumes && (!eligible.has(id) || resumes[id]?.count >= RESUMES_MAX)
    if (!updated && (stoppedByPolicy || limited || Date.now() - (last.time ?? 0) > CUT_KEPT_MS)) {
      if (task?.status === 'working' && state.tasks[id] === task) {
        Object.assign(task, { status: 'stopped', endedAt: last.time ?? Date.now(), summary: CUT_SUMMARY })
        rt.endGrants?.(id, 'task')
        await rt.save()
      }
      continue
    }
    if (!updated && resumes) {
      const previous = resumes[id]
      resumes[id] = { count: (previous?.count ?? 0) + 1, at: Date.now() }
      await rt.save()
      if (!canSend()) {
        if (previous === undefined) delete resumes[id]
        else resumes[id] = previous
        await rt.save()
        continue
      }
    }
    yield { id, agent, runBot: run?.botId, updated, canSend }
  }
}
