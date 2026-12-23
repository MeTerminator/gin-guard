import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { metadata, judge, browserBaseline, runFile } from './test262-case.mjs'
import { compile } from './index.mjs'

test('Test262 识别多行元数据、默认双模式和独立模块，不读取正文里的 flags', () => {
  const header = metadata(`/*---
description: |
  flags: [raw]
includes:
  - check.js
flags: [async]
negative:
  phase: runtime
  type: ReferenceError
---*/
 // flags: [module]`)
  assert.deepEqual(header.modes, ['sloppy', 'strict'])
  assert.deepEqual(header.includes, ['check.js'])
  const cr = metadata('/*---\rdescription: CR\rincludes: [nativeFunctionMatcher.js]\r---*/')
  assert.deepEqual(cr.includes, ['nativeFunctionMatcher.js'])
  assert.deepEqual(header.negative, { phase: 'runtime', type: 'ReferenceError' })
  for (const [flag, mode] of [
    ['module', 'module'],
    ['noStrict', 'sloppy'],
    ['onlyStrict', 'strict'],
    ['raw', 'raw']
  ]) {
    assert.deepEqual(metadata('/*---\nflags: [' + flag + ']\n---*/').modes, [mode])
  }
  assert.throws(() => metadata(''), /元数据/)
})

test('负例要在指定阶段抛出指定的错误，不能把其他阶段的失败算作通过', () => {
  const parse = { phase: 'parse', type: 'SyntaxError' }
  assert.equal(judge(parse, 'parse', new SyntaxError()), null)
  assert.match(judge(parse, 'runtime', new SyntaxError()), /runtime/)
  assert.match(judge(parse, 'parse', new TypeError()), /TypeError/)
  assert.match(judge(parse, 'done'), /SyntaxError/)
  // Test262Error 来自官方 sta.js，名称只存在于构造函数。
  function Test262Error() {}
  assert.equal(judge({ phase: 'runtime', type: 'Test262Error' }, 'runtime', new Test262Error()), null)
  assert.notEqual(judge(parse, 'parse', { name: 'SyntaxError' }), null)
})

test('await using 只切换有退出记录的原生对照组', () => {
  const prefix = 'language/statements/await-using/syntax/'
  assert.equal(browserBaseline(prefix + 'await-using-invalid-assignment-next-expression-for.js'), true)
  assert.equal(browserBaseline(prefix + 'other.js'), false)
  assert.equal(browserBaseline('language/statements/using/a.js'), false)
})

// 单测只用临时脚本，不依赖外部 Test262 仓库或真实浏览器。
function miniSuite(t) {
  const root = mkdtempSync(join(tmpdir(), 'guard-case-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const part of ['test', 'harness']) mkdirSync(join(root, part))
  for (const file of ['sta.js', 'assert.js']) writeFileSync(join(root, 'harness', file), '')
  return async (meta, script) => {
    const name = 'mini.js'
    writeFileSync(join(root, 'test', name), '/*---\n' + meta + '\n---*/\n' + script)
    return runFile({ root, name, timeout: 2000 })
  }
}

test('区分解析负例、跨环境异步断言和原生环境失败', async (t) => {
  const run = miniSuite(t)
  const negative = await run(
    'negative: { phase: parse, type: SyntaxError }',
    'let x;let x;$DONOTEVALUATE()'
  )
  assert.deepEqual(
    negative.map((r) => r.status),
    ['pass', 'pass']
  )
  const asyncRows = await run(
    'flags: [async, onlyStrict]',
    `
    const other=$262.createRealm()
    const error=other.evalScript('new TypeError()')
    Promise.resolve().then(()=>$DONE(error instanceof TypeError ? Error('应使用不同的原型') : undefined))
  `
  )
  assert.equal(asyncRows[0].status, 'pass')
  const baseline = await run('flags: [noStrict]', 'throw Error("断言不通过")')
  assert.equal(baseline[0].status, 'native')
  assert.equal(baseline[0].vmp, 'fail')
})

test('测试域能限制全局扩展，重复分离缓冲区时忽略实例上伪装的 detached', async (t) => {
  const run = miniSuite(t)
  const rows = await run(
    'flags: [noStrict]',
    `
    const buffer = new ArrayBuffer(3)
    Object.defineProperty(buffer, "detached", { value: true })
    $262.detachArrayBuffer(buffer)
    if (buffer.byteLength !== 0) throw Error("未分离缓冲区")
    $262.detachArrayBuffer(buffer)
    const other = $262.createRealm().global
    Object.preventExtensions(other)
    if (Object.isExtensible(other)) throw Error("全局对象仍可扩展")
    `
  )
  assert.equal(rows[0].status, 'pass', rows[0].error || rows[0].vmpError)
})

test('并发辅助线程接收广播并按顺序提交报告', async (t) => {
  const run = miniSuite(t)
  const result = await run(
    'flags: [noStrict]',
    `
    $262.agent.start("$262.agent.receiveBroadcast((buffer,id)=>{ $262.agent.report(id); $262.agent.report(buffer.byteLength); $262.agent.leaving() })")
    $262.agent.broadcast(new SharedArrayBuffer(8),7)
    for(const expected of ['7','8']){
      let value
      while((value=$262.agent.getReport())===null) $262.agent.sleep(1)
      if(value!==expected) throw new Error('报告顺序异常')
    }
  `
  )
  assert.equal(result[0].status, 'pass', result[0].error)
})

test('运行时的数组栈和内部表不受业务下标和迭代器改写影响', () => {
  const result = {}
  runInNewContext(
    compile(`
    const iterator=Object.getPrototypeOf([].values())
    const original=iterator.next
    Object.defineProperty(Array.prototype,'1',{get(){throw new Error('意外下标')},configurable:true})
    try {
      iterator.next=function(){throw new Error('意外迭代')}
      function add(a,b){return a+b}
      globalThis.total=add(3,4)
    }finally{
      iterator.next=original
      delete Array.prototype[1]
    }
  `),
    result,
    { timeout: 2000 }
  )
  assert.equal(result.total, 7)
})

test('跨脚本的严格赋值和删除区分外层 let、可删除属性与未声明名字', () => {
  const program = compile(`
    function assign(){'use strict'; outer=2; missing=3}
    let caught=false
    try{assign()}catch(error){caught=error instanceof ReferenceError}
    implicit=1
    globalThis.result=[caught,outer,delete outer,delete implicit,delete neverDefined]
  `)
  const context = {}
  runInNewContext('let outer=1;' + program, context)
  assert.deepEqual([...context.result], [true, 2, false, true, true])
})

test('类的严格性、计算属性的求值顺序和符号名称对静态及动态源码一致', () => {
  const source = `
    let strict=false
    class Sub extends (function(){arguments.callee}) {}
    try { new Sub() } catch(e) { strict=e instanceof TypeError }
    const log=[]
    const k={ [Symbol.toPrimitive](){ log.push('key');return 'n' } }
    const key=Symbol('n')
    const o={ [k]:log.push('value'),[key]:()=>1,__proto__:function(){} }
    globalThis.result=[strict,log.join(','),o[key].name,Object.getPrototypeOf(o).name]
  `
  for (const code of [compile(source), compile('eval(text)')]) {
    const context = { text: source }
    runInNewContext(code, context, { timeout: 2000 })
    assert.deepEqual([...context.result], [true, 'key,value', '[n]', ''])
  }
})

test('普通 source 导入与静态源码导入按不同语法处理', () => {
  const ordinary = compile('import source from "./ordinary.js"; export {source}', { module: true })
  const special = compile('import source /* 注释 */ from from "./fixture.wasm"; export {from}', {
    module: true
  })
  assert.ok(ordinary.startsWith('import source from "./ordinary.js"'))
  assert.ok(special.startsWith('import source /* 注释 */ from from "./fixture.wasm"'))
  assert.match(compile('import.source("./fixture.wasm")'), /import\.source\(s\)/)
})
