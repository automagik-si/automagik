// `/new-part` in a Bot's own chat: starts a fresh, clean conversation part without carrying
// forward poisoned message history (content blocks, corrupt tool calls, or runaway loops).

const isBotChat = (roster, sessionId) => {
  const bot = roster.byId?.[sessionId]
  return Boolean(bot) && bot.kind !== 'dsh'
}

export function newPartCommand({ roster, actions, t }) {
  return {
    name: 'new-part',
    label: () => t('Start clean part'),
    description: () => t('Start a clean conversation part without carrying failed history forward'),
    available({ sessionId }) {
      const view = roster.getSnapshot()
      return !view.ready || isBotChat(view, sessionId)
    },
    ui: {
      kind: 'action',
      run({ sessionId }) {
        const view = roster.getSnapshot()
        if (!view.ready) {
          actions.showNotice(t('Your team is still loading. Try /new-part again in a moment.'))
          return
        }
        const bot = view.byId?.[sessionId]
        if (!bot || bot.kind === 'dsh') {
          actions.showNotice(t('Clean part only works inside a Bot chat.'))
          return
        }
        void Promise.resolve(actions.newPartClean(bot.id, sessionId)).then(
          () => actions.showNotice(t('Started a clean conversation part.')),
          error => actions.reportError(error, 'new-part'),
        )
      },
    },
  }
}

export function installNewPartCommand(ctx, options) {
  const fiber = ctx.inject(['commandUi'], (scope) => {
    scope.effect(() => scope.commandUi.register(newPartCommand(options)), 'ds-bot: /new-part command')
  })
  return () => fiber.dispose()
}
