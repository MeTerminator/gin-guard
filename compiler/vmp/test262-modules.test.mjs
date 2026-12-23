import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as vm from 'node:vm'
import { createModuleLoader, runModule } from './test262-modules.mjs'
import { runFile } from './test262-case.mjs'

// npm test 默认没有启用 vm 模块。仅为本组测试单独开启，避免要求项目的生产进程改启动参数。
if (!vm.SourceTextModule) {
  test('独立进程验证 Test262 模块加载与错误阶段', () => {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(
      process.execPath,
      ['--experimental-vm-modules', fileURLToPath(import.meta.url)],
      {
        env,
        encoding: 'utf8',
        timeout: 15000
      }
    )
    assert.equal(result.status, 0, (result.stdout + result.stderr).slice(0, 1500))
  })
} else {
  // 用临时目录模拟测试根目录和相对依赖，普通单元测试无须安装 Test262。
  function suite(t, files, compiled = true) {
    const root = mkdtempSync(join(tmpdir(), 'guard-modules-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const [name, source] of Object.entries(files)) writeFileSync(join(root, name), source)
    return { root, file: join(root, 'main.js'), compiled, context: vm.createContext({}), timeout: 2000 }
  }

  test('静态与动态 import 共用模块，支持 JSON、文本和 import.meta.url', async (t) => {
    for (const compiled of [false, true]) {
      const job = suite(
        t,
        {
          'main.js': `
          import { value } from './dep.js'
          import data from './data.json' with { type:'json' }
          import source from './dep.js' with { type:'text' }
          const other=await import('./data.json',{with:{type:'json'}})
          const dep=await import('./dep.js')
          globalThis.result=[value,dep.value,data===other.default,data.x,source.includes('export'),import.meta.url.endsWith('/main.js')]
        `,
          'dep.js':
            'globalThis.calls=(globalThis.calls||0)+1;export const value=await Promise.resolve(calls)',
          'data.json': '{"x":7}'
        },
        compiled
      )
      await runModule(job)
      assert.deepEqual([...job.context.result], [1, 1, true, 7, true, true])
    }
  })

  test('循环转导、解构与顶层 await 保留真实的暂时性死区和实时绑定', async (t) => {
    const job = suite(t, {
      'main.js': `
        import * as ns from './mirror.js'
        const events=[]
        const probe=()=>{try{events.push(ns.y)}catch(e){events.push(e.name)}}
        probe()
        const _vmp_step=7
        export let [x,y=(probe(),x+1)]=[await Promise.resolve(_vmp_step)]
        const pending=Promise.resolve(3)
        export {pending}
        probe()
        y++
        globalThis.result=[...events,ns.y,pending===ns.pending]
      `,
      'mirror.js': "export {y,pending} from './main.js'"
    })
    await runModule(job)
    assert.deepEqual([...job.context.result], ['ReferenceError', 'ReferenceError', 8, 9, true])
  })

  test('匿名默认函数提升，动态自导入不重入，默认类自己的静态 name 不被覆盖', async (t) => {
    const job = suite(t, {
      'main.js': `
        import f from './main.js'
        import Box from './class.js'
        globalThis.result=[f().next().value,f.name,Box.name()]
        globalThis.done=import('./main.js').then(ns=>ns.default===f)
        export default function* (){yield 5}
      `,
      'class.js': "export default class { static name(){return 'box'} }"
    })
    await runModule(job)
    assert.deepEqual([...job.context.result], [5, 'default', 'box'])
    assert.equal(await job.context.done, true)
  })

  test('动态导入不能抢先执行静态遍历中尚未到达的兄弟模块', async (t) => {
    for (const compiled of [false, true]) {
      const job = suite(
        t,
        {
          'main.js': `import './a.js'; import './b.js'; await globalThis.pending`,
          'a.js': `
            globalThis.order=[]
            globalThis.pending=import('./b.js')
            globalThis.order.push('A')
          `,
          'b.js': `globalThis.order.push('B')`
        },
        compiled
      )
      await runModule(job)
      assert.deepEqual([...job.context.order], ['A', 'B'])
    }
  })

  test('普通脚本能动态导入本地依赖，异步完成由外层 $DONE 接收', async (t) => {
    const job = suite(t, { 'main.js': '', 'dep.js': 'export default 3' })
    const done = new Promise((resolve) => (job.context.$DONE = resolve))
    const { importModuleDynamically } = createModuleLoader(job)
    new vm.Script("import('./dep.js').then(ns=>$DONE(ns.default),$DONE)", {
      importModuleDynamically
    }).runInContext(job.context)
    assert.equal(await done, 3)
  })

  test('普通 JS 没有源码对象，静态和动态源码导入均失败且不运行依赖', async (t) => {
    for (const compiled of [false, true]) {
      const job = suite(
        t,
        {
          'main.js': "import source value from './dep.js'",
          'dep.js': 'globalThis.ran = true'
        },
        compiled
      )
      await assert.rejects(runModule(job), { phase: 'resolution', name: 'SyntaxError' })
      const { importModuleDynamically } = createModuleLoader(job)
      const promise = new vm.Script("import.source('./dep.js')", {
        importModuleDynamically
      }).runInContext(job.context)
      await assert.rejects(promise, vm.runInContext('SyntaxError', job.context))
      assert.equal(job.context.ran, undefined)
    }
  })

  test('独立线程用真实 Wasm 模块验证源码导入，并保存未处理的拒绝', async (t) => {
    const { root } = suite(t, {})
    for (const dir of ['test', 'harness']) mkdirSync(join(root, dir))
    for (const name of ['sta.js', 'assert.js']) writeFileSync(join(root, 'harness', name), '')
    const name = 'entry.js'
    const run = async (flag, code) => {
      const header = '/*---\nfeatures: [source-phase-imports, source-phase-imports-module-source]\n'
      writeFileSync(join(root, 'test', name), header + 'flags: [' + flag + ']\n---*/\n' + code)
      const [row] = await runFile({ root, name, timeout: 4000 })
      assert.equal(row.engine, 'node-esm')
      return row
    }
    const positive = await run(
      'module',
      `
      import source first from '<module source>'
      const second = await import.source('<module source>')
      if (first !== second || !(first instanceof $262.AbstractModuleSource))
        throw new Error('模块身份或原型不正确')
      if (WebAssembly.Module.exports(first).length !== 0) throw new Error('模块应为空')
      if (typeof process !== 'undefined' || typeof fetch !== 'undefined')
        throw new Error('测试不应获得进程或网络入口')
    `
    )
    assert.equal(positive.status, 'pass', positive.error)
    const failed = await run('noStrict', "import.source('node:fs')")
    assert.equal(failed.status, 'native')
    assert.match(failed.error, /异步拒绝.*只允许测试目录内的模块导入/)
    assert.equal(failed.vmp, 'fail')
  })

  test('区分入口语法错误、依赖链接失败和运行时异常', async (t) => {
    for (const compiled of [false, true]) {
      for (const [code, phase, name] of [
        ['export const = 1', 'parse', 'SyntaxError'],
        ["import './bad.js'", 'resolution', 'SyntaxError'],
        ["export {missing} from './dep.js'", 'resolution', 'SyntaxError'],
        ["throw new RangeError('执行失败')", 'runtime', 'RangeError']
      ]) {
        const job = suite(
          t,
          { 'main.js': code, 'dep.js': 'export const x=1', 'bad.js': 'const =' },
          compiled
        )
        await assert.rejects(runModule(job), { phase, name })
      }
    }
  })

  test('拒绝网络、内建模块、目录穿越和跨目录符号链接', async (t) => {
    const outside = suite(t, { 'main.js': 'globalThis.outside=true' })
    for (const specifier of ['node:fs', 'https://example.invalid/a.js', '../file.js', './escape.js']) {
      const job = suite(t, { 'main.js': 'import ' + JSON.stringify(specifier) })
      symlinkSync(outside.file, join(job.root, 'escape.js'))
      await assert.rejects(runModule(job), { phase: 'resolution', name: 'TypeError' })
      assert.equal(job.context.outside, undefined)
    }
  })
}
