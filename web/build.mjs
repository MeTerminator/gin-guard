// 按启用模块在构建期生成虚拟检测注册表并打包为 public/guard.js。
// 未启用的检测模块不会出现在 import 语句或最终打包产物中。

import esbuild from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYAML } from 'yaml'

export const ALL_CHECKS = [
  'navigator',
  'automation',
  'emulation',
  'devtools',
  'antihook',
  'canvas',
  'fingerprint',
  'honeypot',
  'behavior',
  'cdp_port',
  'anti_debug'
]

export const DEFAULT_CHECKS = ALL_CHECKS.filter((name) => name !== 'cdp_port')

const CHECK_SET = new Set(ALL_CHECKS)
const DEFAULT_SET = new Set(DEFAULT_CHECKS)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(__dirname, 'client.js')
const checksDir = path.join(__dirname, 'checks')
const registryPath = path.join(checksDir, 'registry.js')

export function normalizeChecks(checks) {
  if (!Array.isArray(checks)) {
    throw new TypeError('checks 必须是模块名数组')
  }
  const seen = new Set()
  for (const name of checks) {
    if (typeof name !== 'string' || !CHECK_SET.has(name)) {
      throw new Error(`未知检测模块：${name}`)
    }
    seen.add(name)
  }
  return ALL_CHECKS.filter((name) => seen.has(name))
}

export function parseChecksEnv(raw) {
  if (raw === undefined || raw === null) return [...DEFAULT_CHECKS]
  const trimmed = String(raw).trim()
  if (trimmed === '') return [...DEFAULT_CHECKS]
  if (trimmed === 'none') return []
  const items = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return normalizeChecks(items)
}

export async function loadChecksFromYAML(configPath) {
  const text = await readFile(configPath, 'utf8')
  const doc = parseYAML(text)
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return [...DEFAULT_CHECKS]
  }
  if (!('checks' in doc)) {
    return [...DEFAULT_CHECKS]
  }
  const checksObj = doc.checks
  if (!checksObj || typeof checksObj !== 'object' || Array.isArray(checksObj)) {
    throw new Error('checks 配置必须是键值对象')
  }
  for (const key of Object.keys(checksObj)) {
    if (!CHECK_SET.has(key)) {
      throw new Error(`未知检测模块：${key}`)
    }
    if (typeof checksObj[key] !== 'boolean') {
      throw new Error(`检测模块 ${key} 必须是布尔值`)
    }
  }
  return ALL_CHECKS.filter((name) => (name in checksObj ? checksObj[name] : DEFAULT_SET.has(name)))
}

function buildWorkerSource(hasNav, hasFp) {
  const parts = ['try{var r={};']
  if (hasNav) {
    parts.push(
      'r.nav={ua:navigator.userAgent,hc:navigator.hardwareConcurrency,pf:navigator.platform,' +
        'mob:navigator.userAgentData?navigator.userAgentData.mobile:"?",lgs:JSON.stringify(navigator.languages)};'
    )
  }
  if (hasFp) {
    parts.push(
      'var g="?";' +
        'if(typeof OffscreenCanvas==="function"){var c=new OffscreenCanvas(1,1);' +
        'if(c.getContext){var gl=c.getContext("webgl");' +
        'if(gl&&gl.getExtension&&gl.getParameter){var d=gl.getExtension("WEBGL_debug_renderer_info");' +
        'if(d)g=gl.getParameter(d.UNMASKED_VENDOR_WEBGL)+","+gl.getParameter(d.UNMASKED_RENDERER_WEBGL);}}}' +
        'r.webgl=g;' +
        'var t="?";' +
        'if(typeof Intl!=="undefined"&&Intl.DateTimeFormat){var o=Intl.DateTimeFormat().resolvedOptions();' +
        'if(o&&o.timeZone)t=o.timeZone;}' +
        'r.tz=t;'
    )
  }
  parts.push('self.postMessage(r);}catch(e){self.postMessage(null)}')
  return parts.join('')
}

export function generateRegistrySource(enabledChecks = ALL_CHECKS, variant = '') {
  const list = normalizeChecks(enabledChecks)
  const has = (name) => list.includes(name)
  const hasNav = has('navigator')
  const hasFp = has('fingerprint')
  const needWorker = hasNav || hasFp

  const imports = []
  const startCalls = []
  const pageHookCalls = []
  const syncCollectors = Array(7).fill("null")
  const resultLines = []

  if (needWorker) {
    imports.push("import { startWorkerProbe, getWorkerProbe } from './worker.js'")
    startCalls.push('  startWorkerProbe(workerSource)')
  }
  if (hasNav) {
    imports.push("import { collectNavigator } from './navigator.js'")
  }
  if (has('automation')) {
    imports.push("import { startAutomation, collectAutomation } from './automation.js'")
    startCalls.push('  startAutomation()')
    syncCollectors[0] = 'collectAutomation'
  }
  if (has('emulation')) {
    imports.push("import { collectEmulation } from './emulation.js'")
    syncCollectors[1] = 'collectEmulation'
  }
  if (has('devtools')) {
    imports.push("import { collectDevtools } from './devtools.js'")
    syncCollectors[2] = 'collectDevtools'
  }
  if (has('antihook')) {
    imports.push("import { collectAntiHook } from './antihook.js'")
    syncCollectors[3] = 'collectAntiHook'
  }
  if (has('canvas')) {
    imports.push("import { collectCanvas } from './canvas.js'")
    syncCollectors[4] = 'collectCanvas'
  }
  if (hasFp) {
    imports.push("import { collectFingerprint } from './fingerprint.js'")
  }
  if (has('honeypot')) {
    imports.push("import { installHoneypot, collectHoneypot } from './honeypot.js'")
    pageHookCalls.push('  installHoneypot()')
  }
  if (has('behavior')) {
    imports.push("import { installBehavior, collectBehavior } from './behavior.js'")
    startCalls.push('  installBehavior()')
  }
  if (has('cdp_port')) {
    imports.push("import { probeDebugPort, collectCdpPort } from './cdp_port.js'")
    pageHookCalls.push('  probeDebugPort()')
    syncCollectors[5] = 'collectCdpPort'
  }
  if (has('anti_debug')) {
    imports.push("import { startAntiDebug, collectAntiDebug } from './anti_debug.js'")
    startCalls.push('  startAntiDebug()')
    syncCollectors[6] = 'collectAntiDebug'
  }

  const lines = []
  lines.push('// 构建期按 config.yml 动态生成的检测注册表，未启用模块不会被导入。')
  // 仅重排独立模块的声明，保留启动钩子的依赖顺序。
  if (variant) {
    for (let i = imports.length - 1; i > 0; i--) {
      const j = parseInt(variant.slice(i * 2, i * 2 + 2), 16) % (i + 1)
      const tmp = imports[i]
      imports[i] = imports[j]
      imports[j] = tmp
    }
  }
  lines.push(...imports)
  lines.push('')
  if (needWorker) {
    lines.push(`const workerSource = ${JSON.stringify(buildWorkerSource(hasNav, hasFp))}`)
    lines.push('')
  }
  lines.push('export function startProbes() {')
  lines.push(...startCalls)
  lines.push('}')
  lines.push('')
  lines.push('export function installPageHooks() {')
  lines.push(...pageHookCalls)
  lines.push('}')
  lines.push('')
  lines.push('export async function collectFullEnv(env = globalThis, workerOverride) {')
  lines.push('  const flags = new Set()')
  if (needWorker) {
    lines.push(
      '  const workerData = workerOverride !== undefined ? workerOverride : env === globalThis ? await getWorkerProbe(workerSource) : null'
    )
  }
  if (hasNav) {
    lines.push('  const navReport = await collectNavigator(env, workerData)')
    lines.push('  for (const f of navReport.flags) flags.add(f)')
    resultLines.push('  const out = { ...navReport }')
  } else {
    lines.push("  const ua = typeof env?.navigator?.userAgent === 'string' ? env.navigator.userAgent : ''")
    resultLines.push('  const out = { ua }')
  }
  if (syncCollectors.some((name) => name !== 'null')) {
    lines.unshift("import { runProbes } from './order.js'")
    lines.push(`  runProbes([${syncCollectors.join(', ')}], env, flags)`)
  }
  if (hasFp) {
    lines.push('  const fpReport = collectFingerprint(env, workerData, flags)')
    resultLines.push('  out.envFp = fpReport.envFp')
    resultLines.push('  out.webgl = fpReport.webgl')
    resultLines.push('  out.tz = fpReport.tz')
  }
  if (has('honeypot') && has('behavior')) {
    lines.push('  const hp = collectHoneypot(env, flags)')
    lines.push('  const bh = collectBehavior(env, flags)')
    resultLines.push('  out.behavior = { ...bh, honeypot: hp.honeypot }')
  } else if (has('honeypot')) {
    lines.push('  const hp = collectHoneypot(env, flags)')
    resultLines.push('  out.behavior = { honeypot: hp.honeypot }')
  } else if (has('behavior')) {
    lines.push('  out.behavior = collectBehavior(env, flags)')
  }
  lines.push(...resultLines)
  lines.push('  out.flags = [...flags]')
  lines.push('  return out')
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

export async function buildSDK(enabledChecks = ALL_CHECKS, variant = '') {
  if (variant && !/^[a-f0-9]{64}$/.test(variant)) throw Error('SDK 变体参数无效')
  const source = generateRegistrySource(enabledChecks, variant)
  const virtualPlugin = {
    name: 'guard-checks-injector',
    setup(build) {
      build.onResolve({ filter: /registry\.js$/ }, (args) => {
        if (args.resolveDir && path.resolve(args.resolveDir, args.path) === registryPath) {
          return { path: 'virtual:guard-registry', namespace: 'guard-registry' }
        }
        return null
      })
      build.onLoad({ filter: /.*/, namespace: 'guard-registry' }, () => ({
        contents: source,
        loader: 'js',
        resolveDir: checksDir
      }))
    }
  }
  const result = await esbuild.build({
    entryPoints: [clientPath],
    bundle: true,
    format: 'iife',
    minifySyntax: !!(parseInt(variant[0], 16) & 1),
    globalName: 'Guard',
    write: false,
    plugins: [virtualPlugin]
  })
  return result.outputFiles[0].text
}

async function main() {
  const args = process.argv.slice(2)
  let checksArg
  let configArg = path.join(__dirname, '..', 'data', 'config.yml')
  let outfile = path.join(__dirname, '..', 'public', 'guard.js')

  for (const arg of args) {
    if (arg.startsWith('--checks=')) checksArg = arg.slice('--checks='.length)
    else if (arg.startsWith('--config=')) configArg = arg.slice('--config='.length)
    else if (arg.startsWith('--outfile=')) outfile = arg.slice('--outfile='.length)
    else throw new Error(`未知参数：${arg}`)
  }

  let enabled
  if (checksArg !== undefined) {
    enabled = parseChecksEnv(checksArg)
  } else if (process.env.GUARD_CHECKS !== undefined) {
    enabled = parseChecksEnv(process.env.GUARD_CHECKS)
  } else {
    try {
      enabled = await loadChecksFromYAML(configArg)
    } catch (err) {
      if (err?.code === 'ENOENT') enabled = [...ALL_CHECKS]
      else throw err
    }
  }

  const code = await buildSDK(enabled)
  await mkdir(path.dirname(outfile), { recursive: true })
  await writeFile(outfile, code, 'utf8')
  const kb = (Buffer.byteLength(code, 'utf8') / 1024).toFixed(1)
  console.log(`Built ${outfile} (${kb}kb) checks=[${enabled.join(',')}]`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message || err)
    process.exit(1)
  })
}
