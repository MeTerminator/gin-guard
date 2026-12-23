import { test } from 'node:test'
import assert from 'node:assert/strict'

const realFnToString = Function.prototype.toString
Object.defineProperty(Function.prototype, 'toString', {
  configurable: true,
  writable: true,
  value() {
    return this.__nativeText ?? realFnToString.call(this)
  }
})
const { collectProbes, collectFullEnv } = await import('../checks/registry.js')
const { probeDebugPort } = await import('../checks/cdp_port.js')
const { setupHoneypot } = await import('../checks/honeypot.js')
const { probeDebugger } = await import('../checks/anti_debug.js')

function markNative(fn, name = fn.name || '') {
  Object.defineProperty(fn, '__nativeText', {
    value: `function ${name}() { [native code] }`
  })
  return fn
}

function makeCleanEnv() {
  const createEl = markNative(function createElement(tag) {
    if (tag === 'canvas') {
      let lastStyle = ''
      let drawCount = 0
      const ctx = {
        textBaseline: 'top',
        set fillStyle(v) {
          lastStyle = v
        },
        get fillStyle() {
          return lastStyle
        },
        measureText: () => ({ width: 0 }),
        fillRect: () => {},
        fillText: () => {
          drawCount++
        },
        getImageData: (_x, _y, w, h) => {
          if (w === 1 && h === 1) return { data: new Uint8ClampedArray([255, 0, 0, 255]) }
          const out = new Uint8ClampedArray(w * h * 4)
          out.fill(drawCount > 0 ? 42 : 0)
          return { data: out }
        }
      }
      return {
        width: 12,
        height: 12,
        getContext(kind) {
          if (kind === '2d') return ctx
          if (kind === 'webgl') {
            return {
              getExtension: () => ({
                UNMASKED_VENDOR_WEBGL: 1,
                UNMASKED_RENDERER_WEBGL: 2
              }),
              getParameter: (p) => (p === 1 ? 'Google Inc. (Apple)' : 'ANGLE (Apple M3)')
            }
          }
          return null
        }
      }
    }
    if (tag === 'audio' || tag === 'video') return { canPlayType: () => 'probably' }
    if (tag === 'iframe') {
      return {
        style: {},
        src: '',
        parentNode: null,
        contentWindow: {
          decodeURI: () => {},
          navigator: {
            platform: 'MacIntel',
            userAgent: 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36',
            hardwareConcurrency: 8,
            languages: ['zh-CN', 'en-US'],
            maxTouchPoints: 0,
            webdriver: false,
            userAgentData: { mobile: false }
          },
          postMessage() {
            throw new Error('DataCloneError')
          }
        }
      }
    }
    return { style: {} }
  }, 'createElement')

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
    documentElement: { getAttribute: () => null },
    getElementById: () => null,
    createElement: createEl,
    createExpression: () => ({ evaluate: () => {} })
  }

  const evalFn = markNative(function mockEval() {}, 'eval')
  const logFn = markNative(function log() {}, 'log')
  const tableFn = markNative(function table() {}, 'table')
  const win = {
    eval: evalFn,
    open: markNative(function open() {}, 'open'),
    Event: markNative(function Event() {}, 'Event'),
    captureEvents: markNative(function captureEvents() {}, 'captureEvents'),
    releaseEvents: markNative(function releaseEvents() {}, 'releaseEvents'),
    getComputedStyle: () => ({}),
    MediaSource: { isTypeSupported: () => true },
    matchMedia: () => ({ matches: true }),
    screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 870, colorDepth: 24, pixelDepth: 24 },
    devicePixelRatio: 2,
    outerWidth: 1440,
    outerHeight: 900,
    locationbar: { visible: true },
    menubar: { visible: true },
    toolbar: { visible: true },
    localStorage: {},
    sessionStorage: {},
    decodeURI: () => {},
    CanvasRenderingContext2D: { prototype: { getImageData: markNative(function getImageData() {}, 'getImageData') } },
    HTMLCanvasElement: {
      prototype: {
        toDataURL: markNative(function toDataURL() {}, 'toDataURL'),
        toBlob: markNative(function toBlob() {}, 'toBlob')
      }
    }
  }
  Object.defineProperty(win, 'window', { configurable: true, get: () => win })
  Object.defineProperty(win, 'document', { configurable: true, get: () => doc })
  win.self = win
  win.top = win

  const proto = {}
  const nav = Object.create(proto)
  Object.assign(nav, {
    userAgent: 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36',
    platform: 'MacIntel',
    languages: ['zh-CN', 'en-US'],
    language: 'zh-CN',
    hardwareConcurrency: 8,
    maxTouchPoints: 0,
    webdriver: false,
    cookieEnabled: true,
    appName: 'Netscape',
    userAgentData: { mobile: false },
    plugins: { length: 0 },
    mimeTypes: { length: 0 }
  })
  win.navigator = nav

  const env = {
    window: win,
    document: doc,
    navigator: nav,
    console: { log: logFn, table: tableFn },
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Asia/Shanghai' }) }) },
    Math: { random: (() => { let i = 0; return () => (++i) / 100 })() },
    Function: Function,
    Error: Error
  }
  const workerData = {
    nav: {
      ua: nav.userAgent,
      hc: nav.hardwareConcurrency,
      pf: nav.platform,
      mob: false,
      lgs: JSON.stringify(nav.languages)
    },
    webgl: 'Google Inc. (Apple),ANGLE (Apple M3)',
    tz: 'Asia/Shanghai'
  }
  return { env, win, doc, nav, workerData }
}

test('干净浏览器环境无命中项且输出完整环境指纹', async () => {
  const { env, workerData } = makeCleanEnv()
  const report = await collectProbes(env, workerData)
  assert.deepEqual(report.flags, [])
  assert.match(report.envFp, /^[0-9a-f]{8}$/)
  assert.equal(report.webgl, workerData.webgl)
  assert.equal(report.tz, 'Asia/Shanghai')
})

test('自动化框架特征检测（Selenium / CDC / Playwright / Phantom / Nightmare / TestCafe 等）', async () => {
  const cases = [
    [(c) => { c.win._selenium = true }, 'selenium_window_prop'],
    [(c) => { c.doc.__webdriver_evaluate = true }, 'selenium_document_prop'],
    [(c) => { c.doc.$cdc_asdjflasutopfhvcZLmcfl_ = {} }, 'cdc_marker'],
    [(c) => { c.doc.documentElement.getAttribute = (a) => (a === 'webdriver' ? 'true' : null) }, 'dom_webdriver_attr'],
    [(c) => { c.win.__playwright__binding__ = () => {} }, 'playwright_global'],
    [(c) => { c.env.Error = function FakeError() { this.stack = 'at pptr://__puppeteer_evaluation_script__:1:1' } }, 'cdp_eval_stack'],
    [(c) => { c.win.callPhantom = () => {} }, 'phantom_global'],
    [(c) => { c.win.__nightmare = {} }, 'nightmare_global'],
    [(c) => { c.doc.getElementById = (id) => (id === 'root-hammerhead-shadow-ui' ? {} : null) }, 'testcafe_marker'],
    [(c) => { c.win.katalonRunScript = () => {} }, 'katalon_global'],
    [(c) => { c.win.CefSharp = { RenderProcessId: 1 } }, 'cefsharp_global'],
    [(c) => { c.win.module = { path: 'electron/js2c' } }, 'electron_env'],
    [(c) => { c.win.pywebview = { _eventHandlers: {} } }, 'pywebview_global'],
    [(c) => { c.win.QTP_EPE_HOOK = true }, 'qtp_global'],
    [(c) => { c.win.badboy = 1 }, 'badboy_global'],
    [(c) => { c.win.SekiroClient = function () {} }, 'scraper_hook_global']
  ]
  for (const [mutate, want] of cases) {
    const c = makeCleanEnv()
    mutate(c)
    const { flags } = await collectProbes(c.env, c.workerData)
    assert.ok(flags.includes(want), `期望命中 ${want}，实际得到 ${flags}`)
  }
})

test('JS 补环境特征检测（jsdom / RSVM / sdenv / ParseHub）', async () => {
  const cases = [
    [(c) => { c.win[Symbol('[webidl2js] constructor registry')] = {} }, 'jsdom_symbol'],
    [(c) => { c.win._runScripts = 'dangerously' }, 'jsdom_runscripts'],
    [(c) => { c.doc.createExpression = () => ({ _ast: {} }) }, 'jsdom_xpath_marker'],
    [(c) => { c.win.getComputedStyle = () => ({ _onChange: null }) }, 'jsdom_cssom'],
    [(c) => { c.win.Event = class Event {} }, 'emulated_event_class'],
    [(c) => { const f = function () {}; Object.defineProperty(f, '__nativeText', { value: 'function () {}' }); c.win.captureEvents = f }, 'emulated_stub_fn'],
    [(c) => { c.win.RSVM = { compile: () => {} } }, 'rsvm_global'],
    [(c) => { c.win.open = () => '/* sdenv */' }, 'sdenv_marker']
  ]
  for (const [mutate, want] of cases) {
    const c = makeCleanEnv()
    mutate(c)
    const { flags } = await collectProbes(c.env, c.workerData)
    assert.ok(flags.includes(want), `期望命中 ${want}，实际得到 ${flags}`)
  }
})

test('反调试与非 navigator 反 Hook、Canvas 抗噪点、RNG 常量', async () => {
  const c1 = makeCleanEnv()
  c1.win.copy = () => {}
  c1.win.unmonitor = () => {}
  c1.env.console.log = () => {}
  const f1 = (await collectProbes(c1.env, c1.workerData)).flags
  assert.ok(f1.includes('devtools_console_api'))
  assert.ok(f1.includes('console_tampered'))

  const c2 = makeCleanEnv()
  let curDoc = c2.doc
  Object.defineProperty(c2.win, 'document', {
    configurable: true,
    get: () => curDoc,
    set: (v) => {
      curDoc = v
    }
  })
  c2.win.eval = () => {}
  c2.doc.createElement = () => ({ getContext: () => null })
  c2.win.HTMLCanvasElement.prototype.toDataURL = () => 'fake'
  c2.env.Math.random = () => 0.42
  const f2 = (await collectProbes(c2.env, c2.workerData)).flags
  assert.ok(f2.includes('global_writable'))
  assert.ok(f2.includes('eval_tampered'))
  assert.ok(f2.includes('proxy_dom_hook'))
  assert.ok(f2.includes('canvas_api_tampered'))
  assert.ok(f2.includes('rng_constant'))
  assert.equal(curDoc, c2.doc)

  const c3 = makeCleanEnv()
  let calls = 0
  const realCreate = c3.doc.createElement
  c3.doc.createElement = markNative(function createElement(tag) {
    const el = realCreate(tag)
    if (tag === 'canvas') {
      const realGetCtx = el.getContext.bind(el)
      el.getContext = (k) => {
        const ctx = realGetCtx(k)
        if (k === '2d') {
          ctx.getImageData = (_x, _y, w, h) => {
            calls++
            if (w === 1 && h === 1) return { data: new Uint8ClampedArray([254, 0, 0, 255]) }
            const buf = new Uint8ClampedArray(w * h * 4)
            buf.fill(calls)
            return { data: buf }
          }
        }
        return ctx
      }
    }
    return el
  }, 'createElement')
  const f3 = (await collectProbes(c3.env, c3.workerData)).flags
  assert.ok(f3.includes('canvas_pixel_tampered'))
  assert.ok(f3.includes('canvas_noise_detected'))
})

test('Worker WebGL / 时区一致性与软件渲染检测', async () => {
  const c = makeCleanEnv()
  const r1 = await collectProbes(c.env, { ...c.workerData, webgl: 'OtherVendor,OtherGPU', tz: 'UTC' })
  assert.ok(r1.flags.includes('worker_webgl_mismatch'))
  assert.ok(r1.flags.includes('worker_tz_mismatch'))

  const c2 = makeCleanEnv()
  const realCreate = c2.doc.createElement
  c2.doc.createElement = markNative(function createElement(tag) {
    const el = realCreate(tag)
    if (tag === 'canvas') {
      const realGetCtx = el.getContext.bind(el)
      el.getContext = (k) => {
        if (k === 'webgl') {
          return {
            getExtension: () => ({ UNMASKED_VENDOR_WEBGL: 1, UNMASKED_RENDERER_WEBGL: 2 }),
            getParameter: (p) => (p === 1 ? 'Google Inc.' : 'SwiftShader Device')
          }
        }
        return realGetCtx(k)
      }
    }
    return el
  }, 'createElement')
  const r2 = await collectProbes(c2.env, { ...c2.workerData, webgl: 'Google Inc.,SwiftShader Device' })
  assert.ok(r2.flags.includes('software_webgl'))
  assert.ok(!r2.flags.includes('worker_webgl_mismatch'))
})

test('collectFullEnv 合并 navigator 与 probes 结果', async () => {
  const c = makeCleanEnv()
  c.nav.webdriver = true
  c.win.__nightmare = {}
  const full = await collectFullEnv(c.env, c.workerData)
  assert.ok(full.flags.includes('webdriver_true'))
  assert.ok(full.flags.includes('nightmare_global'))
  assert.match(full.fp, /^[0-9a-f]{8}$/)
  assert.match(full.envFp, /^[0-9a-f]{8}$/)
})

test('probeDebugPort 探测 127.0.0.1:9222/json 并正确回调与清理节点', () => {
  function makeMockEnv() {
    const children = []
    const body = {
      appendChild(el) {
        el.parentNode = body
        children.push(el)
      },
      removeChild(el) {
        const idx = children.indexOf(el)
        if (idx >= 0) children.splice(idx, 1)
        el.parentNode = null
      }
    }
    const env = {
      document: {
        body,
        createElement(tag) {
          assert.equal(tag, 'script')
          return { src: '', async: false, parentNode: null, onload: null, onerror: null }
        }
      }
    }
    return { env, children }
  }

  const hit = makeMockEnv()
  let hits = 0
  probeDebugPort(hit.env, 9222, () => {
    hits++
  })
  assert.equal(hit.children.length, 1)
  assert.equal(hit.children[0].src, 'http://127.0.0.1:9222/json')
  assert.equal(hit.children[0].async, true)
  hit.children[0].onload()
  assert.equal(hits, 1)
  assert.equal(hit.children.length, 0)

  const miss = makeMockEnv()
  let missHits = 0
  probeDebugPort(miss.env, 9222, () => {
    missHits++
  })
  assert.equal(miss.children.length, 1)
  miss.children[0].onerror()
  assert.equal(missHits, 0)
  assert.equal(miss.children.length, 0)
})

test('setupHoneypot 先挂载后绑定钩子，并区分 DOM 触碰与真实交互', () => {
  const order = []
  const listeners = new Map()
  const attrs = new Map()
  let mutationCb = null
  let domTouches = 0
  let interacts = 0

  const trap = {
    style: {},
    setAttribute(k, v) {
      attrs.set(k, v)
    },
    getAttribute(k) {
      return attrs.get(k) ?? null
    },
    addEventListener(type, fn) {
      listeners.set(type, fn)
    }
  }
  const origGetAttr = trap.getAttribute
  const doc = {
    createElement(tag) {
      assert.equal(tag, 'div')
      return trap
    },
    body: {
      appendChild(el) {
        assert.equal(el, trap)
        // appendChild 期间尚未替换 getAttribute、尚未注册事件与 MutationObserver。
        assert.equal(el.getAttribute, origGetAttr)
        assert.equal(mutationCb, null)
        assert.equal(listeners.size, 0)
        order.push('append')
      }
    }
  }
  class FakeObserver {
    constructor(cb) {
      mutationCb = cb
    }
    observe(target) {
      assert.equal(target, trap)
      order.push('observe')
    }
  }

  setupHoneypot(doc, FakeObserver, {
    onInteract: () => {
      interacts++
    },
    onDomTouch: () => {
      domTouches++
    }
  })

  assert.deepEqual(order, ['append', 'observe'])
  assert.equal(trap.getAttribute('aria-hidden'), 'true')
  assert.equal(domTouches, 1)
  assert.equal(interacts, 0)

  mutationCb()
  assert.equal(domTouches, 2)
  assert.equal(interacts, 0)

  listeners.get('click')()
  assert.equal(interacts, 1)
  assert.equal(domTouches, 2)
})

test('Canvas2D 传递 willReadFrequently，WebGL 读取后主动释放上下文', async () => {
  const c = makeCleanEnv()
  const canvas2dOpts = []
  let webglLost = 0
  const realCreate = c.doc.createElement
  c.doc.createElement = markNative(function createElement(tag) {
    const el = realCreate(tag)
    if (tag === 'canvas') {
      const realGetCtx = el.getContext.bind(el)
      el.getContext = (kind, opts) => {
        if (kind === '2d') {
          canvas2dOpts.push(opts)
          return realGetCtx(kind, opts)
        }
        if (kind === 'webgl') {
          return {
            getExtension(name) {
              if (name === 'WEBGL_debug_renderer_info') {
                return { UNMASKED_VENDOR_WEBGL: 1, UNMASKED_RENDERER_WEBGL: 2 }
              }
              if (name === 'WEBGL_lose_context') {
                return {
                  loseContext() {
                    webglLost++
                  }
                }
              }
              return null
            },
            getParameter: (p) => (p === 1 ? 'Google Inc. (Apple)' : 'ANGLE (Apple M3)')
          }
        }
        return realGetCtx(kind, opts)
      }
    }
    return el
  }, 'createElement')

  const report = await collectProbes(c.env, c.workerData)
  assert.deepEqual(report.flags, [])
  assert.ok(canvas2dOpts.length >= 2)
  assert.ok(canvas2dOpts.every((opt) => opt?.willReadFrequently === true))
  assert.equal(webglLost, 1)
})

test('probeDebugger 准确判定断点暂停耗时', () => {
  const fastTimes = [1000, 1050]
  assert.equal(probeDebugger(() => fastTimes.shift(), () => {}), false)

  const exactTimes = [1000, 1100]
  assert.equal(probeDebugger(() => exactTimes.shift(), () => {}), false)

  const slowTimes = [1000, 1250]
  assert.equal(probeDebugger(() => slowTimes.shift(), () => {}), true)
})
