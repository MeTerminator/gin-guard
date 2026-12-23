import { test } from 'node:test'
import assert from 'node:assert/strict'

// 在加载 navigator.js 之前安装测试替身，因为模块会提前缓存原生 Function.prototype.toString。
const realFnToString = Function.prototype.toString
Object.defineProperty(Function.prototype, 'toString', {
  configurable: true,
  writable: true,
  value() {
    return this.__nativeText ?? realFnToString.call(this)
  }
})
const { collectNavigator } = await import('../checks/navigator.js')

// 构造一个模拟的原生函数，使 Function.prototype.toString.call(fn) 返回 [native code]。
function nativeGetter(fn) {
  const wrapped = function () {
    return fn.call(this)
  }
  Object.defineProperty(wrapped, '__nativeText', {
    value: `function get ${fn.name || ''}() { [native code] }`
  })
  return wrapped
}

function makeBrowserEnv(overrides = {}) {
  const ua =
    overrides.ua ??
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  const state = {
    ua,
    platform: overrides.platform ?? 'MacIntel',
    languages: overrides.languages ?? ['zh-CN', 'en-US'],
    language: overrides.language ?? 'zh-CN',
    vendor: overrides.vendor ?? 'Google Inc.',
    hardwareConcurrency: overrides.hardwareConcurrency ?? 8,
    maxTouchPoints: overrides.maxTouchPoints ?? 0,
    webdriver: overrides.webdriver ?? false,
    cookieEnabled: overrides.cookieEnabled ?? true,
    appName: overrides.appName ?? 'Netscape',
    mobile: overrides.mobile ?? false,
    plugins: overrides.plugins ?? { length: 1, 0: { name: 'PDF Viewer' } },
    mimeTypes: overrides.mimeTypes ?? { length: 1, 0: { type: 'application/pdf' } }
  }

  class MockNavigator {}
  const proto = MockNavigator.prototype
  const defineNavGetter = (name, fn) => {
    Object.defineProperty(proto, name, {
      configurable: true,
      enumerable: true,
      get: nativeGetter(fn)
    })
  }
  defineNavGetter('userAgent', () => state.ua)
  defineNavGetter('platform', () => state.platform)
  defineNavGetter('languages', () => state.languages)
  defineNavGetter('language', () => state.language)
  defineNavGetter('vendor', () => state.vendor)
  defineNavGetter('hardwareConcurrency', () => state.hardwareConcurrency)
  defineNavGetter('maxTouchPoints', () => state.maxTouchPoints)
  defineNavGetter('webdriver', () => state.webdriver)
  defineNavGetter('cookieEnabled', () => state.cookieEnabled)
  defineNavGetter('appName', () => state.appName)
  defineNavGetter('plugins', () => state.plugins)
  defineNavGetter('mimeTypes', () => state.mimeTypes)
  defineNavGetter('userAgentData', () => ({ mobile: state.mobile }))

  const nav = Object.create(proto)
  const win = { clientInformation: { webdriver: false } }
  Object.defineProperty(win, 'navigator', {
    configurable: true,
    enumerable: true,
    get: () => nav
  })
  win.self = win
  win.top = win
  win.decodeURI = function decodeURI() {}

  const iframeState = {
    window: {
      decodeURI: function iframeDecodeURI() {},
      navigator: {
        userAgent: state.ua,
        platform: state.platform,
        hardwareConcurrency: state.hardwareConcurrency,
        languages: state.languages,
        maxTouchPoints: state.maxTouchPoints,
        webdriver: state.webdriver,
        userAgentData: { mobile: state.mobile }
      },
      postMessage() {
        throw new Error('DataCloneError')
      }
    }
  }
  const head = {
    appendChild(el) {
      el.parentNode = head
    },
    removeChild(el) {
      el.parentNode = null
    }
  }
  const doc = {
    head,
    createElement(tag) {
      assert.equal(tag, 'iframe')
      return { style: {}, src: '', contentWindow: iframeState.window, parentNode: null }
    }
  }

  return {
    env: { window: win, document: doc, navigator: nav, Navigator: MockNavigator },
    state,
    proto,
    nav,
    win,
    iframeState
  }
}

test('正常桌面浏览器环境无命中项并生成指纹摘要', async () => {
  const { env, state } = makeBrowserEnv()
  const report = await collectNavigator(env, {
    ua: state.ua,
    hc: state.hardwareConcurrency,
    pf: state.platform,
    mob: state.mobile,
    lgs: JSON.stringify(state.languages)
  })
  assert.deepEqual(report.flags, [])
  assert.match(report.fp, /^[0-9a-f]{8}$/)
  assert.equal(report.ua, state.ua)
  assert.equal(report.pCnt, 1)
  assert.equal(report.mCnt, 1)
})

test('webdriver 布尔、clientInformation 与旧版 Chrome 特征检测', async () => {
  const m1 = makeBrowserEnv({ webdriver: true })
  assert.ok((await collectNavigator(m1.env)).flags.includes('webdriver_true'))

  const m2 = makeBrowserEnv()
  m2.win.clientInformation = { webdriver: true }
  assert.ok((await collectNavigator(m2.env)).flags.includes('client_info_webdriver'))

  const m3 = makeBrowserEnv({
    ua: 'Mozilla/5.0 Chrome/85.0.0.0 Safari/537.36'
  })
  assert.ok((await collectNavigator(m3.env)).flags.includes('chrome_legacy_webdriver_prop'))
})

test('webdriver 描述符篡改、非 native getter 与现代桌面缺失检测', async () => {
  const m1 = makeBrowserEnv()
  Object.defineProperty(m1.nav, 'webdriver', { configurable: true, get: () => false })
  assert.ok((await collectNavigator(m1.env)).flags.includes('webdriver_own_prop'))

  const m2 = makeBrowserEnv()
  Object.defineProperty(m2.proto, 'webdriver', { configurable: true, value: false })
  assert.ok((await collectNavigator(m2.env)).flags.includes('webdriver_value_desc'))

  const m3 = makeBrowserEnv()
  Object.defineProperty(m3.proto, 'webdriver', { configurable: true, get: () => false })
  assert.ok((await collectNavigator(m3.env)).flags.includes('webdriver_getter_non_native'))

  for (const ua of [
    'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 Firefox/115.0',
    'Mozilla/5.0 Version/17.0 Safari/605.1.15'
  ]) {
    const m = makeBrowserEnv({ ua })
    delete m.proto.webdriver
    assert.ok((await collectNavigator(m.env)).flags.includes('webdriver_proto_missing'), ua)
  }

  // 移动端缺失 prototype.webdriver 不应误报。
  const mobile = makeBrowserEnv({
    ua: 'Mozilla/5.0 (Linux; Android 13; Mobile) Chrome/120.0.0.0 Safari/537.36'
  })
  delete mobile.proto.webdriver
  assert.ok(!(await collectNavigator(mobile.env)).flags.includes('webdriver_proto_missing'))
})

test('核心属性篡改与 stealth getter 特征检测', async () => {
  const m1 = makeBrowserEnv()
  Object.defineProperty(m1.proto, 'languages', {
    configurable: true,
    get() {
      return this._languages || ['en-US', 'en']
    }
  })
  const f1 = (await collectNavigator(m1.env)).flags
  assert.ok(f1.includes('navigator_prop_tampered'))
  assert.ok(f1.includes('stealth_getter_signature'))

  const m2 = makeBrowserEnv()
  Object.defineProperty(m2.proto, 'vendor', {
    configurable: true,
    get() {
      return this._vendor || 'Google Inc.'
    }
  })
  const f2 = (await collectNavigator(m2.env)).flags
  assert.ok(f2.includes('navigator_prop_tampered'))
  assert.ok(f2.includes('stealth_getter_signature'))

  const m3 = makeBrowserEnv()
  Object.defineProperty(m3.nav, 'userAgent', { configurable: true, value: m3.state.ua })
  assert.ok((await collectNavigator(m3.env)).flags.includes('navigator_prop_tampered'))
})

test('只读性检测会识别可写 navigator/appName 并恢复原值', async () => {
  const m = makeBrowserEnv()
  let currentNav = m.nav
  Object.defineProperty(m.win, 'navigator', {
    configurable: true,
    get: () => currentNav,
    set: (v) => {
      currentNav = v
    }
  })
  Object.defineProperty(m.proto, 'appName', {
    configurable: true,
    get: nativeGetter(() => m.state.appName),
    set: (v) => {
      m.state.appName = v
    }
  })
  const report = await collectNavigator(m.env)
  assert.ok(report.flags.includes('navigator_writable'))
  assert.ok(report.flags.includes('appname_writable'))
  assert.equal(currentNav, m.nav)
  assert.equal(m.state.appName, 'Netscape')
})

test('Headless/QtWebEngine UA、无效类型、空语言、禁用 Cookie 与 top UA 不一致', async () => {
  const m1 = makeBrowserEnv({ ua: 'Mozilla/5.0 HeadlessChrome/120.0.0.0' })
  assert.ok((await collectNavigator(m1.env)).flags.includes('headless_ua'))

  const m2 = makeBrowserEnv({ ua: 'Mozilla/5.0 QtWebEngine/6.5' })
  assert.ok((await collectNavigator(m2.env)).flags.includes('qtwebengine_ua'))

  const m3 = makeBrowserEnv({ ua: '' })
  assert.ok((await collectNavigator(m3.env)).flags.includes('ua_invalid_type'))

  const m4 = makeBrowserEnv({ languages: [] })
  assert.ok((await collectNavigator(m4.env)).flags.includes('languages_missing'))

  const m5 = makeBrowserEnv({ cookieEnabled: false })
  assert.ok((await collectNavigator(m5.env)).flags.includes('cookie_disabled'))

  const m6 = makeBrowserEnv()
  m6.win.top = { navigator: { userAgent: 'OtherBrowser/1.0' } }
  assert.ok((await collectNavigator(m6.env)).flags.includes('top_ua_mismatch'))
})

test('隐藏 iframe 一致性及 plugins/mimeTypes 克隆反伪造', async () => {
  const m1 = makeBrowserEnv()
  m1.iframeState.window = m1.win
  assert.ok((await collectNavigator(m1.env)).flags.includes('iframe_window_fake'))

  const m2 = makeBrowserEnv()
  m2.iframeState.window.navigator.platform = 'Win32'
  assert.ok((await collectNavigator(m2.env)).flags.includes('iframe_nav_mismatch'))

  const m3 = makeBrowserEnv()
  m3.iframeState.window.navigator.webdriver = true
  const f3 = (await collectNavigator(m3.env)).flags
  assert.ok(f3.includes('iframe_webdriver_true'))
  assert.ok(f3.includes('iframe_webdriver_mismatch'))

  const m4 = makeBrowserEnv()
  m4.iframeState.window.postMessage = () => {}
  const f4 = (await collectNavigator(m4.env)).flags
  assert.ok(f4.includes('plugins_cloneable'))
  assert.ok(f4.includes('mimetypes_cloneable'))

  // 空 plugins/mimeTypes 不得误报可克隆。
  const m5 = makeBrowserEnv({ plugins: { length: 0 }, mimeTypes: { length: 0 } })
  m5.iframeState.window.postMessage = (val) => {
    if (val === undefined) return
    throw new Error('DataCloneError')
  }
  const f5 = (await collectNavigator(m5.env)).flags
  assert.ok(!f5.includes('plugins_cloneable'))
  assert.ok(!f5.includes('mimetypes_cloneable'))
})

test('Worker 跨线程一致性检测', async () => {
  const m = makeBrowserEnv()
  const report = await collectNavigator(m.env, {
    ua: m.state.ua,
    hc: 16,
    pf: m.state.platform,
    mob: m.state.mobile,
    lgs: JSON.stringify(m.state.languages)
  })
  assert.ok(report.flags.includes('worker_nav_mismatch'))
})

test('plugins/mimeTypes 明细哈希与 vibrate/locks 方法篡改检测', async () => {
  const m1 = makeBrowserEnv({
    plugins: { length: 1, 0: { name: 'PDF', description: 'Portable', filename: 'pdf.so', version: '1' } },
    mimeTypes: { length: 1, 0: { type: 'application/pdf', suffixes: 'pdf', description: 'PDF' } }
  })
  const r1 = await collectNavigator(m1.env)
  assert.match(r1.pHash, /^[0-9a-f]{8}$/)
  assert.match(r1.mHash, /^[0-9a-f]{8}$/)

  const m2 = makeBrowserEnv()
  Object.defineProperty(m2.proto, 'vibrate', {
    configurable: true,
    value: () => true
  })
  assert.ok((await collectNavigator(m2.env)).flags.includes('navigator_method_tampered'))
})
