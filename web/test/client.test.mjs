// 只在内存中模拟网关。先用私钥解密 URL 里的密钥包，再用其中的 reqKey 解密 POST 请求体。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CompactEncrypt, base64url, compactDecrypt, exportJWK, generateKeyPair } from 'jose'
import { routes } from '../page.js'

globalThis.location = new URL('https://demo.invalid/page/')
const { privateKey, publicKey } = await generateKeyPair('RSA-OAEP-256')
let keyRequests = 0
const keys = []
const calls = []
const encoder = new TextEncoder()

async function openWire(input, init) {
  const url = new URL(input)
  assert.equal(url.origin, location.origin)
  assert.equal(init.method, 'POST')
  assert.equal(url.search, '')
  assert.equal(init.headers.get('Content-Type'), 'application/jose')
  assert.match(url.pathname, /^\/api\/[A-Za-z0-9_-]{300,}$/)
  const pathToken = url.pathname.slice(5)
  const packet = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, base64url.decode(pathToken))
  )
  assert.equal(packet.length, 57)
  assert.equal(packet[0], 1)
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  const time = view.getUint32(1, false) * 4294967296 + view.getUint32(5, false)
  const nonce = base64url.encode(packet.subarray(9, 25))
  const reqKey = packet.subarray(25, 57)
  const { plaintext } = await compactDecrypt(init.body, reqKey, {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM']
  })
  const data = JSON.parse(new TextDecoder().decode(plaintext))
  assert.equal(data.time, time)
  assert.equal(data.nonce, nonce)
  assert.match(data.responseKey, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(base64url.decode(data.responseKey).length, 32)
  return data
}

async function reply(request, options = {}) {
  const status = options.status ?? 200
  const data = {
    nonce: request.nonce,
    status,
    type: 'application/json; charset=utf-8',
    body: Buffer.from(options.body ?? '{"ok":true}').toString('base64'),
    ...options.payload
  }
  const key = options.key ?? base64url.decode(request.responseKey)
  const token = await new CompactEncrypt(encoder.encode(JSON.stringify(data)))
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', ...options.header })
    .encrypt(key)
  const headers = {
    'Content-Type': 'application/jose',
    'Content-Length': String(token.length),
    'X-Trace': 'response',
    'Content-Encoding': 'gzip',
    'Content-MD5': 'wire-digest',
    ...options.headers
  }
  return new Response(options.tamper ? options.tamper(token) : token, {
    status,
    statusText: 'Server Message',
    headers
  })
}
let respond = reply
function mockReply(t, fn) {
  respond = fn
  t.after(() => {
    respond = reply
  })
}

globalThis.fetch = async (input, init) => {
  if (input instanceof URL && input.href === location.origin + (routes.key || '/guard/key')) {
    keyRequests++
    keys.push(input.pathname)
    return Response.json(await exportJWK(publicKey))
  }
  calls.push([input, init])
  if (!(input instanceof URL) || input.origin !== location.origin) return new Response('ok')
  const data = await openWire(input, init)
  return respond(data)
}

// 模拟原生 XMLHttpRequest。受保护请求由 Fetch 传输，非 API 路径继续调用这里的 send。
globalThis.ProgressEvent ??= class extends Event {
  constructor(type, init) {
    super(type)
    Object.assign(this, init)
  }
}
globalThis.XMLHttpRequest = class extends EventTarget {
  get readyState() {
    return this.state ?? 0
  }
  get status() {
    return this.state === 4 ? 200 : 0
  }
  get responseText() {
    return this.state === 4 ? 'native' : ''
  }
  get response() {
    return this.responseText
  }
  get timeout() {
    return this.timeoutMs ?? 0
  }
  set timeout(value) {
    this.timeoutMs = value
  }
  get withCredentials() {
    return !!this.credentials
  }
  set withCredentials(value) {
    this.credentials = value
  }
  get responseType() {
    return this.requestedType || ''
  }
  set responseType(value) {
    this.requestedType = value
  }
  open(method, url) {
    const changed = this.readyState !== 1
    this.method = method
    this.url = url
    this.state = 1
    this.headers = new Headers()
    this.responseType = ''
    this.withCredentials = false
    this.timeout = 0
    this.mime = ''
    if (changed) this.dispatchEvent(new Event('readystatechange'))
  }
  setRequestHeader(name, value) {
    this.headers.append(name, value)
  }
  overrideMimeType(mime) {
    this.mime = mime
  }
  getResponseHeader() {
    return 'native'
  }
  getAllResponseHeaders() {
    return 'x-native: yes\r\n'
  }
  abort() {
    this.state = 0
  }
  send(body) {
    this.body = body
    this.sends = (this.sends ?? 0) + 1
    this.state = 4
    this.dispatchEvent(new Event('readystatechange'))
    this.dispatchEvent(new Event('load'))
  }
}

const beaconCalls = []
Object.defineProperty(globalThis.navigator, 'sendBeacon', {
  configurable: true,
  writable: true,
  value(url, data) {
    beaconCalls.push([url, data])
    return true
  }
})
const guard = await import('../client.js')
guard.install()
const once = fetch
guard.install()
assert.equal(fetch, once)
globalThis.document = { cookie: 'cookie=1; GuardP=first' }
const path = '/api/echo?a=secret&a=中文&b='

async function unwrap(input, init) {
  const data = await openWire(input, init)
  assert.equal(data.path, '/api/echo')
  assert.deepEqual(
    [...new URLSearchParams(data.query)],
    [
      ['a', 'secret'],
      ['a', '中文'],
      ['b', '']
    ]
  )
  return data
}

test('普通请求与跨域请求保持原样，绝不发送给本站加密入口', async () => {
  for (const input of ['/assets/test.css', 'https://other.invalid/api/echo']) {
    const init = { method: 'POST', body: 'unchanged' }
    await fetch(input, init)
    const [actual, options] = calls.at(-1)
    assert.equal(actual, input)
    assert.equal(options, init)
    const xhr = new XMLHttpRequest()
    xhr.open('POST', input, false)
    xhr.send(init.body)
    assert.equal(xhr.url, input)
    assert.equal(xhr.body, init.body)
  }
  assert.equal(keyRequests, 0)
})

test('两次 Fetch 全部转为 POST 且路径密钥与密文不同，复用公钥，重新读取页面 Cookie', async () => {
  // 即使页面的 base 标签指向另一个站点，绝对同源请求也必须使用本站公钥。
  document.baseURI = 'https://other.invalid/'
  await Promise.all([fetch(new URL(path, location)), fetch(new URL(path, location))])
  delete document.baseURI
  const [[u1, i1], [u2, i2]] = calls.slice(-2)
  assert.notEqual(u1.pathname, u2.pathname)
  assert.equal(i1.method, 'POST')
  assert.equal(i2.method, 'POST')
  assert.equal(u1.search, '')
  assert.equal(u2.search, '')
  assert.equal(keyRequests, 1)
  const token1 = await unwrap(u1, i1),
    token2 = await unwrap(u2, i2)
  assert.equal(token1.method, 'GET')
  assert.equal(token2.method, 'GET')
  assert.notEqual(token1.responseKey, token2.responseKey)
  assert.notEqual(token1.nonce, token2.nonce)
  assert.equal(token1.client, 'first')
  document.cookie = 'GuardP=second'
  await fetch(path)
  assert.equal((await unwrap(...calls.at(-1))).client, 'second')
})

test('Request 复制保持自定义请求头及原始 JSON 字符串', async () => {
  const body = '{ "x": "中文" }'
  const input = new Request(new URL(path, location), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Trace': '123' },
    credentials: 'include',
    body
  })
  await fetch(input)
  const [url, options] = calls.at(-1)
  assert.equal(options.headers.get('X-Trace'), '123')
  assert.equal(options.headers.get('Content-Type'), 'application/jose')
  assert.equal(options.credentials, 'include')
  const data = await unwrap(url, options)
  assert.equal(data.method, 'POST')
  assert.equal(data.type, 'application/json; charset=utf-8')
  assert.equal(data.body, body)
})

test('支持 PUT/PATCH/DELETE，并在 POST 密文中保留真实方法与参数', async () => {
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    await fetch(path, { method, body: method + '-body' })
    const [url, options] = calls.at(-1)
    assert.equal(options.method, 'POST')
    const data = await unwrap(url, options)
    assert.equal(data.method, method)
    assert.equal(data.body, method + '-body')
  }
})

test('表单、二进制、空体与旧版显式调用均可解密', async () => {
  const form = new FormData()
  form.append('value', 'hello')
  form.append('file', new Blob([new Uint8Array([0, 255, 128])]), 'test.bin')
  await fetch(path, { method: 'POST', body: form })
  const last = () => unwrap(...calls.at(-1))
  const data = await last()
  assert.equal(data.encoding, 'base64')
  const parsed = await new Response(Buffer.from(data.body, 'base64'), {
    headers: { 'Content-Type': data.type }
  }).formData()
  assert.equal(parsed.get('value'), 'hello')
  assert.deepEqual([...new Uint8Array(await parsed.get('file').arrayBuffer())], [0, 255, 128])
  await fetch(path, { method: 'POST', body: new Uint8Array([255, 42]) })
  assert.equal((await last()).body, '/yo=')
  await fetch(path, { method: 'POST' })
  assert.equal((await last()).body, '')
  await guard.request(path, { method: 'POST', body: { a: 'x' } })
  assert.equal((await last()).body, '{"a":"x"}')
})

test('取消、超长或不支持的请求不会退回明文', async () => {
  const count = calls.length
  const controller = new AbortController()
  const task = fetch(path, { signal: controller.signal })
  controller.abort()
  await assert.rejects(task, { name: 'AbortError' })
  await assert.rejects(fetch(path, { method: 'TRACE' }), TypeError)
  await assert.rejects(fetch('/api/echo?x=' + 'x'.repeat(8192)), RangeError)
  await assert.rejects(fetch(path, { method: 'POST', body: 'x'.repeat(2 ** 21 + 1) }), RangeError)
  assert.equal(calls.length, count)
})

test('navigator.sendBeacon 拦截同源 /api/ 并转为加密 POST（keepalive），其他地址透传', async () => {
  const before = calls.length
  const ok = navigator.sendBeacon('/api/echo?a=secret&a=中文&b=', 'beacon-body')
  assert.equal(ok, true)
  // 等待异步加密请求发出。
  for (let i = 0; i < 50 && calls.length === before; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(calls.length, before + 1)
  const [url, init] = calls.at(-1)
  assert.equal(init.method, 'POST')
  assert.equal(init.keepalive, true)
  const data = await unwrap(url, init)
  assert.equal(data.body, 'beacon-body')

  const nativeBefore = beaconCalls.length
  assert.equal(navigator.sendBeacon('https://other.invalid/beacon', 'plain'), true)
  assert.equal(beaconCalls.length, nativeBefore + 1)
  assert.deepEqual(beaconCalls.at(-1), ['https://other.invalid/beacon', 'plain'])
})

function next(xhr, event) {
  return new Promise((resolve) => xhr.addEventListener(event, resolve, { once: true }))
}

test('XHR 保留回调、请求头、响应类型和重复表单字段', async () => {
  const xhr = new XMLHttpRequest()
  xhr.open('POST', path)
  xhr.responseType = 'json'
  xhr.withCredentials = true
  xhr.overrideMimeType('application/json')
  xhr.setRequestHeader('X-Trace', 'abc')
  xhr.setRequestHeader('content-type', 'application/x-www-form-urlencoded')
  const loaded = next(xhr, 'load')
  assert.equal(xhr.send(new URLSearchParams('a=1&a=2')), undefined)
  assert.throws(() => xhr.send('again'), { name: 'InvalidStateError' })
  assert.throws(() => xhr.setRequestHeader('Foo', 'bar'), { name: 'InvalidStateError' })
  await loaded
  assert.equal(xhr.responseType, 'json')
  assert.equal(xhr.mime, 'application/json')
  assert.equal(xhr.withCredentials, true)
  const [url, init] = calls.at(-1)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.get('content-type'), 'application/jose')
  assert.equal(init.headers.get('X-Trace'), 'abc')
  assert.equal(init.credentials, 'include')
  assert.equal((await unwrap(url, init)).body, 'a=1&a=2')
  assert.deepEqual(xhr.response, { ok: true })
  assert.throws(() => xhr.responseText, { name: 'InvalidStateError' })
})

test('XHR 发送前取消、复用实例、拒绝同步接口请求', async () => {
  const xhr = new XMLHttpRequest()
  assert.throws(() => xhr.open('GET', path, false), { name: 'NotSupportedError' })
  const events = []
  for (const event of ['abort', 'loadend']) xhr.addEventListener(event, () => events.push(event))
  xhr.open('GET', path)
  xhr.send()
  xhr.abort()
  assert.equal(xhr.readyState, 0)
  assert.deepEqual(events, ['abort', 'loadend'])
  const before = calls.length
  xhr.open('GET', '/api/stale')
  xhr.send()
  xhr.open('GET', path)
  const loaded = next(xhr, 'load')
  xhr.send()
  await loaded
  const [url, init] = calls.at(-1)
  assert.equal(init.method, 'POST')
  assert.equal((await unwrap(url, init)).method, 'GET')
  assert.equal(calls.length, before + 1)
  assert.equal(xhr.sends, undefined)
})

test('XHR 加密阶段发生错误或超时时触发相应事件', { timeout: 3000 }, async (t) => {
  const xhr = new XMLHttpRequest()
  xhr.open('GET', '/api/echo?x=' + 'x'.repeat(8192))
  const failed = next(xhr, 'error')
  xhr.send()
  await failed
  assert.equal(xhr.readyState, 4)
  xhr.open('POST', path)
  const timeout = next(xhr, 'timeout')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  xhr.timeout = 100
  xhr.send('hello')
  t.mock.timers.tick(100)
  await timeout
  assert.equal(xhr.sends, undefined)
})

test('Fetch 使用真实业务地址、状态、原始字节及响应头，克隆后各自只能消费一次', async (t) => {
  const bytes = Uint8Array.of(0, 0xff, 128, 65)
  mockReply(t, (request) =>
    reply(request, { body: bytes, status: 422, payload: { type: 'application/octet-stream' } })
  )
  const response = await fetch(path + '#ignored')
  const cloned = response.clone()
  for (const item of [response, cloned]) {
    assert.ok(item instanceof Response)
    assert.equal(item.url, new URL(path, location).href)
    assert.equal(item.status, 422)
    assert.equal(item.statusText, 'Server Message')
    assert.equal(item.ok, false)
    assert.equal(item.headers.get('content-length'), '4')
    assert.equal(item.headers.get('content-type'), 'application/octet-stream')
    assert.equal(item.headers.get('x-trace'), 'response')
    assert.equal(item.headers.has('content-encoding'), false)
    assert.equal(item.headers.has('content-md5'), false)
    assert.deepEqual(new Uint8Array(await item.arrayBuffer()), bytes)
    assert.equal(item.bodyUsed, true)
    await assert.rejects(item.text(), TypeError)
  }
})

test('Fetch 和 Guard.request 可还原中文 JSON、文本、空内容与表单', async (t) => {
  let options
  mockReply(t, (request) => reply(request, options))
  options = { body: '{"商品":"茶"}' }
  assert.deepEqual(await (await fetch(path)).json(), { 商品: '茶' })
  options = { body: '中文测试', payload: { type: 'text/plain;charset=utf-8' } }
  assert.equal(await (await guard.request(path)).text(), '中文测试')
  options = { body: '', payload: { type: '' } }
  const empty = await fetch(path)
  assert.equal(empty.headers.has('Content-Type'), false)
  assert.equal(await empty.text(), '')
  options = { body: 'a=1&a=2', payload: { type: 'application/x-www-form-urlencoded' } }
  assert.deepEqual((await (await fetch(path)).formData()).getAll('a'), ['1', '2'])
})

test('只有无响应体状态和网关空错误允许不带 JWE', async (t) => {
  let status
  mockReply(t, () => new Response(null, { status }))
  for (status of [204, 205, 304, 400, 409, 412, 500, 502]) {
    const res = await fetch(path)
    assert.equal(res.status, status)
    assert.equal(res.body, null)
    assert.equal(await res.text(), '')
  }
  for (status of [200, 201, 302]) await assert.rejects(fetch(path), /响应未通过校验/)
})

test('拒绝明文业务响应、错误算法、篡改密文、跨请求回放及内外状态不一致', async (t) => {
  let handler
  mockReply(t, (data) => handler(data))
  const invalid = async (fn) => {
    handler = fn
    await assert.rejects(fetch(path), /响应未通过校验/)
  }
  for (const status of [200, 401, 503]) await invalid(() => new Response('plaintext', { status }))
  await invalid((data) => reply(data, { headers: { 'Content-Type': 'text/plain' } }))
  await invalid((data) => reply(data, { payload: { nonce: 'wrong' } }))
  await invalid((data) => reply(data, { payload: { status: 201 } }))
  await invalid((data) => reply(data, { payload: { body: 'bad base64' } }))
  await invalid((data) => reply(data, { payload: { body: 'YQ' } }))
  await invalid((data) => reply(data, { payload: { type: 'text/plain\r\nX-Bad: yes' } }))
  await invalid((data) => reply(data, { header: { enc: 'A128CBC-HS256' } }))
  await invalid((data) => reply(data, { header: { alg: 'A256KW' } }))
  await invalid((data) => reply(data, { key: crypto.getRandomValues(new Uint8Array(32)) }))
  await invalid((data) =>
    reply(data, { tamper: (token) => token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A') })
  )
  await invalid((data) => reply(data, { tamper: (token) => token + '=' }))
  let cached
  handler = async (data) => {
    cached = await reply(data)
    return cached.clone()
  }
  await fetch(path)
  await invalid(() => cached)
})

test('网络阶段中止立即生效，超大响应流停止读取', async (t) => {
  let release, started
  const pending = new Promise((resolve) => {
    started = resolve
  })
  mockReply(
    t,
    () =>
      new Promise((resolve) => {
        release = () => resolve(new Response('late'))
        started()
      })
  )
  const ctrl = new AbortController()
  const task = fetch(path, { signal: ctrl.signal })
  await pending
  ctrl.abort()
  await assert.rejects(task, { name: 'AbortError' })
  release()
  let cancelled = false
  respond = () =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(new Uint8Array(16 * 1024 * 1024 + 1))
        },
        cancel() {
          cancelled = true
        }
      })
    )
  await assert.rejects(fetch(path), RangeError)
  assert.ok(cancelled)
})

test('等待页面握手后获取动态公钥，GET 和 POST 全部转为 POST /api/<时间密钥>', async (t) => {
  const previous = { ...routes }
  t.after(() => Object.assign(routes, previous))
  let ready
  routes.ready = new Promise((resolve) => {
    ready = resolve
  })
  const before = calls.length
  const pending = fetch(path)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, before)
  routes.key = '/keys/test'
  ready()
  assert.equal((await pending).url, new URL(path, location).href)
  const xhr = new XMLHttpRequest()
  xhr.open('POST', path)
  const done = next(xhr, 'loadend')
  xhr.send('hello')
  await done
  assert.equal(xhr.responseURL, new URL(path, location).href)
  assert.equal(keys.at(-1), routes.key)
  assert.equal(calls.length, before + 2)
  const seenPaths = new Set()
  for (const [url, init] of calls.slice(before)) {
    assert.match(url.pathname, /^\/api\/[A-Za-z0-9_-]{300,}$/)
    assert.equal(init.method, 'POST')
    assert.equal(url.search, '')
    seenPaths.add(url.pathname)
    const data = await openWire(url, init)
    assert.equal(data.path, '/api/echo')
    assert.equal(new URLSearchParams(data.query).get('a'), 'secret')
  }
  assert.equal(seenPaths.size, 2)
  routes.key = '//other.invalid/public'
  await assert.rejects(fetch(path), /网关路径无效/)
  assert.equal(calls.length, before + 2)
})

test('握手失败或等待中取消时，既不下载公钥也不发送业务请求', { timeout: 3000 }, async (t) => {
  const previous = { ...routes }
  t.after(() => Object.assign(routes, previous))
  const before = calls.length
  const downloads = keyRequests
  routes.key = '/keys/blocked'
  let ready
  routes.ready = new Promise((resolve) => {
    ready = resolve
  })
  const ctrl = new AbortController()
  const pending = fetch(path, { signal: ctrl.signal })
  ctrl.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  ready()
  await new Promise((resolve) => setImmediate(resolve))
  routes.ready = Promise.reject(new Error('页面握手失败'))
  await assert.rejects(fetch(path), /页面握手失败/)
  const xhr = new XMLHttpRequest()
  const events = watch(xhr)
  xhr.open('POST', path)
  const done = next(xhr, 'loadend')
  xhr.send('hello')
  await done
  assert.deepEqual(events, [1, 'loadstart', 4, 'error', 'loadend'])
  assert.equal(keyRequests, downloads)
  assert.equal(calls.length, before)
})

function watch(xhr) {
  const events = []
  for (const event of [
    'readystatechange',
    'loadstart',
    'progress',
    'abort',
    'error',
    'timeout',
    'load',
    'loadend'
  ]) {
    xhr.addEventListener(event, () => events.push(event === 'readystatechange' ? xhr.readyState : event))
  }
  return events
}

test('XHR 还原错误状态的业务数据与响应头，触发完整的成功接收事件，可复用为普通请求', async (t) => {
  mockReply(t, (data) =>
    reply(data, { body: '测试', status: 404, payload: { type: 'text/plain; charset=utf-8' } })
  )
  const xhr = new XMLHttpRequest()
  const events = watch(xhr)
  xhr.open('GET', path)
  const end = next(xhr, 'loadend')
  assert.equal(xhr.getResponseHeader('content-type'), null)
  const snapshots = []
  xhr.addEventListener('readystatechange', () =>
    snapshots.push([xhr.readyState, xhr.status, xhr.responseText])
  )
  xhr.send()
  assert.throws(
    () => {
      xhr.withCredentials = true
    },
    { name: 'InvalidStateError' }
  )
  await end
  assert.deepEqual(events, [1, 'loadstart', 2, 3, 'progress', 4, 'load', 'loadend'])
  assert.deepEqual(snapshots, [
    [2, 404, ''],
    [3, 404, '测试'],
    [4, 404, '测试']
  ])
  assert.equal(xhr.statusText, 'Server Message')
  assert.equal(xhr.responseURL, new URL(path, location).href)
  assert.equal(xhr.response, '测试')
  assert.equal(xhr.getResponseHeader('CONTENT-LENGTH'), '6')
  assert.equal(xhr.getResponseHeader('Content-Type'), 'text/plain; charset=utf-8')
  assert.equal(xhr.getResponseHeader('x-trace'), 'response')
  assert.match(xhr.getAllResponseHeaders(), /x-trace: response\r\n/)
  assert.throws(
    () => {
      xhr.responseType = 'json'
    },
    { name: 'InvalidStateError' }
  )
  xhr.open('GET', '/static/example.txt')
  xhr.send()
  assert.equal(xhr.sends, 1)
  assert.equal(xhr.responseText, 'native')
  assert.equal(xhr.getResponseHeader('content-type'), 'native')
  assert.equal(xhr.getAllResponseHeaders(), 'x-native: yes\r\n')
})

test('XHR 保留 blob、arraybuffer、无效 JSON 和 overrideMimeType 的读取语义', async (t) => {
  const bytes = Uint8Array.of(0, 255, 128, 65)
  mockReply(t, (request) =>
    reply(request, { body: bytes, payload: { type: 'application/octet-stream' } })
  )
  const xhr = new XMLHttpRequest()
  for (const kind of ['arraybuffer', 'blob', 'json', 'text']) {
    xhr.open('GET', path)
    xhr.responseType = kind
    if (kind === 'text') xhr.overrideMimeType('text/plain;charset=iso-8859-1')
    const end = next(xhr, 'loadend')
    xhr.send()
    await end
    assert.equal(xhr.response, xhr.response)
    if (kind !== 'text') assert.throws(() => xhr.responseText, { name: 'InvalidStateError' })
    if (kind === 'blob') {
      assert.equal(xhr.response.type, 'application/octet-stream')
      assert.deepEqual(new Uint8Array(await xhr.response.arrayBuffer()), bytes)
    } else if (kind === 'arraybuffer') assert.deepEqual(new Uint8Array(xhr.response), bytes)
    else if (kind === 'json') assert.equal(xhr.response, null)
    else assert.equal(xhr.responseText, new TextDecoder('iso-8859-1').decode(bytes))
  }
})

test('XHR 认证失败不泄漏明文或响应头，取消和超时只结束一次', async (t) => {
  mockReply(t, () => new Response('plaintext'))
  const xhr = new XMLHttpRequest()
  const events = watch(xhr)
  xhr.open('GET', path)
  let end = next(xhr, 'loadend')
  xhr.send()
  await end
  assert.deepEqual(events, [1, 'loadstart', 4, 'error', 'loadend'])
  assert.equal(xhr.status, 0)
  assert.equal(xhr.responseText, '')
  assert.equal(xhr.getAllResponseHeaders(), '')
  for (const reason of ['abort', 'timeout']) {
    events.length = 0
    let signalStart, complete
    const start = new Promise((resolve) => {
      signalStart = resolve
    })
    respond = () =>
      new Promise((resolve) => {
        complete = resolve
        signalStart()
      })
    xhr.open('GET', path)
    end = next(xhr, 'loadend')
    xhr.send()
    await start
    if (reason === 'abort') xhr.abort()
    else xhr.timeout = 5
    await end
    complete(new Response('late'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(events, [1, 'loadstart', 4, reason, 'loadend'])
    assert.equal(xhr.readyState, reason === 'abort' ? 0 : 4)
  }
})
