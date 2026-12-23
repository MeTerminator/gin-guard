import { CompactEncrypt, compactDecrypt, importJWK, base64url } from 'jose'
import { bootstrap, readClient, routes } from './page.js'
import { collectFullEnv, startProbes } from './checks/registry.js'

// 只保护当前站点的 /api/。第三方请求、静态资源和取公钥的请求都不应进入加密流程。
const installed = Symbol.for('gin-guard.installed')
const originalFetch = globalThis[installed]?.fetch ?? globalThis.fetch.bind(globalThis)
const maxBytes = 2 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const maxResponse = 8 * 1024 * 1024
const maxEnvelope = 16 * 1024 * 1024
const maxQuery = 8192
const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const bodylessMethods = new Set(['GET', 'HEAD'])
let current

function target(input) {
  const base = globalThis.document?.baseURI || location.href
  const url = new URL(input instanceof Request ? input.url : input, base)
  return url.origin === location.origin && url.pathname.startsWith('/api/') ? url : null
}

// 入口只能是本站绝对路径。页面中的 <base> 不能改变公钥来源或密文发往的站点。
function endpoint(path) {
  const url = new URL(path, location.origin)
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    url.origin !== location.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError('网关路径无效')
  return url
}

// 同一时间发出的请求复用一次公钥下载。使用原始 fetch，不会再次触发钩子。
async function publicKey() {
  const url = endpoint(routes.key || '/guard/key')
  if (!current || current.url !== url.href || Date.now() >= current.until) {
    const pending = originalFetch(url, { mode: 'same-origin', redirect: 'error' })
      .then((response) => {
        if (!response.ok) throw Error('获取公钥失败')
        return response.json()
      })
      .then((jwk) => importJWK(jwk, 'RSA-OAEP-256'))
      .catch((error) => {
        if (current?.pending === pending) current = undefined
        throw error
      })
    current = { url: url.href, pending, until: Date.now() + 60000 }
  }
  return current.pending
}

// FormData 由浏览器自动编码。保留完整的 boundary 和原始字节，不能把文件按文本解码。
function base64(bytes) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

// 同时约束请求和响应。不依赖可能缺失或与解压后大小不符的 Content-Length。
async function bodyBytes(message, signal, limit) {
  signal.throwIfAborted()
  if (!message.body) return new Uint8Array()
  const reader = message.body.getReader()
  const chunks = []
  let size = 0
  const cancel = () => {
    reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.length
      if (size > limit) {
        cancel()
        throw new RangeError(
          message instanceof Request ? '请求体超出 2 MiB 上限' : '响应密文超出 16 MiB 上限'
        )
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

async function addBody(payload, req) {
  payload.type = req.headers.get('Content-Type') || ''
  const bytes = await bodyBytes(req, req.signal, maxBytes)
  const mime = payload.type.split(';')[0].trim().toLowerCase()
  if (
    !bytes.length ||
    ['', 'application/json', 'application/x-www-form-urlencoded', 'text/plain'].includes(mime)
  ) {
    try {
      // fatal 可避免把无效的 UTF-8 悄悄替换成乱码，ignoreBOM 保留开头的原始字节。
      payload.body = decoder.decode(bytes)
      return
    } catch {
      // 非 UTF-8 内容走下方二进制分支。
    }
  }
  payload.encoding = 'base64'
  payload.body = base64(bytes)
}

// Fetch 和 XHR 只共享这一份协议实现。所有请求统一转为 POST /api/<时间加密密钥>，
// 真实方法、路径、查询参数和请求体都装入加密后的 POST 请求体中。
async function seal(url, req) {
  req.signal.throwIfAborted()
  if (!allowedMethods.has(req.method)) throw new TypeError('受保护接口不支持该 HTTP 方法')
  const query = url.searchParams.toString()
  if (query.length > maxQuery) throw new RangeError('GET 查询参数超出 8192 字节上限')
  const payload = { method: req.method, path: url.pathname, query }
  if (!bodylessMethods.has(req.method)) await addBody(payload, req)

  // SDK 同步安装时，页面 meta 可能还在解密。握手完成前不允许发送请求。
  await routes.ready
  req.signal.throwIfAborted()
  const key = await publicKey()
  req.signal.throwIfAborted()
  payload.env = await collectFullEnv()
  req.signal.throwIfAborted()

  const time = Date.now()
  const nonceBytes = crypto.getRandomValues(new Uint8Array(16))
  const reqKey = crypto.getRandomValues(new Uint8Array(32))
  // 每次生成独立的 256 位回包密钥，通过请求 JWE 交给网关，不写入 URL、请求头或共享缓存。
  const responseKey = crypto.getRandomValues(new Uint8Array(32))
  const keyPacket = new Uint8Array(57)
  const nonce = base64url.encode(nonceBytes)
  payload.client = readClient()
  payload.nonce = nonce
  payload.time = time
  payload.responseKey = base64url.encode(responseKey)

  try {
    // 版本(1) + 毫秒时间戳(大端 uint64, 8) + nonce(16) + reqKey(32)
    keyPacket[0] = 1
    const view = new DataView(keyPacket.buffer)
    view.setUint32(1, Math.floor(time / 4294967296), false)
    view.setUint32(5, time >>> 0, false)
    keyPacket.set(nonceBytes, 9)
    keyPacket.set(reqKey, 25)

    const encryptedKey = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, keyPacket)
    req.signal.throwIfAborted()
    const pathToken = base64url.encode(new Uint8Array(encryptedKey))

    const token = await new CompactEncrypt(encoder.encode(JSON.stringify(payload)))
      .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
      .encrypt(reqKey)
    req.signal.throwIfAborted()
    if (token.length > maxBytes) throw new RangeError('POST 密文超出 2 MiB 上限')

    return { wire: endpoint('/api/' + pathToken), body: token, nonce, responseKey }
  } catch (error) {
    responseKey.fill(0)
    throw error
  } finally {
    reqKey.fill(0)
    keyPacket.fill(0)
  }
}

// 将路径恢复为业务 URL，clone() 也保留同样的信息。
function originalURL(response, url, type) {
  Object.defineProperties(response, {
    url: { value: url },
    type: { value: type },
    clone: {
      value() {
        return originalURL(Response.prototype.clone.call(this), url, type)
      }
    }
  })
  return response
}

function invalidReply() {
  return new TypeError('受保护接口的响应未通过校验')
}

// Compact JWE 使用无填充 Base64URL。拒绝末尾多余位不同却能解出同一组字节的非规范编码。
// 算法限制、认证和解密由 jose 负责。
function canonicalSegment(value) {
  const tail = value.length % 4
  if (!value || tail === 1 || /[^A-Za-z0-9_-]/.test(value)) return false
  if (!tail) return true
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  return (alphabet.indexOf(value.at(-1)) & (tail === 2 ? 15 : 3)) === 0
}

async function openReply(bytes, status, sealed) {
  const token = decoder.decode(bytes)
  const parts = token.split('.', 6)
  if (parts.length !== 5 || parts[1] !== '' || ![0, 2, 3, 4].every((i) => canonicalSegment(parts[i]))) {
    throw invalidReply()
  }
  const { plaintext } = await compactDecrypt(token, sealed.responseKey, {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM']
  })
  const data = JSON.parse(decoder.decode(plaintext))
  if (
    data?.nonce !== sealed.nonce ||
    data.status !== status ||
    typeof data.type !== 'string' ||
    typeof data.body !== 'string' ||
    data.body.length > 4 * Math.ceil(maxResponse / 3)
  )
    throw invalidReply()

  // 内层是标准 Base64，按原始字节恢复，图片和任意二进制不经过 UTF-8 解码。
  const binary = atob(data.body)
  if (binary.length > maxResponse || btoa(binary) !== data.body) throw invalidReply()
  const body = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) body[i] = binary.charCodeAt(i)
  return { type: data.type, body }
}

async function unseal(response, req, sealed) {
  const { status, statusText } = response
  const bytes = await bodyBytes(response, req.signal, maxEnvelope)
  const headers = new Headers(response.headers)
  const noBody = [204, 205, 304].includes(status)
  let body = null
  if (bytes.length) {
    const mime = headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    if (noBody || mime !== 'application/jose') throw invalidReply()
    try {
      const reply = await openReply(bytes, status, sealed)
      body = reply.body
      if (reply.type) headers.set('Content-Type', reply.type)
      else headers.delete('Content-Type')
    } catch {
      throw invalidReply()
    }
  } else {
    // 204/205/304 没有响应体。网关在解密请求前也可能直接返回空的 4xx/5xx。
    if (!noBody && !(status >= 400 && status <= 599)) throw invalidReply()
    headers.delete('Content-Type')
  }
  req.signal.throwIfAborted()
  // 密文长度、压缩方式和摘要不适用于还原后的数据。业务自定义头继续保留。
  for (const name of [
    'Content-Encoding',
    'Content-Length',
    'Content-Digest',
    'Digest',
    'Content-MD5',
    'Set-Cookie',
    'Set-Cookie2'
  ]) {
    headers.delete(name)
  }
  if (body) headers.set('Content-Length', String(body.byteLength))
  const rebuilt = new Response(body, { status, statusText, headers })
  return originalURL(rebuilt, req.url.split('#')[0], response.type)
}

async function exchange(url, req) {
  const sealed = await seal(url, req)
  try {
    req.signal.throwIfAborted()
    const headers = new Headers(req.headers)
    headers.set('Content-Type', 'application/jose')
    const response = await originalFetch(sealed.wire, {
      method: 'POST',
      headers,
      body: sealed.body,
      signal: req.signal,
      credentials: req.credentials,
      cache: req.cache,
      keepalive: req.keepalive,
      referrer: req.referrer,
      referrerPolicy: req.referrerPolicy,
      integrity: req.integrity,
      mode: 'same-origin',
      redirect: 'error'
    })
    return await unseal(response, req, sealed)
  } finally {
    sealed.responseKey.fill(0)
  }
}

async function encryptedFetch(url, input, init) {
  // 等待公钥、网络和 Web Crypto 时均响应 abort。取消一个请求不会中断其他请求的公钥下载。
  const req = new Request(input instanceof Request ? input : url, init)
  const { signal } = req
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    exchange(url, req)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

// 兼容旧页面主动调用 Guard.request 的写法。对象仍按 JSON 处理，且不会被二次加密。
export async function request(input, { method = 'GET', body, headers, signal } = {}) {
  const url = target(input)
  if (!url) throw new TypeError('仅支持同源 /api/ 请求')
  const upper = method.toUpperCase()
  const options = { method: upper, headers: new Headers(headers), signal }
  if (!bodylessMethods.has(upper)) {
    if (body instanceof URLSearchParams) {
      options.headers.set('Content-Type', 'application/x-www-form-urlencoded')
      options.body = body
    } else if (body !== undefined || upper === 'POST') {
      options.headers.set('Content-Type', 'application/json')
      options.body = JSON.stringify(body ?? null)
    }
  } else if (body !== undefined) throw new TypeError(`${upper} 不支持请求体`)
  return encryptedFetch(url, url, options)
}

// 仅在解密完成后转换 XHR 响应。二进制缓冲区、JSON 和文档按需生成，重复读取返回同一个对象。
function xhrValue(xhr, state, kind) {
  if (kind === '' || kind === 'text') {
    if (state.readyState < 3 || !state.bytes) return ''
    if (state.text === undefined) {
      const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(state.mime || state.type)?.[1]
      let reader
      try {
        reader = new TextDecoder(charset)
      } catch {
        reader = new TextDecoder()
      }
      state.text = reader.decode(state.bytes)
    }
    return state.text
  }
  if (state.readyState !== 4 || !state.bytes) return null
  if (state.value !== undefined) return state.value
  const mime = (state.mime || state.type).split(';')[0].trim().toLowerCase()
  let value = null
  if (kind === 'json') {
    try {
      value = JSON.parse(new TextDecoder().decode(state.bytes))
    } catch {
      /* 原生 XHR 对无效 JSON 返回 null */
    }
  } else if (kind === 'arraybuffer') value = state.bytes.buffer
  else if (kind === 'blob') value = new Blob([state.bytes], { type: state.mime || state.type })
  else if (kind === 'document' && typeof DOMParser !== 'undefined') {
    const html = mime === 'text/html' && xhr.responseType === 'document'
    if (html || /(?:\/|\+)xml$/.test(mime)) {
      const doc = new DOMParser().parseFromString(
        xhrValue(xhr, state, 'text'),
        html ? 'text/html' : 'application/xml'
      )
      if (html || !doc.querySelector('parsererror')) value = doc
    }
  }
  state.value = value
  return value
}

// 只在受保护的请求上模拟状态机。保留真正的 XMLHttpRequest 实例、用户事件监听器和原生参数校验。
// 非 API 请求仍调用浏览器原有方法。每次 open 都会取消旧任务，防止旧响应覆盖新请求。
function hookXHR(proto) {
  const states = new WeakMap()
  const {
    open,
    send,
    abort,
    setRequestHeader,
    overrideMimeType,
    getResponseHeader,
    getAllResponseHeaders
  } = proto
  const invalid = () => new DOMException('当前请求状态不允许此操作', 'InvalidStateError')
  const active = (xhr, state) => states.get(xhr) === state && state.phase === 'sending'

  // 网络由 Fetch 负责。仅在当前实例上覆盖只读响应字段，下次 open 时恢复原始属性。
  function expose(xhr, state) {
    const getters = {
      readyState: () => state.readyState,
      status: () => state.reply?.status ?? 0,
      statusText: () => state.reply?.statusText ?? '',
      responseURL: () => state.reply?.url ?? '',
      response: () => xhrValue(xhr, state, xhr.responseType),
      responseText: () => {
        if (xhr.responseType && xhr.responseType !== 'text') throw invalid()
        return xhrValue(xhr, state, 'text')
      },
      responseXML: () => {
        if (xhr.responseType && xhr.responseType !== 'document') throw invalid()
        return xhrValue(xhr, state, 'document')
      }
    }
    for (const [field, get] of Object.entries(getters)) {
      state.originals.set(field, Object.getOwnPropertyDescriptor(xhr, field))
      Object.defineProperty(xhr, field, { configurable: true, get })
    }
  }

  function release(xhr, state) {
    states.delete(xhr)
    clearTimeout(state.timer)
    state.controller.abort()
    for (const [field, descriptor] of state.originals) {
      if (descriptor) Object.defineProperty(xhr, field, descriptor)
      else delete xhr[field]
    }
  }

  proto.open = function (method, input, ...args) {
    const url = target(input)
    if (url && args.length && args[0] !== undefined && !args[0]) {
      throw new DOMException('Web Crypto 需要异步请求，同步 XHR 无法加密', 'NotSupportedError')
    }
    const previous = states.get(this)
    if (previous) release(this, previous)
    const state = url && {
      method: String(method).toUpperCase(),
      url,
      headers: [],
      phase: 'open',
      readyState: 1,
      controller: new AbortController(),
      originals: new Map()
    }
    if (state) states.set(this, state)
    // 已完成的模拟请求在浏览器内部仍是 OPENED。复用时若浏览器没派发状态变化，则补发一次。
    const reopen = previous && previous.readyState !== 1
    let observed = false
    const mark = () => {
      observed = true
    }
    if (reopen) this.addEventListener('readystatechange', mark)
    try {
      open.apply(this, [method, url ? url.origin + url.pathname : input].concat(args))
    } catch (error) {
      if (state) release(this, state)
      throw error
    } finally {
      if (reopen) this.removeEventListener('readystatechange', mark)
    }
    if (reopen && !observed) this.dispatchEvent(new Event('readystatechange'))
  }

  proto.setRequestHeader = function (name, value) {
    const state = states.get(this)
    if (!state) return setRequestHeader.call(this, name, value)
    if (state.phase !== 'open') throw invalid()
    setRequestHeader.call(this, name, value)
    state.headers.push([String(name), String(value)])
  }

  proto.overrideMimeType = function (mime) {
    const state = states.get(this)
    if (state?.readyState >= 3) throw invalid()
    const result = overrideMimeType.call(this, mime)
    if (state) state.mime = String(mime)
    return result
  }

  proto.getResponseHeader = function (name) {
    const state = states.get(this)
    if (!state) return getResponseHeader.call(this, name)
    return state.reply?.headers.get(name) ?? null
  }

  proto.getAllResponseHeaders = function () {
    const state = states.get(this)
    if (!state) return getAllResponseHeaders.call(this)
    if (!state.reply) return ''
    let headers = ''
    for (const [name, value] of state.reply.headers) headers += name + ': ' + value + '\r\n'
    return headers
  }

  function progress(xhr, state, type) {
    const size = state.bytes?.byteLength ?? 0
    xhr.dispatchEvent(new ProgressEvent(type, { lengthComputable: size > 0, loaded: size, total: size }))
  }

  function change(xhr, state, next) {
    state.readyState = next
    xhr.dispatchEvent(new Event('readystatechange'))
  }

  function finish(xhr, state, event) {
    if (!active(xhr, state)) return
    clearTimeout(state.timer)
    state.phase = 'done'
    if (event !== 'load') {
      state.controller.abort()
      state.reply = state.bytes = null
    }
    change(xhr, state, 4)
    // 业务代码可能在事件回调里再次 open；旧事件不能再影响新请求。
    if (states.get(xhr) === state) progress(xhr, state, event)
    if (states.get(xhr) === state) progress(xhr, state, 'loadend')
    if (event === 'abort') state.readyState = 0
  }

  proto.abort = function () {
    const state = states.get(this)
    if (!state) return abort.call(this)
    if (active(this, state)) return finish(this, state, 'abort')
    if (state.phase === 'done') {
      state.readyState = 0
      state.reply = state.bytes = null
    } else abort.call(this)
  }

  function schedule(xhr, state) {
    clearTimeout(state.timer)
    if (!xhr.timeout) return
    const elapsed = performance.now() - state.started
    state.timer = setTimeout(() => finish(xhr, state, 'timeout'), Math.max(0, xhr.timeout - elapsed))
  }

  // 维持原生属性的赋值规则，修改 timeout 时从原 send 时间起算。
  for (const field of ['responseType', 'withCredentials', 'timeout']) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, field)
    if (!descriptor?.set || !descriptor.configurable) continue
    Object.defineProperty(proto, field, {
      ...descriptor,
      set(value) {
        const state = states.get(this)
        if (field === 'responseType' && state?.readyState >= 3) throw invalid()
        if (field === 'withCredentials' && state && state.phase !== 'open' && state.readyState)
          throw invalid()
        descriptor.set.call(this, value)
        if (field === 'timeout' && state && active(this, state)) schedule(this, state)
      }
    })
  }

  async function transmit(xhr, state, body) {
    const { url, method, headers, controller } = state
    const reply = await encryptedFetch(url, url, {
      method,
      headers,
      signal: controller.signal,
      body: bodylessMethods.has(method) ? null : body,
      credentials: xhr.withCredentials ? 'include' : 'same-origin'
    })
    const bytes = new Uint8Array(await reply.arrayBuffer())
    if (!active(xhr, state)) return
    state.reply = reply
    state.type = reply.headers.get('Content-Type') || ''
    state.bytes = bytes
    change(xhr, state, 2)
    // JWE 需要整包认证，只有认证通过后才会产生一次可见的下载进度。
    if (bytes.length && active(xhr, state)) {
      change(xhr, state, 3)
      if (active(xhr, state)) progress(xhr, state, 'progress')
    }
    finish(xhr, state, 'load')
  }

  proto.send = function (body = null) {
    const state = states.get(this)
    if (!state) return send.call(this, body)
    if (state.phase !== 'open') throw invalid()
    expose(this, state)
    state.phase = 'sending'
    state.started = performance.now()
    schedule(this, state)
    progress(this, state, 'loadstart')
    if (active(this, state)) transmit(this, state, body).catch(() => finish(this, state, 'error'))
  }
}

function hookBeacon() {
  const nav = globalThis.navigator
  if (!nav || typeof nav.sendBeacon !== 'function') return
  const origBeacon = nav.sendBeacon.bind(nav)
  const patched = function (input, data) {
    const url = target(input)
    if (!url) return origBeacon(input, data)
    encryptedFetch(url, url, {
      method: 'POST',
      body: data ?? '',
      keepalive: true
    }).catch(() => {})
    return true
  }
  try {
    Object.defineProperty(nav, 'sendBeacon', {
      configurable: true,
      writable: true,
      value: patched
    })
  } catch {
    try {
      nav.sendBeacon = patched
    } catch {
      /* 只读环境下跳过 sendBeacon 接管 */
    }
  }
}

// 同一页面多次加载 SDK 时只安装一次。保留原始 fetch 供显式 API 和公钥下载使用。
export function install() {
  if (globalThis[installed]) return
  // 同一页面的多个业务脚本会各自创建 VM。源码兼容模式通过这张弱表共享
  // 函数区间，页面关闭或函数回收后自动释放。保护模式下表中没有源码。
  globalThis[installed] = { fetch: originalFetch, functionSources: new WeakMap() }
  globalThis.fetch = async function (input, init) {
    const url = target(input)
    // 显式传递 init，避免多轮混淆改写展开参数时丢失请求配置。
    if (!url) return originalFetch(input, init)
    return encryptedFetch(url, input, init)
  }
  if (globalThis.XMLHttpRequest) hookXHR(XMLHttpRequest.prototype)
  hookBeacon()
  // 蜜罐 DOM 与 CDP 端口探测由 page.js 在确认是 200 业务页面后挂载，避免污染 412 验证页的空 body。
  startProbes()
}

// 只有网关已签发页面凭据时才自动接管；挑战页由 bootstrap 负责下一步。
if (typeof document !== 'undefined' && bootstrap() === 'ready') install()
