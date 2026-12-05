import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { BotRelay } from '../src/bot-relay.js'
import { BotViews } from '../src/bot-views.js'

const BOT = 'session-00000000-0000-4000-8000-000000000001'

function fakeHarness() {
  const removedViews = []
  const win = {
    visible: true,
    focused: 0,
    isDestroyed: () => false,
    isVisible: () => win.visible,
    contentView: {
      addChildView() {},
      removeChildView(view) { removedViews.push(view) },
    },
    webContents: { focus() { win.focused += 1 } },
  }
  const emitter = () => new EventEmitter()
  const storage = Object.assign(emitter(), {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    webRequest: { onBeforeRequest() {} },
    clearStorageData: async () => {},
    clearCache: async () => {},
  })
  class FakeWebContentsView {
    constructor() {
      this.bounds = null
      this.visible = false
      const dbg = Object.assign(new EventEmitter(), {
        attached: false,
        attachCount: 0,
        detachCount: 0,
        commands: [],
        deferred: null,
        isAttached() { return this.attached },
        attach() { this.attached = true; this.attachCount += 1 },
        detach() { this.attached = false; this.detachCount += 1; this.emit('detach', {}, 'canceled-by-user') },
        sendCommand(method, params, sessionId) {
          this.commands.push({ method, params, sessionId })
          if (this.deferred) return this.deferred.promise
          return Promise.resolve({})
        },
      })
      this.webContents = Object.assign(new EventEmitter(), {
        debugger: dbg,
        focused: false,
        destroyed: false,
        muted: false,
        closedCount: 0,
        isFocused() { return this.focused },
        isDestroyed() { return this.destroyed },
        setAudioMuted(muted) { this.muted = muted },
        setWindowOpenHandler() {},
        loadURL: async () => {},
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        getURL: () => 'https://example.com/',
        getTitle: () => 'Example',
        isLoading: () => false,
        close() {
          this.closedCount += 1
          this.destroyed = true
          this.emit('destroyed')
        },
      })
    }
    setBounds(rect) { this.bounds = rect }
    setBorderRadius() {}
    setVisible(visible) { this.visible = visible }
    getBounds() { return this.bounds ?? { x: 0, y: 0, width: 800, height: 600 } }
  }
  const views = new BotViews({
    window: () => win,
    WebContentsView: FakeWebContentsView,
    session: { fromPartition: () => storage },
    origin: () => 'http://127.0.0.1:3081',
  })
  const relay = new BotRelay({ views })
  return { win, views, relay, removedViews }
}

async function openSocket(url) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const rpc = (id, method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.id !== id) return
      ws.off('message', onMsg)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
    ws.on('message', onMsg)
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  return { ws, rpc }
}

test('BotViews and BotRelay cleanly detach CDP debugger on close, hold, forget, and dispose', async (t) => {
  const { views, relay, removedViews } = fakeHarness()
  t.after(() => { views.dispose(); relay.dispose() })

  const endpoint = await relay.endpoint(BOT)
  const entry = views.entriesOf(BOT)[0]
  assert.ok(entry)
  const { ws, rpc } = await openSocket(endpoint)
  t.after(() => ws.terminate())

  const { sessionId } = await rpc(1, 'Target.attachToTarget', { targetId: entry.tabId })
  assert.ok(sessionId)
  assert.equal(entry.contents.debugger.attached, true)
  assert.equal(relay.attached(entry), true)

  // Closing the tab detaches the CDP debugger before destroying webContents and removes child view.
  await views.close(BOT, entry.tabId)
  assert.equal(entry.contents.debugger.detachCount, 1)
  assert.equal(entry.contents.debugger.attached, false)
  assert.equal(entry.contents.closedCount, 1)
  assert.equal(removedViews.length, 1)
  assert.equal(relay.attached(entry), false)
})

test('BotViews hold detaches native child sessions before releasing the debugger', async (t) => {
  const { views, relay } = fakeHarness()
  t.after(() => { views.dispose(); relay.dispose() })

  const endpoint = await relay.endpoint(BOT)
  const entry = views.entriesOf(BOT)[0]
  const { ws, rpc } = await openSocket(endpoint)
  t.after(() => ws.terminate())

  await rpc(1, 'Target.attachToTarget', { targetId: entry.tabId })
  // Simulate native child session auto-attached by debugger.
  entry.contents.debugger.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'child-1' })

  await views.hold(BOT, true)
  assert.equal(entry.contents.debugger.commands.some(c => c.method === 'Target.detachFromTarget' && c.params.sessionId === 'child-1'), true)
  assert.equal(entry.contents.debugger.detachCount, 1)
  assert.equal(entry.contents.debugger.attached, false)
})

test('BotViews dispose detaches CDP debugger on all live views even before BotRelay dispose', async () => {
  const { views, relay } = fakeHarness()
  const endpoint = await relay.endpoint(BOT)
  const entry = views.entriesOf(BOT)[0]
  const { ws, rpc } = await openSocket(endpoint)

  await rpc(1, 'Target.attachToTarget', { targetId: entry.tabId })
  assert.equal(entry.contents.debugger.attached, true)

  views.dispose()
  relay.dispose()
  ws.terminate()
  assert.equal(entry.contents.debugger.detachCount, 1)
  assert.equal(entry.contents.debugger.attached, false)
  assert.equal(entry.contents.closedCount, 1)
})

test('BotViews setWindowHidden hides and mutes views cleanly for tray hide/restore', async (t) => {
  const { views, relay } = fakeHarness()
  t.after(() => { views.dispose(); relay.dispose() })

  const entry = views.create(BOT, { tabId: 'tab-1' })
  views.place('tab-1', { left: 10, top: 20, width: 300, height: 400 }, true)
  assert.equal(entry.view.visible, true)
  assert.equal(entry.contents.muted, false)

  views.setWindowHidden(true)
  assert.equal(entry.view.visible, false)
  assert.equal(entry.contents.muted, true)

  views.setWindowHidden(false)
  assert.equal(entry.view.visible, true)
  assert.equal(entry.contents.muted, false)
})

test('BotRelay Browser.setDownloadBehavior handles allow, allowAndName, and deny without ReferenceError', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'automagik-bot-downloads-'))
  const allowedDir = join(root, 'allowed')
  const outsideDir = join(root, 'outside')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const { views, relay } = fakeHarness()
  t.after(() => { views.dispose(); relay.dispose() })

  const endpoint = await relay.endpoint(BOT, { downloadRoots: [allowedDir] })
  const entry = views.entriesOf(BOT)[0]
  const { ws, rpc } = await openSocket(endpoint)
  t.after(() => ws.terminate())
  await rpc(1, 'Target.attachToTarget', { targetId: entry.tabId })

  const fakeItem = () => {
    const item = Object.assign(new EventEmitter(), {
      savedPath: null,
      setSavePath(path) { this.savedPath = path },
      getURL: () => 'https://example.com/file.txt',
      getFilename: () => 'file.txt',
      getReceivedBytes: () => 42,
      getTotalBytes: () => 42,
      cancel() {},
    })
    return item
  }

  // allow inside configured downloadRoots
  await rpc(2, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: allowedDir })
  let prevented = false
  const item1 = fakeItem()
  relay.download(entry, { preventDefault: () => { prevented = true } }, item1)
  assert.equal(prevented, false)
  assert.ok(item1.savedPath.startsWith(realpathSync(allowedDir)))

  // allowAndName inside configured downloadRoots
  await rpc(3, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: join(allowedDir, 'sub') })
  prevented = false
  const item2 = fakeItem()
  relay.download(entry, { preventDefault: () => { prevented = true } }, item2)
  assert.equal(prevented, false)
  assert.ok(item2.savedPath.startsWith(join(realpathSync(allowedDir), 'sub')))

  // allow outside configured downloadRoots is rejected
  await rpc(4, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: outsideDir })
  prevented = false
  const item3 = fakeItem()
  relay.download(entry, { preventDefault: () => { prevented = true } }, item3)
  assert.equal(prevented, true)
  assert.equal(item3.savedPath, null)

  // deny clears previously allowed download path
  await rpc(5, 'Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: allowedDir })
  await rpc(6, 'Browser.setDownloadBehavior', { behavior: 'deny', downloadPath: allowedDir })
  prevented = false
  const item4 = fakeItem()
  relay.download(entry, { preventDefault: () => { prevented = true } }, item4)
  assert.equal(prevented, true)
  assert.equal(item4.savedPath, null)
})
