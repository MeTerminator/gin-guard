import assert from 'node:assert/strict'
import { test } from 'node:test'
import { constants, createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 业务脚本可以改写内建方法。每次对照使用独立的上下文，避免影响其它测试。
async function run(source) {
  // 使用上下文自己的全局对象，避免 Node 的外部代理把 eval 函数声明变成 setter 调用。
  const page = createContext(constants.DONT_CONTEXTIFY)
  runInContext(source, page, { timeout: 3000 })
  return structuredClone(await page.result)
}

function compare(name, source) {
  test(name, async () => {
    const expected = await run(source)
    assert.deepEqual(await run(compile(source)), expected)
  })
}

compare(
  '调用链跳过直接 eval，遇到严格函数、类构造器或顶层时停止',
  `
    function leaf() { return arguments.callee.caller }
    function outer() { return eval('leaf()') }
    function hidden() { 'use strict'; return leaf() }
    class Box { constructor() { this.seen = leaf() } }
    function create() { return new Box() }
    globalThis.result = [outer() === outer, hidden(), leaf(), create().seen, leaf.caller]
  `
)

compare(
  '递归和异常退出恢复上一层实参快照，离开函数后快照失效',
  `
    function inspect(n) {
      if (n === 0) throw Error('终止递归')
      try { inspect(n-1) } catch {}
      const snapshot = inspect.arguments
      snapshot[0] = 8
      return [inspect.arguments[0], snapshot !== inspect.arguments, inspect.arguments.callee === inspect]
    }
    globalThis.result = [inspect(2), inspect.arguments, inspect.caller]
  `
)

compare(
  '方法、异步函数和生成器只在实际执行期间作为调用者出现',
  `
    function active() { return active.caller }
    const obj = { read() { return active() === obj.read } }
    async function pending() {
      await Promise.resolve()
      return active() === pending
    }
    function* sequence() { yield active() === sequence }
    const delayed = pending()
    const between = active()
    globalThis.result = delayed.then(value => [value, between, obj.read(), sequence().next().value])
  `
)

compare(
  '构造调用保留实例身份、继承链与 new.target，业务自定义属性仍优先',
  `
    function Base() { this.called = new.target }
    class Child extends Base {}
    Object.defineProperty(Base, 'note', { get() { return this.name } })
    const instance = new Child()
    globalThis.result = [
      instance.constructor === Child, instance.called === Child,
      Base.prototype.constructor === Base, Object.getPrototypeOf(Child) === Base,
      instance instanceof Base, instance instanceof Child, Child.note
    ]
  `
)

compare(
  '替换 call 和生成器 next 后，只有业务操作触发替换方法',
  `
    function* items() { yield 4 }
    function* delegate() { yield* items() }
    const proto = Object.getPrototypeOf(items).prototype
    const next = proto.next
    let count = 0
    proto.next = function() { count++; return Reflect.apply(next, this, []) }
    Function.prototype.call = function() { throw Error('不应访问 call') }
    const values = []
    new Map([[1,2]]).forEach(v => values.push(v))
    values.push(delegate().next().value, count)
    globalThis.result = values
  `
)

compare(
  '全局 eval 中的函数声明替换可配置访问器，不能读取或调用原属性',
  `
    let calls = 0
    Object.defineProperty(globalThis, 'item', {
      get() { calls++ }, set(v) { calls++ }, configurable: true
    })
    eval('function item() { return 9 }')
    const d = Object.getOwnPropertyDescriptor(globalThis, 'item')
    globalThis.result = [calls, item(), d.writable, d.configurable, d.enumerable]
  `
)

compare(
  '严格脚本中的非严格间接 eval 可以删除、再创建全局变量',
  `
    'use strict'
    const indirect = eval
    indirect('var created = 2')
    const initial = created
    const removed = indirect('delete created')
    const absent = typeof created
    indirect('created = 5')
    globalThis.result = [initial, removed, absent, created]
  `
)

test('保护模式沿用原始函数反射方法，也不为业务函数添加自定义 toString', () => {
  const context = createContext({})
  const original = runInContext('Function.prototype.toString', context)
  runInContext(compile('function sample() { return 1 }', { reflection: 'off' }), context)
  assert.equal(runInContext('Function.prototype.toString', context), original)
  assert.equal(Object.hasOwn(context.sample, 'toString'), false)
  assert.equal(context.sample.toString, original)
})
