// JS 补环境框架特征检测（jsdom / sdenv / RSVM / ParseHub 等）。

import { safeFnSource, safeString } from './common.js'

export function collectEmulation(env, flags) {
  const win = env.window
  const doc = env.document
  if (!win) return

  try {
    if (typeof Object.getOwnPropertySymbols === 'function') {
      const syms = Object.getOwnPropertySymbols(win)
      for (const sym of syms) {
        if (String(sym).trim() === 'Symbol([webidl2js] constructor registry)') {
          flags.add('jsdom_symbol')
          break
        }
      }
    }
  } catch {
    /* 忽略 */
  }
  if (win._runScripts === 'dangerously') flags.add('jsdom_runscripts')
  try {
    if (doc && typeof doc.createExpression === 'function') {
      const expr = doc.createExpression('//html', null)
      if (expr && (expr._ast || '_sdDoc' in expr)) flags.add('jsdom_xpath_marker')
    }
  } catch {
    /* 忽略 */
  }
  try {
    if (win.getComputedStyle && doc?.documentElement) {
      const style = win.getComputedStyle(doc.documentElement)
      if (style && style._onChange === null) flags.add('jsdom_cssom')
    }
  } catch {
    /* 忽略 */
  }
  if (win.Event && /^\s*class\b/.test(safeString(win.Event))) {
    flags.add('emulated_event_class')
  }
  try {
    if (
      (win.captureEvents && safeFnSource(win.captureEvents).trim() === 'function () {}') ||
      (win.releaseEvents && safeFnSource(win.releaseEvents).trim() === 'function () {}')
    ) {
      flags.add('emulated_stub_fn')
    }
  } catch {
    /* 忽略 */
  }
  if (win.RSVM && typeof win.RSVM === 'object' && 'compile' in win.RSVM) {
    flags.add('rsvm_global')
  }
  try {
    const openSrc = safeString(win.open)
    const openCtorSrc = win.open?.prototype?.constructor ? safeString(win.open.prototype.constructor) : ''
    if (
      openSrc.includes('sdenv') ||
      openSrc.includes('parsehub') ||
      openCtorSrc.includes('sdenv') ||
      openCtorSrc.includes('parsehub')
    ) {
      flags.add('sdenv_marker')
    }
  } catch {
    /* 忽略 */
  }
}
