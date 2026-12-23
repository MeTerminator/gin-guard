// 主动反调试模块：通过原生 debugger 语句与暂停耗时检测 DevTools 断点（不依赖 eval，兼容严格 CSP）。

const state = {
  started: false,
  timer: null,
  paused: false
}

export function probeDebugger(nowFn = Date.now, pauseFn) {
  const start = nowFn()
  if (typeof pauseFn === 'function') {
    pauseFn()
  } else {
    // eslint-disable-next-line no-debugger
    debugger
  }
  return nowFn() - start > 100
}

function runCheck() {
  if (probeDebugger()) {
    state.paused = true
  }
}

export function startAntiDebug() {
  if (state.started || typeof window === 'undefined' || typeof document === 'undefined') return
  state.started = true
  runCheck()
  if (typeof setInterval === 'function') {
    state.timer = setInterval(runCheck, 1500)
    if (typeof state.timer?.unref === 'function') state.timer.unref()
  }
}

export function collectAntiDebug(env, flags) {
  if (env === globalThis && typeof env.window !== 'undefined' && env.window !== null) {
    runCheck()
    if (state.paused) flags.add('devtools_debugger_pause')
  }
}
