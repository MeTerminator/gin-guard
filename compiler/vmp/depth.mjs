// 编译配置只影响 Worker 和离线工具。动态源码继承父脚本的实际层数，
// 同一个脚本不会在函数调用、恢复生成器或重试时改变自己的指令表。
import { randomInt } from 'node:crypto'

export function resolveDepth(setting) {
  if (setting == null || setting === '' || setting === 'random') return randomInt(5, 11)
  const depth = Number(setting)
  if (!Number.isInteger(depth) || depth < 1 || depth > 10) {
    throw new RangeError('VMP_DEPTH 必须是 random 或 1 到 10 的整数')
  }
  return depth
}
