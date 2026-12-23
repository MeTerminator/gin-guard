import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { compile, compileImage } from './index.mjs'

const url = (s) => 'data:text/javascript;base64,' + Buffer.from(s).toString('base64')
const page = () => createContext({}, { codeGeneration: { strings: false, wasm: false } })
const run = (src, ctx) => runInContext(src, ctx, { timeout: 3000 })

test('十种层数都解释指令并保留循环、跳转与闭包', () => {
  const source = 'const plus = n => n+1; let i=0; while (i<10) i=plus(i); globalThis.result=i'
  for (let depth = 1; depth <= 10; depth++) {
    const { image } = compileImage(source, { depth })
    assert.equal(image.layers.length, depth - 1)
    assert.ok(image.blocks.length > 1)
    const known = new Set(Object.values(image.ops))
    for (const block of image.blocks) {
      for (const word of block) {
        assert.equal(word, word >>> 0)
        assert.ok(known.has(word & 255))
      }
    }
    const ctx = page()
    run(compile(source, { depth }), ctx)
    assert.equal(ctx.result, 10)
  }
})

test('改写 WeakMap 的方法不会使深层 VM 译码递归', () => {
  const ctx = page()
  run(
    compile(
      `
    WeakMap.prototype.set = function () { throw Error('不应触发') };
    function count(n) { return n ? 1 + count(n - 1) : 0 }
    globalThis.result = count(5) + count(7)
  `,
      { depth: 10 }
    ),
    ctx
  )
  assert.equal(ctx.result, 12)
})

test('新一轮为每层分配无重复的随机指令号', () => {
  const source = 'globalThis.result = 10 + 32'
  const a = compileImage(source).image
  const b = compileImage(source).image
  const tables = (image) => [image.ops, ...image.layers.map((layer) => layer.ops)]
  for (const [i, table] of tables(a).entries()) {
    const values = Object.values(table)
    assert.equal(values.length, new Set(values).size)
    assert.ok(values.every((v) => Number.isInteger(v) && v >= 0 && v < 256))
    assert.notDeepEqual(table, tables(b)[i])
  }
  assert.notDeepEqual(a.blocks, b.blocks)
})

test('外层取指机确实参与执行，故障不会跳回原始 JS', async () => {
  const { execute } = await import('./runtime.mjs')
  const { image } = compileImage('throw Error("业务代码不应运行")')
  const outer = image.layers.at(-1)
  const used = new Set(Object.values(outer.ops))
  outer.code[0] = Array.from({ length: 256 }, (_, i) => i).find((v) => !used.has(v))
  assert.throws(() => execute(image, {}, {}), /取指机指令无效/)
})

test('两个独立编译的普通脚本共享 var、词法绑定、函数和可变全局值', () => {
  const ctx = page()
  run(compile('var App={x:1}; let delta=4; function add(n){ App.x+=delta+n; return App.x }'), ctx)
  run(compile('delta++; globalThis.result=add(1)'), ctx)
  assert.equal(ctx.result, 7)
  assert.equal(ctx.App.x, 7)
  assert.equal(ctx.delta, undefined)
  assert.equal(ctx.add(0), 12)
})

test('独立编译的模块支持实时绑定、转导、动态 import 和顶层 await', async () => {
  const dep = url(compile('export let n=1;export function inc(){n++}'))
  const mod = await import(
    url(
      compile(`
    import {n} from "${dep}"
    export {inc} from "${dep}"
    export const read = () => n
    export const origin = import.meta.url.slice(0,5)
    export const initial = (await import("${dep}")).n
    export default n
  `)
    )
  )
  assert.equal(mod.origin, 'data:')
  assert.equal(mod.initial, 1)
  mod.inc()
  assert.equal(mod.read(), 2)
  assert.equal(mod.default, 1)
})

test('严格模式错误与不支持的语法必须明确报告', () => {
  assert.throws(() => compile('let a = ;'), SyntaxError)
  // 禁止动态字符串的宿主应拒绝执行，即使脚本能通过编译。
  assert.throws(() => run(compile('eval("1")'), page()), /Code generation/)
  assert.throws(() => run(compile('new Function("return 1")'), page()), /Code generation/)
  assert.throws(() => compile('"use strict"; with (obj) {x=1}'), SyntaxError)
  for (const depth of [-1, 0, 1.5, 11, NaN]) assert.throws(() => compile('1', { depth }), RangeError)
  assert.throws(() => run(compile('"use strict"; undeclared=2'), page()), /undeclared/)
})

test('匿名默认类和函数保留原生模块名称', async () => {
  for (const value of ['class {}', 'function(){}', 'async () => 1']) {
    const actual = await import(url(compile('export default ' + value)))
    assert.equal(actual.default.name, 'default')
  }
})

test('跨脚本读取同一对象时保留全局常量的只读绑定', () => {
  const ctx = page()
  run(compile('const shared={ n:3 };'), ctx)
  run(compile('shared.n++; globalThis.result=shared.n'), ctx)
  assert.equal(ctx.result, 4)
  assert.throws(() => run(compile('shared = { n:2 }'), ctx), /constant variable/)
  assert.throws(() => run('shared = 0', ctx), /constant variable/)
})

test('随机范围含两端，指定层数可复现，十层的每一层都参与译码', async () => {
  const { resolveDepth } = await import('./depth.mjs')
  const { execute } = await import('./runtime.mjs')
  for (let n = 0; n < 100; n++) {
    const depth = resolveDepth('random')
    assert.ok(depth >= 5 && depth <= 10)
  }
  assert.equal(resolveDepth('10'), 10)
  for (let i = 0; i < 9; i++) {
    const { image } = compileImage('throw Error("不能执行损坏的程序")', { depth: 10 })
    const layer = image.layers[i]
    layer.code[0] = Array.from({ length: 256 }, (_, n) => n).find(
      (n) => !Object.values(layer.ops).includes(n)
    )
    assert.throws(() => execute(image, {}, {}), /取指机指令无效/)
  }
  const context = createContext({})
  run(
    compile('let sum=0;for(let i=0;i<1000;i++)sum+=i;globalThis.result=eval("sum+1")', { depth: 10 }),
    context
  )
  assert.equal(context.result, 499501)
})
