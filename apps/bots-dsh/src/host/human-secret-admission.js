import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session'
import { hasOnlyHostPublicationLinks, publishHostFile } from './files.js'

const original = Symbol.for('cordis.original')
const concrete = service => service?.[original] ?? service
const recordType = 'plugin:automagik/human-key-admission'
const digest = value => createHash('sha256').update(JSON.stringify([value])).digest('hex')
const texts = content => content?.filter(block => block.type === 'text').map(block => block.text)
const tokens = content => texts(content).flatMap(text => text.split(/[^\p{L}\p{N}_]+/u))
  .filter(name => /^[A-Z][A-Z0-9_]{0,63}$/.test(name))
const sessionIdentity = header => [header.id, header.createdAt, header.origin ?? null, header.parentSession ?? null]

function advanceInbox(event, queues, claimed) {
  const { data, seq } = event
  const queue = queues[data.target]
  if (queue === undefined) return []
  const entries = data.inserted.map(message => ({ message, seq }))
  for (const entry of queue.splice(data.start, data.removedCount ?? 0, ...entries)) {
    if (data.outcome !== 'canceled') claimed.set(entry.message.id, entry)
    else claimed.delete(entry.message.id)
  }
  return entries
}

function readKey(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size !== 32 || !hasOnlyHostPublicationLinks(path, stat)
      || (process.platform !== 'win32' && ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()))) return undefined
    const key = readFileSync(fd)
    return key.length === 32 ? key : undefined
  } finally { closeSync(fd) }
}

export function installHumanSecretAdmission(rt, copyIdentities) {
  const ctx = rt.ctx
  const scope = new AsyncLocalStorage()
  const roomWitnesses = new WeakMap()
  const path = join(rt.home, 'human-secret-admission.key')
  const liveSession = id => ctx.get?.('agents')?.get?.(id)?.session ?? ctx.sessions?.get?.(id)
  const available = () => rt.readOnly() === undefined && rt.holdsLock() && rt.teamCurrent()

  const keyOf = (create = false) => {
    try { return readKey(path) } catch (error) {
      if (error?.code !== 'ENOENT' || !create || !available()) return undefined
    }
    try { publishHostFile(path, randomBytes(32)) } catch (error) {
      if (error?.code !== 'EEXIST') return undefined
    }
    try { return readKey(path) } catch { return undefined }
  }
  const mac = (key, body) => createHmac('sha256', key).update(`${recordType}\0`).update(JSON.stringify(body)).digest()
  function append(session, body) {
    if (!available()) return
    const key = keyOf(true)
    if (key === undefined) return
    try {
      const seq = appendPluginRecord(session, recordType, { body, mac: mac(key, body).toString('hex') })
      return { body, seq }
    } catch { return undefined }
  }

  function ownerOf(id) {
    const past = rt.pastOwners.get(id)
    const seat = rt.groupOwners.get(id) ?? past
    const roomId = rt.roomOwners.get(id) ?? seat?.roomId
    if (roomId !== undefined) {
      const room = rt.roomOf(roomId)
      if (!room || !Number.isFinite(room.createdAt)) return
      const seatBot = seat?.botId
      const bot = seatBot === undefined ? undefined : rt.botOf(seatBot)
      if (seatBot !== undefined && (bot === undefined || !room.members.includes(seatBot) ||
        (room.sessions?.[seatBot] !== id && !room.segments?.[seatBot]?.some(part => part.sessionId === id)))) return
      const seatSessions = seatBot === undefined ? []
        : [...(room.segments?.[seatBot] ?? []).map(part => part.sessionId), room.sessions?.[seatBot]].filter(Boolean)
      return { id: ['room', room.id, room.createdAt], sessions: [...(room.parts ?? []).map(part => part.sessionId), rt.sessionOfRoom(room), ...seatSessions],
        seat: bot === undefined ? undefined : [bot.id, bot.createdAt], room, writable: rt.roomOwners.get(id) === room.id,
        seatWritable: seatBot !== undefined && room.sessions?.[seatBot] === id }
    }
    const bot = rt.botOf(rt.chatOwners.get(id) ?? past?.botId)
    if (!bot || !Number.isFinite(bot.createdAt)) return
    return { id: ['chat', bot.id, bot.createdAt], sessions: [...(bot.segments ?? []).map(part => part.sessionId), rt.chatOf(bot.id)], writable: rt.chatOwners.get(id) === bot.id }
  }

  async function history(id) {
    const session = liveSession(id)
    if (session?.id === id && typeof session.ownEvents === 'function') return { header: session.header, events: session.ownEvents() }
    try {
      const handle = await ctx.get?.('sessionPersistence')?.open(id, 'read')
      if (handle === undefined) return
      try {
        const { events } = await handle.read(handle.inheritedEventCount)
        if (handle.header.id === id) return { header: handle.header, events }
      } finally { await handle.close() }
    } catch { return undefined }
  }

  const taskOf = id => rt.own(rt.state.tasks ?? {}, id)
  const ownerIdentity = owner => owner === undefined ? undefined : digest([owner.id, owner.sessions, owner.seat ?? null])
  const childIdentity = header => digest([...sessionIdentity(header), header.isSeeded === true])
  const taskIdentity = task => digest([task.from, task.at, task.secretOpeningSession])

  async function rootOf(id) {
    const children = []
    const visited = new Set()
    const edges = []
    const checks = []
    while (typeof id === 'string' && visited.size < 32 && !visited.has(id)) {
      const sessionId = id
      visited.add(sessionId)
      const owner = ownerOf(sessionId)
      if (owner !== undefined) {
        const identity = ownerIdentity(owner)
        return {
          ...owner, children, writable: children.length > 0 || owner.writable,
          lineage: digest([identity, edges]),
          current: () => ownerIdentity(ownerOf(sessionId)) === identity && checks.every(check => check()),
        }
      }
      children.push(sessionId)
      const task = taskOf(sessionId)
      if (task !== undefined) {
        const identity = taskIdentity(task)
        edges.push(['task', sessionId, identity])
        checks.push(() => {
          const current = taskOf(sessionId)
          return ownerOf(sessionId) === undefined && current !== undefined && taskIdentity(current) === identity
        })
        id = task.secretOpeningSession
        continue
      }
      const live = liveSession(sessionId)?.header
      const header = live ?? (await history(sessionId))?.header
      if (header?.id !== sessionId || header.origin !== 'subagent' || header.isSeeded) return
      const identity = childIdentity(header)
      edges.push(['subagent', sessionId, identity])
      checks.push(() => {
        if (ownerOf(sessionId) !== undefined || taskOf(sessionId) !== undefined) return false
        const current = liveSession(sessionId)?.header
        // A historical ancestor can stay unloaded. If it is loaded, its live
        // header must agree with the durable identity read for this traversal.
        return current === undefined ? live === undefined : childIdentity(current) === identity
      })
      id = header.parentSession
    }
  }

  function bodyOf(event, key, root, header) {
    const record = pluginRecordOf(event)
    if (record?.type !== recordType) return
    const { body, mac: signature } = record.data ?? {}
    if (!body || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)
      || digest(body.root) !== digest(root.id) || digest(body.session) !== digest(sessionIdentity(header))) return
    if (timingSafeEqual(mac(key, body), Buffer.from(signature, 'hex'))) return body
  }

  function occurrenceAt(events, body) {
    const event = events.find(event => event.seq === body.input && event.type === 'agent/inbox/spliced')
    return event?.data.inserted.find(message => message.id === body.message && digest(message.content) === body.content)
  }

  function collectGrants({ header, events }, root, key, names) {
    const signed = new Map()
    const inserted = new Map()
    const claimed = new Map()
    const queues = { 'next-step': [], 'next-turn': [] }
    const add = (name, copy = null) => {
      const identities = names.get(name) ?? new Set()
      identities.add(copy)
      names.set(name, identities)
    }
    const addInput = (content, proof) => {
      const copies = new Map(proof.copies ?? [])
      for (const name of tokens(content)) add(name, copies.get(name))
    }
    for (const event of events) {
      const { data } = event
      if (event.type === 'agent/inbox/spliced') {
        const entries = advanceInbox(event, queues, claimed)
        for (const entry of entries) inserted.set(entry.message.id, entry)
      } else if (event.type === 'user/message') {
        if (root.room && root.sessions.includes(header.id)) continue
        const entry = claimed.get(data.id)
        const proof = entry === undefined ? undefined : signed.get(entry.seq)?.get(data.id)
        claimed.delete(data.id)
        if (proof !== undefined && digest(data.content) === proof.content) addInput(data.content, proof)
      } else if (event.type === recordType) {
        const body = bodyOf(event, key, root, header)
        if (body?.kind === 'input') {
          const entry = inserted.get(body.message)
          if (entry?.seq !== body.input || digest(entry.message.content) !== body.content || body.input >= event.seq) continue
          const batch = signed.get(body.input) ?? new Map()
          batch.set(body.message, body)
          signed.set(body.input, batch)
        } else if (body?.kind === 'room' && root.room && root.sessions.includes(header.id)) {
          const proof = signed.get(body.input)?.get(body.message)
          if (proof === undefined || proof.request !== body.request) continue
          const line = rt.ledger.record(`group-${root.room.id}`, body.line)
          if (line !== undefined && body.lineDigest === digest(line)) {
            const message = occurrenceAt(events, proof)
            if (message !== undefined) addInput(message.content, proof)
          }
        } else if (body?.kind === 'fill') add(body.name)
      }
    }
  }

  async function grantsFor(id) {
    if (!available()) return new Set()
    const generation = rt.teamGeneration()
    const key = keyOf()
    if (key === undefined) return new Set()
    const root = await rootOf(id)
    if (root === undefined) return new Set()
    const names = new Map()
    for (const sessionId of new Set([...root.sessions, ...root.children])) {
      const log = await history(sessionId)
      if (log !== undefined) collectGrants(log, root, key, names)
    }
    const current = await rootOf(id)
    if (!available() || !rt.sameTeam(generation) || current?.lineage !== root.lineage
      || !current.current() || !keyOf()?.equals(key)) return new Set()
    // Recheck at consumption, including calls that awaited a provider or reconciled an Agent.
    // A signed record from before copy identities existed is authority only for non-copies.
    return { has: name => available() && rt.sameTeam(generation) && current.current()
      && names.get(name)?.has(copyIdentities([name]).get(name) ?? null) === true }
  }

  // The actual dispatch holds a one-shot scope. A stale, aborted or merely queued
  // request cannot supply authority when the conversation later uses a key.
  async function dispatch({ id, requestId, itemId, content, current }, run) {
    const generation = rt.teamGeneration()
    if (!available() || !current()) return run()
    const copies = [...copyIdentities(new Set(tokens(content)))]
    const root = await rootOf(id)
    if (!root?.writable || !available() || !rt.sameTeam(generation) || !current()) return run()
    const proof = { root, id, requestId, itemId, text: digest(texts(content)), key: randomUUID(), generation, current, copies, open: true }
    try { return await scope.run(proof, run) } finally { proof.open = false }
  }

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const proof = scope.getStore()
    const session = agent?.session
    if (!proof?.open || session?.id !== proof.id || liveSession(proof.id) !== session
      || message?.source?.kind !== 'user' || typeof message.id !== 'string'
      || (proof.itemId === undefined ? message.source.rpcId !== proof.requestId : message.id !== proof.itemId)
      || digest(texts(message.content)) !== proof.text || !proof.current()
      || !available() || !rt.sameTeam(proof.generation)) return
    const event = session.ownEvents().findLast(event => event.type === 'agent/inbox/spliced')
    if (event === undefined || !event.data.inserted.includes(message)) return
    proof.open = false
    const owner = ownerOf(session.id)
    if (owner !== undefined && (!owner.writable || digest(owner.id) !== digest(proof.root.id))) return
    append(session, { kind: 'input', root: proof.root.id, session: sessionIdentity(session.header),
      input: event.seq, message: message.id, request: proof.key, content: digest(message.content), copies: proof.copies })
  })

  function witnessRoom(session, input, pending = false) {
    const root = ownerOf(session?.id)
    if (!root?.writable || !root.room || (!pending && !session.isOwnSeq?.(input.seq))) return
    const events = session.ownEvents()
    const key = keyOf()
    if (key === undefined) return
    const message = pending ? input : input.data
    const queues = { 'next-step': [], 'next-turn': [] }
    const claimed = new Map()
    for (const event of events) {
      if (!pending && event.seq >= input.seq) break
      if (event.type === 'agent/inbox/spliced') advanceInbox(event, queues, claimed)
      else if (event.type === 'user/message') claimed.delete(event.data.id)
    }
    const entry = pending ? Object.values(queues).flat().find(entry => entry.message.id === message.id) : claimed.get(message.id)
    if (entry === undefined || digest(entry.message.content) !== digest(message.content)) return
    const recorded = events.findLast(event => {
      if (event.type !== recordType || (!pending && event.seq >= input.seq)) return false
      const body = bodyOf(event, key, root, session.header)
      return body?.kind === 'input' && body.input === entry.seq && body.message === message.id
        && body.content === digest(message.content)
    })
    if (recorded === undefined) return
    const body = bodyOf(recorded, key, root, session.header)
    const witness = Object.freeze({})
    roomWitnesses.set(witness, { body, session, generation: rt.teamGeneration() })
    return witness
  }

  function commitRoom(witness, room, line) {
    const receipt = roomWitnesses.get(witness)
    if (receipt === undefined || !rt.sameTeam(receipt.generation)) return
    roomWitnesses.delete(witness)
    const { body, session } = receipt
    const root = ownerOf(session.id)
    if (!root?.writable || root.room !== room || digest(root.id) !== digest(body.root)) return
    const book = `group-${room.id}`
    const writing = rt.ledger.written(book).then(() => {
      if (!rt.sameTeam(receipt.generation) || ownerOf(session.id)?.room !== room
        || rt.ledger.record(book, line.seq) !== line) return
      append(session, { ...body, kind: 'room', line: line.seq, lineDigest: digest(line) })
    }).catch(() => {})
    rt.holdLockUntil(() => writing)
  }

  async function recordFill(id, name, generation) {
    const root = await rootOf(id)
    let session = liveSession(id)
    if (session === undefined) {
      const resolved = await ctx.get?.('sessionController')?.resolveAgent?.(id).catch(() => undefined)
      if (resolved?.agent?.session?.id === id && typeof resolved.agent.session.ownEvents === 'function') {
        session = resolved.agent.session
      }
    }
    if ((!root?.writable && !root?.seatWritable) || session?.id !== id || !rt.sameTeam(generation) || copyIdentities([name]).has(name)) return false
    const receipt = append(session, { kind: 'fill', root: root.id, session: sessionIdentity(session.header), name })
    if (receipt === undefined) return false
    try {
      return await ctx.sessions.flush(session) !== false && rt.sameTeam(generation) && !copyIdentities([name]).has(name)
    } catch { return false }
  }

  function bind(sub, service, namespace, methodName, edit = false) {
    const host = concrete(sub[service])
    const connection = concrete(sub.connection)
    const saved = host?.[methodName]
    if (typeof saved !== 'function' || !connection) return
    const descriptor = Object.getOwnPropertyDescriptor(host, methodName)
    let live = true
    const wrapped = function (...args) {
      const request = args[0]
      const invocation = this.ctx?.invocation
      const peer = invocation?.peer
      const current = () => live && peer !== undefined && peer === connection.browserPeer && !peer.signal.aborted
        && !invocation.signal.aborted && concrete(sub.get?.(service) ?? sub[service]) === host
        && concrete(sub.get?.('connection') ?? sub.connection) === connection
      const run = () => Reflect.apply(saved, this, args)
      if (!current() || invocation.service !== service || invocation.request.namespace !== namespace
        || invocation.request.method !== methodName || (edit && request?.action?.kind !== 'edit')) return run()
      const content = edit ? request.action.content : request?.content
      if (!Array.isArray(content)) return run()
      return dispatch({ id: request.sessionId ?? request.childSessionId, requestId: request.requestId,
        itemId: edit ? request.itemId : undefined, content, current }, run)
    }
    Object.defineProperty(host, methodName, { configurable: true, writable: true, value: wrapped })
    sub.effect(() => () => {
      live = false
      if (host[methodName] !== wrapped) return
      if (descriptor === undefined) delete host[methodName]
      else Object.defineProperty(host, methodName, descriptor)
    }, 'ds-bot: human key admission')
  }

  ctx.inject?.(['sessionController', 'connection'], sub => {
    bind(sub, 'sessionController', 'session', 'prompt')
    bind(sub, 'sessionController', 'session', 'updateQueue', true)
  })
  ctx.inject?.(['subagents', 'connection'], sub => bind(sub, 'subagents', 'subagents', 'prompt'))

  return { dispatch, grantsFor, rootOf, witnessRoom, commitRoom, recordFill,
    browserPeer(connection, request) {
      const host = concrete(connection)
      const peer = host?.admit?.(request)?.peer
      return peer !== undefined && peer === host.browserPeer && !peer.signal.aborted ? peer : undefined
    },
  }
}
