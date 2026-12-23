import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { compile, compileImage } from './index.mjs'

// 使用真实的 ESM 加载器链接两个临时文件。每次建新目录，避免命中前一轮的模块缓存。
async function cycle(t, compiled) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-cycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = {
    'main.mjs': `
      import { state } from './dep.mjs'
      function _vmp_dispatch(n) { return n + state.extra }
      function _vmp_load() { return state }
      export function inspect() { return _vmp_load() }
      export function total(price, {count}, bonus = 2) {
        return [this.rate * _vmp_dispatch(price) * count + bonus, arguments.length]
      }
      export { total as alias }
      export function Box(n) { this.value = n; this.target = new.target }
    `,
    'dep.mjs': `
      import { total, alias, Box } from './main.mjs'
      export const state = {extra: 1}
      state.saved = total
      state.same = total === alias
      state.first = total.call({rate: 2}, 3, {count: 4})
      state.box = new Box(7)
    `
  }
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(dir, name), compiled ? compile(source, { module: true }) : source)
  }
  const mod = await import(pathToFileURL(join(dir, 'main.mjs')).href)
  const state = mod.inspect()
  state.extra = 3
  class Child extends mod.Box {}
  return [
    state.same,
    state.saved === mod.total,
    mod.total.length,
    mod.total.name,
    state.first,
    mod.alias.call({ rate: 2 }, 3, { count: 4 }, 1),
    state.box.value,
    state.box instanceof mod.Box,
    state.box.target === mod.Box,
    new Child().target === Child
  ]
}

test('循环依赖能提前调用导出函数，共享实时绑定并保留构造行为', async (t) => {
  const expected = await cycle(t, false)
  assert.deepEqual(await cycle(t, true), expected)
})

test('导出函数重新赋值后别名同步，已保存的旧函数仍能访问原模块', async () => {
  const code = compile(`
    export function current(n) { return [eval("n + 1"), this, import.meta.url] }
    export { current as also }
    export function replace(value) { current = () => value }
  `)
  const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
  const mod = await import(url)
  const original = mod.current
  mod.replace(8)
  assert.equal(mod.also, mod.current)
  assert.equal(mod.current(), 8)
  assert.deepEqual(original(2), [3, undefined, url])
})

test('有执行语句、词法变量、异步函数或生成器的模块保留常规执行流程', () => {
  for (const source of [
    'export function f() {} ; f()',
    'const v = 3; export function f() { return v }',
    'export async function f() {}',
    'export function* f() {}',
    'export function f() {} ; async function helper() {}'
  ]) {
    assert.equal(compileImage(source).image.hoistedExports, undefined)
  }
})
