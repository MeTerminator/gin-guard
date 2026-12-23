import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'

const workerFile = fileURLToPath(new URL('./worker.mjs', import.meta.url))

// 模拟 Go 发送多行任务，检查同一进程能否在任务失败后继续处理下一份脚本。
function compile(profile, sources, depth = '', extraEnv = {}) {
  const result = execFileSync(process.execPath, [workerFile], {
    env: { ...process.env, JS_OBFUSCATION: profile, VMP_DEPTH: depth, ...extraEnv },
    input: sources.map((source) => JSON.stringify(source) + '\n').join(''),
    encoding: 'utf8',
    timeout: 20000
  })
  return result
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

for (const profile of ['standard', 'strong', 'layered']) {
  test(profile + ' 保持全局接口、模块导出和中文文本', async () => {
    const script = 'var App = { label: value => "测试：" + value };'
    const [first, invalid, second, module] = compile(profile, [
      script,
      'function (',
      'var display = value => App.label(value) + "。"; function forward() { return relay(...arguments) }',
      'export const label = name => "示例：" + name;'
    ])
    assert.ok(invalid.error)

    // 禁用运行时字符串编译，防止混淆器引入依赖 eval 或 Function 的辅助函数。
    const page = createContext(
      { relay: (...args) => args },
      { codeGeneration: { strings: false, wasm: false } }
    )
    runInContext(first.code, page, { timeout: 1000 })
    runInContext(second.code, page, { timeout: 1000 })
    assert.equal(page.display('通过'), '测试：通过。')
    // 放行请求依赖 arguments 中的第二个实参，没有加密的请求也必须保持原样。
    const init = { method: 'POST', body: '原始请求' }
    assert.equal(page.forward('/assets/test.css', init)[1], init)

    const url = 'data:text/javascript;base64,' + Buffer.from(module.code).toString('base64')
    assert.equal((await import(url)).label('模块'), '示例：模块')
  })
}

test('配置拼写错误时返回可读信息', () => {
  const [reply] = compile('unknown', ['const x = 1'])
  assert.match(reply.error, /JS_OBFUSCATION/)
})

test('默认 Worker 独立编译业务脚本，兼容旧输入和本地 SDK', async () => {
  const source = 'globalThis.total = [1, 2, 3].reduce((a, b) => a + b, 0)'
  const script = { name: 'demo.js', source }
  const [old, sdk, first, invalid, second, module] = compile('', [
    'var Previous = 11',
    { name: 'guard.js', source: 'var Guard = { ready: true }' },
    script,
    { name: 'broken.js', source: 'const =' },
    script,
    { name: '/js/data.MJS', source: 'export const answer = 21 * 2' }
  ])
  // 单独一个文件语法错误不能让整个管道退出，下一次仍可重新分配指令编号。
  assert.ok(invalid.error)
  assert.equal(invalid.code, undefined)
  for (const reply of [old, sdk, first, second, module]) {
    assert.equal(reply.error, undefined)
    assert.ok(reply.code)
  }
  assert.notEqual(first.code, second.code)
  // 不以两次抽样结果必须不同作为条件。层数随机时，合法地抽到相同层数也要通过。
  for (const { code } of [first, second, module]) {
    const layers = JSON.parse(code.match(/"layers":(\[.*?\]),"pool":/)[1])
    assert.ok(layers.length + 1 >= 5 && layers.length + 1 <= 10)
  }
  const page = createContext(
    { atob, btoa, TextDecoder, TextEncoder },
    {
      codeGeneration: { strings: false, wasm: false }
    }
  )
  for (const reply of [old, sdk, first, second]) runInContext(reply.code, page, { timeout: 2000 })
  assert.equal(page.Previous, 11)
  assert.equal(page.Guard.ready, true)
  assert.equal(page.total, 6)
  const url = 'data:text/javascript;base64,' + Buffer.from(module.code).toString('base64')
  assert.equal((await import(url)).answer, 42)
})

test('拒绝错误的 VMP 层数和缺少文件名的任务', () => {
  const script = { name: 'demo.js', source: 'globalThis.ok = true' }
  for (const depth of ['0', '11', '1.5']) {
    const [reply] = compile('vmp', [script], depth)
    assert.match(reply.error, /VMP_DEPTH/)
    assert.equal(reply.code, undefined)
  }
  const [invalid, old] = compile('vmp', [{ source: script.source }, script.source])
  assert.match(invalid.error, /文件名/)
  assert.ok(old.code)
})

test('Worker 支持按 GUARD_CHECKS 动态打包并混淆 guard.js', () => {
  const [full] = compile('standard', [{ name: 'guard.js', bundle: true }], '', {
    GUARD_CHECKS: 'navigator,cdp_port'
  })
  const [empty] = compile('standard', [{ name: 'guard.js', bundle: true }], '', {
    GUARD_CHECKS: 'none'
  })
  assert.equal(full.error, undefined)
  assert.equal(empty.error, undefined)
  assert.ok(full.code && empty.code)
  assert.ok(full.code.length > empty.code.length, '按需启用模块后产物应大于全关版本')
})
