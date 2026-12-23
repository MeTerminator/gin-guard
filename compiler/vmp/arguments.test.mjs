import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { compile } from './index.mjs'

// 既测直接编译的脚本，也把同一段逻辑留到运行时通过 eval 编译。
// 每次使用新的上下文，避免改写参数属性或全局函数后影响下一个用例。
const dynamic = compile('eval(input)')
function compare(name, source) {
  test(name, () => {
    function run(code) {
      const page = { input: source }
      runInNewContext(code, page, { timeout: 3000 })
      return structuredClone(page.result)
    }
    const expected = run(source)
    assert.deepEqual(run(compile(source, { nativeSyntax: true })), expected)
    assert.deepEqual(run(dynamic), expected)
  })
}

compare(
  '非严格模式形参的双向映射，包括首次读取 arguments 前的改写和重名参数',
  `
  function sample(x, x, z) {
    x++
    const args = arguments
    const first = [...args]
    args[0] = 10
    z = 9
    return [first, x, args[1], args[2], args.length]
  }
  globalThis.result = [sample(1,2,3), sample(1), sample(1,2,3,4)]
`
)

compare(
  '删除或设置访问器解绑后，重新定义同一索引不会恢复映射',
  `
  function change(a,b){
    const args = arguments
    delete args[0]
    args[0] = 7
    let writes = []
    Object.defineProperty(args, '1', {get(){return 9}, set(v){writes.push(v)}})
    const before = [a,b]
    args[1] = 6
    a = 3
    b = 4
    return [before, a, b, args[0], args[1], writes]
  }
  globalThis.result = change(1,2)
`
)

compare(
  '只读描述符捕获新值，失败的重定义和删除仍保留映射',
  `
  function change(a,b,c){
    const args = arguments
    Object.defineProperty(args, 0, {value:7, writable:false})
    Object.defineProperty(args, 0, {value:9})
    Object.defineProperty(args, 1, {configurable:false})
    const deleted = delete args[1]
    const changed = Reflect.defineProperty(args, 1, {get(){return 99}})
    b = 6
    const copied = Object.create(args)
    copied[2] = 8
    const before = [a, b, c, args[0], args[1], args[2], copied[2]]
    Object.freeze(args)
    a = b = c = 12
    return [before, deleted, changed, [...args], a,b,c]
  }
  globalThis.result = change(1,2,3)
`
)

compare(
  '映射在返回后仍然有效，重新赋值 arguments 不改变已保存对象',
  `
  function pair(n) {
    const saved = arguments
    arguments = null
    return [saved, () => ++n, () => arguments]
  }
  const [values,next,read] = pair(4)
  values[0] = 9
  globalThis.result = [next(), values[0], read()]
`
)

compare(
  '非严格简单参数的 callee 可重定义和删除，严格函数及非简单参数仍禁止访问',
  `
  function inspect(a) {
    const args = arguments
    const desc = Object.getOwnPropertyDescriptor(args,'callee')
    args.callee = 'ok'
    return [
      desc.value === inspect, desc.writable, desc.enumerable, desc.configurable,
      args.callee, Object.keys(args), Object.prototype.toString.call(args),
      delete args.callee, 'callee' in args
    ]
  }
  function strict(a) { 'use strict'; return arguments.callee }
  function defaults(a=1) { return arguments.callee }
  const result = inspect(3)
  for (const call of [strict,defaults]) {
    try { call() } catch (e) { result.push(e.name) }
  }
  globalThis.result = result
`
)

compare(
  '非简单参数的默认表达式改写 arguments 不改变其余形参和 rest 的输入',
  `
  function read(a = (arguments[1]=9, arguments[2]=8, 1), {n}, ...tail) {
    return [a,n,tail,arguments[1],arguments[2]]
  }
  function named(arguments) {return (()=>arguments)()}
  globalThis.result = [read(undefined,{n:3},4,5), named(7)]
`
)
