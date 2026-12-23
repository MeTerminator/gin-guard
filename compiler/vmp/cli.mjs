// 离线编译与网关复用相同的指令生成器。这个工具只读源码、写文件，不执行待编译的脚本。
import { readFile, writeFile } from 'node:fs/promises'
import { resolveDepth } from './depth.mjs'
import { compileImage, bundle } from './index.mjs'

const [input, output, depthArg] = process.argv.slice(2)
try {
  if (!input || !output) throw Error('用法：npm run vmp -- 输入.js 输出.js [层数或 random]')
  const depth = resolveDepth(depthArg ?? process.env.VMP_DEPTH)
  if (process.env.VMP_REFLECTION === 'source')
    console.warn('源码反射模式会把函数和类的原始文本写入产物。')
  const source = await readFile(input, 'utf8')
  const compiled = compileImage(source, { depth, module: /\.mjs$/i.test(input) })
  const code = bundle(compiled)
  // wx 防止误把原始脚本当作输出路径覆盖。
  await writeFile(output, code, { flag: 'wx' })
  const { functions, blocks } = compiled.image
  const words = blocks.reduce((n, block) => n + block.length, 0)
  console.log(
    `已生成 ${output}，共 ${depth} 层 VM、${functions.length} 个调用帧、${words} 条业务指令、${Buffer.byteLength(code)} 字节。`
  )
} catch (err) {
  console.error(err.code === 'EEXIST' ? '输出文件已存在，请选择新路径。' : err.message)
  process.exitCode = 1
}
