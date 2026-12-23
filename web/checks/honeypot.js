// 隐藏蜜罐 DOM：仅在 200 业务页面挂载离屏不可见元素，避免污染 412 验证页的空 body。
// 区分交互事件（高置信度 tamper 信号）与 DOM 属性读取/变动（可能由浏览器扩展触发的软信号）。

const state = {
  mounted: false,
  interacted: false,
  domTouched: false
}

export function setupHoneypot(doc, MutationObserverCtor, { onInteract, onDomTouch } = {}) {
  const trap = doc.createElement('div')
  trap.setAttribute('aria-hidden', 'true')
  trap.style.cssText =
    'position:fixed;visibility:hidden;pointer-events:none;width:1px;height:1px;top:-9999px;left:-9999px;'
  // 先挂载到 body，再绑定钩子与观察器，避免插入瞬间触发误报。
  doc.body.appendChild(trap)

  const origGetAttr = trap.getAttribute
  if (typeof origGetAttr === 'function') {
    trap.getAttribute = function (...args) {
      if (typeof onDomTouch === 'function') onDomTouch()
      return origGetAttr.apply(this, args)
    }
  }
  if (typeof MutationObserverCtor === 'function') {
    const observer = new MutationObserverCtor(() => {
      if (typeof onDomTouch === 'function') onDomTouch()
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
        if (typeof onInteract === 'function') onInteract()
      },
      { passive: true }
    )
  }
  return trap
}

export function installHoneypot() {
  if (state.mounted || typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return
  }
  const mount = () => {
    if (state.mounted || !document.body) return
    state.mounted = true
    try {
      setupHoneypot(document, globalThis.MutationObserver, {
        onInteract: () => {
          state.interacted = true
        },
        onDomTouch: () => {
          state.domTouched = true
        }
      })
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
  if (env !== globalThis) return { honeypot: false }
  if (state.domTouched) flags.add('honeypot_dom_touched')
  if (state.interacted) {
    flags.add('honeypot_triggered')
    return { honeypot: true }
  }
  return { honeypot: false }
}
