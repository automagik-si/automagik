// Derived Unified Inbox: aggregates pending Decide, Fix, and Suggest items
// directly from live host state with zero duplicated durable storage.
import { PAUSED_CODES } from './turns.js'

export const INBOX_CATEGORIES = Object.freeze(['decide', 'fix', 'suggest'])

function byOrder(a, b) {
  const rank = { decide: 0, fix: 1, suggest: 2 }
  const diff = (rank[a.category] ?? 9) - (rank[b.category] ?? 9)
  if (diff !== 0) return diff
  return (b.at ?? 0) - (a.at ?? 0)
}

export function install(rt) {
  const { ctx, state } = rt
  const changeListeners = new Set()
  const addListeners = new Set()
  const extraSources = new Set()
  const knownIds = new Set()
  let initialized = false
  let lastDigest
  let disposed = false
  const unsubscribers = []
  const subscribed = new Set()

  const safe = (fn, fallback) => {
    try {
      const value = fn?.()
      return value === undefined ? fallback : value
    } catch {
      return fallback
    }
  }

  const ownerBotIdOf = (sessionId, fallbackBotId) => {
    const owner = safe(() => rt.chatOwners?.get?.(sessionId), undefined)
      ?? safe(() => rt.selfOf?.(sessionId), undefined)
      ?? fallbackBotId
    return typeof owner === 'string' && owner !== '' ? owner : undefined
  }

  const deriveItems = ({ ownerOnly = true } = {}) => {
    const items = []
    const bots = state?.bots ?? {}
    const rooms = state?.rooms ?? {}

    // --- DECIDE: pending human approvals, questions, views, secrets, connectors, mail, computer, handoffs, goals ---
    for (const approval of safe(() => rt.approvalsView?.({ ownerOnly }), [])) {
      if (!approval || approval?.review?.status === 'satisfied') continue
      const bot = approval.botId ? bots[approval.botId] : undefined
      const room = approval.roomId ? rooms[approval.roomId] : undefined
      items.push({
        id: `approval:${approval.id}`,
        category: 'decide',
        kind: 'approval',
        requestId: approval.id,
        callId: approval.callId,
        sessionId: approval.sessionId,
        botId: approval.botId,
        roomId: approval.roomId,
        botName: bot?.name ?? approval.botName,
        roomName: room?.name ?? approval.roomName,
        tool: approval.toolName ?? approval.tool,
        title: approval.title ?? approval.reason ?? 'Permission approval',
        reason: approval.reason ?? '',
        grantable: approval.grantable === true,
        at: approval.at ?? approval.createdAt ?? 0,
      })
    }

    for (const [sessionId, question] of Object.entries(state?.questions ?? {})) {
      if (!question || (question.status && question.status !== 'pending')) continue
      const botId = ownerBotIdOf(sessionId, question.botId)
      const bot = botId ? bots[botId] : undefined
      items.push({
        id: `question:${question.id ?? question.callId ?? sessionId}`,
        category: 'decide',
        kind: 'question',
        requestId: question.id ?? question.callId,
        callId: question.callId,
        sessionId,
        botId,
        botName: bot?.name,
        title: question.question ?? question.prompt ?? question.title ?? 'Question waiting',
        at: question.askedAt ?? question.at ?? 0,
      })
    }

    for (const [sessionId, view] of Object.entries(state?.views ?? {})) {
      if (!view) continue
      const botId = ownerBotIdOf(sessionId, view.botId)
      const bot = botId ? bots[botId] : undefined
      items.push({
        id: `view:${view.id ?? sessionId}`,
        category: 'decide',
        kind: 'view',
        requestId: view.id ?? view.callId,
        callId: view.callId,
        sessionId,
        botId,
        botName: bot?.name,
        title: view.title ?? 'View needs attention',
        at: view.askedAt ?? view.at ?? 0,
      })
    }

    for (const [botId, list] of Object.entries(state?.secretRequests ?? {})) {
      if (!Array.isArray(list)) continue
      const bot = bots[botId]
      for (const req of list) {
        if (req?.status !== 'pending') continue
        const groupPrivate = req.groupPrivate === true || req.roomId !== undefined
        if (req.roomId !== undefined && typeof rt.actionableGroupSecretSession === 'function') {
          let seat
          try { seat = rt.actionableGroupSecretSession(req) } catch { seat = undefined }
          if (seat === undefined) continue
        }
        const room = req.roomId ? rooms[req.roomId] : undefined
        items.push({
          id: `secret:${req.id}`,
          category: 'decide',
          kind: 'secret',
          requestId: req.id,
          botId,
          botName: bot?.name,
          sessionId: req.sessionId,
          roomId: req.roomId,
          roomName: room?.name,
          groupPrivate,
          secretKind: req.kind ?? 'fill',
          delivery: req.delivery ?? 'vault',
          name: req.name,
          title: groupPrivate
            ? `Private key request: ${req.name}`
            : `Key request: ${req.name}`,
          purpose: req.purpose ?? '',
          github: req.github,
          at: req.askedAt ?? 0,
        })
      }
    }

    for (const [botId, list] of Object.entries(state?.connectorRequests ?? {})) {
      if (!Array.isArray(list)) continue
      const bot = bots[botId]
      for (const req of list) {
        if (req?.status !== 'pending') continue
        items.push({
          id: `connector:${req.id}`,
          category: 'decide',
          kind: 'connector',
          requestId: req.id,
          callId: req.callId,
          sessionId: req.sessionId,
          botId,
          botName: bot?.name,
          connectorId: req.connectorId,
          title: `Connector request: ${req.name ?? req.connectorName ?? req.connectorId}`,
          purpose: req.purpose ?? '',
          at: req.askedAt ?? 0,
        })
      }
    }

    for (const [botId, list] of Object.entries(state?.mailRequests ?? {})) {
      if (!Array.isArray(list)) continue
      const bot = bots[botId]
      for (const req of list) {
        if (req?.status !== 'pending') continue
        items.push({
          id: `mail-request:${req.id}`,
          category: 'decide',
          kind: 'mail',
          requestId: req.id,
          callId: req.callId,
          botId,
          botName: bot?.name,
          sessionId: req.sessionId,
          accountId: req.account,
          title: req.subject ? `Send email: ${req.subject}` : `Email send approval (${req.to ?? ''})`,
          at: req.askedAt ?? 0,
        })
      }
    }

    const mailAccounts = safe(() => rt.mailView?.()?.accounts, [])
    for (const account of mailAccounts) {
      if (!account) continue
      if (account.state === 'error' || (typeof account.error === 'string' && account.error !== '')) {
        items.push({
          id: `mail:${account.id ?? account.address}`,
          category: 'decide',
          kind: 'mail',
          accountId: account.id,
          address: account.address,
          title: `Mail sign-in or approval: ${account.address ?? account.id}`,
          reason: account.error ?? '',
          at: account.updatedAt ?? 0,
        })
      }
    }

    const computer = safe(() => rt.computerLive?.(), null)
    for (const ask of Object.values(computer?.asks ?? {})) {
      if (!ask) continue
      const bot = ask.botId ? bots[ask.botId] : undefined
      items.push({
        id: `computer-ask:${ask.id ?? ask.callId ?? ask.sessionId}`,
        category: 'decide',
        kind: 'computer',
        requestId: ask.id,
        callId: ask.callId,
        botId: ask.botId,
        botName: bot?.name,
        sessionId: ask.sessionId,
        appName: ask.appName,
        title: ask.appName ? `Allow ${bot?.name ?? 'Bot'} to use ${ask.appName}` : 'Computer use confirmation',
        at: ask.at ?? 0,
      })
    }
    for (const [botId, hold] of Object.entries(computer?.holds ?? {})) {
      if (!hold) continue
      const bot = bots[botId]
      items.push({
        id: `computer-hold:${botId}:${hold.callId ?? hold.id ?? 'hold'}`,
        category: 'decide',
        kind: 'computer',
        requestId: hold.id,
        callId: hold.callId,
        botId,
        botName: bot?.name,
        title: hold.note || hold.reason || `Computer handoff waiting (${bot?.name ?? botId})`,
        at: hold.at ?? 0,
      })
    }

    const holds = safe(() => rt.browserChannel?.holdSnapshot?.(), {})
    for (const [botId, hold] of Object.entries(holds ?? {})) {
      if (!hold) continue
      items.push({
        id: `handoff:${botId}:${hold.callId ?? hold.id ?? 'hold'}`,
        category: 'decide',
        kind: 'handoff',
        botId,
        botName: bots[botId]?.name,
        callId: hold.callId,
        title: hold.reason ?? `Browser handoff waiting (${bots[botId]?.name ?? botId})`,
        at: hold.at ?? 0,
      })
    }

    for (const room of Object.values(rooms)) {
      const goal = room?.goal
      if (goal && (goal.status === 'drafting' || goal.status === 'paused' || (goal.status === 'active' && goal.idle === true))) {
        items.push({
          id: `goal:${room.id}`,
          category: 'decide',
          kind: 'goal',
          roomId: room.id,
          roomName: room.name,
          goalId: goal.id,
          status: goal.status,
          title: goal.status === 'drafting'
            ? `Group goal aligning in ${room.name}`
            : goal.status === 'paused'
              ? `Group goal paused in ${room.name}`
              : `Group goal waiting in ${room.name}`,
          at: goal.updatedAt ?? goal.createdAt ?? 0,
        })
      }

      // --- FIX: room idle relay pauses ---
      if (room?.idlePaused !== undefined) {
        items.push({
          id: `room-paused:${room.id}`,
          category: 'fix',
          kind: 'room-paused',
          roomId: room.id,
          roomName: room.name,
          title: `Group chat paused (${room.name})`,
          at: room.idlePaused.at ?? 0,
        })
      }
    }

    // --- FIX: blocked Bots, unusable models, loop-paused work ---
    const isUsable = typeof rt.isUsable === 'function' ? rt.isUsable : () => true
    const hasCatalog = typeof rt.cachedCatalog !== 'function' || safe(() => rt.cachedCatalog(), []).length > 0
    for (const bot of Object.values(bots)) {
      if (!bot) continue
      if (bot.blocked !== undefined) {
        const code = typeof bot.blocked === 'object' && bot.blocked !== null ? bot.blocked.code : undefined
        if (PAUSED_CODES.has(code)) {
          items.push({
            id: `paused:${bot.id}`,
            category: 'fix',
            kind: 'paused',
            botId: bot.id,
            botName: bot.name,
            code,
            title: `${bot.name} paused (${code === 'TURN_PAUSED_SWITCH_LIMIT' ? 'part switch limit' : 'repeated tool loop'})`,
            reason: bot.blocked.pauseNote ?? '',
            at: bot.blocked.at ?? bot.updatedAt ?? 0,
          })
        } else {
          items.push({
            id: `blocked:${bot.id}`,
            category: 'fix',
            kind: 'blocked',
            botId: bot.id,
            botName: bot.name,
            ...(code ? { code } : {}),
            title: `${bot.name} is blocked`,
            reason: typeof bot.blocked === 'string' ? bot.blocked : (bot.blocked?.pauseNote ?? bot.blocked?.reason ?? code ?? ''),
            at: bot.blocked?.at ?? bot.updatedAt ?? 0,
          })
        }
      } else if (hasCatalog && bot.model && !safe(() => isUsable(bot.model), true)) {
        items.push({
          id: `model:${bot.id}`,
          category: 'fix',
          kind: 'model',
          botId: bot.id,
          botName: bot.name,
          model: bot.model,
          title: `${bot.name} needs a usable model or API key`,
          at: bot.updatedAt ?? 0,
        })
      }
    }

    const failed = safe(() => rt.failedView?.(), {})
    for (const [botId, entry] of Object.entries(failed ?? {})) {
      if (!entry || !PAUSED_CODES.has(entry.code) || bots[botId]?.blocked !== undefined) continue
      items.push({
        id: `paused:${botId}`,
        category: 'fix',
        kind: 'paused',
        botId,
        botName: bots[botId]?.name,
        code: entry.code,
        title: entry.text ?? 'Work paused (repeated tool loop)',
        reason: entry.text ?? '',
        at: entry.at ?? 0,
      })
    }

    // --- SUGGEST: learning proposals / reviews, missing secret sources ---
    const learning = safe(() => rt.learningView?.(), null)
    if (learning && typeof learning === 'object') {
      for (const [botId, entries] of Object.entries(learning)) {
        if (!Array.isArray(entries)) continue
        const bot = bots[botId]
        for (const item of entries) {
          if (!item || (item.status && item.status !== 'pending')) continue
          items.push({
            id: `learning:${item.id ?? `${botId}:${item.name ?? item.path ?? item.title ?? ''}`}`,
            category: 'suggest',
            kind: 'learning',
            requestId: item.id,
            botId: item.botId ?? botId,
            botName: bot?.name,
            title: item.kind === 'agents'
              ? `Update AGENTS.md (${item.folder ?? item.path ?? 'project'})`
              : item.name
                ? `${item.action === 'update' ? 'Update' : 'Save'} learned skill: ${item.name}`
                : item.title ?? item.summary ?? 'Learning suggestion',
            at: item.at ?? item.createdAt ?? 0,
          })
        }
      }
    }

    if (typeof rt.secretSourcesPresent === 'function' && !safe(() => rt.secretSourcesPresent(), true)) {
      const store = safe(() => rt.secretStoreView?.(), null)
      if ((store?.unavailable?.length ?? 0) > 0 || store?.keyUnavailable) {
        items.push({
          id: 'sources:unavailable',
          category: 'suggest',
          kind: 'sources',
          title: 'Secret vault unavailable for stored keys',
          at: 0,
        })
      }
    }

    for (const source of extraSources) {
      const extra = safe(() => source(), [])
      if (!Array.isArray(extra)) continue
      for (const item of extra) {
        if (item && typeof item.id === 'string' && INBOX_CATEGORIES.includes(item.category)) {
          items.push(item)
        }
      }
    }

    items.sort(byOrder)
    return items
  }

  const inboxView = ({ ownerOnly = true } = {}) => {
    const items = deriveItems({ ownerOnly })
    let decideCount = 0
    let fixCount = 0
    let suggestCount = 0
    for (const item of items) {
      if (item.category === 'decide') decideCount++
      else if (item.category === 'fix') fixCount++
      else if (item.category === 'suggest') suggestCount++
    }
    return {
      items,
      counts: {
        all: items.length,
        decide: decideCount,
        fix: fixCount,
        suggest: suggestCount,
      },
      decideCount,
      fixCount,
      suggestCount,
    }
  }

  const inboxChanged = ({ silent = false } = {}) => {
    if (changeListeners.size === 0 && addListeners.size === 0) {
      initialized = false
      lastDigest = undefined
      knownIds.clear()
      return undefined
    }
    const view = inboxView()
    const digest = JSON.stringify(view.items)
    const added = []
    if (!initialized) {
      initialized = true
      lastDigest = digest
      for (const item of view.items) knownIds.add(item.id)
      if (silent) return view
    } else {
      const current = new Set()
      for (const item of view.items) {
        current.add(item.id)
        if (!knownIds.has(item.id)) added.push(item)
      }
      knownIds.clear()
      for (const id of current) knownIds.add(id)
      if (digest === lastDigest && added.length === 0) return view
      lastDigest = digest
      if (silent) return view
    }
    for (const item of added) {
      for (const listener of [...addListeners]) {
        try { listener(item, view) } catch {}
      }
    }
    for (const listener of [...changeListeners]) {
      try { listener(view) } catch {}
    }
    return view
  }

  const resetIfIdle = () => {
    if (changeListeners.size === 0 && addListeners.size === 0) {
      initialized = false
      lastDigest = undefined
      knownIds.clear()
    }
  }

  const onInboxChanged = listener => {
    changeListeners.add(listener)
    return () => {
      changeListeners.delete(listener)
      resetIfIdle()
    }
  }

  const onInboxAdded = listener => {
    addListeners.add(listener)
    return () => {
      addListeners.delete(listener)
      resetIfIdle()
    }
  }

  const addInboxSource = source => {
    extraSources.add(source)
    return () => extraSources.delete(source)
  }

  const subscribeOnce = (key, subscribe) => {
    if (disposed || subscribed.has(key) || typeof subscribe !== 'function') return
    const off = subscribe()
    if (typeof off === 'function') {
      subscribed.add(key)
      unsubscribers.push(off)
    }
  }

  const bindSubscriptions = () => {
    subscribeOnce('saved', () => rt.onSaved?.(() => inboxChanged()))
    subscribeOnce('approval', () => rt.onApproval?.(() => inboxChanged()))
    subscribeOnce('holds', () => rt.browserChannel?.subscribeHolds?.(() => inboxChanged()))
  }

  bindSubscriptions()
  queueMicrotask(bindSubscriptions)
  ctx?.effect?.(() => () => {
    disposed = true
    for (const off of unsubscribers.splice(0)) {
      try { off() } catch {}
    }
    subscribed.clear()
    changeListeners.clear()
    addListeners.clear()
    knownIds.clear()
  }, 'omni-ui: inbox')

  Object.assign(rt, {
    inboxView,
    inboxChanged,
    onInboxChanged,
    onInboxAdded,
    addInboxSource,
  })
}
