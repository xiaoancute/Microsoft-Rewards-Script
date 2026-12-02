/**
 * 指纹一致性加固脚本（注入到每个页面上下文，页面脚本执行前生效）。
 *
 * 解决三个实测破绽：
 * 1. Canvas / Audio 在所有账号间完全相同 → 按账号种子加确定性微噪声
 * 2. Worker 里 navigator.platform 暴露宿主 Linux → 包装 Worker，在源码前注入覆盖
 * 3. 字体检测对任意字体都返回 true → 只对 Windows 字体白名单返回 true
 */
export interface HardeningOptions {
    seed: number
    platform: string
    languages: string[]
    hardwareConcurrency: number
    deviceMemory?: number
}

export function buildFingerprintHardeningScript(options: HardeningOptions): string {
    return `(() => {
  const SEED = ${options.seed} >>> 0
  const PLATFORM = ${JSON.stringify(options.platform)}
  const LANGS = ${JSON.stringify(options.languages)}
  const HC = ${options.hardwareConcurrency}
  const DM = ${options.deviceMemory ?? 8}

  const WINDOWS_FONTS = new Set([
    'Arial', 'Arial Black', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas',
    'Constantia', 'Corbel', 'Courier New', 'Ebrima', 'Franklin Gothic', 'Gabriola',
    'Gadugi', 'Georgia', 'Impact', 'Ink Free', 'Javanese Text', 'Leelawadee UI',
    'Lucida Console', 'Malgun Gothic', 'Microsoft Himalaya', 'Microsoft JhengHei',
    'Microsoft New Tai Lue', 'Microsoft PhagsPa', 'Microsoft Sans Serif', 'Microsoft Tai Le',
    'Microsoft YaHei', 'Microsoft Yi Baiti', 'MingLiU-ExtB', 'Mongolian Baiti', 'MS Gothic',
    'MV Boli', 'Myanmar Text', 'Nirmala UI', 'Palatino Linotype', 'Segoe MDL2 Assets',
    'Segoe Print', 'Segoe Script', 'Segoe UI', 'Segoe UI Emoji', 'Segoe UI Historic',
    'Segoe UI Symbol', 'SimSun', 'Sitka', 'Sylfaen', 'Symbol', 'Tahoma', 'Times New Roman',
    'Trebuchet MS', 'Verdana', 'Webdings', 'Wingdings', 'Yu Gothic'
  ])

  // 确定性伪随机：同一账号每次一致，不同账号不同
  const rand = (i) => {
    let x = (SEED ^ (i * 2654435761)) >>> 0
    x ^= x << 13; x >>>= 0
    x ^= x >> 17
    x ^= x << 5; x >>>= 0
    return x / 4294967296
  }

  // ---------- Canvas 噪声 ----------
  try {
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData

    const noisyCopy = (canvas) => {
      const copy = document.createElement('canvas')
      copy.width = canvas.width
      copy.height = canvas.height
      const ctx = copy.getContext('2d')
      if (!ctx) return canvas
      ctx.drawImage(canvas, 0, 0)
      try {
        // 在角落画一个像素级噪点：按种子取色、alpha 极低，
        // 稳定可复现（同账号同结果），但足以改变 PNG 哈希
        const r = SEED & 255
        const g = (SEED >>> 8) & 255
        const b = (SEED >>> 16) & 255
        ctx.fillStyle = 'rgba(' + r + ',' + g + ',' + b + ',0.02)'
        ctx.fillRect(0, 0, 2, 2)
      } catch { /* 跨域画布 */ }
      return copy
    }

    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      try { return origToDataURL.apply(noisyCopy(this), args) } catch { return origToDataURL.apply(this, args) }
    }
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const img = origGetImageData.apply(this, args)
      try {
        const d = img.data
        for (let p = 0; p < d.length; p += 1024) {
          const delta = rand(p) < 0.5 ? -1 : 1
          d[p] = Math.max(0, Math.min(255, d[p] + delta))
        }
      } catch { /* ignore */ }
      return img
    }
    const origToBlob = HTMLCanvasElement.prototype.toBlob
    HTMLCanvasElement.prototype.toBlob = function (cb, ...args) {
      try { return origToBlob.apply(noisyCopy(this), [cb, ...args]) } catch { return origToBlob.apply(this, [cb, ...args]) }
    }
  } catch { /* ignore */ }

  // ---------- Audio 噪声 ----------
  try {
    const origStart = OfflineAudioContext.prototype.startRendering
    OfflineAudioContext.prototype.startRendering = function () {
      const p = origStart.apply(this, arguments)
      return p.then(buf => {
        try {
          const d = buf.getChannelData(0)
          for (let i = 0; i < d.length; i += 997) {
            d[i] += (rand(i) - 0.5) * 5e-4
          }
        } catch { /* ignore */ }
        return buf
      })
    }
  } catch { /* ignore */ }

  // ---------- Worker platform / 语言 / 核心数 ----------
  try {
    const NativeWorker = window.Worker
    const spoofPrelude =
      'try{Object.defineProperty(navigator,"platform",{get:()=>' + JSON.stringify(PLATFORM) + '});' +
      'Object.defineProperty(navigator,"languages",{get:()=>' + JSON.stringify(LANGS) + '});' +
      'Object.defineProperty(navigator,"hardwareConcurrency",{get:()=>' + HC + '});}catch(e){}'

    // 用 importScripts 包装：不读取原脚本内容，避免同步 XHR 的限制
    window.Worker = function (url, opts) {
      try {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : ''
        if (href && href.startsWith('blob:')) {
          const wrapper =
            spoofPrelude + '\\n;try{importScripts(' + JSON.stringify(href) + ')}catch(e){}'
          return new NativeWorker(URL.createObjectURL(new Blob([wrapper], { type: 'application/javascript' })), opts)
        }
        if (href && href.startsWith('http')) {
          // 外部脚本无法包装，退化为原生
          return new NativeWorker(url, opts)
        }
      } catch { /* fallthrough */ }
      return new NativeWorker(url, opts)
    }
    window.Worker.prototype = NativeWorker.prototype
  } catch { /* ignore */ }

  // ---------- 字体白名单 ----------
  try {
    const origCheck = FontFaceSet.prototype.check
    FontFaceSet.prototype.check = function (font, text) {
      try {
        const m = /["']([^"']+)["']/.exec(font || '')
        const name = m ? m[1] : null
        if (name && !WINDOWS_FONTS.has(name)) return false
      } catch { /* ignore */ }
      return origCheck.call(this, font, text)
    }
  } catch { /* ignore */ }

  // ---------- 基础属性（如果注入器没覆盖到） ----------
  try {
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => HC })
    if (DM) Object.defineProperty(navigator, 'deviceMemory', { get: () => DM })
  } catch { /* ignore */ }
})();`
}
