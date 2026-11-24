// Sección Etiquetas: 1) elegir envíos, 2) acomodar la hoja A4 en miniatura, 3) ver las hojas reales e imprimir.
// En el celular es un paso por pantalla con una barra fija que dice el próximo paso; en la PC, todo a la vista.
import { extract, compose, plan, render, size } from './pdf.mjs'

const LABEL = { width: 283.46, height: 425.2 } // 10 × 15 cm en puntos: medida de Mercado Envíos para dibujar antes de traerlas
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
const ago = iso => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000)
  const rt = new Intl.RelativeTimeFormat('es', { numeric: 'auto' })
  return min < 60 ? rt.format(-min, 'minute') : min < 1440 ? rt.format(-Math.round(min / 60), 'hour') : rt.format(-Math.round(min / 1440), 'day')
}

function start(root) {
  const account = root.dataset.cuenta
  const s = { estado: 'imprimir', rows: [], selected: new Set(), labels: [], thumbs: [], perSheet: 5, products: false, accepted: false,
    pdf: null, result: null, paso: 1, sheet: 0, busy: '', error: '', more: false, loading: true, run: 0 }

  // ---- Estructura fija; cada parte se vuelve a dibujar sola.
  const aviso = h('p', { class: 'et-aviso', role: 'status', 'aria-live': 'polite' })
  const lista = h('div', { class: 'et-envios', role: 'group', 'aria-label': 'Envíos' })
  const filtros = h('div', { class: 'et-filtros', role: 'tablist' })
  const todas = h('input', { type: 'checkbox', onchange: e => { s.selected = new Set(e.target.checked ? s.rows.map(r => r.shipment) : []); draw() } })
  const subir = h('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, hidden: true, onchange: e => upload([...e.target.files]) })
  const traer = h('button', { class: 'et-principal', onclick: fetchLabels })
  const mini = h('div', { class: 'et-mini', role: 'img' })
  const cuenta = h('output', { class: 'et-cuenta' })
  const menos = h('button', { class: 'et-paso-boton', 'aria-label': 'Una etiqueta menos por hoja', onclick: () => setPer(s.perSheet - 1) }, '−')
  const mas = h('button', { class: 'et-paso-boton', 'aria-label': 'Una etiqueta más por hoja', onclick: () => setPer(s.perSheet + 1) }, '+')
  const hojaInfo = h('p', { class: 'et-chico' })
  const paginas = h('div', { class: 'et-paginas' })
  const reduccion = h('label', { class: 'et-reduccion', hidden: true })
  const productos = h('label', { class: 'check', hidden: true }, h('input', { type: 'checkbox', onchange: e => { s.products = e.target.checked; rebuild() } }), ' Mostrar los productos que trae la etiqueta')
  const hojas = h('div', { class: 'et-hojas' })
  const imprimir = h('button', { class: 'et-principal', onclick: printNow })
  const compartir = h('button', { class: 'secundario', onclick: share })
  const vaciar = h('button', { class: 'secundario', onclick: () => { s.labels = []; s.thumbs = []; s.pdf = null; s.paso = 1; rebuild() } }, 'Vaciar')
  const barra = h('div', { class: 'et-barra' })
  const volver = n => h('button', { class: 'et-volver', onclick: () => go(n) }, '‹ Volver')

  root.replaceChildren(
    aviso,
    h('div', { class: 'et-pasos' },
      h('section', { class: 'et-paso', 'data-n': '1' },
        h('header', {}, h('span', { class: 'et-num' }, '1'), h('h2', {}, 'Elegí los envíos'), filtros),
        lista,
        h('div', { class: 'et-pie' }, h('label', { class: 'check' }, todas, ' Todas'),
          h('label', { class: 'et-subir' }, subir, '¿Ya tenés el PDF? Subilo'), traer)),
      h('section', { class: 'et-paso', 'data-n': '2' },
        h('header', {}, volver(1), h('span', { class: 'et-num' }, '2'), h('h2', {}, 'Acomodá la hoja')),
        h('div', { class: 'et-control' }, menos, h('div', { class: 'et-centro' }, cuenta, h('small', {}, 'por hoja A4')), mas),
        mini, paginas, hojaInfo, reduccion, productos),
      h('section', { class: 'et-paso', 'data-n': '3' },
        h('header', {}, volver(2), h('span', { class: 'et-num' }, '3'), h('h2', {}, 'Imprimí')),
        h('div', { class: 'et-pie' }, vaciar, compartir, imprimir), hojas)),
    barra)

  // Arrastrar sobre la hoja en miniatura también cambia la cantidad (cada 36 px, una etiqueta).
  let drag = null
  mini.addEventListener('pointerdown', e => { drag = { x: e.clientX, n: s.perSheet }; mini.setPointerCapture(e.pointerId) })
  mini.addEventListener('pointermove', e => { if (drag) setPer(drag.n + Math.round((e.clientX - drag.x) / 36)) })
  mini.addEventListener('pointerup', () => { drag = null })
  mini.addEventListener('pointercancel', () => { drag = null })

  function setPer(n) {
    n = Math.max(1, Math.min(20, n))
    if (n === s.perSheet) return
    s.perSheet = n; s.accepted = false; s.sheet = 0
    rebuild()
  }
  function go(n) { s.paso = n; root.dataset.paso = n; draw(); root.querySelector(`.et-paso[data-n="${n}"]`)?.scrollIntoView({ block: 'start' }) }

  // Lo que se dibuja en la miniatura: las etiquetas traídas o, antes, un casillero por envío elegido.
  function cells() {
    if (s.labels.length) return s.labels.map((l, i) => ({ label: l, thumb: s.thumbs[i] ?? '' }))
    const chosen = s.rows.filter(r => s.selected.has(r.shipment))
    return (chosen.length ? chosen : [{ lines: [] }, { lines: [] }, { lines: [] }]).map(r => ({ label: LABEL, thumb: r.lines?.[0]?.thumb ?? '', ghost: !r.shipment }))
  }
  function layoutNow() {
    const list = cells()
    try { return { list, result: s.labels.length ? plan(s.labels, s.perSheet, { includeProducts: s.products }) : plan(list.map(c => c.label), s.perSheet) } } catch (e) { return { list, error: e.message } }
  }

  // ---- Dibujo
  let lastListed = ''
  function draw() {
    root.dataset.paso = s.paso
    aviso.textContent = s.error || s.busy
    aviso.className = 'et-aviso' + (s.error ? ' error' : s.busy ? ' ocupado' : '')
    filtros.replaceChildren(...[['imprimir', 'Para imprimir'], ['entregar', 'Para entregar']].map(([k, t]) =>
      h('button', { role: 'tab', 'aria-selected': String(s.estado === k), class: 'et-filtro', onclick: () => { s.estado = k; s.selected.clear(); load() } }, t)))
    const listed = [s.loading, s.estado, s.more, ...s.rows.map(r => r.shipment)].join()
    if (listed !== lastListed) { lastListed = listed; lista.replaceChildren(...(s.loading ? [h('p', { class: 'et-vacio' }, 'Buscando envíos en Mercado Libre… (la primera vez puede tardar unos segundos)')]
      : s.rows.length ? s.rows.map(card)
      : [h('p', { class: 'et-vacio' }, s.estado === 'imprimir' ? 'No hay etiquetas pendientes de imprimir.' : 'No hay paquetes impresos esperando la entrega.')]),
      ...(s.more ? [h('p', { class: 'et-chico' }, 'Se muestran las 300 ventas más recientes de los últimos 30 días.')] : [])) }
    for (const c of lista.querySelectorAll('.et-envio')) {
      const on = s.selected.has(c.dataset.envio)
      c.classList.toggle('elegido', on); c.querySelector('input').checked = on
    }
    todas.checked = s.rows.length > 0 && s.selected.size === s.rows.length
    todas.disabled = !s.rows.length
    const n = s.selected.size
    traer.textContent = n ? `Traer ${n} etiqueta${n > 1 ? 's' : ''}` : 'Elegí envíos'
    traer.disabled = !n || !!s.busy
    if (s.estado === 'entregar' && n) traer.textContent = `Reimprimir ${n}`

    const { list, result, error } = layoutNow()
    cuenta.value = s.perSheet
    menos.disabled = s.perSheet <= 1; mas.disabled = s.perSheet >= 20
    const pages = result?.pages ?? []
    s.sheet = Math.min(s.sheet, Math.max(0, pages.length - 1))
    mini.setAttribute('aria-label', `Hoja A4 horizontal con ${s.perSheet} etiquetas, ${result ? `${result.columns} columnas y ${result.rows} filas` : ''}`)
    mini.replaceChildren(...(pages[s.sheet] ?? []).map(p => h('i', {
      class: list[p.index]?.ghost ? 'vacia' : '',
      style: `left:${p.x / 8.4188976}%;bottom:${p.y / 5.95275591}%;width:${p.width / 8.4188976}%;height:${p.height / 5.95275591}%;--d:${(p.index % s.perSheet) * 18}ms`,
    }, list[p.index]?.thumb ? h('img', { src: list[p.index].thumb, alt: '' }) : null, h('b', {}, String(p.index + 1)))))
    paginas.replaceChildren(...(pages.length > 1 ? pages.map((_, i) => h('button', { class: 'et-punto', 'aria-label': `Ver hoja ${i + 1}`, 'aria-current': i === s.sheet ? 'true' : null, onclick: () => { s.sheet = i; draw() } })) : []))
    const sheets = pages.length
    const first = pages[0]?.[0]
    hojaInfo.textContent = error ? error : `${list.length} etiqueta${list.length === 1 ? '' : 's'} → ${sheets} hoja${sheets === 1 ? '' : 's'} · ${result.columns} × ${result.rows}${first ? ` · cada una ${size(first)}` : ''}`
    const reduced = !!s.labels.length && result && result.minScale < 0.999
    reduccion.hidden = !reduced
    if (reduced) reduccion.replaceChildren(h('input', { type: 'checkbox', checked: s.accepted, onchange: e => { s.accepted = e.target.checked; draw() } }),
      h('span', {}, h('b', {}, `Se achican al ${Math.round(result.minScale * 100)} %.`), ' Mercado Envíos documenta 3 por A4. Probá que el código se lea antes de despachar. Usar igual'))
    productos.hidden = !s.labels.some(l => l.nativeProducts)
    const ready = !!s.pdf && (!reduced || s.accepted)
    imprimir.textContent = s.pdf ? `Imprimir ${sheets} hoja${sheets === 1 ? '' : 's'}` : 'Imprimir'
    imprimir.disabled = !ready || !!s.busy
    compartir.textContent = matchMedia('(pointer: coarse)').matches ? 'Compartir PDF' : 'Descargar PDF'
    compartir.disabled = !ready
    vaciar.disabled = !s.labels.length

    // La barra fija del celular dice el próximo paso.
    const next = s.paso === 1 ? traer : s.paso === 2
      ? h('button', { class: 'et-principal', disabled: !s.labels.length, onclick: () => go(3) }, s.labels.length ? `Ver ${sheets} hoja${sheets === 1 ? '' : 's'}` : 'Primero traé etiquetas')
      : imprimir
    barra.replaceChildren(next.cloneNode(true))
    barra.firstChild.onclick = () => next.click()
  }

  function card(r) {
    const on = s.selected.has(r.shipment)
    const first = r.lines[0] ?? {}
    const units = r.lines.reduce((t, l) => t + l.quantity, 0)
    return h('label', { class: 'et-envio' + (on ? ' elegido' : ''), 'data-envio': r.shipment },
      h('input', { type: 'checkbox', checked: on, onchange: e => { e.target.checked ? s.selected.add(r.shipment) : s.selected.delete(r.shipment); draw() } }),
      first.thumb ? h('img', { src: first.thumb, alt: '', loading: 'lazy' }) : h('span', { class: 'et-sinfoto' }),
      h('span', { class: 'et-texto' },
        h('b', {}, first.title || 'Producto'),
        h('small', {}, [first.variant, r.lines.length > 1 ? `y ${r.lines.length - 1} producto${r.lines.length > 2 ? 's' : ''} más` : null, ago(r.date)].filter(Boolean).join(' · '))),
      h('span', { class: 'et-unidades', 'aria-label': `${units} unidades` }, `×${units}`))
  }

  // ---- Datos
  async function load() {
    s.loading = true; s.error = ''; draw()
    try {
      const r = await fetch(`/panel/etiquetas/envios?cuenta=${encodeURIComponent(account)}&estado=${s.estado}`)
      if (!r.ok) throw Error(await r.text())
      const data = await r.json()
      s.rows = data.rows; s.more = data.more
      s.selected = new Set([...s.selected].filter(id => s.rows.some(r => r.shipment === id)))
    } catch (e) { s.error = 'No se pudieron leer los envíos: ' + e.message; s.rows = [] }
    s.loading = false; draw()
  }
  async function fetchLabels() {
    const ids = s.rows.filter(r => s.selected.has(r.shipment)).map(r => r.shipment)
    if (!ids.length) return
    s.busy = `Trayendo ${ids.length} etiqueta${ids.length > 1 ? 's' : ''} de Mercado Libre…`; s.error = ''; draw()
    try {
      const body = new URLSearchParams([['cuenta', account], ...ids.map(id => ['envio', id])])
      const r = await fetch('/panel/etiquetas/pdf', { method: 'POST', body })
      if (!r.ok || !(r.headers.get('content-type') ?? '').includes('pdf')) throw Error(await r.text())
      const found = await extract(await r.arrayBuffer(), { name: 'Mercado Libre', key: 'ml' + Date.now() })
      // Mercado Libre devuelve una etiqueta por envío, en el mismo orden: así cada casillero lleva su foto.
      const photos = found.length === ids.length ? ids.map(id => s.rows.find(x => x.shipment === id)?.lines[0]?.thumb ?? '') : []
      s.labels.push(...found); s.thumbs.push(...found.map((_, i) => photos[i] ?? ''))
      s.selected.clear(); s.busy = ''
      go(2); rebuild(); load()
    } catch (e) { s.busy = ''; s.error = 'No se pudieron traer: ' + e.message; draw() }
  }
  async function upload(files) {
    s.busy = 'Leyendo el PDF…'; s.error = ''; draw()
    try {
      for (const f of files) { const found = await extract(await f.arrayBuffer(), { name: f.name, key: f.name + Date.now() }); s.labels.push(...found); s.thumbs.push(...found.map(() => '')) }
      s.busy = ''; go(2); rebuild()
    } catch (e) { s.busy = ''; s.error = e.message; draw() }
    subir.value = ''
  }

  // Arma el PDF final y la vista previa real; un cambio nuevo cancela el anterior.
  let timer
  function rebuild() {
    draw()
    clearTimeout(timer)
    if (!s.labels.length) { s.pdf = null; hojas.replaceChildren(h('p', { class: 'et-vacio' }, 'Acá aparecen las hojas listas para imprimir.')); return draw() }
    timer = setTimeout(async () => {
      const run = ++s.run
      try {
        const { bytes, plan: result } = await compose(s.labels, s.perSheet, { includeProducts: s.products })
        if (run !== s.run) return
        s.pdf = bytes; s.result = result
        const box = h('div', { class: 'et-hojas-lista' })
        await render(bytes, box, { scale: Math.min(2, (hojas.clientWidth || 800) / 842 * devicePixelRatio), cancelled: () => run !== s.run })
        if (run === s.run) hojas.replaceChildren(box)
      } catch (e) { if (run === s.run) { s.pdf = null; s.error = e.message } }
      if (run === s.run) draw()
    }, 200)
  }

  // Imprimir: las hojas a 300 ppp (200 en el celular) en una capa que sólo existe para la impresora (A4 horizontal, sin márgenes).
  async function printNow() {
    if (!s.pdf) return
    const layer = document.getElementById('et-impresion') ?? document.body.appendChild(h('div', { id: 'et-impresion', 'aria-hidden': 'true' }))
    s.busy = 'Preparando la impresión…'; draw()
    try {
      layer.replaceChildren()
      await render(s.pdf, layer, { scale: (matchMedia('(pointer: coarse)').matches ? 200 : 300) / 72 })
      s.busy = ''; draw()
      addEventListener('afterprint', () => layer.replaceChildren(), { once: true })
      requestAnimationFrame(() => print())
    } catch (e) { s.busy = ''; s.error = 'No se pudo preparar la impresión: ' + e.message + '. Usá «Descargar PDF».'; draw() }
  }
  async function share() {
    if (!s.pdf) return
    const file = new File([s.pdf], `etiquetas-${new Date().toISOString().slice(0, 10)}.pdf`, { type: 'application/pdf' })
    if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { return await navigator.share({ files: [file], title: 'Etiquetas A4' }) } catch (e) { if (e.name === 'AbortError') return }
    }
    const a = h('a', { href: URL.createObjectURL(file), download: file.name })
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000)
  }

  rebuild(); load()
}

const boot = () => { const root = document.getElementById('etiquetas'); if (root && !root.dataset.listo) { root.dataset.listo = '1'; start(root) } }
document.addEventListener('panel:cambio', boot)
boot()
