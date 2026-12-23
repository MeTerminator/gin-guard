// navigator 核心完整性与跨上下文一致性检测：
// 1. webdriver 与描述符 / native code 反 Hook 检查
// 2. Navigator.prototype 核心属性、方法篡改与常见伪装插件特征
// 3. 只读性 / 补环境可写检测
// 4. Headless / QtWebEngine UA、语言、Cookie 与 top 窗口一致性
// 5. 隐藏 about:blank iframe 跨上下文一致性及 plugins/mimeTypes 结构化克隆反伪造
// 6. 与 Worker 线程返回的 navigator 快照比对
// 7. navigator 指纹摘要（plugins/mimeTypes 明细哈希、硬件与语言信息）

import {
  getOwnDesc,
  getProto,
  hashDigest,
  isNativeFunction,
  safeFnSource,
  safeString
} from './common.js'

const coreNavProps = [
  'userAgent',
  'platform',
  'languages',
  'vendor',
  'plugins',
  'mimeTypes',
  'hardwareConcurrency',
  'maxTouchPoints'
]
const navMethodProps = ['vibrate', 'locks']
const cdcWinRe = /^[a-z]{3}_[a-z0-9]{22}_[a-z]+$/i

function languagesString(value) {
  if (!value) return ''
  try {
    return Array.isArray(value) ? value.join(',') : String(value)
  } catch {
    return ''
  }
}

function mobileFlag(nav) {
  try {
    return nav?.userAgentData ? nav.userAgentData.mobile : '?'
  } catch {
    return '?'
  }
}

function hashPlugins(plugins) {
  if (!plugins || typeof plugins.length !== 'number' || plugins.length === 0) return ''
  const parts = []
  const max = Math.min(plugins.length, 64)
  for (let i = 0; i < max; i++) {
    const p = plugins[i]
    if (!p) continue
    parts.push([safeString(p.name), safeString(p.description), safeString(p.filename), safeString(p.version)].join(','))
  }
  return parts.length ? hashDigest(parts.join('|')) : ''
}

function hashMimeTypes(mimes) {
  if (!mimes || typeof mimes.length !== 'number' || mimes.length === 0) return ''
  const parts = []
  const max = Math.min(mimes.length, 64)
  for (let i = 0; i < max; i++) {
    const m = mimes[i]
    if (!m) continue
    parts.push([safeString(m.type), safeString(m.suffixes), safeString(m.description)].join(','))
  }
  return parts.length ? hashDigest(parts.join('|')) : ''
}

function checkWebdriver(env, nav, ua, flags) {
  const hasWindow = typeof env.window !== 'undefined' && env.window !== null
  if (nav.webdriver === true) flags.add('webdriver_true')

  if (hasWindow) {
    try {
      if (env.window.clientInformation?.webdriver) flags.add('client_info_webdriver')
    } catch {
      /* 忽略异常访问 */
    }
  }

  // Chrome < 89 检查 'webdriver' in navigator。
  const chromeMatch = /Chrome\/(\d+)/.exec(ua)
  if (chromeMatch && parseInt(chromeMatch[1], 10) < 89 && 'webdriver' in nav) {
    flags.add('chrome_legacy_webdriver_prop')
  }

  // 仅在浏览器环境（存在 window）下检查 webdriver 描述符完整性，避免误伤 Node。
  if (!hasWindow) return

  if (getOwnDesc(nav, 'webdriver')) flags.add('webdriver_own_prop')

  const proto = env.Navigator?.prototype ?? getProto(nav)
  const desc = proto ? getOwnDesc(proto, 'webdriver') : undefined
  if (desc) {
    if ('value' in desc) flags.add('webdriver_value_desc')
    if (!isNativeFunction(desc.get)) flags.add('webdriver_getter_non_native')
    return
  }

  // 桌面端现代浏览器缺失 prototype.webdriver 视为异常。
  if (!/Mobile/.test(ua)) {
    const firefoxMatch = /Firefox\/(\d+)/.exec(ua)
    const safariMatch = /Version\/(\d+)[0-9.]+ Safari\/\d+/.exec(ua)
    if (
      (chromeMatch && parseInt(chromeMatch[1], 10) >= 89) ||
      (firefoxMatch && parseInt(firefoxMatch[1], 10) >= 60) ||
      (safariMatch && parseInt(safariMatch[1], 10) >= 12)
    ) {
      flags.add('webdriver_proto_missing')
    }
  }
}

function checkPrototypeAndStealth(env, nav, flags) {
  const hasWindow = typeof env.window !== 'undefined' && env.window !== null
  if (!hasWindow) return

  const proto = env.Navigator?.prototype ?? getProto(nav)
  for (const prop of coreNavProps) {
    if (getOwnDesc(nav, prop)) {
      flags.add('navigator_prop_tampered')
      continue
    }
    const desc = proto ? getOwnDesc(proto, prop) : undefined
    if (!desc) continue
    if ('value' in desc || !isNativeFunction(desc.get)) {
      flags.add('navigator_prop_tampered')
    }
  }

  // 检查 navigator.vibrate / navigator.locks 是否被篡改。
  for (const method of navMethodProps) {
    const desc = getOwnDesc(nav, method)
    if (desc && 'value' in desc && typeof desc.value === 'function' && !isNativeFunction(desc.value)) {
      flags.add('navigator_method_tampered')
      continue
    }
    const protoDesc = proto ? getOwnDesc(proto, method) : undefined
    if (protoDesc) {
      if (typeof protoDesc.value === 'function' && !isNativeFunction(protoDesc.value)) {
        flags.add('navigator_method_tampered')
      } else if (protoDesc.get && !isNativeFunction(protoDesc.get)) {
        flags.add('navigator_method_tampered')
      }
    }
  }

  // 检测常见的 stealth 插件属性伪装签名。
  if (proto) {
    const langDesc = getOwnDesc(proto, 'languages')
    const vendorDesc = getOwnDesc(proto, 'vendor')
    if (langDesc?.get && safeFnSource(langDesc.get).includes("languages || ['en-US', 'en']")) {
      flags.add('stealth_getter_signature')
    }
    if (vendorDesc?.get && safeFnSource(vendorDesc.get).includes("vendor || 'Google Inc.'")) {
      flags.add('stealth_getter_signature')
    }
  }
}

function checkReadOnly(env, nav, flags) {
  const win = env.window
  if (typeof win === 'undefined' || win === null) return

  try {
    const origNav = win.navigator
    win.navigator = 0
    if (win.navigator === 0) {
      win.navigator = origNav
      flags.add('navigator_writable')
    }
  } catch {
    /* 严格模式下只读属性赋值抛 TypeError，属于正常浏览器行为 */
  }

  try {
    if (nav.appName) {
      const origAppName = nav.appName
      nav.appName = 'IE'
      if (nav.appName !== origAppName) {
        nav.appName = origAppName
        flags.add('appname_writable')
      }
    }
  } catch {
    /* 只读属性赋值抛错属正常行为 */
  }
}

function checkBasics(env, nav, ua, flags) {
  if (typeof nav.userAgent !== 'string' || !nav.userAgent) {
    flags.add('ua_invalid_type')
  }
  if (/HeadlessChrome/.test(ua)) flags.add('headless_ua')
  if (/QtWebEngine/.test(ua)) flags.add('qtwebengine_ua')
  if (!Array.isArray(nav.languages) || nav.languages.length === 0) {
    flags.add('languages_missing')
  }
  if (nav.cookieEnabled === false) flags.add('cookie_disabled')

  const win = env.window
  if (typeof win !== 'undefined' && win !== null && win.self !== win.top) {
    try {
      const topUA = win.top?.navigator?.userAgent
      if (typeof topUA === 'string' && topUA !== ua) {
        flags.add('top_ua_mismatch')
      }
    } catch {
      /* 跨域 iframe 访问 top.navigator 会抛出 SecurityError，正常忽略 */
    }
  }
}

function checkCloneable(iframeWin, obj) {
  if (obj === undefined || obj === null || typeof iframeWin.postMessage !== 'function') return false
  try {
    iframeWin.postMessage(obj, '*')
    return true
  } catch {
    return false
  }
}

function hasCdcKey(obj) {
  if (!obj) return false
  try {
    for (const key in obj) {
      if (key.length >= 27 && cdcWinRe.test(key)) return true
    }
  } catch {
    /* 忽略异常属性枚举 */
  }
  return false
}

function checkIframe(env, nav, flags) {
  const doc = env.document
  const win = env.window
  if (!doc || typeof doc.createElement !== 'function' || typeof win === 'undefined' || win === null) {
    return
  }
  const mount = doc.head || doc.body || doc.documentElement
  if (!mount || typeof mount.appendChild !== 'function') return

  let iframe
  try {
    iframe = doc.createElement('iframe')
    if (iframe.style) {
      iframe.style.display = 'none'
      iframe.style.width = '0'
      iframe.style.height = '0'
      iframe.style.visibility = 'hidden'
      iframe.style.position = 'absolute'
      iframe.style.left = '-9999px'
    }
    iframe.src = 'about:blank'
    mount.appendChild(iframe)

    const iWin = iframe.contentWindow
    if (!iWin || iWin === win || iWin.decodeURI === win.decodeURI) {
      flags.add('iframe_window_fake')
      return
    }
    const iNav = iWin.navigator
    if (!iNav) {
      flags.add('iframe_window_fake')
      return
    }

    if (
      iNav.platform !== nav.platform ||
      iNav.userAgent !== nav.userAgent ||
      iNav.hardwareConcurrency !== nav.hardwareConcurrency ||
      languagesString(iNav.languages) !== languagesString(nav.languages) ||
      iNav.maxTouchPoints !== nav.maxTouchPoints ||
      mobileFlag(iNav) !== mobileFlag(nav)
    ) {
      flags.add('iframe_nav_mismatch')
    }
    if (iNav.webdriver) flags.add('iframe_webdriver_true')
    if (Boolean(iNav.webdriver) !== Boolean(nav.webdriver)) {
      flags.add('iframe_webdriver_mismatch')
    }

    // 检查 iframe 中的 ChromeDriver CDC 特征属性。
    if (hasCdcKey(iWin) || hasCdcKey(iWin.document)) {
      flags.add('cdc_marker')
    }

    // 原生 plugins/mimeTypes 对象不可被 postMessage 结构化克隆。
    if (nav.plugins) {
      if (checkCloneable(iWin, nav.plugins)) flags.add('plugins_cloneable')
      else if (nav.plugins.length > 0 && checkCloneable(iWin, nav.plugins[0])) {
        flags.add('plugins_cloneable')
      }
    }
    if (nav.mimeTypes) {
      if (checkCloneable(iWin, nav.mimeTypes)) flags.add('mimetypes_cloneable')
      else if (nav.mimeTypes.length > 0 && checkCloneable(iWin, nav.mimeTypes[0])) {
        flags.add('mimetypes_cloneable')
      }
    }
  } catch {
    /* 若被页面策略阻止创建 iframe，跳过该项以免误伤 */
  } finally {
    try {
      iframe?.parentNode?.removeChild(iframe)
    } catch {
      /* 忽略清理异常 */
    }
  }
}

function extractWorkerNav(w) {
  if (!w || typeof w !== 'object') return null
  if (w.nav && typeof w.nav === 'object') return w.nav
  if ('ua' in w || 'pf' in w || 'hc' in w) return w
  return null
}

function compareWorker(nav, w, flags) {
  const wn = extractWorkerNav(w)
  if (!wn) return
  let workerLangs = ''
  try {
    const parsed = JSON.parse(wn.lgs)
    workerLangs = Array.isArray(parsed) ? parsed.join(',') : safeString(parsed)
  } catch {
    workerLangs = safeString(wn.lgs)
  }
  if (
    wn.ua !== nav.userAgent ||
    wn.hc !== nav.hardwareConcurrency ||
    wn.pf !== nav.platform ||
    workerLangs !== languagesString(nav.languages) ||
    wn.mob !== mobileFlag(nav)
  ) {
    flags.add('worker_nav_mismatch')
  }
}

export async function collectNavigator(env = globalThis, workerData = null) {
  const nav = env.navigator
  const flags = new Set()
  if (!nav || typeof nav !== 'object') {
    return {
      ua: '',
      pf: '',
      appName: '',
      lang: '',
      langs: '',
      hc: 0,
      mtp: 0,
      ce: false,
      wdIn: false,
      batIn: false,
      pCnt: 0,
      mCnt: 0,
      pHash: '',
      mHash: '',
      mob: '?',
      fp: hashDigest('missing'),
      flags: ['ua_invalid_type']
    }
  }

  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : ''
  checkBasics(env, nav, ua, flags)
  checkWebdriver(env, nav, ua, flags)
  checkPrototypeAndStealth(env, nav, flags)
  checkReadOnly(env, nav, flags)
  checkIframe(env, nav, flags)
  compareWorker(nav, workerData, flags)

  const pf = safeString(nav.platform)
  const appName = safeString(nav.appName)
  const lang = safeString(nav.language)
  const langs = languagesString(nav.languages)
  const hc = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : 0
  const mtp =
    typeof nav.maxTouchPoints === 'number'
      ? nav.maxTouchPoints
      : typeof nav.msMaxTouchPoints === 'number'
        ? nav.msMaxTouchPoints
        : 0
  const ce = nav.cookieEnabled !== false
  const wdIn = 'webdriver' in nav
  const batIn = 'getBattery' in nav
  const pCnt = typeof nav.plugins?.length === 'number' ? nav.plugins.length : 0
  const mCnt = typeof nav.mimeTypes?.length === 'number' ? nav.mimeTypes.length : 0
  const pHash = hashPlugins(nav.plugins)
  const mHash = hashMimeTypes(nav.mimeTypes)
  const mob = safeString(mobileFlag(nav))
  const brave = Boolean(nav.brave?.isBrave)
  const cpuClass = safeString(nav.cpuClass)
  const oscpu = safeString(nav.oscpu)
  const dnt = safeString(nav.doNotTrack ?? nav.msDoNotTrack)

  const fp = hashDigest(
    [ua, pf, appName, lang, langs, hc, mtp, ce, wdIn, batIn, pCnt, mCnt, pHash, mHash, mob, brave, cpuClass, oscpu, dnt].join('|')
  )

  return {
    ua,
    pf,
    appName,
    lang,
    langs,
    hc,
    mtp,
    ce,
    wdIn,
    batIn,
    pCnt,
    mCnt,
    pHash,
    mHash,
    mob,
    fp,
    flags: [...flags]
  }
}
