// 全局对象只读性、Function/apply/eval/DOM 反 Hook 与 Math.random 常量检测。

import { fnToString, isNativeFunction, safeFnSource } from './common.js'

export function collectAntiHook(env, flags) {
  const win = env.window
  const doc = env.document
  if (!win) return

  // window / document 只读性校验。
  for (const prop of ['window', 'document']) {
    if (!(prop in win)) continue
    try {
      const orig = win[prop]
      win[prop] = 0
      if (win[prop] === 0) {
        win[prop] = orig
        flags.add('global_writable')
      }
    } catch {
      /* 只读赋值抛错属正常 */
    }
  }

  // Function / apply / eval / createElement 原生完整性校验。
  const FnCtor = env.Function || Function
  if (FnCtor !== (() => {}).constructor || (env === globalThis && FnCtor.prototype.toString !== fnToString)) {
    flags.add('function_ctor_tampered')
  }
  if (!isNativeFunction(FnCtor.prototype.apply)) {
    flags.add('apply_tampered')
  }
  if (win.eval && !isNativeFunction(win.eval)) {
    flags.add('eval_tampered')
  }
  if (doc?.createElement) {
    if (!isNativeFunction(doc.createElement)) {
      flags.add('proxy_dom_hook')
    } else {
      const src = safeFnSource(doc.createElement)
      if (
        src.includes('Forward the call to the defined proxy handler') ||
        src.includes('handleIframeCreation')
      ) {
        flags.add('proxy_dom_hook')
      }
    }
  }

  // Math.random() 常量检测。
  const mathObj = env.Math || Math
  if (typeof mathObj?.random === 'function') {
    const first = mathObj.random()
    let same = true
    for (let i = 0; i < 15; i++) {
      if (mathObj.random() !== first) {
        same = false
        break
      }
    }
    if (same) flags.add('rng_constant')
  }
}
