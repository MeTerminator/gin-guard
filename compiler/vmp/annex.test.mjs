import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 每个用例都在两个全新的全局环境中执行，避免不同脚本的 var 与词法声明互相干扰。
function compare(name, source) {
  test(name, () => {
    function run(script) {
      const page = createContext({})
      runInContext(script, page, { timeout: 3000 })
      return structuredClone(page.result)
    }
    assert.deepEqual(run(compile(source, { nativeSyntax: true, script: true })), run(source))
  })
}

compare(
  '非严格 if 的两个函数各有独立的块绑定，只把选中的函数复制到外层',
  `
    function choose(flag) {
      const before = version
      if (flag) function version() { version = 3; return 'first' }
      else function version() { return 'second' }
      return [before, version(), typeof version]
    }
    globalThis.result = [choose(true), choose(false)]
  `
)

compare(
  '即便遮蔽声明位于后面，也不会为冲突的块级函数创建 var',
  `
    function probe() {
      const missing = () => {
        try { return [a, b, c, d] } catch (e) { return e.name }
      }
      const before = missing()
      { { function a() {} } let { a } = {} }
      for (const [b] of [[1]]) { { function b() {} } }
      switch (1) { case 1: { function c() {} } break; default: class c {} }
      try { throw {} } catch ({ d }) { { function d() {} } }
      return [before, missing(), typeof a, typeof b, typeof c, typeof d]
    }
    globalThis.result = probe()
  `
)

compare(
  '简单 catch 允许更新外层，普通形参、默认形参及解构形参保持不变',
  `
    function read(a, b = 2, { c } = { c: 3 }) {
      try { throw 7 } catch (f) { { function f() { return 8 } } }
      { function a() {} function b() {} function c() {} }
      return [a, b, c, f()]
    }
    globalThis.result = read(1)
  `
)

compare(
  'eval 仅跳过冲突的兼容绑定，显式 var 同名仍要报错',
  `
    function check(param) {
      let local = 4
      const inner = eval('{ function local() { return 2 } local() }')
      eval('if (true) function param() { return 5 }')
      let error
      try { eval('var local; { function local() {} }') }
      catch (e) { error = e.name }
      return [inner, local, param(), error]
    }
    globalThis.result = check(3)
  `
)

compare(
  '默认值中的直接 eval 仍须检查同一参数列表内的重名',
  `
    function explicit(x = eval("var y"), y = 1) {}
    function legacy(x = eval("{function y() {}}"), y = 2) { return y }
    let error
    try { explicit() } catch (e) { error = e.name }
    globalThis.result = [error, legacy()]
  `
)

compare(
  '生成器、异步函数和严格模式块级声明不会泄漏，标签保留所在层的提升',
  `
    function strict() {
      'use strict'
      { function hidden() {} }
      return typeof hidden
    }
    const before = typeof labelled
    first: second: function labelled() { return 2 }
    { function* stream() {} async function task() {} }
    globalThis.result = [strict(), before, labelled(), typeof stream, typeof task]
  `
)

test('全局兼容绑定在首条语句就存在，后续脚本不能用 let 重复声明', () => {
  const page = createContext({})
  const code = compile('globalThis.initial = item; { function item() {} }', { nativeSyntax: true })
  runInContext(code, page)
  assert.equal(page.initial, undefined)
  assert.equal(typeof page.item, 'function')
  assert.throws(() => runInContext('let item', page), { name: 'SyntaxError' })
})

test('旧式调用左值先执行调用，再报引用错误，严格模式和解构仍在解析时拒绝', () => {
  for (const source of ['f() = g()', 'f() += g()', '++f()', 'f()++', 'for(f() of [1]){}']) {
    const globals = { calls: [] }
    const body =
      'function f(){calls.push(1)} function g(){calls.push(2)} try{' +
      source +
      '}catch(e){calls.push(e.name)}'
    runInContext(compile(body), createContext(globals))
    assert.deepEqual(globals.calls, [1, 'ReferenceError'])
    assert.throws(() => compile('"use strict";' + source), SyntaxError)
  }
  for (const source of ['[f()] = []', 'f() ||= 3', 'f?.() = 1'])
    assert.throws(() => compile(source), SyntaxError)
})
