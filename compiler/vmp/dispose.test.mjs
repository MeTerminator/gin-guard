import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 测试只传入固定源码，不读取外部文件。对比原生和字节码执行时资源释放的顺序。
async function run(body, useVM) {
  const page = createContext({ text: '(async()=>{' + body + '})()' })
  const entry = 'globalThis.result=eval(text)'
  runInContext(useVM ? compile(entry) : entry, page, { timeout: 3000 })
  return structuredClone(await page.result)
}
function compare(name, body) {
  test(name, { timeout: 5000 }, async () => {
    const expected = await run(body, false)
    assert.deepEqual(await run(body, true), expected)
  })
}

compare(
  '块作用域的 using 保持只读，结束时逆序调用原始释放方法',
  `
  const log=[]
  const make=id=>({id,[Symbol.dispose](){log.push(this.id)}})
  {
    using a=make(1), b=make(2), empty=null
    a[Symbol.dispose]=()=>log.push('不应调用')
    try{a=b}catch(e){log.push(e.name)}
  }
  return log
`
)

compare(
  'await using 等待异步释放，支持仅有同步释放方法的资源',
  `
  const log=[]
  async function task(){
    await using a={async [Symbol.asyncDispose](){log.push(await Promise.resolve('异步'))}}
    await using b={[Symbol.dispose](){log.push('同步')}}
    return 7
  }
  log.push(await task())
  return log
`
)

compare(
  '资源初始化或释放失败时保留所有异常',
  `
  const log=[]
  const bad=x=>({[Symbol.dispose](){throw x}})
  try { using a=bad(1), b=bad(2); throw 3 }
  catch(e){ log.push(e.name,e.error,e.suppressed.error,e.suppressed.suppressed) }
  try { using c=bad(4), d={}; }
  catch(e){log.push(e.name,e.error,e.suppressed.name)}
  return log
`
)

compare(
  '循环初始化只释放一次，每轮资源在 continue 和 break 时各自释放',
  `
  const log=[]
  const make=id=>({id,[Symbol.dispose](){log.push('关'+this.id)}})
  outer:for(using main=make(0);;){
    for (using item of [make(1),make(2)]){
      log.push(item.id)
      if(item.id===1) continue
      break outer
    }
  }
  for (await using item of [make(3)]) log.push(item.id)
  return log
`
)

compare(
  '生成器提前 return 也要释放函数体内已打开的资源',
  `
  const log=[]
  function* iterator(){
    using a={[Symbol.dispose](){log.push('已释放')}}
    yield 1
    yield 2
  }
  const it=iterator()
  log.push(it.next().value)
  it.return()
  return log
`
)
