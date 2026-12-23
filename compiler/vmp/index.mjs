import { transformSync } from '@babel/core'
import preset from '@babel/preset-env'
import blockScoping from '@babel/plugin-transform-block-scoping'
import { buildSync, transformSync as pack } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { parse } from './parser.mjs'
import { analyze } from 'eslint-scope'
import { splitModule } from './modules.mjs'
import { emitProgram } from './emit.mjs'
import { execute } from './runtime.mjs'
import { makeShell, assemble } from './shell.mjs'

// 常驻 Worker 只需压缩一次解释器。输出文件直接包含函数和数字指令，
// 执行静态字节码无需 eval 或 new Function。业务代码主动求值时才进入动态编译流程。
const engine = pack('const run = ' + execute.toString(), {
  minify: true,
  target: 'es2022',
  // 动态 JSON 模块依赖第二个参数中的导入属性，压缩时不能把它当成旧语法而删掉。
  supported: { 'import-attributes': true, 'import-assertions': true },
  charset: 'utf8'
})
  .code.replace(/^const \w+=/, '')
  .replace(/;\s*$/, '')

// 保持同步求值语义。只给存在动态代码入口的产物附加 Acorn 和字节码生成器。
// 按文件路径打包，不读取站点提供的编译器配置，也不请求远程编译服务。
let dynamicFactory
function browserCompiler() {
  if (!dynamicFactory) {
    const code = buildSync({
      entryPoints: [fileURLToPath(new URL('./dynamic.mjs', import.meta.url))],
      bundle: true,
      platform: 'browser',
      target: 'es2022',
      format: 'iife',
      globalName: 'compiler',
      write: false,
      minify: true,
      legalComments: 'none'
    }).outputFiles[0].text
    dynamicFactory = 'function(){' + code + ';return compiler}'
  }
  return dynamicFactory
}

const options = {
  ecmaVersion: 'latest',
  ranges: true,
  locations: true
}

// 保留宿主语言的绑定关系。普通脚本的顶层 var 需要对 window 可见，
// 顶层 let/const 则需要让同一文档的其他脚本能按名字读取。
// 对模块只桥接 import 和 export；编译器生成的辅助变量绝不挂到 window。
function bindings(tree, link, module, main) {
  // eval 新增的变量在 VM 内解析。让静态分析继续识别已有的模块局部变量，
  // 防止将它们误认为全局引用，生成一个指向不存在的宿主变量的访问器。
  const scopes = analyze(tree, { ecmaVersion: 2024, sourceType: tree.sourceType, ignoreEval: true })
  const globals = scopes.globalScope
  const fields = new Set(link.imports)
  const vars = []
  const lexical = []
  const immutable = []
  if (module) {
    lexical.push(...link.exports)
  } else {
    for (const v of globals.variables) {
      const def =
        v.defs.find((d) => d.type === 'ClassName' || ['let', 'const'].includes(d.parent?.kind)) ??
        v.defs[0]
      const block = def?.type === 'ClassName' || ['let', 'const'].includes(def?.parent?.kind)
      if (def?.parent?.kind === 'const') immutable.push(v.name)
      else if (block) lexical.push(v.name)
      else vars.push(v.name)
    }
    // eslint-scope 只记录块内的函数绑定。兼容模式补出的全局 var 需要交给宿主声明，
    // 保证首条语句就能读到 undefined，且后续脚本不能再用 let 重复声明同名变量。
    for (const name of main.annex ?? []) if (!vars.includes(name)) vars.push(name)
  }
  for (const id of [...vars, ...lexical, ...immutable]) fields.add(id)
  // 不同脚本间的裸标识符可能是全局词法绑定，未必是 window 的属性。
  for (const ref of globals.through) {
    const name = ref.identifier.name
    if (!['arguments', 'eval'].includes(name)) fields.add(name)
  }
  return makeShell(link, fields, vars, lexical, immutable, main.strict)
}

// 语法降级只负责消除复杂语法糖。保留 await、yield 和 new.target，
// 由字节码运行时处理挂起、恢复和构造调用。禁止加载业务目录里的 Babel 配置。
function lower(body, sourceType) {
  return transformSync(body, {
    sourceType,
    babelrc: false,
    configFile: false,
    comments: false,
    compact: false,
    // 保留暂时性死区检查，避免 let 初始化以前的读取被悄悄降级成 undefined。
    plugins: [[blockScoping, { tdz: true }]],
    presets: [
      [
        preset,
        {
          modules: false,
          targets: { ie: '11' },
          exclude: [
            'transform-arrow-functions',
            'transform-block-scoping',
            'transform-shorthand-properties',
            'transform-async-to-generator',
            'transform-async-generator-functions',
            'transform-regenerator',
            'transform-typeof-symbol',
            'transform-new-target',
            'transform-dynamic-import',
            'transform-exponentiation-operator'
          ]
        }
      ]
    ]
  }).code
}

// 分开暴露编译和打包，便于单元测试直接检查层数、操作码和函数入口。
export function compileImage(
  source,
  {
    depth = 3,
    module = false,
    nativeSyntax = true,
    script = false,
    reflection = process.env.VMP_REFLECTION || 'off'
  } = {}
) {
  // 源码反射会随字节码下发可读的函数正文。保护模式下不生成这些文本，
  // 也不允许配置拼写错误时悄悄打开它。
  if (reflection !== 'off' && reflection !== 'source')
    throw new TypeError('VMP_REFLECTION 只能是 off 或 source')
  const preserveSource = reflection === 'source'
  if (!Number.isInteger(depth) || depth < 1 || depth > 10)
    throw new RangeError('VMP_DEPTH 必须是 1 到 10 的整数')
  if (typeof source !== 'string') throw new TypeError('JS 源码应为字符串')
  // 确定为经典脚本时严格按 Script 语法解析。不能在语法错误后自动改成模块，
  // 否则普通 script 里的顶层 await 和静态 import 会被错误地接受。
  if (script && module) throw new TypeError('脚本和模块不能同时指定')
  const link = script
    ? { body: source, prelude: '', suffix: '', imports: [], exports: [], module: false }
    : splitModule(source)
  module = module || link.module
  const sourceType = module ? 'module' : 'script'
  // eval 可以引用所在方法的 super、私有成员和形参名。降级类或解构会改变这些绑定。
  // 根据标识符令牌选择保留原始语法，避免被注释、普通字符串或 Unicode 转义误导。
  let preserveBindings = false
  const original = parse(link.body, {
    ...options,
    sourceType,
    onToken(token) {
      if (token.type.label === 'name' && token.value === 'eval') preserveBindings = true
    }
  })
  // 默认直接使用原始语法树，让部署和 Test262 共用相同的字节码生成器。
  // 旧调用方可以显式要求 Babel 降级，但模块及直接 eval 的词法绑定始终保留。
  const tree =
    nativeSyntax || module || preserveBindings || preserveSource
      ? original
      : parse(lower(link.body, sourceType), { ...options, sourceType })
  const image = emitProgram(
    tree,
    depth,
    module,
    false,
    preserveSource ? link.body : undefined,
    link.anonymous
  )
  // ES 模块在链接阶段就初始化函数声明，循环依赖的另一端可能先调用这些函数。
  // 只对没有顶层执行语句、全部由普通函数组成的模块延迟创建 VM，避免改变
  // 顶层副作用、词法声明的暂时性死区，以及异步函数或生成器的调用协议。
  if (
    module &&
    link.exports.length &&
    // 无依赖的模块不会在链接期被循环调用，源码模式可直接导出 VM 函数，
    // 避免引入额外的宿主转发函数而让调用者读到包装代码。
    (!preserveSource || link.prelude.length > 0) &&
    tree.body.every(
      (node) =>
        node.type === 'EmptyStatement' ||
        (node.type === 'FunctionDeclaration' && !node.async && !node.generator)
    )
  ) {
    image.hoistedExports = link.exports
  }
  const shell = bindings(original, link, module, image.functions[0])
  return { image, link, shell, module }
}

// 组装一个可独立执行的脚本。CLI 和常驻 Worker 共用这一段，避免一次任务编译两次。
export function bundle(compiled) {
  return assemble(compiled, engine, browserCompiler)
}

export function compile(source, options) {
  return bundle(compileImage(source, options))
}
