import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allowedNavigation, allowedNavigationAsync, BotViews, isAppHost, requestAllowed, requestAllowedAsync } from '../src/bot-views.js'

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
    'http://[fd00:0ec2:0:0:0:0:0:0254]/latest/meta-data/',
    'http://[fd20:ce::254]/',
    'http://[fd20:ce::254]/computeMetadata/v1/',
    'http://[fd20:00ce:0:0:0:0:0:0254]/computeMetadata/v1/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.goog/computeMetadata/v1/',
    'http://instance-data/',
    'http://169.254.169.254.nip.io/latest/meta-data/',
    'http://169-254-169-254.sslip.io/latest/meta-data/',
    'http://a9fea9fe.nip.io/latest/meta-data/',
    'http://100.100.100.200.nip.io/latest/',
  ]
  for (const url of blocked) {
    assert.equal(allowedNavigation(url, ORIGIN), false, `allowedNavigation must block ${url}`)
    assert.equal(requestAllowed(url, ORIGIN), false, `requestAllowed must block ${url}`)
  }
  const allowedIpv6 = [
    'http://[fd7a:115c:a1e0::1]/',
    'http://[fd12:3456:789a::1]:8080/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
  ]
  for (const url of allowedIpv6) {
    assert.equal(allowedNavigation(url, ORIGIN), true, `allowedNavigation must allow Tailscale/LAN IPv6 ${url}`)
    assert.equal(requestAllowed(url, ORIGIN), true, `requestAllowed must allow Tailscale/LAN IPv6 ${url}`)
  }
  assert.equal(requestAllowed('ws://169.254.169.254/ws', ORIGIN), false)
  assert.equal(requestAllowed('ws://[::ffff:169.254.169.254]/ws', ORIGIN), false)
  assert.equal(allowedNavigation('https://example.com/', ORIGIN), true)
  assert.equal(requestAllowed('https://example.com/app.js', ORIGIN), true)
  assert.equal(requestAllowed('about:blank', ORIGIN), true)
  assert.equal(isAppHost(new URL('http://127.0.0.1.:5140/api'), ORIGIN), true)
  assert.equal(isAppHost(new URL('http://[::ffff:127.0.0.1]:5140/api'), ORIGIN), true)
})

test('BotViews webRequest.onBeforeRequest, navigate, and will-frame-navigate enforce DNS-resolved metadata and dsh-port blocking', async () => {
  let beforeRequest
  const listeners = new Map()
  const loaded = []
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
      loadURL: async (u) => { loaded.push(u) },
    }
    setBounds() {}
    setBorderRadius() {}
    setVisible() {}
  }
  const dnsMap = new Map([
    ['example.com', [{ address: '93.184.216.34', family: 4 }]],
    ['lan.home', [{ address: '192.168.1.50', family: 4 }]],
    ['mybox.tailnet.ts.net', [{ address: 'fd7a:115c:a1e0::1', family: 6 }]],
    ['nas.lan', [{ address: 'fd12:3456:789a::1', family: 6 }]],
    ['printer.local', [{ address: 'fe80::1', family: 6 }]],
    ['metadata-alias.example', [{ address: '169.254.169.254', family: 4 }]],
    ['metadata-v6.example', [{ address: 'fd00:ec2::254', family: 6 }]],
    ['metadata-gcp-v6.example', [{ address: 'fd20:ce::254', family: 6 }]],
    ['metadata-ali.example', [{ address: '100.100.100.200', family: 4 }]],
    ['dsh-alias.example', [{ address: '127.0.0.1', family: 4 }]],
    ['169.254.169.254.nip.io', [{ address: '169.254.169.254', family: 4 }]],
  ])
  const fakeLookup = async (host) => {
    if (!dnsMap.has(host)) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return dnsMap.get(host)
  }

  const views = new BotViews({
    window: () => ({ contentView: { addChildView() {}, removeChildView() {} } }),
    WebContentsView: FakeView,
    session: { fromPartition: () => storage },
    origin: () => ORIGIN,
    lookup: fakeLookup,
  })
  const entry = views.create(BOT_ID, { url: 'https://example.com/' })

  const checkBefore = url => new Promise(resolve => beforeRequest({ url }, resolve))
  assert.deepEqual(await checkBefore('http://169.254.169.254/latest/meta-data/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://[::ffff:169.254.169.254]/latest/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://169.254.169.254.nip.io/latest/meta-data/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://metadata-alias.example/latest/meta-data/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://metadata-v6.example/latest/meta-data/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://[fd00:ec2::254]/latest/meta-data/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://metadata-gcp-v6.example/computeMetadata/v1/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://[fd20:ce::254]/computeMetadata/v1/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://metadata-ali.example/latest/'), { cancel: true })
  assert.deepEqual(await checkBefore('http://dsh-alias.example:5140/api'), { cancel: true })
  assert.deepEqual(await checkBefore('http://unresolvable.invalid/'), { cancel: true })
  assert.deepEqual(await checkBefore('https://example.com/sub.js'), { cancel: false })
  assert.deepEqual(await checkBefore('http://lan.home:3000/'), { cancel: false })
  assert.deepEqual(await checkBefore('http://mybox.tailnet.ts.net:8080/'), { cancel: false })
  assert.deepEqual(await checkBefore('http://[fd7a:115c:a1e0::1]:8080/'), { cancel: false })
  assert.deepEqual(await checkBefore('http://nas.lan/'), { cancel: false })
  assert.deepEqual(await checkBefore('http://[fd12:3456:789a::1]/'), { cancel: false })
  assert.deepEqual(await checkBefore('http://printer.local/'), { cancel: false })
  assert.deepEqual(await checkBefore('http://dsh-alias.example:3000/'), { cancel: false })

  // Direct async helpers & operate('navigate') allow Tailscale/IPv6 LAN and block DNS-rebound metadata aliases.
  assert.equal(await requestAllowedAsync('http://metadata-alias.example/latest/', ORIGIN, { lookup: fakeLookup }), false)
  assert.equal(await allowedNavigationAsync('http://metadata-alias.example/latest/', ORIGIN, { lookup: fakeLookup }), false)
  assert.equal(await allowedNavigationAsync('http://metadata-v6.example/latest/meta-data/', ORIGIN, { lookup: fakeLookup }), false)
  assert.equal(await requestAllowedAsync('http://metadata-gcp-v6.example/computeMetadata/v1/', ORIGIN, { lookup: fakeLookup }), false)
  assert.equal(await allowedNavigationAsync('http://metadata-gcp-v6.example/computeMetadata/v1/', ORIGIN, { lookup: fakeLookup }), false)
  assert.equal(await allowedNavigationAsync('http://mybox.tailnet.ts.net:8080/', ORIGIN, { lookup: fakeLookup }), true)
  assert.equal(await allowedNavigationAsync('http://nas.lan/', ORIGIN, { lookup: fakeLookup }), true)
  assert.equal(await allowedNavigationAsync('http://lan.home:8080/', ORIGIN, { lookup: fakeLookup }), true)
  await assert.rejects(
    views.operate(BOT_ID, 'navigate', { tabId: entry.tabId, url: 'http://metadata-alias.example/latest/meta-data/' }),
    /not allowed/i,
  )
  await views.operate(BOT_ID, 'navigate', { tabId: entry.tabId, url: 'http://lan.home:8080/' })
  assert.ok(loaded.includes('http://lan.home:8080/'))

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
