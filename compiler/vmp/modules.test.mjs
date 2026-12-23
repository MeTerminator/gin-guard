import assert from 'node:assert/strict'
import { test } from 'node:test'
import { splitModule } from './modules.mjs'

// 用内存中的本地模块验证链接，不启动站点，也不依赖外部网络。
const dataURL = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
function load({ prelude, body, suffix }) {
  return import(dataURL(prelude + body + suffix))
}

test('普通脚本、动态导入、注释内的关键字都不触发静态桥接', () => {
  const source = '// export const x = 1\nvar s = "import"; const f = () => import("./other.js")'
  assert.deepEqual(splitModule(source), {
    module: false,
    body: source,
    prelude: '',
    suffix: '',
    imports: [],
    exports: []
  })
  assert.throws(() => splitModule('export {missing}'), SyntaxError)
})

test('转导、只读导入和别名保留原生模块的动态绑定', async () => {
  const dep = dataURL('export let x = 2; export const inc = () => ++x; export default 3')
  const parts = splitModule(`
    export {read as alias}
    import initial, {x as read} from "${dep}"
    export {inc} from "${dep}"
    export * as ns from "${dep}"
    export const sum = () => initial + read
  `)
  assert.deepEqual(parts.imports, ['initial', 'read'])
  assert.deepEqual(parts.exports, ['sum'])
  const mod = await load(parts)
  assert.equal(mod.sum(), 5)
  mod.inc()
  assert.equal(mod.ns.x, 3)
  assert.equal(mod.alias, 3)
  assert.equal(mod.sum(), 6)
})

test('默认表达式只求值一次，解构与本地导出别名依然同步更新', async () => {
  const parts = splitModule(`
    let _vmp_default = 9
    export let {obj: [a, , b = 3], ...rest} = {obj:[1, 2], extra:4}, c = 5
    export default (_vmp_default, a)
    export { a as "计数-值" }
    export function inc() { a++ }
    export class Box {}
  `)
  assert.deepEqual(parts.exports, ['a', 'b', 'rest', 'c', '_vmp_default_', 'inc', 'Box'])
  const mod = await load(parts)
  assert.deepEqual([mod.a, mod.b, mod.rest, mod.c], [1, 3, { extra: 4 }, 5])
  mod.inc()
  assert.equal(mod.default, 1)
  assert.equal(mod['计数-值'], 2)
})

test('命名和匿名的函数、类都保留默认导出的原名', async () => {
  for (const source of ['function () {}', 'async () => 1', 'class {}', '(function () {})']) {
    const mod = await load(splitModule('export default ' + source))
    assert.equal(mod.default.name, 'default')
  }
  const mod = await load(splitModule('export default class Named {}\nexport {Named as other}'))
  assert.equal(mod.default, mod.other)
  assert.equal(mod.default.name, 'Named')
})

test('移走的声明仍能隔开语句，保留顶层 await、import.meta 和属性', async () => {
  const parts = splitModule(`
    const foo = 1
    export {foo}
    (() => {})()
    export const name = await Promise.resolve(import.meta.url)
  `)
  assert.equal(parts.module, true)
  const mod = await load(parts)
  assert.equal(mod.foo, 1)
  assert.match(mod.name, /^data:/)
  const json = splitModule('import value from "./a.json" with {type: "json"}; export default value')
  assert.match(json.prelude, /with \{type: "json"\}/)
})
