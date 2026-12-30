// Bloque «Ventas y etiquetas»: las ventas de un período como en Mercado Libre (foto, Flex o no, plazo, precio y neto),
// el corte del día y las etiquetas oficiales para imprimir en hoja A4, térmica 10 × 15 o Zebra (ZPL).
// El armado del PDF y la impresión pasan en el navegador (archivos/app.js); el servidor lee Mercado Libre.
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
const AR = 3 * 3600000 // Argentina, UTC−3 sin horario de verano
const day = ms => new Date(ms - AR).toISOString().slice(0, 10)
const startOf = d => Date.parse(`${d}T00:00:00-03:00`)
const weekday = ms => ['sunday', 'week', 'week', 'week', 'week', 'week', 'saturday'][new Date(ms - AR).getUTCDay()]

export default function etiquetas(ctx) {
  const { db, ml, catalog, now, log } = ctx
  const fail = message => { throw new Error(message) }
  const q = sql => db.prepare(sql)
  const has = table => !!q("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)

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

  // Lecturas que cambian poco, en memoria: un envío en curso 1 minuto, uno terminado 1 hora;
  // el corte Flex 30 minutos y la impresora de la cuenta 1 día.
  const memo = new Map()
  async function remember(key, ttl, read) {
    const hit = memo.get(key)
    if (hit && now() - hit.at < hit.ttl) return hit.value
    const value = await read()
    if (memo.size > 3000) memo.clear()
    memo.set(key, { at: now(), ttl: typeof ttl === 'function' ? ttl(value) : ttl, value })
    return value
  }
  const done = s => ['delivered', 'cancelled', 'not_delivered'].includes(s?.status)
  const shipment = (account, id) => remember(`envio:${account}:${id}`, s => done(s) ? 3600000 : 60000, async () => {
    const s = await ml(account, `/shipments/${id}`)
    if (String(s?.id) !== String(id) || String(s?.sender_id) !== String(account)) fail(`El envío ${id} no es de esta cuenta`)
    return s
  })

  // Corte de Flex que la cuenta configuró en Mercado Libre: el del rango de entrega del día o, con corte por zona, el más temprano.
  const flexCutoff = account => remember(`corte:${account}:${day(now())}`, 1800000, async () => {
    const subs = await ml(account, `/flex/sites/MLA/users/${account}/subscriptions/v1`).catch(() => null)
    const sub = (Array.isArray(subs) ? subs : []).find(s => s?.mode === 'FLEX' && s.status === 'in')
    if (!sub) return null
    const base = `/flex/sites/MLA/users/${account}/services/${sub.service_id}/configurations`
    const today = weekday(now())
    const ranges = await ml(account, `${base}/delivery-ranges/v1`).catch(() => null)
    let hours = (ranges?.delivery_ranges?.[today] ?? []).map(r => r.cutoff)
    if (sub.configuration?.set?.coverage?.capabilities?.cutoff_by_zone) {
      const zones = await ml(account, `${base}/coverage/zones/v1`).catch(() => null)
      hours = (zones?.zones ?? []).map(z => z.cutoff?.[today])
    }
    hours = hours.filter(h => Number.isInteger(h) && h >= 0 && h <= 23)
    return hours.length ? Math.min(...hours) : null
  })
  // Deja de ofrecer Flex los sábados: reescribe los rangos de entrega de la cuenta tal como están, sin el sábado.
  async function noSaturdays(account) {
    const sub = (await ml(account, `/flex/sites/MLA/users/${account}/subscriptions/v1`)).find(s => s?.mode === 'FLEX' && s.status === 'in')
    if (!sub) fail('La cuenta no tiene Flex activo')
    const path = `/flex/sites/MLA/users/${account}/services/${sub.service_id}/configurations/delivery-ranges/v1`
    const { delivery_window, delivery_ranges: { saturday, ...rest } } = await ml(account, path)
    if (saturday) await ml(account, path, 'PUT', { delivery_window, delivery_ranges: rest })
    return { antes: saturday ?? null, ahora: (await ml(account, path)).delivery_ranges }
  }
  // Drop-off de hoy, según Mercado Libre: el corte de ventas y hasta qué hora se lleva el paquete («from» en su documentación).
  // null: la cuenta no usa drop-off; sin horas: hoy no se despacha.
  const dropoffHours = account => remember(`dropoff:${account}:${day(now())}`, 1800000, async () => {
    const all = (await ml(account, `/users/${account}/shipping/schedule/xd_drop_off`).catch(() => null))?.schedule
    if (!all) return null
    const today = all[new Date(now() - AR).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }).toLowerCase()]
    const hour = h => /^\d{2}:\d{2}$/.test(h ?? '') ? h : null
    return { cutoff: hour(today?.work && today.detail?.[0]?.cutoff), until: hour(today?.work && today.detail?.[0]?.from) }
  })
  // Hasta cuándo se puede entregar cada envío: el límite que ya leyó Inicio o, si la venta es nueva, el de Mercado Libre.
  async function deadline(account, id) {
    const known = has('ventas_economia') && q('SELECT due FROM ventas_economia WHERE account=? AND shipment=? AND due > at').get(account, id)
    if (known) return new Date(known.due).toISOString()
    return remember(`limite:${account}:${id}`, d => d ? 86400000 : 60000, async () =>
      (await ml(account, `/shipments/${id}/sla`).catch(() => null))?.expected_date ?? null)
  }
  // La impresora que el vendedor eligió en Mercado Libre: con térmica, la sección arranca en 10 × 15.
  const printer = account => remember(`impresora:${account}`, 86400000, async () =>
    (await ml(account, `/users/${account}/shipping_preferences`).catch(() => null))?.thermal_printer ? 'termica' : 'a4')

  // Lo que te queda de cada venta: el cálculo de Inicio (cargos y envío facturados) cuando ya está; si no, el precio menos la comisión de la venta.
  function net(account, orders) {
    const rows = has('ventas_economia') ? q(`SELECT * FROM ventas_economia WHERE account=? AND complete=1 AND order_id IN (${orders.map(() => '?').join(',')})`)
      .all(account, ...orders.map(o => String(o.id))) : []
    const known = new Map(rows.map(r => [r.order_id, r]))
    let value = 0, estimated = false, shipping = false
    for (const o of orders) {
      const r = known.get(String(o.id))
      if (r) {
        value += (r.total - r.fee_pct - r.fee_fixed - r.fee_other - r.taxes) / 100
        if (!shipping) value += (r.flex_comp - r.ship_seller) / 100 // el envío del carrito se cuenta una vez
        shipping = true
        continue
      }
      estimated = true
      value += (Number(o.total_amount) || 0) - (o.order_items ?? []).reduce((t, l) => t + (Number(l.sale_fee) || 0) * (Number(l.quantity) || 0), 0)
    }
    return { value: Math.round(value), estimated }
  }

  // Ventas pagadas, una fila por envío (un carrito = una etiqueta): las de un período de hasta 31 días o, sin fechas,
  // las pendientes: las que tienen la etiqueta lista y no se despacharon, sin importar cuándo se vendieron. Hasta 500 ventas.
  async function sales(account, from, to) {
    const pending = !from
    if (!pending && ![from, to].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) || startOf(to) < startOf(from)) fail('Elegí un rango de fechas válido')
    if (!pending && startOf(to) - startOf(from) > 30 * 86400000) fail('Elegí un rango de hasta 31 días')
    const filter = pending ? { 'shipping.status': 'ready_to_ship' }
      : { 'order.date_created.from': new Date(startOf(from)).toISOString(), 'order.date_created.to': new Date(startOf(to) + 86400000 - 1).toISOString() }
    const orders = []
    let total = 0
    for (let offset = 0; offset < 500; offset += 50) {
      const page = await ml(account, `/orders/search?${new URLSearchParams({ seller: account, 'order.status': 'paid', sort: 'date_desc', limit: '50', offset: String(offset), ...filter })}`)
      orders.push(...(page?.results ?? []))
      total = page?.paging?.total ?? 0
      if (offset + 50 >= total) break
    }
    const groups = new Map()
    for (const o of orders) {
      if ((o.tags ?? []).includes('fraud_risk_detected')) continue
      const key = o.shipping?.id ? String(o.shipping.id) : `venta-${o.id}`
      const g = groups.get(key) ?? { shipment: o.shipping?.id ? key : null, orders: [], date: o.date_created, delivered: false, lines: [] }
      g.orders.push(o)
      g.delivered ||= (o.tags ?? []).includes('delivered')
      if (Date.parse(o.date_created) < Date.parse(g.date)) g.date = o.date_created
      for (const l of o.order_items ?? []) {
        g.lines.push({ item: String(l.item?.id ?? ''), title: String(l.item?.title ?? ''), quantity: Number(l.quantity) || 0,
          variant: (l.item?.variation_attributes ?? []).map(a => a.value_name).filter(Boolean).join(' / ') })
      }
      groups.set(key, g)
    }
    const photos = new Map((await catalog(account).catch(() => [])).map(c => [c.id, c.thumb]))
    const rows = []
    for (const g of groups.values()) {
      // Las entregadas se muestran sin consultar su envío: ya no cambian ni se imprimen.
      const s = g.shipment && !g.delivered ? await shipment(account, g.shipment).catch(() => null) : null
      const state = !g.shipment ? 'sin-envio' : g.delivered ? 'entregada' : !s ? 'desconocido'
        : printable(s) ? (s.substatus === 'printed' ? 'entregar' : 'imprimir') : s.status
      if (pending && !['imprimir', 'entregar', 'desconocido'].includes(state)) continue
      const { value, estimated } = net(account, g.orders)
      rows.push({
        shipment: g.shipment, orders: g.orders.map(o => String(o.id)), date: g.date, state,
        logistic: String(s?.logistic?.type ?? s?.logistic_type ?? ''),
        until: ['imprimir', 'entregar'].includes(state) ? await deadline(account, g.shipment) : null,
        city: String(s?.receiver_address?.city?.name ?? s?.destination?.shipping_address?.city?.name ?? ''),
        price: Math.round(g.orders.reduce((t, o) => t + (Number(o.total_amount) || 0), 0)), net: value, estimated,
        lines: g.lines.map(l => ({ ...l, thumb: photos.get(l.item) ?? '' })),
      })
    }
    return { rows, more: total > 500, cutoff: await flexCutoff(account), dropoff: await dropoffHours(account), printer: await printer(account), today: day(now()) }
  }

  // Etiquetas oficiales de hasta 50 envíos en un solo pedido, en PDF o ZPL. Mercado Libre los marca como impresos al traerlos.
  async function labels(account, ids, format) {
    const list = [...new Set(ids.map(String))]
    if (!list.length || list.length > 50 || list.some(id => !/^\d{1,20}$/.test(id))) fail('Elegí entre 1 y 50 envíos')
    // Con lo que ya mostró la lista alcanza: volver a leer cada envío demoraba el menú de compartir más de lo que dura el toque.
    for (const id of list) if (!printable(memo.get(`envio:${account}:${id}`)?.value ?? await shipment(account, id))) fail(`El envío ${id} ya no está listo para imprimir: actualizá la lista`)
    const zpl = format === 'zpl'
    const bytes = await ml(account, `/shipment_labels?shipment_ids=${list.join(',')}&response_type=${zpl ? 'zpl2' : 'pdf'}`, 'GET', undefined, undefined, true, true)
    if (!bytes?.length || bytes.length > 20e6) fail('Mercado Libre no devolvió las etiquetas')
    const head = bytes.subarray(0, 5).toString()
    if (!zpl && head !== '%PDF-') fail('Mercado Libre no devolvió un PDF de etiquetas')
    for (const id of list) memo.delete(`envio:${account}:${id}`) // ahora figuran impresas
    log(`etiquetas · ${list.length} envío(s) de ${account} · ${zpl ? 'ZPL' : 'PDF'}`)
    if (!zpl) return { body: bytes, type: 'application/pdf', name: 'etiquetas.pdf' }
    // El ZPL puede venir suelto o dentro de un ZIP.
    return head.startsWith('PK') ? { body: bytes, type: 'application/zip', name: 'etiquetas-zpl.zip' } : { body: bytes, type: 'text/plain; charset=utf-8', name: 'etiquetas.zpl' }
  }

  // Contenido de la sección; el resto lo arma archivos/app.js. Las pestañas de cuenta las pone el portal.
  const page = account => `<link rel="stylesheet" href="/panel/etiquetas/archivos/${version}/etiquetas.css">
<h1>Ventas y etiquetas</h1>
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
      if (method === 'GET' && path === '/panel/etiquetas/ventas') {
        const today = day(now())
        const data = await (params.get('pendientes') ? sales(mine(account)) : sales(mine(account), params.get('desde') || today, params.get('hasta') || today)).catch(asData)
        return { body: JSON.stringify(data), type: 'application/json; charset=utf-8' }
      }
      if (method === 'POST' && path === '/panel/etiquetas/flex/sin-sabados') {
        return { body: JSON.stringify(await noSaturdays(mine(account)).catch(asData)), type: 'application/json; charset=utf-8' }
      }
      // Las etiquetas de los envíos elegidos (POST: Mercado Libre los marca como impresos).
      if (method === 'POST' && path === '/panel/etiquetas/pdf') {
        const file = await labels(mine(account), form.getAll('envio'), form.get('formato')).catch(asData)
        return { body: file.body, type: file.type, headers: { 'Content-Disposition': `${file.type === 'application/pdf' ? 'inline' : 'attachment'}; filename="${file.name}"` } }
      }
      return null
    },
  }
}
