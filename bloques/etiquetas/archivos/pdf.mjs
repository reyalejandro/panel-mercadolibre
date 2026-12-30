// Separar, acomodar en A4 y dibujar etiquetas oficiales. Misma lógica que «Etiquetas MeLi» (Interfaz/pdf.mjs),
// con rutas relativas y sin el panel de productos agregado (el que trae Mercado Libre se conserva o se recorta).
import { layout, A4, MM } from './layout.mjs'
import { regions, nativeGuideTop } from './recortes.mjs'
import * as pdfjs from './lib/pdf.mjs'

const here = path => new URL(path, import.meta.url).href
pdfjs.GlobalWorkerOptions.workerSrc = here('./lib/pdf.worker.mjs')
const options = { standardFontDataUrl: here('./lib/standard_fonts/'), cMapUrl: here('./lib/cmaps/'), cMapPacked: true, wasmUrl: here('./lib/wasm/'), isEvalSupported: false }
let pdfLib = null
const PDFLib = async () => { if (!pdfLib) { await import('./lib/pdf-lib.min.js'); pdfLib = globalThis.PDFLib } return pdfLib }
// Baja las bibliotecas por adelantado: así, al tocar Imprimir o Compartir, sólo se espera a Mercado Libre.
export const warm = () => { PDFLib(); const w = new pdfjs.PDFWorker(); w.promise.finally(() => w.destroy()) }

const ink = (data, p) => data[p + 3] > 20 && Math.min(data[p], data[p + 1], data[p + 2]) < 230

export async function extract(bytes, { name = 'PDF', key = 'archivo' } = {}) {
  const doc = await pdfjs.getDocument({ ...options, data: new Uint8Array(bytes).slice() }).promise
  const labels = []
  try {
    if (doc.numPages > 100) throw Error('El archivo supera 100 páginas. Dividilo antes de cargarlo.')
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n), viewport = page.getViewport({ scale: 1 })
      const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      await page.render({ canvasContext: ctx, viewport, background: 'white' }).promise
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const texts = (await page.getTextContent()).items.filter(t => t.str).map(t => { const [x, y] = viewport.convertToViewportPoint(t.transform[4], t.transform[5]); return { text: t.str, x, y } })
      const parts = regions(data, canvas.width, canvas.height)
      for (let r = 0; r < parts.length; r++) {
        const { left, right, top, bottom } = parts[r]
        let x0 = right, y0 = bottom, x1 = -1, y1 = -1
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
          if (ink(data, (y * canvas.width + x) * 4)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) }
        }
        if (x1 < 0) continue
        // Un margen en blanco alrededor de todo lo visible, códigos incluidos.
        x0 = Math.max(left, x0 - 8); x1 = Math.min(right, viewport.width, x1 + 9); y0 = Math.max(top, y0 - 8); y1 = Math.min(bottom, y1 + 9)
        const box = (ya, yb) => { const pts = [[x0, ya], [x1, ya], [x0, yb], [x1, yb]].map(([x, y]) => viewport.convertToPdfPoint(x, y))
          return { left: Math.min(...pts.map(p => p[0])), right: Math.max(...pts.map(p => p[0])), bottom: Math.min(...pts.map(p => p[1])), top: Math.max(...pts.map(p => p[1])) } }
        const localText = texts.filter(t => t.x >= left && t.x < right && t.y >= top && t.y < bottom).map(t => t.text).join(' ')
        const nativeProducts = /recort[aá].{0,100}(?:etiqueta|parte)|paquete viaje seguro/i.test(localText)
        const guideTop = nativeProducts ? nativeGuideTop(data, canvas.width, canvas.height, { left: Math.ceil(x0), right: Math.floor(x1), top: y0, bottom: y1 }) : null
        labels.push({ id: `${key}:${n}:${r}`, name: `${name}${doc.numPages > 1 || parts.length > 1 ? ` · ${n}.${r + 1}` : ''}`, bytes, page: n - 1, crop: box(y0, y1),
          rotation: ((page.rotate % 360) + 360) % 360, width: x1 - x0, height: y1 - y0, nativeProducts,
          guide: guideTop === null ? null : { crop: box(guideTop, y1), height: y1 - guideTop } })
      }
      canvas.width = canvas.height = 1; page.cleanup()
    }
  } finally { await doc.destroy() }
  if (!labels.length) throw Error('No se encontró contenido imprimible en el PDF.')
  return labels
}

// Sin «productos», la etiqueta que trae el detalle arriba se recorta hasta la guía; con «productos», se deja entera.
const prepare = (labels, products) => labels.map(l => l.nativeProducts && !products && l.guide ? { ...l, crop: l.guide.crop, height: l.guide.height } : l)
export const plan = (labels, perSheet, settings = {}) => layout(prepare(labels, settings.includeProducts), perSheet, settings)

// Térmica: una etiqueta por rótulo de 10 × 15 cm, de pie; las acostadas se giran y todas se achican sólo si no entran.
export const ROTULO = { width: 100 * MM, height: 150 * MM }
export function planThermal(labels, settings = {}) {
  const m = 2 * MM, w = ROTULO.width - 2 * m, h = ROTULO.height - 2 * m
  const pages = prepare(labels, settings.includeProducts).map((label, index) => {
    const turn = label.width > label.height ? 90 : 0
    const lw = turn ? label.height : label.width, lh = turn ? label.width : label.height
    const scale = Math.min(1, w / lw, h / lh), width = lw * scale, height = lh * scale
    return [{ label, index, scale, turn, width, height, x: (ROTULO.width - width) / 2, y: (ROTULO.height - height) / 2 }]
  })
  return { pages, size: ROTULO, minScale: pages.length ? Math.min(...pages.map(p => p[0].scale)) : 1 }
}

export async function compose(labels, perSheet, settings = {}) {
  const result = settings.thermal ? planThermal(labels, settings) : plan(labels, perSheet, settings)
  const sheet = settings.thermal ? ROTULO : A4
  const { PDFDocument, degrees, pushGraphicsState, popGraphicsState, concatTransformationMatrix } = await PDFLib()
  const output = await PDFDocument.create(), sources = new Map()
  for (const items of result.pages) {
    const page = output.addPage([sheet.width, sheet.height])
    for (const p of items) {
      const label = p.label
      let source = sources.get(label.bytes)
      if (!source) { source = await PDFDocument.load(label.bytes); sources.set(label.bytes, source) }
      const embedded = await output.embedPage(source.getPage(label.page), label.crop)
      const w = embedded.width * p.scale, h = embedded.height * p.scale, angle = label.rotation
      const originX = p.turn ? 0 : p.x, originY = p.turn ? 0 : p.y
      if (p.turn) page.pushOperators(pushGraphicsState(), concatTransformationMatrix(0, -1, 1, 0, p.x, p.y + p.height))
      page.drawPage(embedded, { x: originX + (angle === 180 ? w : angle === 270 ? h : 0), y: originY + (angle === 90 ? w : angle === 180 ? h : 0), width: w, height: h, rotate: degrees(-angle) })
      if (p.turn) page.pushOperators(popGraphicsState())
    }
  }
  output.setTitle(settings.thermal ? 'Etiquetas 10 × 15' : 'Etiquetas A4'); output.setProducer('Panel de Master Pet · composición de originales')
  return { bytes: await output.save(), plan: result }
}

export async function render(bytes, container, { scale = 1, cancelled = () => false } = {}) {
  const doc = await pdfjs.getDocument({ ...options, data: new Uint8Array(bytes).slice() }).promise
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      if (cancelled()) return
      const page = await doc.getPage(n), viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height)
      canvas.setAttribute('aria-label', `Hoja ${n} de ${doc.numPages}`)
      container.append(canvas)
      await page.render({ canvasContext: canvas.getContext('2d'), viewport, background: 'white' }).promise
      page.cleanup()
    }
  } finally { await doc.destroy() }
}

export const size = p => `${(p.width / MM).toFixed(0)} × ${(p.height / MM).toFixed(0)} mm`
