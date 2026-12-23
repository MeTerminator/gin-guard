// 页面交互行为遥测（isTrusted 事件统计与页面可见性变化计数）。

const state = {
  installed: false,
  trusted: 0,
  untrusted: 0,
  visibilityChanges: 0,
  lastMoveAt: 0,
  startedAt: Date.now()
}

export function installBehavior() {
  if (state.installed || typeof document === 'undefined') return
  state.installed = true

  const record = (event) => {
    if (event?.type === 'mousemove') {
      const now = Date.now()
      if (now - state.lastMoveAt < 100) return
      state.lastMoveAt = now
    }
    if (event?.isTrusted === true) state.trusted++
    else if (event?.isTrusted === false) state.untrusted++
  }

  try {
    for (const type of ['mousedown', 'mousemove', 'click', 'keydown', 'touchstart', 'scroll']) {
      document.addEventListener(type, record, { passive: true, capture: true })
    }
    document.addEventListener(
      'visibilitychange',
      () => {
        state.visibilityChanges++
      },
      { passive: true }
    )
  } catch {
    /* 忽略 */
  }
}

export function collectBehavior(env, flags) {
  if (env !== globalThis) {
    return { trusted: 0, untrusted: 0, uptimeMs: 0 }
  }
  if (state.untrusted > 0 && state.trusted === 0) {
    flags.add('untrusted_events')
  }
  return {
    trusted: state.trusted,
    untrusted: state.untrusted,
    uptimeMs: Math.max(0, Date.now() - state.startedAt)
  }
}
