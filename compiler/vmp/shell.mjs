// Node Worker 和浏览器共用这层包装。只把解析器验证过的标识符写入声明和访问器。
// 同一页面内的其他脚本通过宿主的全局作用域访问 var、let 和 const。
export function makeShell(link, fields, vars, lexical, immutable, strict) {
  const access = []
  const declared = new Set([...vars, ...lexical, ...immutable, ...link.imports])
  for (const id of fields) {
    const arg = id === 'v' ? 'x' : 'v'
    const set = link.imports.includes(id) ? 'void 0' : arg + '=>' + id + '=' + arg
    // 非严格脚本可以包含严格函数，后者给未声明变量赋值必须抛错。由宿主解析
    // 外部标识符，才能区分另一份脚本的 let、可删除的全局属性和未声明变量。
    const external = !strict && !declared.has(id)
    const reserved = /^(?:implements|interface|let|package|private|protected|public|static|yield)$/.test(
      id
    )
    const assign = external && !reserved ? arg + '=>{"use strict";' + id + '=' + arg + '}' : 'void 0'
    // 将缺省位置也写成自有属性，避免读取 Array.prototype[3] 等业务数据。
    const extra = external ? ',' + assign + ',()=>delete ' + id : ',void 0,void 0'
    access.push('[' + JSON.stringify(id) + ']:[()=>' + id + ',' + set + ',()=>typeof ' + id + extra + ']')
  }
  const declare = (kind, names) => (names.length ? kind + ' ' + names.join(',') + ';\n' : '')
  return {
    immutable: immutable.join(','),
    declarations: declare('var', vars) + declare('let', lexical),
    access: '{' + access.join(',') + '}'
  }
}

// 只有可能触发动态编译的脚本才携带解析器。普通脚本和多数一次性定时器可以省下这部分体积。
const dynamicNames = new Set([
  'eval',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'AsyncGeneratorFunction',
  'constructor',
  'createElement',
  'createElementNS',
  'appendChild',
  'insertBefore',
  'replaceChild',
  'append',
  'prepend',
  'before',
  'after',
  'replaceWith',
  'replaceChildren',
  'setTimeout',
  'setInterval'
])

// 如果先在模块开头声明所有 let，循环引用中的读取会过早得到 undefined。
// 让宿主依次执行真正的声明，VM 在每次完成初始化表达式后暂停，直到宿主接收该值。
// 已初始化的绑定仍通过 makeShell 的读写访问器更新，const 的只读检查由 VM 保留。
function moduleBody(image, link, run) {
  const names = new Set([...image.pool, ...link.imports, ...link.exports])
  function fresh(id) {
    while (names.has(id)) id += '_'
    return id
  }
  const iterator = fresh('_vmp_iterator')
  const step = fresh('_vmp_step')
  const hoisted = link.exports.filter((name) => !image.moduleBindings.includes(name))
  let code = hoisted.length ? 'var ' + hoisted.join(',') + ';' : ''
  code += 'const ' + iterator + '=' + run + ';let ' + step + ';'
  let resume = step + '=' + iterator + '.next();'
  if (image.functions[0].async) {
    // 仅遇到真正的 await 时让出一个微任务。导出的值本身可能是 Promise，不能解包它。
    resume += `while(!${step}.done&&!${step}.value.binding){
      let value;
      try{value=await ${step}.value.value}
      catch(error){${step}=${iterator}.throw(error);continue}
      ${step}=${iterator}.next(value)
    }`
  }
  for (const name of image.moduleBindings) code += resume + 'let ' + name + '=' + step + '.value.value;'
  return code + resume
}

// 循环依赖中，模块正文可能尚未开始执行。真实的函数声明和无初始化器的 var
// 都在模块链接阶段可用，首次调用才创建共享的 VM 分发函数，后续调用保留同一作用域。
function functionModule(image, link, run) {
  const main = image.functions[0]
  const reserved = new Set([...image.pool, ...link.imports, ...main.vars])
  function fresh(name) {
    while (reserved.has(name)) name += '_'
    return name
  }
  const cache = fresh('_vmp_dispatch')
  const load = fresh('_vmp_load')
  let code = `var ${cache};function ${load}(){return ${cache}??=${run}}`
  for (const [name, id] of main.hoisted) {
    if (!image.hoistedExports.includes(name)) continue
    const fn = image.functions[id]
    // 形参只负责宿主可见的 length。解构、默认值、剩余参数仍由 VM 处理一次。
    const params = Array.from({ length: fn.length ?? fn.args.length }, (_, i) => '_' + i)
    code += `function ${name}(${params.join(',')}){return ${load}()(${id},this,arguments,new.target)}`
  }
  return code
}

// 模块依赖和顶层 await 仍交由浏览器调度，执行器只负责链接完成后的业务语句。
export function assemble({ image, link, shell, module }, engine, browserCompiler) {
  const strict = image.functions[0].strict && !module ? '"use strict";\n' : ''
  const wait = image.functions[0].async ? 'await ' : ''
  // 所有源代码字符串都进入常量表；替换小于号以免内嵌时意外结束 script 标签。
  const factory = image.pool.some((name) => dynamicNames.has(name)) ? browserCompiler() : 'void 0'
  if (module && link.exports.length) {
    // 按声明次序排列，不能用 export 列表的顺序。两者在别名导出时可能相反。
    const exported = new Set(link.exports)
    const moduleBindings = image.functions[0].lexical.filter((name) => exported.has(name))
    if (moduleBindings.length) image = { ...image, moduleBindings }
  }
  const payload = JSON.stringify(image).replaceAll('<', '\\u003c')
  const metadata = module ? 'import.meta' : 'void 0'
  // 只在原脚本使用了该语法时保留 import.source，其他产物仍能由较旧的浏览器加载。
  // 仅有一个实参的宿主会在解析第二个逗号时直接报错，不能统一补 undefined。
  const sourceLoader =
    image.sourcePhase === 2
      ? ',void 0,(s,o)=>import.source(s,o)'
      : image.sourcePhase
        ? ',void 0,s=>import.source(s)'
        : ''
  const run =
    '(' +
    engine +
    ')(' +
    payload +
    ',' +
    shell.access +
    ',this,' +
    metadata +
    ',' +
    factory +
    sourceLoader +
    ')'
  if (image.hoistedExports) return link.prelude + functionModule(image, link, run) + '\n' + link.suffix
  if (image.moduleBindings) return link.prelude + moduleBody(image, link, run) + '\n' + link.suffix
  let call = wait + run + ';'
  // 全局 const 必须是真实常量，否则第二份普通脚本就能覆盖第一份脚本的值。
  // 执行期间用箭头函数的局部参数收集初始化结果，结束后一次性声明在宿主作用域。
  if (shell.immutable) {
    const names = shell.immutable
    // 对象解构不依赖脚本可能刚刚覆盖的 Array.prototype[Symbol.iterator]。
    call = 'const {' + names + '}=((' + names + ')=>{' + call + 'return {' + names + '}})();'
  }
  return link.prelude + strict + shell.declarations + call + '\n' + link.suffix
}
