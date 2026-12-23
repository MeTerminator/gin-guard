import { tokTypes } from 'acorn'
import { parse } from './parser.mjs'

// 取出一条声明真正绑定的变量。比如 const { title: label, ...rest } = row
// 导出的是 label 和 rest，title 只是用来读取属性的键。
function bindings(node, add) {
  if (!node) return // 数组解构中可以跳过某个位置。
  switch (node.type) {
    case 'Identifier':
      return add(node.name)
    case 'AssignmentPattern':
      return bindings(node.left, add)
    case 'RestElement':
      return bindings(node.argument, add)
    case 'ArrayPattern':
      for (const item of node.elements) bindings(item, add)
      return
    case 'ObjectPattern':
      for (const item of node.properties) bindings(item.type === 'Property' ? item.value : item, add)
      return
    default:
      throw new SyntaxError('无法识别的导出声明：' + node.type)
  }
}

// import / export 必须保留在模块顶层，由浏览器完成链接和依赖加载。
// body 交给编译器，prelude 和 suffix 放在生成代码两端。外层只需为
// exports 中的本地变量提供读写接口，imports 中的名字始终由原生模块提供。
export function splitModule(source) {
  const options = { ecmaVersion: 'latest' }
  try {
    // 普通脚本里也可以有动态 import()，这里不能仅凭关键字判定模块。
    parse(source, options)
    return { body: source, prelude: '', suffix: '', imports: [], exports: [], module: false }
  } catch {
    // 接下来按严格的模块语法解析。非法模块的语法错误会直接报告给调用方。
  }

  const names = new Set()
  const ast = parse(source, {
    ...options,
    sourceType: 'module',
    onToken(token) {
      if (token.type === tokTypes.name) names.add(token.value)
    }
  })
  const imports = new Set()
  const locals = new Set()
  const links = []
  const addExport = (local, exported = local) => {
    locals.add(local)
    links.push(local === exported ? local : local + ' as ' + exported)
  }
  const text = (node) => source.slice(node.start, node.end)

  // 保留模块依赖的原有顺序和导入属性。移走的声明位置留下分号，
  // 防止上一条语句被下一行开头的括号或方括号意外续接。
  const hashbang = source.match(/^#![^\r\n\u2028\u2029]*/)?.[0] || ''
  let prelude = hashbang ? hashbang + '\n' : ''
  let cursor = hashbang.length
  let body = ''
  let defaultName = ''
  let anonymous
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration' && !node.type.startsWith('Export')) continue
    body += source.slice(cursor, node.start)
    cursor = node.end
    const decl = node.declaration
    if (node.type === 'ImportDeclaration' || node.source) {
      // export * from 和 export {a as b} from 只需原样转导，不引入本地变量。
      if (node.type === 'ImportDeclaration') {
        for (const spec of node.specifiers) imports.add(spec.local.name)
      }
      prelude += text(node) + ';\n'
      body += ';'
    } else if (node.type === 'ExportDefaultDeclaration') {
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
        body += text(decl)
        addExport(decl.id.name, 'default')
      } else {
        // export default x 在执行到这一行时读取 x；export {x as default} 才跟随 x 更新。
        // 对象属性的命名规则还会给匿名函数、匿名类赋予原生的 "default" 名称。
        let id = '_vmp_default'
        while (names.has(id)) id += '_'
        if (decl.type === 'FunctionDeclaration') {
          anonymous = { name: id, text: text(decl) }
          // 匿名默认函数声明也会提升。保留函数声明形式，避免自引用模块在声明前看到空值。
          body += (decl.async ? 'async ' : '') + 'function' + (decl.generator ? '* ' : ' ')
          body += id + '(' + decl.params.map(text).join(',') + ')' + text(decl.body) + ';'
          defaultName =
            '({}).constructor.defineProperty(' +
            id +
            ', "name", { value: "default", configurable: true });'
        } else {
          // 类可以声明自己的 static name 方法。命名应在类初始化时完成，不可在最后覆盖。
          body += 'const ' + id + ' = ({default: (' + text(decl) + ')}).default;'
        }
        addExport(id, 'default')
      }
    } else if (decl) {
      body += text(decl)
      if (decl.type === 'VariableDeclaration') {
        for (const variable of decl.declarations) bindings(variable.id, addExport)
      } else {
        addExport(decl.id.name)
      }
    } else {
      // 本地别名导出，也允许使用带引号的导出名。
      for (const spec of node.specifiers) addExport(spec.local.name, text(spec.exported))
      body += ';'
    }
  }
  body += source.slice(cursor)
  // export {x} 可能写在 import {x} 前，因此必须在扫描结束后再排除导入项。
  return {
    body: defaultName + body,
    prelude,
    suffix: '\nexport { ' + links.join(', ') + ' };\n',
    imports: [...imports],
    exports: [...locals].filter((name) => !imports.has(name)),
    module: true,
    anonymous
  }
}
