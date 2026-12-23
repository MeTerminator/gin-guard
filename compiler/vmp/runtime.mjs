// 这整个函数会随脚本一起下发。它不能引用 Node 模块或函数外部的变量。
// 每个业务脚本有自己的镜像、闭包和指令表，多个脚本同时运行不会互相覆盖。
export function execute(image, bridge, topThis, meta, factory, evaluation, importSource) {
  'use strict'
  const { ops: O, layers, pool, blocks, functions } = image
  // 脚本可以暂时替换全局 Object。内部的作用域表仍使用调用前的构造器。
  const Object = globalThis.Object
  const Reflect = globalThis.Reflect
  // 迭代器、解构和资源释放使用规范定义的内建符号。业务全局的 Symbol 可被重新赋值。
  const Symbol = globalThis.Symbol
  // document.all 在宽松比较中等于 null，但仍然是对象。可选链和解构只拒绝真正的空值。
  // 使用 ??，防止压缩器把两次严格比较合并成会命中 document.all 的 == null。
  const nullish = (value) => (value ?? null) === null
  const hole = Symbol('数组空位')
  const templates = new Map()
  // 内部指令表和参数元数据使用固定的数组迭代器。业务代码可合法修改或删除
  // Array.prototype[Symbol.iterator]，该修改只应影响业务值的展开、解构与 for-of。
  const functionPrototype = Object.getPrototypeOf(execute)
  const functionText = (fn) => Reflect.apply(functionPrototype.toString, fn, [])
  // 源码反射仅在显式开启时使用。登记的是业务对象与它的源码区间，不修改
  // 宿主 Function.prototype，也不在业务函数上添加可枚举或隐藏属性。
  // 动态 eval 和函数构造器产生的对象可以返回外层，因此共用同一份弱引用表。
  function sourceReflection() {
    // 网关的同一页面共用 SDK 提供的弱表。独立编译的文件使用自己的表，
    // 不在 window 上新增绑定，也不把别的窗口中的函数登记进来。
    const shared = globalThis[Symbol.for('gin-guard.installed')]?.functionSources
    const sources = shared instanceof WeakMap ? shared : new WeakMap()
    const get = sources.get
    const set = sources.set
    const slice = ''.slice
    const native = functionPrototype.toString
    const render = new Proxy(native, {
      __proto__: null,
      apply(fn, receiver, args) {
        const entry = Reflect.apply(get, sources, [receiver])
        if (!entry) return Reflect.apply(fn, receiver, args)
        return Reflect.apply(slice, entry.text, [entry.start, entry.end])
      }
    })
    return {
      native,
      render,
      call: functionPrototype.call,
      apply: functionPrototype.apply,
      bind: functionPrototype.bind,
      reflectApply: Reflect.apply,
      remember(fn, texts, span) {
        Reflect.apply(set, sources, [fn, { text: texts[span[0]], start: span[1], end: span[2] }])
      }
    }
  }
  const reflection = image.sources ? (evaluation?.reflection ?? sourceReflection()) : null
  // 内部迭代器与业务生成器使用相同的宿主协议。保留启动时的原生操作，
  // 避免业务代码改写迭代器 next 时递归进入执行它自己的字节码。
  const generatorPrototype = Object.getPrototypeOf(entries).prototype
  const resume = generatorPrototype.next
  const reject = generatorPrototype.throw
  const finish = generatorPrototype.return
  function cursor(it) {
    return {
      __proto__: null,
      [Symbol.iterator]() {
        return this
      },
      next(value) {
        return Reflect.apply(resume, it, [value])
      },
      throw(error) {
        return Reflect.apply(reject, it, [error])
      },
      return(value) {
        return Reflect.apply(finish, it, [value])
      }
    }
  }
  // 数组迭代器原型的 next 也可能被业务代码改写。对内部表按下标遍历，
  // 否则业务 next 函数进入解释器时会再次触发自身。
  function internal(values) {
    return cursor(entries(values))
  }
  function* entries(values) {
    for (let i = 0; i < values.length; i++) yield values[i]
  }
  const arrayPrototype = Object.getPrototypeOf([])
  // 业务代码可以在 Array.prototype / Object.prototype 上添加只读下标或 getter。
  // VM 的栈仅使用捕获的三个数组方法，避免压栈、弹栈或取参时触发业务访问器。
  const stackMethods = Object.assign(Object.create(null), {
    push: [].push,
    pop: [].pop,
    splice: [].splice
  })
  const newStack = () => Object.setPrototypeOf([], stackMethods)
  const has = Object.hasOwn
  const enumerable = (object, key) => Reflect.apply(Object.prototype.propertyIsEnumerable, object, [key])
  // 同一业务脚本与它触发的动态求值共享当前调用链。独立脚本之间不互相暴露调用帧。
  const calls = evaluation?.calls ?? { current: null }

  // 编译出的脚本自带编译入口。只在第一次遇到动态文本时初始化解析器。
  // 再次进入 execute 会创建独立的常量表、指令流和程序计数器，不改写父脚本。
  let compiler = evaluation?.compiler
  function translate(source, strict = false, inFunction = false, syntax) {
    compiler ??= factory()
    return compiler.compileText(source, layers.length + 1, strict, inFunction, syntax, !!reflection)
  }

  // 只匹配当前环境的内建函数。名为 eval 或 Function 的业务回调仍走普通调用。
  const builtin = (fn) => typeof fn === 'function' && functionText(fn).includes('[native code]')
  const evaluator = globalThis.eval
  const constructors = factory
    ? [
        globalThis.Function,
        async function () {}.constructor,
        function* () {}.constructor,
        async function* () {}.constructor
      ]
    : []

  function evaluate(value, direct, env, context) {
    // ECMAScript 规定 eval 收到非字符串时直接返回原值。
    if (typeof value !== 'string') return value
    // 先由所在页面的原生求值入口检查 CSP / Trusted Types。禁止字符串求值时
    // 让原生异常原样传出，不再尝试解释。业务源码只在下面的 VM 里执行一次。
    Reflect.apply(evaluator, undefined, ['void 0'])
    // 直接 eval 继承所在类允许访问的私有名字和 super，间接调用没有这层权限。
    const home = direct ? context.home : undefined
    const privateNames = []
    if (direct)
      for (let cur = env; cur; cur = cur.parent) {
        if (cur.privateNames) privateNames.push(...cur.privateNames.keys())
      }
    const program = translate(value, direct && context.strict, direct && context.inFunction, {
      superProperty: !!home,
      superCall: !!home?.callSuper,
      initializer: !!home?.initializer,
      privateNames
    })
    const state = {
      compiler,
      calls,
      reflection,
      home,
      parent: direct ? env : context.script,
      script: context.script,
      variable: direct ? context.variable : globalThis,
      target: direct ? context.target : undefined,
      inFunction: direct && context.inFunction
    }
    return execute(program, {}, direct ? context.receiver : globalThis, undefined, factory, state)
  }

  function constructFunction(fn, args, context) {
    // 让浏览器按 Function 的规则分别校验形参与函数体，也保留 CSP 和参数转换语义。
    // 得到的原生函数仅用于读取已校验的文本，不调用该函数。
    const checked = Reflect.construct(fn, args)
    const source = '(' + functionText(checked) + '\n)'
    const program = translate(source)
    // 构造器生成的函数在 toString 中叫 anonymous，但函数体并没有同名的自引用绑定。
    // 只保留显示名称，避免遮蔽业务代码的全局 anonymous 变量。
    const generated = program.functions[1]
    generated.inferred = generated.name
    generated.name = ''
    const state = {
      compiler,
      calls,
      reflection,
      parent: context.script,
      script: context.script,
      variable: globalThis
    }
    return execute(program, {}, globalThis, undefined, factory, state)
  }

  // 动态 script 和字符串定时器仍交给浏览器调度，保留 nonce、CSP、任务队列与 currentScript。
  // 只有 VM 内对浏览器内建函数的调用才会走到这里，不替换页面的全局方法或 DOM 原型。
  function scriptText(source, module = false) {
    compiler ??= factory()
    return compiler.compileScript(
      source,
      layers.length + 1,
      module,
      functionText(execute),
      () => functionText(factory),
      !!reflection
    )
  }
  let insertions, compiledNodes
  function prepareInsertion(fn, receiver, args) {
    if (typeof HTMLScriptElement === 'undefined' || !(receiver instanceof Node)) return
    // 直接核对原型方法，不读取业务节点上同名的 getter。insertBefore 和 replaceChild
    // 的第二个参数是参照节点或将被移除的节点，不参与编译。
    if (!insertions) {
      insertions = new Set([
        Node.prototype.appendChild,
        Node.prototype.insertBefore,
        Node.prototype.replaceChild
      ])
      for (const proto of [
        Element.prototype,
        Document.prototype,
        DocumentFragment.prototype,
        CharacterData.prototype
      ]) {
        for (const name of ['append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren']) {
          const method = Object.getOwnPropertyDescriptor(proto, name)?.value
          if (method) insertions.add(method)
        }
      }
      compiledNodes = new WeakMap()
    }
    if (!insertions.has(fn)) return
    const nodes =
      fn === Node.prototype.insertBefore || fn === Node.prototype.replaceChild ? [args[0]] : args
    // 等文本拼接完毕再编译，同一节点移入文档片段后再次挂载也只处理一次。
    for (const element of internal(nodes)) {
      if (
        !(element instanceof HTMLScriptElement) ||
        element.isConnected ||
        element.hasAttribute('src') ||
        element.hasAttribute('data-guard-skip')
      )
        continue
      const type = element.type.toLowerCase().trim()
      if (
        ![
          '',
          'module',
          'application/javascript',
          'text/javascript',
          'application/ecmascript',
          'text/ecmascript'
        ].includes(type)
      )
        continue
      const text = element.textContent
      if (!text.trim() || compiledNodes.get(element) === text) continue
      const code = scriptText(text, type === 'module')
      element.textContent = code
      compiledNodes.set(element, code)
    }
  }

  // 每一层都是取指程序。如果每次读取业务指令时都重新解释外面九层的
  // 六条指令，十层执行一次加法就要运行数百万步。取指程序自身不可变，
  // 因此外层先逐条解释内层的指令字，缓存译码结果，跳转位置保持不变。
  // 业务代码的 PC 仍归本次调用独享，递归、await 和 yield 不共享执行进度。
  function decodeProgram(code, parent) {
    const decoded = Object.create(null)
    decoded.length = code.length
    if (!parent) {
      for (let pc = 0; pc < code.length; pc++) {
        decoded[pc] = { op: code[pc] & 255, arg: code[pc] >>> 8 }
      }
      return decoded
    }
    const { program, ops } = parent
    let pc = 0,
      cursor = 0,
      word,
      opcode,
      operand
    // 受损镜像也必须在有限步内停止，避免 JUMP 将页面锁死。
    let budget = program.length * (code.length + 1)
    while (pc < program.length) {
      if (--budget < 0) throw Error('取指机跳转无效')
      const { op, arg } = program[pc++]
      switch (op) {
        case ops.TEST:
          if (cursor >= code.length) pc = arg
          break
        case ops.FETCH:
          word = code[cursor++]
          break
        case ops.OPCODE:
          opcode = word & 255
          break
        case ops.OPERAND:
          operand = word >>> 8
          break
        case ops.STEP:
          decoded[cursor - 1] = { op: opcode, arg: operand }
          break
        case ops.JUMP:
          pc = arg
          break
        default:
          throw Error('取指机指令无效')
      }
    }
    if (cursor !== code.length) throw Error('取指机指令不完整')
    return decoded
  }
  let controller
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i]
    controller = { ops: layer.ops, program: decodeProgram(layer.code, controller) }
  }
  // 块号在这份字节码内唯一。使用无原型表，业务脚本替换 WeakMap.prototype.set
  // 时也不会干扰解释器或触发递归。各次调用只共享译码结果，程序计数器仍独立。
  const programs = Object.create(null)
  function machine(block) {
    let decoded = programs[block]
    if (!decoded) {
      decoded = decodeProgram(blocks[block], controller)
      programs[block] = decoded
    }
    return {
      pc: 0,
      next() {
        if (this.pc >= decoded.length) return false
        const instruction = decoded[this.pc++]
        this.op = instruction.op
        this.arg = instruction.arg
        return true
      }
    }
  }

  // 每个作用域是一张没有原型的表。捕获的是表本身，闭包才能观察后续赋值。
  function scope(parent) {
    return { vars: Object.create(null), parent }
  }
  function lookup(env, key) {
    // 非严格旧脚本的 with 还要查看原型链，跳过显式标成 unscopables 的属性。
    for (let cur = env; cur; cur = cur.parent) {
      if (cur.objectScope) {
        if (key in cur.vars) {
          const hidden = cur.vars[Symbol.unscopables]
          if (Object(hidden) !== hidden || !hidden[key]) return cur
        }
      } else if (has(cur.vars, key)) return cur
    }
    return null
  }
  // 暂时性死区从作用域建立一直持续到 INIT。坐标使用“所属环境 + 名字”，
  // 不用字符串替换 eval 源码，这样同名的内外层变量仍然相互独立。
  function checkBinding(binding, key, writing = false) {
    const slot = binding?.lexical?.get(key)
    if (!slot) return
    if (!slot.ready) throw ReferenceError(key + ' 尚未初始化')
    if (writing && (slot.kind === 'const' || slot.kind === 'using' || slot.kind === 'await using'))
      throw TypeError('Assignment to constant variable.')
  }
  function read(ref, strict) {
    checkBinding(ref.binding, ref.key)
    if (ref.missing) throw ReferenceError(ref.key + ' is not defined')
    // with 查找名字时会读取 Symbol.unscopables。它的 getter 可能删除刚找到的
    // 属性，所以实际取值时必须再做一次 HasProperty，且不能继续查找外层同名变量。
    if (ref.binding?.objectScope && !(ref.key in ref.base)) {
      if (strict) throw ReferenceError(ref.key + ' 已不在 with 对象上')
      return undefined
    }
    if (ref.privateSlot) {
      const slot = ref.privateSlot
      if (!slot.values.has(ref.base)) throw TypeError('当前对象未声明该私有成员')
      if (slot.kind === 'accessor') {
        if (!slot.get) throw TypeError('私有属性没有 getter')
        return Reflect.apply(slot.get, ref.base, [])
      }
      return slot.values.get(ref.base)
    }
    // 在首次读取引用时缓存转换后的属性键，复合赋值和 ++/-- 的写回沿用同一个键。
    // 普通赋值没有这次读取，仍应先求值右侧。空接收者在转换键之前就应抛错。
    if (
      typeof ref.key !== 'string' &&
      typeof ref.key !== 'number' &&
      typeof ref.key !== 'symbol' &&
      !nullish(ref.superProperty ? ref.superBase : ref.base)
    ) {
      ref.key = Reflect.ownKeys({ [ref.key]: 0 })[0]
    }
    if (ref.superProperty) return Reflect.get(ref.superBase, ref.key, ref.base)
    const value = ref.base[ref.key]
    // VM 直接读属性时保留内建方法的引用相等性。隐式字符串转换由宿主执行，
    // 会经由 callable 的 get 进入对应的反射方法。
    return reflection && value === reflection.render ? reflection.native : value
  }
  function write(ref, value, strict) {
    checkBinding(ref.binding, ref.key, true)
    const strictSetter = strict && ref.binding?.bridge?.[ref.key]?.[3]
    if (strictSetter) {
      strictSetter(value)
      return value
    }
    // 严格脚本里的间接 eval 仍可按非严格规则重建刚删除的全局属性。
    // 先使用宿主访问器，后续脚本同名的 let/const 必须继续优先于全局对象。
    if (!strict && ref.binding?.evalGlobals?.has(ref.key) && !(ref.key in globalThis)) {
      try {
        ref.base[ref.key] = value
      } catch (error) {
        if (!(error instanceof ReferenceError)) throw error
        Reflect.set(globalThis, ref.key, value)
      }
      return value
    }
    // 右侧求值可能删除刚才解析出的全局变量或 with 属性。严格模式写回前再检查一次。
    // 即使是非严格赋值，with 对象的 Proxy 也能观察这次存在性检查。
    if (ref.binding?.objectScope) {
      if (!(ref.key in ref.base) && strict) throw ReferenceError(ref.key + ' 已不在 with 对象上')
    } else if (strict && (ref.missing || (ref.objectBinding && !(ref.key in ref.base)))) {
      throw ReferenceError(ref.key + ' is not defined')
    }
    if (ref.privateSlot) {
      const slot = ref.privateSlot
      if (!slot.values.has(ref.base)) throw TypeError('当前对象未声明该私有成员')
      if (slot.kind === 'field') slot.values.set(ref.base, value)
      else if (slot.set) Reflect.apply(slot.set, ref.base, [value])
      else throw TypeError('私有成员不可写')
      return value
    }
    if (ref.superProperty) {
      if (!Reflect.set(ref.superBase, ref.key, value, ref.base) && strict)
        throw TypeError('父类属性不可写')
      return value
    }
    if (nullish(ref.base)) throw TypeError('不能给空值设置属性')
    if (!Reflect.set(Object(ref.base), ref.key, value, ref.base) && strict) throw TypeError('属性不可写')
    return value
  }
  // 派生构造器在 super() 之前没有 this。使用原生构造器的闭包延迟读取，
  // 在此之前只创建箭头函数而不访问 this 是允许的。
  function thisValue(context) {
    return context.home?.getThis ? context.home.getThis() : context.receiver
  }
  function privateSlot(env, name) {
    for (let cur = env; cur; cur = cur.parent) {
      const slot = cur.privateNames?.get(name)
      if (slot) return slot
    }
    throw SyntaxError('未声明的私有成员 #' + name)
  }
  function propertyName(key) {
    return typeof key === 'symbol'
      ? key.description === undefined
        ? ''
        : '[' + key.description + ']'
      : String(key)
  }
  // 由宿主创建构造器，让引擎负责原型链、new.target、super() 和派生构造器的返回值检查。
  // 业务方法、字段表达式和静态块执行的都是镜像中的指令，创建类时不拼接源码。
  function* defineClass(def, parent, context) {
    const env = scope(parent)
    if (def.name) bindLexical(env, [[def.name, 'const']])
    const strict = { ...context, strict: true }
    const derived = def.heritage >= 0
    const base = derived ? yield* run(def.heritage, env, strict) : undefined
    const constructor = def.elements.find((item) => item.kind === 'constructor')
    const instance = [],
      statics = []
    const slots = (env.privateNames = new Map())
    // 同名私有字段在不同类（包括同一段代码多次创建的类）各有独立的 WeakMap。
    // 每个类先安装完整的私有方法和访问器，再按源码顺序执行字段和静态块。
    for (const item of internal(def.elements)) {
      if (!item.private || slots.has(item.key)) continue
      const kind = ['get', 'set'].includes(item.kind) ? 'accessor' : item.kind
      slots.set(item.key, { kind, static: item.static, values: new WeakMap() })
    }
    function initialize(receiver, isStatic) {
      for (const slot of slots.values()) {
        if (slot.static !== isStatic || slot.kind === 'field') continue
        if (slot.values.has(receiver)) throw TypeError('不能重复初始化私有方法')
        slot.values.set(receiver, slot.method)
      }
      for (const { item, key, initializer } of internal(isStatic ? statics : instance)) {
        const value = initializer ? Reflect.apply(initializer, receiver, []) : undefined
        if (item.kind === 'block') continue
        if (item.infer && !value.name)
          Object.defineProperty(value, 'name', {
            configurable: true,
            value: (item.private ? '#' : '') + propertyName(key)
          })
        if (item.private) {
          const slot = slots.get(key)
          if (slot.values.has(receiver)) throw TypeError('不能重复初始化私有字段')
          slot.values.set(receiver, value)
        } else {
          // 字段使用 DefineProperty，不能触发父类原型上的同名 setter。
          Object.defineProperty(receiver, key, {
            value,
            writable: true,
            configurable: true,
            enumerable: true
          })
        }
      }
      return receiver
    }
    const hostClass = derived
      ? class extends base {
          constructor() {
            if (!constructor) return initialize(super(...internal(arguments)), false)
            const home = {
              object: klass.prototype,
              getThis: () => this,
              callSuper: (args) => initialize(super(...internal(args)), false)
            }
            return cursor(
              invoke(constructor.index, env, undefined, arguments, new.target, klass, home)
            ).next().value
          }
        }
      : class {
          constructor() {
            initialize(this, false)
            if (constructor)
              return cursor(
                invoke(constructor.index, env, this, arguments, new.target, klass, {
                  object: klass.prototype
                })
              ).next().value
          }
        }
    // 默认构造器也属于严格调用帧。字段初始化期间调用的普通函数不能看到构造器的调用者。
    const klass = callable(hostClass, { strict: true, span: def.span })
    const ctor = constructor && functions[constructor.index]
    Object.defineProperties(klass, {
      name: { value: def.name || def.inferred || '', configurable: true },
      length: { value: ctor ? (ctor.length ?? ctor.args.length) : 0, configurable: true }
    })
    for (const item of internal(def.elements)) {
      if (item.kind === 'constructor') continue
      const home = {
        object: item.static ? klass : klass.prototype,
        initializer: item.kind === 'field' || item.kind === 'block'
      }
      let key = item.key
      if (item.computed >= 0) {
        const value = yield* run(item.computed, env, strict)
        // 借用宿主的 ToPropertyKey 转换，特别是返回 Symbol 的自定义对象。
        key = Reflect.ownKeys({ [value]: true })[0]
      }
      if (item.kind === 'field' || item.kind === 'block') {
        const initializer = item.index === undefined ? null : make(item.index, env, '', null, home)
        const fields = item.static ? statics : instance
        fields.push({ item, key, initializer })
        continue
      }
      const accessor = item.kind === 'get' || item.kind === 'set'
      const name = (accessor ? item.kind + ' ' : '') + (item.private ? '#' : '') + propertyName(key)
      const method = make(item.index, env, name, null, home)
      if (item.private) slots.get(key)[item.kind] = method
      else {
        const descriptor = accessor ? { [item.kind]: method } : { value: method, writable: true }
        Object.defineProperty(home.object, key, { ...descriptor, configurable: true, enumerable: false })
      }
    }
    if (def.name) {
      env.vars[def.name] = klass
      env.lexical.get(def.name).ready = true
    }
    initialize(klass, true)
    return klass
  }

  // 使用原生运算符，保留 JS 的类型转换、短整数溢出、BigInt 和 Symbol 行为。
  function binary(op, a, b) {
    switch (op) {
      case '+':
        return a + b
      case '-':
        return a - b
      case '*':
        return a * b
      case '/':
        return a / b
      case '%':
        return a % b
      case '**':
        return a ** b
      case '|':
        return a | b
      case '&':
        return a & b
      case '^':
        return a ^ b
      case '<<':
        return a << b
      case '>>':
        return a >> b
      case '>>>':
        return a >>> b
      case '===':
        return a === b
      case '!==':
        return a !== b
      case '==':
        return a == b
      case '!=':
        return a != b
      case '<':
        return a < b
      case '>':
        return a > b
      case '<=':
        return a <= b
      case '>=':
        return a >= b
      case 'instanceof':
        return a instanceof b
      case 'in':
        return a in b
      default:
        throw Error('未知二元运算')
    }
  }
  function unary(op, value) {
    switch (op) {
      case '+':
        return +value
      case '-':
        return -value
      case '!':
        return !value
      case '~':
        return ~value
      case 'typeof':
        return typeof value
      case 'void':
        return undefined
      case 'delete':
        return true
      default:
        throw Error('未知一元运算')
    }
  }

  // 异步帧会因 await、yield 或 yield* 挂起。把动作和业务值分开传递，
  // 即使业务值恰好是含 op、value 属性的对象，也不会与 VM 自己的信号混淆。
  const waitFor = (value) => ({ op: O.AWAIT, value })
  // 如果 finally 再次 yield，委托链会以正常 next 恢复，外层按完成记录读取
  // value。让标记自身也能按返回记录传递，避免提前返回值变成 undefined。
  const returning = {
    type: 'return',
    get value() {
      return this
    }
  }

  // 调用链只覆盖当前同步执行的时间段。挂起、抛错、提前返回都会恢复上一帧。
  // eval 沿用当前帧，不能把 VM 的实现函数误认为业务代码的调用者。
  function enter(self, strict, fn, receiver, args, target) {
    const previous = calls.current
    calls.current = { self, strict, args, previous }
    try {
      return target ? Reflect.construct(fn, args, target) : Reflect.apply(fn, receiver, args)
    } finally {
      calls.current = previous
    }
  }
  const restricted = {
    caller: Object.getOwnPropertyDescriptor(functionPrototype, 'caller')?.get,
    arguments: Object.getOwnPropertyDescriptor(functionPrototype, 'arguments')?.get
  }
  // 普通调用、构造调用和可挂起函数都使用宿主的可调用对象，避免将方法、箭头函数
  // 误变为可构造函数。Proxy 只负责切换 VM 调用帧，内建 Function 原型保持原样。
  function callable(target, fn, prepare) {
    const handler = {
      __proto__: null,
      apply(func, receiver, args) {
        if (prepare) return func(Reflect.apply(prepare, receiver, args))
        return enter(wrapper, fn.strict, func, receiver, args)
      },
      construct(func, args, newTarget) {
        return enter(wrapper, fn.strict, func, undefined, args, newTarget)
      }
    }
    const wrapper = new Proxy(target, handler)
    if (!fn.generator && !fn.async && !fn.method && !fn.arrow) {
      // 新创建的业务原型应回指对外暴露的构造器，保证实例的 constructor 与 new.target 一致。
      Object.defineProperty(target.prototype, 'constructor', { __proto__: null, value: wrapper })
      if (!fn.strict) {
        // 仅旧式普通函数支持 caller、arguments。自定义属性和业务替换的访问器优先。
        const legacy = (key, receiver) =>
          (key === 'caller' || key === 'arguments') &&
          receiver === wrapper &&
          !has(target, key) &&
          Object.getPrototypeOf(target) === functionPrototype &&
          restricted[key] &&
          Object.getOwnPropertyDescriptor(functionPrototype, key)?.get === restricted[key]
        handler.get = (func, key, receiver) => {
          if (!legacy(key, receiver)) return Reflect.get(func, key, receiver)
          for (let frame = calls.current; frame; frame = frame.previous) {
            if (frame.self !== wrapper) continue
            if (key === 'caller')
              return frame.previous && !frame.previous.strict ? frame.previous.self : null
            // 函数上的 arguments 每次读取都返回调用时的实参快照，与形参映射对象相互独立。
            return mappedArguments({ args: [] }, null, frame.args, wrapper)
          }
          return null
        }
        handler.set = (func, key, value, receiver) =>
          legacy(key, receiver) || Reflect.set(func, key, value, receiver)
      }
    }
    if (reflection && fn.span) {
      reflection.remember(wrapper, image.sources, fn.span)
      // 原生字符串拼接、模板字符串、计算属性名都会触发 ToPrimitive。
      // 仅在读到原有的内建方法时参与，保留自定义 toString、访问器与 caller 的语义。
      const previous = handler.get
      handler.get = (func, key, receiver) => {
        const value = previous ? previous(func, key, receiver) : Reflect.get(func, key, receiver)
        return key === 'toString' && value === reflection.native && !has(func, key)
          ? reflection.render
          : value
      }
    }
    return wrapper
  }

  // 用生成器保存挂起时的 PC、操作数栈和异常处理现场。普通函数不创建 Promise。
  // Promise 失败时调用 throw，将异常送回业务代码中的 try/catch。
  function make(id, parent, inferred = '', lexical, home) {
    const fn = functions[id]
    // 箭头函数沿用定义位置的 this、arguments 与 new.target。
    // 对象简写方法没有 [[Construct]]，用它包装不能被 new 的业务函数。
    function call(receiver, args, target) {
      const it = invoke(
        id,
        parent,
        fn.arrow ? lexical.receiver : receiver,
        args,
        fn.arrow ? lexical.target : target,
        wrapper,
        fn.arrow ? lexical.home : home,
        fn.arrow ? lexical.inFunction : true
      )
      if (!id || (!fn.async && !fn.generator)) return cursor(it)
      // 在每一次恢复时重新入栈，防止 await 之间的其它微任务读到已经挂起的调用者。
      return {
        next: (value) => enter(wrapper, fn.strict, resume, it, [value]),
        throw: (error) => enter(wrapper, fn.strict, reject, it, [error]),
        return: (value) => enter(wrapper, fn.strict, finish, it, [value])
      }
    }
    const wrappers = {
      plain() {
        return call(this, arguments).next().value
      },
      // 只使用一个 async 函数，避免多包一层 Promise 改变微任务的先后顺序。
      async asyncCall(it) {
        if (!id) it = call(this, arguments)
        let step = it.next()
        while (!step.done) {
          let value
          try {
            value = await step.value.value
          } catch (err) {
            step = it.throw(err)
            continue
          }
          step = it.next(value)
        }
        return step.value
      },
      // 两种生成器在调用时就要完成参数初始化，不能把解构报错推迟到第一次 next()。
      // 先推进到 invoke 的内部暂停点，外部迭代器开始消费后才进入函数体。
      prepare() {
        const it = call(this, arguments)
        if (fn.generator) it.next()
        return it
      },
      *syncGen(it, signal) {
        // 使用原生 return 展开整条委托链。yield 可能位于解构默认值等子表达式，
        // 普通 next 会继续执行赋值，return 才能触发各层的 IteratorClose。
        let step = signal === returning ? it.return(returning) : it.next()
        // 立即完成时原生 return 会跳过 invoke 的解包步骤。若清理代码还有 yield，
        // 后续 next 则会完整经过 invoke，业务返回值已经解包，不能再读一次 value。
        if (signal === returning && step.done) return step.value.value
        while (!step.done) {
          let value,
            early = true
          try {
            const action = step.value
            value = action.op === O.DELEGATE ? yield* action.value : yield action.value
            early = false
          } catch (error) {
            early = false
            step = it.throw(error)
            continue
          } finally {
            if (early) {
              const result = yield* wrappers.syncGen(it, returning)
              if (result !== returning) return result
            }
          }
          step = it.next(value)
        }
        return step.value
      },
      // 原生异步生成器负责排队处理 next/throw/return，也负责 yield* 的委托协议。
      // VM 的内部生成器只管理字节码现场，不让 await 的中间结果泄漏给迭代者。
      async *asyncGen(it, signal) {
        let step = it.next(signal)
        while (!step.done) {
          const action = step.value
          let value,
            early = true
          try {
            if (action.op === O.AWAIT) value = await action.value
            else if (action.op === O.DELEGATE) value = yield* action.value
            else value = yield action.value
            early = false
          } catch (error) {
            early = false
            step = it.throw(error)
            continue
          } finally {
            if (early) {
              // 调用者用 return() 结束一次 yield 时，原生生成器会直接进入 finally。
              // 通知暂停的 VM 执行业务 finally，其中还可能出现新的 await、yield 或 return。
              // 保留原生的返回值，除非业务 finally 主动覆盖了它。
              const result = yield* wrappers.asyncGen(it, returning)
              if (result !== returning) return result
            }
          }
          step = it.next(value)
        }
        // 异步生成器显式返回表达式会再等待一次 Promise。空返回应直接完成，
        // 带表达式的 return 已在业务指令中等待，保留 undefined 的微任务顺序。
        if (step.value === undefined) return
        return step.value
      }
    }
    const target = fn.generator
      ? fn.async
        ? wrappers.asyncGen
        : wrappers.syncGen
      : fn.async
        ? wrappers.asyncCall
        : fn.arrow || fn.method
          ? wrappers.plain
          : function () {
              return call(this, arguments, new.target).next().value
            }
    const wrapper = id ? callable(target, fn, fn.async || fn.generator ? wrappers.prepare : null) : target
    Object.defineProperties(wrapper, {
      length: { __proto__: null, value: fn.length ?? fn.args.length, configurable: true },
      name: { __proto__: null, value: fn.name || inferred || fn.inferred || '', configurable: true }
    })
    return wrapper
  }
  const copyArgs = (args, start) => Reflect.apply(arrayPrototype.slice, args, [start])
  const lastParameter = (names, key) => Reflect.apply(arrayPrototype.lastIndexOf, names, [key])

  // 只有非严格模式的简单形参会和 arguments 的数字索引共享值。解释器自身是严格函数，
  // 它收到的原生 arguments.callee 不可重定义，因此第一次读取时才创建业务侧的映射对象。
  function mappedArguments(fn, vars, args, self) {
    const target = {}
    const mapped = Object.create(null)
    const define = (key, value, enumerable = false) => {
      Object.defineProperty(target, key, {
        __proto__: null,
        value,
        writable: true,
        enumerable,
        configurable: true
      })
    }
    for (let i = 0; i < args.length; i++) {
      const name = i < fn.args.length ? fn.args[i] : undefined
      // 同名参数只映射最后一项。首次读取 arguments 之前形参也可能已经被赋值。
      if (name === undefined || lastParameter(fn.args, name) !== i) {
        define(i, args[i], true)
        continue
      }
      define(i, vars[name], true)
      mapped[i] = name
      Object.defineProperty(vars, name, {
        __proto__: null,
        configurable: true,
        get: () => target[i],
        set: (value) => {
          target[i] = value
        }
      })
    }
    define('length', args.length)
    define('callee', self)
    define(Symbol.iterator, args[Symbol.iterator])

    // 删除索引、改为访问器或改为只读都会永久解除关联。若同一次 defineProperty
    // 既设置 value 又取消 writable，形参应保留本次写入的新值。
    function detach(key, value) {
      Object.defineProperty(vars, mapped[key], {
        __proto__: null,
        value,
        writable: true,
        configurable: true
      })
      delete mapped[key]
    }
    return new Proxy(target, {
      __proto__: null,
      get(object, key, receiver) {
        if (key === Symbol.toStringTag && !(key in object)) return 'Arguments'
        return Reflect.get(object, key, receiver)
      },
      deleteProperty(object, key) {
        if (!has(mapped, key)) return Reflect.deleteProperty(object, key)
        const current = object[key]
        if (!Reflect.deleteProperty(object, key)) return false
        detach(key, current)
        return true
      },
      defineProperty(object, key, descriptor) {
        const desc = { __proto__: null, ...descriptor }
        const disconnect = has(mapped, key) && ('get' in desc || 'set' in desc || desc.writable === false)
        const current = disconnect && object[key]
        if (!Reflect.defineProperty(object, key, desc)) return false
        if (disconnect) detach(key, 'value' in desc ? desc.value : current)
        return true
      }
    })
  }

  let scriptEnv
  function* invoke(id, parent, receiver, args, target, self, home, inFunction = true) {
    const fn = functions[id]
    const dynamic = id === 0 && evaluation
    const env = scope(dynamic ? evaluation.parent : parent)
    const vars = env.vars
    // 直接 eval 的非严格 var 声明进入调用者的变量环境，let/const 留在本次环境。
    // 严格求值创建全新的变量环境，但依然能写回父作用域已有的变量。
    const variable = dynamic
      ? fn.strict
        ? vars
        : evaluation.variable
      : id === 0 && !meta
        ? globalThis
        : vars
    if (id === 0) {
      env.bridge = bridge
      if (dynamic) home = evaluation.home
      scriptEnv = dynamic ? evaluation.script : meta ? null : env
      if (dynamic) target = evaluation.target
      for (const key of internal(Object.keys(bridge))) {
        const [get, set] = internal(bridge[key])
        Object.defineProperty(vars, key, { get, set })
      }
    } else {
      if (!fn.strict && !fn.arrow) receiver = nullish(receiver) ? globalThis : Object(receiver)
      // 具名函数表达式的自身名字位于参数环境外层。非严格赋值静默失败，
      // 严格赋值报错，参数或函数体自己的同名绑定仍可正常遮蔽它。
      if (fn.name) {
        const named = scope(env.parent)
        Object.defineProperty(named.vars, fn.name, { value: self })
        env.parent = named
      }
      if (fn.paramBindings) {
        // 所有形参先进入暂时性死区，随后从左到右初始化。默认值中的闭包只捕获参数环境，
        // 看不到函数体稍后声明的同名 var，非简单形参也不与 arguments 互相映射。
        const params = scope(env.parent)
        env.parent = params
        if (!fn.arrow) params.vars.arguments = args
        bindLexical(params, fn.paramBindings)
        // 默认参数中的直接 eval 不能用 var 重新声明参数环境的隐式 arguments。
        // 显式同名形参已经有自己的暂时性死区，箭头函数则没有隐式绑定。
        if (!fn.arrow && !params.lexical.has('arguments'))
          params.lexical.set('arguments', { kind: 'parameter', ready: true })
        const parameterContext = {
          receiver,
          target,
          home,
          strict: fn.strict,
          variable: params.vars,
          script: scriptEnv,
          inFunction
        }
        // 默认表达式可以改写 arguments。后续形参仍应读取调用时传入的实参列表。
        const initial = copyArgs(args)
        for (let i = 0; i < fn.args.length; i++) {
          const pattern = fn.args[i]
          const value = pattern.rest ? copyArgs(initial, i) : i < initial.length ? initial[i] : undefined
          yield* unpack(pattern, value, params, parameterContext)
        }
        for (const key of internal(fn.vars)) {
          if (has(params.vars, key) && !fn.lexical.includes(key)) vars[key] = params.vars[key]
        }
      } else {
        for (let i = 0; i < fn.args.length; i++) {
          vars[fn.args[i]] = i < args.length ? args[i] : undefined
        }
        // 箭头函数沿用上层的 arguments，同名形参优先于隐式绑定。严格模式直接沿用
        // 宿主提供的无映射对象，普通函数只有实际访问时才需要建立索引与参数的联系。
        if (!fn.arrow && !has(vars, 'arguments') && !fn.lexical.includes('arguments')) {
          if (fn.strict) vars.arguments = args
          else {
            const save = (value) => {
              Object.defineProperty(vars, 'arguments', { __proto__: null, value, writable: true })
              return value
            }
            Object.defineProperty(vars, 'arguments', {
              __proto__: null,
              configurable: true,
              get: () => save(mappedArguments(fn, vars, args, self)),
              set: save
            })
          }
        }
      }
    }
    function storage(key) {
      return dynamic && !fn.lexical.includes(key) ? variable : vars
    }
    // eval 所在的词法环境只有运行时才知道。显式 var 重名要报错，
    // Annex B 的兼容声明则保留块内函数，取消向外层复制的步骤。
    let skipped
    if (dynamic && !fn.strict) {
      for (const key of internal(fn.vars)) {
        if (fn.lexical.includes(key)) continue
        for (let cur = env.parent; cur; cur = cur.parent) {
          const kind = cur.lexical?.get(key)?.kind
          if (kind && kind !== 'simpleCatch') {
            if (!fn.annex?.includes(key)) throw SyntaxError('重复声明 ' + key)
            skipped ??= new Set()
            skipped.add(key)
            break
          }
          if (cur.vars === variable) break
        }
      }
    }
    // 全局 eval 声明函数采用定义属性的规则，不能触发现有的 getter 或 setter。
    // 在创建任何新绑定之前先检查所有冲突，避免后面的声明失败而留下部分变量。
    if (dynamic && variable === globalThis) {
      for (const entry of internal(fn.hoisted)) {
        const name = entry[0]
        const desc = Object.getOwnPropertyDescriptor(globalThis, name)
        if (desc && !desc.configurable && !(desc.enumerable && desc.writable))
          throw TypeError('不能覆盖全局属性 ' + name)
      }
    }
    for (const key of internal(fn.vars)) {
      if (skipped?.has(key)) continue
      const dest = storage(key)
      if (!has(dest, key)) {
        Object.defineProperty(dest, key, {
          __proto__: null,
          value: undefined,
          writable: true,
          enumerable: true,
          configurable: true
        })
        if (
          dynamic &&
          dest === globalThis &&
          evaluation.script?.bridge?.[key] &&
          !evaluation.script.bridge[key][4]
        ) {
          evaluation.script.evalGlobals ??= new Set()
          evaluation.script.evalGlobals.add(key)
        }
        // eval 新建的 var 允许 delete。若只是给调用者已有变量重新赋值，则保留原限制。
        if (dynamic && dest !== vars && dest !== globalThis) {
          const owner = lookup(env.parent, key)
          if (owner?.vars === dest) {
            owner.deletable ??= new Set()
            owner.deletable.add(key)
          }
        }
      }
    }
    const linked = id === 0 && image.hoistedExports
    for (const entry of internal(fn.hoisted)) {
      const [name, index] = internal(entry)
      // 已在宿主模块中提升的导出函数不能再次赋值，否则依赖方保存的引用会失效。
      if (linked && linked.includes(name)) continue
      const dest = storage(name)
      const value = make(index, env, name)
      if (dynamic && dest === globalThis) {
        const current = Object.getOwnPropertyDescriptor(dest, name)
        Object.defineProperty(dest, name, {
          __proto__: null,
          value,
          enumerable: true,
          writable: true,
          configurable: current.configurable
        })
      } else dest[name] = value
    }
    if (linked) {
      // 函数壳已提供正确的 this、实参对象和 new.target。每次调用有独立帧，
      // 私有辅助函数、导出绑定与导入访问器则始终共用这里捕获的模块环境。
      return (index, receiver, args, target) => {
        const frame = invoke(index, env, receiver, args, target)
        return enter(null, true, resume, frame, []).value
      }
    }
    const context = {
      receiver,
      home,
      target,
      strict: fn.strict,
      variable,
      skipped,
      script: dynamic ? evaluation.script : scriptEnv,
      inFunction: id ? inFunction : !!dynamic?.inFunction
    }
    if (fn.generator) yield
    const flow = yield* run(fn.entry, env, context)
    return dynamic ? context.completion : flow?.value
  }

  function bindLexical(env, bindings) {
    env.lexical = new Map()
    for (const entry of internal(bindings)) {
      const [key, kind, index] = internal(entry)
      if (kind === 'using' || kind === 'await using') env.resources ??= []
      if (kind === 'function') env.vars[key] = make(index, env, key)
      else if (!has(env.vars, key)) env.vars[key] = undefined
      env.lexical.set(key, { kind, ready: kind === 'function' })
    }
  }

  // using 先读取并保留释放方法，再完成绑定。后续修改资源上的方法不会影响退出时的调用。
  function initializeBinding(env, key, value) {
    const slot = env.lexical.get(key)
    const async = slot.kind === 'await using'
    if (async || slot.kind === 'using') {
      if (nullish(value)) {
        if (async) env.resources.push({ async })
      } else {
        if (Object(value) !== value) throw TypeError('using 需要可释放的对象')
        let method = async && Symbol.asyncDispose ? value[Symbol.asyncDispose] : undefined
        const sync = nullish(method)
        if (sync && Symbol.dispose) method = value[Symbol.dispose]
        if (typeof method !== 'function') throw TypeError('资源缺少释放方法')
        env.resources.push({ value, method, async, sync })
      }
    }
    env.vars[key] = value
    slot.ready = true
  }

  // 资源按后进先出的次序释放。正常结束、异常、提前 return 和生成器关闭都要经过这里。
  // 释放本身也可能失败，使用 SuppressedError 保留原异常和每一层释放异常。
  function* disposeAfter(resources, work) {
    let failed = false,
      failure
    try {
      return yield* work
    } catch (error) {
      failed = true
      failure = error
    } finally {
      while (resources.length) {
        const { value, method, async, sync } = resources.pop()
        try {
          const result = method && Reflect.apply(method, value, [])
          if (async) yield waitFor(sync ? undefined : result)
        } catch (error) {
          if (!failed) failure = error
          else if (typeof SuppressedError === 'function') failure = new SuppressedError(error, failure)
          else
            failure = Object.assign(new Error('释放资源时出现多个异常'), {
              name: 'SuppressedError',
              error,
              suppressed: failure
            })
          failed = true
        }
      }
      if (failed) throw failure
    }
  }

  // 解构时保留求值顺序。赋值目标中的 obj[key()] 应在读取对应属性或调用 next 之前计算，
  // 默认表达式则必须等取值后才决定是否执行。子块允许挂起，恢复后不必重复读取 getter。
  function* unpack(pattern, value, env, context, reference) {
    const evaluate = (id) => run(id, env, context)
    if (pattern.ref !== undefined && !reference) reference = yield* evaluate(pattern.ref)
    if (value === undefined && pattern.fallback !== undefined) value = yield* evaluate(pattern.fallback)
    if (reference) {
      write(reference, value, context.strict)
      return
    }
    if (pattern.name !== undefined) {
      // 模块解构也是逐个初始化。先让宿主执行对应的导出声明，再通过访问器共享这个值。
      if (env.bridge && image.moduleBindings?.includes(pattern.name)) yield { binding: true, value }
      initializeBinding(env, pattern.name, value)
      return
    }
    if (pattern.properties) {
      if (nullish(value)) throw TypeError('不能解构空值')
      const excluded = new Set()
      for (const { key, target } of internal(pattern.properties)) {
        let property = key
        // 字面键已转成字符串，数字表示计算键的子块编号。借助宿主的计算属性完成
        // ToPropertyKey，保留 Symbol，并确保有副作用的类型转换只做一次。
        if (typeof key === 'number') property = Reflect.ownKeys({ [yield* evaluate(key)]: 0 })[0]
        const ref = target.ref === undefined ? undefined : yield* evaluate(target.ref)
        let item
        if (target.rest) {
          item = {}
          for (const name of internal(Reflect.ownKeys(Object(value)))) {
            if (excluded.has(name) || !enumerable(value, name)) continue
            Object.defineProperty(item, name, {
              value: value[name],
              enumerable: true,
              configurable: true,
              writable: true
            })
          }
        } else {
          excluded.add(property)
          item = value[property]
        }
        yield* unpack(target, item, env, context, ref)
      }
      return
    }

    // 数组解构消费迭代器，支持 Set、生成器及自定义迭代对象。空位也推进迭代器，
    // 但不读 value。模式先结束时调用 return，迭代器自己抛错时则不重复关闭。
    const requireObject = (value) => {
      if (Object(value) !== value) throw TypeError('迭代器必须返回对象')
      return value
    }
    const iterator = requireObject(value[Symbol.iterator]())
    const next = iterator.next
    let done = false
    let failed = false
    function advance(readValue) {
      if (done) return
      done = true
      const result = requireObject(Reflect.apply(next, iterator, []))
      if (result.done) return
      const item = readValue ? result.value : undefined
      done = false
      return item
    }
    try {
      for (const target of internal(pattern.elements)) {
        if (!target) {
          advance(false)
          continue
        }
        const ref = target.ref === undefined ? undefined : yield* evaluate(target.ref)
        let item
        if (target.rest) {
          item = []
          while (!done) {
            const current = advance(true)
            if (!done) item.push(current)
          }
        } else item = advance(true)
        yield* unpack(target, item, env, context, ref)
      }
    } catch (err) {
      failed = true
      throw err
    } finally {
      if (!done) {
        try {
          const close = iterator.return
          if (!nullish(close)) requireObject(Reflect.apply(close, iterator, []))
        } catch (err) {
          // 关闭失败不能覆盖默认值、赋值目标等位置先抛出的异常。
          if (!failed) throw err
        }
      }
    }
  }

  // for await 优先使用异步迭代器。同步迭代器还要等待每个 value；
  // 真正的异步迭代器只等待 next() 的结果，value 字段保持原样。
  function* forAwait(object, visit, labels) {
    const method = object[Symbol.asyncIterator]
    const sync = nullish(method)
    const check = (value) => {
      if (value !== Object(value)) throw TypeError('迭代器及其结果必须为对象')
      return value
    }
    const iterator = check(Reflect.apply(sync ? object[Symbol.iterator] : method, object, []))
    const next = iterator.next
    async function fromSync(action, closing) {
      const result = check(Reflect.apply(action, iterator, []))
      const done = !!result.done
      const value = result.value
      try {
        return { done, value: await value }
      } catch (error) {
        // 同步迭代器给出的 Promise 被拒绝时，先关闭未结束的迭代器，保留原异常。
        try {
          if (!done && !closing) iterator.return?.()
        } finally {
          throw error
        }
      }
    }
    function* advance(action, closing = false) {
      const pending = sync ? fromSync(action, closing) : Reflect.apply(action, iterator, [])
      return check(yield waitFor(pending))
    }
    function* close() {
      const finish = iterator.return
      if (!nullish(finish)) yield* advance(finish, true)
    }
    while (true) {
      const result = yield* advance(next)
      if (result.done) return
      const value = result.value
      let flow
      try {
        flow = yield* visit(value)
      } catch (error) {
        try {
          yield* close()
        } finally {
          throw error
        }
      }
      if (!flow) continue
      const local = !flow.label || labels.includes(flow.label)
      if (local && flow.type === 'continue') continue
      // break、跳转到外层标签、函数返回都需要等 return() 完成。
      yield* close()
      if (local && flow.type === 'break') return
      return flow
    }
  }

  function run(block, env, context, initialized = false) {
    return cursor(interpret(block, env, context, initialized))
  }
  function* interpret(block, env, context, initialized) {
    const layout = has(image.blockBindings, block) ? image.blockBindings[block] : undefined
    if (layout && !initialized) {
      if (!layout.entry) env = scope(env)
      bindLexical(env, layout.lexical)
      if (env.resources) return yield* disposeAfter(env.resources, run(block, env, context, true))
    }
    const cpu = machine(block)
    const stack = newStack()
    const pop = () => stack.pop()
    const last = () => stack[stack.length - 1]
    // 展开时立即消费迭代器。用私有标记区分展开结果和原本就是数组的实参，
    // 不访问业务对象的标记属性，避免意外触发 getter 或 Proxy。
    let spreads
    function take(count) {
      const values = stack.splice(stack.length - count, count)
      if (!spreads) return values
      const items = newStack()
      for (const value of internal(values)) {
        const spread = spreads.get(value)
        if (spread) for (const item of internal(spread)) items.push(item)
        else items.push(value)
      }
      return Object.setPrototypeOf(items, arrayPrototype)
    }
    const child = (index) => run(index, env, context)
    const { strict } = context
    while (cpu.next()) {
      const { op, arg } = cpu
      const data = pool[arg]
      switch (op) {
        case O.BLOCK: {
          const flow = yield* child(arg)
          if (flow) return flow
          break
        }
        case O.PATTERN:
          yield* unpack(data, last(), env, context)
          break
        case O.INIT: {
          const value = pop()
          if (env.bridge && image.moduleBindings?.includes(data)) yield { binding: true, value }
          initializeBinding(env, data, value)
          break
        }
        case O.PUBLISH: {
          // 发布到声明所属的变量环境，跳过中间的 with 对象和简单 catch 参数。
          // 旧式非严格赋值遇到只读全局属性会静默失败。
          if (!context.skipped?.has(data)) Reflect.set(context.variable, data, env.vars[data])
          break
        }
        case O.COALESCE:
          if (!nullish(last())) cpu.pc = arg
          else pop()
          break
        case O.ASSIGN_OR:
        case O.ASSIGN_AND:
        case O.ASSIGN_NULLISH: {
          const current = pop()
          const skip = op === O.ASSIGN_OR ? current : op === O.ASSIGN_AND ? !current : !nullish(current)
          if (skip) {
            pop()
            stack.push(current)
            cpu.pc = arg
          }
          break
        }
        case O.OPTIONAL:
        case O.OPTIONAL_METHOD:
          if (nullish(last())) {
            pop()
            if (op === O.OPTIONAL_METHOD) pop()
            stack.push(undefined)
            cpu.pc = arg
          }
          break
        case O.RESULT:
          context.completion = pop()
          break
        case O.TEMPLATE: {
          const value = pop()
          stack.push(pop() + `${value}` + data)
          break
        }
        case O.TAG: {
          // 每个标签模板调用点都有唯一且冻结的字符串数组，重复调用必须保持对象身份。
          if (!templates.has(arg)) {
            const cooked = data.map((pair) => (pair[0] === null ? undefined : pair[0]))
            const raw = Object.freeze(data.map((pair) => pair[1]))
            Object.defineProperty(cooked, 'raw', { value: raw })
            templates.set(arg, Object.freeze(cooked))
          }
          stack.push(templates.get(arg))
          break
        }
        case O.LITERAL:
          stack.push(data)
          break
        case O.BIG:
          stack.push(BigInt(data))
          break
        case O.REGEXP:
          stack.push(new RegExp(data[0], data[1]))
          break
        case O.VOID:
          stack.push(undefined)
          break
        case O.THIS:
          stack.push(thisValue(context))
          break
        case O.CLASS:
          stack.push(
            yield* defineClass(
              data.inferred === null ? { ...data, inferred: propertyName(last()) } : data,
              env,
              context
            )
          )
          break
        case O.PRIVATE:
          stack.push({ base: pop(), key: data, privateSlot: privateSlot(env, data) })
          break
        case O.PRIVATE_IN: {
          const value = pop()
          if (value !== Object(value)) throw TypeError('in 运算符右侧应为对象')
          stack.push(privateSlot(env, data).values.has(value))
          break
        }
        case O.SUPER_PROP: {
          // super 的查找起点属于定义方法的对象，而 getter/setter 的 this 来自实际接收者。
          const key = pop()
          stack.push({
            base: pop(),
            key,
            superProperty: true,
            superBase: Object.getPrototypeOf(context.home.object)
          })
          break
        }
        case O.SUPER_CALL:
          stack.push(context.home.callSuper(take(arg)))
          break
        case O.NEWTARGET:
          stack.push(context.target)
          break
        case O.META:
          stack.push(meta)
          break
        case O.IMPORT: {
          const options = arg & 2 ? pop() : undefined
          const specifier = pop()
          // 源码阶段只读取模块源对象，不能退回普通 import 并执行模块。
          if (arg & 4) {
            if (!importSource) throw SyntaxError('当前求值环境不支持源码阶段导入')
            stack.push(importSource(specifier, options))
          } else stack.push(import(specifier, options))
          break
        }
        case O.INVALID_REF:
          throw ReferenceError('函数调用结果不是可写引用')
        case O.NAME: {
          const binding = lookup(env, data)
          const base = binding?.vars
          stack.push({
            binding,
            base: base || globalThis,
            key: data,
            missing: !base && !(data in globalThis),
            objectBinding: !base || !!binding.objectScope,
            local: !binding?.objectScope
          })
          break
        }
        case O.MEMBER: {
          const key = pop(),
            base = pop()
          stack.push({ base, key })
          break
        }
        case O.GET:
          stack.push(read(pop(), strict))
          break
        case O.TYPEOF: {
          const binding = lookup(env, data)
          checkBinding(binding, data)
          const base = binding?.vars
          if (binding?.objectScope) {
            stack.push(typeof read({ binding, base, key: data }, strict))
          } else if (base && binding.bridge && has(binding.bridge, data)) {
            stack.push(binding.bridge[data][2]())
          } else stack.push(typeof (base || globalThis)[data])
          break
        }
        case O.SET: {
          const value = pop()
          stack.push(write(pop(), value, strict))
          break
        }
        case O.UPDATE: {
          const ref = pop()
          let next = read(ref, strict)
          const old = arg & 1 ? next++ : next--
          write(ref, next, strict)
          stack.push(arg & 2 ? next : old)
          break
        }
        case O.DELETE: {
          const ref = pop()
          const remove = ref.binding?.bridge?.[ref.key]?.[4]
          if (remove) {
            stack.push(remove())
            break
          }
          if (ref.binding?.evalGlobals?.has(ref.key)) {
            stack.push(Reflect.deleteProperty(globalThis, ref.key))
            break
          }
          if (ref.superProperty) throw ReferenceError('无法删除 super 属性')
          if (nullish(ref.base)) throw TypeError('无法删除空值的属性')
          const allowed = !ref.local || !ref.binding || ref.binding.deletable?.has(ref.key)
          const result = !!allowed && Reflect.deleteProperty(Object(ref.base), ref.key)
          if (!result && strict) throw TypeError('无法删除属性')
          stack.push(result)
          break
        }
        case O.UNARY:
          stack.push(unary(data, pop()))
          break
        case O.BINARY: {
          const right = pop()
          stack.push(binary(data, pop(), right))
          break
        }
        case O.DUP:
          stack.push(last())
          break
        case O.DROP:
          pop()
          break
        case O.JUMP:
          cpu.pc = arg
          break
        case O.FALSE:
          if (!pop()) cpu.pc = arg
          break
        case O.TRUE:
          if (pop()) cpu.pc = arg
          break
        case O.HOLE:
          stack.push(hole)
          break
        case O.SPREAD: {
          const marker = {}
          spreads ??= new WeakMap()
          spreads.set(marker, [...pop()])
          stack.push(marker)
          break
        }
        case O.ARRAY: {
          const items = take(arg)
          for (let i = 0; i < items.length; i++) if (items[i] === hole) delete items[i]
          stack.push(items)
          break
        }
        case O.OBJECT:
          stack.push({})
          break
        case O.MERGE: {
          // 对象展开只复制自有可枚举属性。逐个定义数据属性，保留 Symbol 键，
          // 不调用目标上已有的 setter，也不把名为 __proto__ 的数据当作原型。
          const source = pop()
          if (!nullish(source)) {
            for (const key of internal(Reflect.ownKeys(Object(source)))) {
              if (enumerable(source, key)) {
                Object.defineProperty(last(), key, {
                  value: source[key],
                  enumerable: true,
                  configurable: true,
                  writable: true
                })
              }
            }
          }
          break
        }
        case O.PROPERTY_KEY: {
          const key = pop()
          stack.push(
            typeof key === 'symbol' || typeof key === 'string' ? key : Reflect.ownKeys({ [key]: 0 })[0]
          )
          break
        }
        case O.FIELD: {
          const value = pop(),
            key = pop(),
            obj = last()
          if (data === 'init' && key === '__proto__') {
            if (value === null || Object(value) === value) Object.setPrototypeOf(obj, value)
          } else {
            const descriptor =
              data === 'get' || data === 'set' ? { [data]: value } : { value, writable: true }
            Object.defineProperty(obj, key, { ...descriptor, enumerable: true, configurable: true })
          }
          break
        }
        case O.FUNC: {
          const fn = functions[arg]
          const home = fn.method ? { object: stack[stack.length - 2] } : undefined
          const prefix = fn.method === 'get' || fn.method === 'set' ? fn.method + ' ' : ''
          stack.push(
            make(
              arg,
              env,
              fn.method || fn.inferred === null ? prefix + propertyName(last()) : '',
              context,
              home
            )
          )
          break
        }
        case O.BIND: {
          const ref = pop()
          stack.push(ref.local ? undefined : ref.base, read(ref, strict))
          break
        }
        case O.EVAL:
        case O.CALL:
        case O.METHOD:
        case O.NEW: {
          // 附加参数也必须先求值，以保留副作用；eval 只读取第一个实参。
          const args = take(arg)
          let fn = pop()
          let receiver = op === O.METHOD || op === O.EVAL ? pop() : undefined
          // 显式借用 Function.prototype.toString 时不会经过业务对象的 get。
          // 只在 VM 调用边界识别真正的内建函数，普通业务的同名 call/apply 不受影响。
          if (reflection && op !== O.NEW) {
            if (fn === reflection.native) fn = reflection.render
            else if (
              receiver === reflection.native &&
              (fn === reflection.call || fn === reflection.apply || fn === reflection.bind)
            )
              receiver = reflection.render
            else if (fn === reflection.reflectApply && args[0] === reflection.native)
              args[0] = reflection.render
          }
          if (factory && op !== O.NEW && fn === evaluator && builtin(fn)) {
            stack.push(evaluate(args[0], op === O.EVAL, env, context))
          } else if (factory && constructors.includes(fn) && builtin(fn)) {
            stack.push(constructFunction(fn, args, context))
          } else {
            if (factory && typeof fn === 'function') {
              if (
                typeof args[0] === 'string' &&
                (fn === globalThis.setTimeout || fn === globalThis.setInterval) &&
                builtin(fn)
              )
                args[0] = scriptText(args[0])
              else if (receiver) prepareInsertion(fn, receiver, args)
            }
            stack.push(op === O.NEW ? Reflect.construct(fn, args) : Reflect.apply(fn, receiver, args))
          }
          break
        }
        case O.AWAIT:
          stack.push(yield waitFor(pop()))
          break
        case O.YIELD:
        case O.DELEGATE: {
          const response = yield { op, value: pop() }
          if (response === returning) return { type: 'return', value: returning }
          stack.push(response)
          break
        }
        // 返回、跳出循环、继续循环都以完成记录向外传递。业务 catch 只接收真正抛出的异常。
        case O.RETURN:
          return { type: 'return', value: pop() }
        case O.THROW:
          throw pop()
        case O.END:
          return pop()
        case O.BREAK:
          return { type: 'break', label: data }
        case O.CONTINUE:
          return { type: 'continue', label: data }
        case O.TRY: {
          const [body, target, handler, finalizer, bindings] = internal(data)
          let flow
          try {
            flow = yield* child(body)
          } catch (error) {
            if (handler < 0) throw error
            // catch 完成值独立于被异常打断的 try，空 catch 应返回 undefined。
            context.completion = undefined
            const local = scope(env)
            // 非严格脚本允许 eval 中的 var 与简单 catch(e) 同名，解构 catch({e}) 则不允许。
            if (target?.name !== undefined) local.vars[target.name] = error
            else if (target) {
              bindLexical(local, bindings)
              yield* unpack(target, error, local, context)
            }
            flow = yield* run(handler, local, context)
          } finally {
            if (finalizer >= 0) {
              const prior = context.completion
              // finally 的跳转只能沿用本块产生的完成值，不能继承 try 的最后一个表达式。
              context.completion = undefined
              const override = yield* child(finalizer)
              if (override) return override
              context.completion = prior
            }
          }
          if (flow) return flow
          break
        }
        case O.LOOP: {
          const [first, test, update, body, labels, initializer] = internal(data)
          let once = first,
            local = env
          // for (let …) 在首次判断条件前也创建迭代环境。初始化表达式里的
          // 闭包继续持有初值，后续条件、循环体和更新表达式互不覆盖旧环境。
          const copyIteration = () => {
            const next = scope(env)
            next.lexical = local.lexical
            Object.assign(next.vars, local.vars)
            local = next
          }
          if (initializer >= 0) {
            local = scope(env)
            yield* run(initializer, local, context)
            copyIteration()
          }
          while (once || test < 0 || (yield* run(test, local, context))) {
            once = false
            const flow = yield* run(body, local, context)
            if (flow) {
              if (flow.type === 'return' || (flow.label && !labels.includes(flow.label))) return flow
              if (flow.type === 'break') break
            }
            // 更新表达式应在下一轮的环境运行，上一轮已创建的闭包继续持有原对象。
            if (initializer >= 0) copyIteration()
            if (update >= 0) yield* run(update, local, context)
          }
          break
        }
        case O.ENUM: {
          const [target, body, labels, bindings, of, async, right] = internal(data)
          const loopScope = () => {
            if (!bindings.length) return env
            const local = scope(env)
            bindLexical(local, bindings)
            return local
          }
          const object = yield* run(right, loopScope(), context)
          function* visit(key) {
            const local = loopScope()
            yield* unpack(target, key, local, context)
            // for (using item of list) 每轮都在 continue、break 或下一轮之前释放本轮对象。
            if (local !== env && local.resources)
              return yield* disposeAfter(local.resources, run(body, local, context))
            return yield* run(body, local, context)
          }
          if (async) {
            const flow = yield* forAwait(object, visit, labels)
            if (flow) return flow
            break
          }
          // for-in 沿用宿主的属性枚举顺序，for-of 直接消费迭代器并在 break 时关闭。
          function* keys() {
            for (const key in object) yield key
          }
          for (const key of of ? object : keys()) {
            const flow = yield* visit(key)
            if (!flow) continue
            if (flow.type === 'return' || (flow.label && !labels.includes(flow.label))) return flow
            if (flow.type === 'break') break
          }
          break
        }
        case O.SWITCH: {
          const value = pop()
          const [cases, bindings] = internal(data)
          const local = bindings.length ? scope(env) : env
          if (bindings.length) bindLexical(local, bindings)
          let start = -1
          for (let i = 0; i < cases.length; i++) {
            const test = cases[i][0]
            if (test < 0) start = i
            else if ((yield* run(test, local, context)) === value) {
              start = i
              break
            }
          }
          for (let i = start; i >= 0 && i < cases.length; i++) {
            const flow = yield* run(cases[i][1], local, context)
            if (!flow) continue
            if (flow.type === 'break' && !flow.label) break
            return flow
          }
          break
        }
        case O.WITH: {
          const value = pop()
          if (nullish(value)) throw TypeError('with 需要非空对象')
          const flow = yield* run(arg, { vars: Object(value), parent: env, objectScope: true }, context)
          if (flow) return flow
          break
        }
        case O.LABEL: {
          const flow = yield* child(data[1])
          if (flow && !(flow.type === 'break' && data[0].includes(flow.label))) return flow
          break
        }
        default:
          throw Error('未知业务指令')
      }
    }
  }
  // 只有含词法导出的模块需要由 shell 在声明处逐步恢复执行，其他脚本仍一次调用。
  if (image.moduleBindings) return cursor(invoke(0, null, topThis))
  return Reflect.apply(make(0, null), topThis, [])
}
