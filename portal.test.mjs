// node --test — Mercado Libre y GitHub falsos en localhost; nada sale de la PC.
// Carga los bloques desde sus carpetas de este repo (bloques/…).
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createTcp, connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { portal, smtpSend } from './portal.mjs'
import { findPrice, campaignTag, STEP } from './bloques/precios/bloque.mjs'

const localBlocks = ['stock', 'precios', 'etiquetas'].map(name => ({ dir: fileURLToPath(new URL(`./bloques/${name}/`, import.meta.url)) }))

// Cargos de prueba con tramos como los de Mercado Libre: cargo fijo por debajo de $15.000 y envío más caro desde $33.000.
const fakePercent = { gold_special: 0.14, gold_pro: 0.3 }
const fakeFee = (p, t) => Math.round(p * fakePercent[t] * 100) / 100 + (p < 15000 ? 1000 : 0)
const fakeShipping = p => p >= 33000 ? 6000 : 3000
// PDF válido mínimo: una página de 283 × 425 puntos por envío, con su número y un recuadro.
export function fakeLabelsPdf(ids) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  const kids = []
  for (const id of ids) {
    const text = `BT /F1 22 Tf 40 360 Td (Envio ${id}) Tj ET 20 20 243 385 re S 40 60 200 60 re f`
    objects.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`)
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 283 425] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`)
    kids.push(`${objects.length} 0 R`)
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`
  let out = '%PDF-1.4\n'
  const offsets = objects.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port }

function fakeMercadoLibre() {
  const items = {
    MLA1: { id: 'MLA1', seller_id: 7, user_product_id: 'U1', available_quantity: 99, title: 'Pañal Pack x1', listing_type_id: 'gold_special', secure_thumbnail: 'https://foto.example/1.jpg' },
    MLA4: { id: 'MLA4', seller_id: 7, user_product_id: 'U1', available_quantity: 99, title: 'Pañal Pack x1 cuotas', listing_type_id: 'gold_pro' },
    MLA2: { id: 'MLA2', seller_id: 7, user_product_id: 'U2', available_quantity: 99, title: 'Pack x2' },
    MLA3: { id: 'MLA3', seller_id: 7, user_product_id: 'U3', available_quantity: 99, title: 'Pack x4' },
    MLA9: { id: 'MLA9', seller_id: 8, available_quantity: 1, title: 'De otra cuenta' },
    MLA5: { id: 'MLA5', seller_id: 7, user_product_id: 'U5', available_quantity: 99, title: 'Importado x2' },
    MLA6: { id: 'MLA6', seller_id: 7, user_product_id: 'U6', available_quantity: 99, title: 'Pañal otra publicación' },
  }
  const sellable = { status: 'active', currency_id: 'ARS', buying_mode: 'buy_it_now', category_id: 'MLA1234', condition: 'new', channels: ['marketplace'],
    shipping: { mode: 'me2', logistic_type: 'drop_off', free_shipping: true }, tags: ['good_quality_thumbnail'] }
  Object.assign(items.MLA1, sellable, { price: 18000 })
  Object.assign(items.MLA4, sellable, { price: 22000 })
  const state = { items, orders: {}, shipments: {}, puts: [], refreshes: 0, refresh: 'r1', search: [], versions: {},
    prices: { MLA1: 18000, MLA4: 22000 }, promotions: {}, automated: {}, pricePuts: [], billing: [], periods: [], accountDetails: [] }
  state.server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x')
    let body = ''
    for await (const c of req) body += c
    const json = (v, status = 200, extra = {}) => res.writeHead(status, { 'Content-Type': 'application/json', ...extra }).end(JSON.stringify(v))
    if (url.pathname === '/oauth/token') {
      const f = new URLSearchParams(body)
      if (f.get('client_secret') !== 'secreto') return json({ error: 'invalid_client' }, 400)
      if (f.get('grant_type') === 'refresh_token') {
        if (f.get('refresh_token') !== state.refresh) return json({ error: 'invalid_grant' }, 400)
        state.refreshes++
      } else assert.ok(f.get('code_verifier'))
      state.refresh = 'r' + (state.refreshes + 1)
      return json({ access_token: 'a' + state.refreshes, refresh_token: state.refresh, user_id: 7, expires_in: 21600 })
    }
    if (req.headers.authorization !== 'Bearer a' + state.refreshes) return json({}, 401)
    if (state.busy > 0) { state.busy--; return json({ error: 'too_many_requests' }, 429) }
    if (url.pathname === '/users/me') return json({ id: 7, nickname: 'MASTERPET' })
    if (url.pathname === '/users/7') return json({ id: 7, seller_reputation: { level_id: '5_green' } })
    if (url.pathname === '/users/7/items/search') {
      assert.equal(url.searchParams.get('search_type'), 'scan')
      return json(url.searchParams.get('scroll_id') ? { results: [] }
        : { results: Object.values(items).filter(i => i.seller_id === 7).map(i => i.id), scroll_id: 'S1' })
    }
    // Como Mercado Libre desde 10/2026: /items?ids= dado de baja; /items/bulk responde con status_code.
    if (url.pathname === '/items') return json({ error: 'ResourceDeprecated' }, 403)
    if (url.pathname === '/items/bulk' && req.method === 'GET') {
      return json(url.searchParams.get('ids').split(',').map(id => items[id] ? { id, status_code: 200, body: items[id] } : { id, status_code: 404 }))
    }
    const item = /^\/items\/(\w+)$/.exec(url.pathname)?.[1]
    if (item && req.method === 'GET') return items[item] ? json(items[item]) : json({}, 404)
    if (item && req.method === 'PUT' && 'price' in JSON.parse(body)) {
      state.prices[item] = JSON.parse(body).price
      state.pricePuts.push([item, state.prices[item]])
      return json(items[item])
    }
    if (item && req.method === 'PUT') {
      const { available_quantity } = JSON.parse(body)
      state.puts.push([item, available_quantity])
      // Como Mercado Libre: el stock del User Product se replica a sus avisos.
      for (const other of Object.values(items)) {
        if (other === items[item] || (other.user_product_id && other.user_product_id === items[item].user_product_id)) other.available_quantity = available_quantity
      }
      return json(items[item])
    }
    // Stock por ubicación del User Product, con versión como Mercado Libre.
    const up = /^\/user-products\/(\w+)\/stock(\/type\/selling_address)?$/.exec(url.pathname)
    if (up) {
      const members = Object.values(items).filter(i => i.user_product_id === up[1])
      const version = String(state.versions[up[1]] ?? 1)
      if (req.method === 'GET') return json({ locations: [{ type: 'selling_address', quantity: members[0].available_quantity }] }, 200, { 'x-version': version })
      if (req.headers['x-version'] !== version) return json({}, 409)
      const { quantity } = JSON.parse(body)
      state.puts.push([up[1], quantity])
      state.versions[up[1]] = Number(version) + 1
      for (const m of members) m.available_quantity = quantity
      return res.writeHead(204).end()
    }
    const priced = /^\/items\/(\w+)\/prices$/.exec(url.pathname)?.[1]
    if (priced) return json({ id: priced, prices: [{ type: 'standard', amount: state.prices[priced], currency_id: 'ARS' },
      ...(state.promotions[priced] ? [{ type: 'promotion', amount: state.promotions[priced] }] : [])] })
    const automation = /^\/pricing-automation\/items\/(\w+)\/automation$/.exec(url.pathname)?.[1]
    if (automation) return state.automated[automation] ? json({ status: 'ACTIVE' }) : json({ error: 'automation_not_found', status: 404 }, 404)
    if (url.pathname === '/special_installments/campaigns') return json([{ channel: 'marketplace', available_campaigns: ['gold_special', 'gold_pro']
      .map(t => ({ listing_type_id: t, available_campaigns: [{ campaign_id: 'no-campaign' }] })) }])
    if (url.pathname === '/users/7/shipping_options/free') return json({ coverage: { all_country: { currency_id: 'ARS', billable_weight: 500,
      list_cost: fakeShipping(Number(url.searchParams.get('item_price'))) } } })
    if (url.pathname === '/sites/MLA/listing_prices') {
      const p = Number(url.searchParams.get('price')), t = url.searchParams.get('listing_type_id')
      return json([{ listing_type_id: t, currency_id: 'ARS', listing_fee_amount: 0, sale_fee_amount: fakeFee(p, t),
        sale_fee_details: { percentage_fee: fakePercent[t] * 100, fixed_fee: p < 15000 ? 1000 : 0 } }])
    }
    if (url.pathname === '/billing/integration/group/ML/order/details') return json({ results: state.billing })
    if (url.pathname === '/billing/integration/monthly/periods') return json({ results: state.periods })
    if (/^\/billing\/integration\/periods\/key\/[\d-]+\/group\/ML\/details$/.test(url.pathname)) return json({ results: state.accountDetails, total: state.accountDetails.length })
    const order = /^\/orders\/(\d+)$/.exec(url.pathname)?.[1]
    if (order) return state.orders[order] ? json(state.orders[order]) : json({}, 404)
    // onSearch: una venta que entra justo después de que la ronda leyó las órdenes.
    // Con shipping.status o fecha de compra filtra, como Mercado Libre.
    if (url.pathname === '/orders/search') {
      const status = url.searchParams.get('shipping.status'), from = url.searchParams.get('order.date_created.from')
      const results = state.search.map(id => state.orders[id]).filter(o => (!status || (state.shipments[o.shipping?.id] ?? 'ready_to_ship') === status) &&
        (!from || !o.date_created || Date.parse(o.date_created) >= Date.parse(from)))
      state.onSearch?.()
      return json({ results, paging: { total: results.length } })
    }
    const shipment = /^\/shipments\/(\d+)$/.exec(url.pathname)?.[1]
    if (shipment) state.shipmentCalls = (state.shipmentCalls ?? 0) + 1
    if (shipment && state.shipments[shipment] === 404) return json({ message: 'not_found' }, 404)
    if (shipment) return json({ id: Number(shipment), sender_id: 7, mode: 'me2', logistic_type: 'drop_off', status: state.shipments[shipment] ?? 'ready_to_ship',
      substatus: state.substatus?.[shipment] ?? 'ready_to_print', logistic: { type: state.logistic?.[shipment] ?? 'drop_off' },
      destination: { shipping_address: { city: { name: state.city?.[shipment] ?? 'Lanús' }, state: { name: 'Buenos Aires' } } },
      receiver_address: { receiver_name: state.receiver?.[shipment] ?? 'Sin Nombre' }, ...state.sent?.[shipment] })
    // Límite de despacho: el de Mercado Libre, que ya salta fines de semana y feriados.
    const sla = /^\/shipments\/(\d+)\/sla$/.exec(url.pathname)?.[1]
    if (sla) return json({ expected_date: state.due?.[sla] ?? null })
    const costs = /^\/shipments\/(\d+)\/costs$/.exec(url.pathname)?.[1]
    if (costs) return state.costs?.[costs] ? json(state.costs[costs]) : json({}, 404)
    if (url.pathname === '/post-purchase/v1/claims/search') return json({ data: state.claims?.[url.searchParams.get('order_id')] ?? [] })
    const claim = /^\/post-purchase\/v2\/claims\/(\d+)\/returns$/.exec(url.pathname)?.[1]
    if (claim) return state.returns?.[claim] ? json(state.returns[claim]) : json({}, 404)
    // Flex de la cuenta: suscripción y corte de 13 h entre semana, 12 h el fin de semana; impresora térmica elegida.
    if (url.pathname === '/flex/sites/MLA/users/7/subscriptions/v1') return json([{ mode: 'FLEX', status: 'in', service_id: 55, configuration: { set: { coverage: { capabilities: { cutoff_by_zone: false } } } } }])
    if (url.pathname === '/flex/sites/MLA/users/7/services/55/configurations/delivery-ranges/v1') {
      if (req.method === 'PUT') { state.flex = JSON.parse(body); return res.writeHead(204).end() }
      return json(state.flex ?? { delivery_window: 'same_day', delivery_ranges: { week: [{ cutoff: 13 }], saturday: [{ cutoff: 12 }], sunday: [{ cutoff: 12 }] } })
    }
    // Drop-off: de lunes a sábado, corte a las 11 y entrega hasta las 16; el domingo no se despacha.
    if (url.pathname === '/users/7/shipping/schedule/xd_drop_off') return json({ schedule: Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
      .map(d => [d, d === 'sunday' ? { work: false, detail: null } : { work: true, detail: [{ from: '16:00', to: '', cutoff: '11:00' }] }])) })
    if (url.pathname === '/users/7/shipping_preferences') return json({ thermal_printer: true })
    // Etiquetas oficiales: un PDF con una página de 10 × 15 cm por envío, como Mercado Libre, o ZPL.
    if (url.pathname === '/shipment_labels' && url.searchParams.get('response_type') === 'zpl2') {
      ;(state.labelCalls ??= []).push('zpl:' + url.searchParams.get('shipment_ids'))
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('^XA^FO50,50^FDMercado Envios^FS^XZ')
    }
    if (url.pathname === '/shipment_labels') {
      const ids = url.searchParams.get('shipment_ids').split(',')
      ;(state.labelCalls ??= []).push(ids.join(','))
      return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(fakeLabelsPdf(ids))
    }
    json({}, 404)
  })
  return state
}

test('venta, duplicado, cancelación, aviso por correo, renovación, ronda y reinicio', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stock-'))
  const ml = fakeMercadoLibre()
  const mlPort = await listen(ml.server)
  let clock = Date.parse('2026-11-23T15:00:00Z')
  const mails = []
  let mailDown = false
  const logs = []
  const config = {
    database: join(dir, 'stock.db'), publicUrl: 'http://127.0.0.1:1', appId: '555', clientSecret: 'secreto',
    callbackKey: 'c'.repeat(64), panelPassword: 'contraseña-de-prueba', secretKey: 'd'.repeat(64),
    api: `http://127.0.0.1:${mlPort}`, auth: 'https://auth.example.invalid', now: () => clock,
    smtp: { host: 'smtp.example.invalid', user: 'u', pass: 'p', from: 'stock@example.com' },
    sendMail: async (smtp, to, subject) => { if (mailDown) throw new Error('caído'); assert.equal(smtp.helo, new URL(base).hostname); mails.push([to, subject]) }, log: line => logs.push(line), spacing: 0, blocks: localBlocks, restart: () => {},
  }
  let service, base
  const open = async () => {
    // El origen público del panel tiene que coincidir con el de los formularios: se reserva el puerto antes.
    const probe = createServer()
    const port = await listen(probe)
    await new Promise(ok => probe.close(ok))
    base = `http://127.0.0.1:${port}`
    config.publicUrl = base
    service = await portal(config)
    await new Promise(ok => service.server.listen(port, '127.0.0.1', ok))
  }
  const authz = 'Basic ' + Buffer.from('x:contraseña-de-prueba').toString('base64')
  const panel = (path, fields) => fetch(base + path, fields ? {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
    headers: { Authorization: authz, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
  } : { headers: { Authorization: authz }, redirect: 'manual' })
  const hook = (payload, key = config.callbackKey) => fetch(`${base}/webhooks/mercadolibre/${key}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  const sale = id => ({ topic: 'orders_v2', application_id: 555, user_id: 7, resource: '/orders/' + id })
  const quantities = () => Object.fromEntries(['MLA1', 'MLA4', 'MLA2', 'MLA3'].map(id => [id, ml.items[id].available_quantity]))
  try {
    await open()
    assert.equal((await fetch(base + '/panel')).status, 401)
    assert.equal((await hook(sale(1), 'e'.repeat(64))).status, 404)

    // Conectar la cuenta: el retorno vuelve al panel con su state.
    const go = new URL((await panel('/panel/conectar')).headers.get('location'))
    assert.equal(go.searchParams.get('redirect_uri'), base + '/panel/oauth')
    assert.equal(go.searchParams.get('code_challenge_method'), 'S256')
    assert.match((await panel(`/panel/oauth?code=abc&state=otro`)).headers.get('location'), /error=/)
    assert.equal((await panel(`/panel/oauth?code=abc&state=${go.searchParams.get('state')}`)).status, 303)
    const home = await panel('/panel/stock')
    // Con «no-referrer» el navegador manda Origin: null en los formularios y el panel los rechazaba.
    assert.equal(home.headers.get('referrer-policy'), 'same-origin')
    assert.match(await home.text(), /MASTERPET/)

    // Buscador: sin tildes ni mayúsculas, con foto, tipo y opciones de compra; sólo publicaciones de la cuenta.
    const found = await (await panel('/panel/stock?cuenta=7&q=PANAL pack')).text()
    assert.match(found, /foto\.example\/1\.jpg/)
    // Las opciones de compra no se listan: comparten stock con la publicación principal.
    assert.match(found, /\+1 opción\(es\) de compra/)
    assert.doesNotMatch(found, /MLA4/)
    assert.doesNotMatch(found, /Pack x2/)
    const add = (...pairs) => panel('/panel/stock/familia/agregar', [['cuenta', '7'], ...pairs])
    const pick = (item, factor) => [['sel', item + ':'], [`f:${item}:`, String(factor)]]
    const failed = async response => decodeURIComponent((await response).headers.get('location') ?? '')
    assert.match(await failed(add(['familia', 'nueva'], ['nombre', 'Max 10 kg'], ...pick('MLA1', 1), ...pick('MLA4', 2))), /mismo|factor ×1/)
    assert.match(await failed(add(['familia', 'nueva'], ['nombre', 'Max 10 kg'], ...pick('MLA9', 1))), /error=MLA9 no está/)
    // Familia con un padre y su opción de compra (mismo producto), un hijo ×2 y un hijo ×4.
    const created = await add(['familia', 'nueva'], ['nombre', 'Max 10 kg'], ...pick('MLA1', 1), ...pick('MLA4', 1), ...pick('MLA2', 2), ...pick('MLA3', 4))
    assert.match(decodeURIComponent(created.headers.get('location')), /ok=4 publicación/)
    assert.equal((await fetch(base + '/panel/stock/resumen', { method: 'POST', headers: { Authorization: authz },
      body: new URLSearchParams({ cuenta: '7', disp_1: '5' }) })).status, 403)
    await service.idle()
    assert.deepEqual(ml.puts, [], 'sin stock cargado no se escribe nada')
    assert.match(await (await panel('/panel/stock?cuenta=7')).text(), /Max 10 kg<\/b>: sin stock cargado/)
    // Cargar 0 en una familia sin cargar (su stock guardado ya es 0) la deja cargada y escribe 0.
    assert.match(decodeURIComponent((await panel('/panel/stock/resumen', { cuenta: '7', disp_1: '0' })).headers.get('location')), /ok=Guardado: 1/)
    await service.idle()
    assert.deepEqual(quantities(), { MLA1: 0, MLA4: 0, MLA2: 0, MLA3: 0 })
    assert.doesNotMatch(await (await panel('/panel/stock?cuenta=7')).text(), /sin stock cargado/)
    ml.puts.length = 0
    assert.match(decodeURIComponent((await panel('/panel/stock/resumen', { cuenta: '7', disp_1: '13' })).headers.get('location')), /ok=Guardado: 1/)
    assert.match(decodeURIComponent((await panel('/panel/stock/resumen', { cuenta: '7', disp_1: '13' })).headers.get('location')), /No había cambios/)
    // Dos copias: la carga en 0 y la de 13; guardar sin cambios no agrega otra.
    assert.equal((await (await panel('/panel/stock')).text()).match(/antes de cambiar cantidades<\/td>/g)?.length, 2)
    await service.idle()
    assert.deepEqual(quantities(), { MLA1: 13, MLA4: 13, MLA2: 6, MLA3: 3 })
    assert.deepEqual(ml.puts.filter(([id]) => id === 'U1'), [['U1', 13]], 'el mismo producto se escribe una sola vez')
    assert.ok(!ml.puts.some(([id]) => id.startsWith('MLA')), 'con User Product se escribe por ubicación, no el aviso')

    // Venta de un ×2: baja 2 unidades; el duplicado no vuelve a descontar.
    clock += 60000
    ml.orders[100] = { id: 100, status: 'paid', seller: { id: 7 }, date_closed: new Date(clock).toISOString(), tags: [],
      shipping: { id: 900 }, order_items: [{ item: { id: 'MLA2', variation_id: null }, quantity: 1 }] }
    assert.equal((await hook(sale(100))).status, 200)
    await service.idle()
    assert.equal((await hook(sale(100))).status, 200)
    await service.idle()
    assert.deepEqual(quantities(), { MLA1: 11, MLA4: 11, MLA2: 5, MLA3: 2 })
    assert.ok(logs.some(l => /venta 100 .* −2 u · stock 13 → 11/.test(l)))

    // Si el correo falla, el stock sigue y el aviso se reintenta después.
    mailDown = true
    await panel('/panel/ajustes', { correo: 'dueno@example.com' }); await panel('/panel/stock/intervalo', { intervalo: 0 })
    await panel('/panel/stock/resumen', { cuenta: '7', aviso_1: '11' })
    await service.idle()
    assert.ok(logs.some(l => /correo no enviado/.test(l)))
    mailDown = false
    // Después de un fallo espera 15 minutos antes de volver a intentar (una contraseña mala no se prueba cada minuto).
    await panel('/panel/stock/resumen', { cuenta: '7', aviso_1: '0' })
    await panel('/panel/stock/resumen', { cuenta: '7', aviso_1: '11' })
    await service.idle()
    assert.deepEqual(mails, [])
    clock += 16 * 60000
    await panel('/panel/stock/resumen', { cuenta: '7', aviso_1: '0' })
    // Aviso por correo una sola vez al cruzar el umbral.
    await panel('/panel/ajustes', { correo: 'dueno@example.com' }); await panel('/panel/stock/intervalo', { intervalo: 0 })
    await panel('/panel/stock/resumen', { cuenta: '7', aviso_1: '11' })
    await service.idle()
    await service.blocks.get('stock').syncGroup(1)
    assert.deepEqual(mails, [['dueno@example.com', 'Stock bajo: Max 10 kg']])

    // Ventas que no cuentan: anterior a la carga, con riesgo de fraude o sin pagar.
    ml.orders[101] = { ...ml.orders[100], id: 101, date_closed: '2026-11-23T14:00:00Z' }
    ml.orders[102] = { ...ml.orders[100], id: 102, tags: ['fraud_risk_detected'] }
    ml.orders[103] = { ...ml.orders[100], id: 103, status: 'payment_required' }
    for (const id of [101, 102, 103]) await hook(sale(id))
    await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 11)

    // Cancelada antes de despachar: vuelve al stock. Cancelada ya despachada: espera la carga manual.
    ml.orders[100].status = 'cancelled'
    await hook(sale(100)); await service.idle()
    assert.deepEqual(quantities(), { MLA1: 13, MLA4: 13, MLA2: 6, MLA3: 3 })
    ml.orders[104] = { ...ml.orders[100], id: 104, status: 'paid', shipping: { id: 904 },
      order_items: [{ item: { id: 'MLA3' }, quantity: 1 }] }
    await hook(sale(104)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 9)
    ml.orders[104].status = 'cancelled'; ml.shipments[904] = 'delivered'
    await hook(sale(104)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 9)

    // Quitar un aviso del grupo no impide devolver una venta cancelada antes de despachar.
    ml.orders[106] = { ...ml.orders[104], id: 106, status: 'paid', shipping: { id: 906 }, order_items: [{ item: { id: 'MLA4' }, quantity: 1 }] }
    await hook(sale(106)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 8)
    // Con sus opciones de compra, que comparten el stock (MLA1 es del mismo producto que MLA4).
    await panel('/panel/stock/aviso/quitar', { cuenta: '7', aviso: 'MLA4', variante: '' })
    { const d = new DatabaseSync(config.database, { readOnly: true }); assert.equal(d.prepare("SELECT COUNT(*) AS n FROM listings WHERE item IN ('MLA1','MLA4')").get().n, 0); d.close() }
    ml.orders[106].status = 'cancelled'
    await hook(sale(106)); await service.idle()
    // Al agregar una publicación, sus opciones de compra entran solas, y también las que aparecen después (en la ronda).
    await add(['familia', '1'], ['grupo', '1'], ...pick('MLA1', 1)); await service.idle()
    assert.ok(logs.some(l => /MLA4 · opción de compra vinculada sola a «Max 10 kg» ×1/.test(l)))
    assert.equal(ml.items.MLA1.available_quantity, 9)
    // Venta mayor que el stock: descuenta hasta 0 y, al cancelarse, devuelve sólo lo descontado (no 12).
    ml.orders[108] = { ...ml.orders[104], id: 108, status: 'paid', shipping: { id: 908 }, order_items: [{ item: { id: 'MLA3' }, quantity: 3 }] }
    await hook(sale(108)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 0)
    ml.orders[108].status = 'cancelled'
    await hook(sale(108)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 9)

    // Un cambio manual en Mercado Libre se corrige en la ronda; el token se renueva una sola vez.
    ml.items.MLA3.available_quantity = 50
    clock += 7 * 3600000
    ml.orders[105] = { ...ml.orders[104], id: 105, status: 'paid', date_closed: new Date(clock).toISOString(), shipping: {} ,
      order_items: [{ item: { id: 'MLA1' }, quantity: 3 }] }
    ml.search = [105, 100]
    await service.blocks.get('stock').round()
    assert.equal(ml.refreshes, 1)
    assert.deepEqual(quantities(), { MLA1: 6, MLA4: 6, MLA2: 3, MLA3: 1 })

    // Una venta por una opción de compra que no estaba vinculada (acá se saca a mano) se recupera en la ronda.
    { const d = new DatabaseSync(config.database); d.prepare("DELETE FROM listings WHERE item='MLA4'").run(); d.close() }
    ml.orders[117] = { ...ml.orders[105], id: 117, order_items: [{ item: { id: 'MLA4' }, quantity: 1 }] }
    await hook(sale(117)); await service.idle()
    ml.search = [117, 105]
    await service.blocks.get('stock').round()
    assert.deepEqual(quantities(), { MLA1: 5, MLA4: 5, MLA2: 2, MLA3: 1 })
    ml.orders[117].status = 'cancelled'
    await hook(sale(117)); await service.idle()
    assert.deepEqual(quantities(), { MLA1: 6, MLA4: 6, MLA2: 3, MLA3: 1 })

    // Venta que entra mientras corre la ronda: ML ya bajó el aviso y el panel todavía no la contó; la ronda no lo repone.
    ml.search = []
    ml.onSearch = () => { ml.onSearch = null; ml.items.MLA1.available_quantity = ml.items.MLA4.available_quantity = 5 }
    await service.blocks.get('stock').round()
    assert.equal(ml.items.MLA1.available_quantity, 5, 'la ronda no vuelve a subir un aviso que ML bajó por una venta')
    ml.items.MLA1.available_quantity = ml.items.MLA4.available_quantity = 6

    // Una orden que falla (envío ilegible) no frena la ronda: las familias se corrigen igual y la marca no avanza.
    const marca = () => new DatabaseSync(config.database, { readOnly: true }).prepare('SELECT checked_until FROM accounts WHERE id=?').get('7').checked_until
    ml.orders[150] = { ...ml.orders[105], id: 150, status: 'paid', shipping: { id: 950 }, order_items: [{ item: { id: 'MLA2' }, quantity: 1 }] }
    await hook(sale(150)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 4)
    ml.orders[150].status = 'cancelled'; ml.shipments[950] = 404
    ml.search = [150]
    ml.items.MLA3.available_quantity = 40
    const antes = marca()
    await service.blocks.get('stock').round()
    assert.equal(ml.items.MLA3.available_quantity, 1, 'las familias se corrigen aunque falle una orden')
    assert.equal(marca(), antes, 'con una orden fallida la marca no avanza')
    assert.ok(logs.some(l => /error · venta 150/.test(l)))
    // Si sigue fallando más de 6 h, la marca avanza igual: la ventana de la ronda no crece sin fin.
    clock += 7 * 3600000
    await service.blocks.get('stock').round()
    assert.equal(marca(), clock - 6 * 3600000)
    // Cuando el envío vuelve a leerse, la cancelación se procesa en la ronda siguiente.
    delete ml.shipments[950]
    await service.blocks.get('stock').round()
    assert.equal(ml.items.MLA1.available_quantity, 6)
    ml.search = []

    // Un 429 de Mercado Libre se reintenta en vez de cortar la ronda.
    ml.busy = 2
    await service.blocks.get('stock').syncGroup(1)
    assert.equal(ml.busy, 0)

    // Devoluciones: una venta cancelada después de despachar queda «en camino» y suma cuando llega al depósito.
    // Sin reclamo, cuando el envío figura devuelto; con reclamo parcial, sólo lo devuelto.
    const stockOf = () => ml.items.MLA1.available_quantity
    const start = stockOf()
    ml.orders[110] = { ...ml.orders[100], id: 110, status: 'paid', shipping: { id: 910 }, date_closed: new Date(clock).toISOString(), order_items: [{ item: { id: 'MLA3' }, quantity: 1 }] }
    ml.orders[111] = { ...ml.orders[100], id: 111, status: 'paid', shipping: { id: 911 }, date_closed: new Date(clock).toISOString(), order_items: [{ item: { id: 'MLA1' }, quantity: 2 }] }
    await hook(sale(110)); await hook(sale(111)); await service.idle()
    assert.equal(stockOf(), start - 6)
    ml.orders[110].status = ml.orders[111].status = 'cancelled'
    ml.shipments[910] = ml.shipments[911] = 'shipped'
    await hook(sale(110)); await hook(sale(111)); await service.idle()
    assert.equal(stockOf(), start - 6, 'todavía no llegó')
    assert.match(await (await panel('/panel/stock')).text(), /Devoluciones en camino[\s\S]*111/)
    ml.shipments[910] = 'not_delivered'; ml.substatus = { ...ml.substatus, 910: 'returned' }
    ml.claims = { 111: [{ id: 77 }] }
    ml.returns = { 77: { subtype: 'return_partial', orders: [{ item_id: 'MLA1', return_quantity: 1 }], shipments: [{ destination: { name: 'seller_address' }, status: 'delivered' }] } }
    await service.blocks.get('stock').round()
    assert.equal(stockOf(), start - 1, 'vuelven los 4 del ×4 y 1 de los 2')
    assert.ok(logs.some(l => /venta 111 · devolución recibida · .* \+1 u/.test(l)))
    assert.match(await failed(panel('/panel/stock/devolucion', { cuenta: '7', venta: '111' })), /error=Esa devolución ya se sumó/)

    // Fixy: las subidas del SKU del padre suman a la familia; la primera lectura marca desde dónde contar,
    // las bajas (despachos) no se restan, pero la familia nunca queda por encima de Fixy; las devoluciones de una
    // familia con Fixy las suma Fixy al ingresarlas.
    const fixy = { stock: 0 }
    fixy.server = createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      const { api_token, skus } = JSON.parse(body)
      assert.equal(api_token, 'token-fixy')
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok',
        data: skus.includes('SKU-MAX') ? [{ articulo_sku: 'SKU-MAX', stock_actual: fixy.stock, stock_total: fixy.stock }] : [] }))
    })
    Object.assign(process.env, { FIXY_API_TOKEN: 'token-fixy', FIXY_API_URL: `http://127.0.0.1:${await listen(fixy.server)}` })
    try {
      ml.items.MLA1.seller_custom_field = 'SKU-MAX'
      const before = stockOf()
      fixy.stock = before + 20 // también cuenta ventas que todavía no preparó
      await service.blocks.get('stock').round()
      assert.equal(stockOf(), before, 'primera lectura: sólo marca')
      assert.match(await (await panel('/panel/stock')).text(), new RegExp(`Fixy SKU-MAX: ${before + 20}`))
      fixy.stock = before + 5
      await service.blocks.get('stock').round()
      assert.equal(stockOf(), before, 'los despachos no se restan')
      fixy.stock = before + 17
      await service.blocks.get('stock').round()
      assert.equal(stockOf(), before + 12)
      assert.deepEqual([ml.items.MLA2.available_quantity, ml.items.MLA3.available_quantity], [Math.floor((before + 12) / 2), Math.floor((before + 12) / 4)], 'los hijos también')
      assert.ok(logs.some(l => /Fixy · SKU-MAX · ingreso \+12/.test(l)))
      ml.orders[112] = { ...ml.orders[100], id: 112, status: 'paid', shipping: { id: 912 }, date_closed: new Date(clock).toISOString(), order_items: [{ item: { id: 'MLA1' }, quantity: 1 }] }
      await hook(sale(112)); await service.idle()
      ml.orders[112].status = 'cancelled'; ml.shipments[912] = 'shipped'
      await hook(sale(112)); await service.idle()
      assert.match(await failed(panel('/panel/stock/devolucion', { cuenta: '7', venta: '112' })), /lo suma Fixy/)
      assert.equal(stockOf(), before + 11, 'la devolución no se suma dos veces')
      // Fixy por debajo del panel (cancelación ya preparada, unidad rota): la familia baja a Fixy y los avisos también;
      // cuando Fixy la reingresa, suma una sola vez.
      fixy.stock = before + 3
      await service.blocks.get('stock').round()
      assert.equal(stockOf(), before + 3, 'nunca por encima de Fixy')
      const page = await (await panel('/panel/stock')).text()
      assert.match(page, /8 faltan en el depósito/, 'lo que tenía de más queda anotado')
      assert.match(page, /<th>SKU<\/th>[\s\S]*<td>SKU-MAX<\/td>/, 'descontado por día con el SKU')
      assert.equal(ml.items.MLA3.available_quantity, Math.floor((before + 3) / 4))
      assert.ok(logs.some(l => /Fixy · SKU-MAX · el depósito tiene \d+ y el panel \d+ · .* → /.test(l)))
      fixy.stock = before + 4
      await service.blocks.get('stock').round()
      assert.equal(stockOf(), before + 4, 'el reingreso suma una vez')
      assert.match(await (await panel('/panel/stock')).text(), /7 faltan en el depósito/, 'el reingreso descuenta lo que faltaba')
      // Cancelación sin despachar: si Fixy todavía cuenta la unidad vuelve enseguida; si ya la había preparado, no se
      // ofrece hasta que Fixy la reingrese (21/12: Mercado Libre mostró 3 con 1 en el depósito).
      const cancelar = async (id, preparada) => {
        ml.orders[id] = { ...ml.orders[100], id, status: 'paid', shipping: { id: 800 + id }, date_closed: new Date(clock).toISOString(), order_items: [{ item: { id: 'MLA1' }, quantity: 2 }] }
        await hook(sale(id)); await service.idle()
        if (preparada) { fixy.stock -= 2; await service.blocks.get('stock').round() }
        assert.equal(stockOf(), before + 2)
        ml.orders[id].status = 'cancelled'; ml.shipments[800 + id] = 'ready_to_ship'
        await hook(sale(id)); await service.idle()
      }
      await cancelar(160, false)
      assert.equal(stockOf(), before + 4, 'Fixy no la había preparado: vuelve enseguida')
      await cancelar(161, true)
      assert.equal(stockOf(), before + 2, 'ya preparada: espera el reingreso')
      assert.match(await (await panel('/panel/stock')).text(), /9 faltan en el depósito/)
      fixy.stock += 2
      await service.blocks.get('stock').round()
      assert.equal(stockOf(), before + 4, 'suma una sola vez, al reingresarla')
      assert.match(await (await panel('/panel/stock')).text(), /7 faltan en el depósito/)
      // Fixy desconectado (sin lecturas hace más de 2 días, aunque quede el token): no se muestra ni frena una cancelación.
      { const d = new DatabaseSync(config.database); d.prepare('UPDATE fixy SET seen=0, at=?').run(clock - 3 * 86400000); d.close() }
      ml.orders[162] = { ...ml.orders[100], id: 162, status: 'paid', shipping: { id: 962 }, date_closed: new Date(clock).toISOString(), order_items: [{ item: { id: 'MLA1' }, quantity: 2 }] }
      await hook(sale(162)); await service.idle()
      assert.equal(stockOf(), before + 2)
      ml.orders[162].status = 'cancelled'; ml.shipments[962] = 'ready_to_ship'
      await hook(sale(162)); await service.idle()
      assert.equal(stockOf(), before + 4, 'vuelve entera, sin el tope de Fixy')
      assert.doesNotMatch(await (await panel('/panel/stock')).text(), /faltan en el depósito|Fixy SKU-MAX/)
      await panel('/panel/stock/resumen', { cuenta: '7', disp_1: String(before) }); await service.idle()
    } finally {
      delete process.env.FIXY_API_TOKEN; delete process.env.FIXY_API_URL
      fixy.server.close()
    }

    // Importar el archivo del editor: todo o nada, y los avisos quedan con stock ÷ factor.
    const report = { consultado: Math.floor(clock / 1000) - 60, grupos: [{ grupo: 'Importado', packs_disponibles: 21, vinculos: [{ aviso: 'MLA5', variante: null, factor: 2 }] }] }
    const bad = { grupos: [...report.grupos, { grupo: 'Roto', packs_disponibles: 1, vinculos: [{ aviso: 'x', factor: 1 }] }] }
    assert.match(await failed(panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify(bad) })), /error=Aviso inválido/)
    assert.equal((await panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify(report) })).status, 303)
    await service.idle()
    assert.equal(ml.items.MLA5.available_quantity, 10)
    // Una venta cerrada entre la exportación y la importación igual se descuenta.
    ml.orders[107] = { ...ml.orders[100], id: 107, status: 'paid', shipping: {}, date_closed: new Date(clock - 30000).toISOString(),
      order_items: [{ item: { id: 'MLA5' }, quantity: 1 }] }
    await hook(sale(107)); await service.idle()
    assert.equal(ml.items.MLA5.available_quantity, 9)
    assert.match(await failed(panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify(report) })), /error=Ya existe/)
    assert.match(await (await panel('/panel/stock')).text(), /Importado x2/)
    // «Mismo aviso para todas»: un solo valor para todas las familias de la cuenta, y el aviso de guardado.
    const saved = (await panel('/panel/stock/resumen', { cuenta: '7', todas_aviso: 'on', aviso_todas: '5' })).headers.get('location')
    const after = await (await panel(saved)).text()
    assert.match(after, /name="aviso_1" type="number" min="0" value="5"/)
    assert.match(after, /name="aviso_2" type="number" min="0" value="5"/)
    assert.match(after, /class="toast ok"/)
    // La página de stock: exportar, buscador y pestañas de cuenta (el resumen del negocio está en Inicio).
    const board = await (await panel('/panel/stock')).text()
    assert.match(board, /⤓ Exportar familias/)
    assert.match(board, /id="resultados-7"/)
    assert.doesNotMatch(board, /class="tablero"/)
    // Cada cuenta en su pestaña y un formulario vuelve a su pestaña.
    assert.ok(board.includes('<nav class="pestanas" aria-label="Cuentas"><a data-swap href="/panel/stock?cuenta=7" aria-current="page">MASTERPET'))
    assert.match(decodeURIComponent((await panel('/panel/stock/resumen', { cuenta: '7' })).headers.get('location')), /&cuenta=7$/)
    // Renombrar familia: con nombre nuevo, sin repetir otro.
    assert.match(decodeURIComponent((await panel('/panel/stock/grupo/renombrar', { grupo: '1', nombre: 'Importado' })).headers.get('location')), /error=Ya existe/)
    assert.match(decodeURIComponent((await panel('/panel/stock/grupo/renombrar', { grupo: '1', nombre: 'Max diez kilos' })).headers.get('location')), /ok=Familia renombrada/)
    await panel('/panel/stock/grupo/renombrar', { grupo: '1', nombre: 'Max 10 kg' })
    // Borrar una familia: su id se reusa, pero una cancelación vieja nunca suma a la familia nueva. Y el mismo producto
    // de ML (U1, ya en «Max 10 kg») en otra familia no se escribe: se marca el problema.
    const leer = sql => { const d = new DatabaseSync(config.database, { readOnly: true }); try { return d.prepare(sql).all() } finally { d.close() } }
    ml.orders[109] = { ...ml.orders[100], id: 109, status: 'paid', shipping: {}, date_closed: new Date(clock).toISOString(), order_items: [{ item: { id: 'MLA5' }, quantity: 1 }] }
    await hook(sale(109)); await service.idle()
    clock += 60000
    await panel('/panel/stock/grupo/borrar', { grupo: '2' })
    ml.items.MLA6.user_product_id = 'U1'
    await panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify({ grupos: [{ grupo: 'Temporal', packs_disponibles: 50, vinculos: [{ aviso: 'MLA6', factor: 1 }] }] }) })
    await service.idle()
    assert.deepEqual({ ...leer("SELECT id, stock FROM groups WHERE name='Temporal'")[0] }, { id: 2, stock: 50 })
    assert.match(leer("SELECT problem FROM groups WHERE name='Temporal'")[0].problem, /comparte producto con un aviso de otra familia/)
    ml.orders[109].status = 'cancelled'
    await hook(sale(109)); await service.idle()
    assert.equal(leer("SELECT stock FROM groups WHERE name='Temporal'")[0].stock, 50)
    await panel('/panel/stock/grupo/borrar', { grupo: '2' })
    // Volver a «Importado» desde la copia automática (sólo esa familia: la copia trae todas las de la cuenta). La copia guarda
    // cuándo se tomó y la ronda vuelve a leer las ventas desde ahí: las del hueco, que llegaron sin familia, se descuentan.
    const copia = JSON.parse(leer("SELECT data FROM backups WHERE reason LIKE 'antes de borrar%Importado%'")[0].data)
    copia.grupos = copia.grupos.filter(g => g.grupo === 'Importado')
    clock += 60000
    // La 120, sin familia y posterior a la copia, no está en su stock: se borra y la ronda la relee si sigue vendida.
    { const d = new DatabaseSync(config.database); d.prepare('UPDATE accounts SET checked_until=?').run(clock)
      d.prepare("INSERT INTO sales(account, order_id, group_id, group_name, units, before, after, at) VALUES('7','120',-2,'Importado',1,5,4,?)").run(clock); d.close() }
    assert.match(decodeURIComponent((await panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify(copia) })).headers.get('location')), /ok=Importadas 1/)
    assert.equal(leer("SELECT 1 FROM sales WHERE order_id='120'").length, 0)
    assert.equal(leer('SELECT checked_until FROM accounts')[0].checked_until, copia.consultado * 1000)
    // La 109 se canceló con la familia borrada: quedó cerrada con el aviso de sumarla a mano, y restaurar no la vuelve a sumar.
    const [v109] = leer("SELECT group_id, returned, before - after AS d FROM sales WHERE order_id='109'")
    assert.deepEqual({ ...v109, d: v109.d > 0 }, { group_id: 2, returned: 1, d: true })
    assert.ok(logs.some(l => l.includes(`venta 109 · cancelada, pero su familia «Importado» ya no existe: sumá ${v109.d} u a mano`)))
    const antesRonda = leer("SELECT stock FROM groups WHERE name='Importado'")[0].stock
    ml.search = [109]; await service.blocks.get('stock').round(); ml.search = []
    assert.equal(leer("SELECT stock FROM groups WHERE name='Importado'")[0].stock, antesRonda)
    // Una devolución que llega sin familia se avisa una vez y queda cerrada.
    { const d = new DatabaseSync(config.database); d.prepare("INSERT INTO sales(account, order_id, group_id, group_name, units, before, after, at, returned) VALUES('7','121',-9,'Vieja',2,5,3,?,2)").run(clock); d.close() }
    ml.claims = { 121: [{ id: 78 }] }; ml.returns = { 78: { subtype: 'return_total', shipments: [{ destination: { name: 'seller_address' }, status: 'delivered' }] } }
    await service.blocks.get('stock').round(); await service.blocks.get('stock').round()
    assert.equal(logs.filter(l => /venta 121 · devolución recibida, pero su familia «Vieja» ya no existe: sumá 2 u a mano/.test(l)).length, 1)
    assert.equal(leer("SELECT returned FROM sales WHERE order_id='121'")[0].returned, 1)
    // Borrar una familia cuyo id ya tiene una venta sin familia del mismo pedido (de otra borrada antes) no se traba.
    await panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify({ grupos: [{ grupo: 'Desechable', packs_disponibles: 1, vinculos: [{ aviso: 'MLA9', factor: 1 }] }] }) })
    await service.idle()
    const k = leer("SELECT id FROM groups WHERE name='Desechable'")[0].id
    { const d = new DatabaseSync(config.database); const ins = d.prepare("INSERT INTO sales(account, order_id, group_id, group_name, units, before, after, at) VALUES('7','130',?,?,1,5,4,?)")
      ins.run(-k, 'Otra', clock); ins.run(k, 'Desechable', clock); d.close() }
    assert.match(decodeURIComponent((await panel('/panel/stock/grupo/borrar', { grupo: String(k) })).headers.get('location')), /ok=Familia «Desechable» borrada/)
    assert.deepEqual(leer("SELECT group_id, group_name FROM sales WHERE order_id='130'").map(r => [r.group_id, r.group_name]), [[-k, 'Desechable']])
    // Una copia anterior a «consultado» trae «exportado»: sólo vuelven las ventas sin familia de antes de esa fecha.
    { const d = new DatabaseSync(config.database); const ins = d.prepare("INSERT INTO sales(account, order_id, group_id, group_name, units, before, after, at) VALUES('7',?,?,'Legado',1,5,4,?)")
      ins.run('131', -77, clock - 86400000); ins.run('132', -78, clock - 3 * 86400000); d.close() }
    await panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify({ exportado: new Date(clock - 2 * 86400000).toISOString(), grupos: [{ grupo: 'Legado', packs_disponibles: 1, vinculos: [{ aviso: 'MLA8', factor: 1 }] }] }) })
    await service.idle()
    const legado = leer("SELECT id FROM groups WHERE name='Legado'")[0].id
    assert.deepEqual(leer("SELECT order_id, group_id FROM sales WHERE group_name='Legado'").map(r => [r.order_id, r.group_id]), [['132', legado]])
    // Aunque la copia tenga días, la ronda relee las ventas desde que se tomó y el stock las descuenta.
    assert.equal(leer('SELECT checked_until FROM accounts')[0].checked_until, clock - 2 * 86400000)
    assert.equal(leer(`SELECT loaded_at FROM groups WHERE id=${legado}`)[0].loaded_at, clock - 2 * 86400000)
    await panel('/panel/stock/grupo/borrar', { grupo: String(legado) })
    // Cada familia lleva un id fijo en las copias: restaurar reenlaza por id aunque se haya renombrado, y otra familia
    // con el mismo nombre no hereda ventas ajenas.
    const fijo = 'a'.repeat(32)
    { const d = new DatabaseSync(config.database); d.prepare("INSERT INTO sales(account, order_id, group_id, group_name, group_uid, units, before, after, at) VALUES('7','140',-79,'Viejo',?,1,5,4,?)").run(fijo, clock - 60000); d.close() }
    const familia = (grupo, extra = {}) => panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify({ consultado: Math.floor(clock / 1000), ...extra,
      grupos: [{ ...extra.grupo, grupo, packs_disponibles: 1, vinculos: [{ aviso: 'MLA8', factor: 1 }] }] }) })
    await familia('Viejo'); await service.idle()
    const viejo = leer("SELECT id, uid FROM groups WHERE name='Viejo'")[0]
    assert.match(viejo.uid, /^[0-9a-f]{32}$/)
    assert.equal(leer("SELECT group_id FROM sales WHERE order_id='140'")[0].group_id, -79)
    await panel('/panel/stock/grupo/borrar', { grupo: String(viejo.id) })
    assert.equal(JSON.parse(leer("SELECT data FROM backups ORDER BY id DESC LIMIT 1")[0].data).grupos.find(g => g.grupo === 'Viejo').id, viejo.uid)
    await familia('Renombrado', { grupo: { id: fijo } }); await service.idle()
    const renombrado = leer("SELECT id FROM groups WHERE name='Renombrado'")[0].id
    assert.deepEqual(leer("SELECT group_id, group_name, group_uid FROM sales WHERE order_id='140'").map(r => [r.group_id, r.group_name, r.group_uid]), [[renombrado, 'Renombrado', fijo]])
    assert.match(await failed(familia('Otro nombre', { grupo: { id: fijo } })), /ya está cargada como «Renombrado»/)
    await panel('/panel/stock/grupo/borrar', { grupo: String(renombrado) })
    // Guardar el mismo número con un problema a la vista vuelve a escribir la familia.
    { const d = new DatabaseSync(config.database); d.prepare("UPDATE groups SET problem='x' WHERE name='Importado'").run(); d.close() }
    assert.match(decodeURIComponent((await panel('/panel/stock/resumen', { cuenta: '7' })).headers.get('location')), /1 familia\(s\) con problema se vuelven a escribir/)
    await service.idle()
    assert.equal(leer("SELECT problem FROM groups WHERE name='Importado'")[0].problem, '')
    // Tras una venta sólo se baja: si ML ya muestra menos (otra venta en camino), no se repone; queda a la vista.
    await service.idle()
    const stockMax = () => leer("SELECT stock FROM groups WHERE name='Max 10 kg'")[0].stock
    const previo = stockMax()
    await panel('/panel/stock/resumen', { cuenta: '7', disp_1: '20' }); await service.idle()
    const s0 = stockMax()
    ml.items.MLA2.available_quantity = 0
    ml.orders[113] = { ...ml.orders[104], id: 113, status: 'paid', date_closed: new Date(clock).toISOString(), shipping: { id: 913 }, order_items: [{ item: { id: 'MLA3' }, quantity: 1 }] }
    await hook(sale(113)); await service.idle()
    assert.equal(stockMax(), s0 - 4)
    assert.equal(ml.items.MLA2.available_quantity, 0)
    assert.match(leer("SELECT problem FROM groups WHERE name='Max 10 kg'")[0].problem, /MLA2: Mercado Libre muestra 0/)
    // La cancelación sí sube.
    ml.orders[113].status = 'cancelled'
    await hook(sale(113)); await service.idle()
    assert.equal(ml.items.MLA2.available_quantity, Math.floor(s0 / 2))
    await panel('/panel/stock/resumen', { cuenta: '7', disp_1: String(previo) }); await service.idle()
    await service.idle()
    // Exportar: el mismo formato que la importación, con stock y aviso por correo.
    const exported = await panel('/panel/stock/exportar?cuenta=7')
    assert.match(exported.headers.get('content-disposition'), /attachment; filename="familias-7-/)
    const backup = await exported.json()
    assert.deepEqual(backup.grupos.map(g => [g.grupo, g.avisar_con]), [['Importado', 5], ['Max 10 kg', 5]])
    assert.ok(backup.grupos[1].vinculos.some(v => v.aviso === 'MLA3' && v.factor === 4))
    // Copias automáticas: quitar un aviso deja una copia descargable con el aviso todavía adentro.
    await panel('/panel/stock/aviso/quitar', { cuenta: '7', aviso: 'MLA5', variante: '' })
    const copies = await (await panel('/panel/stock')).text()
    const copyId = /exportar\?cuenta=7&(?:amp;)?copia=(\d+)">Descargar/.exec(copies)?.[1]
    assert.ok(copyId, 'hay una copia automática')
    const restored = await (await panel(`/panel/stock/exportar?cuenta=7&copia=${copyId}`)).json()
    assert.ok(restored.grupos[0].vinculos.some(v => v.aviso === 'MLA5'))
    await panel('/panel/stock/familia/agregar', [['cuenta', '7'], ['familia', '2'], ['grupo', '2'], ['sel', 'MLA5:'], ['f:MLA5:', '2']])

    // Reinicio: el stock, las ventas y la autorización cifrada siguen.
    await service.close()
    await open()
    const html = await (await panel('/panel/stock')).text()
    assert.match(html, /<td><b>5<\/b>/)
    assert.match(html, /<td>105<\/td>/)
    await hook(sale(105)); await service.idle()
    assert.equal(ml.items.MLA1.available_quantity, 5)
    assert.ok(!logs.join('\n').includes('a1') && !logs.join('\n').includes('secreto'), 'el registro no muestra tokens')
    // Si Mercado Libre revoca la autorización, avisa por correo una sola vez.
    ml.refresh = 'revocado'
    clock += 7 * 3600000
    await service.blocks.get('stock').round(); await service.blocks.get('stock').round()
    assert.equal(mails.filter(([, subject]) => /Reconectá MASTERPET/.test(subject)).length, 1)
    assert.match(await (await panel('/panel/ajustes')).text(), /Reconectá la cuenta/)

    const wrong = () => fetch(base + '/panel', { headers: { Authorization: 'Basic ' + Buffer.from('x:mal').toString('base64') } })
    for (let i = 0; i < 10; i++) assert.equal((await wrong()).status, 401)
    assert.equal((await wrong()).status, 429)
    assert.equal((await panel('/panel')).status, 429)
  } finally {
    await service?.close().catch(() => {})
    ml.server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

// Otro canal (la tienda web) vende del mismo stock: avisa ventas y cancelaciones por pedido y lee el saldo.
test('canal web: venta y cancelación una sola vez, saldo por SKU y Fixy con el token de cada cuenta', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'canal-'))
  const ml = fakeMercadoLibre()
  ml.items.MLA1.seller_custom_field = '1656F-MAX'
  const logs = []
  const probe = createServer()
  const port = await listen(probe)
  await new Promise(ok => probe.close(ok))
  const base = `http://127.0.0.1:${port}`
  const service = await portal({
    database: join(dir, 'stock.db'), publicUrl: base, appId: '555', clientSecret: 'secreto', callbackKey: 'c'.repeat(64),
    panelPassword: 'contraseña-de-prueba', secretKey: 'd'.repeat(64), channelKey: 'f'.repeat(64), channelAccount: '7',
    api: `http://127.0.0.1:${await listen(ml.server)}`, auth: 'https://auth.example.invalid', log: line => logs.push(line), spacing: 0, blocks: localBlocks, restart: () => {},
  })
  const other = new DatabaseSync(join(dir, 'stock.db'))
  await new Promise(ok => service.server.listen(port, '127.0.0.1', ok))
  const authz = 'Basic ' + Buffer.from('x:contraseña-de-prueba').toString('base64')
  const panel = (path, fields) => fetch(base + path, fields ? { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
    headers: { Authorization: authz, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' } } : { headers: { Authorization: authz }, redirect: 'manual' })
  const canal = async (path, payload, key = 'f'.repeat(64)) => {
    const r = await fetch(base + '/canal/stock/' + path, { method: payload ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: payload && JSON.stringify(payload) })
    await service.idle()
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  const fixy = { stock: 50, tokens: [] }
  fixy.server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const { api_token, skus } = JSON.parse(body)
    fixy.tokens.push(api_token)
    // Cada cuenta de Fixy ve sólo sus SKU: con el token de otra cuenta no hay filas.
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok',
      data: api_token === 'token-masterpet' && skus.includes('1656F-MAX') ? [{ articulo_sku: '1656F-MAX', stock_actual: fixy.stock }] : [] }))
  })
  try {
    const go = new URL((await panel('/panel/conectar')).headers.get('location'))
    await panel(`/panel/oauth?code=abc&state=${go.searchParams.get('state')}`)
    await panel('/panel/stock/familia/agregar', [['cuenta', '7'], ['familia', 'nueva'], ['nombre', 'Max'], ['sel', 'MLA1:'], ['f:MLA1:', '1'], ['sel', 'MLA2:'], ['f:MLA2:', '2']])
    await panel('/panel/stock/resumen', { cuenta: '7', disp_1: '20' })
    await service.idle()
    const shown = () => [ml.items.MLA1.available_quantity, ml.items.MLA2.available_quantity]
    assert.deepEqual(shown(), [20, 10])
    other.exec(`
      INSERT INTO accounts(id, name, tokens, checked_until) VALUES('8', 'Otra tienda', X'00', 0);
      INSERT INTO groups(id, account, name, stock, loaded, loaded_at) VALUES(2, '8', 'Otra familia', 99, 99, 1);
      INSERT INTO listings(account, item, group_id, factor, sku) VALUES('8', 'MLA9', 2, 1, '1656F-MAX'), ('8', 'MLA10', 2, 1, 'SKU-OTRA');
    `)
    other.prepare("INSERT INTO sales(account, order_id, group_id, group_name, units, before, after, at) VALUES('8','web:order_01',2,'Otra familia',1,100,99,?)").run(Date.now())

    // Sin la clave del canal no se lee ni se descuenta nada.
    assert.equal((await canal('saldo', null, 'e'.repeat(64))).status, 401)
    assert.deepEqual((await canal('saldo')).body, { saldos: [{ sku: '1656F-MAX', stock: 20 }], pedidos: [] })

    // Venta web: baja el stock de la familia y los avisos; repetirla no descuenta otra vez. Lo que no tiene familia se ignora.
    const venta = { pedido: 'order_01', items: [{ sku: '1656F-MAX', unidades: 4 }, { sku: 'SKU-OTRA', unidades: 1 }] }
    assert.deepEqual(await canal('venta', venta), { status: 200, body: { aplicado: true } })
    assert.deepEqual(shown(), [16, 8])
    assert.deepEqual(await canal('venta', venta), { status: 200, body: { aplicado: false } })
    assert.deepEqual(shown(), [16, 8])
    assert.deepEqual((await canal('saldo')).body, { saldos: [{ sku: '1656F-MAX', stock: 16 }], pedidos: [{ pedido: 'order_01', cancelado: false }] })
    assert.ok(logs.some(l => /venta web:order_01 .* −4 u · stock 20 → 16/.test(l)))
    assert.match(await (await panel('/panel/stock')).text(), /web:order_01/)
    assert.equal((await canal('venta', { pedido: 'x y', items: [] })).status, 400)
    assert.equal((await canal('venta', { pedido: 'order_02', items: [{ sku: '1656F-MAX', unidades: -1 }] })).status, 400)

    // Cancelación antes de despachar: vuelve una sola vez. Una venta repetida después de cancelar no descuenta.
    assert.deepEqual(await canal('cancelacion', { pedido: 'order_01' }), { status: 200, body: { aplicado: true } })
    assert.deepEqual(shown(), [20, 10])
    assert.deepEqual(await canal('cancelacion', { pedido: 'order_01' }), { status: 200, body: { aplicado: false } })
    // El saldo dice qué pedidos ya tiene anotados: la tienda reenvía sólo lo que falta.
    assert.deepEqual((await canal('saldo')).body.pedidos, [{ pedido: 'order_01', cancelado: true }])
    assert.deepEqual(await canal('venta', venta), { status: 200, body: { aplicado: false } })
    assert.deepEqual(shown(), [20, 10])
    assert.equal(other.prepare('SELECT stock FROM groups WHERE id=2').get().stock, 99)
    assert.equal(other.prepare("SELECT returned FROM sales WHERE account='8'").get().returned, 0)
    other.exec("DELETE FROM sales WHERE account='8'; DELETE FROM accounts WHERE id='8'")

    // Fixy con el token de la cuenta (FIXY_API_TOKEN_<cuenta>), no el general: el despacho de una venta web
    // no descuenta otra vez y lo que entra al depósito suma.
    Object.assign(process.env, { FIXY_API_TOKEN: 'token-suplify', FIXY_API_URL: `http://127.0.0.1:${await listen(fixy.server)}` })
    await service.blocks.get('stock').round()
    assert.deepEqual(fixy.tokens, [])
    process.env.FIXY_API_TOKEN_7 = 'token-masterpet'
    await service.blocks.get('stock').round()
    assert.deepEqual(fixy.tokens, ['token-masterpet'])
    await canal('venta', { pedido: 'order_03', items: [{ sku: '1656F-MAX', unidades: 4 }] })
    assert.deepEqual(shown(), [16, 8])
    fixy.stock = 46
    await service.blocks.get('stock').round()
    assert.deepEqual(shown(), [16, 8], 'el despacho no descuenta otra vez')
    fixy.stock = 56
    await service.blocks.get('stock').round()
    assert.deepEqual(shown(), [26, 13])

    // Una venta que llega cuando ya falta mercadería sólo devuelve lo que llegó a descontar.
    await canal('venta', { pedido: 'order_04', items: [{ sku: '1656F-MAX', unidades: 30 }] })
    assert.deepEqual(shown(), [0, 0])
    await canal('cancelacion', { pedido: 'order_04' })
    assert.deepEqual(shown(), [26, 13])

    // Pedido web cancelado cuando el depósito ya lo había preparado: tampoco supera a Fixy.
    await canal('venta', { pedido: 'order_05', items: [{ sku: '1656F-MAX', unidades: 4 }] })
    fixy.stock = 22
    await service.blocks.get('stock').round()
    await canal('cancelacion', { pedido: 'order_05' })
    assert.deepEqual(shown(), [22, 11])
  } finally {
    other.close()
    delete process.env.FIXY_API_TOKEN; delete process.env.FIXY_API_TOKEN_7; delete process.env.FIXY_API_URL
    fixy.server.close()
    await service.close().catch(() => {})
    ml.server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('el correo sigue el diálogo SMTP y separa los puntos', async () => {
  const seen = []
  const smtp = createTcp(sock => {
    sock.setEncoding('utf8')
    let data = false
    sock.write('220 hola\r\n')
    sock.on('data', chunk => {
      for (const line of chunk.split('\r\n').filter(Boolean)) {
        seen.push(line)
        if (data) { if (line === '.') { data = false; sock.write('250 ok\r\n') } continue }
        // Como DonWeb: un saludo sin dominio completo se rechaza con 504.
        if (line.startsWith('EHLO')) sock.write(/^EHLO [\w-]+\.[\w.-]+$/.test(line) ? '250-hola\r\n250 AUTH PLAIN\r\n' : '504 5.5.2 need fully-qualified hostname\r\n')
        else if (line === 'AUTH LOGIN' || line === Buffer.from('u').toString('base64')) sock.write('334 sigue\r\n')
        else if (line === Buffer.from('p').toString('base64')) sock.write('235 ok\r\n')
        else if (line.startsWith('AUTH')) sock.write('504 5.7.4 Unrecognized authentication type\r\n')
        else if (line === Buffer.from('secreta').toString('base64')) sock.write('535 5.7.8 authentication failed\r\n')
        else if (line === 'DATA') { data = true; sock.write('354 dale\r\n') }
        else if (line === 'QUIT') sock.end('221 chau\r\n')
        else sock.write('250 ok\r\n')
      }
    })
  })
  const port = await listen(smtp)
  try {
    await assert.rejects(smtpSend({ host: '127.0.0.1', port, user: 'u', pass: 'p', from: 'a@example.com', helo: 'stock' }, 'b@example.com',
      's', 't', (p, h) => tcpConnect(p, h)), /504 al saludo/)
    // Una contraseña rechazada no aparece en el error (ni en texto ni en base64).
    await assert.rejects(smtpSend({ host: '127.0.0.1', port, user: 'u', pass: 'secreta', from: 'a@example.com', helo: 'ventas.example.com' }, 'b@example.com',
      's', 't', (p, h) => tcpConnect(p, h)), e => /535 a la contraseña/.test(e.message) && !e.message.includes('secreta') && !e.message.includes(Buffer.from('secreta').toString('base64')))
    await smtpSend({ host: '127.0.0.1', port, user: 'u', pass: 'p', from: 'a@example.com', helo: 'ventas.example.com' }, 'b@example.com',
      'Stock bajo', '.punto inicial\nsegunda', (p, h) => tcpConnect(p, h))
    assert.ok(seen.includes('MAIL FROM:<a@example.com>') && seen.includes('RCPT TO:<b@example.com>'))
    assert.ok(seen.includes('..punto inicial'))
    await assert.rejects(smtpSend({ host: '127.0.0.1', port, user: 'u', pass: 'p', from: 'a@example.com' }, 'x\r\nRCPT', 's', 't'))
  } finally { smtp.close() }
})

// Neto de prueba en centavos con los tramos del Mercado Libre falso.
const netOf = (cents, type, bp) => cents - Math.round(fakeFee(cents / 100, type) * 100) - fakeShipping(cents / 100) * 100 - Math.ceil(cents * bp / 10000)
const money = cents => '\\$' + (cents / 100).toLocaleString('es-AR').replace('.', '\\.')

test('precio: el menor de la grilla de $100 que deja al menos lo mismo, con pocas consultas', async () => {
  for (const type of ['gold_special', 'gold_pro']) {
    for (let target = 500000; target < 6000000; target += 77700) {
      let quotes = 0
      const quote = async price => { quotes++; return { price, net: netOf(price, type, 20), rate: 1 - fakePercent[type] - 0.002 } }
      const r = await findPrice(target, quote, 2000000)
      assert.ok(r.net >= target && r.price % STEP === 0)
      assert.ok(r.price === STEP || netOf(r.price - STEP, type, 20) < target, 'con $100 menos no alcanza')
      assert.ok(quotes <= 12, `${quotes} consultas para ${target}`)
      // Contra el barrido de $100 en $100: igual, salvo cuando el envío más caro deja un precio más bajo del otro lado del tramo.
      let brute = STEP
      while (netOf(brute, type, 20) < target) brute += STEP
      if (r.price !== brute) assert.ok(brute < 3300000 && r.price >= 3300000, `${type} ${target}: ${r.price} contra ${brute}`)
    }
  }
})

test('cuotas: campaña vigente del aviso o ninguna', () => {
  const offer = (type, ids) => [{ channel: 'marketplace', available_campaigns: [{ listing_type_id: type, available_campaigns: ids.map(campaign_id => ({ campaign_id })) }] }]
  assert.equal(campaignTag({ listing_type_id: 'gold_special', tags: [] }, offer('gold_special', ['no-campaign', '3x_campaign'])), '')
  assert.equal(campaignTag({ listing_type_id: 'gold_special', tags: ['3x_campaign'] }, offer('gold_special', ['no-campaign', '3x_campaign'])), '3x_campaign')
  assert.throws(() => campaignTag({ listing_type_id: 'gold_special', tags: ['6x_campaign'] }, offer('gold_special', ['no-campaign', '3x_campaign'])), /ya no ofrece/)
  assert.throws(() => campaignTag({ listing_type_id: 'gold_pro', tags: [] }, offer('gold_special', ['no-campaign'])), /cuotas/)
  assert.throws(() => campaignTag({ listing_type_id: 'gold_special', tags: ['supermarket_eligible'] }, offer('gold_special', ['no-campaign'])), /Supermercado/)
})

test('precios dinámicos y etiquetas: calcular, aplicar, automático, promoción, impuestos, envíos y PDF', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'precios-'))
  const ml = fakeMercadoLibre()
  const mlPort = await listen(ml.server)
  const probe = createServer()
  const port = await listen(probe)
  await new Promise(ok => probe.close(ok))
  const base = `http://127.0.0.1:${port}`
  const mails = []
  const service = await portal({
    database: join(dir, 'stock.db'), publicUrl: base, appId: '555', clientSecret: 'secreto', callbackKey: 'c'.repeat(64),
    panelPassword: 'contraseña-de-prueba', secretKey: 'd'.repeat(64), api: `http://127.0.0.1:${mlPort}`, auth: 'https://auth.example.invalid',
    smtp: { host: 'smtp.example.invalid', user: 'u', pass: 'p', from: 'stock@example.com' },
    sendMail: async (_smtp, _to, subject, text) => { mails.push([subject, text]) }, log: () => {}, spacing: 0, blocks: localBlocks, restart: () => {},
  })
  await new Promise(ok => service.server.listen(port, '127.0.0.1', ok))
  const authz = 'Basic ' + Buffer.from('x:contraseña-de-prueba').toString('base64')
  const panel = (path, fields) => fetch(base + path, fields ? {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
    headers: { Authorization: authz, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
  } : { headers: { Authorization: authz }, redirect: 'manual' })
  const where = async response => decodeURIComponent((await response).headers.get('location') ?? '')
  const hook = resource => fetch(`${base}/webhooks/mercadolibre/${'c'.repeat(64)}`, { method: 'POST',
    body: JSON.stringify({ topic: 'items_prices', application_id: 555, user_id: 7, resource }) })
  const cheapest = (target, type) => { let p = STEP; while (netOf(p, type, 20) < target) p += STEP; return p }
  try {
    const go = new URL((await panel('/panel/conectar')).headers.get('location'))
    await panel(`/panel/oauth?code=abc&state=${go.searchParams.get('state')}`)
    await panel('/panel/ajustes', { correo: 'dueno@example.com' }); await panel('/panel/stock/intervalo', { intervalo: 0 })
    // Impuestos de las últimas ventas: 20 de retenciones sobre 10.000 vendidos (dos cargos de la misma venta) = 0,2 %.
    ml.orders[1] = { id: 1 }
    ml.search = [1]
    ml.billing = [{ order_id: 1, payment_info: [{ tax_details: [{ original_amount: 25, refunded_amount: 5 }] }],
      details: [{ sales_info: [{ transaction_amount: 10000 }] }, { sales_info: [{ transaction_amount: 10000 }] }] }]

    const page = await (await panel('/panel/precios')).text()
    assert.match(page, /aria-current="page">Precios</)
    assert.ok(page.includes('<a data-swap href="/panel/precios?cuenta=7" aria-current="page">MASTERPET'))
    assert.match(page, /id="prod-U1"/)
    assert.doesNotMatch(page, /id="prod-U2"/, 'un producto con una sola opción no se iguala')

    // Editor de precios: todos los productos (también los de una sola opción) en una tabla, como el de stock. El switch elige
    // si se escribe el precio que ve el cliente o lo que queda después de los cargos de Mercado Libre (comisión y envío, sin impuestos).
    assert.match(page, /name="nuevo:U2"/)
    assert.match(page, /name="modo" value="ganancia"/)
    const lote = await where(panel('/panel/precios/editor', { cuenta: '7', modo: 'ganancia', 'nuevo:U1': '15.000', 'nuevo:U3': '' }))
    assert.match(lote, /^\/panel\/precios\?lote=/)
    const vista = await (await panel(lote)).text()
    assert.deepEqual(ml.pricePuts, [], 'calcular no escribe')
    let objetivo = STEP; while (netOf(objetivo, 'gold_special', 0) < 1500000) objetivo += STEP
    assert.equal(objetivo, 2100000, '$21.000 deja $15.060; $20.900 no llega')
    assert.match(vista, new RegExp(`<b>${money(objetivo)}</b>`))
    assert.match(vista, /Te queda \(cargos de Mercado Libre\)/)
    assert.match(await where(panel('/panel/precios/editor', { cuenta: '7', modo: 'cliente' })), /error=Escribí al menos un precio/)
    assert.match(await where(panel('/panel/precios/editor/aplicar', { lote: /name="lote" value="([^"]+)"/.exec(vista)[1] })), /ok=2 precio/)
    assert.deepEqual(ml.pricePuts, [['MLA1', objetivo / 100], ['MLA4', cheapest(netOf(objetivo, 'gold_special', 20), 'gold_pro') / 100]])
    // Precio al cliente: la principal queda con el precio escrito, sin redondear.
    const cliente = await (await panel(await where(panel('/panel/precios/editor', { cuenta: '7', modo: 'cliente', 'nuevo:U1': '22.345' })))).text()
    assert.match(cliente, /<b>\$22\.345<\/b>/)
    ml.pricePuts = []
    ml.prices = { MLA1: 18000, MLA4: 22000 }

    // Calcular no escribe nada; la opción en cuotas queda al menor precio que deja lo mismo que la principal.
    const plan = await where(panel('/panel/precios/calcular', { cuenta: '7', producto: 'U1', principal: 'MLA1', precio: '20.000' }))
    assert.match(plan, /^\/panel\/precios\?plan=/)
    const preview = await (await panel(plan)).text()
    assert.deepEqual(ml.pricePuts, [])
    const first = cheapest(netOf(2000000, 'gold_special', 20), 'gold_pro')
    assert.match(preview, new RegExp(`<b>${money(first)}</b>`))
    assert.match(preview, /impuestos \$40/)
    const id = /name="plan" value="([^"]+)"/.exec(preview)[1]
    assert.match(await where(panel('/panel/precios/aplicar', { plan: id })), /ok=2 precio/)
    assert.deepEqual(ml.pricePuts, [['MLA1', 20000], ['MLA4', first / 100]])
    assert.match(await where(panel('/panel/precios/aplicar', { plan: id })), /error=El cálculo venció o ya se aplicó/)
    assert.match(await (await panel('/panel/precios')).text(), /a mano desde la página/)

    // Automático: cambia la principal en Mercado Libre y se iguala la opción; el aviso de la opción no dispara nada.
    assert.match(await where(panel('/panel/precios/regla', { cuenta: '7', producto: 'U1', principal: 'MLA1', automatico: 'on' })), /ok=Automático/)
    ml.prices.MLA1 = 40000
    await hook('/items/MLA1/prices')
    await service.idle()
    assert.deepEqual(ml.pricePuts.slice(2), [['MLA4', cheapest(netOf(4000000, 'gold_special', 20), 'gold_pro') / 100]])
    assert.match(mails.at(-1)[0], /^Precios: /)
    await hook('/items/MLA4/prices')
    await service.idle()
    assert.equal(ml.pricePuts.length, 3)

    // Con promoción o automatización de Mercado Libre la opción queda pendiente, con el motivo.
    ml.promotions.MLA4 = 20000
    const blocked = await (await panel(await where(panel('/panel/precios/calcular', { cuenta: '7', producto: 'U1', principal: 'MLA1', precio: '' })))).text()
    assert.match(blocked, /Queda sin igualar: tiene una promoción/)
    ml.promotions = {}
    ml.automated.MLA1 = true
    assert.match(await where(panel('/panel/precios/calcular', { cuenta: '7', producto: 'U1', principal: 'MLA1', precio: '' })), /^\/panel\/precios\?error=La principal tiene la automatización/)
    ml.automated = {}

    // Impuestos a mano y errores que vuelven a la sección de precios.
    assert.match(await where(panel('/panel/precios/impuestos', { cuenta: '7', porcentaje: '1,5' })), /ok=Impuestos de la cuenta: 1,5 %/)
    assert.match(await (await panel('/panel/precios')).text(), /value="1,5"/)
    assert.match(await where(panel('/panel/precios/calcular', { cuenta: '7', producto: 'U1', principal: 'MLA9', precio: '1' })), /^\/panel\/precios\?error=/)
    assert.match(await where(panel('/panel/precios/calcular', { cuenta: '7', producto: 'U1', principal: 'MLA1', precio: 'mucho' })), /error=Escribí el precio/)

    // Ventas y etiquetas: un carrito (dos ventas, un envío) es una etiqueta; las entregadas no consultan su envío.
    // El neto sin datos de Inicio se estima: precio menos la comisión de cada unidad.
    const paid = (id, shipping, tags = [], item = 'MLA1') => ({ id, status: 'paid', tags, date_created: '2026-11-24T10:00:00-03:00', shipping: { id: shipping },
      total_amount: 20000, order_items: [{ item: { id: item, title: ml.items[item].title }, quantity: 2, sale_fee: 2000 }] })
    Object.assign(ml.orders, { 201: paid(201, 901, ['not_delivered']), 202: paid(202, 901, [], 'MLA4'), 203: paid(203, 903, ['delivered']), 204: paid(204, 904) })
    ml.search = [201, 202, 203, 204]
    ml.substatus = { 904: 'printed' }
    ml.shipments[903] = 'delivered'
    ml.logistic = { ...ml.logistic, 901: 'self_service' }
    ml.due = { ...ml.due, 901: '2026-11-24T23:00:00-03:00' }
    const labelsPage = await (await panel('/panel/etiquetas')).text()
    assert.match(labelsPage, /aria-current="page">Etiquetas</)
    assert.ok(labelsPage.includes('<div id="etiquetas" data-cuenta="7">'))
    const shipmentCalls = () => ml.shipmentCalls ?? 0
    const sold = await (await panel('/panel/etiquetas/ventas?cuenta=7&desde=2026-11-24&hasta=2026-11-24')).json()
    assert.deepEqual(sold.rows.map(r => [r.shipment, r.orders, r.state, r.lines.length, r.price, r.net, r.estimated]), [
      ['901', ['201', '202'], 'imprimir', 2, 40000, 32000, true], ['903', ['203'], 'entregada', 1, 20000, 16000, true], ['904', ['204'], 'entregar', 1, 20000, 16000, true]])
    assert.equal(sold.rows[0].lines[0].thumb, 'https://foto.example/1.jpg')
    assert.equal(sold.rows[0].logistic, 'self_service')
    assert.equal(sold.rows[0].date, '2026-11-24T10:00:00-03:00', 'la hora de la venta, que se muestra en cada una')
    assert.ok([12, 13].includes(sold.cutoff), 'el corte Flex del día, según la suscripción de la cuenta')
    assert.deepEqual(sold.dropoff, new Date(sold.today + 'T12:00:00Z').getUTCDay() ? { cutoff: '11:00', until: '16:00' } : { cutoff: null, until: null }, 'el corte y el límite de drop-off de hoy')
    assert.deepEqual(sold.rows.map(r => r.until), ['2026-11-24T23:00:00-03:00', null, null], 'hasta cuándo se entrega cada una')
    assert.equal(sold.printer, 'termica', 'la impresora térmica elegida en Mercado Libre')
    const before = shipmentCalls()
    await panel('/panel/etiquetas/ventas?cuenta=7&desde=2026-11-24&hasta=2026-11-24')
    assert.equal(shipmentCalls(), before, 'los envíos se guardan un minuto: una segunda lectura no los vuelve a pedir')
    assert.match(await (await panel('/panel/etiquetas/ventas?cuenta=7&desde=2026-10-01&hasta=2026-11-24')).text(), /hasta 31 días/)
    assert.match(await (await panel('/panel/etiquetas/ventas?cuenta=7&desde=ayer&hasta=hoy')).text(), /rango de fechas válido/)
    assert.equal((await panel('/panel/etiquetas/ventas?cuenta=8')).status, 404)
    // Flex sin sábados: el resto de la configuración queda igual.
    const flex = await (await panel('/panel/etiquetas/flex/sin-sabados', { cuenta: '7' })).json()
    assert.deepEqual(flex, { antes: [{ cutoff: 12 }], ahora: { week: [{ cutoff: 13 }], sunday: [{ cutoff: 12 }] } })
    assert.equal(ml.flex.delivery_window, 'same_day')
    // Pendientes: todo lo que falta despachar, sin importar qué día se vendió; lo que ya salió no aparece.
    Object.assign(ml.orders, { 205: { ...paid(205, 905), date_created: '2026-11-20T23:30:00-03:00' }, 206: paid(206, 906), 207: paid(207, 907) })
    ml.search = [201, 202, 203, 204, 205, 206, 207]
    ml.shipments[906] = 'shipped'
    ml.substatus[907] = 'dropped_off'
    const states = async query => (await (await panel('/panel/etiquetas/ventas?cuenta=7&' + query)).json()).rows.map(r => [r.shipment, r.state])
    assert.ok(!(await states('desde=2026-11-24&hasta=2026-11-24')).some(([id]) => id === '905'), 'por día, la venta de otra noche no está')
    assert.deepEqual(await states('pendientes=1'), [['901', 'imprimir'], ['904', 'entregar'], ['905', 'imprimir']])
    // Stock dinámico muestra las mismas etiquetas, en versión resumida.
    assert.match(await (await panel('/panel/stock?cuenta=7')).text(), /<div id="etiquetas" data-cuenta="7" data-resumen>/)
    // Archivos del navegador: comprimidos, con su tipo, y nada fuera de la carpeta.
    const script = await fetch(base + '/panel/etiquetas/archivos/app.js', { headers: { Authorization: authz, 'Accept-Encoding': 'gzip' } })
    assert.equal(script.status, 200)
    assert.match(script.headers.get('content-type'), /javascript/)
    assert.equal((await panel('/panel/etiquetas/archivos/lib/pdf.worker.mjs')).status, 200)
    assert.equal((await panel('/panel/etiquetas/archivos/..%2Fstock.mjs')).status, 404)
    assert.equal((await panel('/panel/etiquetas/archivos/lib/standard_fonts/FoxitSerif.pfb')).status, 200)
    // El PDF oficial: sólo por POST desde la página, sólo envíos listos, todos en un pedido.
    const labelPdf = await panel('/panel/etiquetas/pdf', [['cuenta', '7'], ['envio', '901'], ['envio', '904']])
    assert.equal(labelPdf.status, 200)
    assert.match(labelPdf.headers.get('content-type'), /application\/pdf/)
    assert.equal(Buffer.from(await labelPdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-')
    assert.deepEqual(ml.labelCalls, ['901,904'])
    assert.equal((await fetch(base + '/panel/etiquetas/pdf', { method: 'POST', headers: { Authorization: authz }, body: 'cuenta=7&envio=901' })).status, 403)
    const stale = await panel('/panel/etiquetas/pdf', [['cuenta', '7'], ['envio', '903']])
    assert.equal(stale.status, 400)
    assert.match(await stale.text(), /ya no está listo para imprimir/)
    assert.equal((await panel('/panel/etiquetas/pdf', [['cuenta', '7']])).status, 400)
    assert.deepEqual(ml.labelCalls, ['901,904'], 'un envío que no está listo no pide etiquetas')
    // Zebra: el ZPL de Mercado Libre se descarga tal cual.
    const zpl = await panel('/panel/etiquetas/pdf', [['cuenta', '7'], ['formato', 'zpl'], ['envio', '901']])
    assert.equal(zpl.status, 200)
    assert.match(zpl.headers.get('content-disposition'), /attachment; filename="etiquetas\.zpl"/)
    assert.match(await zpl.text(), /^\^XA/)
    assert.deepEqual(ml.labelCalls, ['901,904', 'zpl:901'])

    // Orden de las secciones: Stock, Precios y Etiquetas de entrada; se cambia, se guarda y la dirección sola abre la primera.
    const navOrder = async () => [...(await (await panel('/panel/precios')).text()).matchAll(/data-seccion="(\w+)"/g)].map(m => m[1])
    assert.deepEqual(await navOrder(), ['stock', 'precios', 'etiquetas'])
    assert.equal((await fetch(base + '/', { redirect: 'manual' })).headers.get('location'), '/panel/stock')
    assert.equal((await panel('/panel/secciones', { orden: 'etiquetas,stock,precios' })).status, 204)
    assert.deepEqual(await navOrder(), ['etiquetas', 'stock', 'precios'])
    assert.equal((await fetch(base + '/', { redirect: 'manual' })).headers.get('location'), '/panel/etiquetas')
    assert.equal((await panel('/panel/secciones', { orden: 'stock,stock,precios' })).status, 400)
    assert.equal((await fetch(base + '/panel/secciones', { method: 'POST', headers: { Authorization: authz }, body: 'orden=stock,precios,etiquetas' })).status, 403)
  } finally {
    await service.close().catch(() => {})
    ml.server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('etiquetas: en la hoja A4 van derechas o de costado, como salgan más grandes', async () => {
  const { layout, A4 } = await import('./bloques/etiquetas/archivos/layout.mjs')
  assert.ok(A4.height > A4.width, 'papel vertical')
  const mm = 72 / 25.4
  const etiquetas = (n, w, h) => Array.from({ length: n }, () => ({ width: w * mm, height: h * mm }))
  const giradas = (n, w, h) => layout(etiquetas(n, w, h), n).pages.flat().filter(p => p.turn).length
  assert.equal(giradas(4, 94, 190), 0)
  assert.equal(giradas(3, 94, 190), 3)
  assert.equal(giradas(2, 150, 100), 0)
  for (const [w, h] of [[100, 150], [97, 146], [94, 190], [150, 100], [100, 100], [60, 200]]) for (let n = 1; n <= 20; n++) {
    const labels = etiquetas(n, w, h), { pages, minScale } = layout(labels, n)
    for (const p of pages.flat()) assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.width <= A4.width + .01 && p.y + p.height <= A4.height + .01, 'entra en la hoja')
    // Ninguna otra grilla las deja más grandes.
    for (let columns = 1; columns <= n; columns++) assert.ok(minScale > layout(labels, n, { columns }).minScale - 1e-6, `${w}×${h}, ${n} por hoja, ${columns} columnas`)
  }
})

test('bloques desde GitHub: versión fija, sólo de la cuenta dueña, copia guardada si GitHub no responde', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bloques-'))
  const files = {
    'bloques/prueba/bloque.mjs': "export default ctx => ({ id: 'prueba', title: 'Bloque de prueba', page: () => '<h1>Prueba</h1><p>hola</p>', route: ({ path }) => path === '/panel/prueba/dato' ? { body: 'dato' } : null })",
    'bloques/prueba/archivos/nota.txt': 'hola', 'README.md': 'repo', '.github/ci.yml': 'no se baja',
  }
  let down = false
  const calls = []
  const gh = createServer((req, res) => {
    calls.push(req.url)
    const json = v => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(v))
    if (down) return res.writeHead(503).end()
    if (req.url === '/repos/reyalejandro/bloque-prueba/git/trees/v1.0.0?recursive=1') return json({ tree: Object.entries(files).map(([path, c]) => ({ path, type: 'blob', size: c.length })) })
    if (req.url === '/repos/reyalejandro/bloque-prueba/tags?per_page=30') return json([{ name: 'v1.1.0' }, { name: 'v1.0.0' }])
    const raw = req.url.startsWith('/raw/reyalejandro/bloque-prueba/v1.0.0/') && decodeURIComponent(req.url.slice('/raw/reyalejandro/bloque-prueba/v1.0.0/'.length))
    if (raw && files[raw]) return res.writeHead(200).end(files[raw])
    res.writeHead(404).end()
  })
  const ghPort = await listen(gh)
  let base, restarts = 0
  const config = {
    database: join(dir, 'portal.db'), publicUrl: 'http://127.0.0.1:1', appId: '555', clientSecret: 'secreto', callbackKey: 'c'.repeat(64),
    panelPassword: 'contraseña-de-prueba', secretKey: 'd'.repeat(64), api: 'http://127.0.0.1:1', log: () => {}, spacing: 0,
    github: { api: `http://127.0.0.1:${ghPort}`, raw: `http://127.0.0.1:${ghPort}/raw` },
    blocks: [{ repo: 'reyalejandro/bloque-prueba', ref: 'v1.0.0', path: 'bloques/prueba' }, { repo: 'otra-cuenta/bloque', ref: 'v1.0.0', path: '' }], restart: () => { restarts++ },
  }
  const authz = 'Basic ' + Buffer.from('x:contraseña-de-prueba').toString('base64')
  const panel = (path, fields) => fetch(base + path, fields ? {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
    headers: { Authorization: authz, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
  } : { headers: { Authorization: authz }, redirect: 'manual' })
  const where = async response => decodeURIComponent((await response).headers.get('location') ?? '')
  let service
  // Cada apertura en un puerto nuevo: el cliente de pruebas conserva conexiones al puerto anterior.
  const open = async () => {
    const probe = createServer()
    const port = await listen(probe)
    await new Promise(ok => probe.close(ok))
    base = config.publicUrl = `http://127.0.0.1:${port}`
    service = await portal(config)
    await new Promise(ok => service.server.listen(port, '127.0.0.1', ok))
  }
  try {
    await open()
    assert.deepEqual([...service.blocks.keys()], ['prueba'])
    assert.match(service.problems.join(), /otra-cuenta\/bloque@v1.0.0: Sólo se aceptan bloques de la cuenta reyalejandro/)
    const pageHtml = await (await panel('/panel/prueba')).text()
    assert.match(pageHtml, /aria-current="page">Bloque de prueba/)
    assert.match(pageHtml, /<p>hola<\/p>/)
    assert.equal(await (await panel('/panel/prueba/dato')).text(), 'dato')
    assert.equal((await fetch(base + '/', { redirect: 'manual' })).headers.get('location'), '/panel/prueba')
    const saved = join(dir, 'bloques', 'reyalejandro__bloque-prueba@v1.0.0')
    const { existsSync } = await import('node:fs')
    assert.ok(existsSync(join(saved, 'bloques', 'prueba', 'archivos', 'nota.txt')))
    assert.ok(!existsSync(join(saved, '.github')), 'los archivos ocultos no se bajan')
    await service.close()

    // GitHub caído: el bloque sale de la copia guardada, sin volver a pedirlo.
    down = true
    const before = calls.length
    await open()
    assert.deepEqual([...service.blocks.keys()], ['prueba'])
    assert.equal(calls.length, before)
    down = false

    // Ajustes: versiones del repo, cambiar de versión, reiniciar para aplicar; sólo repos de la cuenta dueña.
    const settings = await (await panel('/panel/ajustes?versiones=reyalejandro/bloque-prueba')).text()
    assert.match(settings, /<option>v1\.1\.0<\/option>/)
    assert.match(await where(panel('/panel/bloques/agregar', { repo: 'otra-cuenta/x', version: 'v1' })), /error=Escribí el repo como reyalejandro\/nombre/)
    assert.match(await where(panel('/panel/bloques/agregar', { repo: 'reyalejandro/bloque-prueba', version: 'v1.1.0' })), /ok=reyalejandro\/bloque-prueba pasa a v1.1.0/)
    assert.match(await where(panel('/panel/bloques/agregar', { repo: 'reyalejandro/otro', version: 'v1' })), /error=Ese repo no tiene bloques/)
    assert.match(await where(panel('/panel/bloques/agregar', { repo: 'reyalejandro/otro', version: 'v1', carpeta: '../x' })), /error=Carpeta inválida/)
    assert.match(await (await panel('/panel/ajustes')).text(), /Hay cambios sin aplicar/)
    assert.match(await where(panel('/panel/bloques/reiniciar', {})), /ok=Reiniciando/)
    await new Promise(ok => setTimeout(ok, 400))
    assert.equal(restarts, 1)
    await service.close()

    // La versión nueva no existe en GitHub: el portal arranca igual y avisa en Ajustes.
    await open()
    assert.equal(service.blocks.size, 0)
    assert.match(await (await panel('/panel/ajustes')).text(), /bloque-prueba@v1\.1\.0\/bloques\/prueba: GitHub respondió HTTP 404/)
    assert.equal((await fetch(base + '/', { redirect: 'manual' })).headers.get('location'), '/panel/ajustes')
    assert.match(await where(panel('/panel/bloques/quitar', { origen: 'reyalejandro/bloque-prueba:bloques/prueba' })), /ok=Bloque quitado/)
    assert.doesNotMatch(await (await panel('/panel/ajustes')).text(), /reyalejandro\/bloque-prueba<\/a>/)
  } finally {
    await service?.close().catch(() => {})
    gh.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('inicio: envíos Flex con Fixy y drop-off, lo que deja Mercado Libre y la ganancia real', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'inicio-'))
  const ml = fakeMercadoLibre()
  const mlPort = await listen(ml.server)
  const probe = createServer()
  const port = await listen(probe)
  await new Promise(ok => probe.close(ok))
  const base = `http://127.0.0.1:${port}`
  const blocks = ['inicio', 'stock'].map(name => ({ dir: fileURLToPath(new URL(`./bloques/${name}/`, import.meta.url)) }))
  const service = await portal({
    database: join(dir, 'portal.db'), publicUrl: base, appId: '555', clientSecret: 'secreto', callbackKey: 'c'.repeat(64),
    panelPassword: 'contraseña-de-prueba', secretKey: 'd'.repeat(64), api: `http://127.0.0.1:${mlPort}`, auth: 'https://auth.example.invalid',
    log: () => {}, spacing: 0, blocks, restart: () => {}, now: () => Date.parse('2026-11-23T15:00:00Z'),
  })
  await new Promise(ok => service.server.listen(port, '127.0.0.1', ok))
  const authz = 'Basic ' + Buffer.from('x:contraseña-de-prueba').toString('base64')
  const panel = (path, fields) => fetch(base + path, fields ? {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
    headers: { Authorization: authz, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
  } : { headers: { Authorization: authz }, redirect: 'manual' })
  const inicio = service.blocks.get('inicio')
  try {
    const go = new URL((await panel('/panel/conectar')).headers.get('location'))
    await panel(`/panel/oauth?code=abc&state=${go.searchParams.get('state')}`)
    // Una familia: MLA1 ×1 y MLA2 ×2 (cada MLA2 son dos unidades).
    await panel('/panel/stock/importar', { cuenta: '7', datos: JSON.stringify({ grupos: [{ grupo: 'Max', packs_disponibles: 50, vinculos: [{ aviso: 'MLA1', factor: 1 }, { aviso: 'MLA2', factor: 2 }] }] }) })
    const order = (id, total, ship, item, qty) => ({ id, status: 'paid', seller: { id: 7 }, tags: [], date_created: '2026-11-20T12:00:00-03:00', date_closed: '2026-11-20T12:00:00-03:00',
      total_amount: total, shipping: { id: ship }, order_items: [{ item: { id: item, title: 'Producto ' + item }, quantity: qty, unit_price: total / qty }] })
    // Flex en Lanús ($79.156, desde el umbral), drop-off ($15.831,20) y Flex en una localidad que no está en la tabla ($20.000).
    Object.assign(ml.orders, { 501: order(501, 79156, 951, 'MLA1', 5), 502: order(502, 15831.2, 952, 'MLA2', 1), 503: order(503, 20000, 953, 'MLA77', 1) })
    // Compradores: el 9 compró dos veces (501 y, tres días después, 502); el 8, una vez; la 504 del 9 se canceló y no cuenta.
    Object.assign(ml.orders[501], { buyer: { id: 9, nickname: 'COMPRA9' }, pack_id: null })
    Object.assign(ml.orders[502], { buyer: { id: 9, nickname: 'COMPRA9' }, date_created: '2026-11-23T09:00:00-03:00' })
    Object.assign(ml.orders[503], { buyer: { id: 8, nickname: 'COMPRA8' } })
    ml.orders[504] = { ...order(504, 1000, 954, 'MLA1', 1), status: 'cancelled', buyer: { id: 9, nickname: 'COMPRA9' }, date_created: '2026-11-25T09:00:00-03:00' }
    ml.receiver = { 952: 'Ana Pérez' }
    ml.search = [501, 502, 503, 504]
    ml.logistic = { 951: 'self_service', 952: 'xd_drop_off', 953: 'self_service' }
    ml.city = { 951: 'Lanús', 953: 'Villa Desconocida' }
    ml.costs = { 951: { gross_amount: 4990, senders: [{ user_id: 7, cost: 0, compensation: 0 }] }, 952: { gross_amount: 7490, senders: [{ user_id: 7, cost: 2500, compensation: 0 }] },
      953: { gross_amount: 3000, senders: [{ user_id: 7, cost: 0, compensation: 0 }] } }
    const charge = (sub, amount) => ({ charge_info: { detail_sub_type: sub, detail_amount: amount, transaction_detail: sub === 'CVFV' ? 'Cargo por vender' : 'Costo por unidad vendida' }, discount_info: { discount_amount: 0 } })
    ml.billing = [{ order_id: 501, details: [charge('CVFV', 12924.95), charge('CVFF', 13700)], payment_info: [{ tax_details: [{ original_amount: 79.16, refunded_amount: 0 }] }] },
      { order_id: 502, details: [charge('CVFV', 2612.15), charge('CVFF', 2740)] }]
    // Cargos de la cuenta en la facturación: publicidad $10.000, su anulación $2.000 y un cargo de una venta (ya contado en su orden).
    const detail = (id, sub, amount, sale) => ({ charge_info: { detail_id: id, detail_sub_type: sub, detail_amount: amount, creation_date_time: '2026-11-15T10:00:00',
      transaction_detail: sub }, sales_info: sale ? [{ order_id: sale }] : [], shipping_info: {} })
    ml.periods = [{ key: '2026-11-01' }]
    ml.accountDetails = [detail(1, 'PADS', 10000), detail(2, 'BPAD', 2000), detail(3, 'CVFV', 12924.95, 501),
      { ...detail(4, 'CESM', 15999), charge_info: { ...detail(4, 'CESM', 15999).charge_info, transaction_detail: 'Cargo por mantenimiento de Mi página' } },
      { ...detail(5, 'BESM', 15999), charge_info: { ...detail(5, 'BESM', 15999).charge_info, transaction_detail: 'Anulación del cargo por mantenimiento de Mi página' } }]
    await inicio.sync()

    // Costos: $3.600 por unidad de la familia, embalaje $1.815 por venta y monotributo $30.400 por mes.
    await panel('/panel/inicio/costos', { cuenta: '7', familia_1: '3600', nombre_1: 'Embalaje', monto_1: '1.815', cada_1: 'venta', activo_1: 'on',
      nombre_2: 'Monotributo', monto_2: '30.400', cada_2: 'mes', activo_2: 'on', nombre_3: 'Luz', monto_3: '', cada_3: 'mes', activo_3: 'on',
      nombre_4: '', monto_4: '', cada_4: 'mes', nombre_5: 'Ingresos Brutos', monto_5: '0', cada_5: 'porcentaje', activo_5: 'on' })
    const november = inicio.period(new URLSearchParams({ periodo: 'rango', desde: '2026-11-01', hasta: '2026-11-30' }))
    let e = inicio.economics('7', november.from, november.to)
    assert.equal(e.revenue, 11498720)
    // Lo que deja Mercado Libre: comisiones, cargos fijos, retenciones, envío drop-off y el 10 % del envío Flex desde el umbral (estimado).
    assert.equal(e.pocket, 11498720 - 1553710 - 1644000 - 7916 - (250000 - 49900) - 800000)
    assert.deepEqual(e.cuenta.map(c => [c.name, c.value]), [['Publicidad Product Ads', 800000], ['Mantenimiento de Mi página', 0]], 'la anulación resta en el mismo renglón y el cargo de una venta no se cuenta dos veces')
    assert.equal(e.fixyTotal, 825000, 'Lanús es GBA 1')
    assert.equal(e.cogs, 5 * 360000 + 2 * 360000)
    assert.equal(e.real, e.pocket - 825000 - 2520000 - 3 * 181500 - 3000000)
    assert.deepEqual([e.missingCost, e.missingZones.size, e.pending], [1, 1, 1])
    assert.equal(e.sales.find(s => s.order_id === '503').ship, 0, 'sin zona no se cuenta un costo a medias')

    const q = new URLSearchParams({ cuenta: '7', periodo: 'rango', desde: '2026-11-01', hasta: '2026-11-30' })
    const resumen = await (await panel('/panel/inicio?' + q)).text()
    // Volvieron a comprar: con todas las ventas guardadas (no sólo las del período), por comprador y por compra.
    const vuelven = inicio.returning('7')
    assert.deepEqual([vuelven.buyers, vuelven.groups.map(([n, list]) => [n, list.map(b => [b.name, b.buys.length, b.gaps])])], [2, [[2, [['Ana Pérez', 2, [3]]]]]])
    assert.match(resumen, /Volvieron a comprarte/)
    // Consulta directa a Mercado Libre: la respuesta tal cual; nada fuera de la lista (las etiquetas se marcan impresas al leerlas).
    const consulta = (ruta, cuenta = '7') => panel('/panel/inicio/consulta?' + new URLSearchParams({ cuenta, ruta }))
    assert.deepEqual(await (await consulta('/users/7')).json(), { id: 7, seller_reputation: { level_id: '5_green' } })
    assert.equal((await (await consulta('/orders/search?seller=7&order.status=cancelled')).json()).paging.total, 4)
    for (const ruta of ['', '/advertising/../oauth/token', '/shipment_labels?shipment_ids=1', '@otro.example/users/7', '//otro.example/users/7', '/users/7/../../oauth/token', '/oauth/token', '/orders/1/../../users/me'])
      assert.equal((await consulta(ruta)).status, 400, ruta)
    assert.equal((await fetch(base + '/panel/inicio/consulta?cuenta=7&ruta=/users/7')).status, 401)
    assert.match(resumen, /1 de 2 compradores/)
    assert.match(resumen, /Ana Pérez[\s\S]*3 días/)
    // Filtro propio: sólo cuentan las compras dentro del lapso (la semana del 16/11 tiene una sola de Ana).
    const vista = async extra => (await panel('/panel/inicio?' + q + '&' + new URLSearchParams(extra))).text()
    assert.match(await vista({ vuelven: 'mes', v_mes: '2026-11' }), /1 de 2 compradores te compraron más de una vez en noviembre de 2026/)
    assert.match(await vista({ vuelven: 'semana', v_semana: '2026-W47' }), /0 de 2 compradores te compraron más de una vez en la semana del 16\/11\/26/)
    assert.match(await vista({ vuelven: 'rango', v_desde: '2026-11-21', v_hasta: '2026-11-30' }), /0 de 1 compradores/)
    assert.match(await vista({ vuelven: 'anio', v_anio: '2025' }), /No hay compras en 2025/)
    // Las flechas llevan al período de al lado, incluso en el cambio de año; «Todas las compras» no tiene.
    const vecinos = async extra => { const [, a, b] = (await vista(extra)).match(/id="vuelven"[\s\S]*/)[0].split('<ul')[0].match(/ini-mover[^>]*>([\s\S]*?)<b>[\s\S]*?<\/b>([\s\S]*?)<\/div>/) ?? []
      return [a, b].map(x => Object.fromEntries([...new URL(x?.match(/href="([^"]+)"/)?.[1].replaceAll('&#38;', '&') ?? '', 'http://x').searchParams].filter(([k]) => k.startsWith('v_')))) }
    assert.deepEqual((await vecinos({ vuelven: 'semana', v_semana: '2026-W47' }))[1], { v_semana: '2026-W48' })
    assert.deepEqual((await vecinos({ vuelven: 'mes', v_mes: '2026-10' }))[1], { v_mes: '2026-11' })
    assert.deepEqual((await vecinos({ vuelven: 'anio', v_anio: '2025' }))[1], { v_anio: '2026' })
    assert.deepEqual((await vecinos({ vuelven: 'rango', v_desde: '2026-11-11', v_hasta: '2026-11-20' }))[1], { v_desde: '2026-11-21', v_hasta: '2026-11-30' })
    assert.deepEqual((await vecinos({ vuelven: 'semana', v_semana: '2025-W52' }))[1], { v_semana: '2026-W01' })
    assert.deepEqual(await vecinos({}), [{}, {}])
    // Un carrito es un envío: su costo se cuenta una vez, aunque cada venta lo traiga entero.
    { const d = new DatabaseSync(join(dir, 'portal.db'))
      for (const id of ['c1', 'c2']) d.prepare(`INSERT INTO ventas_economia(account, order_id, at, status, total, units, items, shipment, logistic, ship_list, ship_seller, complete, checked)
        VALUES('7', ?, ?, 'paid', 1000000, 1, '[]', '999', 'xd_drop_off', 600000, 600000, 1, 0)`).run(id, Date.parse('2026-01-10T12:00:00-03:00'))
      const c = inicio.economics('7', Date.parse('2026-01-10T00:00:00-03:00'), Date.parse('2026-01-11T00:00:00-03:00'))
      assert.deepEqual([c.shipML, c.pocket, c.sales.filter(s => !s.shared).length], [600000, 1400000, 1])
      d.exec("DELETE FROM ventas_economia WHERE shipment='999'"); d.close() }
    // Una dirección que no se puede leer responde 400 y el panel sigue en pie.
    assert.match(await new Promise((ok, no) => { const { hostname, port } = new URL(base), k = tcpConnect(+port, hostname, () => k.end('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); k.on('data', x => ok(String(x))); k.on('error', no) }), /^HTTP\/1.1 400/)
    const csv = await panel('/panel/inicio/compradores.csv?cuenta=7&vuelven=mes&v_mes=2026-11')
    assert.match(csv.headers.get('content-type'), /text\/csv/)
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="compradores-7-/)
    const filas = (await csv.text()).replace(/^﻿/, '').trim().split('\r\n')
    assert.equal(filas.length, 3)
    assert.equal(filas[1], '9;COMPRA9;Ana Pérez;2;20/11/2026;23/11/2026;3;3;3;20/11/2026 | 23/11/2026;94987,20;501 | 502')
    assert.match(filas[2], /^8;COMPRA8;COMPRA8;1;20\/11\/2026;/)
    assert.match(resumen, /aria-current="page">Inicio/)
    assert.match(resumen, /Ganancia real/)
    assert.match(resumen, /1 venta\(s\) sin costo de mercadería/)
    const envios = await (await panel('/panel/inicio?' + q + '&ver=envios')).text()
    assert.match(envios, /Gastado en envíos<\/span><b>\$10\.251<\/b>/, '7.751 Flex (8.250 − 499) + 2.500 drop-off')
    assert.match(envios, /Fixy \$8\.250 − Mercado Libre \$499 \(estimado\)/)
    const soloDrop = await (await panel('/panel/inicio?' + q + '&ver=envios&log=dropoff')).text()
    assert.match(soloDrop, /Gastado en envíos<\/span><b>\$2\.500<\/b>/)
    const bolsillo = await (await panel('/panel/inicio?' + q + '&ver=ganancia&modo=bolsillo')).text()
    assert.match(bolsillo, /conic-gradient/)
    assert.match(bolsillo, /Te queda/)
    const costos = await (await panel('/panel/inicio?cuenta=7&ver=costos')).text()
    assert.match(costos, /Villa Desconocida/)
    assert.doesNotMatch(costos, /name="nombre_4"/, 'un gasto sin nombre se borra')

    // Paquetes: el costo de cada uno, contado el día que sale. 501 se vendió el viernes 20 a la noche y salió el lunes 23; 505 va en el
    // mismo paquete; 502 (del 23) todavía no salió y vence el 24 (feriado mediante, lo dice Mercado Libre); 503 no tiene costo cargado.
    Object.assign(ml.orders, { 505: { ...order(505, 3000, 951, 'MLA1', 1), buyer: { id: 9, nickname: 'COMPRA9' } } })
    ml.search = [501, 502, 503, 504, 505]
    ml.sent = { 951: { status_history: { date_shipped: '2026-11-23T10:00:00-04:00' } },
      953: { status_history: { date_shipped: '2026-11-23T23:58:00-04:00' }, substatus_history: [{ substatus: 'dropped_off', date: '2026-11-21T10:00:00-04:00' }] } }
    ml.due = { 952: '2026-11-24T16:00:00-03:00' }
    await inicio.sync()
    const paquetes = async extra => (await (await panel('/panel/inicio?' + new URLSearchParams({ cuenta: '7', ver: 'paquetes', ...extra }))).text())
      .match(/<details class="ini-vuelven"[\s\S]*?<\/details>/g)?.map(x => x.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) ?? []
    const dias = await paquetes({ periodo: '30' })
    assert.equal(dias.length, 3)
    assert.match(dias[0], /^martes 24\/11 · 1 paquete · 2 productos · \$7\.200 .*todavía no salió 2 × \$3\.600/)
    assert.match(dias[1], /^lunes 23\/11 · 1 paquete · 6 productos · \$21\.600 .*1 × \$3\.600 5 × \$3\.600/)
    assert.match(dias[2], /^sábado 21\/11 · 1 paquete · \d+ productos? · sin costo /)
    // Un día, una semana o un mes, y las flechas. Hoy es lunes 23/11.
    const nombres = async extra => (await paquetes(extra)).map(x => x.split(' · ')[0])
    assert.deepEqual(await nombres({ periodo: 'hoy' }), ['lunes 23/11'], 'hoy: sólo lo que sale hoy, aunque se haya vendido antes')
    assert.deepEqual(await nombres({ periodo: 'dia', mover: '1' }), ['martes 24/11'], 'mañana')
    assert.deepEqual(await nombres({ periodo: 'dia', mover: '-2' }), ['sábado 21/11'])
    assert.deepEqual(await nombres({ periodo: 'semana' }), ['martes 24/11', 'lunes 23/11'])
    assert.deepEqual(await nombres({ periodo: 'semana', mover: '-1' }), ['sábado 21/11'])
    assert.equal((await nombres({ periodo: 'mes' })).length, 3)
    assert.deepEqual(await nombres({ periodo: 'anterior' }), [])
    const lapso = extra => { const p = inicio.period(new URLSearchParams(extra)); return [p.from, p.end].map(ms => new Date(ms - 3 * 3600000).toISOString().slice(0, 10)).concat(p.label) }
    assert.deepEqual(lapso({ periodo: 'mes', mover: '-11' }), ['2025-12-01', '2026-01-01', 'diciembre de 2025'])
    assert.deepEqual(lapso({ periodo: '7', mover: '-1' }), ['2026-11-10', '2026-11-17', 'del 10/11 al 16/11'])
    assert.deepEqual(lapso({ periodo: 'rango', desde: '2026-11-01', hasta: '2026-11-10', mover: '-1' }), ['2026-10-22', '2026-11-01', 'del 22/10 al 31/10'])
    const flechas = await (await panel('/panel/inicio?cuenta=7&ver=paquetes&periodo=semana')).text()
    assert.match(flechas, /mover=-1" aria-label="Anterior">‹<\/a><b>semana del 23\/11 al 29\/11<\/b><a[^>]*mover=1" aria-label="Siguiente"/)
    assert.equal((await paquetes({ periodo: 'rango', desde: '2026-11-21', hasta: '2026-11-23' })).length, 2, 'un rango trae todos sus días')
    assert.equal((await paquetes({ periodo: 'rango', desde: '2026-11-23', hasta: '2026-11-21' })).length, 2, 'al revés, se ordena')
    assert.equal((await paquetes({ periodo: 'rango', desde: '', hasta: '2026-11-21' })).length, 1, 'con una sola fecha, ese día')
    // Costo por paño: la familia que dice cuántos paños trae se calcula sola, y cambiar el monto la actualiza. Vacío: vuelve al costo fijo.
    const costoFamilia = async () => /name="familia_1"[^>]*value="([^"]*)"|name="panos_1"[\s\S]*?<b>\$([^<]*)/.exec(await (await panel('/panel/inicio?cuenta=7&ver=costos')).text()).slice(1).join('')
    const gastos = { cuenta: '7', nombre_1: 'Embalaje', monto_1: '1.815', cada_1: 'venta', activo_1: 'on' }
    await panel('/panel/inicio/pano', { cuenta: '7', costo_pano: '370' })
    assert.equal(await costoFamilia(), '3.600', 'sin paños indicados, el costo fijo no cambia')
    await panel('/panel/inicio/costos', { ...gastos, familia_1: '3600', panos_1: '10' })
    assert.equal(await costoFamilia(), '3.700')
    await panel('/panel/inicio/pano', { cuenta: '7', costo_pano: '400,50' })
    assert.equal(await costoFamilia(), '4.005')
    assert.match((await paquetes({ periodo: '30' }))[0], /2 × \$4\.005/)
    assert.match(await (await panel('/panel/inicio?cuenta=7&ver=paquetes')).text(), /name="costo_pano"[^>]*value="400,5"/)
    await panel('/panel/inicio/costos', { ...gastos, costo_pano: '360', panos_1: '10' })
    assert.equal(await costoFamilia(), '3.600', 'el campo único también está en Costos')
    await panel('/panel/inicio/costos', { ...gastos, costo_pano: '500', panos_1: '' })
    assert.equal(await costoFamilia(), '5.000', 'sin paños queda como costo fijo')
    await panel('/panel/inicio/costos', { ...gastos, familia_1: '3600', panos_1: '' })
    assert.equal(await costoFamilia(), '3.600')
    delete ml.orders[505]; ml.search = [501, 502, 503, 504]

    // Una localidad nueva se asigna una vez: Flex debajo del umbral cobra el 100 % del envío de Mercado Libre.
    await panel('/panel/inicio/envios', { cuenta: '7', 'tarifa_CABA': '5.233', 'tarifa_GBA 1': '8.250', 'tarifa_GBA 2': '9.665', 'tarifa_GBA 3': '11.062', 'zona:Villa Desconocida': 'GBA 2' })
    e = inicio.economics('7', november.from, november.to)
    assert.equal(e.missingZones.size, 0)
    assert.equal(e.sales.find(s => s.order_id === '503').ship, 966500 - 300000)
  } finally {
    await service.close().catch(() => {})
    ml.server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
