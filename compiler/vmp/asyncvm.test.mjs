import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 每段源码都经由业务脚本中的 eval 动态编译，不能依靠 Node 端的 Babel 预先降级。
// 原生和 VM 各使用独立上下文，比较迭代结果与清理、异常等可见副作用。
async function run(source, compiled) {
  const context = createContext({ text: '(async () => {' + source + '})()' })
  const entry = 'globalThis.result = eval(text)'
  runInContext(compiled ? compile(entry) : entry, context, { timeout: 3000 })
  return structuredClone(await context.result)
}

function compare(name, source) {
  test(name, { timeout: 5000 }, async () => {
    const expected = await run(source, false)
    assert.deepEqual(await run(source, true), expected)
  })
}

compare(
  '同步和异步生成器在调用时解构形参，第一次 next 才执行函数体',
  `
    const log = []
    const init = () => { log.push('参数'); return 2 }
    function* regular({ n = init() }) { log.push('同步'); yield n }
    async function* asyncStream({ n = init() }) { log.push('异步'); yield n }
    for (const factory of [regular, asyncStream]) {
      try { factory(null) } catch (e) { log.push(e.name) }
      const it = factory({})
      log.push('已创建', it instanceof factory)
      log.push(await it.next())
    }
    return log
  `
)

compare(
  '异步生成器区分 await 和 yield，多次 next 按调用顺序排队',
  `
    const log = []
    async function* stream(n) {
      log.push('启动')
      const delta = yield Promise.resolve(n)
      log.push(delta)
      const next = await Promise.resolve(n + delta)
      yield { op: '业务数据', value: next }
      return Promise.resolve(next + 1)
    }
    const it = stream(4)
    log.push('创建')
    const first = it.next()
    log.push('请求')
    const values = await Promise.all([first, it.next(3), it.next(), it.next()])
    return [log, values, it[Symbol.asyncIterator]() === it]
  `
)

compare(
  'yield、await 和 return 的拒绝与调用者的 throw 都回到生成器内部处理',
  `
    async function* stream() {
      try { yield Promise.reject('yield') } catch (e) { yield e }
      try { await Promise.reject('await') } catch (e) { yield e }
      try { yield 3 } catch (e) { yield e.message }
      try { return Promise.reject('return') } catch (e) { return e }
    }
    const it = stream()
    return [await it.next(), await it.next(), await it.next(),
      await it.throw(new Error('外部')), await it.next(), await it.next()]
  `
)

compare(
  '提前 return 会执行 finally，清理语句可以等待、再次产出、覆盖返回值',
  `
    const log = []
    async function* stream(override) {
      try { yield '开始' }
      finally {
        log.push(await Promise.resolve('清理'))
        yield '最后一条'
        if (override) return 5
      }
    }
    const values = []
    for (const override of [false, true]) {
      const it = stream(override)
      values.push(await it.next(), await it.return(Promise.resolve(7)), await it.next())
    }
    return [log, values]
  `
)

compare(
  'yield* 对同步和异步迭代器委托，保留输入值、返回值及清理顺序',
  `
    const log = []
    async function* inner() {
      try {
        const n = yield 2
        return n * 2
      } finally { log.push('内层') }
    }
    async function* outer() {
      try {
        yield* [Promise.resolve(1)]
        return (yield* inner()) + 1
      } finally { log.push('外层') }
    }
    const a = outer(), b = outer()
    const values = [await a.next(), await a.next(), await a.next(5),
      await b.next(), await b.next(), await b.return(8)]
    return [values, log]
  `
)

compare(
  '缺少 throw 的异步委托先关闭迭代器，再向业务 catch 抛出类型错误',
  `
    const log = []
    const input = {
      [Symbol.asyncIterator]() { return this },
      async next() { return { value: 2, done: false } },
      async return() { log.push('关闭'); return { done: true } }
    }
    async function* stream() {
      try { yield* input }
      catch (e) { log.push(e.name) }
    }
    const it = stream()
    return [await it.next(), await it.throw(3), log]
  `
)

compare(
  'for await 等待同步迭代器的值，对异步迭代器仅等待结果对象',
  `
    const log = []
    for await (const n of [Promise.resolve(2), 3]) log.push(n)
    const input = {
      [Symbol.asyncIterator]() { return this },
      next() { return { value: Promise.resolve(4), done: false } },
      async return() { log.push(await Promise.resolve('关闭')); return { done: true } }
    }
    for await (const item of input) {
      log.push(item instanceof Promise, await item)
      break
    }
    return log
  `
)

compare(
  'for await 标签跳转、解构和函数返回按层关闭迭代器',
  `
    const log = []
    async function* stream(tag) {
      try { yield [1]; yield [2] }
      finally { log.push(tag) }
    }
    async function read() {
      outer: for await (const [x] of stream('外层')) {
        for await (const [y] of stream('内层')) {
          if (x === 1) continue outer
          if (y === 1) continue
          return x + y
        }
      }
    }
    return [await read(), log]
  `
)

compare(
  'for await 循环体抛错优先于关闭异常，普通 break 则传播关闭异常',
  `
    const log = []
    const source = {
      [Symbol.asyncIterator]() { return this },
      async next() { return { value: 1 } },
      async return() { log.push('关闭'); throw '关闭异常' }
    }
    for (const failed of [false, true]) {
      try {
        for await (const n of source) {
          if (failed) throw '业务异常'
          break
        }
      } catch (error) { log.push(error) }
    }
    return log
  `
)

compare(
  '生成器内部 for await 被消费者提前结束时等待两个 finally 完成',
  `
    const log = []
    async function* input() {
      try { yield 2; yield 4 } finally { log.push(await Promise.resolve('输入结束')) }
    }
    async function* map() {
      try { for await (const n of input()) yield n + 1 }
      finally { log.push('输出结束') }
    }
    const it = map()
    return [await it.next(), await it.return(9), log]
  `
)

compare(
  '同步迭代器的值被拒绝和异步迭代器返回无效结果',
  `
    const log = []
    const sync = {
      [Symbol.iterator]() { return this },
      next() { return { done: false, value: Promise.reject('读取失败') } },
      return() { log.push('同步清理'); return { done: true } }
    }
    const invalid = {
      [Symbol.asyncIterator]() { return this },
      async next() { return 2 },
      async return() { log.push('异步清理') }
    }
    for (const source of [sync, invalid]) {
      try { for await (const n of source) log.push(n) }
      catch (e) { log.push(e.name || e) }
    }
    return log
  `
)

test('AsyncGeneratorFunction 动态构造器保留函数身份和全局作用域', async () => {
  const source = `
    globalThis.factor = 3
    globalThis.result = (async () => {
      const factor = 5
      const Dynamic = (async function* () {}).constructor
      const stream = new Dynamic('n', 'yield n * factor; return await Promise.resolve(n)')
      const it = stream(4)
      return [stream.constructor === Dynamic, stream.length, await it.next(), await it.next()]
    })()
  `
  const context = createContext({})
  runInContext(compile(source), context, { timeout: 3000 })
  assert.deepEqual(structuredClone(await context.result), [
    true,
    1,
    { value: 12, done: false },
    { value: 4, done: true }
  ])
})

compare(
  '同步生成器提前退出时不再赋值，finally 中的 yield 和 return 仍按顺序生效',
  `
    const obj = {}
    function* demo(override) {
      try { obj.value = yield '开始' }
      finally { yield '清理'; if (override) return 1 }
    }
    const a = demo(true), b = demo(false)
    return [a.next(), a.return(45), a.next(), b.next(), b.return(45), b.next(), 'value' in obj]
  `
)

compare(
  '默认表达式挂起时 return 要关闭解构迭代器，后面的赋值不能继续',
  `
    let closed = false, continued = false
    const items = {
      [Symbol.iterator]() {return this},
      next() {return {value:undefined,done:false}},
      return() {closed=true;return {}}
    }
    function* g(){let n; [n = yield '等待']=items; continued=true}
    const it=g()
    return [it.next(), it.return(42), closed, continued]
  `
)
