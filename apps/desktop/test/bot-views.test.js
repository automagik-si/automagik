import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allowedNavigation, BotViews, isAppHost, requestAllowed } from '../src/bot-views.js'

const ORIGIN = 'http://127.0.0.1:5140'
const BOT_ID = 'session-11111111-1111-4111-8111-111111111111'

test('allowedNavigation and requestAllowed block normalized cloud-metadata SSRF targets', () => {
  const blocked = [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.0.1/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
    'http://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[::ffff:100.100.100.200]/latest/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog/computeMetadata/v1/',
    'http://instance-data/',
  ]
  for (const url of blocked) {
    assert.equal(allowedNavigation(url, ORIGIN), false, `allowedNavigation must block ${url}`)
    assert.equal(requestAllowed(url, ORIGIN), false, `requestAllowed must block ${url}`)
  }
  assert.equal(requestAllowed('ws://169.254.169.254/ws', ORIGIN), false)
  assert.equal(requestAllowed('ws://[::ffff:169.254.169.254]/ws', ORIGIN), false)
  assert.equal(allowedNavigation('https://example.com/', ORIGIN), true)
  assert.equal(requestAllowed('https://example.com/app.js', ORIGIN), true)
  assert.equal(requestAllowed('about:blank', ORIGIN), true)
  assert.equal(isAppHost(new URL('http://127.0.0.1.:5140/api'), ORIGIN), true)
  assert.equal(isAppHost(new URL('http://[::ffff:127.0.0.1]:5140/api'), ORIGIN), true)
})

test('BotViews webRequest.onBeforeRequest and will-frame-navigate block cloud-metadata requests in subframes', () => {
  let beforeRequest
  const listeners = new Map()
  const storage = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    webRequest: {
      onBeforeRequest(handler) { beforeRequest = handler },
    },
  }
  class FakeView {
    webContents = {
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      on(name, fn) { (listeners.get(name) ?? listeners.set(name, []).get(name)).push(fn) },
      once() {},
      setWindowOpenHandler() {},
      getURL: () => '',
      getTitle: () => '',
      isLoading: () => false,
      isDestroyed: () => false,
      loadURL: async () => {},
    }
    setBounds() {}
    setBorderRadius() {}
    setVisible() {}
  }
  const views = new BotViews({
    window: () => ({ contentView: { addChildView() {}, removeChildView() {} } }),
    WebContentsView: FakeView,
    session: { fromPartition: () => storage },
    origin: () => ORIGIN,
  })
  views.create(BOT_ID, { url: 'https://example.com/' })

  const verdicts = []
  beforeRequest({ url: 'http://169.254.169.254/latest/meta-data/' }, result => verdicts.push(['v4', result]))
  beforeRequest({ url: 'http://[::ffff:169.254.169.254]/latest/' }, result => verdicts.push(['v6', result]))
  beforeRequest({ url: 'https://example.com/sub.js' }, result => verdicts.push(['ok', result]))
  assert.deepEqual(verdicts, [
    ['v4', { cancel: true }],
    ['v6', { cancel: true }],
    ['ok', { cancel: false }],
  ])

  const frameListeners = listeners.get('will-frame-navigate') ?? []
  assert.equal(frameListeners.length, 1)
  let subframePrevented = false
  for (const fn of frameListeners) {
    fn({ isMainFrame: false, url: 'http://169.254.169.254/latest/meta-data/', preventDefault: () => { subframePrevented = true } })
  }
  assert.equal(subframePrevented, true)

  let blankPrevented = false
  for (const fn of frameListeners) {
    fn({ isMainFrame: false, url: 'about:blank', preventDefault: () => { blankPrevented = true } })
  }
  assert.equal(blankPrevented, false)
})
