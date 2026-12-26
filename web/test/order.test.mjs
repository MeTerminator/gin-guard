import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runProbes, setProbeOrder } from '../checks/order.js'

test('会话顺序覆盖全部启用的检查，拒绝重复或越界槽位', () => {
  setProbeOrder(Uint8Array.of(4, 2, 6, 5, 0, 3, 1))
  assert.throws(() => setProbeOrder(Uint8Array.of(4, 2, 6, 5, 0, 3, 3)))
  assert.throws(() => setProbeOrder(Uint8Array.of(4, 2, 6, 5, 0, 3, 7)))
  const calls = []
  const checks = Array.from({ length: 7 }, (_, i) => (_, flags) => flags.push(i))
  checks[5] = null
  runProbes(checks, {}, calls)
  assert.deepEqual(calls, [4, 2, 6, 0, 3, 1])
})
