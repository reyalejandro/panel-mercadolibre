// Ventas y etiquetas: el corte del día, las ventas del período como en Mercado Libre y la impresión de las elegidas
// en hoja A4 (1 a 20 por hoja), térmica 10 × 15 o Zebra (ZPL). Sin animaciones (pedido del dueño).
// Con data-resumen (Stock dinámico) muestra sólo las pendientes, sin cabecera ni períodos.
import { extract, compose, plan, render } from './pdf.mjs'

const LABEL = { width: 283.46, height: 425.2 } // 10 × 15 cm: medida de Mercado Envíos, para calcular antes de traerlas
const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (v === true) el.setAttribute(k, '')
    else if (v !== false && v != null) el.setAttribute(k, v)
  }
  el.append(...children.flat().filter(c => c != null && c !== false))
  return el
}
const IPHONE = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) // el iPad se presenta como Mac
const pesos = n => '$ ' + Math.round(n).toLocaleString('es-AR')
const AR = 3 * 3600000
const dia = ms => new Date(ms - AR).toISOString().slice(0, 10)
const hora = iso => new Date(iso).toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const fecha = iso => new Date(iso).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'long', day: 'numeric', month: 'numeric' })
const faltan = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min` }
const LOGISTICA = { self_service: ['Flex', 'flex'], cross_docking: ['Colecta', 'colecta'], xd_drop_off: ['Places', 'colecta'], drop_off: ['Correo', 'colecta'], fulfillment: ['Full', 'colecta'] }
const ESTADO = { imprimir: 'Para imprimir', entregar: 'Impresa', shipped: 'En camino', cancelled: 'Cancelada',
  not_delivered: 'No entregada', pending: 'Pendiente', handling: 'En preparación', 'sin-envio': 'Sin envío', desconocido: 'Sin datos del envío' }
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`
const icono = () => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 16 16'); s.setAttribute('aria-hidden', 'true')
  s.innerHTML = '<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" stroke-width="2"/>'; return s }

function start(root) {
  const account = root.dataset.cuenta
  const resumen = 'resumen' in root.dataset
  const hoy = dia(Date.now())
  const s = { pendientes: true, desde: hoy, hasta: hoy, estado: 'imprimir', rows: [], selected: new Set(), cutoff: null, formato: '', porHoja: 3, productos: true,
    busy: '', error: '', loading: true, more: false, listo: null }

  // ---- Estructura fija
  const aviso = h('p', { class: 'et-aviso', role: 'status', 'aria-live': 'polite' })
  const corte = h('div', { class: 'et-corte' })
  const kpis = h('div', { class: 'et-kpis' })
  const rangos = h('div', { class: 'et-grupo', role: 'group', 'aria-label': 'Período' })
  const desde = h('input', { type: 'date', 'aria-label': 'Desde', max: hoy, onchange: e => setRange(e.target.value, s.hasta) })
  const hasta = h('input', { type: 'date', 'aria-label': 'Hasta', max: hoy, onchange: e => setRange(s.desde, e.target.value) })
  const estados = h('div', { class: 'et-grupo', role: 'group', 'aria-label': 'Estado' })
  const contador = h('output', { class: 'et-contador', 'aria-live': 'polite' })
  const lista = h('div', { class: 'et-lista' })
  const formatos = h('div', { class: 'et-formato', role: 'group', 'aria-label': 'Impresora' })
  const porHoja = h('select', { 'aria-label': 'Etiquetas por hoja', onchange: e => { s.porHoja = Number(e.target.value); draw() } },
    ...[1, 2, 3, 4, 6, 8, 10, 12, 15, 20].map(n => h('option', { value: n }, n === 3 ? '3 · tamaño oficial' : String(n))))
  const variante = h('label', { class: 'et-variante' }, 'Por hoja ', porHoja)
  const productos = h('label', { class: 'et-variante' }, h('input', { type: 'checkbox', checked: true, onchange: e => { s.productos = e.target.checked } }), 'Con el detalle de productos')
  const reduccion = h('small', { class: 'et-reduccion' })
  const descargar = h('button', { class: 'et-sec', onclick: () => run('descargar') }, 'Descargar')
  const imprimir = h('button', { class: 'et-boton', onclick: () => IPHONE && s.listo && !s.selected.size ? abrir() : run('imprimir') })
  const whatsapp = h('button', { class: 'et-sec et-whatsapp', onclick: () => s.listo && !s.selected.size ? abrir() : run('whatsapp') })
  const todas = h('button', { class: 'et-link', onclick: () => { const elegibles = visibles().filter(elegible).map(r => r.shipment)
    s.selected = new Set(elegibles.every(id => s.selected.has(id)) ? [] : elegibles); draw() } })

  const dock = h('div', { class: 'et-dock' }, h('div', { class: 'et-dock-fila' }, formatos, variante, productos, reduccion, h('span', { class: 'et-empuje' }), descargar, h('div', { class: 'et-final' }, whatsapp, imprimir)))
  root.replaceChildren(
    h('div', { class: 'et-cabeza', role: 'region', 'aria-label': 'Resumen', hidden: resumen }, corte, kpis),
    h('div', { class: 'et-filtros' }, ...(resumen ? [] : [rangos, h('span', { class: 'et-rango' }, 'Del ', desde, ' al ', hasta), h('span', { class: 'et-sep' })]), estados, contador),
    aviso,
    h('div', { class: 'et-acciones' }, todas),
    lista,
    dock)

  const elegible = r => r.state === 'imprimir' || r.state === 'entregar'
  // Las entregadas no se listan (pedido del dueño); sí suman en el resumen del período.
  const sinEntregar = () => s.rows.filter(r => r.state !== 'entregada' && r.state !== 'delivered')
  const visibles = () => sinEntregar().filter(r => s.estado === 'todas' || r.state === s.estado)
  function setPendientes() { s.pendientes = true; s.selected.clear(); s.listo = null; load() }
  function setRange(a, b) {
    if (!a || !b) return
    s.pendientes = false
    if (a > b) [a, b] = [b, a]
    s.desde = a; s.hasta = b; s.selected.clear(); s.listo = null; load()
  }

  // ---- Dibujo
  function draw() {
    aviso.textContent = s.error || s.busy
    aviso.className = 'et-aviso' + (s.error ? ' error' : s.busy ? ' ocupado' : '')
    desde.value = s.pendientes ? '' : s.desde; hasta.value = s.pendientes ? '' : s.hasta
    const ayer = dia(Date.now() - 86400000), semana = dia(Date.now() - 6 * 86400000)
    rangos.replaceChildren(h('button', { class: 'et-chip', 'aria-pressed': String(s.pendientes), onclick: setPendientes }, 'Pendientes'), ...[['Hoy', hoy, hoy], ['Ayer', ayer, ayer], ['7 días', semana, hoy]].map(([t, a, b]) =>
      h('button', { class: 'et-chip', 'aria-pressed': String(!s.pendientes && s.desde === a && s.hasta === b), onclick: () => setRange(a, b) }, t)))
    const cuenta = k => k === 'todas' ? sinEntregar().length : s.rows.filter(r => r.state === k).length
    estados.replaceChildren(...[['imprimir', 'Para imprimir'], ['entregar', 'Para entregar'], ['todas', 'Todas']].map(([k, t]) =>
      h('button', { class: 'et-chip', 'aria-pressed': String(s.estado === k), onclick: () => { s.estado = k; draw() } }, t, h('span', { class: 'et-n' }, String(cuenta(k))))))

    drawHead()
    const rows = visibles()
    const elegidas = rows.filter(r => s.selected.has(r.shipment))
    contador.textContent = s.loading ? '' : `${plural(rows.length, 'venta', 'ventas')}${elegidas.length ? ` · ${plural(elegidas.length, 'elegida', 'elegidas')}` : ''}`
    const elegibles = rows.filter(elegible)
    todas.hidden = !elegibles.length
    todas.textContent = elegibles.every(r => s.selected.has(r.shipment)) ? 'Quitar la selección' : `Elegir ${plural(elegibles.length, 'etiqueta', 'etiquetas')} para imprimir`
    lista.replaceChildren(...(s.loading ? [h('p', { class: 'et-vacio' }, 'Buscando ventas en Mercado Libre…')]
      : rows.length ? rows.map(ticket) : [h('p', { class: 'et-vacio' }, s.estado !== 'imprimir' ? 'No hay ventas sin entregar' + (s.pendientes ? '.' : ' en este período.')
        : cuenta('entregar') ? `No queda ninguna sin imprimir. En «Para entregar» hay ${plural(cuenta('entregar'), 'ya impresa', 'ya impresas')}, por si hay que repetirla.`
          : 'No hay etiquetas para imprimir' + (s.pendientes ? '.' : ' en este período.'))]),
      ...(s.more ? [h('p', { class: 'et-chico' }, 'Se muestran las 500 ventas más recientes del período.')] : []))

    formatos.replaceChildren(...[['a4', 'Hoja A4', ''], ['termica', 'Térmica', ' 10 × 15'], ['zpl', 'Zebra', ' (ZPL)']].map(([k, t, extra]) =>
      h('button', { 'aria-pressed': String(s.formato === k), onclick: () => { s.formato = k; draw() } }, h('i', { class: 'et-papel-' + k, 'aria-hidden': 'true' }), t, h('span', { class: 'et-largo' }, extra))))
    variante.hidden = s.formato !== 'a4'
    porHoja.value = String(s.porHoja)
    productos.hidden = s.formato === 'zpl'
    let escala = 1
    if (s.formato === 'a4' && elegidas.length) try { escala = plan(elegidas.map(() => LABEL), s.porHoja).minScale } catch {}
    reduccion.hidden = escala > 0.99
    reduccion.textContent = `Se achican al ${Math.round(escala * 100)} %: probá que el código se lea antes de despachar.`
    const n = elegidas.length
    const hojas = s.formato === 'a4' ? Math.ceil(n / s.porHoja) : n
    const listo = s.listo && !s.selected.size
    dock.hidden = resumen && !n && !listo // en Stock la barra aparece recién al elegir
    descargar.disabled = !n || !!s.busy
    imprimir.disabled = descargar.disabled && !(IPHONE && listo)
    whatsapp.disabled = descargar.disabled && !listo
    whatsapp.hidden = s.formato === 'zpl'
    whatsapp.textContent = listo ? 'Abrir y elegir WhatsApp' : 'Compartir por WhatsApp'
    imprimir.hidden = s.formato === 'zpl'
    descargar.className = s.formato === 'zpl' ? 'et-boton' : 'et-sec'
    descargar.textContent = s.formato === 'zpl' ? (n ? `Descargar ${plural(n, 'etiqueta', 'etiquetas')} ZPL` : 'Elegí ventas') : 'Descargar PDF'
    imprimir.textContent = IPHONE && listo ? 'Abrir para imprimir' : !n ? 'Elegí ventas' : `Imprimir ${plural(n, 'etiqueta', 'etiquetas')}${s.formato === 'a4' ? ` · ${plural(hojas, 'hoja', 'hojas')}` : ''}`
  }

  // Cabecera: el próximo corte de hoy y el resumen del período.
  function drawHead() {
    const ahora = Date.now()
    const deHoy = s.rows.filter(r => r.until && dia(Date.parse(r.until)) === hoy && elegible(r))
    const flex = s.cutoff !== null && s.cutoff !== undefined ? Date.parse(`${hoy}T${String(s.cutoff).padStart(2, '0')}:00:00-03:00`) : null
    const otros = deHoy.filter(r => r.logistic !== 'self_service').map(r => Date.parse(r.until)).sort((a, b) => a - b)
    const proximo = [flex, ...otros].filter(t => t && t > ahora).sort((a, b) => a - b)[0]
    const titulo = flex && proximo === flex ? 'Corte Flex de hoy' : proximo ? 'Próximo despacho' : 'Corte de hoy'
    corte.replaceChildren(
      h('small', {}, titulo),
      h('strong', { class: 'num' }, proximo ? hora(proximo) : flex ? hora(flex) : '—'),
      h('span', {}, proximo ? ['Faltan ', h('em', { class: 'num' }, faltan(proximo - ahora))] : flex ? 'Ya pasó el corte de Flex' : 'Sin cortes pendientes hoy',
        otros.length && proximo === flex ? ` · Colecta hasta las ${hora(otros[0])}` : ''))
    const ventas = s.rows.reduce((t, r) => t + r.orders.length, 0)
    const unidades = s.rows.reduce((t, r) => t + r.lines.reduce((u, l) => u + l.quantity, 0), 0)
    const vendido = s.rows.reduce((t, r) => t + r.price, 0), neto = s.rows.reduce((t, r) => t + r.net, 0)
    const flexes = s.rows.filter(r => r.logistic === 'self_service').length
    const periodo = s.pendientes ? 'pendientes' : s.desde === s.hasta ? (s.desde === hoy ? 'de hoy' : `del ${s.desde.split('-').reverse().join('/')}`) : 'del período'
    kpis.replaceChildren(
      h('div', { class: 'et-kpi' }, h('small', {}, `Ventas ${periodo}`), h('b', { class: 'num' }, String(ventas)), h('span', {}, `${flexes} Flex · ${s.rows.length - flexes} otras`)),
      h('div', { class: 'et-kpi' }, h('small', {}, 'Unidades'), h('b', { class: 'num' }, String(unidades)), h('span', {}, plural(s.rows.filter(r => r.state === 'imprimir').length, 'sin imprimir', 'sin imprimir'))),
      h('div', { class: 'et-kpi' }, h('small', {}, 'Te queda neto'), h('b', { class: 'num' }, pesos(neto)), h('span', {}, `de ${pesos(vendido)} vendidos${s.rows.some(r => r.estimated) ? ' · estimado' : ''}`)))
  }

  function plazo(r) {
    if (!r.until || !elegible(r)) return null
    const t = Date.parse(r.until), cuando = dia(t) === hoy ? 'hoy' : dia(t) === dia(Date.now() + 86400000) ? 'mañana' : `el ${fecha(r.until)}`
    const tarde = t < Date.now(), urgente = r.logistic === 'self_service' && cuando === 'hoy'
    return h('span', { class: 'et-plazo' + (tarde ? ' vencido' : urgente ? '' : ' tranquilo') }, icono(),
      `${r.logistic === 'self_service' ? 'Entregar' : 'Despachar'} ${cuando} antes de las ${hora(r.until)}${tarde ? ' · vencido' : ''}`)
  }
  function vendida(r) {
    const d = dia(Date.parse(r.date)), cuando = d === hoy ? 'hoy' : d === dia(Date.now() - 86400000) ? 'ayer' : `el ${fecha(r.date)}`
    return h('span', { class: 'et-vendida' }, `Vendida ${cuando} a las ${hora(r.date)}`)
  }
  function ticket(r) {
    const first = r.lines[0] ?? {}
    const unidades = r.lines.reduce((t, l) => t + l.quantity, 0)
    const [log, clase] = LOGISTICA[r.logistic] ?? ['Envío', 'colecta']
    const puede = elegible(r)
    const on = s.selected.has(r.shipment)
    const otros = r.lines.length > 1 ? ` y ${plural(r.lines.length - 1, 'producto más', 'productos más')}` : ''
    return h('label', { class: 'et-venta' + (on ? ' elegida' : '') + (puede ? '' : ' fija') },
      puede ? h('input', { type: 'checkbox', checked: on, 'aria-label': `Elegir ${first.title}`, onchange: e => { e.target.checked ? s.selected.add(r.shipment) : s.selected.delete(r.shipment); draw() } }) : h('span'),
      first.thumb ? h('img', { class: 'et-foto', src: first.thumb, alt: '', loading: 'lazy' }) : h('span', { class: 'et-foto' }),
      h('span', { class: 'et-cuerpo' },
        h('span', { class: 'et-titulo' }, (first.title || 'Producto') + otros),
        vendida(r),
        h('span', { class: 'et-meta' }, h('span', { class: 'et-badge ' + clase }, log), h('span', { class: 'et-uds' }, '×' + unidades),
          first.variant ? h('span', {}, first.variant) : null, r.city ? h('span', {}, r.city) : null,
          puede ? null : h('span', { class: 'et-estado' }, ESTADO[r.state] ?? r.state), h('span', { class: 'et-id' }, '#' + r.orders[0])),
        plazo(r)),
      h('span', { class: 'et-tag' }, h('span', { class: 'et-precio num' }, pesos(r.price)),
        h('span', { class: 'et-neto' }, r.estimated ? 'Te queda aprox. ' : 'Te queda ', h('b', { class: 'num' }, pesos(r.net)))))
  }

  // ---- Datos
  async function load() {
    s.loading = true; s.error = ''; draw()
    try {
      const r = await fetch(`/panel/etiquetas/ventas?${new URLSearchParams({ cuenta: account, ...(s.pendientes ? { pendientes: 1 } : { desde: s.desde, hasta: s.hasta }) })}`)
      if (!r.ok) throw Error(await r.text())
      const data = await r.json()
      s.rows = data.rows; s.more = data.more; s.cutoff = data.cutoff
      if (!s.formato) s.formato = data.printer === 'termica' ? 'termica' : 'a4'
      s.selected = new Set([...s.selected].filter(id => s.rows.some(x => x.shipment === id && elegible(x))))
    } catch (e) { s.error = 'No se pudieron leer las ventas: ' + e.message; s.rows = [] }
    s.loading = false; draw()
  }

  // Trae las etiquetas de las elegidas y las imprime o las descarga en el formato elegido.
  async function run(destino) {
    const ids = visibles().filter(r => s.selected.has(r.shipment)).map(r => r.shipment)
    if (!ids.length) return
    s.busy = `Trayendo ${plural(ids.length, 'etiqueta', 'etiquetas')} de Mercado Libre…`; s.error = ''; s.listo = null; draw()
    try {
      const body = new URLSearchParams([['cuenta', account], ['formato', s.formato === 'zpl' ? 'zpl' : 'pdf'], ...ids.map(id => ['envio', id])])
      const r = await fetch('/panel/etiquetas/pdf', { method: 'POST', body })
      if (!r.ok) throw Error(await r.text())
      const bytes = await r.arrayBuffer()
      if (s.formato === 'zpl') {
        const zip = (r.headers.get('content-type') ?? '').includes('zip')
        save(new Blob([bytes]), `etiquetas-${dia(Date.now())}.${zip ? 'zip' : 'zpl'}`)
      } else {
        s.busy = 'Armando las hojas…'; draw()
        const found = await extract(bytes, { name: 'Mercado Libre', key: 'ml' + Date.now() })
        const termica = s.formato === 'termica'
        const { bytes: pdf } = await compose(found, s.porHoja, { includeProducts: s.productos, thermal: termica })
        const archivo = new File([pdf], `etiquetas-${dia(Date.now())}.pdf`, { type: 'application/pdf' })
        const comparte = navigator.canShare?.({ files: [archivo] })
        if (comparte && (destino === 'whatsapp' || (destino === 'imprimir' && IPHONE))) s.listo = archivo
        else if (destino === 'imprimir') await printPdf(pdf, termica)
        else save(archivo, archivo.name) // sin menú de compartir, el PDF se baja y se adjunta a mano
      }
      s.busy = ''; s.selected.clear(); load()
    } catch (e) { s.busy = ''; s.error = 'No se pudieron traer las etiquetas: ' + e.message; draw() }
  }
  // El menú de compartir del teléfono, con el PDF: para WhatsApp y, en iPhone, para imprimir (Safari encoge las páginas web).
  // Sólo se abre con un toque. El PDF queda a mano hasta elegir otras ventas, por si hay que repetir.
  async function abrir() {
    try { await navigator.share({ files: [s.listo] }) }
    catch (e) { if (e.name !== 'AbortError') save(s.listo, s.listo.name) }
  }
  function save(blob, name) {
    const a = h('a', { href: URL.createObjectURL(blob), download: name })
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000)
  }
  // Imprimir: las páginas a 300 ppp en una capa que sólo existe para la impresora, con la medida del papel elegido.
  async function printPdf(pdf, termica) {
    const layer = document.getElementById('et-impresion') ?? document.body.appendChild(h('div', { id: 'et-impresion', 'aria-hidden': 'true' }))
    const papel = document.getElementById('et-papel') ?? document.head.appendChild(h('style', { id: 'et-papel' }))
    papel.textContent = termica ? '@page{size:100mm 150mm;margin:0}#et-impresion canvas{width:100mm;height:150mm}'
      : '@page{size:A4 portrait;margin:0}#et-impresion canvas{width:210mm;height:297mm}'
    layer.replaceChildren()
    await render(pdf, layer, { scale: 300 / 72 })
    addEventListener('afterprint', () => layer.replaceChildren(), { once: true })
    requestAnimationFrame(() => print())
  }

  // El corte cuenta los minutos sin volver a pedir datos.
  const reloj = setInterval(() => { if (!root.isConnected) clearInterval(reloj); else if (!s.loading) drawHead() }, 60000)
  load()
}

const boot = () => { const root = document.getElementById('etiquetas'); if (root && !root.dataset.listo) { root.dataset.listo = '1'; start(root) } }
document.addEventListener('panel:cambio', boot)
boot()
