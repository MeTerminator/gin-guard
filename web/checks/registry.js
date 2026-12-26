// 默认全量检测注册表（供 Node 单测直接导入使用）。
// 使用 esbuild 构建 SDK 时，web/build.mjs 会根据 config.yml 启用列表动态替换此模块，
// 未启用的检测模块不会被 import 或打包进最终产物。

import { runProbes } from './order.js'
import { startWorkerProbe, getWorkerProbe } from './worker.js'
import { collectNavigator } from './navigator.js'
import { startAutomation, collectAutomation } from './automation.js'
import { collectEmulation } from './emulation.js'
import { collectDevtools } from './devtools.js'
import { collectAntiHook } from './antihook.js'
import { collectCanvas } from './canvas.js'
import { collectFingerprint } from './fingerprint.js'
import { installHoneypot, collectHoneypot } from './honeypot.js'
import { installBehavior, collectBehavior } from './behavior.js'
import { probeDebugPort, collectCdpPort } from './cdp_port.js'
import { startAntiDebug, collectAntiDebug } from './anti_debug.js'

const workerSource =
  'try{' +
  'var r={};' +
  'r.nav={ua:navigator.userAgent,hc:navigator.hardwareConcurrency,pf:navigator.platform,' +
  'mob:navigator.userAgentData?navigator.userAgentData.mobile:"?",lgs:JSON.stringify(navigator.languages)};' +
  'var g="?";' +
  'if(typeof OffscreenCanvas==="function"){var c=new OffscreenCanvas(1,1);' +
  'if(c.getContext){var gl=c.getContext("webgl");' +
  'if(gl&&gl.getExtension&&gl.getParameter){var d=gl.getExtension("WEBGL_debug_renderer_info");' +
  'if(d)g=gl.getParameter(d.UNMASKED_VENDOR_WEBGL)+","+gl.getParameter(d.UNMASKED_RENDERER_WEBGL);}}}' +
  'r.webgl=g;' +
  'var t="?";' +
  'if(typeof Intl!=="undefined"&&Intl.DateTimeFormat){var o=Intl.DateTimeFormat().resolvedOptions();' +
  'if(o&&o.timeZone)t=o.timeZone;}' +
  'r.tz=t;' +
  'self.postMessage(r);' +
  '}catch(e){self.postMessage(null)}'

export function startProbes() {
  startWorkerProbe(workerSource)
  startAutomation()
  installBehavior()
  startAntiDebug()
}

export function installPageHooks() {
  installHoneypot()
  probeDebugPort()
}

export async function collectProbes(env = globalThis, workerOverride) {
  const flags = new Set()
  runProbes([
    collectAutomation,
    collectEmulation,
    collectDevtools,
    collectAntiHook,
    collectCanvas,
    collectCdpPort,
    collectAntiDebug
  ], env, flags)

  const workerData =
    workerOverride !== undefined
      ? workerOverride
      : env === globalThis
        ? await getWorkerProbe(workerSource)
        : null
  const { webgl, tz, envFp } = collectFingerprint(env, workerData, flags)
  const hp = collectHoneypot(env, flags)
  const bh = collectBehavior(env, flags)

  return {
    flags: [...flags],
    webgl,
    tz,
    envFp,
    behavior: { ...bh, honeypot: hp.honeypot }
  }
}

export async function collectFullEnv(env = globalThis, workerOverride) {
  const workerData =
    workerOverride !== undefined
      ? workerOverride
      : env === globalThis
        ? await getWorkerProbe(workerSource)
        : null
  const [navReport, probeReport] = await Promise.all([
    collectNavigator(env, workerData),
    collectProbes(env, workerData)
  ])
  const flags = new Set([...navReport.flags, ...probeReport.flags])
  return {
    ...navReport,
    envFp: probeReport.envFp,
    webgl: probeReport.webgl,
    tz: probeReport.tz,
    behavior: probeReport.behavior,
    flags: [...flags]
  }
}
