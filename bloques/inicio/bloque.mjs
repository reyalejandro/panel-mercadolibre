// Bloque «Inicio»: el resumen del negocio y lo que realmente se gasta y se gana en Mercado Libre.
// Resumen (ventas, comparaciones, lo que hay que saber), Envíos (lo que costó cada envío, Flex y drop-off),
// Ganancia (lo que deja Mercado Libre y la ganancia real después de todos los gastos) y Costos (todo editable).
// Los datos de cada venta se traen en segundo plano y quedan guardados: la página abre al instante.
export default function inicio(ctx) {
  const { db, ml, setting, save, tx, now, log, esc, norm, date, dayMonth, queue, accounts } = ctx
  db.exec(`
    CREATE TABLE IF NOT EXISTS ventas_economia(account TEXT NOT NULL, order_id TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
      total INTEGER NOT NULL, units INTEGER NOT NULL, items TEXT NOT NULL, shipment TEXT NOT NULL DEFAULT '', logistic TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '', ship_list INTEGER NOT NULL DEFAULT 0, ship_seller INTEGER NOT NULL DEFAULT 0,
      flex_comp INTEGER NOT NULL DEFAULT 0, fee_pct INTEGER NOT NULL DEFAULT 0, fee_fixed INTEGER NOT NULL DEFAULT 0, fee_other INTEGER NOT NULL DEFAULT 0,
      taxes INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account, order_id));
    CREATE INDEX IF NOT EXISTS ventas_economia_at ON ventas_economia(account, at);
    CREATE TABLE IF NOT EXISTS costos(id INTEGER PRIMARY KEY, name TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 0, per TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS costo_familia(group_id INTEGER PRIMARY KEY, unit_cost INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS zonas_flex(place TEXT PRIMARY KEY, zone TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS compras(account TEXT NOT NULL, order_id TEXT NOT NULL, pack TEXT NOT NULL, buyer TEXT NOT NULL, nickname TEXT NOT NULL,
      at INTEGER NOT NULL, status TEXT NOT NULL, total INTEGER NOT NULL, shipment TEXT NOT NULL, PRIMARY KEY(account, order_id));
    CREATE TABLE IF NOT EXISTS compradores(account TEXT NOT NULL, buyer TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(account, buyer));
    CREATE TABLE IF NOT EXISTS cargos_cuenta(account TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, name TEXT NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY(account, id));
  `)
  const q = sql => db.prepare(sql)
  // Cuándo salió cada paquete (sent) y hasta cuándo hay que despacharlo (due).
  for (const column of ['sent', 'due']) {
    if (!q("SELECT 1 FROM pragma_table_info('ventas_economia') WHERE name=?").get(column)) db.exec(`ALTER TABLE ventas_economia ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
  }
  const has = table => !!q("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
  // Al borrar una familia se va su costo: SQLite reusa el número y la próxima familia nueva lo heredaba.
  if (has('groups')) db.exec('CREATE TRIGGER IF NOT EXISTS costo_de_familia_borrada AFTER DELETE ON groups BEGIN DELETE FROM costo_familia WHERE group_id=OLD.id; END')
  // Ventas que quedaron con el envío en $0 por una lectura fallida, o sin su comisión: se vuelven a leer.
  q("UPDATE ventas_economia SET complete=0 WHERE complete=1 AND (fee_pct=0 OR (shipment<>'' AND (logistic='' OR (ship_list=0 AND ship_seller=0))))").run()
  // Paños que trae una unidad de la familia: con eso, su costo sale del costo por paño.
  if (!q("SELECT 1 FROM pragma_table_info('costo_familia') WHERE name='pads'").get()) db.exec('ALTER TABLE costo_familia ADD COLUMN pads INTEGER NOT NULL DEFAULT 0')
  const padCost = () => Number(setting('costo_pano', 0))
  const savePadCost = value => { save('costo_pano', value); q('UPDATE costo_familia SET unit_cost=pads*? WHERE pads>0').run(value) }
  const cents = v => Math.round((Number(v) || 0) * 100)
  const money = c => (c < 0 ? '−$' : '$') + Math.abs(Math.round(c / 100)).toLocaleString('es-AR')
  const pct = (a, b) => b ? `${(a / b * 100).toLocaleString('es-AR', { maximumFractionDigits: 1 })} %` : '—'

  // Hasta cuándo cuenta cada gasto (0: sigue): dejar de pagarlo no cambia lo que ya pasó.
  if (!q("SELECT 1 FROM pragma_table_info('costos') WHERE name='until'").get()) db.exec('ALTER TABLE costos ADD COLUMN until INTEGER NOT NULL DEFAULT 0')
  // De qué cuenta es el gasto (vacío: de todas).
  if (!q("SELECT 1 FROM pragma_table_info('costos') WHERE name='account'").get()) db.exec("ALTER TABLE costos ADD COLUMN account TEXT NOT NULL DEFAULT ''")

  // Gastos editables. Se crean vacíos (en $0) la primera vez: cada vendedor carga los suyos.
  const PER = { venta: 'por venta', unidad: 'por unidad', mes: 'por mes', anio: 'por año', porcentaje: '% de lo vendido', ddjj: '% de lo vendido, menos percepciones', flex: 'por envío Flex', dropoff: 'por envío drop-off' }
  if (!q('SELECT 1 FROM costos').get()) {
    for (const [name, per] of [['Embalaje', 'venta'], ['Monotributo', 'mes'], ['Luz', 'mes'], ['Expensas', 'mes'], ['Ingresos Brutos', 'porcentaje']]) {
      q('INSERT INTO costos(name, per) VALUES(?,?)').run(name, per)
    }
  }
  // Zonas por partido. La Matanza se reparte entre GBA 1 y 2: se toma GBA 1.
  // Mercado Libre informa a veces la localidad y no el partido: después de cada partido van sus localidades vistas en ventas.
  const ZONES = {
    'GBA 1': ['Vicente López', 'Florida', 'Florida Oeste', 'Olivos', 'Munro', 'Carapachay', 'La Lucila', 'Villa Martelli',
      'San Martín', 'General San Martín', 'Villa Ballester', 'Villa Lynch', 'Villa Maipú', 'José León Suárez', 'San Andrés',
      'Tres de Febrero', 'Caseros', 'Ciudadela', 'Santos Lugares', 'Villa Bosch', 'Martín Coronado',
      'La Matanza', 'San Justo', 'Ramos Mejía', 'Isidro Casanova', 'González Catán', 'Laferrere', 'Villa Luzuriaga',
      'Avellaneda', 'Villa Domínico', 'Wilde', 'Sarandí', 'Lanús', 'Remedios de Escalada', 'Valentín Alsina',
      'Lomas de Zamora', 'Temperley', 'Banfield', 'Turdera'],
    'GBA 2': ['San Isidro', 'Acassuso', 'Martínez', 'Beccar', 'Boulogne', 'San Fernando', 'Victoria',
      'Tigre', 'Benavídez', 'Troncos del Talar', 'Rincón de Milberg', 'General Pacheco', 'Don Torcuato', 'El Talar', 'Nordelta',
      'Escobar', 'Belén de Escobar', 'Pilar', 'Fátima', 'Villa Rosa', 'Zelaya', 'Del Viso', 'José C. Paz', 'José Clemente Paz',
      'Malvinas Argentinas', 'Villa de Mayo', 'Los Polvorines', 'Grand Bourg', 'San Miguel', 'Bella Vista', 'Muñiz', 'Hurlingham',
      'Ituzaingó', 'Villa Udaondo', 'Morón', 'Haedo', 'Castelar', 'El Palomar', 'Villa Sarmiento', 'Moreno', 'Merlo',
      'San Antonio de Padua', 'Ezeiza', 'Aeropuerto Ezeiza', 'Tristán Suárez', 'Carlos Spegazzini', 'Canning',
      'Esteban Echeverría', 'Monte Grande', 'Almirante Brown', 'Adrogué', 'Burzaco', 'Florencio Varela',
      'Quilmes', 'Quilmes Oeste', 'Bernal', 'Bernal Este', 'Bernal Oeste', 'San Francisco Solano', 'Ezpeleta', 'Berazategui'],
    'GBA 3': ['Zárate', 'Campana', 'Exaltación de la Cruz', 'Luján', 'Open Door', 'General Rodríguez', 'General Las Heras', 'Marcos Paz',
      'Cañuelas', 'San Vicente', 'Presidente Perón', 'Coronel Brandsen', 'La Plata', 'Manuel B Gonnet', 'City Bell', 'Ensenada', 'Berisso'],
  }
  const placeKey = s => norm(s).replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim()
  const zoneOf = (city, state) => {
    if (/capital federal|ciudad autonoma|caba/.test(placeKey(state)) || /capital federal|caba/.test(placeKey(city))) return 'CABA'
    const key = placeKey(city)
    const saved = q('SELECT zone FROM zonas_flex WHERE place=?').get(key)?.zone
    if (saved) return saved
    for (const [zone, list] of Object.entries(ZONES)) if (list.some(p => placeKey(p) === key)) return zone
    return null
  }
  // Lo que cobra la logística por zona, con el día desde el que rige: cargar una tarifa nueva no cambia los envíos anteriores.
  // Una zona sin precio cuenta la tarifa de Mercado Libre.
  const tariffs = () => JSON.parse(setting('flex_tarifas', '[]'))

  // ---- Sincronización: ventas de los últimos 60 días con sus cargos, envío y retenciones exactos de Mercado Libre.
  // ponytail: dos consultas por venta nueva (costos y destino del envío) y la facturación de a 50; con miles de ventas por día, paginar por fecha.
  const background = queue()
  const ADS = 'Publicidad Product Ads'
  let progress = { done: 0, total: 0, running: false, at: 0 }
  // Lo cobrado por la venta: un reintegro parcial la achica (la cancelada entera ni se cuenta).
  const paid = o => cents(o.total_amount) - (o.status === 'partially_refunded' ? (o.payments ?? []).reduce((t, p) => t + cents(p.transaction_amount_refunded), 0) : 0)
  // Historial de compras por comprador (todas las ventas, no sólo las 60 días de la economía): un carrito (pack) es una compra.
  const saveBuy = (account, o) => q(`INSERT INTO compras VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account, order_id) DO UPDATE SET status=excluded.status, total=excluded.total`)
    .run(account, String(o.id), String(o.pack_id ?? o.id), String(o.buyer?.id ?? ''), String(o.buyer?.nickname ?? ''), Date.parse(o.date_created), String(o.status),
      paid(o), String(o.shipping?.id ?? ''))
  async function syncAccount(account) {
    // La primera vez, todas las ventas que da Mercado Libre (los últimos 12 meses); desde ahí quedan guardadas.
    // ponytail: offset hasta 10.000 ventas; con más, partir la búsqueda por fechas.
    if (!setting('compras_historia_' + account, '')) {
      for (let offset = 0; offset < 10000; offset += 50) {
        const page = await ml(account, `/orders/search?${new URLSearchParams({ seller: account, sort: 'date_asc', limit: '50', offset: String(offset) })}`)
        for (const o of page?.results ?? []) saveBuy(account, o)
        if (offset + 50 >= (page?.paging?.total ?? 0)) break
      }
      save('compras_historia_' + account, String(now()))
    }
    const from = new Date(now() - 60 * 86400000).toISOString()
    for (let offset = 0; offset < 5000; offset += 50) {
      const page = await ml(account, `/orders/search?${new URLSearchParams({ seller: account, sort: 'date_desc', limit: '50', offset: String(offset), 'order.date_created.from': from })}`)
      for (const o of page?.results ?? []) {
        const items = (o.order_items ?? []).map(l => ({ item: String(l.item?.id ?? ''), variation: String(l.item?.variation_id ?? ''), title: String(l.item?.title ?? ''), qty: Number(l.quantity) || 0, price: cents(l.unit_price) }))
        q(`INSERT INTO ventas_economia(account, order_id, at, status, total, units, items, shipment) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(account, order_id) DO UPDATE SET status=excluded.status, total=excluded.total, items=excluded.items, shipment=excluded.shipment`)
          .run(account, String(o.id), Date.parse(o.date_created), String(o.status), paid(o), items.reduce((t, l) => t + l.qty, 0), JSON.stringify(items), String(o.shipping?.id ?? ''))
        saveBuy(account, o)
      }
      if (offset + 50 >= (page?.paging?.total ?? 0)) break
    }
    // Detalle de las ventas que faltan, o que tienen menos de 15 días y no se revisaron hoy (pueden llegar cargos y anulaciones).
    const todo = q(`SELECT * FROM ventas_economia WHERE account=? AND status IN ('paid','partially_refunded')
      AND (complete=0 OR (at > ? AND checked < ?)) ORDER BY at DESC`).all(account, now() - 15 * 86400000, now() - 86400000)
    progress = { done: 0, total: todo.length, running: true, at: now() }
    for (let i = 0; i < todo.length; i += 50) {
      const chunk = todo.slice(i, i + 50)
      const bill = await ml(account, `/billing/integration/group/ML/order/details?order_ids=${chunk.map(r => r.order_id).join(',')}`).catch(() => null)
      const byOrder = new Map((bill?.results ?? []).map(b => [String(b.order_id), b]))
      for (const r of chunk) {
        const b = byOrder.get(r.order_id)
        let pctFee = 0, fixed = 0, other = 0, taxes = 0
        for (const d of b?.details ?? []) {
          const sub = String(d.charge_info?.detail_sub_type ?? '')
          const amount = (sub.startsWith('B') ? -1 : 1) * cents(d.charge_info?.detail_amount) // ya trae aplicado su descuento
          if (sub === 'CVFV') pctFee += amount
          else if (sub === 'CVFF') fixed += amount
          else if (!/env[ií]o/i.test(String(d.charge_info?.transaction_detail ?? ''))) other += amount // el envío se toma de su recurso, sin contarlo dos veces
        }
        for (const p of b?.payment_info ?? []) for (const t of p.tax_details ?? []) taxes += cents(t.original_amount) - cents(t.refunded_amount)
        let shipping = {}
        if (r.shipment) {
          const [costs, ship] = await Promise.all([
            ml(account, `/shipments/${r.shipment}/costs`).catch(e => e.http === 404 ? null : undefined),
            ml(account, `/shipments/${r.shipment}`).catch(e => e.http === 404 ? null : undefined)])
          // Falló la lectura: queda como estaba y se intenta en la próxima; si no, el envío figuraba en $0 para siempre.
          if (costs === undefined || ship === undefined) { progress.done++; continue }
          const seller = (costs?.senders ?? []).find(x => String(x.user_id) === account) ?? costs?.senders?.[0]
          const address = ship?.destination?.shipping_address ?? ship?.receiver_address ?? {}
          const logistic = String(ship?.logistic?.type ?? ship?.logistic_type ?? ''), flex = logistic === 'self_service'
          // Flex: Mercado Libre no cobra el envío, lo paga. Si el producto sale menos de $33.000 (sin costo para el vendedor), la tarifa
          // entera; desde ahí informa la parte del vendedor (el 90 %) y lo que pone él (save, el 10 %).
          const free = flex && cents(seller?.cost) > 0
          shipping = { logistic, list: free ? cents(seller.cost) + cents(seller.save) : cents(costs?.gross_amount), seller: flex ? 0 : cents(seller?.cost),
            comp: !flex ? 0 : free ? cents(seller.save) : cents(costs?.gross_amount), city: String(address.city?.name ?? ''), state: String(address.state?.name ?? '') }
        }
        // Mercado Libre puede informar primero el cargo fijo y después la comisión: hasta que llegue (un día como mucho), falta el detalle.
        const complete = b && (pctFee || now() - r.at > 86400000) ? 1 : 0
        q(`UPDATE ventas_economia SET logistic=?, city=?, state=?, ship_list=?, ship_seller=?, flex_comp=?, fee_pct=?, fee_fixed=?, fee_other=?, taxes=?,
          complete=?, checked=? WHERE account=? AND order_id=?`).run(shipping.logistic ?? '', shipping.city ?? '', shipping.state ?? '', shipping.list ?? 0, shipping.seller ?? 0,
          shipping.comp ?? 0, pctFee, fixed, other, taxes, complete, now(), account, r.order_id)
        progress.done++
      }
    }
    // Día en que sale cada paquete: el escaneo en el punto de despacho (drop-off) o la salida a la calle (Flex). Mientras no salga, el
    // límite que da Mercado Libre, que ya cuenta el horario de corte, los fines de semana y los feriados.
    for (const { shipment } of q(`SELECT DISTINCT shipment FROM ventas_economia WHERE account=? AND shipment<>'' AND sent=0 AND status IN ('paid','partially_refunded')
      AND (due=0 OR at > ?) ORDER BY at DESC`).all(account, now() - 15 * 86400000)) {
      const ship = await ml(account, `/shipments/${shipment}`).catch(e => e.http === 404 ? {} : null)
      if (!ship) continue
      const sent = Date.parse((ship.substatus_history ?? []).find(h => h.substatus === 'dropped_off')?.date ?? ship.status_history?.date_shipped) || 0
      const sla = sent ? null : await ml(account, `/shipments/${shipment}/sla`).catch(() => null)
      q('UPDATE ventas_economia SET sent=?, due=COALESCE(?, NULLIF(due, 0), at) WHERE account=? AND shipment=?').run(sent, Date.parse(sla?.expected_date) || null, account, shipment)
    }
    // Nombre de quien volvió a comprar: el destinatario de su último envío (la venta sólo trae el apodo). Una consulta por comprador.
    const unnamed = q(`SELECT c.buyer, MAX(c.shipment) AS shipment FROM compras c LEFT JOIN compradores n ON n.account=c.account AND n.buyer=c.buyer
      WHERE c.account=? AND c.buyer<>'' AND c.shipment<>'' AND n.buyer IS NULL AND c.status IN ('paid','partially_refunded')
      GROUP BY c.buyer HAVING COUNT(DISTINCT c.pack) > 1`).all(account)
    for (const b of unnamed) {
      const ship = await ml(account, `/shipments/${b.shipment}`).catch(() => null)
      const name = String(ship?.receiver_address?.receiver_name ?? ship?.destination?.receiver_name ?? '').trim()
      if (ship) q('INSERT OR IGNORE INTO compradores VALUES(?,?,?)').run(account, b.buyer, name.slice(0, 80))
    }
    // Cargos de la cuenta que no son de una venta (publicidad, Mi página, reputación, percepciones), de la facturación de los dos
    // últimos períodos, una vez por hora (Mercado Libre a veces manda una página incompleta: la próxima lectura la completa). Los de cada venta ya llegan con su orden y su envío.
    if (now() - Number(setting('cargos_cuenta_' + account, 0)) > 3600000) {
      const periods = await ml(account, '/billing/integration/monthly/periods?group=ML&document_type=BILL&limit=2').catch(() => null)
      // Las notas de crédito devuelven cargos y no figuran en la factura.
      for (const p of periods?.results ?? []) for (const type of ['BILL', 'CREDIT_NOTE']) {
        for (let offset = 0; ; offset += 1000) {
          const page = await ml(account, `/billing/integration/periods/key/${p.key}/group/ML/details?document_type=${type}&limit=1000&offset=${offset}`).catch(() => null)
          for (const d of page?.results ?? []) {
            const c = d.charge_info ?? {}, sub = String(c.detail_sub_type ?? '')
            if (d.sales_info?.length || d.shipping_info?.shipping_id || !c.detail_id) continue
            // Cada anulación va en el mismo renglón que su cargo.
            const text = String(c.transaction_detail || sub)
            const name = /products? ads/i.test(text) || ['PADS', 'BPAD'].includes(sub) ? ADS : /seguidores/i.test(text) ? 'Publicidad de seguidores'
              : /mi p[aá]gina/i.test(text) ? 'Mantenimiento de Mi página' : text.replace(/^Anulación del (cargo|costo) por /i, 'Cargo por ')
            // Las anulaciones (B…) vuelven: restan.
            q('INSERT INTO cargos_cuenta VALUES(?,?,?,?,?) ON CONFLICT(account, id) DO UPDATE SET amount=excluded.amount, name=excluded.name')
              .run(account, String(c.detail_id), Date.parse(String(c.creation_date_time).slice(0, 19) + '-03:00') || now(), name.slice(0, 80), (sub.startsWith('B') ? -1 : 1) * cents(c.detail_amount))
          }
          if (offset + 1000 >= (page?.total ?? 0)) break
        }
      }
      if (periods) save('cargos_cuenta_' + account, now())
    }
    // Product Ads se cobra a la madrugada siguiente: lo de ayer y hoy todavía sin cobrar sale de las campañas (sin IVA: se suma), con la
    // fecha en que se va a cobrar. Cuando llega el cargo, lo reemplaza.
    q("DELETE FROM cargos_cuenta WHERE account=? AND id LIKE 'ads:%'").run(account)
    const ads = (await ml(account, '/advertising/advertisers?product_id=PADS').catch(() => null))?.advertisers?.[0]
    for (const day of ads ? [now() - 86400000, now()].map(dayStart) : []) {
      if (q('SELECT 1 FROM cargos_cuenta WHERE account=? AND name=? AND at >= ? AND at < ?').get(account, ADS, day + 86400000, day + 2 * 86400000)) continue
      const found = await ml(account, `/advertising/${ads.site_id}/advertisers/${ads.advertiser_id}/product_ads/ads/search?limit=1&date_from=${ymdAR(day)}&date_to=${ymdAR(day)}&metrics=cost&metrics_summary=true`).catch(() => null)
      q('INSERT INTO cargos_cuenta VALUES(?,?,?,?,?)').run(account, 'ads:' + ymdAR(day), day + 86400000, ADS, cents(found?.metrics_summary?.cost * 1.21))
    }
    progress = { ...progress, running: false, at: now() }
  }
  let syncing = null
  const sync = () => syncing ??= background('inicio', async () => { for (const a of accounts()) await syncAccount(a.id).catch(e => log(`inicio · cuenta ${a.id} · ${e.message}`)) })
    .finally(() => { syncing = null })
  let timer = null, stopped = false
  const every = () => { if (!stopped) timer = setTimeout(() => sync().then(every), 15 * 60000) }

  // ---- Cálculo de un período
  // Meses transcurridos hasta el comienzo de un día: un mes entero es siempre 1, tenga 28 o 31 días.
  const monthsAt = ms => { const [y, m, d] = ymdAR(ms).split('-').map(Number); return y * 12 + m + (d - 1) / new Date(Date.UTC(y, m, 0)).getUTCDate() }
  function economics(account, from, to, { search = '', kinds = ['flex', 'dropoff'] } = {}) {
    const words = norm(search).split(/\s+/).filter(Boolean)
    const rows = q("SELECT * FROM ventas_economia WHERE account=? AND at >= ? AND at < ? AND status IN ('paid','partially_refunded') ORDER BY at DESC").all(account, from, to)
      .map(r => ({ ...r, items: JSON.parse(r.items) }))
      .filter(r => !words.length || words.every(w => norm(`${r.order_id} ${r.items.map(i => i.title).join(' ')}`).includes(w)))
    // Costo de mercadería: unidades × factor de cada publicación en su familia de stock × costo por unidad de la familia.
    const families = has('listings') ? new Map(q('SELECT l.item, l.variation, l.factor, l.group_id, g.name FROM listings l JOIN groups g ON g.id=l.group_id WHERE l.account=?').all(account)
      .map(l => [`${l.item}:${l.variation}`, l])) : new Map()
    const unitCost = new Map(q('SELECT group_id, unit_cost FROM costo_familia').all().map(c => [c.group_id, c.unit_cost]))
    const tariff = tariffs()
    const missingZones = new Map()
    let missingCost = 0
    // En un carrito cada venta trae el costo del envío entero: lo lleva una sola (shared: las demás).
    const charged = new Set()
    const sales = rows.map(r => {
      const shared = !!r.shipment && charged.has(r.shipment)
      charged.add(r.shipment)
      if (shared) r = { ...r, ship_seller: 0, ship_list: 0, flex_comp: 0 }
      const flex = r.logistic === 'self_service'
      const kind = flex ? 'flex' : r.logistic === 'fulfillment' ? 'full' : r.shipment ? 'dropoff' : 'sin envío'
      // Flex: lo que cobra la logística por la zona, menos lo que paga Mercado Libre.
      let ship = r.ship_seller, carrier = 0, mlPays = 0, zone = null
      if (flex) {
        zone = zoneOf(r.city, r.state)
        const { prices } = tariff.findLast(t => t.from <= (r.sent || r.due || r.at)) ?? { prices: {} }
        // Con precios por zona y sin saber la zona no se cuenta ni la logística ni lo que paga Mercado Libre: un costo a medias daría
        // negativo. «Fuera de zona»: se cuenta lo que paga Mercado Libre y el gasto «por envío Flex» de Costos.
        if (!zone && Object.keys(prices).length) missingZones.set(placeKey(r.city), r.city)
        else if (!shared) { carrier = zone === 'Fuera de zona' ? 0 : prices[zone] ?? r.ship_list; mlPays = r.flex_comp }
        ship = carrier - mlPays
      }
      let cogs = 0, known = true
      for (const i of r.items) {
        const f = families.get(`${i.item}:${i.variation}`)
        const c = f && unitCost.get(f.group_id)
        // Lo que se entrega: los packs de su familia (80 paños son 8 packs de 10); sin familia, las unidades vendidas.
        i.product = f?.name ?? i.title; i.units = i.qty * (f?.factor ?? 1)
        if (c === undefined || c === null) known = false
        else { i.packs = i.qty * f.factor; i.unitCost = c; cogs += i.packs * c }
      }
      if (!known) missingCost++
      return { ...r, shared, kind, ship, carrier, mlPays, zone, cogs, known }
    })
    const shown = sales.filter(s => !['flex', 'dropoff'].includes(s.kind) || kinds.includes(s.kind))
    const sum = (list, f) => list.reduce((t, x) => t + f(x), 0)
    const revenue = sum(sales, s => s.total)
    const trips = (list, kind) => list.filter(s => s.kind === kind && !s.shared).length
    // Cargos de la cuenta (publicidad y otros): sólo en el total, no al buscar una venta. La publicidad cuenta el día en que se gastó, que es
    // el anterior al del cobro.
    const cuenta = words.length ? [] : q('SELECT name, SUM(amount) AS value FROM cargos_cuenta WHERE account=? AND at-(CASE name WHEN ? THEN 86400000 ELSE 0 END) >= ? AND at-(CASE name WHEN ? THEN 86400000 ELSE 0 END) < ? GROUP BY name ORDER BY value DESC').all(account, ADS, from, ADS, to)
    // La percepción de Ingresos Brutos que cobra Mercado Libre es a cuenta de la DDJJ: ya figura entre sus cargos.
    const perceived = sum(cuenta.filter(c => /percepci[oó]n.*IIBB/i.test(c.name)), c => c.value)
    const custom = q("SELECT * FROM costos WHERE active=1 AND account IN ('', ?)").all(account).map(c => {
      // Los gastos por mes y por año cuentan días enteros, hasta hoy: los que faltan todavía no se gastaron.
      const until = Math.min(to, c.until || to), list = sales.filter(s => s.at < until), end = dayStart(Math.max(from, Math.min(until, now() + 1)) - 1) + D
      const value = { venta: c.amount * list.length, unidad: c.amount * sum(list, s => s.units), mes: Math.round(c.amount * (monthsAt(end) - monthsAt(from))),
        anio: Math.round(c.amount * (end - from) / D / 365),
        porcentaje: Math.round(sum(list, s => s.total) * c.amount / 10000), ddjj: Math.round(sum(list, s => s.total) * c.amount / 10000) - perceived, flex: c.amount * trips(list, 'flex'),
        dropoff: c.amount * trips(list, 'dropoff') }[c.per] ?? 0
      return { name: c.name, value, fixed: ['mes', 'anio'].includes(c.per) }
    })
    const fees = { pct: sum(sales, s => s.fee_pct), fixed: sum(sales, s => s.fee_fixed), other: sum(sales, s => s.fee_other) }
    const taxes = sum(sales, s => s.taxes)
    // Lo que deja Mercado Libre: lo cobrado menos sus cargos, el envío que cobra, retenciones, más lo que paga por Flex.
    const shipML = sum(sales, s => s.ship_seller - (s.kind === 'flex' ? s.mlPays : 0))
    const pocket = revenue - fees.pct - fees.fixed - fees.other - taxes - shipML - sum(cuenta, c => c.value)
    const carrierTotal = sum(sales, s => s.carrier)
    const cogs = sum(sales, s => s.cogs)
    const real = pocket - carrierTotal - cogs - sum(custom, c => c.value)
    return { sales, shown, revenue, fees, taxes, shipML, cuenta, pocket, carrierTotal, cogs, custom, real, missingZones, missingCost,
      pending: q("SELECT COUNT(*) AS n FROM ventas_economia WHERE account=? AND at >= ? AND at < ? AND status IN ('paid','partially_refunded') AND complete=0").get(account, from, to).n }
  }

  // ---- Períodos (días de Argentina): un día, una semana (desde el lunes), un mes, 7 días, 30 días o un rango elegido.
  // «mover» corre el período hacia atrás (−1, −2…) o hacia adelante: son las flechas.
  const D = 86400000
  const dayOf = s => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') ? Date.parse(s + 'T00:00:00-03:00') : NaN
  const dayStart = ms => Date.parse(new Date(ms - 3 * 3600000).toISOString().slice(0, 10) + 'T00:00:00-03:00')
  function period(params) {
    const today = dayStart(now())
    const preset = { hoy: 'dia', anterior: 'mes' }[params.get('periodo')] ?? params.get('periodo')
    const n = Math.max(-600, Math.min(60, Math.trunc(Number(params.get('mover'))) || 0)) - (params.get('periodo') === 'anterior' ? 1 : 0)
    // end: hasta dónde llega el período entero; to: hasta dónde hay datos (los gastos por mes se reparten en los días que pasaron).
    const make = (key, from, end, label) => ({ key, n, from, end, to: from > now() ? end : Math.min(end, now() + 1), label })
    const span = (from, end) => `del ${dayMonth.format(from)} al ${dayMonth.format(end - 1)}`
    if (preset === 'dia') { const from = today + n * D; return make('dia', from, from + D, `${{ '-1': 'ayer, ', 0: 'hoy, ', 1: 'mañana, ' }[n] ?? ''}${weekday.format(from)} ${dayMonth.format(from)}`) }
    if (preset === 'semana') { const from = monday(today) + n * 7 * D; return make('semana', from, from + 7 * D, 'semana ' + span(from, from + 7 * D)) }
    if (preset === 'mes') {
      const [y, m] = ymdAR(today).split('-').map(Number)
      const month = i => Date.parse(new Date(Date.UTC(y, m - 1 + i)).toISOString().slice(0, 10) + 'T00:00:00-03:00')
      return make('mes', month(n), month(n + 1), monthYear.format(month(n)))
    }
    // Con una sola fecha es ese día; al revés, se ordenan.
    const custom = [dayOf(params.get('desde')), dayOf(params.get('hasta'))].filter(Number.isFinite).sort((a, b) => a - b)
    if (preset === 'rango' && custom.length) {
      const long = custom.at(-1) + D - custom[0], from = custom[0] + n * long
      return { ...make('rango', from, from + long, span(from, from + long)), to: from + long }
    }
    const days = preset === '7' ? 7 : 30, end = today + D + n * days * D
    return make(String(days), end - days * D, end, n ? span(end - days * D, end) : `los últimos ${days} días`)
  }

  // ---- Paquetes: el costo de la mercadería de cada uno (un carrito es un paquete), contado el día que sale y no el que se compró.
  // Lo comprado después del corte, en fin de semana o en feriado cae en el día hábil en que se despacha.
  function packages(account, from, to) {
    const byShipment = new Map()
    // ponytail: busca ventas de hasta 30 días antes; un paquete que tarda más en salir no aparece.
    for (const s of economics(account, from - 30 * D, to).sales) {
      const day = dayStart(s.sent || s.due || s.at)
      if (day < from || day >= to) continue
      const key = s.shipment || s.order_id
      const k = byShipment.get(key) ?? { day, at: s.at, kind: s.kind, out: !!s.sent || !s.shipment, orders: [], items: [], cost: 0 }
      k.orders.push(s.order_id); k.items.push(...s.items); k.cost += s.cogs
      byShipment.set(key, k)
    }
    return [...byShipment.values()].sort((a, b) => b.day - a.day || b.at - a.at)
  }
  // Agrupar por día, semana (desde el lunes) o mes.
  const GROUPS = { dia: 'día', semana: 'semana', mes: 'mes' }
  const groupOf = params => GROUPS[params.get('agrupar')] ? params.get('agrupar') : 'dia'
  const monday = ms => dayStart(ms) - ((new Date(ms - 3 * 3600000).getUTCDay() + 6) % 7) * D
  const bucket = (group, ms) => group === 'mes' ? monthYear.format(ms) : group === 'semana' ? 'semana del ' + dayMonth.format(monday(ms)) : dayMonth.format(ms)
  const groupSelect = group => `<select name="agrupar">${Object.entries(GROUPS).map(([k, t]) => `<option value="${k}" ${group === k ? 'selected' : ''}>por ${t}</option>`).join('')}</select>`

  // ---- Quienes volvieron a comprar: compras por comprador (un carrito es una compra), agrupadas por cantidad de compras.
  const daysBetween = (a, b) => Math.round((dayStart(b) - dayStart(a)) / D)
  // Sólo cuentan las compras dentro de [from, to): «volvieron» es comprar más de una vez en ese lapso.
  function returning(account, from = 0, to = Number.MAX_SAFE_INTEGER) {
    const rows = q(`SELECT c.buyer, COALESCE(NULLIF(n.name, ''), MAX(c.nickname)) AS name, MAX(c.nickname) AS nickname, c.pack, MIN(c.at) AS at, SUM(c.total) AS total FROM compras c
      LEFT JOIN compradores n ON n.account=c.account AND n.buyer=c.buyer
      WHERE c.account=? AND c.buyer<>'' AND c.status IN ('paid','partially_refunded') AND c.at >= ? AND c.at < ? GROUP BY c.buyer, c.pack ORDER BY at`).all(account, from, to)
    const byBuyer = new Map()
    for (const r of rows) {
      const b = byBuyer.get(r.buyer) ?? { id: r.buyer, name: r.name, nickname: r.nickname, buys: [], packs: [], total: 0 }
      b.buys.push(r.at); b.packs.push(r.pack); b.total += r.total; byBuyer.set(r.buyer, b)
    }
    const all = [...byBuyer.values()].map(b => ({ ...b, gaps: b.buys.slice(1).map((at, i) => daysBetween(b.buys[i], at)), span: daysBetween(b.buys[0], b.buys.at(-1)) }))
    const back = all.filter(b => b.buys.length > 1)
    const groups = new Map()
    for (const b of back.sort((x, y) => y.buys.at(-1) - x.buys.at(-1))) groups.set(b.buys.length, [...(groups.get(b.buys.length) ?? []), b])
    const gaps = back.flatMap(b => b.gaps)
    return { all, buyers: byBuyer.size, back: back.length, since: rows[0]?.at ?? null, average: gaps.length ? Math.round(gaps.reduce((t, g) => t + g, 0) / gaps.length) : null,
      groups: [...groups].sort((a, b) => b[0] - a[0]) }
  }

  const fullDate = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', year: '2-digit' })
  const monthYear = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', month: 'long', year: 'numeric' })
  const weekday = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'long' })
  const gapText = d => d === 0 ? 'mismo día' : d === 1 ? '1 día' : `${d} días`
  // Filtro propio de la sección: todo, un año, un mes, una semana (ISO, de lunes a domingo) o un rango de fechas.
  function returningWindow(params) {
    const at = s => Date.parse(s + 'T00:00:00-03:00')
    const kind = params.get('vuelven') ?? 'todo'
    const v = String(params.get('v_' + kind) ?? '')
    const ok = (from, to, label) => Number.isFinite(from) && Number.isFinite(to) && from < to ? { kind, from, to, label } : null
    let w = null
    if (kind === 'anio' && /^\d{4}$/.test(v)) w = ok(at(v + '-01-01'), at(`${+v + 1}-01-01`), `en ${v}`)
    if (kind === 'mes' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v)) {
      const [y, m] = v.split('-').map(Number)
      w = ok(at(v + '-01'), at(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`), `en ${monthYear.format(at(v + '-15'))}`)
    }
    if (kind === 'semana' && /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(v)) {
      const jan4 = Date.UTC(+v.slice(0, 4), 0, 4)
      const from = at(new Date(jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * D + (+v.slice(6) - 1) * 7 * D).toISOString().slice(0, 10))
      w = ok(from, from + 7 * D, `en la semana del ${fullDate.format(from)}`)
    }
    if (kind === 'rango') {
      const [a, b] = [params.get('v_desde'), params.get('v_hasta')].map(s => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') ? at(s) : NaN)
      w = ok(a, b + D, `del ${fullDate.format(a)} al ${fullDate.format(b)}`)
    }
    return w ?? { kind: 'todo', from: 0, to: Number.MAX_SAFE_INTEGER, label: null }
  }
  const ymdAR = ms => new Date(ms - 3 * 3600000).toISOString().slice(0, 10)
  // CSV para Excel en castellano: punto y coma, BOM y fechas dd/mm/aaaa.
  function buyersCsv(account, w) {
    const d = ms => ymdAR(ms).split('-').reverse().join('/')
    const cell = x => { const s = String(x ?? ''); return /[";\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replaceAll('"', '""')}"` : s }
    const head = ['ID de comprador', 'Apodo', 'Nombre', 'Compras', 'Primera compra', 'Última compra', 'Días entre la primera y la última', 'Promedio de días entre compras', 'Días entre cada compra', 'Fechas de compra', 'Total comprado', 'Pedidos']
    const rows = returning(account, w.from, w.to).all.sort((a, b) => b.buys.length - a.buys.length || b.buys.at(-1) - a.buys.at(-1)).map(b => [
      b.id, b.nickname, b.name, b.buys.length, d(b.buys[0]), d(b.buys.at(-1)), b.span,
      b.gaps.length ? Math.round(b.gaps.reduce((t, g) => t + g, 0) / b.gaps.length) : '', b.gaps.join(' | '), b.buys.map(d).join(' | '),
      (b.total / 100).toFixed(2).replace('.', ','), b.packs.join(' | ')])
    return '﻿' + [head, ...rows].map(r => r.map(cell).join(';')).join('\r\n') + '\r\n'
  }
  // El período de al lado (año, mes, semana o el mismo largo del rango), para las flechas.
  function returningMoved({ kind, from, to }, step) {
    if (kind === 'rango') return { v_desde: ymdAR(from + step * (to - from)), v_hasta: ymdAR(to - D + step * (to - from)) }
    const at = step > 0 ? to : from - D
    return { ['v_' + kind]: kind === 'semana' ? isoWeek(at) : ymdAR(at).slice(0, kind === 'anio' ? 4 : 7) }
  }
  // Semana ISO (2026-W53): la del jueves de esa semana.
  function isoWeek(ms) {
    const thursday = ymdAR(monday(ms) + 3 * D), year = thursday.slice(0, 4)
    return `${year}-W${String(1 + Math.floor((Date.parse(thursday) - Date.parse(year + '-01-01')) / (7 * D))).padStart(2, '0')}`
  }
  function returningSection(account, params) {
    const w = returningWindow(params)
    const r = returning(account, w.from, w.to)
    const first = q("SELECT MIN(at) AS at FROM compras WHERE account=? AND status IN ('paid','partially_refunded')").get(account).at
    if (!first) return ''
    const years = Array.from({ length: +ymdAR(now()).slice(0, 4) - +ymdAR(first).slice(0, 4) + 1 }, (_, i) => String(+ymdAR(now()).slice(0, 4) - i))
    const val = k => esc(params.get(k) ?? '')
    const show = k => w.kind === k ? '' : 'hidden'
    const keep = ['cuenta', 'periodo', 'mover', 'desde', 'hasta'].filter(k => params.get(k)).map(k => `<input type="hidden" name="${k}" value="${esc(params.get(k))}">`).join('')
    const csv = new URLSearchParams({ cuenta: account, vuelven: w.kind })
    for (const k of ['v_anio', 'v_mes', 'v_semana', 'v_desde', 'v_hasta']) if (params.get(k)) csv.set(k, params.get(k))
    return `<section class="ini-panel" id="vuelven"><h2>Volvieron a comprarte</h2>
<form method="get" action="/panel/inicio#vuelven" class="ini-periodo ini-filtro" ${RELOAD}>${keep}
  <select name="vuelven" aria-label="Período de las compras" onchange="for(const i of this.form.querySelectorAll('[data-k]'))i.hidden=!i.dataset.k.split(' ').includes(this.value)">${[['todo', 'Todas las compras'], ['anio', 'Un año'], ['mes', 'Un mes'], ['semana', 'Una semana'], ['rango', 'Elegir fechas…']].map(([k, t]) => `<option value="${k}" ${w.kind === k ? 'selected' : ''}>${t}</option>`).join('')}</select>
  <select name="v_anio" aria-label="Año" data-k="anio" ${show('anio')}>${years.map(y => `<option ${params.get('v_anio') === y ? 'selected' : ''}>${y}</option>`).join('')}</select>
  <input type="month" name="v_mes" aria-label="Mes" data-k="mes" value="${val('v_mes') || ymdAR(now()).slice(0, 7)}" ${show('mes')}>
  <input type="week" name="v_semana" aria-label="Semana" data-k="semana" value="${val('v_semana') || isoWeek(now())}" placeholder="2026-W48" ${show('semana')}>
  <input type="date" name="v_desde" aria-label="Desde" data-k="rango" value="${val('v_desde')}" ${show('rango')}><input type="date" name="v_hasta" aria-label="Hasta" data-k="rango" value="${val('v_hasta')}" ${show('rango')}>
  <a class="ini-exportar" href="/panel/inicio/compradores.csv?${esc(String(csv))}" download>Exportar compradores (CSV)</a>
</form>
${w.kind === 'todo' ? '' : `<div class="ini-mover" role="group" aria-label="Mover el período">${[[-1, '‹', 'Anterior', w.from > first], [1, '›', 'Siguiente', w.to <= now()]].map(([step, sign, text, on]) => {
    const u = new URLSearchParams(params)
    for (const [k, v] of Object.entries(returningMoved(w, step))) u.set(k, v)
    return on ? `<a data-swap href="/panel/inicio?${esc(String(u))}" aria-label="${text}">${sign}</a>` : `<span aria-hidden="true">${sign}</span>`
  }).join(`<b>${esc(w.label.replace(/^en (la )?/, ''))}</b>`)}</div>`}
${!r.buyers ? `<p class="ini-nota">No hay compras ${esc(w.label ?? '')}.</p>` : `<p class="ini-nota">${r.back} de ${r.buyers} compradores te compraron más de una vez ${w.label ? esc(w.label) : `desde el ${fullDate.format(r.since)}`} (${pct(r.back, r.buyers)})${r.average === null ? '' : `; entre una compra y la siguiente pasan ${gapText(r.average)} en promedio`}. Un carrito con varios productos cuenta como una compra.${w.label ? '' : ` Mercado Libre entrega sólo el último año de ventas: lo anterior al ${fullDate.format(first)} no está.`}</p>`}
${r.groups.map(([n, list], i) => `<details class="ini-vuelven" ${i ? '' : 'open'}><summary><b>${n} compras</b> · ${list.length} comprador${list.length === 1 ? '' : 'es'}</summary>
<ul class="ini-recorridos">${list.map(b => `<li><div class="ini-quien"><b>${esc(b.name)}</b><small>${n} compras en ${gapText(b.span)}</small></div>
<ol class="ini-linea">${b.buys.map((at, k) => `<li>${k ? `<span class="ini-tramo">${gapText(b.gaps[k - 1])}<span class="visually-hidden"> después,</span></span>` : ''}<span class="ini-hito"><i aria-hidden="true">${k + 1}</i><small><span class="visually-hidden">Compra ${k + 1}: </span>${fullDate.format(at)}</small></span></li>`).join('')}</ol></li>`).join('')}</ul></details>`).join('')}
</section>`
  }

  // Consulta directa a Mercado Libre con la cuenta conectada: sólo lectura y sólo reputación, horarios de despacho, ventas, envíos, reclamos, facturación y publicidad.
  const READABLE = /^\/(users\/\d+(\/shipping\/schedule\/[a-z_]+)?|flex\/sites\/MLA\/users\/\d+\/(subscriptions|services\/\d+\/configurations\/(delivery-ranges|coverage\/zones))\/v1|orders\/(search|\d+)|shipments\/\d+(\/[a-z_]+)?|post-purchase\/v1\/claims\/(search|\d+(\/[a-z-]+)?)|billing\/integration\/(monthly\/periods|periods\/key\/[\d-]+\/(summary\/details|documents|group\/ML\/details)|group\/ML\/order\/details)|advertising\/[\w\/]+)(\?[\w=&.:,%+-]*)?$/

  // ---- Formularios
  async function route({ method, path, form: f, params, account }) {
    if (method === 'GET' && path === '/panel/inicio/compradores.csv') {
      const id = account()
      return { body: buyersCsv(id, returningWindow(params)), type: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': `attachment; filename="compradores-${id}-${ymdAR(now())}.csv"` } }
    }
    if (method === 'GET' && path === '/panel/inicio/consulta') {
      const what = params.get('ruta') ?? ''
      if (!READABLE.test(what)) throw Object.assign(new Error('Esa consulta no está permitida'), { status: 400 })
      const data = await ml(account(), what).catch(e => { throw Object.assign(e, { status: e.http ?? 502 }) })
      return { body: JSON.stringify(data), type: 'application/json; charset=utf-8' }
    }
    if (method !== 'POST') return null
    switch (path) {
      case '/panel/inicio/costos': {
        tx(() => {
          for (const c of q('SELECT id FROM costos').all()) {
            const name = String(f.get(`nombre_${c.id}`) ?? '').trim().slice(0, 60)
            if (!name) { q('DELETE FROM costos WHERE id=?').run(c.id); continue }
            const per = PER[f.get(`cada_${c.id}`)] ? f.get(`cada_${c.id}`) : 'mes'
            q('UPDATE costos SET name=?, amount=?, per=?, active=?, until=?, account=? WHERE id=?').run(name, amountOf(f.get(`monto_${c.id}`)), per, f.get(`activo_${c.id}`) === 'on' ? 1 : 0, (dayOf(f.get(`hasta_${c.id}`)) + D) || 0, String(f.get(`de_${c.id}`) ?? ''), c.id)
          }
          const name = String(f.get('nombre_nuevo') ?? '').trim().slice(0, 60)
          if (name) { const per = PER[f.get('cada_nuevo')] ? f.get('cada_nuevo') : 'mes'; q('INSERT INTO costos(name, amount, per, account) VALUES(?,?,?,?)').run(name, amountOf(f.get('monto_nuevo')), per, String(f.get('de_nuevo') ?? '')) }
          if (f.has('costo_pano')) savePadCost(amountOf(f.get('costo_pano')))
          for (const id of new Set([...f.keys()].map(k => /^(?:familia|panos)_(\d+)$/.exec(k)?.[1]).filter(Boolean).map(Number))) {
            const pads = Math.max(0, Math.min(1000, Math.floor(Number(f.get('panos_' + id)) || 0)))
            const fixed = f.get('familia_' + id)
            // Sin paños y sin el campo de costo (venía calculado): queda como costo fijo lo último que se calculó.
            if (!pads && fixed === null) q('UPDATE costo_familia SET pads=0 WHERE group_id=?').run(id)
            else if (!pads && String(fixed).trim() === '') q('DELETE FROM costo_familia WHERE group_id=?').run(id)
            else q('INSERT INTO costo_familia(group_id, unit_cost, pads) VALUES(?,?,?) ON CONFLICT(group_id) DO UPDATE SET unit_cost=excluded.unit_cost, pads=excluded.pads')
              .run(id, pads ? pads * padCost() : amountOf(fixed), pads)
          }
        })
        return { location: `/panel/inicio?ver=costos&ok=${encodeURIComponent('Costos guardados')}${f.get('cuenta') ? '&cuenta=' + encodeURIComponent(f.get('cuenta')) : ''}` }
      }
      case '/panel/inicio/pano': {
        tx(() => savePadCost(amountOf(f.get('costo_pano'))))
        const back = new URLSearchParams({ ver: 'paquetes', ok: 'Costo por paño guardado' })
        for (const k of ['cuenta', 'periodo', 'mover', 'desde', 'hasta']) if (f.get(k)) back.set(k, f.get(k))
        return { location: '/panel/inicio?' + back }
      }
      case '/panel/inicio/envios': {
        const prices = {}
        for (const zone of ['CABA', 'GBA 1', 'GBA 2', 'GBA 3']) if (String(f.get(`tarifa_${zone}`) ?? '').trim()) prices[zone] = amountOf(f.get(`tarifa_${zone}`))
        const from = dayOf(f.get('desde')) || dayStart(now())
        save('flex_tarifas', JSON.stringify([...tariffs().filter(t => t.from < from), { from, prices }]))
        for (const [k, v] of f) {
          const place = /^zona:(.+)$/.exec(k)?.[1]
          if (place && ['CABA', 'GBA 1', 'GBA 2', 'GBA 3', 'Fuera de zona'].includes(v)) q('INSERT INTO zonas_flex VALUES(?,?) ON CONFLICT(place) DO UPDATE SET zone=excluded.zone').run(placeKey(place), v)
        }
        return { location: `/panel/inicio?ver=costos&ok=${encodeURIComponent('Envíos guardados')}${f.get('cuenta') ? '&cuenta=' + encodeURIComponent(f.get('cuenta')) : ''}` }
      }
    }
    return null
  }
  // Pesos con coma o punto para los centavos; un porcentaje se guarda en centésimos de punto.
  function amountOf(text) {
    const clean = String(text ?? '').trim().replace(/\$|\s|%/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')
    if (clean === '') return 0
    const n = Number(clean)
    if (!Number.isFinite(n) || n < 0 || n > 1e10) throw new Error(`Monto inválido: ${String(text).slice(0, 20)}`)
    return Math.round(n * 100)
  }

  // ---- Página
  async function page(params, { accounts: all, shown }) {
    if (!shown) return '<h1>Inicio</h1><p class="caja">Conectá una cuenta de Mercado Libre en Ajustes.</p>'
    if (now() - progress.at > 5 * 60000) sync() // con la página abierta, los datos nunca tienen más de unos minutos
    const view = ['envios', 'paquetes', 'ganancia', 'costos'].includes(params.get('ver')) ? params.get('ver') : 'resumen'
    const p = period(params)
    const kinds = ['flex', 'dropoff'].filter(k => params.get('log') ? params.getAll('log').includes(k) : true)
    const e = economics(shown.id, p.from, p.to, view === 'envios' ? { search: params.get('q') ?? '', kinds } : {})
    const keep = (extra = {}) => {
      const u = new URLSearchParams(params)
      for (const k of ['ok', 'error']) u.delete(k)
      for (const [k, v] of Object.entries(extra)) v === null ? u.delete(k) : u.set(k, v)
      u.set('cuenta', shown.id)
      return '/panel/inicio?' + u
    }
    const input = (name, cents, ph = '') => `<input name="${name}" inputmode="decimal" value="${cents ? (cents / 100).toLocaleString('es-AR', { maximumFractionDigits: 2 }) : ''}" placeholder="${ph}">`
    const hidden = (name, value) => `<input type="hidden" name="${name}" value="${esc(value)}">`
    const change = (c, b) => !b ? '' : `<span class="ini-cambio ${c >= b ? 'sube' : 'baja'}">${c >= b ? '▲' : '▼'} ${Math.round(Math.abs(c - b) / Math.abs(b) * 100)} %</span>`
    const tabs = [['resumen', 'Resumen'], ['envios', 'Envíos'], ['paquetes', 'Paquetes'], ['ganancia', 'Ganancia'], ['costos', 'Costos']]
    const periods = [['dia', 'Día'], ['semana', 'Semana'], ['mes', 'Mes'], ['7', '7 días'], ['30', '30 días']]
    const calendar = ['dia', 'semana', 'mes'].includes(p.key)
    // Las flechas llegan hasta la primera venta guardada; hacia adelante, sólo en Paquetes, que muestra lo que sale en los próximos días.
    const oldest = q('SELECT MIN(at) AS at FROM ventas_economia WHERE account=?').get(shown.id).at ?? now()
    const arrow = (step, sign, text, on) => on ? `<a data-swap href="${esc(keep({ periodo: p.key, mover: p.n + step || null }))}" aria-label="${text}">${sign}</a>` : `<span aria-hidden="true">${sign}</span>`
    const mover = `<div class="ini-mover" role="group" aria-label="Mover el período">${arrow(-1, '‹', 'Anterior', p.from > oldest)}<b>${esc(p.label)}</b>${arrow(1, '›', 'Siguiente', p.end <= now() + (view === 'paquetes' && calendar ? 7 * D : 0))}</div>`
    const status = progress.running ? `Actualizando ventas: ${progress.done} de ${progress.total}` : progress.at ? `Datos de Mercado Libre al ${date(progress.at)}` : 'Leyendo ventas de Mercado Libre…'
    const head = `<style>${CSS}</style><h1>Inicio</h1>
<div class="ini-barra">
  <nav class="ini-vistas" aria-label="Apartados">${tabs.map(([k, t]) => `<a data-swap href="${esc(keep({ ver: k }))}" ${view === k ? 'aria-current="page"' : ''}>${t}</a>`).join('')}</nav>
  ${view === 'costos' ? '' : `<form method="get" action="/panel/inicio" class="ini-periodo" ${RELOAD}>${hidden('cuenta', shown.id)}${hidden('ver', view)}
    <select name="periodo" aria-label="Período" onchange="this.form.desde.hidden=this.form.hasta.hidden=this.value!=='rango'">${[...periods, ['rango', 'Elegir fechas…']].map(([k, t]) => `<option value="${k}" ${p.key === k ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <input type="date" name="desde" aria-label="Desde" value="${esc(params.get('desde') ?? '')}" ${p.key === 'rango' ? '' : 'hidden'}><input type="date" name="hasta" aria-label="Hasta" value="${esc(params.get('hasta') ?? '')}" ${p.key === 'rango' ? '' : 'hidden'}>
    </form>`}
</div>${view === 'costos' ? '' : mover}
<div class="ini-estado"${view === 'costos' ? '' : ' data-solo'}>${esc(status)}${e.pending ? ` · ${e.pending} venta(s) todavía sin el detalle de cargos` : ''} · se actualiza solo</div>${SCRIPT}`

    if (view === 'resumen') {
      // Lo de stock (familias, ventas descontadas) sólo si está el bloque de stock.
      const groups = has('groups') ? q('SELECT * FROM groups WHERE account=? ORDER BY name').all(shown.id) : []
      const recent = has('sales') ? q('SELECT group_id, units, at, returned FROM sales WHERE account=? AND at >= ?').all(shown.id, now() - 14 * D) : []
      const coverage = groups.map(g => {
        const perDay = recent.filter(x => !x.returned && x.group_id === g.id).reduce((t, x) => t + x.units, 0) / 14
        return { ...g, days: perDay ? g.stock / perDay : null }
      })
      // El período anterior, entero o hasta el mismo momento si éste no terminó. Sale del historial completo de compras: el detalle de
      // cargos empieza más tarde y un mes a medias daba subas que no eran.
      const prev = new URLSearchParams(params); prev.set('periodo', p.key); prev.set('mover', p.n - 1)
      const start = period(prev).from
      const before = q("SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS revenue FROM compras WHERE account=? AND at >= ? AND at < ? AND status IN ('paid','partially_refunded')")
        .get(shown.id, start, p.end > now() ? Math.min(p.from, start + now() - p.from) : p.from)
      const chart = economics(shown.id, dayStart(now()) - 13 * D, now() + 1).sales
      const byDay = Array.from({ length: 14 }, (_, i) => { const d = dayStart(now()) - (13 - i) * D; return { d, v: chart.filter(s => s.at >= d && s.at < d + D).reduce((t, s) => t + s.total, 0) } })
      const top = Math.max(1, ...byDay.map(x => x.v))
      const warnings = [
        ...all.filter(a => a.problem).map(a => `<b>${esc(a.name)}</b> perdió la conexión con Mercado Libre: reconectala en Ajustes.`),
        ...coverage.filter(g => g.loaded_at && !g.stock).map(g => `<b>${esc(g.name)}</b> está en 0: sus publicaciones están pausadas.`),
        ...coverage.filter(g => g.stock && g.alert_below && g.stock <= g.alert_below).map(g => `<b>${esc(g.name)}</b>: quedan ${g.stock}, por debajo de tu aviso (${g.alert_below}).`),
        ...coverage.filter(g => g.stock && g.days !== null && g.days < 3 && !(g.alert_below && g.stock <= g.alert_below)).map(g => `<b>${esc(g.name)}</b> alcanza para ~${Math.max(1, Math.round(g.days))} día(s).`),
        ...(e.missingCost ? [`${e.missingCost} venta(s) sin costo de mercadería: cargalo en <a data-swap href="${esc(keep({ ver: 'costos' }))}">Costos</a> para ver la ganancia real.`] : []),
        ...(e.missingZones.size ? [`${e.missingZones.size} localidad(es) Flex sin zona: elegila una vez en <a data-swap href="${esc(keep({ ver: 'costos' }))}">Costos</a>.`] : []),
        ...(setting('correo_error', '') ? [`El último correo no salió: ${esc(setting('correo_error', ''))}`] : []),
      ]
      return head + `
<section class="ini-cifras" aria-label="Resumen de ${esc(p.label)}">
  <div><span>Ventas</span><b>${e.sales.length}</b>${change(e.sales.length, before.n)}</div>
  <div><span>Facturado</span><b>${money(e.revenue)}</b>${change(e.revenue, before.revenue)}</div>
  <div><span>Te deja Mercado Libre</span><b>${money(e.pocket)}</b><small>${pct(e.pocket, e.revenue)} de lo facturado</small></div>
  <div class="ini-real"><span>Ganancia real</span><b>${money(e.real)}</b><small>después de todos los gastos</small></div>
</section>
<p class="ini-nota">Comparado con el período anterior${p.end > now() ? ', hasta el mismo momento' : ''}. ${esc(p.label[0].toUpperCase() + p.label.slice(1))}.</p>
<div class="ini-dos">
  <section class="ini-panel"><h2>Facturado por día</h2>
    <div class="ini-barras" role="img" aria-label="Facturado por día, últimos 14 días">${byDay.map(x => `<i style="--h:${(x.v / top).toFixed(3)}" title="${dayMonth.format(x.d)}: ${money(x.v)}"></i>`).join('')}</div>
    <div class="ini-ejes"><small>${dayMonth.format(byDay[0].d)}</small><small>hoy</small></div></section>
  <section class="ini-panel"><h2>Para saber</h2>${warnings.length ? `<ul class="ini-lista">${warnings.map(w => `<li>${w}</li>`).join('')}</ul>` : '<p class="ini-bien">Todo en orden.</p>'}</section>
</div>
${coverage.length ? `<section class="ini-panel"><h2>Stock por familia</h2><div class="ini-familias">${coverage.map(g => `<a href="/panel/stock?cuenta=${esc(shown.id)}#fam-${g.id}">
  <span>${esc(g.name)}</span><b>${g.stock}</b><small>${g.days === null ? 'sin ventas en 14 días' : g.days >= 60 ? 'más de 2 meses' : `~${Math.max(1, Math.round(g.days))} día(s)`}</small></a>`).join('')}</div></section>` : ''}
${returningSection(shown.id, params)}`
    }

    if (view === 'envios') {
      const group = groupOf(params)
      const list = e.shown.filter(s => s.kind === 'flex' || s.kind === 'dropoff')
      const groups = new Map()
      for (const s of list) {
        const k = bucket(group, s.at), g = groups.get(k) ?? { n: 0, ml: 0, carrier: 0, pays: 0, real: 0 }
        g.n += s.shared ? 0 : 1; g.ml += s.ship_seller; g.carrier += s.carrier; g.pays += s.mlPays; g.real += s.ship
        groups.set(k, g)
      }
      const total = list.reduce((t, s) => t + s.ship, 0), trips = list => list.filter(s => !s.shared).length
      const flex = list.filter(s => s.kind === 'flex'), drop = list.filter(s => s.kind === 'dropoff')
      return head + `
<form method="get" action="/panel/inicio" class="ini-filtros" role="search" ${RELOAD}>${hidden('cuenta', shown.id)}${hidden('ver', 'envios')}${hidden('periodo', p.key)}${p.n ? hidden('mover', p.n) : ''}${params.get('desde') ? hidden('desde', params.get('desde')) : ''}${params.get('hasta') ? hidden('hasta', params.get('hasta')) : ''}
  <label class="ini-buscar">Buscar<input name="q" value="${esc(params.get('q') ?? '')}" placeholder="producto o número de venta" autocomplete="off"></label>
  <label class="check"><input type="checkbox" name="log" value="flex" ${kinds.includes('flex') ? 'checked' : ''}> Flex</label>
  <label class="check"><input type="checkbox" name="log" value="dropoff" ${kinds.includes('dropoff') ? 'checked' : ''}> Drop-off</label>
  <label>Agrupar${groupSelect(group)}</label>
  <button class="secundario">Filtrar</button></form>
<section class="ini-cifras">
  <div class="ini-real"><span>Gastado en envíos</span><b>${money(total)}</b><small>${trips(list)} envío(s) · ${esc(p.label)}</small></div>
  <div><span>Flex</span><b>${money(flex.reduce((t, s) => t + s.ship, 0))}</b><small>${trips(flex)} envío(s)</small></div>
  <div><span>Drop-off</span><b>${money(drop.reduce((t, s) => t + s.ship, 0))}</b><small>${trips(drop)} envío(s)</small></div>
  <div><span>Promedio por envío</span><b>${money(list.length ? total / trips(list) : 0)}</b><small>${pct(total, list.reduce((t, s) => t + s.total, 0))} de lo facturado en esas ventas</small></div>
</section>
<section class="ini-panel"><h2>Por ${GROUPS[group]}</h2><div class="tabla"><table><tr><th>Período</th><th>Envíos</th><th>Cobra Mercado Libre</th><th>Cobra la logística</th><th>Paga Mercado Libre</th><th>Costo real</th></tr>
${[...groups].map(([k, g]) => `<tr><td>${esc(k)}</td><td>${g.n}</td><td>${money(g.ml)}</td><td>${money(g.carrier)}</td><td>${money(g.pays)}</td><td><b>${money(g.real)}</b></td></tr>`).join('') || '<tr><td colspan="6">Sin envíos en este período.</td></tr>'}</table></div></section>
<details class="ini-panel" id="ini-detalle"><summary><h2>Cada envío</h2></summary><div class="tabla"><table><tr><th>Fecha</th><th>Venta</th><th>Tipo</th><th>Cálculo</th><th>Costo real</th></tr>
${list.slice(0, 300).map(s => `<tr><td>${esc(date(s.at))}</td><td>${esc(s.items[0]?.title ?? '')}<small>${esc(s.order_id)} · ${money(s.total)}</small></td>
  <td>${s.kind === 'flex' ? `Flex<small>${esc(s.zone ?? 'zona sin elegir')} · ${esc(s.city)}</small>` : 'Drop-off'}</td>
  <td><small>${s.shared ? 'mismo envío que otra venta del carrito' : s.kind === 'flex' ? `Logística ${money(s.carrier)} − Mercado Libre ${money(s.mlPays)}` : `Mercado Libre cobra ${money(s.ship_seller)} (lista ${money(s.ship_list)})`}</small></td>
  <td><b>${money(s.ship)}</b></td></tr>`).join('') || '<tr><td colspan="5">Sin envíos.</td></tr>'}</table></div></details>`
    }

    if (view === 'paquetes') {
      // Hasta el final del período, también lo que falta salir; en «7 días» y «30 días» se suma lo que sale después de hoy.
      const list = packages(shown.id, p.from, calendar || p.key === 'rango' || p.n ? p.end : Number.MAX_SAFE_INTEGER)
      const groups = new Map()
      for (const k of list) { const name = `${weekday.format(k.day)} ${dayMonth.format(k.day)}`; groups.set(name, [...(groups.get(name) ?? []), k]) }
      const cost = ks => ks.reduce((t, k) => t + k.cost, 0)
      const costText = ks => ks.some(k => k.cost) ? money(cost(ks)) : 'sin costo'
      const count = (n, word = 'paquete') => `${n} ${word}${n === 1 ? '' : 's'}`
      // Cuántos productos hay que entregar, en total y de cada uno.
      const units = ks => ks.reduce((t, k) => t + k.items.reduce((u, i) => u + i.units, 0), 0)
      const products = ks => {
        const m = new Map()
        for (const i of ks.flatMap(k => k.items)) m.set(i.product, (m.get(i.product) ?? 0) + i.units)
        return [...m].sort((a, b) => b[1] - a[1])
      }
      const pending = units(list.filter(k => !k.out)), done = p.end <= dayStart(now()) && !pending
      const priced = list.filter(k => k.cost).length
      const unknown = list.filter(k => k.items.some(i => i.packs === undefined)).length
      return head + `
<section class="ini-cifras">
  <div class="ini-real"><span>Costo de los paquetes</span><b>${money(cost(list))}</b><small>${esc(p.label)}</small></div>
  <div><span>Productos ${done ? 'despachados' : 'a entregar'}</span><b>${units(list)}</b><small>en ${count(list.length)}${pending ? ` · ${pending} todavía sin salir` : ''}</small></div>
  <div><span>Promedio por paquete</span><b>${money(priced ? cost(list) / priced : 0)}</b>${priced < list.length ? '<small>de los que tienen costo</small>' : ''}</div>
</section>
<form method="post" action="/panel/inicio/pano" class="ini-filtros">${['cuenta', 'periodo', 'mover', 'desde', 'hasta'].map(k => k === 'cuenta' ? hidden(k, shown.id) : params.get(k) ? hidden(k, params.get(k)) : '').join('')}
  <label>Costo por paño ($)${input('costo_pano', padCost(), '0')}</label><button formaction="/panel/inicio/pano">Guardar</button></form>
<p class="ini-nota">Lo que te cuesta la mercadería, sin embalaje ni envío. Cada paquete cuenta el día que sale, no el que se compró.${unknown ? ` <span class="aviso">${count(unknown)} con productos sin costo: <a data-swap href="${esc(keep({ ver: 'costos' }))}">cargalo en Costos</a>.</span>` : ''}</p>
<section class="ini-panel">${[...groups].map(([name, ks], i) => `<details class="ini-vuelven" ${i && p.key !== 'rango' ? '' : 'open'}><summary><span><b>${esc(name)}</b> · ${count(ks.length)} · ${count(units(ks), 'producto')} · <b>${costText(ks)}</b></span></summary>
<ul class="ini-entregar">${products(ks).map(([name, n]) => `<li><b>${n}</b> × ${esc(name)}</li>`).join('')}</ul>
<div class="tabla"><table><tr><th>Paquete</th><th>Cálculo</th><th>Costo</th></tr>${ks.map(k => `<tr><td>${k.items.map(l => esc(l.title)).join('<br>')}<small>Comprado ${esc(date(k.at))} · ${{ flex: 'Flex', dropoff: 'Drop-off', full: 'Full' }[k.kind] ?? 'Sin envío'}${k.out ? '' : ' · todavía no salió'}</small></td>
  <td>${k.items.map(l => l.packs === undefined ? 'sin costo' : `${l.packs} × ${money(l.unitCost)}`).join('<br>')}</td><td><b>${costText([k])}</b></td></tr>`).join('')}</table></div></details>`).join('') || '<p>Sin paquetes en este período.</p>'}</section>`
    }

    if (view === 'ganancia') {
      const mode = ['bolsillo', 'ventas'].includes(params.get('modo')) ? params.get('modo') : 'real'
      // Ganancia de las ventas: sin los gastos por mes y por año (monotributo, luz, expensas…), que se pagan igual se venda o no.
      const custom = e.custom.filter(c => mode === 'real' || !c.fixed)
      const result = { bolsillo: 'Te queda', ventas: 'Ganancia de las ventas', real: 'Ganancia real' }[mode]
      const parts = mode === 'bolsillo'
        ? [['Comisión de Mercado Libre', e.fees.pct], ['Cargo fijo por unidad', e.fees.fixed], ['Otros cargos de Mercado Libre', e.fees.other], ['Envíos (Mercado Libre)', e.shipML], ['Retenciones', e.taxes], ...e.cuenta.map(c => [c.name, c.value]), [result, e.pocket]]
        : [['Comisión de Mercado Libre', e.fees.pct], ['Cargo fijo por unidad', e.fees.fixed], ['Otros cargos de Mercado Libre', e.fees.other], ['Envíos (Mercado Libre y logística)', e.shipML + e.carrierTotal],
          ['Retenciones', e.taxes], ...e.cuenta.map(c => [c.name, c.value]), ['Mercadería', e.cogs], ...custom.filter(c => c.value).map(c => [c.name, c.value]),
          [result, e.pocket - e.carrierTotal - e.cogs - custom.reduce((t, c) => t + c.value, 0)]]
      // Con pérdida, los gastos superan lo facturado: la torta se reparte sobre el total de gastos para cerrar el círculo.
      const total = Math.max(1, e.revenue, parts.reduce((t, [, v]) => t + Math.max(0, v), 0))
      const palette = ['#c2703d', '#d9a066', '#8f6a4a', '#6f8f8a', '#9b8fb0', '#b5838d', '#7a9e7e', '#c9b458', '#8aa1b1', '#a57c52', '#6d7f99', '#b39a7c']
      let angle = 0
      const slices = parts.filter(([, v]) => v > 0).map(([name, v], i) => {
        const last = name === result
        const color = last ? 'var(--bien)' : palette[i % palette.length]
        const from = angle; angle += v / total * 360
        return { name, v, color, from, to: angle, last }
      })
      const loss = parts.at(-1)[1] < 0
      return head + `
<div class="ini-modo" role="group" aria-label="Qué ganancia ver">
  <a data-swap href="${esc(keep({ modo: 'bolsillo' }))}" ${mode === 'bolsillo' ? 'aria-current="page"' : ''}>Lo que deja Mercado Libre</a>
  <a data-swap href="${esc(keep({ modo: 'ventas' }))}" ${mode === 'ventas' ? 'aria-current="page"' : ''}>Ganancia de las ventas</a>
  <a data-swap href="${esc(keep({ modo: null }))}" ${mode === 'real' ? 'aria-current="page"' : ''}>Ganancia real</a>
</div>
<p class="ini-nota">${mode === 'bolsillo' ? 'Lo facturado menos lo que descuenta Mercado Libre: comisión, cargo fijo, envío y retenciones. Es lo que te deposita.' : mode === 'ventas' ? 'Después de pagar comisiones, impuestos, publicidad, logística, embalaje y mercadería. No cuenta los gastos por mes o por año de Costos, como monotributo, luz y expensas.' : 'Después de pagar todo lo del negocio: Mercado Libre, logística, mercadería y los gastos de Costos. No descuenta ocio ni inversiones: eso sale de acá.'}</p>
<div class="ini-torta-zona">
  <div class="ini-torta" role="img" aria-label="Reparto de lo facturado" style="background:conic-gradient(${slices.map(s => `${s.color} ${s.from.toFixed(2)}deg ${s.to.toFixed(2)}deg`).join(',') || 'var(--linea) 0deg 360deg'}${angle < 360 ? `,var(--linea) ${angle.toFixed(2)}deg 360deg` : ''})">
    <div><small>${loss && mode !== 'bolsillo' ? 'Pérdida' : result}</small><b class="${loss ? 'aviso' : ''}">${money(parts.at(-1)[1])}</b><small>${pct(parts.at(-1)[1], e.revenue)} de ${money(e.revenue)}</small></div>
  </div>
  <div class="tabla"><table class="ini-leyenda"><tr><th>Concepto</th><th>Monto</th><th>De lo facturado</th></tr>
  <tr><td>Facturado</td><td><b>${money(e.revenue)}</b></td><td>100 %</td></tr>
  ${parts.filter(([, v], i) => v || i === parts.length - 1).map(([name, v], i, shown) => { const s = slices.find(x => x.name === name); return `<tr class="${i === shown.length - 1 ? 'ini-total' : ''}"><td><i style="background:${s?.color ?? 'transparent'}"></i>${esc(name)}</td><td>${i === shown.length - 1 ? money(v) : (v < 0 ? '+' : '') + money(-v)}</td><td>${pct(v, e.revenue)}</td></tr>` }).join('')}
  </table></div>
</div>
${e.missingCost || e.missingZones.size || e.pending ? `<p class="ini-nota aviso">${[e.missingCost ? `${e.missingCost} venta(s) sin costo de mercadería` : '', e.missingZones.size ? `${e.missingZones.size} localidad(es) Flex sin zona` : '', e.pending ? `${e.pending} venta(s) sin el detalle de cargos todavía` : ''].filter(Boolean).join(' · ')}: el resultado puede ser mayor al real. <a data-swap href="${esc(keep({ ver: 'costos' }))}">Completar en Costos</a></p>` : ''}`
    }

    // Costos: todo lo editable del cálculo.
    const families = has('groups') ? q('SELECT g.id, g.name, c.unit_cost, c.pads FROM groups g LEFT JOIN costo_familia c ON c.group_id=g.id WHERE g.account=? ORDER BY g.name').all(shown.id) : []
    const flex = tariffs().at(-1)
    const owner = (id, account) => `<select name="de_${id}" aria-label="Cuenta que lo paga"><option value="">todas</option>${accounts().map(a => `<option value="${esc(a.id)}" ${String(a.id) === account ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`
    const unknown = [...economics(shown.id, now() - 60 * D, now() + 1).missingZones.values()]
    return head + `
<form method="post" action="/panel/inicio/costos">${hidden('cuenta', shown.id)}
<section class="ini-panel"><h2>Costo de la mercadería</h2><p class="ini-nota">Lo que te cuesta una unidad de cada familia (el padre ×1). Un hijo ×4 cuenta cuatro unidades.</p>
${families.length ? `<label class="ini-pano">Costo por paño ($): cambia todas las familias que dicen cuántos paños traen${input('costo_pano', padCost(), '0')}</label><div class="tabla"><table><tr><th>Familia</th><th>Paños que trae</th><th>Costo por unidad</th></tr>${families.map(g => `<tr><td>${esc(g.name)}</td><td><input name="panos_${g.id}" type="number" min="1" max="1000" value="${g.pads || ''}" placeholder="—" aria-label="Paños que trae ${esc(g.name)}"></td><td>${g.pads ? `<b>${money(g.unit_cost)}</b>` : input('familia_' + g.id, g.unit_cost, 'sin cargar')}</td></tr>`).join('')}</table></div>` : '<p>Armá tus familias en Stock dinámico para cargar el costo de cada producto.</p>'}</section>
<section class="ini-panel"><h2>Gastos del negocio</h2><p class="ini-nota">Se reparten en el período elegido. Un gasto mensual cuenta la parte de los días que mirás. Si dejás de pagarlo, poné el último día en «Hasta»: lo anterior no cambia. Dejá el nombre vacío para borrarlo.</p>
<div class="tabla"><table><tr><th>Gasto</th><th>Monto</th><th>Cada</th><th>De</th><th>Hasta</th><th>Usar</th></tr>
${q('SELECT * FROM costos ORDER BY id').all().map(c => `<tr><td><input name="nombre_${c.id}" value="${esc(c.name)}" maxlength="60"></td><td>${input('monto_' + c.id, c.amount, '0')}</td>
  <td><select name="cada_${c.id}">${Object.entries(PER).map(([k, v]) => `<option value="${k}" ${c.per === k ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
  <td>${owner(c.id, c.account)}</td>
  <td><input type="date" name="hasta_${c.id}" value="${c.until ? ymdAR(c.until - D) : ''}" aria-label="Último día de ${esc(c.name)}"></td>
  <td><label class="check"><input type="checkbox" name="activo_${c.id}" ${c.active ? 'checked' : ''}> sí</label></td></tr>`).join('')}
<tr><td><input name="nombre_nuevo" placeholder="Nuevo gasto (por ejemplo, alquiler)" maxlength="60"></td><td>${input('monto_nuevo', 0, '0')}</td>
  <td><select name="cada_nuevo">${Object.entries(PER).map(([k, v]) => `<option value="${k}" ${k === 'mes' ? 'selected' : ''}>${v}</option>`).join('')}</select></td><td>${owner('nuevo', '')}</td><td></td><td></td></tr></table></div>
<button formaction="/panel/inicio/costos">Guardar costos</button></section></form>
<form method="post" action="/panel/inicio/envios">${hidden('cuenta', shown.id)}
<section class="ini-panel"><h2>Envíos Flex con Tornus</h2><p class="ini-nota">Si el producto sale menos de $33.000, Mercado Libre cubre el 100 % de su tarifa; desde $33.000, el 10 %. Lo que paga en cada envío se lee de Mercado Libre.</p>
<p class="ini-nota">Cargá lo que cobra Tornus por zona. Una zona vacía cuenta la tarifa de Mercado Libre: los de menos de $33.000 quedan en $0. Los envíos anteriores a la fecha no cambian.</p>
<div class="ini-tarifas">${['CABA', 'GBA 1', 'GBA 2', 'GBA 3'].map(z => `<label>${z}${input('tarifa_' + z, flex?.prices[z])}</label>`).join('')}
  <label>Desde el día<input type="date" name="desde" value="${ymdAR(flex?.from ?? now())}"></label></div>
${unknown.length ? `<h3>Localidades sin zona</h3><p class="ini-nota">Elegí la zona una sola vez; queda guardada.</p><div class="ini-tarifas">${unknown.map(c => `<label>${esc(c || 'sin localidad')}<select name="zona:${esc(c)}"><option value="">elegir…</option>${['CABA', 'GBA 1', 'GBA 2', 'GBA 3', 'Fuera de zona'].map(z => `<option>${z}</option>`).join('')}</select></label>`).join('')}</div>` : ''}
<button formaction="/panel/inicio/envios">Guardar envíos</button></section></form>`
  }

  return {
    id: 'inicio', title: 'Inicio', page, route,
    start() { sync().then(every) },
    stop() { stopped = true; clearTimeout(timer) },
    // Para las pruebas.
    sync, economics, period, returning,
  }
}

// Los filtros cargan la página entera: un portal anterior al 30/12/26 no actualizaba el contenido (y sus botones necesitan formaction).
const RELOAD = 'onsubmit="this.submit();return false"'

// La página se vuelve a leer sola cada minuto y al volver a la app, sin perder el lugar ni lo que está desplegado. Espera si se está usando un campo.
// El código corre una sola vez, al entrar a Inicio; en Costos no hay marca (data-solo) y no toca el formulario.
// Elegir en un filtro lo aplica en el momento (un calendario espera a que esté la fecha, o las dos fechas).
const SCRIPT = `<script>(() => {
  let applying
  const apply = form => {
    clearTimeout(applying)
    if (!form.isConnected || [...form.querySelectorAll('input:not([type=hidden]):not([hidden])')].some(i => !i.value)) return
    const url = new URL(form.action); url.search = new URLSearchParams(new FormData(form))
    const a = Object.assign(document.createElement('a'), { href: url, hidden: true }); a.dataset.swap = ''
    form.append(a); a.click()
  }
  document.addEventListener('change', e => {
    const form = e.target.closest('form.ini-periodo'); if (!form) return
    clearTimeout(applying)
    e.target.tagName === 'SELECT' ? apply(form) : applying = setTimeout(apply, 1200, form)
  })
  let touched = 0
  for (const type of ['input', 'focusin']) document.addEventListener(type, e => { if (e.target.closest('main input, main select')) touched = Date.now() })
  const name = d => d.querySelector('summary b, summary h2')?.textContent
  async function refresh() {
    const url = location.href
    if (document.hidden || !document.querySelector('main [data-solo]') || Date.now() - touched < 60000) return
    const r = await fetch(url).catch(() => null)
    const next = r?.ok && new DOMParser().parseFromString(await r.text(), 'text/html').querySelector('main')
    const main = document.querySelector('main')
    if (!next || location.href !== url || Date.now() - touched < 60000) return
    const open = new Map([...main.querySelectorAll('details')].map(d => [name(d), d.open]))
    for (const d of next.querySelectorAll('details')) if (open.has(name(d))) d.open = open.get(name(d))
    const y = scrollY
    main.replaceWith(next); setup(); scrollTo(0, y)
    document.dispatchEvent(new Event('panel:cambio'))
  }
  setInterval(refresh, 60000)
  document.addEventListener('visibilitychange', refresh)
})()</script>`

const CSS = `.ini-barra{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin:8px 0}
.ini-vistas,.ini-modo{display:inline-flex;border:1px solid var(--linea);border-radius:10px;overflow:hidden;background:var(--papel)}
.ini-vistas a,.ini-modo a{padding:9px 16px;color:var(--suave);text-decoration:none;font-size:14px;transition:background .15s,color .15s}
.ini-vistas a:hover,.ini-modo a:hover{color:var(--tinta)}.ini-vistas a[aria-current],.ini-modo a[aria-current]{background:var(--acento);color:#fff}
.ini-vistas a:focus-visible,.ini-modo a:focus-visible{outline:2px solid var(--acento);outline-offset:-2px}
.ini-periodo{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0}.ini-periodo select,.ini-periodo input{min-height:38px}
.ini-entregar{list-style:none;margin:4px 0 12px;padding:0;display:grid;gap:4px}.ini-entregar b{font-size:17px}
.ini-mover{display:flex;align-items:center;justify-content:center;gap:8px;margin:8px 0}.ini-mover b{min-width:190px;text-align:center;font-size:16px}
.ini-mover a,.ini-mover span{flex:0 0 44px;height:44px;display:grid;place-items:center;border:1px solid var(--linea);border-radius:10px;background:var(--papel);color:var(--acento);font-size:26px;line-height:1;text-decoration:none}
.ini-mover span{opacity:.35}.ini-mover a:focus-visible{outline:2px solid var(--acento)}
.ini-estado{color:var(--suave);font-size:13px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:4px 0 12px}
.ini-cifras{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;background:none;border:0;padding:0;margin:12px 0}
.ini-cifras>div{background:var(--papel);border:1px solid var(--linea);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:2px}
.ini-cifras span{font-size:13px;color:var(--suave)}.ini-cifras b{font-size:28px;line-height:1.15;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.ini-cifras small{font-size:12px;color:var(--suave)}.ini-cifras .ini-real b{color:var(--acento)}
.ini-cambio{font-size:12px;align-self:flex-start;padding:1px 8px;border-radius:99px;background:var(--fondo)}.ini-cambio.sube{color:var(--bien)}.ini-cambio.baja{color:var(--alerta)}
.ini-nota{color:var(--suave);font-size:13px;margin:6px 0 10px;max-width:72ch}.ini-nota.aviso{color:var(--alerta)}
.ini-dos{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}
.ini-panel{background:var(--papel);border:1px solid var(--linea);border-radius:12px;padding:16px;margin:12px 0}.ini-panel h2{margin:0 0 10px;font-size:16px}
details.ini-panel summary h2{margin:0}
.ini-barras{display:flex;align-items:flex-end;gap:4px;height:120px}
.ini-barras i{flex:1;height:max(2px,calc(var(--h)*100%));background:color-mix(in srgb,var(--acento) 70%,var(--linea));border-radius:3px 3px 0 0;transition:filter .15s}
.ini-barras i:hover{filter:brightness(1.15)}.ini-ejes{display:flex;justify-content:space-between;color:var(--suave)}
.ini-lista{margin:0;padding-left:18px}.ini-lista li{margin:4px 0}.ini-bien{color:var(--bien)}
.ini-filtro{margin:0 0 8px;flex-wrap:wrap}.ini-exportar{margin-left:auto;font-size:14px;white-space:nowrap}.ini-vuelven{border-top:1px solid var(--linea);padding:8px 0}.ini-vuelven summary{cursor:pointer;padding:6px 0;font-size:15px}
.ini-recorridos{list-style:none;margin:4px 0 0;padding:0;display:grid;gap:6px}
.ini-recorridos>li{display:grid;grid-template-columns:minmax(140px,220px) minmax(0,1fr);gap:12px;align-items:center;padding:8px 0;border-top:1px dashed var(--linea)}
.ini-quien{display:flex;flex-direction:column;min-width:0}.ini-quien b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ini-quien small{color:var(--suave);font-size:13px}
.ini-linea{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;row-gap:10px}.ini-linea li{display:flex;align-items:flex-start}
.ini-hito{display:flex;flex-direction:column;align-items:center;gap:4px;min-width:62px}
.ini-hito i{width:30px;height:30px;border:2px solid var(--tinta);border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:13px;font-weight:600;background:var(--papel)}
.ini-hito small{font-size:12px;color:var(--suave);white-space:nowrap;font-variant-numeric:tabular-nums}
.ini-tramo{width:76px;margin:-3px -8px 0;display:flex;flex-direction:column;align-items:center;font-size:12px;color:var(--suave);white-space:nowrap}
.ini-tramo::after{content:'';display:block;width:100%;height:2px;background:var(--tinta);opacity:.55;margin-top:2px}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.ini-familias{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px}
.ini-familias a{display:flex;flex-direction:column;padding:10px 12px;border:1px solid var(--linea);border-radius:10px;color:var(--tinta);text-decoration:none;transition:border-color .15s}
.ini-familias a:hover{border-color:var(--acento)}.ini-familias span{font-size:13px;color:var(--suave);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ini-familias b{font-size:22px;font-variant-numeric:tabular-nums}.ini-familias small{color:var(--suave);font-size:12px}
.ini-panel td input{box-sizing:border-box;min-width:0}.ini-pano{display:block;max-width:420px;margin:0 0 12px}.ini-pano input{display:block;margin-top:4px;font-size:18px}
.ini-filtros{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:end;margin:8px 0}.ini-buscar{flex:1 1 240px}
.ini-modo{margin:8px 0}
.ini-torta-zona{display:grid;grid-template-columns:minmax(220px,300px) minmax(0,1fr);gap:24px;align-items:center}
.ini-torta{aspect-ratio:1;border-radius:50%;display:grid;place-items:center;box-shadow:0 1px 0 var(--linea)}
.ini-torta>div{width:62%;aspect-ratio:1;border-radius:50%;background:var(--fondo);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:2px;padding:8px}
.ini-torta b{font-size:24px;font-variant-numeric:tabular-nums}.ini-torta small{font-size:12px;color:var(--suave)}
.ini-leyenda td:first-child{display:flex;align-items:center;gap:8px}.ini-leyenda i{width:12px;height:12px;border-radius:3px;flex:none}
.ini-leyenda td:nth-child(2),.ini-leyenda td:nth-child(3){font-variant-numeric:tabular-nums;white-space:nowrap}.ini-total td{font-weight:700;border-top:2px solid var(--linea)}
.ini-tarifas{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:8px 0}
.ini-panel h3{font-size:14px;margin:14px 0 4px}
@media (max-width:720px){.ini-recorridos>li{grid-template-columns:1fr;gap:6px}.ini-torta-zona{grid-template-columns:1fr}.ini-torta{width:240px;margin:0 auto}.ini-cifras b{font-size:24px}.ini-vistas,.ini-modo{width:100%}.ini-vistas a,.ini-modo a{flex:1;text-align:center;padding:9px 6px}
  .ini-leyenda tr{flex-wrap:nowrap}main .ini-leyenda td[data-l]::before{display:none}.ini-leyenda td{flex:0 0 auto;text-align:right}.ini-leyenda td:nth-child(3){width:52px}
  .ini-leyenda td:first-child{display:flex;flex:1 1 auto;text-align:left}.ini-torta b{font-size:20px}}`
