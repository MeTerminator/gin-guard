// 这个小型前端只在需要动态源码的业务脚本中打包。它不导入 Node、Babel 或网络库。
// 字符串在浏览器端解析和编译，业务数据不会作为 HTTP 参数发给服务器。
import { Parser } from './parser.mjs'
import { tokTypes } from 'acorn'
import { emitProgram } from './emit.mjs'
import { splitModule } from './modules.mjs'
import { makeShell, assemble } from './shell.mjs'

// 直接 eval 位于函数内部时，new.target 来自调用点，顶层 eval 则必须拒绝。
class FunctionEvalParser extends Parser {
  // 类字段和静态块里的直接 eval 不能使用 arguments。嵌套普通函数有自己的 arguments。
  checkUnreserved(node) {
    super.checkUnreserved(node)
    if (
      this.syntax?.initializer &&
      node.name === 'arguments' &&
      this.currentThisScope() === this.scopeStack[0] &&
      !(node.start === this.statementStart && this.type.label === ':')
    ) {
      this.raise(node.start, '类初始化器不能使用 arguments')
    }
  }
  get allowNewDotTarget() {
    return true
  }
  // 箭头函数可继承调用点的 super，嵌套普通函数仍然按自己的方法环境检查。
  get allowSuper() {
    return (
      super.allowSuper || (this.currentThisScope() === this.scopeStack[0] && this.syntax?.superProperty)
    )
  }
  get allowDirectSuper() {
    return (
      super.allowDirectSuper || (this.currentThisScope() === this.scopeStack[0] && this.syntax?.superCall)
    )
  }
}

const normalSize = 256 * 1024
function checkSize(source) {
  if (source.length > normalSize) throw new RangeError('动态脚本节点超过 262144 个 UTF-16 码元')
}

// 字符串、正则或注释可能很长，却只需要少量节点。大段求值文本先限制总长度，
// 再限制令牌数，避免短小语句堆积成数百万个 AST 节点。普通脚本无需额外扫描。
function boundedText(source) {
  if (source.length <= normalSize) return source
  if (source.length > 32 * 1024 * 1024) throw new RangeError('动态求值文本超过 32 Mi 个 UTF-16 码元')

  // 仅含分号、空块和空白的程序没有声明、求值或副作用。检查配对后直接编译
  // 空程序，保留 eval 的 undefined 完成值，不为每个空块分配作用域和指令表。
  if (!/[^{};\s]/u.test(source)) {
    let nesting = 0
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '{') nesting++
      else if (source[i] === '}' && --nesting < 0) throw new SyntaxError('多余的右花括号')
    }
    if (nesting) throw new SyntaxError('缺少右花括号')
    return ''
  }
  const lexer = Parser.tokenizer(source, { ecmaVersion: 'latest' })
  for (let n = 0; n <= 32768; n++) {
    if (lexer.getToken().type === tokTypes.eof) return source
  }
  throw new RangeError('大型动态求值文本超过 32768 个令牌')
}

export function compileText(source, depth, strict, inFunction = false, syntax, preserveSource = false) {
  source = boundedText(source)
  // 继承严格模式只影响语法检查与 VM，不能让人为添加的指令成为 eval 的返回值。
  const EvalParser = inFunction ? FunctionEvalParser : Parser
  const parser = new EvalParser(
    {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true
    },
    source
  )
  // 通过解析器状态继承严格性，避免人为插入的字符串指令挤占 hashbang 的首行。
  if (strict) parser.strict = true
  parser.syntax = syntax
  // 给 Acorn 提供外围类中的私有名字，未声明的 #name 即使在不可达分支中也要报语法错。
  if (syntax?.privateNames?.length) {
    const declared = parser.enterClassBody()
    for (const name of syntax.privateNames) declared[name] = true
  }
  const tree = parser.parse()
  if (syntax?.privateNames?.length) parser.exitClassBody()
  return emitProgram(tree, depth, strict, true, preserveSource ? source : undefined)
}

// 动态节点和定时器由浏览器创建独立脚本。它们和 eval 的差别在于没有父函数的局部作用域，
// 但仍能使用先前普通脚本声明的全局词法变量。这里复用静态模块的链接和包装逻辑。
export function compileScript(source, depth, module, engine, factory, preserveSource = false) {
  checkSize(source)
  const link = module
    ? splitModule(source)
    : { body: source, prelude: '', suffix: '', imports: [], exports: [] }
  const tree = Parser.parse(link.body, {
    ecmaVersion: 'latest',
    sourceType: module ? 'module' : 'script',
    locations: true
  })
  const image = emitProgram(
    tree,
    depth,
    module,
    false,
    preserveSource ? link.body : undefined,
    link.anonymous
  )
  const main = image.functions[0]
  const declarations = new Set(main.vars)
  const fields = new Set([...link.imports, ...(module ? link.exports : main.vars)])
  // NAME 和 TYPEOF 的操作数都来自解析后的标识符。局部作用域的查找优先于这些访问器。
  for (const code of image.blocks) {
    for (const instruction of code) {
      const op = instruction & 255
      if (op !== image.ops.NAME && op !== image.ops.TYPEOF) continue
      const name = image.pool[instruction >>> 8]
      if (!declarations.has(name) && name !== 'arguments' && name !== 'eval') fields.add(name)
    }
  }
  const vars = [],
    lexical = [],
    immutable = []
  if (module) lexical.push(...link.exports)
  else {
    const kinds = new Map(image.blockBindings[main.entry]?.lexical)
    for (const name of main.vars) {
      if (['const', 'using', 'await using'].includes(kinds.get(name))) immutable.push(name)
      else if (kinds.has(name)) lexical.push(name)
      else vars.push(name)
    }
  }
  const shell = makeShell(link, fields, vars, lexical, immutable, main.strict)
  return assemble({ image, link, shell, module }, engine, factory)
}
