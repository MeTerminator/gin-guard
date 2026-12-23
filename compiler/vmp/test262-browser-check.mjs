// 只复测可信的本地 Test262 源和本项目的清单。原文及字节码均在 Chrome 离线沙箱里运行。
// 标准输出是逐项 JSONL，不会覆盖主测试的任何结果。
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { chromium } from 'playwright-core'
import { metadata } from './test262-case.mjs'
import { compile } from './index.mjs'

const [root, list] = process.argv.slice(2)
const rows = readFileSync(list, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
function local(dir, name) {
  const folder = realpathSync(join(root, dir))
  const file = realpathSync(join(folder, name))
  if (!file.startsWith(folder + sep)) throw Error('文件位于 Test262 目录以外')
  return readFileSync(file, 'utf8')
}
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true })
try {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', acceptDownloads: false })
  await context.route('**/*', (route) => route.abort())
  const probe = await context.newPage()
  const available = await probe.evaluate(() => ({
    Temporal: typeof Temporal === 'object',
    Iterator: Object.getOwnPropertyNames(Iterator),
    methods: Object.getOwnPropertyNames(Iterator.prototype),
    Promise: Object.getOwnPropertyNames(Promise)
  }))
  console.error(browser.version(), available)
  await probe.close()
  const jobs = []
  for (const { file, mode, status, error } of rows) {
    if (status !== 'native' || !['sloppy', 'strict'].includes(mode)) continue
    if (error?.startsWith('异步拒绝')) continue
    if (!/^(built-ins\/(Iterator|Temporal|Promise)|intl402\/Temporal)\//.test(file)) continue
    const [, group, fn, method] = file.split('/')
    if (group === 'Temporal' ? !available.Temporal : !available[group].includes(fn)) continue
    if (group === 'Iterator' && fn === 'prototype' && !available.methods.includes(method)) continue
    const source = local('test', file)
    const info = metadata(source)
    if (info.negative || info.flags.length || !info.modes.includes(mode)) continue
    if (/infinite|recurs|hang|overflow/i.test(file) || /\$262|\$DONE|\bimport\b|Atomics|while\s*\(|for\s*\(\s*;/.test(source)) continue
    jobs.push({ file, mode, source: (mode === 'strict' ? '"use strict";\n' : '') + source,
      harness: ['sta.js', 'assert.js', ...(info.includes ?? [])].map((name) => local('harness', name)) })
  }
  console.error('入选', jobs.length)
  // 每 40 项换页。每次执行都新建无同源权限的 iframe，防止脚本修改内建对象后影响下一项。
  for (let i = 0; i < jobs.length; i += 40) {
    const page = await context.newPage()
    const timer = setTimeout(() => page.close().catch(() => {}), 20_000)
    try {
      // 先创建内存文档，避免 Chrome 在全新空白页上分配沙箱 iframe 时没有文档站点。
      await page.goto('data:text/html,<body></body>')
      for (const { file, mode, source, harness } of jobs.slice(i, i + 40)) {
        const run = (script) => page.evaluate(inFrame, [...harness, script])
        const native = await run(source)
        let program
        try {
          program = compile(source, { script: true, reflection: 'source' })
        } catch (error) {
          console.log(JSON.stringify({ file, mode, native, compiled: String(error) }))
          continue
        }
        const compiled = await run(program)
        console.log(JSON.stringify({ file, mode, native, compiled }))
      }
    } finally {
      clearTimeout(timer)
      await page.close()
    }
    console.error(Math.min(i + 40, jobs.length), '/', jobs.length)
  }
} finally {
  await browser.close()
}

function inFrame(scripts) {
  return new Promise((resolve) => {
    const frame = document.createElement('iframe')
    frame.sandbox = 'allow-scripts'
    const timeout = setTimeout(() => finish('timeout'), 2000)
    function finish(result) {
      clearTimeout(timeout)
      removeEventListener('message', receive)
      frame.remove()
      resolve(result)
    }
    function receive(event) {
      if (event.source !== frame.contentWindow) return
      if (event.data === 'ready') frame.contentWindow.postMessage(scripts, '*')
      else finish(event.data)
    }
    addEventListener('message', receive)
    // 使用普通 script 标签保留全局声明、严格模式和错误处理语义。禁止外部资源。
    frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'">
      <script>
        onmessage = event => {
          // 测试脚本可能使用 var parent，须在执行前固定消息接收窗口。
          const host = event.source
          let error = null
          onerror = (message, url, line, column, reason) => {
            error = String(reason || message)
            return true
          }
          for (const source of event.data) {
            const tag = document.createElement('script')
            tag.textContent = source
            document.head.append(tag)
            if (error) break
          }
          host.postMessage(error, '*')
        }
        parent.postMessage('ready', '*')
      </script>`
    document.body.append(frame)
  })
}
