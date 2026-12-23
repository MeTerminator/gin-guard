// 由 Go 测试拉起真实站点，在独立的无头 Chrome 中验证业务代码无需调用 Guard。
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const reflectSource = process.env.VMP_REFLECTION === 'source'

// 基准由同一版 Chrome 在空白页运行未编译片段得到。避免在断言中再手抄一遍
// 源码或猜测 Function 构造器添加的换行、括号和 anonymous 名称。
async function nativeReflection(context) {
  const fixture = await readFile(
    new URL('../../internal/testbrowser/testdata/inline.html', import.meta.url),
    'utf8'
  )
  const fragment = fixture.match(/<script id="probe-reflection">[\s\S]*?<\/script>/)
  assert.ok(fragment, '没有找到源码反射测试片段')
  const baseline = await context.newPage()
  try {
    await baseline.evaluate((enabled) => {
      globalThis.probeSourceEnabled = enabled
    }, reflectSource)
    await baseline.setContent(fragment[0])
    await baseline.waitForFunction(() => globalThis.probeReflection, null, { timeout: 5000 })
    const result = await baseline.evaluate(() => globalThis.probeReflection)
    assert.deepEqual(result.values, [15, 4, 10, 8, [2, 3], 6, 14, 5, 7])
    assert.deepEqual(result.rebuilt, reflectSource ? [20, 12, 21, result.texts.subtotal[0]] : null)
    for (const [name, texts] of Object.entries(result.texts)) {
      assert.equal(texts.length, 4, name)
      assert.ok(
        texts.every((text) => text.includes('反射标记-')),
        name
      )
    }
    return result
  } finally {
    await baseline.close()
  }
}

const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }
)
try {
  const origin = process.argv[2]
  const context = await browser.newContext()
  const native = await nativeReflection(context)
  const page = await context.newPage()
  await page.addInitScript((enabled) => {
    globalThis.probeSourceEnabled = enabled
  }, reflectSource)
  const requests = [],
    pages = [],
    errors = []
  page.on('pageerror', (err) => {
    errors.push(err.message)
    console.error(err.message)
  })
  page.on('request', (req) => {
    if (req.url().startsWith(origin + '/api/')) requests.push(req)
  })
  page.on('response', (response) => {
    if (response.url() === origin + '/') pages.push(response.status())
  })
  await page.goto(origin, { waitUntil: 'commit' })
  await page.waitForFunction(() => document.querySelector('#get')?.onclick != null)
  assert.deepEqual(pages, [412, 200])
  assert.equal(await page.title(), '代理请求加密演示')
  assert.equal(
    await page.locator('meta[name="guard-page"],#guard-status,script[src="/assets/guard.js"]').count(),
    0
  )
  assert.equal(await page.locator('meta[name]+script[src^="/~"]').count(), 1)
  assert.equal(await page.locator('script[src^="/~"]').count(), 1)
  assert.equal(await page.locator('script[src="/assets/demo.js"]').count(), 1)
  assert.equal(await page.locator('link[rel=stylesheet][href="/assets/demo.css"]').count(), 1)
  assert.ok(
    await page.evaluate(() => document.querySelector('link[rel=stylesheet]').sheet.cssRules.length > 0)
  )
  // 不只看运行结果，还核对原文确实经过替换，避免未编译的脚本意外通过测试。
  async function checkInline() {
    await page.waitForFunction(
      () =>
        globalThis.inlineProbe?.timer === 5 &&
        globalThis.probeReflection &&
        globalThis.inlineProbe.moduleValue === 12 &&
        Array.isArray(globalThis.inlineProbe.rows) &&
        globalThis.inlineProbe.order.includes('module'),
      null,
      { timeout: 5000 }
    )
    const actual = await page.evaluate(() => {
      const get = (id) => document.getElementById(id)
      // 通过未编译的 Playwright 回调从虚拟机外观察函数，区分反射返回的原文与执行体。
      const hostSource = (fn) => Function.prototype.toString.call(fn)
      const ids = [
        'probe-first',
        'probe-second',
        'probe-module',
        'probe-policy',
        'probe-reflection',
        'probe-reflection-reader',
        'probe-generated',
        'probe-generated-module'
      ]
      return {
        ...globalThis.inlineProbe,
        json: get('probe-data').textContent,
        nonce: get('probe-first').nonce,
        type: get('probe-module').type,
        functionsTransformed:
          !hostSource(probeBusiness.method).includes('动态方法标记') &&
          !hostSource(probeBusiness.discount).includes('动态函数标记') &&
          Object.values(probeFunctions).every((fn) => !hostSource(fn).includes('反射标记-')),
        // 两种反射模式都应下发 VM 指令表和程序块，不能用删除注释冒充已编译。
        uncompiled: ids.filter((id) => {
          const code = get(id).textContent
          return !['"ops":{', '"layers":[', '"blocks":[[', '"functions":[{'].every((tag) =>
            code.includes(tag)
          )
        }),
        staticSourceLeaked: ids.some((id) => /原始脚本标记|反射标记-普通函数/.test(get(id).textContent))
      }
    })
    if (!reflectSource) assert.equal(actual.staticSourceLeaked, false, '保护模式下的脚本包含静态函数原文')
    delete actual.staticSourceLeaked
    assert.deepEqual(actual, {
      order: ['classic', 'second', 'generated', 'appended', 'module'],
      sdkReady: true,
      moduleReady: true,
      evaluated: 36,
      updated: 18,
      constructed: 15,
      classTotal: 20,
      strictClass: true,
      argument: 6,
      computed: '[账单]',
      discounted: [13, 11],
      functionsTransformed: true,
      dynamic: 18,
      transformed: true,
      timer: 5,
      moduleTransformed: true,
      moduleValue: 12,
      rows: [5, 15],
      closed: true,
      disposedAfterClose: true,
      json: '{"units":5,"rate":3}',
      nonce: 'test-fixture',
      type: 'module',
      uncompiled: []
    })
    const [report, crossScript] = await page.evaluate(() => [
      globalThis.probeReflection,
      globalThis.probeCrossScript
    ])
    assert.deepEqual(report.values, native.values)
    for (const [origin, group] of [
      ['脚本内部', report.texts],
      ['独立脚本', crossScript]
    ]) {
      assert.deepEqual(Object.keys(group), Object.keys(native.texts))
      for (const [name, texts] of Object.entries(group)) {
        const label = origin + '读取 ' + name
        if (reflectSource) {
          assert.deepEqual(texts, native.texts[name], label + ' 应逐字符保留空格、注释和换行')
        } else {
          assert.equal(texts.length, native.texts[name].length)
          for (const text of texts) {
            assert.equal(typeof text, 'string')
            assert.ok(
              !text.includes('反射标记-') && !native.texts[name].includes(text),
              label + ' 暴露了原文'
            )
          }
        }
      }
    }
    assert.deepEqual(report.rebuilt, native.rebuilt, '反射文本拼接后再次求值结果不匹配')
  }
  await checkInline()
  // 复用实际下发的同一段代码，第二个页面只允许指定 nonce 的脚本加载。
  // 运行时遇到 eval 和 Function 应当继续抛出浏览器原生的 EvalError。
  assert.deepEqual(await page.evaluate(() => globalThis.dynamicPolicy), [3, 7])
  const probe = await page.locator('#probe-policy').textContent()
  const locked = await context.newPage()
  await locked.setContent(`<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-test-fixture'">
    <script nonce="test-fixture">${probe}</script>`)
  assert.deepEqual(await locked.evaluate(() => globalThis.dynamicPolicy), ['EvalError', 'EvalError'])
  await locked.close()
  const cookies = async () => Object.fromEntries((await context.cookies()).map((c) => [c.name, c]))
  await page.waitForFunction(() => document.cookie.includes('GuardP='))
  const first = await cookies()
  assert.equal(first.GuardO.httpOnly, true)
  assert.equal(first.GuardP.httpOnly, false)
  await page.locator('#value').fill('secret_测试')
  await page.locator('#get').click()
  await page.waitForFunction(() => document.getElementById('result').innerText.includes('secret_测试'))
  await page.locator('#post').click()
  await page.waitForFunction(() => document.getElementById('result').innerText.includes('demo'))
  const result = await page.evaluate(async () => {
    const form = new FormData()
    form.append('tag', '中文')
    form.append('tag', 'secret')
    const post = await fetch(new Request('/api/echo?x=secret', { method: 'POST', body: form }))
    const binary = await fetch('/api/echo', {
      method: 'POST',
      body: new Blob([new Uint8Array([0, 1, 255])], { type: 'application/octet-stream' })
    })
    const get = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('GET', '/api/echo?x=secret&x=1')
      xhr.onload = () => resolve(JSON.parse(xhr.responseText))
      xhr.onerror = () => reject(Error('XHR 请求失败'))
      xhr.send()
    })
    const manual = await Guard.request('/api/echo?x=secret')
    return [await post.json(), await binary.json(), get, await manual.json()]
  })
  assert.deepEqual(result, [
    { query: { x: ['secret'] }, body: { tag: ['中文', 'secret'] } },
    { query: {}, body: 'AAH/' },
    { x: ['secret', '1'] },
    { x: ['secret'] }
  ])
  assert.equal(requests.length, 6)
  const seenPaths = new Set()
  for (const req of requests) {
    const url = new URL(req.url())
    assert.equal(req.method(), 'POST')
    assert.match(url.pathname, /^\/api\/[A-Za-z0-9_-]{300,}$/)
    assert.equal(url.search, '')
    assert.equal(req.headers()['content-type'], 'application/jose')
    assert.ok(!url.href.includes('secret') && !req.postData()?.includes('secret'))
    seenPaths.add(url.pathname)
    // Playwright 在浏览器网络层拿到密文，页面回调则必须读到已认证的明文。
    const response = await req.response()
    assert.equal(response.headers()['content-type'], 'application/jose')
    const token = await response.text()
    assert.equal(token.split('.').length, 5)
    assert.ok(!token.includes('secret'))
  }
  assert.equal(seenPaths.size, requests.length)
  // 真实代理返回的包只改认证标签。Fetch 应拒绝 Promise，XHR 只应触发 error。
  const corrupt = async (route) => {
    const response = await route.fetch()
    const parts = (await response.text()).split('.')
    assert.equal(parts.length, 5)
    parts[4] = (parts[4][0] === 'A' ? 'B' : 'A') + parts[4].slice(1)
    await route.fulfill({ response, body: parts.join('.') })
  }
  const encryptedAPI = (url) => url.origin === origin && url.pathname.startsWith('/api/')
  await page.route(encryptedAPI, corrupt)
  assert.deepEqual(
    await page.evaluate(async () => {
      const fetchResult = await fetch('/api/echo?x=tampered').then(
        () => 'load',
        () => 'error'
      )
      const xhrResult = await new Promise((resolve) => {
        const xhr = new XMLHttpRequest()
        xhr.open('GET', '/api/echo?x=tampered')
        xhr.onload = () => resolve('load')
        xhr.onerror = () => resolve([xhr.status, xhr.responseText])
        xhr.send()
      })
      return [fetchResult, xhrResult]
    }),
    ['error', [0, '']]
  )
  await page.unroute(encryptedAPI, corrupt)
  await page.reload()
  await checkInline()
  await page.waitForFunction((old) => !document.cookie.includes('GuardP=' + old), first.GuardP.value)
  const second = await cookies()
  assert.equal(second.GuardO.value, first.GuardO.value)
  assert.notEqual(second.GuardP.value, first.GuardP.value)
  assert.deepEqual(pages, [412, 200, 200])
  assert.equal(await page.evaluate(async () => (await fetch('/api/echo')).status), 200)
  // 验证 navigator.sendBeacon 同源 /api/ 拦截走加密 POST，且无残留检测 iframe。
  assert.equal(
    await page.evaluate(() => navigator.sendBeacon('/api/echo?from=beacon', 'beacon-ok')),
    true
  )
  await page.waitForTimeout(200)
  assert.equal(await page.locator('iframe[src="about:blank"]').count(), 0)
  // 透明重定义 Navigator.prototype.webdriver（返回值不变），代理应在反 Hook 校验处返回 403。
  assert.deepEqual(
    await page.evaluate(async () => {
      const proto = Navigator.prototype
      const orig = Object.getOwnPropertyDescriptor(proto, 'webdriver')
      Object.defineProperty(proto, 'webdriver', {
        configurable: true,
        enumerable: orig?.enumerable ?? true,
        get: () => false
      })
      const hooked = (await fetch('/api/echo')).status
      if (orig) Object.defineProperty(proto, 'webdriver', orig)
      const restored = (await fetch('/api/echo')).status
      return [hooked, restored]
    }),
    [403, 200]
  )
  // P 被破坏时接口应拒绝，重新打开页面自动补发挑战。
  await page.evaluate(() => {
    document.cookie = 'GuardP=bad; Path=/'
  })
  assert.equal(await page.evaluate(async () => (await fetch('/api/echo')).status), 412)
  await page.reload({ waitUntil: 'commit' })
  await page.waitForFunction(() => document.querySelector('#get')?.onclick != null)
  await checkInline()
  assert.deepEqual(pages, [412, 200, 200, 412, 200])
  assert.deepEqual(errors, [])
  console.log('Chrome 验证通过', pages)
} finally {
  await browser.close()
}
