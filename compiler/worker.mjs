import obfuscator from 'javascript-obfuscator'
import { createInterface } from 'node:readline'
import { randomBytes, randomInt } from 'node:crypto'
import { resolveDepth } from './vmp/depth.mjs'
import { compile } from './vmp/index.mjs'
import { buildSDK, parseChecksEnv } from '../web/build.mjs'

// Node 进程只启动一次，修改配置后需要重启网关。
// 默认模式把业务代码编译为字节码。旧的三种模式可以单独启用来排查兼容性。
const profile = process.env.JS_OBFUSCATION || 'vmp'
const depthSetting = process.env.VMP_DEPTH
const enabledChecks = parseChecksEnv(process.env.GUARD_CHECKS)
const maxStrongBytes = 256 * 1024

async function transform(job) {
  if (!['vmp', 'standard', 'strong', 'layered'].includes(profile)) {
    throw new Error('JS_OBFUSCATION 只能是 vmp、standard、strong 或 layered')
  }
  if (job && typeof job === 'object' && job.bundle === true && job.name === 'guard.js') {
    const checks = job.checks !== undefined ? job.checks : enabledChecks
    const bundled = await buildSDK(checks, job.variant)
    return obfuscate(bundled, profile === 'vmp' ? 'layered' : profile, job.variant)
  }
  // 旧协议只发一段源码，继续使用原来的混淆器。新协议附加文件名以识别 SDK 和模块。
  const legacy = typeof job === 'string'
  const name = legacy ? '' : job?.name
  const source = legacy ? job : job?.source
  if (!legacy && (typeof name !== 'string' || !name)) throw new TypeError('编译任务缺少文件名')
  if (typeof source !== 'string') throw new TypeError('混淆任务需要 JS 源码字符串')

  // 仅跳过 public/guard.js。上游带前导斜杠，即使叫 /guard.js 也按业务脚本处理。
  // 失败时让外层返回错误；不要把未编译的源码当作成功结果发给浏览器。
  if (profile === 'vmp' && !legacy && name !== 'guard.js') {
    // 每次编译重新选择 5 至 10 层。缓存命中时复用当次编译结果。
    const depth = resolveDepth(depthSetting)
    return compile(source, { depth, module: name.toLowerCase().endsWith('.mjs') })
  }
  return obfuscate(source, profile === 'vmp' ? 'layered' : profile)
}

function obfuscate(source, mode, variant = '') {
  const options = variant ? parseInt(variant.slice(-4), 16) : 0
  // Go 侧限制了每个任务的运行时间。大型打包文件只跑一次轻量变换。
  const strong = mode !== 'standard' && Buffer.byteLength(source) <= maxStrongBytes
  const passes = strong && mode === 'layered' ? 3 : 1
  let code = source
  for (let pass = 0; pass < passes; pass++) {
    // 字符串编码只做一次，避免重复放大体积。
    const inner = strong && pass === 0
    code = obfuscator
      .obfuscate(code, {
        seed: randomInt(1, 2147483647),
        // 每个文件、每一层用独立前缀，防止同时加载的脚本覆盖彼此的辅助函数。
        identifiersPrefix: '_g' + randomBytes(5).toString('hex'),
        identifierNamesGenerator: options & 2 ? 'hexadecimal' : 'mangled-shuffled',
        compact: true,
        target: 'browser-no-eval',
        // 跨脚本 API、对象属性和模块导出必须保持原名。
        renameGlobals: false,
        renameProperties: false,
        sourceMap: false,
        // 控制流变换可能改变 arguments 的作用域，旋转数组还会生成不受限的初始化循环。
        // SDK 与业务脚本都依赖原生函数调用语义，这几种变换显式关闭。
        controlFlowFlattening: false,
        stringArrayRotate: false,
        stringArrayCallsTransform: false,
        simplify: false,
        // 字符串池会重新排序、偏移下标并通过包装函数读取。Base64 只改变表示形式。
        stringArray: true,
        stringArrayThreshold: (inner ? 0.95 : 0.75) + (options % 6) / 100,
        stringArrayEncoding: inner ? ['base64'] : [],
        stringArrayShuffle: true,
        stringArrayIndexShift: true,
        stringArrayWrappersCount: (inner ? 2 : 1) + ((options >> 4) & 1),
        stringArrayWrappersType: inner || (options & 64) ? 'function' : 'variable',
        stringArrayWrappersParametersMaxCount: inner ? 4 : 2
      })
      .getObfuscatedCode()
  }
  return code
}

// 每行一个 JSON 任务，源码里的换行会自动转义。stdout 专供协议使用。
// 单个文件出错时把错误传给 Go，保留当前常驻进程，后续任务仍然可用。
const jobs = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of jobs) {
  try {
    const code = await transform(JSON.parse(line))
    process.stdout.write(JSON.stringify({ code }) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n')
  }
}
