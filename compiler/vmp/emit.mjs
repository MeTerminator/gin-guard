// Node 和浏览器共用这份生成器。编号只控制指令布局，不能用来生成安全令牌。
function randomInt(limit) {
  if (globalThis.crypto?.getRandomValues) {
    const buffer = new Uint32Array(1)
    globalThis.crypto.getRandomValues(buffer)
    return buffer[0] % limit
  }
  // 不提供 Web Crypto 的内存测试环境也能运行编译器。
  return Math.floor(Math.random() * limit)
}

// 新的一次编译有独立的操作码表。每条指令都是一个无符号 32 位字：
// 低 8 位放操作码，高 24 位放常量索引、跳转地址或参数个数。
function alphabet(names) {
  const unused = Array.from({ length: 256 }, (_, i) => i)
  return Object.fromEntries(
    names.split(' ').map((name) => {
      const i = randomInt(unused.length)
      return [name, unused.splice(i, 1)[0]]
    })
  )
}

function word(op, arg = 0) {
  if (op === undefined || !Number.isInteger(arg) || arg < 0 || arg > 0xffffff) {
    throw new RangeError('指令参数超出 24 位范围')
  }
  return arg * 256 + op
}

// 外层 VM 执行一段取指程序，维护内层机的 PC（程序计数器），
// 每次取出一个指令字、分离操作码和操作数，然后让下一层执行一步。
function controller() {
  const ops = alphabet('TEST FETCH OPCODE OPERAND STEP JUMP')
  const decode = randomInt(2) ? [ops.OPCODE, ops.OPERAND] : [ops.OPERAND, ops.OPCODE]
  return { ops, code: [word(ops.TEST, 6), ops.FETCH, ...decode, ops.STEP, word(ops.JUMP, 0)] }
}

function unsupported(node, why = node.type) {
  throw new SyntaxError('VMP 不支持 ' + why + '（转换后第 ' + node.loc.start.line + ' 行）')
}

// Annex B 只在非严格代码里给普通块级函数补一个外层 var。如果将声明换成 var 后
// 会与途经的 let、const、类或解构 catch 参数冲突，就只保留块内的词法绑定。
// 冲突的声明可以写在函数后面，所以必须先收集整个作用域，再查看各个子语句。
function collectLegacyFunctions(body, params, eligible) {
  function names(pattern, set) {
    if (!pattern) return
    if (pattern.type === 'Identifier') set.add(pattern.name)
    else if (pattern.type === 'AssignmentPattern') names(pattern.left, set)
    else if (pattern.type === 'RestElement') names(pattern.argument, set)
    else if (pattern.type === 'ArrayPattern') {
      for (const item of pattern.elements) names(item, set)
    } else if (pattern.type === 'ObjectPattern') {
      for (const item of pattern.properties) names(item.type === 'RestElement' ? item : item.value, set)
    }
  }
  function sequence(items, parent) {
    let blocked = parent
    for (const item of items) {
      if (item.type === 'ClassDeclaration') {
        if (blocked === parent) blocked = new Set(parent)
        blocked.add(item.id.name)
      } else if (item.type === 'VariableDeclaration' && item.kind !== 'var') {
        if (blocked === parent) blocked = new Set(parent)
        for (const d of item.declarations) names(d.id, blocked)
      }
    }
    for (const item of items) visit(item, blocked)
  }
  function visit(node, blocked) {
    switch (node.type) {
      case 'FunctionDeclaration':
        if (!node.async && !node.generator && !blocked.has(node.id.name)) eligible.add(node)
        break
      case 'BlockStatement':
        sequence(node.body, blocked)
        break
      case 'IfStatement':
        visit(node.consequent, blocked)
        if (node.alternate) visit(node.alternate, blocked)
        break
      case 'SwitchStatement':
        sequence(
          node.cases.flatMap((c) => c.consequent),
          blocked
        )
        break
      case 'TryStatement': {
        visit(node.block, blocked)
        if (node.finalizer) visit(node.finalizer, blocked)
        if (node.handler) {
          // 旧式 catch (e) 是例外，允许在内部声明同名 var。
          const local = new Set(blocked)
          if (node.handler.param?.type !== 'Identifier') names(node.handler.param, local)
          visit(node.handler.body, local)
        }
        break
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const init = node.init || node.left
        const local = new Set(blocked)
        if (init?.type === 'VariableDeclaration' && init.kind !== 'var') {
          for (const d of init.declarations) names(d.id, local)
        }
        visit(node.body, local)
        break
      }
      case 'LabeledStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'WithStatement':
        visit(node.body, blocked)
    }
  }
  sequence(body, new Set(params))
}

// 所有子程序都放在同一份镜像中。指令只通过编号引用其他程序和常量。
export function emitProgram(ast, depth, module, dynamic = false, source, anonymous) {
  // Acorn 的起止位置与 String.slice 都以 UTF-16 码元计数。只记录业务函数和类，
  // 不记录 Program、静态块、字段初始化器等编译器合成的帧。
  const ranges = []
  function capture(record, node) {
    if (source === undefined || node.type === 'Program' || node.start === undefined) return
    let start = node.start
    if (node.type === 'MethodDefinition' && node.static) {
      // static 和紧随它的注释、空白不属于 MethodDefinition 的源码文本。
      start += /^static(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*)*/u.exec(
        source.slice(start, node.end)
      )[0].length
    }
    ranges.push({ record, start, end: node.end })
  }
  function sourceTable() {
    // 内层函数的区间完全包含在外层里。每段最外层文本只保存一次，内部用相对位置引用，
    // 避免多层嵌套时重复复制同一份函数体，且不携带顶层其他语句。
    const texts = []
    let base = 0,
      limit = -1
    for (const { record, start, end } of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
      if (end > limit) {
        base = start
        limit = end
        texts.push(source.slice(start, end))
      }
      record.span = [texts.length - 1, start - base, end - base]
    }
    // 匿名默认函数声明在拆分模块时获得临时名字。向调用者展示最初的匿名声明。
    if (anonymous) {
      const entry = functions[0].hoisted.find(([name]) => name === anonymous.name)
      if (entry) functions[entry[1]].span = [texts.push(anonymous.text) - 1, 0, anonymous.text.length]
    }
    return texts
  }
  let sourcePhase = false
  const ops = alphabet(
    'LITERAL BIG REGEXP VOID THIS NEWTARGET META IMPORT INVALID_REF NAME MEMBER GET TYPEOF SET UPDATE DELETE UNARY BINARY DUP DROP JUMP FALSE TRUE ARRAY HOLE OBJECT PROPERTY_KEY FIELD FUNC CALL METHOD BIND NEW RETURN THROW TRY LOOP ENUM SWITCH BREAK CONTINUE LABEL WITH AWAIT YIELD DELEGATE EVAL RESULT TEMPLATE BLOCK INIT COALESCE OPTIONAL OPTIONAL_METHOD SPREAD MERGE ASSIGN_OR ASSIGN_AND ASSIGN_NULLISH PUBLISH PATTERN CLASS PRIVATE PRIVATE_IN SUPER_PROP SUPER_CALL TAG END'
  )
  const layers = Array.from({ length: depth - 1 }, controller)
  const legacy = new WeakSet()
  const pool = [],
    blocks = [],
    functions = [],
    strings = new Map()
  function constant(value) {
    if (typeof value !== 'string') return pool.push(value) - 1
    if (!strings.has(value)) strings.set(value, pool.push(value) - 1)
    return strings.get(value)
  }

  // 函数声明在进入调用帧时就可见，不能等执行到声明所在行才创建。
  function frame(node, parentStrict, name = '', inferred = '', method = false, original = node) {
    const arrow = node.type === 'ArrowFunctionExpression'
    const body =
      node.type === 'Program'
        ? node.body
        : arrow && node.expression
          ? [{ type: 'ReturnStatement', argument: node.body }]
          : node.body.body
    const strict =
      parentStrict ||
      body.some(
        (item, i) => item.directive === 'use strict' && body.slice(0, i).every((prev) => prev.directive)
      )
    const fn = {
      name,
      inferred,
      arrow,
      method,
      strict,
      async: !!node.async,
      generator: !!node.generator,
      args: [],
      vars: [],
      lexical: [],
      hoisted: []
    }
    const id = functions.push(fn) - 1
    capture(fn, original)
    const params = node.params || []
    if (params.every((p) => p.type === 'Identifier')) {
      fn.args = params.map((p) => p.name)
    } else {
      // length 按形参位置计算，一个解构参数即使绑定多个名字，也只占一个位置。
      const stop = params.findIndex((p) => p.type === 'AssignmentPattern' || p.type === 'RestElement')
      fn.length = stop < 0 ? params.length : stop
      fn.paramBindings = []
      fn.args = params.map((p) => pattern(fn, p, 'parameter', fn.paramBindings))
    }
    if (!strict) collectLegacyFunctions(body, fn.paramBindings?.map(([name]) => name) ?? fn.args, legacy)
    fn.entry = block(fn, body, 'entry')
    const declarations = new Set(fn.vars)
    if (fn.annex) {
      // 显式 var 或函数声明仍按普通规则检查重名。只有纯兼容声明才允许在 eval 时跳过。
      fn.annex = [...new Set(fn.annex)].filter((name) => !declarations.has(name))
      for (const name of fn.annex) declarations.add(name)
    }
    fn.vars = [...declarations]
    return id
  }

  // 运行时只携带解构顺序和子程序编号，计算键、默认值、赋值目标都按需执行。
  // 例如 [a, b = a] 必须先完成 a 的绑定，且只有第二个元素为 undefined 时才读取 a。
  function pattern(fn, node, kind, bindings) {
    const visit = (child) => pattern(fn, child, kind, bindings)
    switch (node.type) {
      case 'Identifier':
        if (kind === 'var') fn.vars.push(node.name)
        else if (kind) {
          bindings.push([node.name, kind])
          return { name: node.name }
        }
        return { ref: block(fn, node, 'reference') }
      case 'CallExpression':
      case 'MemberExpression':
        return { ref: block(fn, node, 'reference') }
      case 'AssignmentPattern':
        return {
          ...visit(node.left),
          fallback: block(fn, node.right, 'expression', [], node.left.name)
        }
      case 'RestElement':
        return { ...visit(node.argument), rest: true }
      case 'ArrayPattern':
        return { elements: node.elements.map((item) => item && visit(item)) }
      case 'ObjectPattern':
        return {
          properties: node.properties.map((property) => {
            if (property.type === 'RestElement') return { target: visit(property) }
            const key = property.computed
              ? block(fn, property.key, 'expression')
              : String(property.key.name ?? property.key.value)
            return { key, target: visit(property.value) }
          })
        }
      default:
        unsupported(node, '解构目标 ' + node.type)
    }
  }

  // 每个代码块有自己的操作数栈。普通 if、短路表达式生成跳转，
  // 循环和异常处理使用子块，让 return、break、finally 的传播更容易验证。
  function block(fn, body, mode = 'statements', lexical = [], inferred = '') {
    const code = []
    const id = blocks.push(code) - 1
    const emit = (name, arg) => code.push(word(ops[name], arg)) - 1
    const put = (name, data) => emit(name, constant(data))
    const patch = (at) => {
      code[at] = word(code[at] & 255, code.length)
    }
    const sub = (node) => (node ? block(fn, [node]) : -1)
    const expr = (node) => (node ? block(fn, node, 'expression') : -1)
    // 遇到可选链上的空值时，直接跳至整条链的末尾，不计算后面的实参和下标。
    let optional
    function key(node) {
      if (node.computed) expression(node.property || node.key)
      else {
        const field = node.property || node.key
        put('LITERAL', field.type === 'Identifier' ? field.name : String(field.value))
      }
    }
    // 左值是“对象和键”的引用。先保存引用，避免 a[i++] += x 重复执行 i++。
    function ref(node) {
      if (node.type === 'Identifier') put('NAME', node.name)
      else if (node.type === 'CallExpression') {
        // 兼容语法中的调用本身要执行，但得到的值并非引用。此时还没计算赋值右端。
        expression(node)
        emit('INVALID_REF')
      } else if (node.type === 'MemberExpression') {
        if (node.object.type === 'Super') {
          // super[expr] 必须先读取 this，未调用 super() 时不能执行 expr。
          emit('THIS')
          key(node)
          emit('SUPER_PROP')
          return
        }
        expression(node.object)
        if (node.optional) optional.push(emit('OPTIONAL'))
        if (node.property.type === 'PrivateIdentifier') {
          put('PRIVATE', node.property.name)
          return
        }
        key(node)
        emit('MEMBER')
      } else unsupported(node, '左值 ' + node.type)
    }
    function chain(n, remove = false) {
      const parent = optional
      optional = []
      if (remove) {
        // delete obj?.value 短路时返回 true，正常路径则需要属性引用而非属性值。
        ref(n.expression)
        emit('DELETE')
        const end = emit('JUMP')
        optional.forEach(patch)
        emit('DROP')
        put('LITERAL', true)
        patch(end)
      } else {
        expression(n.expression)
        optional.forEach(patch)
      }
      optional = parent
    }
    // 类定义只保存方法和初始化器的字节码编号。计算属性名在定义类时计算一次，
    // 实例字段则必须等每次构造时重新计算，不能把字段值共用在原型上。
    function classDefinition(node, inferred = '') {
      const elements = []
      // extends 和计算属性名也处在类的严格模式中。新建的函数必须继承这个设置，
      // 同时保留当前函数的声明表和 this 环境。
      const classExpr = (value) => (value ? block({ ...fn, strict: true }, value, 'expression') : -1)
      const definition = {
        name: node.id?.name || '',
        inferred,
        heritage: classExpr(node.superClass),
        elements
      }
      capture(definition, node)
      for (const item of node.body.body) {
        if (item.type === 'StaticBlock') {
          const index = frame({ type: 'FunctionExpression', body: item }, true, '', '', true)
          elements.push({ kind: 'block', static: true, index })
          continue
        }
        const field = item.type === 'PropertyDefinition'
        if (!field && item.type !== 'MethodDefinition') unsupported(item)
        const element = {
          kind: field ? 'field' : item.kind,
          static: item.static,
          private: item.key.type === 'PrivateIdentifier',
          key: item.computed ? '' : (item.key.name ?? String(item.key.value)),
          computed: item.computed ? classExpr(item.key) : -1
        }
        if (field && item.value) {
          // 字段初始值按严格模式执行，能够捕获类的私有名字和所属的 this。
          const body = [{ type: 'ReturnStatement', argument: item.value }]
          element.index = frame({ type: 'FunctionExpression', body: { body } }, true, '', '', true)
          element.infer =
            !item.value.id &&
            ['ArrowFunctionExpression', 'ClassExpression', 'FunctionExpression'].includes(item.value.type)
        } else if (!field) element.index = frame(item.value, true, '', '', true, item)
        elements.push(element)
      }
      put('CLASS', definition)
    }
    function expression(n, inferred = '', method = false, original = n) {
      switch (n.type) {
        case 'ClassExpression':
          classDefinition(n, inferred)
          break
        case 'TaggedTemplateExpression': {
          const method = ['Identifier', 'MemberExpression'].includes(n.tag.type)
          if (method) {
            ref(n.tag)
            emit('BIND')
          } else expression(n.tag)
          put(
            'TAG',
            n.quasi.quasis.map((item) => [item.value.cooked, item.value.raw])
          )
          for (const part of n.quasi.expressions) expression(part)
          emit(method ? 'METHOD' : 'CALL', 1 + n.quasi.expressions.length)
          break
        }
        case 'Literal':
          if (n.regex) put('REGEXP', [n.regex.pattern, n.regex.flags])
          else if (n.bigint != null) put('BIG', n.bigint)
          else if (n.value === Infinity) {
            put('LITERAL', 1)
            put('LITERAL', 0)
            put('BINARY', '/')
          } else put('LITERAL', n.value)
          break
        case 'ChainExpression':
          chain(n)
          break
        case 'TemplateLiteral':
          put('LITERAL', n.quasis[0].value.cooked)
          n.expressions.forEach((value, i) => {
            expression(value)
            put('TEMPLATE', n.quasis[i + 1].value.cooked)
          })
          break
        case 'ThisExpression':
          emit('THIS')
          break
        case 'MetaProperty':
          emit(n.meta.name === 'new' ? 'NEWTARGET' : 'META')
          break
        case 'ImportExpression':
          expression(n.source)
          if (n.options) expression(n.options)
          if (n.phase === 'source') sourcePhase = n.options ? 2 : sourcePhase || 1
          emit('IMPORT', (n.options ? 2 : 1) | (n.phase === 'source' ? 4 : 0))
          break
        case 'Identifier':
        case 'MemberExpression':
          ref(n)
          emit('GET')
          break
        case 'ArrowFunctionExpression':
        case 'FunctionExpression':
          emit('FUNC', frame(n, fn.strict, n.id?.name, inferred, method, original))
          break
        case 'SequenceExpression':
          n.expressions.forEach((item, i) => {
            if (i) emit('DROP')
            expression(item)
          })
          break
        case 'SpreadElement':
          // 数组元素和实参按出现的顺序展开，后面的表达式可能会修改迭代器。
          expression(n.argument)
          emit('SPREAD')
          break
        case 'ArrayExpression':
          for (const item of n.elements) item ? expression(item) : emit('HOLE')
          emit('ARRAY', n.elements.length)
          break
        case 'ObjectExpression':
          emit('OBJECT')
          for (const item of n.properties) {
            if (item.type === 'SpreadElement') {
              expression(item.argument)
              emit('MERGE')
              continue
            }
            if (item.type !== 'Property') unsupported(item)
            key(item)
            // 计算属性名先转换为字符串或 Symbol，之后才求值右边的表达式。
            // 用 null 标记需要由运行时从键名推断名字的匿名函数或类。
            if (item.computed) emit('PROPERTY_KEY')
            const name = String(item.key.name ?? item.key.value)
            expression(
              item.value,
              item.computed ? null : name === '__proto__' ? '' : name,
              item.kind === 'init' ? item.method : item.kind,
              item.method || item.kind !== 'init' ? item : item.value
            )
            put(
              'FIELD',
              item.kind !== 'init'
                ? item.kind
                : item.computed || item.method || item.shorthand
                  ? 'computed'
                  : 'init'
            )
          }
          break
        case 'NewExpression':
        case 'CallExpression': {
          if (n.callee.type === 'Super') {
            for (const arg of n.arguments) expression(arg)
            emit('SUPER_CALL', n.arguments.length)
            break
          }
          // 只有语法上直接写出的 eval(...) 才有资格继承调用点的环境。
          // 同名参数也可能是业务函数，解释器仍要检查真正的函数对象。
          const direct =
            n.type === 'CallExpression' &&
            n.callee.type === 'Identifier' &&
            n.callee.name === 'eval' &&
            !n.optional
          const wrapped =
            n.callee.type === 'ChainExpression' && n.callee.expression.type === 'MemberExpression'
          const method =
            n.type === 'CallExpression' &&
            (wrapped || ['Identifier', 'MemberExpression'].includes(n.callee.type))
          // 调用方法时，必须在计算实参之前读取 getter，保留接收者作为 this。
          if (method && wrapped) {
            // (obj?.method)() 仍以 obj 为接收者。括号结束了可选链，短路时
            // 外层调用仍需决定是否求值参数或抛出 TypeError。
            const parent = optional
            optional = []
            ref(n.callee.expression)
            emit('BIND')
            const end = emit('JUMP')
            optional.forEach(patch)
            emit('VOID')
            patch(end)
            optional = parent
          } else if (method) {
            ref(n.callee)
            emit('BIND')
          } else expression(n.callee)
          if (n.optional) optional.push(emit(method ? 'OPTIONAL_METHOD' : 'OPTIONAL'))
          n.arguments.forEach((arg) => expression(arg))
          emit(
            n.type === 'NewExpression' ? 'NEW' : direct ? 'EVAL' : method ? 'METHOD' : 'CALL',
            n.arguments.length
          )
          break
        }
        case 'AssignmentExpression': {
          if (n.left.type === 'ArrayPattern' || n.left.type === 'ObjectPattern') {
            expression(n.right)
            // 解构赋值的结果是右边原来的值，可参与连锁赋值。
            put('PATTERN', pattern(fn, n.left))
            break
          }
          ref(n.left)
          if (n.operator !== '=') {
            emit('DUP')
            emit('GET')
          }
          // 逻辑赋值短路时既不能执行右侧，也不能触发左边的属性 setter。
          const branch = { '||=': 'ASSIGN_OR', '&&=': 'ASSIGN_AND', '??=': 'ASSIGN_NULLISH' }[n.operator]
          const skip = branch && emit(branch)
          expression(n.right, n.left.type === 'Identifier' && n.left.start === n.start ? n.left.name : '')
          if (!branch && n.operator !== '=') put('BINARY', n.operator.slice(0, -1))
          emit('SET')
          if (branch) patch(skip)
          break
        }
        case 'UpdateExpression':
          ref(n.argument)
          emit('UPDATE', (n.prefix ? 2 : 0) + (n.operator === '++' ? 1 : 0))
          break
        case 'UnaryExpression':
          if (n.operator === 'typeof' && n.argument.type === 'Identifier') {
            put('TYPEOF', n.argument.name)
          } else if (
            n.operator === 'delete' &&
            n.argument.type === 'ChainExpression' &&
            n.argument.expression.type === 'MemberExpression'
          ) {
            chain(n.argument, true)
          } else if (
            n.operator === 'delete' &&
            ['Identifier', 'MemberExpression'].includes(n.argument.type)
          ) {
            ref(n.argument)
            emit('DELETE')
          } else {
            expression(n.argument)
            put('UNARY', n.operator)
          }
          break
        case 'BinaryExpression':
          if (n.left.type === 'PrivateIdentifier') {
            expression(n.right)
            put('PRIVATE_IN', n.left.name)
            break
          }
          expression(n.left)
          expression(n.right)
          put('BINARY', n.operator)
          break
        case 'LogicalExpression': {
          if (n.operator === '??') {
            expression(n.left)
            const skip = emit('COALESCE')
            expression(n.right)
            patch(skip)
            break
          }
          if (!['||', '&&'].includes(n.operator)) unsupported(n, n.operator)
          expression(n.left)
          emit('DUP')
          const skip = emit(n.operator === '||' ? 'TRUE' : 'FALSE')
          emit('DROP')
          expression(n.right)
          patch(skip)
          break
        }
        case 'ConditionalExpression': {
          expression(n.test)
          const no = emit('FALSE')
          expression(n.consequent)
          const end = emit('JUMP')
          patch(no)
          expression(n.alternate)
          patch(end)
          break
        }
        case 'AwaitExpression':
          fn.async = true
          expression(n.argument)
          emit('AWAIT')
          break
        case 'YieldExpression':
          n.argument ? expression(n.argument) : emit('VOID')
          // 两种生成器都向外层传递动作，具体委托协议由对应的原生包装器处理。
          emit(n.delegate ? 'DELEGATE' : 'YIELD')
          break
        default:
          unsupported(n)
      }
    }

    // const 和 let 进入所在代码块。var 仍在整个函数内提升。
    function declare(n) {
      // 即使初始化表达式中没有 await，异步释放也要挂起当前函数或模块。
      if (n.kind === 'await using') fn.async = true
      for (const d of n.declarations) {
        if (d.id.type !== 'Identifier') {
          const names = []
          const target = pattern(fn, d.id, n.kind, names)
          lexical.push(...names)
          if (mode === 'entry') {
            for (const [name] of names) {
              fn.lexical.push(name)
              fn.vars.push(name)
            }
          }
          expression(d.init)
          put('PATTERN', target)
          emit('DROP')
          continue
        }
        if (n.kind !== 'var') {
          lexical.push([d.id.name, n.kind])
          if (mode === 'entry') {
            fn.lexical.push(d.id.name)
            fn.vars.push(d.id.name)
          }
          d.init ? expression(d.init, d.id.name) : emit('VOID')
          put('INIT', d.id.name)
          continue
        }
        fn.vars.push(d.id.name)
        if (d.init) {
          ref(d.id)
          expression(d.init, d.id.name)
          emit('SET')
          emit('DROP')
        }
      }
    }
    function statement(n, labels = []) {
      if (
        dynamic &&
        fn === functions[0] &&
        [
          'IfStatement',
          'WhileStatement',
          'ForStatement',
          'ForInStatement',
          'ForOfStatement',
          'DoWhileStatement',
          'SwitchStatement',
          'TryStatement',
          'WithStatement'
        ].includes(n.type)
      ) {
        emit('VOID')
        emit('RESULT')
      }
      switch (n.type) {
        case 'EmptyStatement':
        case 'DebuggerStatement':
          break
        case 'BlockStatement':
          if (
            n.body.some((item) => {
              while (item.type === 'LabeledStatement') item = item.body
              return (
                item.type === 'FunctionDeclaration' ||
                item.type === 'ClassDeclaration' ||
                (item.type === 'VariableDeclaration' && item.kind !== 'var')
              )
            })
          )
            emit('BLOCK', block(fn, n.body))
          else n.body.forEach((item) => statement(item))
          break
        case 'VariableDeclaration':
          declare(n)
          break
        case 'ClassDeclaration': {
          // 类声明在块内有暂时性死区。外层绑定允许重新赋值，类体中的自身名字只读。
          const name = n.id.name
          lexical.push([name, 'let'])
          if (mode === 'entry') {
            fn.lexical.push(name)
            fn.vars.push(name)
          }
          classDefinition(n)
          put('INIT', name)
          break
        }
        case 'FunctionDeclaration': {
          const name = n.id.name,
            index = frame(n, fn.strict)
          if (mode === 'entry') {
            fn.vars.push(name)
            fn.hoisted.push([name, index])
          } else {
            // 块内函数在进入块时创建，闭包需要捕获这个块里的 let/const。
            lexical.push([name, 'function', index])
            if (legacy.has(n)) {
              fn.annex ??= []
              fn.annex.push(name)
              put('PUBLISH', name)
            }
          }
          break
        }
        case 'ExpressionStatement':
          expression(n.expression)
          // eval 的结果是最后一个有值的语句，变量声明不覆盖前面的结果。
          emit(dynamic && fn === functions[0] ? 'RESULT' : 'DROP')
          break
        case 'IfStatement': {
          // 旧式 if (test) function f() {} 按带花括号的分支处理。
          // 只在实际选中的分支中创建并发布函数，未执行分支不会覆盖现有绑定。
          const branch = (node) => {
            if (node.type === 'FunctionDeclaration') emit('BLOCK', block(fn, [node]))
            else statement(node)
          }
          expression(n.test)
          const no = emit('FALSE')
          branch(n.consequent)
          if (!n.alternate) {
            patch(no)
            break
          }
          const end = emit('JUMP')
          patch(no)
          branch(n.alternate)
          patch(end)
          break
        }
        case 'ReturnStatement':
          n.argument ? expression(n.argument) : emit('VOID')
          // 异步生成器要在离开当前 try 之前等待返回值，拒绝时本层 catch 仍有机会处理。
          if (n.argument && fn.async && fn.generator) emit('AWAIT')
          emit('RETURN')
          break
        case 'ThrowStatement':
          expression(n.argument)
          emit('THROW')
          break
        case 'TryStatement': {
          const param = n.handler?.param
          const bindings = []
          const target =
            param && pattern(fn, param, param.type === 'Identifier' ? 'simpleCatch' : 'catch', bindings)
          put('TRY', [sub(n.block), target, sub(n.handler?.body), sub(n.finalizer), bindings])
          break
        }
        case 'ForStatement':
        case 'WhileStatement':
        case 'DoWhileStatement': {
          let initializer = -1
          if (n.init?.kind === 'using' || n.init?.kind === 'await using') {
            // for(using x=...; ...; ...) 整个循环共享同一份资源。
            // 在外面建立含资源的块，离开循环时再执行一次释放，保留 continue 的标签。
            let loop = { ...n, init: null }
            for (const name of [...labels].reverse())
              loop = { type: 'LabeledStatement', label: { name }, body: loop }
            emit('BLOCK', block(fn, [n.init, loop]))
            break
          }
          if (n.init?.type === 'VariableDeclaration' && n.init.kind !== 'var') {
            // for (let i=...) 的 i 只在循环中可见，单独保存初始化块。
            initializer = block(fn, [n.init], 'loop')
          } else if (n.init) {
            if (n.init.type === 'VariableDeclaration') declare(n.init)
            else {
              expression(n.init)
              emit('DROP')
            }
          }
          put('LOOP', [
            n.type === 'DoWhileStatement',
            expr(n.test),
            expr(n.update),
            sub(n.body),
            labels,
            initializer
          ])
          break
        }
        case 'ForOfStatement':
        case 'ForInStatement': {
          if (n.await || n.left.kind === 'await using') fn.async = true
          const declaration = n.left.type === 'VariableDeclaration' ? n.left : null
          const left = declaration ? declaration.declarations[0].id : n.left
          if (declaration?.declarations[0].init) declare(declaration)
          const bindings = []
          const target = pattern(fn, left, declaration?.kind, bindings)
          // 右侧求值期间 let/const 仍处于暂时性死区，循环体每一轮再建立新的绑定。
          put('ENUM', [
            target,
            sub(n.body),
            labels,
            bindings,
            n.type === 'ForOfStatement',
            !!n.await,
            expr(n.right)
          ])
          break
        }
        case 'SwitchStatement': {
          expression(n.discriminant)
          // switch 只有一个词法作用域，贯穿所有 case，允许后续分支读取前面初始化的变量。
          const shared = []
          const cases = n.cases.map((c) => [expr(c.test), block(fn, c.consequent, 'case', shared)])
          put('SWITCH', [cases, shared])
          break
        }
        case 'BreakStatement':
        case 'ContinueStatement':
          put(n.type === 'BreakStatement' ? 'BREAK' : 'CONTINUE', n.label?.name || '')
          break
        case 'WithStatement':
          expression(n.object)
          emit('WITH', sub(n.body))
          break
        case 'LabeledStatement': {
          const names = []
          while (n.type === 'LabeledStatement') {
            names.push(n.label.name)
            n = n.body
          }
          // 非严格脚本的标签可以直接修饰函数声明，标签本身不创建词法环境。
          if (n.type === 'FunctionDeclaration') statement(n)
          else if (
            [
              'ForStatement',
              'WhileStatement',
              'DoWhileStatement',
              'ForInStatement',
              'ForOfStatement'
            ].includes(n.type)
          )
            statement(n, names)
          else put('LABEL', [names, sub(n)])
          break
        }
        default:
          unsupported(n)
      }
    }
    if (mode === 'expression' || mode === 'reference') {
      if (mode === 'reference') ref(body)
      else expression(body, inferred)
      emit('END')
    } else body.forEach((item) => statement(item))
    if (lexical.length && mode !== 'case')
      blockBindings[id] = { entry: mode === 'entry' || mode === 'loop', lexical }
    return id
  }
  const blockBindings = {}
  frame(ast, module)
  const image = { ops, layers, pool, blocks, functions, blockBindings, sourcePhase }
  if (source !== undefined) image.sources = sourceTable()
  return image
}
