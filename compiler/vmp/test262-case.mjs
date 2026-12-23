// Test262 子进程只加载可信的本地官方用例。vm 用来隔离全局变量，不能充当安全沙箱。
import { Script, constants, createContext, runInContext } from 'node:vm'
import { readFileSync } from 'node:fs'
import { resolve, join, relative, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { compile } from './index.mjs'
import { parse as parseSource } from './parser.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { installAgent } from './test262-agent.mjs'

const harness = new Map()
// 直接调用宿主内建的 getter，避免读取测试脚本在实例或原型上重写的 detached。
const isDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get
// 使用 YAML 读取多行 flags、includes 和 negative，避免把测试正文或注释当作元数据。
export function metadata(text) {
  const header = text.match(/\/\*---([\s\S]*?)---\*\//)?.[1]
  if (!header) throw Error('找不到 Test262 元数据')
  const properties = header
    // 仅规范化 YAML 头。某些用例只有 CR 换行，源码必须原样交给 Function#toString。
    .replace(/\r\n?/g, '\n')
    .split(/\n(?=\S)/)
    .filter((field) => /^(flags|includes|negative|features):/.test(field.trimStart()))
  const info = parse(properties.join('\n')) ?? {}
  const flags = info.flags ?? []
  const modes = flags.includes('module')
    ? ['module']
    : flags.includes('raw')
      ? ['raw']
      : flags.includes('onlyStrict')
        ? ['strict']
        : flags.includes('noStrict')
          ? ['sloppy']
          : ['sloppy', 'strict']
  return { ...info, flags, modes }
}
function harnessFor(root, info) {
  if (info.flags.includes('raw')) return []
  const folder = join(root, 'harness')
  return ['sta.js', 'assert.js', ...(info.includes ?? [])].map((name) => {
    const path = resolve(folder, name)
    if (relative(folder, path).startsWith('..') || isAbsolute(name)) throw Error('非法 harness 路径')
    if (!harness.has(path)) harness.set(path, new Script(readFileSync(path, 'utf8'), { filename: name }))
    return harness.get(path)
  })
}
function realm(timeout, host = false) {
  // 普通沙箱对象会给全局对象再包一层代理，改变属性描述符及 preventExtensions 的行为。
  // 让每个 realm 使用自己的真实全局对象，仍然不向测试注入 Node 的 process 或 require。
  const context = host ? globalThis : createContext(constants.DONT_CONTEXTIFY)
  const global = context
  // createRealm 必须提供新的内建构造器，跨 realm 的 instanceof 和错误类型会依赖它。
  context.$262 = {
    global,
    // 必须从测试自身的 realm 提取原型，跨 realm 的构造器比较会失败。
    AbstractModuleSource: global.Object.getPrototypeOf(global.WebAssembly.Module),
    evalScript: (source) =>
      host
        ? new Script(source).runInThisContext({ timeout })
        : runInContext(source, context, { timeout }),
    createRealm: () => realm(timeout).$262,
    detachArrayBuffer(buffer) {
      // DetachArrayBuffer 允许重复分离，structuredClone 则拒绝再次转移已分离的缓冲区。
      if (isDetached?.call(buffer)) return
      structuredClone(buffer, { transfer: [buffer] })
    },
    gc: () => globalThis.gc?.()
  }
  context.print = () => {}
  return context
}
function detail(error) {
  try {
    return String(error).replaceAll('\n', ' ').slice(0, 220)
  } catch {
    return '异常无法转成字符串'
  }
}
export function judge(negative, phase, error) {
  if (phase === 'done') return negative ? '没有抛出预期的 ' + negative.type : null
  // INTERPRETING.md 的 negative.type 指定构造函数名称。官方 Test262Error 实例
  // 没有 name 属性，反过来抛出 { name: 'TypeError' } 也不能满足 TypeError 负例。
  const actual = error?.constructor?.name
  if (
    negative &&
    negative.type === actual &&
    (negative.phase === phase || (negative.phase === 'early' && phase === 'parse'))
  )
    return null
  return phase + ' ' + detail(error)
}
function strictSource(text) {
  // 严格模式指令放在 hashbang 之后，首行仍保留脚本起始位置的限制。
  const first = text.match(/^#![^\n\r\u2028\u2029]*(?:\r\n?|[\n\u2028\u2029]|$)/)?.[0] ?? ''
  return first + '"use strict";\n' + text.slice(first.length)
}
// 各个异步用例可能晚于同步断言产生未处理的拒绝。按原始执行上下文归属，
// 防止上个用例留下的 Promise 终止当前进程或被错误计入下一条用例。
const pending = new AsyncLocalStorage()
// 每个模块源码用例都用新线程，原生和编译结果分别运行。等待线程自然退出，
// 避免 import.source() 尚未完成就丢掉晚到的未处理拒绝。
async function withModuleSource({ root, file, mode, timeout }, compiled) {
  const child = new Worker(new URL(import.meta.url), {
    workerData: { moduleSource: true, root, file, mode, timeout, compiled },
    // 只继承编译器源码反射选项，使模块测试和普通脚本使用相同设置。
    env: { VMP_REFLECTION: process.env.VMP_REFLECTION || 'off' }
  })
  let timer
  try {
    return await new Promise((resolve) => {
      let result
      timer = setTimeout(() => resolve('runtime 模块源码线程超时'), timeout + 2000)
      child.on('message', (message) => {
        result ??= message
      })
      child.once('error', (error) => resolve('runtime ' + detail(error)))
      child.once('exit', (code) => {
        if (code || result === undefined) resolve('runtime 模块源码线程异常退出 ' + code)
        else resolve(result)
      })
    })
  } finally {
    clearTimeout(timer)
    await child.terminate()
  }
}

async function execute(options, compiled) {
  if (!options.info.negative && options.info.features?.includes('source-phase-imports-module-source'))
    return withModuleSource(options, compiled)
  const events = []
  const result = await pending.run(events, () => evaluate(options, compiled))
  await new Promise((resolve) => setImmediate(resolve))
  return result ?? events[0] ?? null
}

async function evaluate({ root, file, text, mode, info, support, timeout, host }, compiled) {
  let phase = 'parse',
    timer,
    cleanup
  try {
    const module = mode === 'module'
    const source = mode === 'strict' ? strictSource(text) : text
    const context = realm(timeout, host)
    const async = info.flags.includes('async')
    const done =
      async &&
      new Promise((resolve) => {
        context.$DONE = (error) => resolve({ error })
      })
    // 在编译前分开报告辅助脚本失败，避免把 harness 的异常误算为通过的负例。
    phase = 'harness'
    // 并发用例需要在辅助脚本执行前创建线程接口，原生和编译后的运行分别清理。
    if (needsAgent(text, info)) cleanup = installAgent(context)
    for (const script of support) {
      if (host) script.runInThisContext({ timeout })
      else script.runInContext(context)
    }
    phase = 'parse'
    if (host) {
      const { installSourceModules } = await import('./test262-modules.mjs')
      const code = !module && compiled ? compile(source, { nativeSyntax: true, script: true }) : source
      const entry = installSourceModules({ root, file, compiled, module })
      // 只有可信的官方 ModuleSource 测试走这个入口。依赖已加载至内存，
      // 业务脚本不需要 Node 进程、文件或网络入口。一次性线程退出后清理全部状态。
      for (const name of ['process', 'Buffer', 'fetch', 'WebSocket', 'EventSource'])
        delete globalThis[name]
      phase = 'runtime'
      if (module) await import(entry)
      else
        new Script(code, {
          filename: file,
          importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
        }).runInThisContext({ timeout })
    } else if (module) {
      const { runModule } = await import('./test262-modules.mjs')
      await runModule({ root, file, context, compiled, timeout })
      phase = 'runtime'
    } else {
      const code = compiled ? compile(source, { nativeSyntax: true, script: true }) : source
      let loader
      const script = new Script(code, {
        filename: file,
        async importModuleDynamically(...args) {
          const { createModuleLoader } = await import('./test262-modules.mjs')
          loader ??= createModuleLoader({ root, file, context, compiled, timeout })
          return loader.importModuleDynamically(...args)
        }
      })
      if (info.negative?.phase === 'parse' || info.negative?.phase === 'early')
        return judge(info.negative, 'done')
      phase = 'runtime'
      script.runInContext(context, { timeout })
    }
    if (async) {
      const { error } = await Promise.race([
        done,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ error: Error('$DONE 超时') }), timeout)
        })
      ])
      if (error != null) throw error
    }
    phase = 'done'
    return judge(info.negative, phase)
  } catch (error) {
    return judge(info.negative, (mode === 'module' && error?.phase) || phase, error)
  } finally {
    clearTimeout(timer)
    await cleanup?.()
  }
}

if (!isMainThread && workerData?.moduleSource) {
  const { root, file, compiled } = workerData
  const text = readFileSync(file, 'utf8')
  const info = metadata(text)
  const support = harnessFor(root, info)
  process.on('unhandledRejection', (error) => parentPort.postMessage('异步拒绝 ' + detail(error)))
  const options = { ...workerData, text, info, support, host: true }
  parentPort.postMessage(await evaluate(options, compiled))
}

function needsAgent(text, info) {
  return /\$262\.agent\b/.test(text) || info.includes?.includes('atomicsHelper.js')
}

// 本机 Node 24 的原生执行环境在一组 await using 用例中异常退出。
// 只切换原生基线，待测字节码仍由 Node 执行，报告中记录所用的基线环境。
export function browserBaseline(name) {
  return name.startsWith('language/statements/await-using/syntax/await-using-invalid-assignment-')
}
// 在两次全量运行中记录到这两个宿主异常。没有稳定的执行结果，按模式逐项报告，
// 不重复触发已确认会终止进程或需要强制结束的用例。更新宿主后应重新核对名单。
const unstable = new Map([
  [
    'built-ins/Array/fromAsync/mapfn-throws-close-rejection-not-masked.js',
    '原生对照进程持续占用，触发父进程超时'
  ],
  [
    'language/expressions/dynamic-import/import-fulfilled-member-of-errored-cycle.js',
    'Node vm 模块求值进程退出 SIGTRAP'
  ]
])
async function compareInChrome({ root, text, mode, info, timeout, browser }, compiled = false) {
  const tab = await browser.newPage()
  try {
    // 只供应内存页面。跨源隔离使浏览器主线程具备 SharedArrayBuffer，
    // 同时保留它禁止 Atomics.wait 阻塞的真实行为。
    const url = 'https://test262.invalid/'
    await tab.route('**/*', (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><title>Test262</title>',
            headers: {
              'Cross-Origin-Opener-Policy': 'same-origin',
              'Cross-Origin-Embedder-Policy': 'require-corp'
            }
          })
        : route.abort()
    )
    await tab.goto(url)
    let source = mode === 'strict' ? strictSource(text) : text
    if (compiled) {
      try {
        source = compile(source, { script: true })
      } catch (error) {
        return 'parse ' + detail(error)
      }
    }
    const support = ['sta.js', 'assert.js', ...(info.includes ?? [])].map((name) =>
      readFileSync(join(root, 'harness', name), 'utf8')
    )
    return await tab.evaluate(
      ({ scripts, async, timeout }) =>
        new Promise((resolve) => {
          globalThis.$262 = { global: globalThis, IsHTMLDDA: document.all }
          globalThis.onerror = (msg) => resolve(String(msg))
          globalThis.$DONE = (error) => resolve(error == null ? null : String(error))
          setTimeout(() => resolve('$DONE 超时'), timeout)
          for (const source of scripts) {
            const tag = document.createElement('script')
            tag.textContent = source
            document.head.append(tag)
          }
          if (!async) globalThis.$DONE()
        }),
      {
        scripts: [...support, source],
        async: info.flags.includes('async'),
        timeout
      }
    )
  } finally {
    await tab.close()
  }
}

export async function runFile({ root, name, timeout }) {
  const file = join(root, 'test', name)
  const text = readFileSync(file, 'utf8')
  const info = metadata(text)
  const chromeOnly =
    !info.negative && (text.includes('$262.IsHTMLDDA') || info.flags.includes('CanBlockIsFalse'))
  let browser
  if (chromeOnly || browserBaseline(name)) {
    try {
      const { chromium } = await import('playwright-core')
      browser = await chromium.launch(
        process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
      )
    } catch (error) {
      return info.modes.map((mode) => ({
        file: name,
        mode,
        status: 'host',
        error: 'Chrome 不可用 ' + detail(error)
      }))
    }
  }
  try {
    return await runModes({ root, file, name, text, info, timeout, browser, chromeOnly })
  } finally {
    await browser?.close()
  }
}

async function runModes({ root, file, name, text, info, timeout, browser, chromeOnly }) {
  if (needsAgent(text, info)) timeout = Math.max(5000, timeout)
  const rows = []
  for (const mode of info.modes) {
    const record = { file: name, mode }
    if (info.negative) record.negative = info.negative.phase
    const report = (status, error) => rows.push({ ...record, status, ...(error ? { error } : {}) })
    if (unstable.has(name)) {
      report('host', unstable.get(name))
      continue
    }
    // 解析负例只检查解析器和错误类型，不运行包含 $DONOTEVALUATE 的源码。
    if (info.negative?.phase === 'parse' || info.negative?.phase === 'early') {
      let result
      try {
        parseSource(mode === 'strict' ? strictSource(text) : text, {
          ecmaVersion: 'latest',
          sourceType: mode === 'module' ? 'module' : 'script'
        })
        result = judge(info.negative, 'done')
      } catch (error) {
        result = judge(info.negative, 'parse', error)
      }
      report(result === null ? 'pass' : 'fail', result)
      continue
    }
    const params = { root, file, text, mode, info, timeout, browser, support: harnessFor(root, info) }
    if (!info.negative && info.features?.includes('source-phase-imports-module-source'))
      record.engine = 'node-esm'
    if (browser) record.baseline = 'chrome'
    if (chromeOnly) record.engine = 'chrome'
    const runCompiled = () => (chromeOnly ? compareInChrome(params, true) : execute(params, true))
    const baseline = record.baseline ? await compareInChrome(params) : await execute(params, false)
    if (baseline !== null) {
      // 宿主缺少语法也可能被编译器正确处理。单独记录对官方断言的直接测试结果，
      // 避免把“原生与编译后同样报错”计入通过，也便于追查早期 nativeSkip。
      if (!/超时|timed out|^harness /.test(baseline)) {
        const result = await runCompiled()
        record.vmp = result === null ? 'pass' : 'fail'
        if (result !== null) record.vmpError = result
      }
      report('native', baseline)
      continue
    }
    const result = await runCompiled()
    report(result === null ? 'pass' : 'fail', result)
  }
  return rows
}

// 每个进程一次只处理一个文件。主进程保存上一个检查点，即使宿主退出也能继续。
if (
  isMainThread &&
  process.send &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.on('unhandledRejection', (error) => {
    const events = pending.getStore()
    if (events) events.push('异步拒绝 ' + detail(error))
    else console.error('无法归属的异步拒绝', detail(error))
  })
  let batch = 0
  process.on('message', async (job) => {
    try {
      const rows = await runFile(job)
      if (++batch % 200 === 0) globalThis.gc?.()
      process.send(rows)
    } catch (error) {
      process.send([{ file: job.name, status: 'runner', error: detail(error) }])
    }
  })
}
