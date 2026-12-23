import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { compile, compileImage } from './index.mjs'

const sourceMode = { reflection: 'source' }
const protect = { reflection: 'off' }

function run(source, settings) {
  const context = createContext({})
  runInContext(settings ? compile(source, settings) : source, context, { timeout: 5000 })
  return structuredClone(context.result)
}

// 不用格式化后的近似结果。空白、注释、引号和换行都应与真实引擎逐字符相同。
function compare(title, source) {
  test(title, () => {
    const expected = run(source)
    for (const depth of [5, 10]) {
      assert.deepEqual(run(source, { ...sourceMode, depth }), expected)
    }
  })
}

compare(
  '源码区间保留 CRLF、代理对字符、括号、方法前缀和嵌套声明',
  `
  const emoji = '🐟'
  class Store {
    static /* 外层 */ async /* 内层 */ * items (a) { yield a }
    static // 关键字后的换行不属于方法
      get ['name'] () { return '名称' }
    set 'a b'(v) { this.a = v }
    #private () { return this }
    getPrivate() { return this.#private }
    test = () => 4
  }
  const obj = { get [emoji]() { return 3 }, * ['g'] () { yield 7 }, async fn() {}, f: function () {} }
  function outer   () {
    'mumble';
    return function /* inner */ inside (n) { return n + 1 }
  }
  const c = new Store()
  const methods = [outer, outer(), Store, Store.items, c.getPrivate(), c.test,
    Object.getOwnPropertyDescriptor(Store,'name').get,
    Object.getOwnPropertyDescriptor(Store.prototype,'a b').set,
    Object.getOwnPropertyDescriptor(obj,emoji).get, obj.g, obj.fn, obj.f,
    ((class {})), (async x => x), (function* () { yield 1 })]
  globalThis.result = methods.map(f => [String(f), f.toString(), ''+f,
    Function.prototype.toString.call(f), Function.prototype.toString.apply(f,[]),
    Reflect.apply(Function.prototype.toString,f,[]), Function.prototype.toString.bind(f)(),
    f.toString === Function.prototype.toString, Object.hasOwn(f,'toString')])
`.replaceAll('\n', '\r\n')
)

compare(
  '构造器、直接和间接 eval 继承源码模式，重建函数保留 new.target 和参数语义',
  `
  const show = Function.prototype.toString
  function C(x = new.target) { this.x = x }
  const Again = eval('(' + C + ')')
  const fromEval = (0,eval)('(function  answer (n) {/*动态*/return n+1})')
  const generated = Function('arg','return /* 说明 */ arg + 1')
  const gen = (function*(){}).constructor('yield 10')
  const asyncGen = (async function*(){}).constructor('yield 11')
  const result = [C, Again, fromEval, generated, gen, asyncGen].map(f => [show.call(f), String(f)])
  result.push(new Again().x === Again, fromEval(3), generated(5), gen().next().value)
  globalThis.result = result
`
)

compare(
  '用户声明的访问器、Symbol.toPrimitive、冻结属性和内建异常行为优先',
  `
  const render = Function.prototype.toString
  let calls = 0
  function f(){}
  Object.defineProperty(f, 'toString', {get(){ calls++; return ()=>'custom' }})
  const obj = {f}
  class D { static toString(){ return 'class' } }
  class Other { static [Symbol.toPrimitive](hint){return hint} }
  function locked(){}
  Object.defineProperty(locked, 'toString', {value:()=> 'frozen'})
  const result = [String(f), render.call(f), calls, String(D), render.call(D), ''+Other, String(locked)]
  for (const v of [null, 12, {}]) {
    try { render.call(v) } catch(e) { result.push(e.name) }
  }
  globalThis.result = result
`
)

test('保护模式不输出反射区间，开启时只保留最外层函数文本并转义 HTML 结束标记', () => {
  const source = '/* 顶层 */function f(){/* 外部 */return ()=>{ /* 内部 */ return "</script>" }}'
  const { image } = compileImage(source, sourceMode)
  assert.equal(image.sources.length, 1)
  assert.equal(image.sources[0], source.slice(source.indexOf('function')))
  const code = compile(source, sourceMode)
  assert.ok(!code.toLowerCase().includes('</script'))
  assert.equal(compileImage(source, protect).image.sources, undefined)
  assert.doesNotMatch(compile(source, protect), /顶层 \*\/|外部 \*\/|内部 \*\//)
  assert.throws(() => compile('1', { reflection: 'on' }), /VMP_REFLECTION/)
})

test('同页脚本使用 SDK 弱表，宿主原型和业务函数属性保持原样', () => {
  const context = createContext({})
  const original = runInContext(
    `globalThis[Symbol.for('gin-guard.installed')]={functionSources:new WeakMap()}
    Function.prototype.toString`,
    context
  )
  const text = 'function answer() { /* 已编译 */ return 42 }'
  runInContext(compile(text, sourceMode), context)
  runInContext(
    compile(
      `globalThis.result = [Function.prototype.toString.call(answer),answer.toString(),answer()]`,
      sourceMode
    ),
    context
  )
  assert.deepEqual(structuredClone(context.result), [text, text, 42])
  assert.equal(runInContext('Function.prototype.toString', context), original)
  assert.equal(Object.hasOwn(context.answer, 'toString'), false)
  assert.notEqual(Reflect.apply(original, context.answer, []), text)
})

test('ES 模块保留导出名称、匿名默认声明和内部方法原文', async () => {
  for (const text of [
    'function /* 注释 */ (a, b = 1) { return a+b }',
    'function named () {}',
    'class { get x() {return 1} }',
    'async function* () { yield 3 }'
  ]) {
    const code = compile('export default ' + text, { ...sourceMode, module: true })
    const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
    assert.equal(String(mod.default), text)
  }
})

// 两组行为在本机 Node 的原生对照中仍存在差异。这里直接检查规范预期，避免沿用宿主结果。
test('复合赋值和更新缓存转换后的属性键，普通赋值先计算右侧', () => {
  const src = `
    const calls = []
    const p = Symbol('p')
    const key = { [Symbol.toPrimitive](hint) { calls.push(hint); return p } }
    const base = { [p]: 1 }
    base[key] += 2
    const first = base[key]++
    base[key] &&= 6
    base[key] = (calls.push('right'), 9)
    try { null[key]++ } catch(e) { calls.push(e.name) }
    globalThis.result = [calls, first, base[p]]
  `
  for (const settings of [protect, sourceMode])
    assert.deepEqual(run(src, settings), [
      ['string', 'string', 'string', 'right', 'string', 'TypeError'],
      3,
      9
    ])
})

test('形参初始化过程中的 eval 不可用 var 覆盖隐式 arguments，箭头和函数体另行处理', () => {
  const src = `
    function check(v = eval('var arguments')) { var arguments }
    const arrow = (p = eval('var arguments = 8; arguments')) => p
    function body() { return eval("var arguments=4; arguments") }
    const result = []
    try{ check() } catch(e) { result.push(e.name) }
    result.push(arrow(), body())
    globalThis.result = result
  `
  for (const settings of [protect, sourceMode])
    assert.deepEqual(run(src, settings), ['SyntaxError', 8, 4])
})
