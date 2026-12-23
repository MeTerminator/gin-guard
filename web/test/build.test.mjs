import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import {
  ALL_CHECKS,
  DEFAULT_CHECKS,
  buildSDK,
  loadChecksFromYAML,
  parseChecksEnv
} from '../build.mjs'

const moduleMarkers = {
  navigator: 'webdriver_getter_non_native',
  automation: '_Selenium_IDE_Recorder',
  emulation: 'webidl2js',
  devtools: 'devtools_stack_trap',
  antihook: 'rng_constant',
  canvas: 'canvas_noise_detected',
  fingerprint: 'WEBGL_debug_renderer_info',
  honeypot: 'MutationObserver',
  behavior: 'untrusted_events',
  cdp_port: '127.0.0.1:',
  anti_debug: 'devtools_debugger_pause'
}

test('buildSDK 全量启用时注入全部 11 个检测模块', async () => {
  const code = await buildSDK(ALL_CHECKS)
  for (const [name, marker] of Object.entries(moduleMarkers)) {
    assert.ok(code.includes(marker), `全量产物缺少模块 ${name} 的特征 ${marker}`)
  }
  assert.ok(code.includes('OffscreenCanvas'))
  assert.ok(code.includes('debugger'))
})

test('buildSDK 单模块按需代码注入，关闭模块完全不进入产物', async () => {
  for (const only of ['navigator', 'cdp_port', 'honeypot', 'canvas', 'devtools', 'anti_debug']) {
    const code = await buildSDK([only])
    assert.ok(code.includes(moduleMarkers[only]), `启用 ${only} 时产物应包含 ${moduleMarkers[only]}`)
    for (const [other, marker] of Object.entries(moduleMarkers)) {
      if (other === only) continue
      assert.ok(!code.includes(marker), `仅启用 ${only} 时产物不应残留 ${other} 特征 ${marker}`)
    }
    if (only !== 'navigator' && only !== 'fingerprint') {
      assert.ok(!code.includes('createObjectURL'), `仅启用 ${only} 时不应引入 Worker 代码`)
    }
    if (only === 'navigator') {
      assert.ok(!code.includes('OffscreenCanvas'), '仅启用 navigator 时 Worker 不应包含 WebGL 探测')
    }
    if (only === 'anti_debug') {
      assert.ok(code.includes('debugger'), '启用 anti_debug 时应包含 debugger 语句')
    } else {
      assert.ok(!code.includes('debugger'), `仅启用 ${only} 时不应包含 debugger 语句`)
    }
  }
})

test('buildSDK 全部关闭时不注入任何检测模块且可正常执行', async () => {
  const code = await buildSDK([])
  for (const [name, marker] of Object.entries(moduleMarkers)) {
    assert.ok(!code.includes(marker), `全关产物不应包含模块 ${name} 特征 ${marker}`)
  }
  assert.ok(!code.includes('debugger'), '全关产物不应包含 debugger 语句')
  assert.ok(!code.includes('createObjectURL'), '全关产物不应包含 Blob Worker 代码')
  const ctx = createContext(
    {
      URL,
      URLSearchParams,
      Headers,
      Request,
      Response,
      TextEncoder,
      TextDecoder,
      AbortController,
      crypto: globalThis.crypto,
      location: new URL('https://example.com/'),
      fetch: async () => new Response()
    },
    { codeGeneration: { strings: false, wasm: false } }
  )
  runInContext(code, ctx, { timeout: 2000 })
  assert.equal(typeof ctx.Guard?.install, 'function')
  assert.equal(typeof ctx.Guard?.request, 'function')
})

test('parseChecksEnv 与 loadChecksFromYAML 正确解析及拒绝非法模块', async () => {
  assert.deepEqual(parseChecksEnv(undefined), DEFAULT_CHECKS)
  assert.deepEqual(parseChecksEnv(''), DEFAULT_CHECKS)
  assert.deepEqual(parseChecksEnv('none'), [])
  assert.deepEqual(parseChecksEnv('cdp_port, navigator'), ['navigator', 'cdp_port'])
  assert.throws(() => parseChecksEnv('unknown_check'), /未知检测模块/)

  const repoCfg = fileURLToPath(new URL('../../data/config.yml', import.meta.url))
  assert.deepEqual(await loadChecksFromYAML(repoCfg), DEFAULT_CHECKS)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'guard-checks-'))
  try {
    const partial = path.join(dir, 'partial.yml')
    await writeFile(partial, 'checks:\n  cdp_port: true\n  honeypot: false\n')
    const got = await loadChecksFromYAML(partial)
    assert.ok(got.includes('cdp_port') && !got.includes('honeypot'))
    assert.equal(got.length, ALL_CHECKS.length - 1)

    const bad = path.join(dir, 'bad.yml')
    await writeFile(bad, 'checks:\n  nope: true\n')
    await assert.rejects(() => loadChecksFromYAML(bad), /未知检测模块/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
