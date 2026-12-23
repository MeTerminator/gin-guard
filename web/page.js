import { collectFullEnv, installPageHooks } from './checks/registry.js'

export const routes = { key: '', ready: Promise.resolve(), challenge: false }

// 专用的页面挑战解释器。它只能操作字节，不能解释 JavaScript 或访问页面。
// 挑战公开可见，真正决定 O/P 是否配对的是 Go 服务和 Redis。
const rotate = (byte, bits) => ((byte << bits % 8) | (byte >>> (8 - (bits % 8)))) & 255

// 外层是寄存器机。每条指令占两个字节，参数作用于整个字节数组。
// 各层都带自己的操作码表，执行结果是下一层的指令和数据。
function unpack(frame) {
  const [xor, add, rol, reverse, count] = frame
  const data = frame.slice(5 + count * 2)
  for (let i = 0; i < count; i++) {
    const op = frame[5 + i * 2],
      arg = frame[6 + i * 2]
    if (op === reverse) {
      data.reverse()
      continue
    }
    for (let j = 0; j < data.length; j++) {
      if (op === xor) data[j] ^= arg
      else if (op === add) data[j] += arg
      else if (op === rol) data[j] = rotate(data[j], arg)
      else throw Error('未知的页面指令')
    }
  }
  return data
}

// 内层是栈机。先压入操作数，算出一个字节再输出，最终得到 32 字节的 P。
function runStack(code) {
  const [push, xor, add, emit] = code
  const stack = [],
    bytes = []
  for (let pc = 4; pc < code.length; ) {
    const op = code[pc++]
    if (op === push) stack.push(code[pc++])
    else if (op === xor) stack.push(stack.pop() ^ stack.pop())
    else if (op === add) stack.push((stack.pop() + stack.pop()) & 255)
    else if (op === emit) bytes.push(stack.pop())
    else throw Error('未知的栈指令')
  }
  if (stack.length || bytes.length !== 32) throw Error('页面指令不完整')
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

// 多个标签页共享 Cookie，每次加密时重新读取，不能缓存首次打开页面时的值。
export function readClient() {
  if (typeof document === 'undefined') return ''
  return (
    document.cookie
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('GuardP='))
      ?.slice(7) || ''
  )
}

// 同步 SDK 与它前面紧邻的 meta 配对，避免依赖固定 name 或误读业务页面的 meta。
function validAlias(value) {
  return typeof value === 'string' && /^\/~[A-Za-z0-9_-]+$/.test(value)
}

async function openPage(meta) {
  const name = meta.name
  const token = meta.content
  if (!validAlias('/~' + name) || name.length > 1024 || token.length > 4096) {
    throw Error('页面参数无效')
  }
  // 页面密钥经本站的临时票据取回，必须带上浏览器的 HttpOnly Cookie。
  // 使用当前源作为基准，禁止重定向，页面的 base 元素不能将请求送到第三方。
  const response = await fetch(new URL('/~' + name, location.origin), {
    credentials: 'same-origin',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error'
  })
  if (!response.ok) throw Error('页面票据已过期，请重新加载')
  const keyBytes = await response.arrayBuffer()
  if (keyBytes.byteLength !== 32) throw Error('页面密钥无效')
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt'])
  const envelope = Uint8Array.from(atob(token), (c) => c.charCodeAt(0))
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: envelope.subarray(0, 12),
      additionalData: new TextEncoder().encode(name)
    },
    key,
    envelope.subarray(12)
  )
  const [program, keyPath, verifyPath] = JSON.parse(new TextDecoder().decode(plain))
  if (!validAlias(keyPath) || (verifyPath !== undefined && !validAlias(verifyPath))) {
    throw Error('页面地址无效')
  }
  routes.key = keyPath
  return accept(program, keyBytes, verifyPath)
}

export function bootstrap() {
  const meta = document.currentScript?.previousElementSibling
  if (meta?.tagName === 'META' && /^[A-Za-z0-9_-]{100,1024}$/.test(meta.name)) {
    // 先安装同步钩子，排队等待认证完成。认证失败后保持拒绝状态，不能改走明文。
    routes.ready = openPage(meta)
    routes.ready.catch(() => console.error('页面验证失败，请刷新页面'))
    return 'ready'
  }
  // 独立调用旧版 InjectHTML 时可继续使用原有的三参数接入方式。
  const legacy = document.querySelector('meta[name="guard-page"]')
  return legacy ? accept(legacy.content) : 'absent'
}

async function attestChallenge(keyBytes, verifyPath, client) {
  const env = await collectFullEnv()
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plaintext = new TextEncoder().encode(JSON.stringify({ client, env }))
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: new TextEncoder().encode(verifyPath)
      },
      key,
      plaintext
    )
  )
  const packet = new Uint8Array(iv.length + ciphertext.length)
  packet.set(iv, 0)
  packet.set(ciphertext, iv.length)
  const resp = await fetch(new URL(verifyPath, location.origin), {
    method: 'POST',
    credentials: 'same-origin',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: packet
  })
  if (!resp.ok) throw Error('环境验证未通过')
}

async function accept(token, keyBytes, verifyPath) {
  const frame = Uint8Array.from(atob(token), (c) => c.charCodeAt(0))
  if (frame.length > 2048 || frame.length < 3) throw Error('页面协议版本不匹配')
  const depth = frame[0] === 1 ? 3 : frame[2]
  if ((frame[0] !== 1 && frame[0] !== 2) || depth < 1 || depth > 10) throw Error('页面层数无效')
  let code = frame.subarray(frame[0] === 1 ? 2 : 3)
  for (let i = 1; i < depth; i++) code = unpack(code)
  const client = runStack(code)
  const isChallenge = frame[1] === 1
  routes.challenge = isChallenge
  if (isChallenge && verifyPath && keyBytes) {
    // 412 阶段先完成环境核验并激活 GuardP；失败时不写 Cookie 也不刷新页面。
    await attestChallenge(keyBytes, verifyPath, client)
  }
  // 服务器会检查 P 和 HttpOnly 的 O 是否成对。JavaScript 不需要也无法读取 O。
  const secure = location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = 'GuardP=' + client + '; Path=/; Max-Age=28800; SameSite=Lax' + secure
  if (readClient() !== client) throw Error('请允许本站使用 Cookie 后刷新页面')
  const marker = 'gin-guard:challenge'
  if (isChallenge) {
    // 只在 412 挑战页自动重载一次。禁用 Cookie 或网关配置错误时避免无限刷新。
    try {
      const last = Number(sessionStorage.getItem(marker))
      if (Date.now() - last < 10000) throw Error('重复挑战')
      sessionStorage.setItem(marker, String(Date.now()))
    } catch {
      return 'challenge'
    }
    location.reload()
    return 'challenge'
  }
  try {
    sessionStorage.removeItem(marker)
  } catch {
    /* 已验证页面仍可使用 */
  }
  installPageHooks()
  return 'ready'
}
