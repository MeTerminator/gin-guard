// 静态入口和浏览器运行时使用同一个解析器。Acorn 尚未将 import.source
// 识别为动态导入，这里复用它的实参解析和错误检查，保留宿主加载模块的语义。
import { Parser as Acorn, tokTypes } from 'acorn'

export class Parser extends Acorn {
  // Annex B 允许非严格普通调用出现在部分赋值、更新或循环左侧。
  // Acorn 递归检查解构目标时不传第三个参数，仍交给原规则拒绝嵌套的调用。
  toAssignable(node, binding, errors) {
    if (!this.strict && !binding && errors && node?.type === 'CallExpression') return node
    return super.toAssignable(node, binding, errors)
  }
  checkLValSimple(node, binding, clashes) {
    if (
      !this.strict &&
      !binding &&
      node.type === 'CallExpression' &&
      !['&&=', '||=', '??='].includes(this.value)
    )
      return
    return super.checkLValSimple(node, binding, clashes)
  }

  parseImportSpecifiers() {
    // “import source from …” 中 source 是普通默认导入的变量名。
    // 只有后面还有一个绑定名及 from 时，source 才是源码阶段修饰符。
    // 先看两个令牌，避免把注释、换行或变量名 from 误当成分隔符。
    if (this.isContextual('source')) {
      const lookahead = Acorn.tokenizer(this.input.slice(this.end), {
        ecmaVersion: 'latest',
        sourceType: 'module'
      })
      const binding = lookahead.getToken()
      if (binding.type === tokTypes.name && lookahead.getToken().value === 'from') {
        this.next()
        return [this.parseImportDefaultSpecifier()]
      }
    }
    return super.parseImportSpecifiers()
  }

  parseExprImport(forNew) {
    if (!forNew && /^\s*\.\s*source\b/.test(this.input.slice(this.end))) {
      const node = this.startNode()
      if (this.containsEsc) this.unexpected()
      this.next()
      this.expect(tokTypes.dot)
      if (this.value !== 'source' || this.containsEsc) this.unexpected()
      this.next()
      if (this.type !== tokTypes.parenL) this.unexpected()
      node.phase = 'source'
      return this.parseDynamicImport(node)
    }
    return super.parseExprImport(forNew)
  }
}
export const parse = (text, options) => Parser.parse(text, options)
