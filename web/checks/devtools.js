// 反调试 / DevTools 探测（控制台 API、console 原生形态、Error.stack getter 陷阱）。

import { isNativeFunction } from './common.js'

const state = {
  checked: false,
  stackTriggered: false
}

export function collectDevtools(env, flags) {
  const win = env.window
  if (!win) return
  if (typeof win.copy === 'function' && typeof win.unmonitor === 'function') {
    flags.add('devtools_console_api')
  }
  const con = env.console || win.console
  if (!con) return
  if (
    (typeof con.log === 'function' && !isNativeFunction(con.log)) ||
    (typeof con.table === 'function' && !isNativeFunction(con.table))
  ) {
    flags.add('console_tampered')
  }
  if (env === globalThis) {
    if (!state.checked && typeof con.debug === 'function') {
      state.checked = true
      try {
        const probeErr = new Error()
        Object.defineProperty(probeErr, 'stack', {
          configurable: false,
          enumerable: false,
          get() {
            state.stackTriggered = true
            return ''
          }
        })
        con.debug(probeErr)
      } catch {
        /* 忽略 */
      }
    }
    if (state.stackTriggered) flags.add('devtools_stack_trap')
  }
}
