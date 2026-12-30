// Bloque «Precios dinámicos»: las opciones de compra de un producto quedan con la misma ganancia que la principal.
// Opción de compra = otro aviso del mismo User Product (cambia el tipo de publicación o las cuotas; comparte stock).
// Variante = otro User Product de la misma publicación (family_id): es otro producto y no se iguala.
import { randomUUID } from 'node:crypto'

export const STEP = 10000 // $100 en centavos: redondeo hacia arriba confirmado por el dueño (18/11)
const cents = v => {
  const n = Math.round(Number(v) * 100)
  if (v === null || v === undefined || v === '' || !Number.isSafeInteger(n) || n < 0) throw new Error('Mercado Libre devolvió un importe inválido')
  return n
}
const pesos = c => c === null || c === undefined ? '—' : '$' + (c / 100).toLocaleString('es-AR', { maximumFractionDigits: 2 })
const up = c => Math.ceil(c / STEP) * STEP

// Menor precio de la grilla de $100 que deja al menos `target`. quote(precio) → { price, net, rate }, donde rate es
// cuánto sube el neto por cada peso (sin los cargos fijos). Salta con esa pendiente y después parte el intervalo.
// Garantiza neto ≥ objetivo y que $100 menos no alcanza. ponytail: si un tramo de envío gratis hiciera que un precio
// bastante más bajo también alcance, queda ese excedente a la vista; barrer cada $100 cuesta 1,3 s por precio.
export async function findPrice(target, quote, start, limit = 30) {
  let lo = null, hi = null, price = Math.max(STEP, up(start))
  for (let n = 0; n < limit; n++) {
    const r = await quote(price)
    if (r.net >= target) { if (!hi || r.price < hi.price) hi = r } else if (!lo || r.price > lo.price) lo = r
    if (hi && (hi.price === STEP || (lo && hi.price - lo.price <= STEP))) return hi
    const slope = x => Math.max(x.rate, 0.05)
    if (!hi) price = lo.price + Math.max(STEP, up((target - lo.net) / slope(lo)))
    else if (!lo) price = Math.max(STEP, hi.price - Math.max(STEP, Math.floor((hi.net - target) / slope(hi) / STEP) * STEP))
    else price = lo.price + Math.max(1, Math.floor((hi.price - lo.price) / STEP / 2)) * STEP
  }
  throw new Error(`no se encontró el precio en ${limit} cotizaciones`)
}

// Campaña de cuotas vigente del aviso: la intersección de sus tags con las campañas que ofrece Mercado Libre
// para su categoría y tipo. Sin campaña vale '' sólo si la respuesta incluye «no-campaign». (Igual que el editor.)
export function campaignTag(item, campaigns) {
  const fail = () => { throw new Error('no se pudieron confirmar sus cuotas') }
  const tags = Array.isArray(item.tags) ? item.tags.map(String) : fail()
  const channel = (Array.isArray(campaigns) ? campaigns : []).filter(c => c?.channel === 'marketplace')
  if (channel.length !== 1) fail()
  const types = (channel[0].available_campaigns ?? []).filter(c => c?.listing_type_id === item.listing_type_id)
  if (types.length !== 1) fail()
  const available = new Set((types[0].available_campaigns ?? []).map(c => String(c?.campaign_id ?? '')))
  if (tags.includes('supermarket_eligible')) throw new Error('es de Supermercado: sus cargos combinados no se cotizan')
  if (tags.some(t => (t.endsWith('_campaign') || t.startsWith('ahora-') || t === 'pcj-co-funded') && !available.has(t))) {
    throw new Error('tiene una campaña de cuotas que Mercado Libre ya no ofrece para sus condiciones')
  }
  const matched = tags.filter(t => t !== 'no-campaign' && available.has(t))
  if (matched.length > 1) throw new Error('informa más de una campaña de cuotas')
  if (matched.length) return matched[0]
  return available.has('no-campaign') ? '' : fail()
}

const kinds = { gold_special: 'Clásica', gold_pro: 'Premium', gold: 'Oro', silver: 'Plata', bronze: 'Bronce', free: 'Gratuita' }
export const kind = type => kinds[type] ?? type ?? '—'

export default function precios(ctx) {
  const { db, ml, itemsByIds, catalog, setting, save, now, log, notify, esc, origin, date, queue } = ctx
  db.exec(`
    CREATE TABLE IF NOT EXISTS price_rules(account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, product TEXT NOT NULL,
      main TEXT NOT NULL, auto INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account, product));
    CREATE TABLE IF NOT EXISTS price_log(id INTEGER PRIMARY KEY, account TEXT NOT NULL, item TEXT NOT NULL, title TEXT NOT NULL,
      before INTEGER NOT NULL, after INTEGER NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL);
  `)
  const q = sql => db.prepare(sql)
  const fail = message => { throw new Error(message) }

  // Impuestos y retenciones: un porcentaje cargado a mano, o el que surge de las retenciones de las últimas 50 ventas
  // (Ganancias, IVA, IIBB por provincia, débitos y créditos), que se recalcula una vez por día.
  async function taxes(account) {
    const manual = setting(`impuestos:${account}`, '')
    if (manual !== '') return { bp: Number(manual), source: 'manual' }
    const cached = JSON.parse(setting(`impuestos_auto:${account}`, 'null'))
    if (cached && now() - cached.at < 86400000) return cached
    const orders = (await ml(account, `/orders/search?seller=${account}&order.status=paid&sort=date_desc&limit=50`))?.results ?? []
    if (!orders.length) fail('Todavía no hay ventas para estimar los impuestos: cargá el porcentaje de la cuenta')
    let bill
    try { bill = await ml(account, `/billing/integration/group/ML/order/details?order_ids=${orders.map(o => o.id).join(',')}`) } catch (e) {
      fail(`No se pudieron leer las retenciones (${e.message}): cargá el porcentaje de la cuenta`)
    }
    let gross = 0, tax = 0
    for (const o of bill?.results ?? []) {
      // Cada cargo de la venta repite el importe vendido: se toma una vez por venta.
      gross += Math.max(0, ...(o.details ?? []).flatMap(d => d.sales_info ?? []).map(s => Number(s.transaction_amount) || 0))
      for (const p of o.payment_info ?? []) for (const t of p.tax_details ?? []) tax += (Number(t.original_amount) || 0) - (Number(t.refunded_amount) || 0)
    }
    if (!gross) fail('Las ventas no trajeron importes para estimar los impuestos: cargá el porcentaje de la cuenta')
    const result = { bp: Math.ceil(Math.max(0, tax) * 10000 / gross - 1e-9), source: 'auto', orders: (bill?.results ?? []).length, at: now() }
    save(`impuestos_auto:${account}`, JSON.stringify(result))
    return result
  }

  // Lo que hace falta para cotizar un aviso a cualquier precio, con sus bloqueos.
  async function prepare(account, it, bp) {
    if (it.status !== 'active') fail('no está activa')
    if (it.currency_id !== 'ARS') fail('no está en pesos')
    if (it.buying_mode !== 'buy_it_now') fail('no es de compra inmediata')
    if (it.variations?.length) fail('tiene variantes con precio compartido')
    if ((it.channels ?? ['marketplace']).some(c => c !== 'marketplace')) fail('también se vende en otros canales y el precio es el mismo para todos')
    if (it.shipping?.mode !== 'me2') fail('no usa Mercado Envíos: el envío no se puede cotizar')
    if (it.shipping?.free_shipping !== true) fail('no tiene envío gratis: el costo de envío no se puede cotizar')
    const rows = (await ml(account, `/items/${it.id}/prices`))?.prices ?? []
    if (rows.length !== 1 || rows[0].type !== 'standard') fail('tiene una promoción o un precio especial vigente')
    const current = cents(rows[0].amount)
    const automated = await ml(account, `/pricing-automation/items/${it.id}/automation`).then(() => true, e => e.http === 404 ? false : Promise.reject(e))
    if (automated) fail('tiene la automatización de precios de Mercado Libre')
    const tag = campaignTag(it, await ml(account, `/special_installments/campaigns?${new URLSearchParams({
      category_id: it.category_id, listing_type_id: it.listing_type_id, channel: 'marketplace' })}`))
    const base = { currency_id: 'ARS', category_id: it.category_id, listing_type_id: it.listing_type_id, logistic_type: it.shipping.logistic_type }
    const quote = async price => {
      const amount = (price / 100).toFixed(2)
      const free = (await ml(account, `/users/${account}/shipping_options/free?${new URLSearchParams({ ...base, item_id: it.id, item_price: amount,
        mode: 'me2', condition: it.condition, free_shipping: 'true', verbose: 'true' })}`))?.coverage?.all_country
      if (free?.currency_id !== 'ARS' || !(free.billable_weight > 0)) fail('Mercado Libre no informó el peso o el envío')
      const shipping = cents(free.list_cost)
      const rows = [await ml(account, `/sites/MLA/listing_prices?${new URLSearchParams({ ...base, price: amount, shipping_mode: 'me2',
        billable_weight: String(free.billable_weight), quantity: '1', channel: 'marketplace', ...(tag ? { tags: tag } : {}) })}`)].flat()
        .filter(r => r?.listing_type_id === it.listing_type_id)
      if (rows.length !== 1 || rows[0].currency_id !== 'ARS') fail('Mercado Libre no devolvió los cargos de su tipo de publicación')
      if (Number(rows[0].listing_fee_amount || 0) !== 0) fail('tiene cargo por publicar')
      const fee = cents(rows[0].sale_fee_amount)
      const tax = Math.ceil(price * bp / 10000)
      const percent = Number(rows[0].sale_fee_details?.percentage_fee)
      return { price, fee, shipping, tax, net: price - fee - shipping - tax,
        rate: 1 - (Number.isFinite(percent) ? percent / 100 : (fee - cents(rows[0].sale_fee_details?.fixed_fee ?? 0)) / price) - bp / 10000 }
    }
    return { current, tag, quote }
  }

  // Cálculo de sólo lectura: la principal a `price` (o a su precio actual) y cada opción al menor precio que deja lo mismo.
  // Con `net`, la principal queda al menor precio que deja eso después de los cargos de Mercado Libre (comisión y envío, sin impuestos).
  const plans = new Map()
  async function plan(account, product, main, price = null, net = null) {
    if (!product) fail('Ese aviso no tiene opciones de compra')
    const ids = (await catalog(account)).filter(c => c.product === product && !c.variation).map(c => c.id)
    if (!ids.includes(main)) fail('La principal tiene que ser una de las opciones de compra del producto')
    const items = await itemsByIds(account, ids)
    if (items.some(i => String(i.user_product_id ?? '') !== product)) fail('Cambiaron las opciones de compra: volvé a leer el catálogo')
    const tax = await taxes(account)
    const first = items.find(i => i.id === main)
    const head = await prepare(account, first, tax.bp).catch(e => fail(`La principal ${e.message}`))
    if (net !== null) {
      const mlOnly = async p => { const r = await head.quote(p); return { ...r, net: r.price - r.fee - r.shipping, rate: r.rate + tax.bp / 10000 } }
      price = (await findPrice(net, mlOnly, head.current)).price
    }
    const target = await head.quote(price ?? head.current)
    const rows = [{ item: main, title: first.title, type: first.listing_type_id, tag: head.tag, main: true, current: head.current, next: target.price, ...target, excess: 0 }]
    for (const it of items.filter(i => i.id !== main)) {
      try {
        const c = await prepare(account, it, tax.bp)
        const r = await findPrice(target.net, c.quote, Math.max(target.price, c.current - 5 * STEP))
        rows.push({ item: it.id, title: it.title, type: it.listing_type_id, tag: c.tag, current: c.current, next: r.price, ...r, excess: r.net - target.net })
      } catch (e) { rows.push({ item: it.id, title: it.title, type: it.listing_type_id, error: e.message }) }
    }
    for (const [id, p] of plans) if (now() - p.at > 900000) plans.delete(id)
    const result = { id: randomUUID(), account, product, at: now(), target: target.net, tax, rows }
    plans.set(result.id, result)
    return result
  }

  // Escribe sólo lo calculado, la principal primero, y vuelve a leer cada precio. Si la principal falla, no sigue.
  async function apply(p, reason) {
    if (now() - p.at > 900000) fail('El cálculo tiene más de 15 minutos: volvé a calcular')
    plans.delete(p.id)
    const done = [], errors = []
    for (const r of p.rows.filter(r => !r.error && r.next !== r.current)) {
      try {
        await ml(p.account, `/items/${r.item}`, 'PUT', { price: r.next / 100 })
        const now_ = (await ml(p.account, `/items/${r.item}/prices`))?.prices?.find(x => x.type === 'standard')
        if (!now_ || cents(now_.amount) !== r.next) fail(`Mercado Libre todavía muestra ${pesos(now_ ? cents(now_.amount) : null)}`)
        q('INSERT INTO price_log(account, item, title, before, after, at, reason) VALUES(?,?,?,?,?,?,?)')
          .run(p.account, r.item, String(r.title ?? '').slice(0, 120), r.current, r.next, now(), reason)
        log(`precio ${r.item} · ${pesos(r.current)} → ${pesos(r.next)} · ${reason}`)
        done.push(r)
      } catch (e) {
        errors.push(`${r.item}: ${e.message}`)
        if (r.main) break
      }
    }
    return { done, errors }
  }

  // Aviso `items_prices` de Mercado Libre: si cambió el precio de una principal con «automático», se igualan sus opciones.
  // Los avisos de las opciones (incluidos los que provocan estas escrituras) no son principales: no hay ciclo.
  const avisado = new Map()
  async function changed(account, item) {
    const rule = q('SELECT r.* FROM price_rules r JOIN accounts a ON a.id=r.account AND a.active=1 WHERE r.account=? AND r.main=? AND r.auto=1').get(account, item)
    if (!rule) return
    let p, result = { done: [], errors: [] }
    try { p = await plan(account, rule.product, item) } catch (e) {
      log(`precios ${item} · ${e.message}`)
      if (avisado.get(item) === e.message) return
      avisado.set(item, e.message)
      return notify(`Precios: no se igualaron las opciones de ${item}`, `${e.message}\n\nRevisalo en ${origin}/panel/precios\n`).catch(() => {})
    }
    const todo = p.rows.filter(r => !r.main && !r.error && r.next !== r.current)
    if (todo.length) result = await apply({ ...p, rows: p.rows.filter(r => !r.main) }, 'automático: cambió la principal')
    const pending = [...p.rows.filter(r => r.error).map(r => `${r.item}: ${r.error}`), ...result.errors]
    if (!result.done.length && !pending.length) return avisado.delete(item)
    // El mismo problema se avisa una vez, no en cada revisión de media hora.
    if (!result.done.length && avisado.get(item) === pending.join()) return
    avisado.set(item, pending.join())
    await notify(`Precios: ${p.rows[0].title}`, [
      `La principal ${item} cambió a ${pesos(p.rows[0].price)} y deja ${pesos(p.target)}.`, '',
      ...result.done.map(r => `${r.item} (${kind(r.type)}): ${pesos(r.current)} → ${pesos(r.next)}`),
      ...(pending.length ? ['', 'Sin igualar:', ...pending] : []), '', `${origin}/panel/precios`, '',
    ].join('\n')).catch(e => log(`correo de precios no enviado · ${e.message}`))
  }

  // Principal de un producto: la elegida, si no la Clásica, si no la primera.
  const mainOf = (account, product, members) => q('SELECT main FROM price_rules WHERE account=? AND product=?').get(account, product)?.main
    ?? members.find(m => m.type === 'gold_special')?.id ?? members[0].id
  const productsOf = async account => {
    const groups = new Map()
    for (const c of await catalog(account)) if (c.product && !c.variation) groups.set(c.product, [...(groups.get(c.product) ?? []), c])
    return groups
  }

  // Editor de precios: varios productos a la vez, como las cantidades de stock. Cada uno se calcula como «Calcular»
  // y se aplica junto con los demás. El modo dice si lo escrito es el precio al cliente o lo que queda.
  const batches = new Map()

  // Formulario: precio en pesos, con coma o punto para los centavos.
  const parsePrice = text => {
    const clean = String(text ?? '').trim().replace(/\$|\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')
    const n = Math.round(Number(clean) * 100)
    if (!/^\d+(\.\d{1,2})?$/.test(clean) || !n || n > 1e12) fail('Escribí el precio nuevo, por ejemplo 25900')
    return n
  }

  async function route(path, f, account) {
    switch (path) {
      case '/panel/precios/calcular': {
        const p = await plan(account(), String(f.get('producto') ?? ''), String(f.get('principal') ?? ''),
          f.get('precio')?.trim() ? parsePrice(f.get('precio')) : null)
        return { location: `/panel/precios?plan=${p.id}#prod-${encodeURIComponent(p.product)}` }
      }
      case '/panel/precios/editor': {
        const id = account(), mode = f.get('modo') === 'ganancia' ? 'ganancia' : 'cliente'
        const groups = await productsOf(id)
        const results = []
        for (const [k, v] of f) {
          const product = /^nuevo:(.+)$/.exec(k)?.[1]
          if (!product || !String(v).trim()) continue
          const value = parsePrice(v)
          const members = groups.get(product)
          if (!members) { results.push({ product, error: 'ya no está en el catálogo' }); continue }
          const main = mainOf(id, product, members)
          try { results.push(await plan(id, product, main, mode === 'cliente' ? value : null, mode === 'ganancia' ? value : null)) } catch (e) {
            results.push({ product, title: members.find(m => m.id === main)?.title ?? product, error: e.message })
          }
        }
        if (!results.length) fail('Escribí al menos un precio nuevo')
        for (const [key, b] of batches) if (now() - b.at > 900000) batches.delete(key)
        const batch = { id: randomUUID(), account: id, mode, at: now(), results }
        batches.set(batch.id, batch)
        return { location: `/panel/precios?lote=${batch.id}#editor-${encodeURIComponent(id)}` }
      }
      case '/panel/precios/editor/aplicar': {
        const b = batches.get(String(f.get('lote') ?? ''))
        if (!b) fail('El cálculo venció o ya se aplicó: volvé a calcular')
        if (now() - b.at > 900000) fail('El cálculo tiene más de 15 minutos: volvé a calcular')
        batches.delete(b.id)
        let done = 0
        const errors = []
        for (const p of b.results.filter(r => !r.error)) {
          const r = await apply(p, b.mode === 'ganancia' ? 'editor: lo que te queda' : 'editor: precio al cliente')
          done += r.done.length
          errors.push(...r.errors)
        }
        if (errors.length) fail(`${done} precio(s) actualizado(s). Sin cambiar: ${errors.join(' · ')}`)
        return { ok: done ? `${done} precio(s) actualizado(s) en Mercado Libre` : 'Los precios ya estaban así' }
      }
      case '/panel/precios/aplicar': {
        const p = plans.get(String(f.get('plan') ?? ''))
        if (!p) fail('El cálculo venció o ya se aplicó: volvé a calcular')
        const { done, errors } = await apply(p, 'a mano desde la página')
        if (errors.length) fail(`${done.length} precio(s) actualizado(s). Sin cambiar: ${errors.join(' · ')}`)
        return { ok: done.length ? `${done.length} precio(s) actualizado(s) en Mercado Libre` : 'Los precios ya estaban iguales' }
      }
      case '/panel/precios/regla': {
        const id = account()
        const product = String(f.get('producto') ?? ''), main = String(f.get('principal') ?? '')
        if (!(await catalog(id)).some(c => c.product === product && c.id === main && !c.variation)) fail('La principal tiene que ser una opción de compra del producto')
        q(`INSERT INTO price_rules(account, product, main, auto) VALUES(?,?,?,?)
          ON CONFLICT(account, product) DO UPDATE SET main=excluded.main, auto=excluded.auto`).run(id, product, main, f.get('automatico') === 'on' ? 1 : 0)
        log(`precios · regla ${product}: principal ${main}, automático ${f.get('automatico') === 'on' ? 'sí' : 'no'}`)
        return { ok: f.get('automatico') === 'on' ? `Automático: cuando cambie ${main} en Mercado Libre se igualan sus opciones` : 'Guardado sin automático' }
      }
      case '/panel/precios/impuestos': {
        const id = account()
        const text = String(f.get('porcentaje') ?? '').trim().replace(',', '.')
        if (text && !/^\d{1,2}(\.\d{1,2})?$/.test(text)) fail('Escribí el porcentaje con hasta dos decimales, por ejemplo 2,5')
        save(`impuestos:${id}`, text ? String(Math.round(Number(text) * 100)) : '')
        return { ok: text ? `Impuestos de la cuenta: ${text.replace('.', ',')} %` : 'Impuestos: se calculan de las últimas ventas' }
      }
    }
    return null
  }

  // Contenido de la sección. Las opciones salen del catálogo en memoria; el cálculo, de `?plan=`.
  async function page(params, accounts, date) {
    const shown = plans.get(params.get('plan') ?? '')
    const percent = bp => (bp / 100).toLocaleString('es-AR', { maximumFractionDigits: 2 }) + ' %'
    const sections = []
    for (const a of accounts) {
      let list = []
      let problem = ''
      try { list = await catalog(a.id) } catch (e) { problem = e.message }
      const groups = new Map()
      for (const c of list) if (c.product && !c.variation) groups.set(c.product, [...(groups.get(c.product) ?? []), c])
      const products = [...groups].filter(([, members]) => members.length > 1)
      const lot = batches.get(params.get('lote') ?? '')
      const mode = lot?.account === a.id ? lot.mode : 'cliente'
      const lotView = b => `<div class="caja"><h3>Así quedaría</h3><div class="tabla"><table><tr><th>Producto</th><th>Ahora</th><th>Nuevo</th><th>Te queda (cargos de Mercado Libre)</th><th>Otras opciones de compra</th></tr>
        ${b.results.map(p => {
          if (p.error) return `<tr><td data-l="">${esc(p.title ?? p.product)}</td><td colspan="4" class="aviso" data-l="">No se calcula: ${esc(p.error)}</td></tr>`
          const r = p.rows[0], others = p.rows.slice(1)
          return `<tr><td data-l="">${esc(r.title)}<small>${esc(r.item)} · ${esc(kind(r.type))} · principal</small></td><td data-l="Ahora">${pesos(r.current)}</td>
            <td data-l="Nuevo"><b>${pesos(r.next)}</b>${r.next === r.current ? '<small>igual</small>' : ''}</td>
            <td data-l="Te queda">${pesos(r.next - r.fee - r.shipping)}<small>comisión ${pesos(r.fee)} · envío ${pesos(r.shipping)}${r.tax ? ` · impuestos aparte ${pesos(r.tax)}` : ''}</small></td>
            <td data-l="Otras opciones">${others.length ? `${others.filter(o => !o.error).map(o => `${esc(kind(o.type))}${o.tag ? ' (cuotas)' : ''}: ${pesos(o.current)} → <b>${pesos(o.next)}</b>`).join('<br>')}${others.filter(o => o.error).map(o => `<small class="aviso">${esc(o.item)}: ${esc(o.error)}</small>`).join('')}` : '—'}</td></tr>`
        }).join('')}</table></div>
        <form method="post" action="/panel/precios/editor/aplicar" onsubmit="return confirm('¿Cambiar estos precios en Mercado Libre?')"><input type="hidden" name="lote" value="${esc(b.id)}">
          <button>Aplicar estos precios</button> <small>Vale 15 minutos. Las otras opciones de compra quedan con la misma ganancia que la principal.</small></form></div>`
      const editor = `
<details class="bloque" id="editor-${esc(a.id)}" open><summary><h2>Editor de precios · ${esc(a.name)}</h2></summary>
  <form method="post" action="/panel/precios/editor" class="caja editor-precios"><input type="hidden" name="cuenta" value="${esc(a.id)}">
    <fieldset class="modo-precio"><legend>Lo que escribís es</legend>
      <label><input type="radio" name="modo" value="cliente" ${mode === 'cliente' ? 'checked' : ''}><span>El precio que ve el cliente</span></label>
      <label><input type="radio" name="modo" value="ganancia" ${mode === 'ganancia' ? 'checked' : ''}><span>Lo que te queda</span></label></fieldset>
    <p class="si-ganancia"><small>Lo que te queda = precio − comisión de Mercado Libre − envío que te cobra. No descuenta impuestos, mercadería ni otros gastos. Se busca el menor precio (de a $100) que deje al menos eso.</small></p>
    <div class="tabla"><table><tr><th></th><th>Producto</th><th>Precio ahora</th><th><span class="si-cliente">Precio nuevo</span><span class="si-ganancia">Te queda nuevo</span></th></tr>
    ${[...groups].sort(([, x], [, y]) => String(x[0].title).localeCompare(String(y[0].title))).map(([product, members]) => {
      const main = mainOf(a.id, product, members), first = members.find(m => m.id === main) ?? members[0]
      return `<tr><td class="foto">${first.thumb ? `<img src="${esc(first.thumb)}" alt="" loading="lazy">` : '<span class="sinfoto"></span>'}</td>
        <td class="ancho" data-l="">${esc(first.title)}<small>${esc(first.id)} · ${esc(kind(first.type))}${members.length > 1 ? ` · +${members.length - 1} opción(es) de compra` : ''}</small></td>
        <td data-l="Ahora">${first.price === undefined || first.price === null ? '—' : pesos(Math.round(first.price * 100))}</td>
        <td data-l="Nuevo"><input name="nuevo:${esc(product)}" inputmode="decimal" placeholder="—" aria-label="Nuevo para ${esc(first.title)}"></td></tr>`
    }).join('') || '<tr><td colspan="4">No hay productos en esta cuenta.</td></tr>'}
    </table></div>
    <button>Calcular</button> <small>No cambia nada en Mercado Libre hasta «Aplicar».</small></form>
  ${lot?.account === a.id ? lotView(lot) : ''}
</details>`
      const rules = new Map(q('SELECT * FROM price_rules WHERE account=?').all(a.id).map(r => [r.product, r]))
      const manual = setting(`impuestos:${a.id}`, '')
      const auto = JSON.parse(setting(`impuestos_auto:${a.id}`, 'null'))
      const preview = p => `
        <div class="tabla"><table><tr><th>Opción</th><th>Tipo</th><th>Ahora</th><th>Nuevo</th><th>Te queda</th><th>Detalle</th></tr>
        ${p.rows.map(r => `<tr class="${r.main ? 'junto' : ''}"><td>${esc(r.title)}<small>${esc(r.item)}${r.main ? ' · principal' : ''}</small></td>
          <td>${esc(kind(r.type))}${r.tag ? `<small>${esc(r.tag)}</small>` : ''}</td>
          ${r.error ? `<td colspan="4" class="aviso">Queda sin igualar: ${esc(r.error)}</td>` : `<td>${pesos(r.current)}</td>
          <td><b>${pesos(r.next)}</b>${r.next === r.current ? '<small>igual</small>' : ''}</td><td>${pesos(r.net)}${r.excess ? `<small>+${pesos(r.excess)} por redondear</small>` : ''}</td>
          <td><small>cargo ${pesos(r.fee)} · envío ${pesos(r.shipping)} · impuestos ${pesos(r.tax)}</small></td>`}</tr>`).join('')}
        </table></div>
        <form method="post" action="/panel/precios/aplicar" onsubmit="return confirm('¿Cambiar estos precios en Mercado Libre?')">
          <input type="hidden" name="plan" value="${esc(p.id)}"><button>Aplicar estos precios</button>
          <small>Vale 15 minutos. Impuestos: ${percent(p.tax.bp)} (${p.tax.source === 'manual' ? 'cargado a mano' : 'de las últimas ventas'}).</small></form>`
      sections.push(editor + `
<details class="bloque" id="precios-${esc(a.id)}" open><summary><h2>Productos con opciones de compra · ${esc(a.name)}</h2></summary>
  ${problem ? `<p class="caja aviso">No se pudo leer el catálogo: ${esc(problem)}</p>` : ''}
  ${products.map(([product, members]) => {
    const rule = rules.get(product)
    const main = rule?.main ?? members.find(m => m.type === 'gold_special')?.id ?? members[0].id
    const first = members.find(m => m.id === main) ?? members[0]
    return `<details class="grupo" id="prod-${esc(product)}" ${shown?.product === product ? 'open' : ''}>
      <summary><span class="foto">${first.thumb ? `<img src="${esc(first.thumb)}" alt="" loading="lazy">` : '<span class="sinfoto"></span>'}</span>
        <h3>${esc(first.title)}</h3><small>${members.length} opciones${rule?.auto ? ' · automático' : ''}</small></summary>
      <form method="post" action="/panel/precios/calcular"><input type="hidden" name="cuenta" value="${esc(a.id)}"><input type="hidden" name="producto" value="${esc(product)}">
        <div class="tabla"><table><tr><th>Principal</th><th>Opción</th><th>Tipo</th><th>Precio en ML</th></tr>
        ${members.map(m => `<tr><td><input type="radio" name="principal" value="${esc(m.id)}" ${m.id === main ? 'checked' : ''} aria-label="Principal: ${esc(m.id)}"></td>
          <td>${esc(m.title)}<small>${esc(m.id)} · ${esc(m.status)}</small></td><td>${esc(kind(m.type))}</td><td>${m.price === undefined || m.price === null ? '—' : pesos(Math.round(m.price * 100))}</td></tr>`).join('')}
        </table></div>
        <div class="fila"><label>Precio nuevo de la principal (vacío = el actual)<input name="precio" inputmode="decimal" placeholder="25900"></label>
          <label class="check"><input type="checkbox" name="automatico" ${rule?.auto ? 'checked' : ''}> Automático cuando cambie en Mercado Libre</label>
          <button>Calcular</button><button formaction="/panel/precios/regla" class="secundario">Guardar principal y automático</button></div>
      </form>
      ${shown?.product === product && shown.account === a.id ? preview(shown) : ''}
    </details>`
  }).join('') || '<p class="caja">No hay productos con dos o más opciones de compra en esta cuenta.</p>'}
</details>
<details class="bloque" id="impuestos-${esc(a.id)}"><summary><h2>Impuestos y retenciones de ${esc(a.name)}</h2></summary>
  <form method="post" action="/panel/precios/impuestos" class="caja fila"><input type="hidden" name="cuenta" value="${esc(a.id)}">
    <label>Porcentaje sobre el precio (vacío = calcularlo de las ventas)<input name="porcentaje" inputmode="decimal" value="${manual ? esc(String(Number(manual) / 100).replace('.', ',')) : ''}" placeholder="${auto ? esc(percent(auto.bp)) : 'automático'}"></label>
    <span>${manual ? 'Se usa el porcentaje cargado.' : auto ? `De las retenciones de las últimas ${auto.orders} ventas: <b>${percent(auto.bp)}</b> (${esc(date(auto.at))}).` : 'Se calcula con el primer cálculo, de las últimas 50 ventas.'}</span>
    <button>Guardar</button></form></details>`)
    }
    const changes = q('SELECT * FROM price_log WHERE account=? ORDER BY id DESC LIMIT 30').all(accounts[0]?.id ?? '')
    return `<style>${CSS}</style><h1>Precios dinámicos</h1>
<p style="color:var(--suave)">Escribís el precio de la opción principal y las otras opciones de compra del mismo producto (otro tipo de publicación o cuotas) quedan con la misma ganancia: precio − cargo de Mercado Libre − envío − impuestos, redondeado hacia arriba a $100. Las variantes (10 y 80 paños, por ejemplo) son otro producto y no se tocan. Nada cambia sin «Aplicar», salvo los productos con «Automático».</p>
${sections.join('')}
<details class="bloque" id="cambios-precio"><summary><h2>Últimos cambios de precio</h2></summary><div class="caja tabla"><table><tr><th>Hora</th><th>Aviso</th><th>Precio</th><th>Por qué</th></tr>
${changes.map(c => `<tr><td>${esc(date(c.at))}</td><td>${esc(c.title)}<small>${esc(c.item)}</small></td><td>${pesos(c.before)} → ${pesos(c.after)}</td><td>${esc(c.reason)}</td></tr>`).join('') || '<tr><td colspan="4">Todavía no hubo cambios.</td></tr>'}</table></div></details>`
  }

  const later = queue()
  let timer = null, stopped = false
  return {
    id: 'precios', title: 'Precios',
    page: (params, { shown }) => page(params, shown ? [shown] : [], date),
    route: ({ method, path, form, account }) => method === 'POST' ? route(path, form, account) : null,
    // Cambió un precio: si es la principal de un producto con «automático», se igualan sus opciones de compra.
    webhook({ topic, account, resource }) {
      const item = /^\/items\/(ML[A-Z]\d{1,15})\/prices$/.exec(resource)?.[1]
      if (topic === 'items_prices' && item) later(`precio ${account}:${item}`, () => changed(account, item))
    },
    // Revisión de respaldo: cada 30 minutos se repasan los productos con «automático», por si se perdió un aviso.
    // Si los precios ya están iguales no se escribe nada.
    start() {
      const every = () => { if (!stopped) timer = setTimeout(() => review().finally(every), 30 * 60000) }
      every()
    },
    stop() { stopped = true; clearTimeout(timer) },
    review,
  }
  async function review() {
    for (const rule of q('SELECT account, main FROM price_rules WHERE auto=1').all()) await later(`precio ${rule.account}:${rule.main}`, () => changed(rule.account, rule.main))
  }
}

const CSS = `.modo-precio{display:inline-flex;border:1px solid var(--linea);border-radius:10px;padding:0;margin:0 0 10px;overflow:hidden;background:var(--papel)}
.modo-precio legend{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.modo-precio label{flex-direction:row;color:var(--suave);font-size:14px;cursor:pointer}
.modo-precio input{position:absolute;opacity:0;pointer-events:none}
.modo-precio span{padding:9px 16px;transition:background .15s,color .15s}
.modo-precio input:checked+span{background:var(--acento);color:#fff}
.modo-precio input:focus-visible+span{outline:2px solid var(--acento);outline-offset:-2px}
.editor-precios td input{width:9em}
.editor-precios:has([value=ganancia]:checked) .si-cliente,.editor-precios:not(:has([value=ganancia]:checked)) .si-ganancia{display:none}`
