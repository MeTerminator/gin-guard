// 隐藏蜜罐 DOM：仅在 200 业务页面挂载离屏不可见元素，避免污染 412 验证页的空 body。

const state = {
  mounted: false,
  hit: false
}

export function installHoneypot() {
  if (state.mounted || typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return
  }
  const mount = () => {
    if (state.mounted || !document.body) return
    state.mounted = true
    try {
      const trap = document.createElement('div')
      trap.setAttribute('aria-hidden', 'true')
      trap.style.cssText =
        'position:fixed;visibility:hidden;pointer-events:none;width:1px;height:1px;top:-9999px;left:-9999px;'
      const origGetAttr = trap.getAttribute
      if (typeof origGetAttr === 'function') {
        trap.getAttribute = function (...args) {
          state.hit = true
          return origGetAttr.apply(this, args)
        }
      }
      if (typeof globalThis.MutationObserver === 'function') {
        const observer = new MutationObserver(() => {
          state.hit = true
        })
        observer.observe(trap, {
          attributes: true,
          attributeOldValue: true,
          childList: true,
          subtree: true,
          characterData: true
        })
      }
      for (const evt of ['click', 'dblclick', 'mousedown', 'mouseup', 'keydown', 'keyup']) {
        trap.addEventListener(
          evt,
          () => {
            state.hit = true
          },
          { passive: true }
        )
      }
      document.body.appendChild(trap)
    } catch {
      /* 忽略 */
    }
  }
  if (document.body) mount()
  else if (typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', mount, { once: true })
  }
}

export function collectHoneypot(env, flags) {
  if (env === globalThis && state.hit) {
    flags.add('honeypot_triggered')
    return { honeypot: true }
  }
  return { honeypot: false }
}
