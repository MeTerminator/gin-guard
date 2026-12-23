import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { compile } from './index.mjs'

// 动态源码到运行时才传入，避免 Node 端的 Babel 事先消除解构。每次隔离全局对象，
// 同一份测试数据在原生 JS 和字节码中分别执行，对比结果、异常及可观察的副作用。
const source = 'globalThis.result = eval(input)'
const compiled = compile(source)
function compare(name, input) {
  test(name, async () => {
    async function execute(code) {
      const page = { input }
      runInNewContext(code, page, { timeout: 3000 })
      return structuredClone(await page.result)
    }
    assert.deepEqual(await execute(compiled), await execute(source))
  })
}

compare(
  '嵌套的声明、默认值、稀疏位置与剩余模式',
  `
  const { box: [first, , { quantity = first + 1 }, ...tail], ...other } =
    { box: [2, 4, {}, 6, 7], title: '示例' }
  const [zero = 1, empty = 2, nope = true] = [0, null, false]
  let [head, ...[second, third]] = new Set([3, 5, 8])
  var {size, ...metadata} = {size: 2, unit: '件'}
  ;[first, quantity, tail, other, zero, empty, nope, head, second, third, size, metadata]
`
)

compare(
  '对象剩余模式只复制未提取的自有可枚举属性，包括 Symbol 和 __proto__',
  `
  const selected = Symbol('选择'), retained = Symbol('保留')
  const log = []
  const key = { [Symbol.toPrimitive]() { log.push('键'); return selected } }
  const data = {
    __proto__: { inherited: 3 },
    get [selected]() { log.push('读取'); return 4 },
    [retained]: 5,
    ['__proto__']: 6,
    x: 7
  }
  Object.defineProperty(data, 'hidden', { value: 8 })
  const { [key]: number, ...rest } = data
  ;[log, number, rest[retained], Object.keys(rest), rest.__proto__, rest.inherited, rest.hidden]
`
)

compare(
  '赋值目标、键、getter 和默认表达式保持顺序，表达式返回原对象',
  `
  const log = [], out = {}
  const mark = k => {log.push(k); return k}
  const data = {get x(){mark('读取'); return undefined}, y: 3}
  const result = ({ [mark('x')]: out[mark('a')] = mark('默认'), ...out[mark('b')] } = data)
  ;[result === data, log, out]
`
)

compare(
  '数组空位忽略 value，提前结束只关闭一次迭代器',
  `
  const log = [], target = []
  const iterable = {
    [Symbol.iterator]() { return this },
    next() {
      log.push('next')
      return { get value() { log.push('value'); return 3 } }
    },
    return() { log.push('return'); return {} }
  }
  ;[, target[log.push('下标')]] = iterable
  const [] = iterable
  ;[log, target]
`
)

compare(
  '迭代器错误和解构错误有不同的关闭规则，保留先抛出的错误',
  `
  const log = []
  function broken() { throw Error('默认值') }
  for (const mode of ['next', '读取', '默认值', '正常']) {
    const iterable = {
      [Symbol.iterator]() { return this },
      next() {
        if (mode === 'next') throw Error('next')
        return { get value() {
          if (mode === '读取') throw Error('读取')
          return mode === '正常' ? 1 : undefined
        } }
      },
      return() { log.push('关闭'); throw Error('return') }
    }
    try { const [item = broken()] = iterable }
    catch (e) { log.push(e.message) }
  }
  log
`
)

compare(
  '形参默认值可以访问前面的参数，函数体中的同名 var 不会影响默认值闭包',
  `
  function pick({x, y=x+1}, [n=y], fn=()=>x, ...tail) {
    var x = 10
    return [x, y, n, fn(), tail]
  }
  function show(a, {n}) { a++; return [arguments[0], a, n] }
  function rest(...[a,b]) {return a+b}
  ;[pick.length, pick({x:3}, [], undefined, 7, 8), show(1, {n:3}), rest(2,3)]
`
)

compare(
  'Function 构造的形参、箭头函数和 catch 中的解构',
  `
  const quote = new Function('{units, rate=2}', '[fee=0]=[]', 'return units*rate+fee')
  const rows = [{units:2}, {units:5,rate:4}].map(({units,rate})=>quote({units,rate}))
  try { throw { type:'订单', payload:[3], note:'测试' } }
  catch ({ type, payload:[n, price=n+1], ...rest }) { [quote.length, rows, type, price, rest] }
`
)

compare(
  'for-in、for-of、普通 for 和迭代赋值有各自的作用域',
  `
  const out=[], callbacks=[]
  for (const [key, { n=0 }] of [['a',{n:2}],['b',{}]]) callbacks.push(()=>[key,n])
  for (let [first,second] in {ab:1,cd:2}) out.push(first+second)
  for (let [i, limit]=[0,2]; i<limit; i++) callbacks.push(()=>i)
  let last
  for ({ n:last } of [{n:1},{n:5}]) out.push(last)
  for (var [keep] of [[3],[6]]) out.push(keep)
  ;[out,callbacks.map(f=>f()),typeof key,keep,last]
`
)

compare(
  '解构声明、参数和循环头暂时性死区及无效右值',
  `
  const a=3, b=4, errors=[]
  for (const run of [
    ()=>{const [a=a]=[]},
    ()=>{let {a=b,b}= {}},
    ()=>{for (let [a] of [[a]]) {}},
    ()=>{const {n}={n:1}; [n]=[3]},
    ()=>{const {}=null},
    ()=>{const []={length:0}},
    ()=>{try {throw {}} catch({x=x}) {}},
    ()=>(({n=v},v=1)=>n)({})
  ]) {
    try { run() } catch (e) {errors.push(e.name)}
  }
  errors
`
)

compare(
  '解构求值可跨越 yield 与 await 挂起',
  `
  (async function(){
    function* steps() {
      const [x=yield 1] = []
      return x
    }
    const it = steps()
    const { [await Promise.resolve('x')]: amount=await Promise.resolve(7) } = {}
    return [it.next(),it.next(9),amount]
  })()
`
)

compare(
  'for await 每轮建立独立绑定，解构失败时关闭异步迭代器',
  `
  (async function(){
    const out=[], callbacks=[]
    async function* rows() {
      try { yield ['a', {n:1}]; yield ['b', {}]; yield null }
      finally { await Promise.resolve(); out.push('关闭') }
    }
    try {
      for await (const [key,{n=2}] of rows()) callbacks.push(()=>[key,n])
    } catch (err) {out.push(err.name)}
    return [callbacks.map(fn=>fn()),out]
  })()
`
)

compare(
  '非严格模式下简单 catch 与解构 catch 的重复声明规则',
  `
  const out=[]
  try {throw 2} catch (e) {eval('var e=3'); out.push(e)}
  try {throw {e:4}} catch ({e}) {
    try {eval('var e=5')} catch (error) {out.push(error.name)}
    out.push(e)
  }
  out
`
)

compare(
  '类构造函数的解构参数和私有字段赋值',
  `
  class Item {
    #count
    constructor({ count }, [extra=0] = []) {
      ({ count: this.#count } = {count:count+extra})
    }
    quote({rate=3,total=rate*this.#count}) {return total}
  }
  const row = new Item({count:2},[3])
  const [read=()=>1, Box=class {}] = []
  ;[Item.length, row.quote({}), read.name, Box.name]
`
)
