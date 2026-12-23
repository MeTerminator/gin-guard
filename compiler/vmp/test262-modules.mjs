// 只用于本地 Test262。每个用例独享一张模块表，原生和编译产物不能共享模块实例。
// vm 隔离全局对象，不提供安全沙箱。只对可信的测试目录运行此工具。
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import * as vm from 'node:vm'
import { compile } from './index.mjs'

// 先验证 URL 的文件路径，再解析符号链接复查，避免相对路径或目录内的链接指向外部文件。
function localPath(root, url) {
  if (url.protocol !== 'file:' || url.host) throw new TypeError('只能加载本地模块')
  const inside = (path) => {
    const name = relative(root, path)
    if (name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) {
      throw new TypeError('模块路径超出了 Test262 根目录')
    }
  }
  const path = fileURLToPath(url)
  inside(path)
  const real = realpathSync(path)
  inside(real)
  if (!statSync(real).isFile()) throw new TypeError('模块路径必须是普通文件')
  return real
}

// 依赖文件有语法错误时，入口模块处于链接阶段。动态 import 失败则属于入口的运行期。
// 保留原异常的名称和对象身份，避免把 Test262Error 或用户自定义异常都改成 Error。
function reportFailure(error, phase) {
  if (error === Object(error) && Object.isExtensible(error)) {
    Object.defineProperty(error, 'phase', { value: phase, configurable: true })
  }
  throw error
}

export function createModuleLoader({ root, file, context, compiled, timeout = 3000 }) {
  if (!vm.SourceTextModule) throw Error('模块测试需要 node --experimental-vm-modules')
  const directory = realpathSync(root)
  const entry = pathToFileURL(realpathSync(file))
  const modules = new Map()
  const evaluations = new WeakMap()
  // 通过测试上下文自己的内建对象构造 JSON 和异常，保证 instanceof 观察到正确的原型。
  const realm = vm.runInContext('({parse: JSON.parse, TypeError, SyntaxError, Uint8Array})', context)

  function dataModule(type, path, options) {
    const data = readFileSync(path)
    let value
    if (type === 'json') value = realm.parse(data.toString('utf8'))
    else if (type === 'text') value = data.toString('utf8')
    else if (type === 'bytes') {
      const bytes = new realm.Uint8Array(data)
      if (!bytes.buffer.transferToImmutable) throw new realm.TypeError('当前宿主不支持不可变 ArrayBuffer')
      value = new realm.Uint8Array(bytes.buffer.transferToImmutable())
    } else throw new realm.TypeError('不支持的模块类型 ' + type)
    return new vm.SyntheticModule(
      ['default'],
      function () {
        this.setExport('default', value)
      },
      options
    )
  }

  function load(url, attributes) {
    // import 同一路径的 JS 与文本应得到不同的模块，重复导入相同类型只执行一次。
    const type = attributes?.type ?? 'js'
    const key = JSON.stringify([url.href, type])
    if (modules.has(key)) return modules.get(key)
    const path = localPath(directory, url)
    const options = { identifier: url.href, context }
    let mod
    if (type === 'js') {
      const source = readFileSync(path, 'utf8')
      const code = compiled ? compile(source, { module: true, nativeSyntax: true }) : source
      mod = new vm.SourceTextModule(code, {
        ...options,
        initializeImportMeta(meta) {
          meta.url = url.href
        },
        importModuleDynamically
      })
    } else mod = dataModule(type, path, options)
    modules.set(key, mod)
    return mod
  }

  function dependency(specifier, parent, attributes, phase) {
    // 不调用 Node 的包解析器。裸包名、node:、data:、网络 URL 均不在 fixture 范围内。
    if (!/^(?:\.\.?\/|file:\/\/\/)/.test(specifier)) {
      throw new realm.TypeError('只允许测试目录内的模块导入')
    }
    const child = load(new URL(specifier, parent.identifier ?? entry), attributes)
    // 普通 JS 模块没有可返回的 ModuleSource。不能把它当作常规 import
    // 执行后返回命名空间，也不能执行本来不该运行的模块副作用。
    if (phase === 'source') throw new realm.SyntaxError('此模块没有可导入的模块源码对象')
    return child
  }

  // 先按源码顺序收集整个模块图，再交给 V8 检查重复、缺失和歧义导出。
  // 进入节点就记录访问状态，循环引用会回到同一个模块，不会递归链接自己。
  function link(mod, seen = new Set()) {
    if (mod.status !== 'unlinked' || seen.has(mod)) return
    seen.add(mod)
    const children = mod.moduleRequests.map(({ specifier, attributes, phase }) => {
      const child = dependency(specifier, mod, attributes, phase)
      link(child, seen)
      return child
    })
    mod.linkRequests(children)
  }

  function instantiate(mod) {
    if (mod.status === 'unlinked') {
      link(mod)
      mod.instantiate()
    }
  }

  function evaluate(mod) {
    // 执行同步代码时可能立即 import 自己。先保存承诺，再启动求值，
    // 避免对一个正在执行的模块调用第二次 evaluate。
    if (!evaluations.has(mod)) {
      const task = Promise.withResolvers()
      evaluations.set(mod, task.promise)
      try {
        task.resolve(mod.evaluate({ timeout }))
      } catch (error) {
        task.reject(error)
      }
    }
    return evaluations.get(mod)
  }

  async function importModuleDynamically(specifier, parent, attributes, phase) {
    // 动态 import 返回 Promise，不能同步插队执行正在静态遍历中的另一个依赖。
    // 先让当前的模块求值栈退出，之后再链接和执行动态依赖。
    await Promise.resolve()
    let child
    try {
      child = dependency(specifier, parent, attributes, phase)
      instantiate(child)
    } catch (error) {
      // 编译器错误发生在 Node 主上下文，把解析错误归入执行 import 的测试上下文。
      if (error instanceof SyntaxError) throw new realm.SyntaxError(error.message)
      if (error instanceof TypeError || error.code === 'ENOENT') throw new realm.TypeError(error.message)
      throw error
    }
    await evaluate(child)
    // 返回模块对象，由 V8 创建命名空间。避免 Promise 把名为 then 的导出当成回调。
    return child
  }

  async function run() {
    let phase = 'parse'
    let timer
    try {
      const mod = load(entry)
      phase = 'resolution'
      instantiate(mod)
      phase = 'runtime'
      // evaluate 的 timeout 只能中断同步计算。悬空的顶层 await 另需墙钟超时。
      await Promise.race([
        evaluate(mod),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('模块顶层 await 超时')), timeout)
        })
      ])
    } catch (error) {
      reportFailure(error, phase)
    } finally {
      clearTimeout(timer)
    }
  }
  return { run, importModuleDynamically }
}

// 外部运行器负责准备 harness 和等待 $DONE；模块入口只负责求值至顶层代码完成。
export function runModule(options) {
  return createModuleLoader(options).run()
}

// Test262 的 <module source> 必须解析成真正的 ModuleSource。vm.Module
// 的链接接口只接受 vm.Module，无法直接传入 WebAssembly.Module。仅在一次性
// 工作线程里使用 Node 的原生模块加载器，避免修改其他用例的解析规则或模块缓存。
export function installSourceModules({ root, file, compiled, module }) {
  const directory = realpathSync(root)
  const entry = pathToFileURL(realpathSync(file)).href
  const wasm = 'test262:module-source'
  const modules = new Map()
  function resolve(specifier, parent) {
    if (specifier === '<module source>') return wasm
    if (!/^\.\.?\//.test(specifier)) throw new TypeError('只允许测试目录内的模块导入')
    return new URL(specifier, parent).href
  }
  // 只收集入口的静态依赖。线程运行测试时只读内存中的模块表，不下放给包解析器。
  function collect(url) {
    if (url === wasm || modules.has(url)) return
    const path = localPath(directory, new URL(url))
    const source = readFileSync(path, 'utf8')
    const code = compiled ? compile(source, { module: true, nativeSyntax: true }) : source
    modules.set(url, code)
    const mod = new vm.SourceTextModule(code, { identifier: url })
    for (const { specifier } of mod.moduleRequests) collect(resolve(specifier, url))
  }
  if (module) collect(entry)
  registerHooks({
    resolve(specifier, { parentURL }) {
      const url = specifier === entry && module ? entry : resolve(specifier, parentURL ?? entry)
      if (url !== wasm && !modules.has(url)) throw new TypeError('模块不在当前测试的依赖中')
      return { url, shortCircuit: true }
    },
    load(url) {
      // Wasm 魔数与版本号组成一个合法的空模块。Node 自己创建源码对象、
      // 处理同一模块的身份以及星号转导，不用普通 JS 对象替代原生模块。
      if (url === wasm) {
        const source = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
        return { format: 'wasm', source, shortCircuit: true }
      }
      if (!modules.has(url)) throw new TypeError('模块不在当前测试的依赖中')
      return { format: 'module', source: modules.get(url), shortCircuit: true }
    }
  })
  return entry
}
