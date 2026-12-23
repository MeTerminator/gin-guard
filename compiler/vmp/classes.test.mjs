import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { compile } from './index.mjs'

// 待执行的业务文本仅在运行时传入。原生和 VM 各用一份上下文，比较值、异常和操作次序。
async function run(source, body, compiled) {
  const page = createContext({ body })
  runInContext(compiled ? compile(source) : source, page, { timeout: 3000 })
  return structuredClone(await page.result)
}

function compare(name, body, source = 'globalThis.result = eval(body)') {
  test(name, { timeout: 10000 }, async () => {
    const expected = await run(source, body, false)
    const actual = await run(source, body, true)
    assert.deepEqual(actual, expected)
  })
}

compare(
  '动态类继承、私有方法、私有访问器、静态字段和静态块',
  `
  const log=[]
  class Base {
    static #count=0
    static { this.first=++this.#count; log.push('静态') }
    constructor(n){ this.n=n; log.push('父构造') }
    set extra(value){ log.push('不应触发') }
    get total(){ return this.n }
    static message(){ return this.name }
  }
  class Child extends Base {
    #fee=2
    #increment(x){this.#fee+=x}
    get #cost(){ return this.#fee }
    set #cost(x){ this.#increment(x) }
    extra=(log.push('实例'),4)
    static { log.push(super.message()) }
    constructor({n},inc=5){super(n);this.#cost=inc;log.push('子构造')}
    total(){return super.total + this.#cost + this.extra}
    static has(value){return #fee in value}
  }
  const c=new Child({n:3})
  ;[log,c.total(),Child.first,Child.has(c),Child.has({}),c instanceof Base,
    Child.name,Child.length,Object.keys(c),Object.keys(Child.prototype)]
`
)

compare(
  '重复定义类不共享私有名字，借用方法和错误的静态接收者应抛出异常',
  `
  const create=()=>class { #a=3; static #s=2; value(){return this.#a}
    static read(){return this.#s} static has(v){return #a in v} }
  const A=create(),B=create()
  class C extends A {}
  const out=[A.has(new B()),A.has(new C()),A.read()]
  for(const action of [()=>A(),()=>new A.prototype.value(),()=>C.read(),
    ()=>A.prototype.value.call(new B()),()=>A.has(1)]) {
    try{ action() }catch(e){out.push(e.name)}
  }
  out
`
)

compare(
  '构造前后的 this、父类返回新对象、派生构造器的 new.target 和 super() 调用约束',
  `
  class A { constructor(){return {type:new.target.name}} }
  class B extends A {
    #field=7
    constructor(){
      const fn=()=>this.#field
      let before
      try { fn() } catch(e){ before=e.name }
      const self=super()
      this.result=[before,self===this,this.type,fn()]
    }
  }
  const result=new B().result
  for(const C of [
    class extends A {constructor(){super();super()}},
    class extends A {constructor(){return 3}},
    class extends A {constructor(){}}
  ])try{ new C() }catch(e){result.push(e.name)}
  result
`
)

compare(
  '类方法内嵌套 eval 可访问合法的 super 和私有名字，间接 eval 无权访问',
  `
  class A { constructor(n){this.n=n} get base(){return this.n} }
  class B extends A {
    #x=4
    constructor(n){eval('super(n)')}
    calc(){return eval('() => this.#x + super.base')()}
    test(){
      const out=[]
      for(const action of [()=>eval('false && this.#missing'),()=>(0,eval)('this.#x'),
        ()=>eval('function inner(){ return super.base }')]){
        try{action()}catch(e){out.push(e.name)}
      }
      return out
    }
  }
  const b=new B(8)
  ;[b.calc(),b.test()]
`
)

compare(
  '计算属性键只计算一次，静态块、实例字段和类内部的只读名称按规范初始化',
  `
  const log=[], token=Symbol('read')
  const key=x=>(log.push(x),x)
  let Box=class Local {
    [key('a')]=log.push('a-init')
    static [key('b')]=log.push('b-init');
    [token](){return Local.name}
    static {log.push('static')}
    fn=()=>this.a
    replace(){Local=1}
  }
  const a=new Box(),b=new Box()
  try{a.replace()}catch(e){log.push(e.name)}
  ;[log,a[token](),a.fn.name,b.fn(),a[token].name,typeof Local]
`
)

compare(
  '动态 Function 返回继承内建 Array 的类，super 方法可用于箭头函数',
  `
  return class Numbers extends Array {
    sum(){const add=()=>super.reduce((a,b)=>a+b,0);return add()}
    static get [Symbol.species](){return Array}
  }
`,
  `
  const Numbers = new Function(body)()
  const list=new Numbers(2,3,4)
  globalThis.result=[list.sum(),list.length,list instanceof Array,list.map(n=>n+1) instanceof Numbers]
`
)

compare(
  '动态异步生成器作为类方法，解构参数、私有字段、异步委托和 finally 共同工作',
  `
  (async()=>{
    const events=[]
    class Rows {
      #base=4
      async *stream({values}){
        try { for await(const [x,y=1] of values)yield this.#base+x+y; yield* [Promise.resolve(9)] }
        finally { events.push('closed') }
      }
    }
    for await (const value of new Rows().stream({values:[[1],[2,3]]}))events.push(value)
    return events
  })()
`
)

compare(
  '对象方法的 super 保留接收者，计算键的 getter 和 setter 可以成对定义',
  `
  const base={get n(){return this.x},set n(v){this.x=v}}
  const obj={__proto__:base,x:2,get ['v'](){return super.n},set ['v'](v){super.n=v}}
  const before=obj.v
  obj.v=9
  ;[before,obj.x,obj.v]
`
)

compare(
  '标签模板按调用点复用冻结的 cooked 与 raw 数组，保留接收者',
  `
  let last
  const tag={id:4,read(parts,n){
    const value=[this.id,parts===last,Object.isFrozen(parts),Object.isFrozen(parts.raw),parts[0],parts.raw[0],n]
    last=parts
    return value
  }}
  const read=n=>tag.read\`a\\\\n\${n}\`
  ;[read(1),read(2)]
`
)

compare(
  '静态类方法中的直接 eval 保留父类 getter、原私有名和形参的绑定',
  'super.amount + this.#fee + count',
  `
  class Base {get amount(){return 12}}
  class Bill extends Base {
    #fee=5
    total({units:count=2}) {return eval(body)}
  }
  globalThis.result=new Bill().total({})
`
)

compare(
  'super 的计算属性先检查 this，类初始化器的 eval 不能读取 arguments',
  `
  const log=[]
  class Derived extends Object {
    constructor(){
      try{super[super()]}catch(e){log.push(e.name)}
      super()
    }
    field=(()=>{try{eval('arguments')}catch(e){log.push(e.name)}})()
  }
  new Derived()
  log
`
)

compare(
  '业务自定义数组迭代器只影响业务解构，VM 内部指令记录仍能正常读取',
  `
  Array.prototype[Symbol.iterator]=function*(){ yield 7; yield 8 }
  class Example {
    constructor([a,b]){this.value=a+b}
  }
  new Example([1,2]).value
`
)
