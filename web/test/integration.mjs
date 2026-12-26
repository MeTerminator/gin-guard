// Node 没有浏览器 Cookie 罐。这里模拟导航、document.cookie 和会话存储，
// 执行服务端实际返回的随机混淆版本，另有 chrome.mjs 覆盖真实浏览器。
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const demoJSPath = fileURLToPath(new URL('../../internal/echo/static/demo.js', import.meta.url))
const demoCSSPath = fileURLToPath(new URL('../../internal/echo/static/demo.css', import.meta.url))

globalThis.location = new URL(process.argv[2])
const raw = fetch
const wires = []
let server = '',
  client = '',
  reloads = 0,
  ticket,
  sdkPath,
  js
location.reload = () => {
  reloads++
}
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} }
globalThis.document = {
  baseURI: location.href,
  get cookie() {
    return client
  },
  set cookie(value) {
    client = value.split(';')[0]
  },
  currentScript: {},
  querySelector() {
    return null
  }
}

const network = async (input, options = {}) => {
  const url = new URL(input, location)
  const headers = new Headers(options.headers)
  headers.set('Cookie', [server, client].filter(Boolean).join('; '))
  if (globalThis.navigator?.userAgent) headers.set('User-Agent', navigator.userAgent)
  const init = { ...options, headers }
  const response = await raw(url, init)
  if (url.pathname.startsWith('/api/') && init.method === 'POST') {
    wires.push([url, init])
    if (response.ok) {
      assert.match(url.pathname, /^\/api\/[A-Za-z0-9_-]{300,}$/)
      assert.equal(url.search, '')
      assert.equal(init.headers.get('content-type'), 'application/jose')
      assert.equal(response.headers.get('content-type'), 'application/jose')
      const text = await response.clone().text()
      assert.equal(text.split('.').length, 5)
      assert.ok(!text.includes('secret'))
    }
  }
  return response
}

async function sdk(url) {
  const asset = await network(url)
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('cache-control'), 'private, max-age=60')
  const code = await asset.text()
  assert.ok(code.length > 0 && !code.includes('collectFullEnv'))
  return code
}
async function navigate(status) {
  const response = await network('/')
  assert.equal(response.status, status)
  assert.match(response.headers.get('cache-control'), /no-store/)
  const cookie = response.headers.getSetCookie().find((s) => s.startsWith('GuardO='))
  assert.match(cookie, /HttpOnly/)
  if (server) assert.equal(server, cookie.split(';')[0])
  server = cookie.split(';')[0]
  const html = await response.text()
  assert.ok(html.includes('<title>代理请求加密演示</title>'))
  assert.doesNotMatch(html, /guard-page|guard-status|guard\.js|\/guard\/key/)
  const match = html.match(
    /<meta name="([A-Za-z0-9_-]{100,})" content="([^"]+)"><script src="(\/~[A-Za-z0-9_-]+)"/
  )
  assert.ok(match)
  const [, name, content, path] = match
  assert.notEqual(ticket, name)
  ticket = name
  if (status === 412) {
    assert.ok(!html.includes('<main>'))
    assert.doesNotMatch(html, /demo\.(?:js|css)|\/assets\//)
    assert.equal((await raw(new URL('/~' + ticket, location))).status, 412)
    sdkPath = path
    js = await sdk(path)
    const copies = new Set([js])
    for (let i = 0; i < 5; i++) copies.add(await sdk(path))
    assert.equal(copies.size, 1)
  } else {
    assert.ok(html.includes('<main>'))
    assert.ok(html.includes('<script src="/assets/demo.js">'))
    assert.ok(html.includes('<link rel="stylesheet" href="/assets/demo.css">'))
    const demo = await network('/assets/demo.js')
    assert.equal(demo.status, 200)
    assert.equal(demo.headers.get('cache-control'), 'private, max-age=60')
    assert.notEqual(await demo.text(), readFileSync(demoJSPath, 'utf8'))
    if (path !== sdkPath) js = await sdk(path)
  }
  const prior = client
  // 模拟真正的新文档，旧 SDK 的异步钩子和页面票据都不应留到下一次导航。
  globalThis.fetch = network
  delete globalThis[Symbol.for('gin-guard.installed')]
  document.currentScript.previousElementSibling = { tagName: 'META', name, content }
  vm.runInThisContext(js, { timeout: 3000 })
  for (let i = 0; i < 500 && prior === client; i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.match(client, /^GuardP=[\w-]{43}$/)
  assert.notEqual(prior, client)
}
assert.equal((await network('/assets/guard.js.map')).status, 404)
assert.equal((await network('/assets/missing.js')).status, 412)
assert.equal((await network('/assets/demo.js')).status, 412)
assert.equal((await network('/unknown')).status, 404)
assert.equal(await (await network('/assets/demo.css')).text(), readFileSync(demoCSSPath, 'utf8'))
await navigate(412)
assert.equal(reloads, 1)
await navigate(200)
assert.equal((await network('/assets/missing.js')).status, 404)

const path = '/api/echo?tag=中文&tag=secret&empty='
const query = { tag: ['中文', 'secret'], empty: [''] }
for (let i = 0; i < 2; i++) assert.deepEqual(await (await fetch(path)).json(), query)
assert.notEqual(wires[0][0].pathname, wires[1][0].pathname)
assert.equal((await raw(...wires[0])).status, 409)
const badBody = {
  ...wires[0][1],
  body:
    wires[0][1].body.slice(0, -6) +
    (wires[0][1].body.at(-6) === 'A' ? 'B' : 'A') +
    wires[0][1].body.slice(-5)
}
assert.equal((await raw(wires[0][0], badBody)).status, 400)
const badPath = new URL(wires[0][0])
const token = badPath.pathname.slice(5)
badPath.pathname = '/api/' + (token[0] === 'A' ? 'B' : 'A') + token.slice(1)
assert.equal((await raw(badPath, wires[0][1])).status, 400)
assert.equal((await raw(new URL(path, location))).status, 405)
assert.equal((await raw(new URL(path, location), { method: 'POST', body: '{}' })).status, 400)
const body = { value: 'secret', nums: [0, 1] }
assert.deepEqual(await (await Guard.request(path, { method: 'POST', body })).json(), { query, body })
assert.deepEqual(
  await (await fetch(path, { method: 'POST', body: new URLSearchParams('x=1&x=2') })).json(),
  { query, body: { x: ['1', '2'] } }
)
assert.deepEqual(await (await fetch(path, { method: 'PUT', body: 'put-secret' })).json(), {
  method: 'PUT',
  query,
  body: 'put-secret'
})
await navigate(200)
// 滑动窗口保留旧 P，但同一份加密请求重放仍必须返回 409。
assert.equal((await raw(...wires[0])).status, 409)
const badHeaders = new Headers(wires[0][1].headers)
badHeaders.set('Cookie', `${server}; GuardP=${'B'.repeat(43)}`)
assert.equal((await raw(wires[0][0], { ...wires[0][1], headers: badHeaders })).status, 412)
assert.deepEqual(await (await fetch(path, { method: 'POST', body: 'secret' })).json(), {
  query,
  body: 'secret'
})
const seenPaths = new Set()
for (const [url, options] of wires) {
  assert.equal(options.method, 'POST')
  assert.equal(url.search, '')
  assert.match(url.pathname, /^\/api\/[A-Za-z0-9_-]{300,}$/)
  assert.ok(!url.href.includes('secret') && !options.body?.includes('secret'))
  seenPaths.add(url.pathname)
}
assert.equal(seenPaths.size, wires.length)
// 第二个独立浏览器会话必须拿到不同的 SDK，且不能复用前一个会话的地址。
const previousSDK = js
const previousPath = sdkPath
server = client = ''
await navigate(412)
assert.notEqual(sdkPath, previousPath)
assert.ok(js !== previousSDK)
assert.equal((await network(previousPath)).status, 412)
assert.equal(reloads, 2)
console.log('Integration passed')
