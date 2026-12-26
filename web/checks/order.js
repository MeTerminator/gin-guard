// 槽位与 build.mjs 一致。关闭的检查留空，避免改变其他模块的编号。
let order = [0, 1, 2, 3, 4, 5, 6]

export function setProbeOrder(indices) {
  if (indices.length !== 7 || new Set(indices).size !== 7 || indices.some((i) => i > 6)) {
    throw Error('页面检测顺序无效')
  }
  order = Array.from(indices)
}

export function runProbes(collectors, env, flags) {
  for (const index of order) collectors[index]?.(env, flags)
}
