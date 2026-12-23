// 通用 Blob Worker 运行器；具体探测脚本源码由构建期按启用模块拼接注入。

let cachedWorkerPromise = null
let cachedSource = null

export function runWorkerProbe(env, source) {
  if (!source) return Promise.resolve(null)
  const win = env.window
  const WorkerCtor = env.Worker
  const BlobCtor = env.Blob
  const URLCtor = env.URL
  if (
    typeof win === 'undefined' ||
    win === null ||
    typeof WorkerCtor !== 'function' ||
    typeof BlobCtor !== 'function' ||
    typeof URLCtor?.createObjectURL !== 'function'
  ) {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    let worker
    let url
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        worker?.terminate()
      } catch {
        /* 忽略 */
      }
      try {
        if (url && typeof URLCtor.revokeObjectURL === 'function') URLCtor.revokeObjectURL(url)
      } catch {
        /* 忽略 */
      }
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), 300)
    try {
      const blob = new BlobCtor([source], { type: 'text/javascript' })
      url = URLCtor.createObjectURL(blob)
      worker = new WorkerCtor(url)
      worker.onmessage = (event) => finish(event?.data ?? null)
      worker.onerror = () => finish(null)
    } catch {
      finish(null)
    }
  })
}

export function startWorkerProbe(source) {
  if (!source) return Promise.resolve(null)
  if (!cachedWorkerPromise || cachedSource !== source) {
    cachedSource = source
    cachedWorkerPromise = runWorkerProbe(globalThis, source)
  }
  return cachedWorkerPromise
}

export function getWorkerProbe(source) {
  return startWorkerProbe(source)
}
