// Bloque «Etiquetas»: los envíos de Mercado Envíos que hay que imprimir o entregar, y sus etiquetas oficiales en PDF.
// El armado A4 (cuántas por hoja), la vista previa y la impresión pasan en el navegador (archivos/app.js),
// con la misma lógica que la app local «Etiquetas MeLi». El servidor sólo lee ventas y trae el PDF de Mercado Libre.
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const folder = join(dirname(fileURLToPath(import.meta.url)), 'archivos')
const types = { js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  wasm: 'application/wasm', pfb: 'application/octet-stream', ttf: 'font/ttf', bcmap: 'application/octet-stream' }
// Sólo estos archivos se sirven: los de la carpeta y las bibliotecas de PDF, sin subir de carpeta.
const allowed = /^(?:[\w-]+\.(?:mjs|js|css)|lib\/[\w.-]+\.(?:mjs|js)|lib\/(?:standard_fonts|cmaps|wasm)\/[\w.-]+)$/

const printable = s => s?.mode === 'me2' && s.logistic_type !== 'fulfillment' && s.status === 'ready_to_ship' &&
  ['ready_to_print', 'printed'].includes(s.substatus)

export default function etiquetas(ctx) {
  const { ml, catalog, now, log } = ctx
  const fail = message => { throw new Error(message) }

  // Archivos del navegador: comprimidos una vez y guardados en memoria (unos 1,5 MB comprimidos en total, a demanda).
  const files = new Map()
  // La versión va en la ruta: después de cada reinicio el navegador pide los archivos nuevos, y si no, los guarda un año.
  const version = 'v' + now().toString(36)
  async function asset(path, acceptsGzip) {
    const name = path.replace(/^v[a-z0-9]+\//, '')
    if (!allowed.test(name) || name.includes('..')) return null
    let f = files.get(name)
    if (!f) {
      const body = await readFile(join(folder, name)).catch(() => null)
      if (!body) return null
      f = { body, gz: gzipSync(body), type: types[name.split('.').pop()] ?? 'application/octet-stream' }
      files.set(name, f)
    }
    return acceptsGzip ? { body: f.gz, type: f.type, gzip: true } : { body: f.body, type: f.type, gzip: false }
  }

  // Estado de cada envío, un minuto en memoria: la lista y el pedido del PDF no lo consultan dos veces.
  const seen = new Map()
  async function shipment(account, id) {
    const key = `${account}:${id}`
    const hit = seen.get(key)
    if (hit && now() - hit.at < 60000) return hit.value
    const value = await ml(account, `/shipments/${id}`)
    if (String(value?.id) !== String(id) || String(value?.sender_id) !== String(account)) fail(`El envío ${id} no es de esta cuenta`)
    if (seen.size > 2000) seen.clear()
    seen.set(key, { at: now(), value })
    return value
  }

  // Ventas pagadas de los últimos 30 días que todavía no se entregaron, agrupadas por envío (un carrito = una etiqueta).
  // Hasta 300 ventas (6 páginas): las entregadas se descartan por su tag, sin consultar su envío.
  async function pending(account, state) {
    const from = new Date(now() - 30 * 86400000).toISOString()
    const orders = []
    let total = 0
    for (let offset = 0; offset < 300; offset += 50) {
      const page = await ml(account, `/orders/search?${new URLSearchParams({ seller: account, 'order.status': 'paid', sort: 'date_desc', limit: '50',
        offset: String(offset), 'order.date_created.from': from })}`)
      orders.push(...(page?.results ?? []))
      total = page?.paging?.total ?? 0
      if (offset + 50 >= total) break
    }
    const groups = new Map()
    for (const o of orders) {
      // Las entregadas y las sospechosas de fraude se saltean sin consultar su envío («not_delivered» = todavía sin entregar: se consulta).
      if (!o?.shipping?.id || (o.tags ?? []).some(t => ['delivered', 'fraud_risk_detected'].includes(t))) continue
      const id = String(o.shipping.id)
      const g = groups.get(id) ?? { shipment: id, orders: [], date: o.date_created, lines: [] }
      g.orders.push(String(o.id))
      for (const line of o.order_items ?? []) {
        g.lines.push({ item: String(line.item?.id ?? ''), title: String(line.item?.title ?? ''), quantity: Number(line.quantity) || 0,
          variant: (line.item?.variation_attributes ?? []).map(a => a.value_name).filter(Boolean).join(' / ') })
      }
      groups.set(id, g)
    }
    const photos = new Map((await catalog(account).catch(() => [])).map(c => [c.id, c.thumb]))
    const want = state === 'entregar' ? 'printed' : 'ready_to_print'
    const rows = []
    for (const g of groups.values()) {
      const s = await shipment(account, g.shipment)
      if (!printable(s) || s.substatus !== want) continue
      rows.push({ ...g, lines: g.lines.map(l => ({ ...l, thumb: photos.get(l.item) ?? '' })),
        until: s.lead_time?.estimated_handling_limit?.date ?? s.shipping_option?.estimated_handling_limit?.date ?? null })
    }
    return { rows, more: total > 300 }
  }

  // PDF oficial de hasta 50 envíos en un solo pedido. Mercado Libre los marca como impresos al descargarlos.
  async function pdf(account, ids) {
    const list = [...new Set(ids.map(String))]
    if (!list.length || list.length > 50 || list.some(id => !/^\d{1,20}$/.test(id))) fail('Elegí entre 1 y 50 envíos')
    for (const id of list) if (!printable(await shipment(account, id))) fail(`El envío ${id} ya no está listo para imprimir: actualizá la lista`)
    const bytes = await ml(account, `/shipment_labels?shipment_ids=${list.join(',')}&response_type=pdf`, 'GET', undefined, undefined, true)
    if (!bytes || bytes.length > 20e6 || bytes.subarray(0, 5).toString() !== '%PDF-') fail('Mercado Libre no devolvió un PDF de etiquetas')
    for (const id of list) seen.delete(`${account}:${id}`) // ahora figuran impresas
    log(`etiquetas · ${list.length} envío(s) de ${account}`)
    return bytes
  }

  // Contenido de la sección; el resto lo arma archivos/app.js. Las pestañas de cuenta las pone el portal.
  const page = account => `<link rel="stylesheet" href="/panel/etiquetas/archivos/${version}/etiquetas.css">
<h1>Etiquetas</h1>
<p class="bajada">Elegí los envíos, acomodá cuántas etiquetas entran en cada hoja A4 y mandalas a la impresora, desde la PC o el celular.</p>
${account ? `<div id="etiquetas" data-cuenta="${account}"><p class="caja">Cargando…</p></div>
<script type="module" src="/panel/etiquetas/archivos/${version}/app.js"></script>` : '<p class="caja">Conectá una cuenta de Mercado Libre en Stock dinámico → Cuentas.</p>'}`

  // Los pedidos de datos de la página vuelven como texto con error, no como página.
  const asData = e => { throw Object.assign(e, { status: e.status ?? 400 }) }
  const mine = account => { try { return account() } catch (e) { throw Object.assign(e, { status: 404 }) } }
  return {
    id: 'etiquetas', title: 'Etiquetas',
    page: (params, { shown }) => page(shown?.id),
    async route({ method, path, form, params, account, headers }) {
      if (method === 'GET' && path.startsWith('/panel/etiquetas/archivos/')) {
        const file = await asset(path.slice('/panel/etiquetas/archivos/'.length), /gzip/.test(headers['accept-encoding'] ?? ''))
        return file ? { body: file.body, type: file.type, headers: { 'Cache-Control': 'private, max-age=31536000, immutable', ...(file.gzip ? { 'Content-Encoding': 'gzip' } : {}) } } : { status: 404 }
      }
      if (method === 'GET' && path === '/panel/etiquetas/envios') {
        const data = await pending(mine(account), params.get('estado') ?? '').catch(asData)
        return { body: JSON.stringify(data), type: 'application/json; charset=utf-8' }
      }
      // El PDF oficial de los envíos elegidos (POST: Mercado Libre los marca como impresos).
      if (method === 'POST' && path === '/panel/etiquetas/pdf') {
        const bytes = await pdf(mine(account), form.getAll('envio')).catch(asData)
        return { body: bytes, type: 'application/pdf', headers: { 'Content-Disposition': 'inline; filename="etiquetas.pdf"' } }
      }
      return null
    },
  }
}
