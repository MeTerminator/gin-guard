// 自动化与控制框架特征检测（Selenium/CDC、Playwright/CDP、PhantomJS、Nightmare、TestCafe 等）。

import { getOwnDesc, hasAnyProp, hasMatchingKey } from './common.js'

const seleniumWinProps = ['_Selenium_IDE_Recorder', '_selenium', 'callSelenium']
const seleniumDocProps = [
  '__driver_evaluate',
  '__webdriver_evaluate',
  '__selenium_evaluate',
  '__fxdriver_evaluate',
  '__driver_unwrapped',
  '__webdriver_unwrapped',
  '__selenium_unwrapped',
  '__fxdriver_unwrapped',
  '__webdriver_script_func',
  '__webdriver_script_fn'
]
const playwrightWinProps = [
  '_playwrightRecorderState',
  '_playwrightRecorderSetSelector',
  '_playwrightResume',
  '_playwrightRecorderPerformAction',
  '_playwrightRecorderRecordAction',
  '__pw_recorderPerformAction',
  '__pw_recorderSetSelector',
  '__pw_refreshOverlay',
  '__pw_recorderRecordAction',
  '__pw_recorderState',
  '__pwInitScripts',
  '__playwright__binding__',
  '__playwright_builtins__'
]
const testcafeWinProps = [
  '%hammerhead%',
  '%testCafeCore%',
  '%testCafeDriver%',
  '%testCafeIframeDriver%',
  '%testCafeAutomation%'
]
const testcafeDocProps = [
  'hammerhead|document-charset',
  'hammerhead|document-url-resolver',
  'hammerhead|element-listening-events-storage-prop',
  'hammerhead|location-wrapper'
]
const cdcDocRe = /^\$[a-z]{3}_[a-z0-9]{22}_/i
const cdcWinRe = /^[a-z]{3}_[a-z0-9]{22}_[a-z]+$/i

const state = {
  trapsInstalled: false,
  listenerCheckHit: false,
  evalEventHit: false,
  pywebviewEventHit: false
}

export function startAutomation() {
  if (state.trapsInstalled || typeof window === 'undefined' || typeof document === 'undefined') return
  state.trapsInstalled = true

  try {
    if (typeof document.addEventListener === 'function') {
      const onEval = () => {
        state.evalEventHit = true
      }
      for (const name of ['driver-evaluate', 'webdriver-evaluate', 'selenium-evaluate']) {
        document.addEventListener(name, onEval, { passive: true })
      }
    }
  } catch {
    /* 忽略 */
  }
  try {
    if (typeof window.addEventListener === 'function') {
      window.addEventListener(
        'pywebviewready',
        () => {
          state.pywebviewEventHit = true
        },
        { passive: true }
      )
    }
  } catch {
    /* 忽略 */
  }

  // 捕获 Playwright 注入时派发的全局监听探测事件。
  try {
    const proto = globalThis.EventTarget?.prototype
    const desc = proto ? getOwnDesc(proto, 'addEventListener') : undefined
    const origAdd = desc?.value
    if (typeof origAdd === 'function') {
      Object.defineProperty(proto, 'addEventListener', {
        configurable: true,
        writable: true,
        value: function (type, listener, options) {
          if (type === '__playwright_global_listeners_check__') {
            state.listenerCheckHit = true
          }
          return origAdd.call(this, type, listener, options)
        }
      })
    }
  } catch {
    /* 忽略 */
  }
}

export function collectAutomation(env, flags) {
  const win = env.window
  const doc = env.document
  if (!win) return

  // Selenium / WebDriver / CDC
  if (hasAnyProp(win, seleniumWinProps)) flags.add('selenium_window_prop')
  if (hasAnyProp(doc, seleniumDocProps)) flags.add('selenium_document_prop')
  if (hasMatchingKey(doc, cdcDocRe, '$') || hasMatchingKey(win, cdcWinRe, '')) {
    flags.add('cdc_marker')
  }
  if (doc?.documentElement?.getAttribute) {
    for (const attr of ['webdriver', 'selenium', 'driver']) {
      try {
        if (doc.documentElement.getAttribute(attr)) {
          flags.add('dom_webdriver_attr')
          break
        }
      } catch {
        /* 忽略 */
      }
    }
  }
  if (env === globalThis && state.evalEventHit) flags.add('selenium_eval_event')

  // Playwright / CDP
  if (hasAnyProp(win, playwrightWinProps)) flags.add('playwright_global')
  if (env === globalThis && state.listenerCheckHit) flags.add('playwright_listener_check')
  try {
    const stack = new (env.Error || Error)().stack || ''
    if (stack.includes('pptr://') || stack.includes('__puppeteer_evaluation_script__')) {
      flags.add('cdp_eval_stack')
    }
  } catch {
    /* 忽略 */
  }

  // 其他自动化与嵌入宿主框架
  if (win.callPhantom || win._phantom) flags.add('phantom_global')
  if ('__nightmare' in win) flags.add('nightmare_global')
  if (
    doc?.getElementById?.('root-hammerhead-shadow-ui') ||
    hasAnyProp(win, testcafeWinProps) ||
    hasAnyProp(doc, testcafeDocProps)
  ) {
    flags.add('testcafe_marker')
  }
  if (typeof win.katalonRunScript === 'function' || typeof win.katalonSendMessage === 'function') {
    flags.add('katalon_global')
  }
  try {
    if (
      (win.CefSharp && Object.prototype.hasOwnProperty.call(win.CefSharp, 'RenderProcessId')) ||
      (win.cefSharp && Object.prototype.hasOwnProperty.call(win.cefSharp, 'renderProcessId'))
    ) {
      flags.add('cefsharp_global')
    }
  } catch {
    /* 忽略 */
  }
  try {
    if (typeof win.module === 'object' && win.module !== null && win.module.path === 'electron/js2c') {
      flags.add('electron_env')
    }
  } catch {
    /* 忽略 */
  }
  if (
    (win.pywebview && typeof win.pywebview === 'object' && '_eventHandlers' in win.pywebview) ||
    (env === globalThis && state.pywebviewEventHit)
  ) {
    flags.add('pywebview_global')
  }
  if (win.QTP_EPE_HOOK || win.__QTP__HOOK_NOTIFIER) flags.add('qtp_global')
  if (win.badboy !== undefined) flags.add('badboy_global')
  if (
    typeof win.SekiroClient === 'function' ||
    (win.Hlclient && win.cbb) ||
    (win.genSimulateMouseClick && win.genSimulateMouseMove)
  ) {
    flags.add('scraper_hook_global')
  }
}
