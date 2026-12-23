// 本机 CDP 远程调试端口探测（默认探测 127.0.0.1:9222/json）。

const state = {
  checked: false,
  hit: false
}

export function probeDebugPort(env = globalThis, port = 9222, onHit) {
  if (env === globalThis) {
    if (state.checked) return
    state.checked = true
  }
  const doc = env?.document
  if (!doc || typeof doc.createElement !== 'function') return
  const mount = () => {
    if (!doc.body) return
    const setT = env.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null)
    const clearT = env.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null)
    let script = null
    let timer = null
    let done = false
    const cleanup = () => {
      if (done) return
      done = true
      if (timer !== null && clearT) {
        try {
          clearT(timer)
        } catch {
          /* 忽略 */
        }
        timer = null
      }
      if (script && script.parentNode && typeof script.parentNode.removeChild === 'function') {
        try {
          script.parentNode.removeChild(script)
        } catch {
          /* 忽略 */
        }
      }
    }
    try {
      script = doc.createElement('script')
      script.src = `http://127.0.0.1:${port}/json`
      script.async = true
      script.onload = () => {
        if (typeof onHit === 'function') onHit()
        else if (env === globalThis) state.hit = true
        cleanup()
      }
      script.onerror = () => {
        cleanup()
      }
      if (setT) timer = setT(cleanup, 2000)
      doc.body.appendChild(script)
    } catch {
      cleanup()
    }
  }
  if (doc.body) mount()
  else if (env === globalThis && typeof doc.addEventListener === 'function') {
    doc.addEventListener('DOMContentLoaded', mount, { once: true })
  }
}

export function collectCdpPort(env, flags) {
  if (env === globalThis && state.hit) {
    flags.add('cdp_debug_port')
  }
}
