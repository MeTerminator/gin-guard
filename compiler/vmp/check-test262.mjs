// 用本地 Test262 做动态源码差分验证。仅在命令行运行，不参与 Worker 或浏览器打包。
// 请使用可信的官方测试目录。Node 的 vm 便于隔离全局对象，不是安全沙箱。
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Script, createContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { compile } from './index.mjs'

if (!process.argv[2]) throw Error('请传入本地 Test262 根目录')
const root = resolve(process.argv[2])
// 在当前 Node 的 vm 中批量运行 await-using 会导致宿主进程异常退出，
// 该目录单独交给无头 Chrome，原生基线和待测产物仍在同一浏览器内比较。
const useChrome = process.argv.includes('--chrome')
const dirs = useChrome
  ? ['statements/await-using']
  : [
      'expressions/class',
      'statements/class',
      'expressions/async-generator',
      'statements/async-generator',
      'statements/for-await-of',
      'expressions/assignment',
      'statements/let',
      'statements/const',
      'statements/variable',
      'statements/using'
    ]
const fixture = 'eval(__caseText)'
const prepare = (source) => (useChrome ? source : new Script(source))
const original = prepare(fixture)
const compiled = prepare(compile(fixture))
const harness = new Map()
function scripts(includes) {
  const names = ['sta.js', 'assert.js', ...includes]
  return names.map((name) => {
    if (!/^[\w.-]+\.js$/.test(name)) throw Error('无效的辅助脚本名')
    if (!harness.has(name)) harness.set(name, prepare(readFileSync(join(root, 'harness', name), 'utf8')))
    return harness.get(name)
  })
}
// 只比较无需宿主 I/O 的用例。异步代码等待 $DONE，原生与编译结果各用独立的全局对象。
async function runNode(entry, text, support, async) {
  const page = createContext({ __caseText: text })
  let timer
  try {
    for (const script of support) script.runInContext(page)
    const done =
      async &&
      new Promise((resolve) => {
        page.$DONE = resolve
        timer = setTimeout(() => resolve('未收到 $DONE'), 1000)
      })
    entry.runInContext(page, { timeout: 1000 })
    if (async) {
      const error = await done
      if (error != null) throw error
    }
    return null
  } catch (e) {
    return String(e).replaceAll('\n', ' ').slice(0, 180)
  } finally {
    clearTimeout(timer)
  }
}
let browser, tab
async function runChrome(entry, text, support, async) {
  return tab.evaluate(
    async ({ entry, text, support, async }) => {
      const frame = document.body.appendChild(document.createElement('iframe'))
      const win = frame.contentWindow
      let timer
      try {
        const done = new Promise((resolve) => {
          win.$DONE = (error) => resolve(error == null ? null : String(error))
          win.onerror = (message) => resolve(String(message))
          timer = setTimeout(() => resolve('未收到 $DONE'), 1000)
        })
        win.__caseText = text
        for (const source of [...support, entry]) {
          const script = win.document.createElement('script')
          script.textContent = source
          win.document.head.append(script)
        }
        if (!async) win.$DONE()
        return await done
      } finally {
        clearTimeout(timer)
        frame.remove()
      }
    },
    { entry, text, support, async }
  )
}
const list = (meta, key) =>
  meta
    .match(new RegExp('^' + key + ':\\s*\\[([^\\]]*)\\]', 'm'))?.[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) ?? []
const total = { pass: 0, fail: 0, nativeSkip: 0, excluded: 0 }
const pattern = process.argv.slice(3).find((arg) => arg !== '--chrome')
const filter = pattern ? new RegExp(pattern) : null
const run = useChrome ? runChrome : runNode
let batch = 0
try {
  if (useChrome) {
    browser = await chromium.launch(
      process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
    )
    tab = await browser.newPage()
    await tab.route('**/*', (route) => route.abort())
  }
  for (const name of dirs) {
    const dir = join(root, 'test/language', name)
    const count = { pass: 0, fail: 0, nativeSkip: 0, excluded: 0 }
    for (const file of readdirSync(dir, { recursive: true }).sort()) {
      if (!file.endsWith('.js')) continue
      if (filter && !filter.test(name + '/' + file)) continue
      // 定期让出事件循环，允许 V8 回收已经完成的隔离上下文。
      if (++batch % 150 === 0) {
        await new Promise((resolve) => setImmediate(resolve))
        globalThis.gc?.()
      }
      const source = readFileSync(join(dir, file), 'utf8')
      const meta = source.match(/\/\*---([\s\S]*?)---\*\//)?.[1] ?? ''
      const flags = list(meta, 'flags')
      // 本脚本比较 eval 的运行语义，仅覆盖正向脚本用例。独立模块、语法负例需要其他入口。
      if (
        !meta ||
        /^negative:/m.test(meta) ||
        flags.includes('module') ||
        flags.includes('raw') ||
        /\$262\b/.test(source)
      ) {
        count.excluded++
        continue
      }
      const text = flags.includes('onlyStrict') ? '"use strict";\n' + source : source
      const support = scripts(list(meta, 'includes'))
      const async = flags.includes('async')
      const baseline = await run(original, text, support, async)
      if (baseline !== null) {
        // 保留文件名和原生错误，便于和全目录的 Script/Module 入口逐项对照。
        console.error('nativeSkip', name + '/' + file, baseline)
        count.nativeSkip++
        continue
      }
      const failure = await run(compiled, text, support, async)
      if (failure === null) count.pass++
      else {
        count.fail++
        console.error(name + '/' + file + ' ' + failure)
      }
    }
    console.log(name, JSON.stringify(count))
    for (const key in count) total[key] += count[key]
  }
  console.log('合计', JSON.stringify(total))
  if (total.fail || !total.pass) process.exitCode = 1
} finally {
  await browser?.close()
}
