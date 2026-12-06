// A stand-in for the Alex Harness Bot plugin (@automagik/alex-harness-dsh), which ships from
// automagik-si/alex. It exercises the Bot team's side of that contract (mainBotMaker, createBot
// with kind alex and existingSessionId, keepAdoptedSession, the alexSession service).
//
// Alex's own instance (the host rule, fixtures/alex-host-rule.json): Alex is the team's
// first Main Bot, made on the session's root Session. Elsewhere it joins as one more Bot. Either
// way it is made once: a deleted Alex Bot is not made again.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const ALEX_KIND = 'alex'
export const alexLeads = (env = process.env) => [env.AUTOMAGIK_HOST, env.AUTOMAGIK_PRELOAD].some(value => String(value ?? '').trim().toLowerCase() === ALEX_KIND)
const ALEX_NAME = 'Alex'
const ALEX_BOT = Object.freeze({ kind: ALEX_KIND, role: 'Alex, inside DSH', instructions: 'You are Alex, working inside this DSH.' })

/** The Alex Bot on `team`, as the plugin's createRuntime(ctx, team, config, env) makes it. */
export function createAlex(ctx, team, _config = {}, env = process.env) {
  const rt = Object.assign(Object.create(team), { ctx })
  const file = () => join(rt.home, 'alex.json')
  let data
  const load = () => {
    if (data !== undefined) return data
    try {
      data = { alexCreated: JSON.parse(readFileSync(file(), 'utf8')).alexCreated === true }
    } catch {
      data = { alexCreated: false }
    }
    return data
  }
  const save = () => {
    writeFileSync(`${file()}.tmp`, `${JSON.stringify(data, null, 2)}\n`)
    renameSync(`${file()}.tmp`, file())
  }
  const alexBot = () => Object.values(rt.state?.bots ?? {}).find(bot => bot.kind === ALEX_KIND)
  const hasMain = () => (rt.state?.mainBotIds ?? []).some(id => rt.botOf?.(id))
  const noModel = async () => (await Promise.resolve(rt.defaultModel?.()).catch(() => undefined)) === undefined

  async function make({ main }) {
    const name = rt.findBot?.(ALEX_NAME) === undefined ? ALEX_NAME : `${ALEX_NAME} ${Date.now()}`
    let existingSessionId
    if (alexLeads(env)) {
      const session = ctx.get?.('alexSession')
      if (!session?.sessionId || !session.ready) throw new Error('Alex session is not ready')
      await session.ready
      existingSessionId = session.sessionId
    }
    const bot = await rt.createBot({ ...ALEX_BOT, name, main, pickModel: await noModel(), ...(existingSessionId === undefined ? {} : { existingSessionId }) })
    load().alexCreated = true
    save()
    return bot
  }

  let making = null
  async function mainBot() {
    if (making !== null) return making
    if (alexBot() !== undefined || load().alexCreated) return undefined
    making = make({ main: true }).finally(() => { making = null })
    return making
  }

  async function ensureAlex() {
    await rt.load()
    if (rt.readOnly() !== undefined) return undefined
    if (!hasMain()) await team.bootstrap()
    const existing = alexBot()
    if (existing !== undefined) {
      if (alexLeads(env) && existing.id === ctx.get?.('alexSession')?.sessionId) {
        await Promise.resolve(rt.keepAdoptedSession?.(existing.id))
          .catch(error => rt.warn?.('alex-harness: the Alex Bot was not put back on its Session: %s', error?.message ?? error))
      }
      return existing
    }
    if (load().alexCreated) return undefined
    return alexLeads(env) && !hasMain() ? mainBot() : make({ main: false })
  }

  if (alexLeads(env)) {
    ctx.effect(() => {
      team.mainBotMaker = mainBot
      return () => { if (team.mainBotMaker === mainBot) delete team.mainBotMaker }
    }, 'alex-harness: the first Main Bot')
  }

  const ready = (async () => {
    try {
      return await ensureAlex()
    } catch (error) {
      rt.warn?.('alex-harness: the Alex Bot was not made: %s', error?.message ?? error)
      return undefined
    }
  })()
  return Object.assign(rt, { ensureAlex, alexReady: ready })
}
