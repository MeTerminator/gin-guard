// 公共工具函数与原生引用缓存（模块加载时立即保存，防止后续页面脚本 Hook）。

export const fnToString = Function.prototype.toString
export const getOwnDesc = Object.getOwnPropertyDescriptor
export const getProto = Object.getPrototypeOf
const nativeCodeRe = /\[native code\]/

export function isNativeFunction(fn) {
  if (typeof fn !== 'function') return false
  try {
    return nativeCodeRe.test(fnToString.call(fn))
  } catch {
    return false
  }
}

export function safeFnSource(fn) {
  try {
    return String(fnToString.call(fn))
  } catch {
    return ''
  }
}

export function safeString(value) {
  if (value === undefined || value === null) return ''
  try {
    return String(value)
  } catch {
    return ''
  }
}

// 轻量 FNV-1a 32 位哈希，用于生成紧凑的指纹摘要。
export function hashDigest(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

export function hasAnyProp(obj, list) {
  if (!obj) return false
  for (const name of list) {
    try {
      if (name in obj && obj[name] !== undefined) return true
    } catch {
      /* 忽略异常属性 */
    }
  }
  return false
}

export function hasMatchingKey(obj, re, prefix) {
  if (!obj) return false
  try {
    for (const key in obj) {
      if (prefix && key[0] !== prefix) continue
      if (key.length >= 26 && re.test(key)) return true
    }
  } catch {
    /* 忽略 */
  }
  return false
}
