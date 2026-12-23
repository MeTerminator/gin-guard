import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 只运行本文件内的固定测试数据。每次新建上下文，隔离全局变量、原型和副作用。
// 字符串代码生成保持可用，以浏览器同类环境下的原生 JS 语义为对照。
function evaluate(source, label, config) {
  const page = createContext({ config: structuredClone(config) })
  runInContext('globalThis.window = globalThis', page)
  runInContext(source, page, { filename: label + '.js', timeout: 3000 })
  assert.ok(Object.hasOwn(page, 'result'), label + ' 没有写入 globalThis.result')
  return structuredClone(page.result)
}

function compare(name, source, config) {
  test(name, () => {
    const expected = evaluate(source, '原脚本', config)
    const actual = evaluate(compile(source, { depth: 3 }), '编译产物', config)
    assert.deepEqual(actual, expected)
  })
}

compare(
  '直接 eval 读取局部变量并写回调用者，最后一个表达式决定返回值',
  `
  function subtotal(unit, count) {
    let amount = unit * count
    const result = eval('amount -= 5; amount * 2')
    return [result, amount]
  }
  globalThis.result = [subtotal(12, 3), subtotal(8, 5)]
`
)

compare(
  '运行时拼接的表达式可以访问当前对象、形参和 arguments',
  `
  const shop = {
    rate: 3,
    quote(price) {
      const formula = 'this.' + config.field + ' * price + arguments[1]'
      return eval(formula)
    }
  }
  globalThis.result = shop.quote(10, 2)
`,
  { field: 'rate' }
)

compare(
  '非严格直接 eval 的 var 进入函数作用域，let 只在本次求值中可见',
  `
  function quote(amount) {
    const value = eval('var net = amount - 2; let tax = 1; net + tax')
    return [value, net, typeof tax, eval('net + 3')]
  }
  globalThis.result = [quote(15), typeof net]
`
)

compare(
  '严格调用者的直接 eval 仍能修改已有局部变量，新增声明不会泄漏',
  `
  function sum() {
    'use strict'
    let price = 4
    const value = eval('var rate = 3; price *= rate; price')
    return [value, price, typeof rate]
  }
  globalThis.result = sum()
`
)

compare(
  '动态脚本的严格模式指令只影响本次 eval',
  `
  function calculate(amount) {
    const result = eval(config)
    return [result, typeof fee, amount]
  }
  globalThis.result = calculate(10)
`,
  '"use strict"; var fee = 2; amount += fee'
)

compare(
  '间接 eval 和 window.eval 访问全局作用域，直接 eval 访问局部作用域',
  `
  globalThis.rate = 2
  function price() {
    const rate = 5
    const indirect = eval
    return [eval('rate'), (0, eval)('rate'), indirect('rate'), window.eval('rate')]
  }
  globalThis.result = price()
`
)

compare(
  '名为 eval 的普通参数仍按业务回调执行',
  `
  function format(eval, amount) {
    return eval('合计', amount)
  }
  globalThis.result = format((label, amount) => label + amount, 12)
`
)

compare(
  'eval 原样返回非字符串值，附加参数的副作用仍执行',
  `
  const row = { total: 10 }
  let calls = 0
  const before = eval(row, calls++)
  globalThis.result = [before === row, calls, eval(), eval(''), eval(null), eval(0)]
`
)

compare(
  '无效语法与业务异常在求值时抛出，可以由业务 catch 捕获',
  `
  const events = []
  for (const text of config) {
    try { events.push(eval(text)) }
    catch (error) { events.push(error.name) }
    finally { events.push('结束') }
  }
  globalThis.result = events
`,
  ['const = 1', 'throw new TypeError("数量错误")', '3 + 4']
)

compare(
  '嵌套 eval 和返回的回调共享外层函数变量',
  `
  function counter(count) {
    const step = eval(config)
    return () => [step(), count]
  }
  const a = counter(3), b = counter(10)
  globalThis.result = [a(), b(), a()]
`,
  '() => eval("count += 2")'
)

compare(
  'Function 和 new Function 从运行时数据构造函数，使用全局作用域和真实调用接收者',
  `
  globalThis.rate = 3
  function build() {
    const rate = 20
    const multiply = Function('units', 'return units * ' + config)
    const add = new Function('x', 'y', 'return this.base + x + y')
    return [multiply(4), add.call({ base: 2 }, 3, 5), multiply.length, add.length]
  }
  globalThis.result = build()
`,
  'rate'
)

compare(
  '动态构造器支持 new、原型方法和内部表达式求值',
  `
  const Line = new Function('price', 'this.price = price')
  Line.prototype.quote = Function('count', 'return eval("this.price * count")')
  const row = new Line(7)
  globalThis.result = [row instanceof Line, row.quote(4)]
`
)

compare(
  '块内同名变量、只读约束和重复声明错误',
  `
  function check(n) {
    const tax = 2
    let values = []
    { let n = 3; values.push(eval('n += 2'), n) }
    for (const src of ['tax++', 'var tax=3', 'const a=4; a=0', 'a; let a']) {
      try { eval(src) } catch(err) { values.push(err.name) }
    }
    return [n,tax,values]
  }
  globalThis.result = check(10)
`
)

compare(
  '循环内每个闭包持有本轮变量，枚举变量不泄漏到函数体',
  `
  function check(){
    const items=[]
    for(let i=0;i<3;i++) items.push(eval('()=>i'))
    const values=eval('let out=[]; for(const k in {x:1,y:2})out.push(k);for(const x of [1,3])out.push(x);out')
    return [items.map(f=>f()),values,typeof i,typeof x]
  }
  globalThis.result=check()
`
)

compare(
  '表达式完成值、构造上下文、可选链与默认参数',
  `
  function Box(){this.nameAtCall=eval('new.target.name')}
  const price = Function('n=2','...items','return n + items.length')
  globalThis.result = [
    new Box().nameAtCall, price(undefined,2,3),
    eval('1; if (false) 3'), eval('try {3} finally {4}'),
    eval('const data = {}; data.product?.name ?? "缺省"')
  ]
`
)

compare(
  '数组、实参与对象展开保持求值次序、稀疏位置和 Symbol 键',
  `
  const top = Function('...values','return Math.max(...values)')
  const row = eval('let list=[3,1]; [...list, list.push(2), , ...list]')
  const key = Symbol('字段')
  const src = { [key]: 4, get price(){ return 3 } }
  const copy = eval('({ ...src, ...null, active: true })')
  globalThis.result = [top(1,7,3),row,copy[key],copy.price,copy.active]
`
)

compare(
  '逻辑赋值只读一次左值，短路时不触发写入',
  `
  const log=[]
  const data = {
    get n(){log.push('读');return 0},
    set n(v){log.push('写'+v)}
  }
  const index=()=>{log.push('索引');return 'n'}
  const rhs=()=>{log.push('求值');return 7}
  const value=eval('[data[index()] ||= rhs(), data.n &&= rhs(), data.n ??= rhs()]')
  globalThis.result=[value,log]
`
)

compare(
  '异常后的空 catch 与同一 switch 内的跨分支词法变量',
  `
  globalThis.result=[
    eval('try { 1; throw 0 } catch {}'),
    eval('switch(1){case 1: let a=3; case 2: a}'),
    eval('let x=3; {let x=5; function read(){return x}; read()}'),
    eval('"use strict"; {const x=5;function read(){return x}} typeof read')
  ]
`
)

compare(
  '可选链删除、eval 新建变量和调用者原有变量的删除规则',
  `
  function check(){
    var keep=7
    return [eval('var temp=1;delete temp'),typeof temp,eval('var keep=9;delete keep'),keep]
  }
  globalThis.result=[
    check(),eval('var additional=1; delete additional'),
    eval('let item={p:1}; [delete item?.p, item.p, delete (null)?.p]')
  ]
`
)

test('动态求值和函数构造都经过编译器，无法处理的语法不会回退执行原文', () => {
  const actual = evaluate(
    compile(`
    globalThis.result=[]
    for (const generate of [
      ()=>eval('class Invalid { field = this.#missing }'),
      ()=>Function('return class Invalid { constructor(){} constructor(){} }'),
      ()=>eval('x;'.repeat(131073)),
      ()=>eval(' '.repeat(32*1024*1024+1))
    ]) {
      try { generate(); result.push('unexpected') }
      catch (e) {result.push(e.name)}
    }
  `),
    '动态编译边界'
  )
  assert.deepEqual(actual, ['SyntaxError', 'SyntaxError', 'RangeError', 'RangeError'])
})

compare(
  '大型动态文本按令牌数量控制开销，空块保留语法检查和完成值',
  `
  globalThis.result = [
    eval("'"+'x'.repeat(300000)+"'").length,
    eval('{};'.repeat(100000)) === undefined,
    eval("/*" + 'x'.repeat(300000) + "*/ 40 + 2")
  ]
  try { eval('{};'.repeat(100000) + '}') } catch(e) { result.push(e.name) }
`
)

test('模块内直接求值继承严格模式，间接求值和 Function 不读模块局部变量', async () => {
  const code = compile(
    `
    const onlyInThisModule=21
    export const value=[
      eval('var temp=3; onlyInThisModule*2'),typeof temp,
      (0,eval)('typeof onlyInThisModule'), Function('return typeof onlyInThisModule')()
    ]
  `,
    { module: true }
  )
  const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  assert.deepEqual(mod.value, [42, 'undefined', 'undefined', 'undefined'])
})

compare(
  '动态构造器的显示名不会遮蔽全局变量，顶层箭头继承 new.target 语法限制',
  `
  globalThis.anonymous=9
  const generated=new Function("return anonymous")
  let syntax
  try { (()=>eval("new.target"))() } catch(e){syntax=e.name}
  const obj=eval('({ get name(){return 1},set name(n){} })')
  const desc=Object.getOwnPropertyDescriptor(obj,'name')
  globalThis.result=[generated.name,generated(),syntax,desc.get.name,desc.set.name]
`
)

compare(
  '具名生成器的内部名称只读，非严格赋值忽略，严格赋值报错',
  `
  const g=eval('(function* inner(){inner=1;yield typeof inner})')
  const h=eval('(function* inner(){"use strict";try{inner=1}catch(e){yield e.name}})')
  globalThis.result=[g().next().value,h().next().value]
`
)
