// 主进程仅分发任务和写入报告。宿主异常退出时，记录文件和退出信号，重启工作进程继续。
import { fork, spawnSync } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { openSync, closeSync, writeSync, readFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

// 只探测明确列出的内建功能。每个选项先由独立进程试运行，旧版 Node 不识别
// 参数时不会让整批工作进程退出。原生对照和编译产物始终使用同一组开关。
function nativeFlags() {
  const features = [
    ['--js-immutable-arraybuffer', 'new ArrayBuffer(1).transferToImmutable().immutable === true'],
    ['--js-sum-precise', 'Math.sumPrecise([1e20, 1, -1e20]) === 1']
  ]
  const works = (flags, probe) =>
    spawnSync(process.execPath, [...flags, '-e', 'if (!(' + probe + ')) process.exitCode = 1'], {
      timeout: 5000,
      stdio: 'ignore'
    }).status === 0
  const flags = []
  for (const [flag, probe] of features) {
    if (!works(flags, probe) && works([...flags, flag], probe)) flags.push(flag)
  }
  return flags
}

const [path, ...args] = process.argv.slice(2)
if (!path) throw Error('请传入本地 Test262 根目录')
// 保留早期文档中的 --chrome 入口。全量模式使用命名参数，拼写错误时不要意外启动全量任务。
if (args.includes('--chrome')) {
  await import('./check-test262.mjs')
} else {
  for (const arg of args)
    if (
      !/^--(?:(?:filter|jobs|timeout|report|retry)=.+|native-flags=(?:auto|off)|reflection=(?:off|source))$/.test(
        arg
      )
    )
      throw Error('未知参数 ' + arg)
  const option = (key) => args.find((a) => a.startsWith('--' + key + '='))?.slice(key.length + 3)
  const root = resolve(path)
  // 一次运行只选一种反射策略。所有子进程和模块线程都继承它，避免只为
  // 某几个测试临时打开源码反射，或把两种配置下的通过数重复相加。
  const reflection = option('reflection') ?? (process.env.VMP_REFLECTION || 'off')
  if (!['off', 'source'].includes(reflection))
    throw Error('请指定 --reflection=source 或 --reflection=off')
  const report = resolve(option('report') ?? 'test262-results.jsonl')
  const size = Number(option('jobs') ?? Math.min(4, availableParallelism()))
  const timeout = Number(option('timeout') ?? 1500)
  if (!Number.isInteger(size) || size < 1 || size > 12 || !Number.isInteger(timeout) || timeout < 50)
    throw Error('检查 --jobs 和 --timeout 参数')
  const filter = option('filter') ? new RegExp(option('filter')) : null
  const retry = option('retry')
  function list(file) {
    const data = readFileSync(file)
    return (file.endsWith('.gz') ? gunzipSync(data) : data).toString('utf8')
  }
  const wanted = retry
    ? new Set(
        list(retry)
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((s) => JSON.parse(s))
          .filter((r) => r.status !== 'pass')
          .map((r) => r.file)
      )
    : null
  const files = readdirSync(join(root, 'test'), { recursive: true })
    .filter(
      (name) =>
        name.endsWith('.js') &&
        !name.endsWith('_FIXTURE.js') &&
        (!filter || filter.test(name)) &&
        (!wanted || wanted.has(name))
    )
    .sort()
  if (!files.length) throw Error('没有匹配的用例')
  const flags = option('native-flags') === 'off' ? [] : nativeFlags()
  const output = openSync(report, 'wx')
  console.log('Test262', process.version, files.length, '个文件，进程数', size, report)
  console.log('VMP_REFLECTION', reflection)
  console.log('工作进程额外原生选项', flags.join(' ') || '无')
  const counts = {},
    children = new Set()
  let next = 0,
    completed = 0,
    stopped = false
  function record(rows) {
    for (const row of rows) {
      counts[row.status] = (counts[row.status] ?? 0) + 1
      writeSync(output, JSON.stringify(row) + '\n')
    }
    if (++completed % 2500 === 0) console.log(completed, counts)
  }
  function stop() {
    stopped = true
    for (const p of children) p.kill()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  async function work() {
    let child,
      active,
      watchdog,
      batch = 0
    while (!stopped && next < files.length) {
      active = files[next++]
      if (!child) {
        child = fork(fileURLToPath(new URL('./test262-case.mjs', import.meta.url)), [], {
          env: { ...process.env, VMP_REFLECTION: reflection },
          execArgv: [
            ...flags,
            '--expose-gc',
            '--experimental-vm-modules',
            '--disable-warning=ExperimentalWarning',
            '--max-old-space-size=768'
          ],
          stdio: ['ignore', 'ignore', 'inherit', 'ipc']
        })
        children.add(child)
      }
      const rows = await new Promise((resolve) => {
        function end(result) {
          clearTimeout(watchdog)
          child.off('exit', exit)
          child.off('message', message)
          resolve(result)
        }
        function exit(code, signal) {
          end([{ file: active, status: 'worker', error: signal ?? 'exit ' + code }])
          children.delete(child)
          child = null
        }
        function message(result) {
          end(result)
        }
        child.once('exit', exit)
        child.once('message', message)
        const limit = /Atomics|SharedArrayBuffer/.test(active) ? Math.max(timeout, 5000) : timeout
        watchdog = setTimeout(() => child.kill('SIGKILL'), limit * 5 + 3000)
        child.send({ root, name: active, timeout })
      })
      record(rows)
      // 每隔一批主动退出，避免大量隔离上下文和动态模块的引用累积到整个进程生命周期。
      if (child && ++batch >= 900) {
        batch = 0
        children.delete(child)
        child.kill()
        child = null
      }
    }
    if (child) {
      children.delete(child)
      child.kill()
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(size, files.length) }, work))
  } finally {
    stop()
    closeSync(output)
  }
  console.log('已完成', completed, counts)
  if (completed !== files.length || counts.fail || counts.worker || counts.runner || !counts.pass)
    process.exitCode = 1
}
