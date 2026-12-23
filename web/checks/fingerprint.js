// WebGL 与时区 Worker 跨线程一致性及综合环境指纹（媒体编解码、matchMedia、screen、存储）。

import { hashDigest, safeString } from './common.js'

const softwareWebglRe = /SwiftShader|llvmpipe|Software/i
const audioCodecs = [
  'audio/ogg; codecs="vorbis"',
  'audio/wav; codecs="1"',
  'audio/mpeg;',
  'audio/x-m4a;audio/aac;'
]
const videoCodecs = [
  'video/ogg; codecs="theora"',
  'video/mp4; codecs="avc1.42E01E"',
  'video/webm; codecs="vp8, vorbis"',
  'video/mp4; codecs="mp4v.20.8, mp4a.40.2"',
  'video/mp4; codecs="mp4v.20.240, mp4a.40.2"',
  'video/x-matroska; codecs="theora, vorbis"'
]

const state = {
  webglChecked: false,
  webgl: '?'
}

function readMainWebgl(env) {
  if (env === globalThis && state.webglChecked) {
    return state.webgl
  }
  const doc = env.document
  let result = '?'
  let gl = null
  if (doc && typeof doc.createElement === 'function') {
    try {
      const canvas = doc.createElement('canvas')
      if (canvas && typeof canvas.getContext === 'function') {
        gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
        if (gl && typeof gl.getExtension === 'function' && typeof gl.getParameter === 'function') {
          const ext = gl.getExtension('WEBGL_debug_renderer_info')
          if (ext) {
            const vendor = safeString(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL))
            const renderer = safeString(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL))
            if (vendor || renderer) result = `${vendor},${renderer}`
          }
        }
      }
    } catch {
      result = '?'
    } finally {
      try {
        gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.()
      } catch {
        /* 忽略 */
      }
    }
  }
  if (env === globalThis) {
    state.webglChecked = true
    state.webgl = result
  }
  return result
}

function readMainTimezone(env) {
  const intlObj = env.Intl
  if (!intlObj || typeof intlObj.DateTimeFormat !== 'function') return '?'
  try {
    const tz = intlObj.DateTimeFormat().resolvedOptions()?.timeZone
    return tz ? String(tz) : '?'
  } catch {
    return '?'
  }
}

export function collectFingerprint(env, workerData, flags) {
  const win = env.window
  const doc = env.document
  const webgl = readMainWebgl(env)
  const tz = readMainTimezone(env)

  if (webgl !== '?' && softwareWebglRe.test(webgl)) {
    flags.add('software_webgl')
  }

  if (workerData && typeof workerData === 'object') {
    if (typeof workerData.webgl === 'string' && workerData.webgl !== '?' && webgl !== '?' && workerData.webgl !== webgl) {
      flags.add('worker_webgl_mismatch')
    }
    if (typeof workerData.tz === 'string' && workerData.tz !== '?' && tz !== '?' && workerData.tz !== tz) {
      flags.add('worker_tz_mismatch')
    }
  }

  const parts = [webgl, tz]
  try {
    parts.push(String(new Date().getTimezoneOffset()))
  } catch {
    parts.push('')
  }

  if (doc && typeof doc.createElement === 'function') {
    try {
      const audio = doc.createElement('audio')
      if (audio?.canPlayType) parts.push(audioCodecs.map((c) => audio.canPlayType(c)).join(','))
    } catch {
      /* 忽略 */
    }
    try {
      const video = doc.createElement('video')
      if (video?.canPlayType) parts.push(videoCodecs.map((c) => video.canPlayType(c)).join(','))
    } catch {
      /* 忽略 */
    }
  }

  if (win) {
    try {
      if (typeof win.MediaSource?.isTypeSupported === 'function') {
        parts.push(String(win.MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E, mp4a.40.2"')))
      }
    } catch {
      /* 忽略 */
    }
    if (typeof win.matchMedia === 'function') {
      const queries = [
        '(any-pointer: fine)',
        '(any-pointer: coarse)',
        '(any-hover: hover)',
        '(color-gamut: srgb)',
        '(color-gamut: p3)'
      ]
      try {
        parts.push(queries.map((q) => (win.matchMedia(q)?.matches ? '1' : '0')).join(''))
      } catch {
        /* 忽略 */
      }
    }
    if (win.screen) {
      const s = win.screen
      parts.push([s.width, s.height, s.availWidth, s.availHeight, s.colorDepth, s.pixelDepth].join('x'))
    }
    parts.push(
      safeString(win.devicePixelRatio),
      safeString(win.outerWidth),
      safeString(win.outerHeight),
      safeString(win.locationbar?.visible),
      safeString(win.menubar?.visible),
      safeString(win.toolbar?.visible),
      'ontouchstart' in win ? '1' : '0'
    )
    try {
      parts.push(win.localStorage ? '1' : '0')
    } catch {
      parts.push('e')
    }
    try {
      parts.push(win.sessionStorage ? '1' : '0')
    } catch {
      parts.push('e')
    }
  }

  return {
    webgl,
    tz,
    envFp: hashDigest(parts.join('|'))
  }
}
