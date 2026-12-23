// Canvas API 原生形态、像素完整性与双画布抗噪点检测。

import { isNativeFunction } from './common.js'

const state = {
  checked: false,
  flags: []
}

export function collectCanvas(env, flags) {
  const win = env.window
  const doc = env.document
  if (!win || !doc) return

  // 每次都重新校验 Canvas API 的原生形态，防止页面加载后 Hook。
  const ctxProto = win.CanvasRenderingContext2D?.prototype
  const canvasProto = win.HTMLCanvasElement?.prototype
  if (ctxProto?.getImageData && !isNativeFunction(ctxProto.getImageData)) {
    flags.add('canvas_api_tampered')
  }
  if (canvasProto?.toDataURL && !isNativeFunction(canvasProto.toDataURL)) {
    flags.add('canvas_api_tampered')
  }
  if (canvasProto?.toBlob && !isNativeFunction(canvasProto.toBlob)) {
    flags.add('canvas_api_tampered')
  }

  if (env === globalThis && state.checked) {
    for (const f of state.flags) flags.add(f)
    return
  }

  const localFlags = []
  if (typeof doc.createElement === 'function') {
    try {
      const c1 = doc.createElement('canvas')
      if (c1 && typeof c1.getContext === 'function') {
        c1.width = 12
        c1.height = 12
        const ctx1 = c1.getContext('2d', { willReadFrequently: true })
        if (ctx1 && typeof ctx1.fillRect === 'function' && typeof ctx1.getImageData === 'function') {
          if (typeof ctx1.measureText === 'function') {
            try {
              const m = ctx1.measureText('')
              if (m && m.width !== 0) localFlags.push('canvas_pixel_tampered')
            } catch {
              /* 忽略 */
            }
          }
          ctx1.fillStyle = '#ff0000'
          ctx1.fillRect(0, 0, 1, 1)
          const pixel = ctx1.getImageData(0, 0, 1, 1)?.data
          if (!pixel || pixel[0] !== 255 || pixel[1] !== 0 || pixel[2] !== 0 || pixel[3] !== 255) {
            localFlags.push('canvas_pixel_tampered')
          }

          // 双画布相同绘制对比，检测随机 Canvas 噪点插件。
          const draw = (canvas) => {
            canvas.width = 12
            canvas.height = 12
            const ctx = canvas.getContext('2d', { willReadFrequently: true })
            ctx.textBaseline = 'top'
            ctx.fillStyle = 'rgba(102, 153, 204, 0.8)'
            ctx.fillRect(0, 0, 12, 12)
            ctx.fillStyle = 'rgba(20, 40, 60, 1)'
            if (typeof ctx.fillText === 'function') ctx.fillText('V', 1, 1)
            return ctx.getImageData(0, 0, 12, 12)?.data
          }
          const c2 = doc.createElement('canvas')
          const d1 = draw(c1)
          const d2 = draw(c2)
          if (d1 && d2 && d1.length === d2.length) {
            for (let i = 0; i < d1.length; i++) {
              if (d1[i] !== d2[i]) {
                localFlags.push('canvas_noise_detected')
                break
              }
            }
          }
        }
      }
    } catch {
      /* 忽略无 Canvas 支持的环境 */
    }
  }

  for (const f of localFlags) flags.add(f)
  if (env === globalThis) {
    state.checked = true
    state.flags = localFlags
  }
}
