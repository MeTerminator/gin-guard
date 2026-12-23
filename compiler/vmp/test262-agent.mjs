// 仅供可信的本地 Test262 用例使用。节点间传递共享缓冲区和短报告，
// 不向测试脚本提供文件、网络或 Node 模块入口。vm 用于隔离名字，不是安全沙箱。
import { Script } from 'node:vm'
import {
  MessageChannel,
  Worker,
  isMainThread,
  receiveMessageOnPort,
  workerData
} from 'node:worker_threads'

const sleeper = new Int32Array(new SharedArrayBuffer(4))
const timing = {
  monotonicNow: () => performance.now(),
  sleep(ms) {
    Atomics.wait(sleeper, 0, 0, Math.max(0, Number(ms) || 0))
  }
}

// 父线程执行用例时可能正在同步等待，不能靠事件循环回调通知它。
// 进度值 1 代表已启动，之后每次收到广播加 1，负数表示子线程失败。
function signal(progress, value) {
  Atomics.store(progress, 0, value)
  Atomics.notify(progress, 0)
}

function runAgent({ source, port, progress, sequence }) {
  function fail(error) {
    port.postMessage({ error: String(error) })
    signal(progress, -1)
    port.close()
  }
  const agent = {
    ...timing,
    receiveBroadcast(callback) {
      // 监听期间保持端口存活，否则 waitAsync 的 Promise 尚未恢复时线程就可能退出。
      port.on('message', async ({ buffer, id, generation }) => {
        signal(progress, generation)
        try {
          await callback(buffer, id)
        } catch (error) {
          fail(error)
        }
      })
    },
    report(message) {
      const value = String(message)
      port.postMessage({ index: Atomics.add(sequence, 0, 1), value })
    },
    leaving() {
      port.close()
    }
  }
  try {
    const script = new Script(source, { filename: 'test262-agent.js' })
    signal(progress, 1)
    script.runInNewContext(
      { $262: { agent } },
      { contextCodeGeneration: { strings: false, wasm: false } }
    )
  } catch (error) {
    fail(error)
  }
}

if (!isMainThread && workerData?.test262Agent) runAgent(workerData)

// 在加载 atomicsHelper.js 之前同步安装。每个用例独享线程、队列和定时器，
// 无论断言是否成功，调用方都应在 finally 中 await 返回的清理函数。
export function installAgent(context) {
  context.$262 ??= {}
  const agents = []
  const sequence = new Int32Array(new SharedArrayBuffer(4))
  const reports = new Map()
  const timers = new Set()
  let nextReport = 0
  let failure
  const waitFor = ({ progress, port }, generation) => {
    const deadline = performance.now() + 3000
    for (;;) {
      const value = Atomics.load(progress, 0)
      if (value >= generation) return
      if (value < 0) {
        const packet = receiveMessageOnPort(port)?.message
        throw new Error(packet?.error || 'Test262 并发线程失败')
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new Error('Test262 并发线程应答超时')
      Atomics.wait(progress, 0, value, remaining)
    }
  }
  // 官方辅助脚本在宿主缺少定时器时会用连续的微任务模拟定时器。
  // 这里让事件循环有机会处理真正的 Atomics.waitAsync 完成事件。
  if (context.setTimeout === undefined) {
    context.setTimeout = (callback, ms) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        try {
          callback()
        } catch (error) {
          failure = error
          context.$DONE?.(error)
        }
      }, ms)
      timers.add(timer)
    }
  }
  context.$262.agent = {
    ...timing,
    start(source) {
      const { port1, port2 } = new MessageChannel()
      const progress = new Int32Array(new SharedArrayBuffer(4))
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { test262Agent: true, source, port: port2, progress, sequence },
        transferList: [port2],
        execArgv: [],
        env: {}
      })
      worker.on('error', (error) => {
        failure = error
      })
      const agent = { worker, port: port1, progress, generation: 1 }
      agents.push(agent)
      waitFor(agent, 1)
    },
    broadcast(buffer, id = 0) {
      // 先通知所有线程，再等每个线程确认收到，避免多个线程互相等待。
      for (const agent of agents) {
        agent.port.postMessage({ buffer, id, generation: ++agent.generation })
      }
      for (const agent of agents) waitFor(agent, agent.generation)
    },
    getReport() {
      if (failure) throw failure
      // 不同端口的读取先后可能与报告写入次序不同，使用共享序号还原原次序。
      for (const { port } of agents) {
        let packet
        while ((packet = receiveMessageOnPort(port))) {
          const { error, index, value } = packet.message
          if (error !== undefined) throw new Error(error)
          reports.set(index, value)
        }
      }
      if (!reports.has(nextReport)) return null
      const value = reports.get(nextReport)
      reports.delete(nextReport++)
      return value
    }
  }
  return async () => {
    for (const timer of timers) clearTimeout(timer)
    await Promise.all(
      agents.map(({ worker, port }) => {
        port.close()
        return worker.terminate()
      })
    )
  }
}
