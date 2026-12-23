import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 每个脚本各跑两遍。第一遍由 Node 原生执行，第二遍执行编译产物。
// 两边使用独立的全局对象，避免第一遍留下的变量或事件处理器掩盖第二遍的问题。
async function evaluate(source, label, setup) {
  const page = createContext(
    { atob, btoa, TextEncoder, TextDecoder, URL, URLSearchParams },
    {
      codeGeneration: { strings: false, wasm: false }
    }
  )
  runInContext('globalThis.window = globalThis; globalThis.self = globalThis', page)
  const afterLoad = setup?.(page)
  runInContext(source, page, { filename: label + '.js', timeout: 3000 })
  if (afterLoad) await afterLoad()
  assert.ok(Object.hasOwn(page, 'result'), label + ' 没有写入 globalThis.result')
  // structuredClone 消除不同上下文的原型差异，同时保留 undefined、NaN、负零和数组空位。
  return structuredClone(await page.result)
}

function compare(name, source, setup) {
  test(name, { timeout: 15000 }, async () => {
    const expected = await evaluate(source, '原始业务脚本', setup)
    const output = compile(source, { depth: 3 })
    assert.equal(typeof output, 'string')
    const actual = await evaluate(output, '编译后的业务脚本', setup)
    assert.deepEqual(actual, expected)
  })
}

test('with 的名字解析、读取和写入分别检查属性，严格闭包能观察绑定被删除', async () => {
  const source = `
    const log = []
    const object = new Proxy({ n: 1 }, {
      has(obj,k){ log.push('has'); return k in obj },
      get(obj,k){ log.push(k === Symbol.unscopables ? 'scope' : 'get'); return obj[k] },
      set(obj,k,v){ log.push('set'); obj[k] = v; return true }
    })
    with (object) { n += 1 }
    const env = { x: 3, get [Symbol.unscopables]() { delete this.x; return null } }
    with (env) {
      try { (function(){ 'use strict'; return x })() } catch (e) { log.push(e.name) }
    }
    globalThis.result = log
  `
  assert.deepEqual(await evaluate(compile(source), 'with 绑定检查'), [
    'has',
    'scope',
    'has',
    'get',
    'has',
    'set',
    'ReferenceError'
  ])
})

compare(
  '订单列表的筛选、默认值、回调和中文模板字符串',
  `
  const rows = [{ name: "茶", price: 15, count: 2 }, { name: "果汁", price: 9 }, null]
  const active = rows.filter(Boolean).map(({ name, price, count = 1 }) => ({
    title: \`商品：\${name}\`, total: price * count
  }))
  globalThis.result = [active, active.reduce((sum, row) => sum + row.total, 0)]
`
)

compare(
  '声明提升、同名块变量、独立闭包和递归',
  `
  const log = []
  const first = counter(2), second = counter(10)
  function counter(value) {
    { let value = 4; log.push(value) }
    return function (step) { value += step; return value }
  }
  const factorial = function recur(n) { return n < 2 ? 1 : n * recur(n - 1) }
  globalThis.result = [first(3), second(-2), first(1), factorial(5), log]
`
)

compare(
  '方法调用、箭头函数捕获 this 和 arguments、显式 call',
  `
  const item = {
    price: 15,
    total(multiplier) {
      const inner = () => this.price * multiplier + arguments[1]
      return inner.call({ price: 999 })
    }
  }
  globalThis.result = [item.total(3, 1), item.total.call({price: 12}, 2, 4)]
`
)

compare(
  '构造函数、类继承、super、getter 和 instanceof',
  `
  class Account {
    constructor(balance) { this.balance = balance }
    add(x) { this.balance += x }
    get text() { return "余额 " + this.balance }
  }
  class Premium extends Account {
    add(x) { super.add(x * 2) }
  }
  const user = new Premium(20)
  user.add(6)
  globalThis.result = [user.text, user instanceof Account, user instanceof Premium]
`
)

compare(
  '对象解构、数组解构、展开和剩余参数',
  `
  const order = { code: "A", lines: [3, 6, 9], note: "加急" }
  const { code: id, lines: [first, ...tail], ...metadata } = order
  function make(id, ...items) { return {...metadata, id, items} }
  globalThis.result = make(id, first, ...tail)
`
)

compare(
  '循环闭包、跳过迭代、提前退出和 switch 贯穿',
  `
  const callbacks = []
  for (let i = 0; i < 8; i++) {
    if (i === 2) continue
    if (i === 5) break
    callbacks.push(() => i)
  }
  const log = []
  for (const callback of callbacks) {
    const n = callback()
    switch (n) {
      case 0: log.push("首项")
      case 1: log.push(n); break
      default: log.push(n * 2)
    }
  }
  globalThis.result = log
`
)

compare(
  '属性更新只求值一次，逻辑短路与可选链不触发多余副作用',
  `
  const obj = { n: 3 }
  let calls = 0
  function key() { calls++; return "n" }
  const old = obj[key()]++
  obj[key()] += 4
  const fallback = null
  const value = fallback?.[key()] ?? obj.n
  globalThis.result = [old, value, 0 && key(), 1 || key(), calls]
`
)

compare(
  '嵌套 try/catch/finally 的返回值与重新抛出',
  `
  const log = []
  function run(fail) {
    try {
      try {
        if (fail) throw new Error("拒绝")
        return 42
      } catch (err) {
        log.push(err.message)
        throw new TypeError("转换")
      } finally {
        log.push("内层")
      }
    } catch (err) {
      return [err.name, err.message]
    } finally {
      log.push("外层")
    }
  }
  globalThis.result = [run(false), run(true), log]
`
)

compare(
  '异步函数恢复局部变量、保留调用顺序并捕获异步拒绝',
  `
  const log = []
  async function execute() {
    const value = await Promise.resolve(6)
    log.push(value)
    try {
      await Promise.reject(new Error("网络失败"))
    } catch (e) {
      log.push(e.message)
    } finally {
      log.push(value + 1)
    }
    return log
  }
  globalThis.result = execute()
  log.push("调用者")
`
)

compare(
  '正则、特殊数值、稀疏数组与未声明标识符的 typeof',
  `
  const match = /([a-z]+)-(\\d+)/i.exec("SKU-100")
  const list = [undefined, , NaN, -0, Infinity]
  globalThis.result = [match[1], match[2], list, 1 in list, typeof missingName]
`
)

// 测试直接读取项目的业务脚本。网络和 DOM 都由本地对象模拟，不进行实际 HTTP 访问。
const demo = readFileSync(new URL('../../internal/echo/static/demo.js', import.meta.url), 'utf8')
compare('演示页面的 Fetch 与 XHR 按钮、异步回调和 DOM 更新', demo, (page) => {
  const elements = { '#result': {}, '#value': { value: '中文 & + 1' }, '#get': {}, '#post': {} }
  const log = []
  page.document = {
    querySelector(selector) {
      assert.equal(this, page.document)
      return elements[selector]
    }
  }
  page.fetch = async (url) => {
    log.push(['GET', url])
    return { json: async () => ({ value: ['服务器响应'] }) }
  }
  page.XMLHttpRequest = class {
    open(method, url) {
      log.push([method, url])
    }
    setRequestHeader(name, value) {
      log.push([name, value])
    }
    send(body) {
      log.push([this.responseType, body])
      this.response = { body: JSON.parse(body) }
      this.onload()
    }
  }
  return async () => {
    await elements['#get'].onclick()
    const first = elements['#result'].textContent
    elements['#value'].value = '第二次'
    elements['#post'].onclick()
    page.result = [log, first, elements['#result'].textContent]
  }
})

compare(
  '箭头函数不可构造且从词法作用域读取 this 和 arguments',
  `
  const t = () => 42
  let error
  try { new t() } catch (err) { error = err.name }
  globalThis.result = [t.name, t.length, Object.hasOwn(t,'prototype'), error]
`
)

compare(
  '读取未初始化的块作用域变量应抛出异常',
  `
  try { globalThis.result = before } catch (err) { globalThis.result = err.name }
  let before = 1
`
)

compare(
  '没有 await 的异步函数保持 Promise 回调顺序',
  `
  const order = []
  async function f(){ order.push(1); return 2 }
  f().then(v => order.push(v))
  Promise.resolve().then(() => order.push(3))
  globalThis.result = Promise.resolve().then(() => order.slice())
`
)

compare(
  '异步生成器、for await 和私有字段',
  `
  class C { #base = 5; async *items(){ yield this.#base; yield this.#base + 1 } }
  globalThis.result = (async () => {
    const list = []
    for await (const item of new C().items()) list.push(item)
    return list
  })()
`
)

compare(
  '非严格脚本的 with 保留接收者、原型查找和 unscopables',
  `
  var local = 12
  const data = Object.create({ read(){ return this.n } })
  data.n=7
  data.local=0
  data[Symbol.unscopables]={local:true}
  with (data) { n++; globalThis.result=[read(),local] }
`
)

compare(
  '带括号的可选方法调用保留接收者，链结束后仍计算外层实参',
  `
    const obj={n:3, read(x){return this.n+x}}
    let calls=0
    let error
    try { (null?.read)(++calls) } catch(e){ error=e.name }
    globalThis.result=[(obj?.read)(2),(obj?.read)?.(3),(null?.read)?.(++calls),calls,error]
  `
)

compare(
  'for 语句首次判断条件时就和 let 初始化闭包分离',
  `
    let initial,check,body,update
    for(let i=0, start=initial=()=>i; (check=()=>i, ++i<2); update=()=>i) body=()=>i
    globalThis.result=[initial(),check(),body(),update()]
  `
)

compare(
  '业务代码覆盖数组迭代器后仍可初始化全局 const 和默认派生构造器',
  `
    const saved = Array.prototype[Symbol.iterator]
    Array.prototype[Symbol.iterator]=function(){throw Error('不应使用数组迭代器')}
    class Parent{constructor(x){this.x=x}}
    class Child extends Parent{}
    const value = new Child(5)
    globalThis.result=value.x
  `
)
