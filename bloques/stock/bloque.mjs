// Bloque «Stock dinámico»: cada venta de Mercado Libre baja el stock de su familia de publicaciones.
// Una familia es un stock compartido: el padre (×1) muestra el stock y cada hijo ×N muestra stock ÷ N.
// Recibe orders_v2 por webhook y además revisa cada X minutos las órdenes cambiadas (respaldo).
export default function stock(ctx) {
  const { db, ml, mlUrgent, itemsByIds, catalog, setting, save, tx, now, log, notify, esc, int, norm, origin, date, queue, mailReady } = ctx
  db.exec(`
    CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0, loaded INTEGER NOT NULL DEFAULT 0, loaded_at INTEGER NOT NULL DEFAULT 0,
      alert_below INTEGER NOT NULL DEFAULT 0, alerted INTEGER NOT NULL DEFAULT 0, problem TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS listings(account TEXT NOT NULL, item TEXT NOT NULL, variation TEXT NOT NULL DEFAULT '',
      group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE, factor INTEGER NOT NULL CHECK(factor BETWEEN 1 AND 10),
      title TEXT NOT NULL DEFAULT '', thumb TEXT NOT NULL DEFAULT '', product TEXT NOT NULL DEFAULT '', mlfamily TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(account, item, variation));
    CREATE TABLE IF NOT EXISTS backups(id INTEGER PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sales(account TEXT NOT NULL, order_id TEXT NOT NULL, group_id INTEGER NOT NULL, group_name TEXT NOT NULL,
      units INTEGER NOT NULL, before INTEGER NOT NULL, after INTEGER NOT NULL, at INTEGER NOT NULL, returned INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account, order_id, group_id));
    CREATE TABLE IF NOT EXISTS fixy(sku TEXT PRIMARY KEY, seen INTEGER NOT NULL, at INTEGER NOT NULL);
    -- SQLite reusa el id de la última familia: al borrarla (también al quitar la cuenta) sus ventas abiertas quedan con id
    -- negativo, sin familia, y una cancelación vieja nunca suma a otra. Importar una familia del mismo nombre las vuelve a enlazar.
    -- OR REPLACE: si ya había una venta sin familia con ese id (de otra familia borrada antes), queda la más nueva.
    CREATE TRIGGER IF NOT EXISTS familia_borrada AFTER DELETE ON groups BEGIN
      UPDATE OR REPLACE sales SET group_id=-OLD.id WHERE group_id=OLD.id AND returned<>1; END;
    -- Las familias borradas antes del disparador dejaron ventas abiertas con su id.
    UPDATE OR IGNORE sales SET group_id=-group_id WHERE group_id>0 AND returned<>1 AND group_id NOT IN (SELECT id FROM groups);
  `)
  const q = sql => db.prepare(sql)
  const version = 'v' + now().toString(36) // los archivos de Etiquetas se renuevan en cada reinicio
  // Id fijo de cada familia: viaja en las copias y en sus ventas, así restaurar reenlaza aunque se haya renombrado.
  if (!q("SELECT 1 FROM pragma_table_info('groups') WHERE name='uid'").get()) db.exec(`
    ALTER TABLE groups ADD COLUMN uid TEXT NOT NULL DEFAULT '';
    UPDATE groups SET uid=lower(hex(randomblob(16)));
    ALTER TABLE sales ADD COLUMN group_uid TEXT NOT NULL DEFAULT '';
    UPDATE sales SET group_uid=COALESCE((SELECT uid FROM groups WHERE id=sales.group_id), '');`)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS familia_id AFTER INSERT ON groups WHEN NEW.uid='' BEGIN
      UPDATE groups SET uid=lower(hex(randomblob(16))) WHERE id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS venta_familia_id AFTER INSERT ON sales WHEN NEW.group_uid='' BEGIN
      UPDATE sales SET group_uid=COALESCE((SELECT uid FROM groups WHERE id=NEW.group_id), '') WHERE rowid=NEW.rowid; END;`)
  for (const column of ['thumb', 'product', 'mlfamily', 'sku']) {
    if (!q("SELECT 1 FROM pragma_table_info('listings') WHERE name=?").get(column)) db.exec(`ALTER TABLE listings ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
  }
  const enqueue = queue()
  const listing = q('SELECT group_id, factor FROM listings WHERE account=? AND item=? AND variation=?')
  const groupRow = q('SELECT * FROM groups WHERE id=?')
  // returned: 0 = vendida, 1 = volvió al stock, 2 = devolución en camino (se suma cuando llega al depósito).
  if (!q("SELECT 1 FROM pragma_table_info('sales') WHERE name='return_checked'").get()) db.exec('ALTER TABLE sales ADD COLUMN return_checked INTEGER NOT NULL DEFAULT 0')
  // Faltan en el depósito: lo que la familia tenía de más que Fixy al bajarla a Fixy (una cancelación ya preparada que
  // no se reingresó, una unidad rota o perdida). Una subida de Fixy que no pasa de eso es un reingreso y lo descuenta;
  // una más grande es mercadería nueva y no lo borra.
  if (!q("SELECT 1 FROM pragma_table_info('groups') WHERE name='missing'").get()) db.exec('ALTER TABLE groups ADD COLUMN missing INTEGER NOT NULL DEFAULT 0')
  const leftWarehouse = async (api, account, order) => {
    if (!order.shipping?.id) return false
    const s = await api(account, `/shipments/${order.shipping.id}`)
    return ['shipped', 'delivered', 'not_delivered'].includes(s?.status)
  }

  // Vuelve al stock lo de una cancelación sin despachar, sin pasar lo último que informó Fixy: si el depósito ya la había
  // preparado, falta hasta que la reingrese (21/12: Mercado Libre mostró 3 durante un minuto con 1 en el depósito).
  function volver(g, n) {
    const tope = viaFixy(g.id) ? q('SELECT MIN(f.seen) AS n FROM listings l JOIN fixy f ON f.sku=l.sku WHERE l.group_id=? AND l.factor=1').get(g.id).n : Infinity
    const to = Math.max(g.stock, Math.min(g.stock + n, tope)), falta = g.stock + n - to
    q('UPDATE groups SET stock=?, missing=missing+? WHERE id=?').run(to, falta, g.id)
    return `+${to - g.stock} u · stock ${g.stock} → ${to}${falta ? ` · ${falta} u esperan que Fixy las reingrese` : ''}`
  }

  // fast: la venta llegó por aviso y sus consultas pasan antes que el trabajo de fondo.
  async function processOrder(account, orderId, found = null, fast = false) {
    const api = fast ? mlUrgent : ml
    const order = found ?? await api(account, `/orders/${orderId}`)
    if (String(order?.seller?.id) !== account) return
    const units = new Map()
    for (const line of order.order_items ?? []) {
      const hit = listing.get(account, String(line.item?.id), String(line.item?.variation_id ?? ''))
      if (hit && Number.isSafeInteger(line.quantity) && line.quantity > 0) units.set(hit.group_id, (units.get(hit.group_id) ?? 0) + line.quantity * hit.factor)
    }
    const touched = []
    if (units.size && ['paid', 'partially_refunded'].includes(order.status) && !(order.tags ?? []).includes('fraud_risk_detected')) {
      const closed = Date.parse(order.date_closed ?? order.date_created)
      for (const [groupId, n] of units) {
        // Sin dobles descuentos: la venta queda registrada en la misma transacción que baja el stock.
        const applied = tx(() => {
          const g = groupRow.get(groupId)
          // El stock cargado ya no incluye las ventas anteriores a la carga.
          if (!g || !g.loaded_at || !(closed >= g.loaded_at)) return null
          const after = Math.max(0, g.stock - n)
          if (!q('INSERT OR IGNORE INTO sales(account, order_id, group_id, group_name, units, before, after, at) VALUES(?,?,?,?,?,?,?,?)').run(account, String(orderId), groupId, g.name, n, g.stock, after, closed).changes) return null
          q('UPDATE groups SET stock=? WHERE id=?').run(after, groupId)
          return { g, after }
        })
        if (applied) {
          log(`venta ${orderId} · cuenta ${account} · ${applied.g.name} · −${n} u · stock ${applied.g.stock} → ${applied.after}`)
          touched.push(groupId)
        }
      }
    } else if (order.status === 'cancelled') {
      const open = q('SELECT group_id, group_name, units, before - after AS debitado FROM sales WHERE account=? AND order_id=? AND returned=0').all(account, String(orderId))
      if (!open.length) return
      if (await leftWarehouse(api, account, order)) {
        q('UPDATE sales SET returned=2, return_checked=0 WHERE account=? AND order_id=? AND returned=0').run(account, String(orderId))
        log(`venta ${orderId} · cancelada después de salir del depósito: devolución en camino, se suma cuando llegue al depósito`)
        return
      }
      for (const sale of open) {
        const back = tx(() => {
          const g = groupRow.get(sale.group_id)
          if (!q('UPDATE sales SET returned=1 WHERE account=? AND order_id=? AND group_id=? AND returned=0').run(account, String(orderId), sale.group_id).changes) return null
          // Sin familia, el aviso queda cerrado: sumarlas a mano es la única vía (restaurar la familia ya no las vuelve a sumar).
          if (!g) { log(`venta ${orderId} · cancelada, pero su familia «${sale.group_name}» ya no existe: sumá ${sale.debitado} u a mano`); return null }
          // Devuelve lo que se descontó de verdad: si la venta recortó en 0, units es más que lo descontado (como el canal web).
          return { name: g.name, detalle: volver(g, sale.debitado) }
        })
        if (back) {
          log(`venta ${orderId} · cancelada sin despachar · ${back.name} · ${back.detalle}`)
          touched.push(sale.group_id)
        }
      }
    }
    // Tras una venta sólo se baja: con dos ventas seguidas, procesar la primera no reactiva lo que ML ya agotó.
    for (const groupId of touched) await syncGroup(groupId, fast, order.status !== 'cancelled')
  }

  // Devoluciones en camino: suman al stock cuando llegan al depósito del vendedor. Con reclamo, cuando el tramo
  // hacia la dirección del vendedor figura entregado (también devoluciones parciales); sin reclamo, cuando el envío
  // figura devuelto (not_delivered/returned). Se revisa cada 6 horas en la ronda.
  // ponytail: sin confirmar contra el stock de Fixy; sumar esa comprobación cuando su API informe unidades.
  async function arrivedUnits(account, orderId) {
    const claims = (await ml(account, `/post-purchase/v1/claims/search?order_id=${orderId}`).catch(() => null))?.data ?? []
    for (const c of claims) {
      for (const r of [await ml(account, `/post-purchase/v2/claims/${c.id}/returns`).catch(() => null)].flat().filter(Boolean)) {
        const leg = (r.shipments ?? []).find(s => s.destination?.name === 'seller_address')
        if (leg?.status !== 'delivered') continue
        if (r.subtype !== 'return_partial' || !r.orders?.length) return null // devolución total: vuelve todo lo vendido
        const units = new Map()
        for (const o of r.orders) {
          const hit = listing.get(account, String(o.item_id), String(o.variation_id ?? ''))
          if (hit) units.set(hit.group_id, (units.get(hit.group_id) ?? 0) + (Number(o.return_quantity) || 0) * hit.factor)
        }
        return units
      }
    }
    const order = await ml(account, `/orders/${orderId}`)
    if (order?.shipping?.id) {
      const s = await ml(account, `/shipments/${order.shipping.id}`)
      if (s?.status === 'not_delivered' && s?.substatus === 'returned') return null
    }
    return false
  }
  // Familia conectada a Fixy: sus ingresos (también las devoluciones que llegan al depósito) los suma Fixy.
  // En instalaciones con canal web, cada vendedor necesita su propio token de Fixy.
  const fixyToken = account => process.env[`FIXY_API_TOKEN_${account}`] || (ctx.channelAccount ? undefined : process.env.FIXY_API_TOKEN)
  // Si Fixy no se lee hace 2 días está desconectado: las devoluciones y cancelaciones vuelven al stock sin esperarlo.
  const viaFixy = groupId => !!fixyToken(groupRow.get(groupId)?.account) &&
    !!q('SELECT 1 FROM listings l JOIN fixy f ON f.sku=l.sku WHERE l.group_id=? AND l.factor=1 AND f.at > ?').get(groupId, now() - 2 * 86400000)
  async function creditReturn(account, orderId, partial = null) {
    const rows = q('SELECT * FROM sales WHERE account=? AND order_id=? AND returned=2').all(account, String(orderId))
    let added = 0
    for (const sale of rows) {
      const fixy = viaFixy(sale.group_id)
      const units = fixy ? 0 : partial ? Math.min(sale.units, partial.get(sale.group_id) ?? 0) : sale.units
      const g = tx(() => {
        const row = groupRow.get(sale.group_id)
        if (!q('UPDATE sales SET returned=1 WHERE account=? AND order_id=? AND group_id=? AND returned=2').run(account, String(orderId), sale.group_id).changes) return null
        if (!row) { log(`venta ${orderId} · devolución recibida, pero su familia «${sale.group_name}» ya no existe: sumá ${partial ? 'las unidades que volvieron' : `${sale.units} u`} a mano`); return null }
        if (units) q('UPDATE groups SET stock=stock+? WHERE id=?').run(units, row.id)
        return row
      })
      if (g) {
        added += units
        log(`venta ${orderId} · devolución recibida · ${g.name} · ${fixy ? 'la suma Fixy cuando la ingresa' : `+${units} u · stock ${g.stock} → ${g.stock + units}`}`)
        await syncGroup(g.id)
      }
    }
    return added
  }
  async function checkReturns(account) {
    const orders = q('SELECT DISTINCT order_id FROM sales WHERE account=? AND returned=2 AND return_checked < ?').all(account, now() - 6 * 3600000)
    for (const { order_id } of orders) {
      const arrived = await arrivedUnits(account, order_id).catch(e => { log(`devolución ${order_id} · ${e.message}`); return false })
      if (arrived !== false) await creditReturn(account, order_id, arrived)
      // Lo que sigue en camino (o sin familia) se vuelve a consultar en 6 h, no en cada ronda.
      q('UPDATE sales SET return_checked=? WHERE account=? AND order_id=? AND returned=2').run(now(), account, order_id)
    }
  }

  // Familias de una cuenta en el formato de «Importar»: sirve de exportación y de copia automática.
  const familiesOf = account => ({ cuenta: account, exportado: new Date(now()).toISOString(), consultado: Math.floor(now() / 1000),
    grupos: q('SELECT * FROM groups WHERE account=? ORDER BY name').all(account).map(g => ({
      id: g.uid, grupo: g.name, packs_disponibles: g.stock, avisar_con: g.alert_below,
      vinculos: q('SELECT item, variation, factor FROM listings WHERE group_id=? ORDER BY factor, item').all(g.id)
        .map(l => ({ aviso: l.item, variante: l.variation || null, factor: l.factor })) })) })
  // Antes de borrar o pisar algo se guarda una copia (las últimas 30 por cuenta).
  const snapshot = (account, reason) => {
    if (!q('SELECT 1 FROM groups WHERE account=?').get(account)) return
    q('INSERT INTO backups(account, at, reason, data) VALUES(?,?,?,?)').run(account, now(), reason, JSON.stringify(familiesOf(account)))
    q('DELETE FROM backups WHERE account=? AND id NOT IN (SELECT id FROM backups WHERE account=? ORDER BY id DESC LIMIT 30)').run(account, account)
  }

  // Deja cada aviso con floor(stock / factor). Corre después de cada venta y en cada ronda:
  // un aviso perdido o una baja manual en Mercado Libre se corrige sola (con soloBajar, una suba queda como problema).
  // soloBajar (la ronda de respaldo): una venta que entra mientras corre la ronda ya bajó el aviso en ML pero todavía no
  // está contada; si la ronda subiera, reactivaría un aviso agotado. ponytail: si una subida legítima falló, queda baja
  // hasta el próximo evento de esa familia (nunca sobrevende).
  async function syncGroup(groupId, fast = false, soloBajar = false) {
    const api = fast ? mlUrgent : ml
    const g = groupRow.get(groupId)
    // Sin stock cargado no se toca nada: si no, los avisos recién vinculados quedarían en 0.
    if (!g?.loaded_at) return
    const rows = q('SELECT rowid AS rid, * FROM listings WHERE group_id=?').all(groupId)
    const ids = [...new Set(rows.map(r => r.item))]
    const read = fast ? (await Promise.all(Array.from({ length: Math.ceil(ids.length / 20) }, (_, i) => api(g.account, `/items/bulk?ids=${ids.slice(i * 20, i * 20 + 20).join(",")}`))))
      .flat().filter(e => e?.status_code === 200 && e.body).map(e => e.body) : await itemsByIds(g.account, ids)
    const items = new Map(read.map(it => [it.id, it]))
    const problems = []
    const products = new Map()
    let changed = 0
    // En la ronda y tras una venta no se sube (puede haber otra venta en camino): queda a la vista hasta guardar la familia.
    const sinSubir = (r, actual) => soloBajar && Math.floor(g.stock / r.factor) > actual &&
      problems.push(`${r.item}: Mercado Libre muestra ${actual} y el panel ${Math.floor(g.stock / r.factor)}; tocá «Guardar cantidades» para subirlo`)
    const write = async (r, path) => {
      try { await api(g.account, path, 'PUT', { available_quantity: Math.floor(g.stock / r.factor) }); changed++ } catch (e) { problems.push(`${r.item}: ${e.message}`) }
    }
    for (const r of rows) {
      const item = items.get(r.item)
      const thumb = String(item?.secure_thumbnail || item?.thumbnail || '').replace(/^http:/, 'https:')
      // SKU del vendedor (el de Fixy): el de la variante si la hay, si no el del aviso.
      const own = r.variation ? item?.variations?.find(x => String(x.id) === r.variation) : item
      const sku = String(own?.seller_custom_field || own?.attributes?.find(a => a.id === 'SELLER_SKU')?.value_name || '').trim().slice(0, 100)
      // family_id: los productos de una misma publicación con variantes (por ejemplo 10 y 80 paños).
      if (item && (!r.title || r.thumb !== thumb || r.product !== String(item.user_product_id ?? '') || r.mlfamily !== String(item.family_id ?? '') || r.sku !== sku)) {
        q('UPDATE listings SET title=?, thumb=?, product=?, mlfamily=?, sku=? WHERE account=? AND item=? AND variation=?')
          .run(String(item.title ?? r.item).slice(0, 120), thumb, String(item.user_product_id ?? ''), String(item.family_id ?? ''), sku, r.account, r.item, r.variation)
      }
      const target = Math.floor(g.stock / r.factor)
      if (!item || String(item.seller_id) !== g.account) { problems.push(`${r.item}: no se pudo leer`); continue }
      if (!r.variation && item.variations?.length) { problems.push(`${r.item}: tiene variantes; vinculá cada variante, no la publicación`); continue }
      if (r.variation) {
        const v = item.variations?.find(x => String(x.id) === r.variation)
        if (!v) { problems.push(`${r.item}: la variante ${r.variation} ya no existe`); continue }
        if (v.available_quantity !== target && !sinSubir(r, v.available_quantity)) await write(r, `/items/${r.item}/variations/${r.variation}`)
        continue
      }
      // Los avisos del mismo User Product comparten stock: se escribe una vez, en la dirección de venta
      // del vendedor y con su versión. Full lo maneja Mercado Libre y no se toca.
      const product = item.user_product_id
      if (!product) {
        if (item.shipping?.logistic_type === 'fulfillment') problems.push(`${r.item}: es Full, Mercado Libre maneja su stock`)
        else if (item.available_quantity !== target && !sinSubir(r, item.available_quantity)) await write(r, `/items/${r.item}`)
        continue
      }
      // El mismo User Product en dos familias: escribe la que lo vinculó primero; la otra queda con el problema a la vista.
      if (q('SELECT 1 FROM listings l JOIN groups o ON o.id=l.group_id WHERE l.account=? AND l.product=? AND l.group_id<>? AND l.rowid<? AND o.loaded_at>0').get(g.account, product, groupId, r.rid)) { problems.push(`${r.item}: comparte producto con un aviso de otra familia; no se escribe`); continue }
      if (products.has(product)) {
        if (products.get(product) !== target) problems.push(`${r.item}: comparte producto con otro aviso de distinto factor`)
        continue
      }
      products.set(product, target)
      try {
        const stock = await api(g.account, `/user-products/${product}/stock`)
        const own = (stock?.locations ?? []).filter(l => l.type === 'selling_address')
        if ((stock?.locations ?? []).some(l => l.type === 'seller_warehouse')) problems.push(`${r.item}: tiene varios depósitos; todavía no se escriben`)
        else if (own.length !== 1) problems.push(`${r.item}: sin stock propio en la dirección de venta (¿Full?)`)
        else if (own[0].quantity !== target && !sinSubir(r, own[0].quantity)) {
          await api(g.account, `/user-products/${product}/stock/type/selling_address`, 'PUT', { quantity: target }, stock.version)
          changed++
        }
      } catch (e) { problems.push(`${r.item}: ${e.message}`) }
    }
    q('UPDATE groups SET problem=? WHERE id=?').run(problems.join(' · '), groupId)
    if (changed) log(`${g.name} · stock ${g.stock} · ${changed} aviso(s) actualizados`)
    for (const p of problems) log(`${g.name} · ${p}`)
    await alert(groupId)
  }

  async function alert(groupId) {
    const g = groupRow.get(groupId)
    if (!g?.alert_below) return
    if (g.stock > g.alert_below) {
      if (g.alerted) q('UPDATE groups SET alerted=0 WHERE id=?').run(groupId)
      return
    }
    if (g.alerted) return
    if (!await notify(`Stock bajo: ${g.name}`, `${g.name} tiene ${g.stock} unidades (aviso configurado en ${g.alert_below}).\n\n${origin}/panel/stock\n`)) return
    q('UPDATE groups SET alerted=1 WHERE id=?').run(groupId)
    log(`${g.name} · stock ${g.stock}: correo de stock bajo enviado`)
  }

  // Fixy (fixyToken): si el depósito informa más unidades del SKU de un padre (×1), la diferencia se suma
  // a su familia y los avisos se actualizan. Las bajas de Fixy no se restan (las ventas ya bajan el stock desde
  // Mercado Libre, y Fixy descuenta recién al preparar), pero la familia nunca queda por encima de Fixy: si Fixy tiene
  // menos, baja a lo que tiene Fixy (una cancelación ya preparada, una unidad rota o faltante). Sin esto, Mercado Libre
  // vende una unidad que el depósito no despacha (20/12). La primera lectura de cada SKU marca desde dónde contar.
  // ponytail: un ingreso y un despacho en la misma ronda se compensan (suma de menos, nunca de más); medir por
  // movimientos si Fixy los publica.
  async function fixyRound() {
    const bySku = new Map()
    for (const r of parents.all()) bySku.set(r.sku, [...(bySku.get(r.sku) ?? []), r])
    for (const [sku, rows] of bySku) if (rows.length > 1) { log(`Fixy · ${sku} es padre en varias familias: no se suma`); bySku.delete(sku) }
    const byToken = new Map()
    for (const [sku, [r]] of bySku) {
      const token = fixyToken(r.account)
      if (token) byToken.set(token, [...(byToken.get(token) ?? []), sku])
    }
    for (const [token, skus] of byToken) {
      try { await fixyAccount(token, skus, sku => bySku.get(sku)?.[0]?.group_id) } catch (e) { log(`error · stock de Fixy · ${e.message}`) }
    }
  }
  async function fixyAccount(token, skus, groupOf) {
    // ponytail: hasta 100 SKU por consulta (límite de Fixy); paginar si alguna vez hay más padres.
    const response = await fetch((process.env.FIXY_API_URL || 'https://argentina.fixylogistica.com/api/v2') + '/consultarStock', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ api_token: token, skus: skus.slice(0, 100) }) })
    const data = await response.json().catch(() => null)
    if (!response.ok || data?.status !== 'ok' || !Array.isArray(data.data)) throw new Error(`Fixy respondió ${response.status}`)
    for (const row of data.data) {
      const sku = String(row?.articulo_sku ?? ''), units = row?.stock_actual
      const groupId = skus.includes(sku) && groupOf(sku)
      if (!groupId || !Number.isSafeInteger(units) || units < 0) continue
      const up = tx(() => {
        const seen = q('SELECT seen FROM fixy WHERE sku=?').get(sku)?.seen
        q('INSERT INTO fixy(sku, seen, at) VALUES(?,?,?) ON CONFLICT(sku) DO UPDATE SET seen=excluded.seen, at=excluded.at').run(sku, units, now())
        const g = groupRow.get(groupId), n = Math.max(0, units - (seen ?? units)), to = Math.min(units, g.stock + n)
        if (to === g.stock) return null
        q('UPDATE groups SET stock=?, missing=max(0, missing + ?) WHERE id=?').run(to, n ? (n <= g.missing ? -n : 0) : g.stock - to, groupId)
        return { g, n, to }
      })
      if (up) {
        log(up.n ? `Fixy · ${sku} · ingreso +${up.n} · ${up.g.name} · stock ${up.g.stock} → ${up.to}`
          : `Fixy · ${sku} · el depósito tiene ${units} y el panel ${up.g.stock} · ${up.g.name} · stock ${up.g.stock} → ${up.to}`)
        await syncGroup(groupId)
      }
    }
  }

  // SKU de los padres (×1) con stock cargado: el de Fixy, que comparten la tienda web y la cuenta de Mercado Libre.
  const parents = q("SELECT DISTINCT l.sku, l.group_id, g.account, g.stock FROM listings l JOIN groups g ON g.id=l.group_id WHERE l.factor=1 AND l.sku<>'' AND g.loaded_at>0")
  // Un SKU padre de una sola familia (si está en varias, no se sabe a cuál descontar).
  const single = account => {
    const rows = parents.all().filter(r => r.account === account)
    return rows.filter(r => rows.filter(x => x.sku === r.sku).length === 1)
  }

  // Canal web (/canal/stock/...): la tienda vende del mismo stock. Cada venta queda en `sales` como «web:<pedido>»,
  // con la misma regla que las de Mercado Libre: una sola vez por pedido y la cancelación vuelve una sola vez.
  // La tienda cancela sólo lo que no salió del depósito; lo que vuelve después lo suma Fixy al ingresarlo.
  async function channel({ method, path, data, account }) {
    if (!q('SELECT 1 FROM accounts WHERE id=? AND active=1').get(account)) {
      return { status: 503, body: { error: 'Cuenta del canal sin conexión activa' } }
    }
    // Saldo por SKU y los pedidos web anotados en los últimos 40 días: la tienda reenvía sólo lo que falta.
    if (method === 'GET' && path === '/canal/stock/saldo') return { body: { saldos: single(account).map(r => ({ sku: r.sku, stock: r.stock })),
      pedidos: q("SELECT substr(order_id, 5) AS pedido, MIN(returned)=1 AS cancelado FROM sales WHERE account=? AND order_id LIKE 'web:%' AND at >= ? GROUP BY order_id ORDER BY MIN(at)")
        .all(account, now() - 40 * 86400000).map(r => ({ pedido: r.pedido, cancelado: !!r.cancelado })) } }
    if (method !== 'POST' || !['/canal/stock/venta', '/canal/stock/cancelacion'].includes(path)) return null
    const sale = path.endsWith('/venta')
    const pedido = String(data?.pedido ?? '')
    const items = sale ? data?.items : []
    if (!/^[\w-]{1,80}$/.test(pedido) || !Array.isArray(items) || items.length > 50 ||
      !items.every(i => typeof i?.sku === 'string' && Number.isSafeInteger(i.unidades) && i.unidades > 0 && i.unidades <= 1e6)) {
      return { status: 400, body: { error: 'Pedido inválido' } }
    }
    const order = 'web:' + pedido
    const touched = []
    if (sale) {
      const bySku = new Map(single(account).map(r => [r.sku, r.group_id]))
      const units = new Map()
      for (const i of items) if (bySku.has(i.sku)) units.set(bySku.get(i.sku), (units.get(bySku.get(i.sku)) ?? 0) + i.unidades)
      tx(() => {
        // Ya registrada (también si se canceló): no vuelve a descontar.
        if (q('SELECT 1 FROM sales WHERE account=? AND order_id=?').get(account, order)) return
        for (const [groupId, n] of units) {
          const g = groupRow.get(groupId)
          if (!g) continue
          const after = Math.max(0, g.stock - n)
          q('INSERT INTO sales(account, order_id, group_id, group_name, units, before, after, at) VALUES(?,?,?,?,?,?,?,?)').run(g.account, order, groupId, g.name, n, g.stock, after, now())
          q('UPDATE groups SET stock=? WHERE id=?').run(after, groupId)
          if (n > g.stock) log(`venta ${order} · ${g.name} · faltaban ${n - g.stock} u: revisar`)
          log(`venta ${order} · ${g.name} · −${n} u · stock ${g.stock} → ${after}`)
          touched.push(groupId)
        }
      })
    } else {
      tx(() => {
        for (const s of q('SELECT group_id, group_name, before-after AS debitado FROM sales WHERE account=? AND order_id=? AND returned=0').all(account, order)) {
          const g = groupRow.get(s.group_id)
          q('UPDATE sales SET returned=1 WHERE account=? AND order_id=? AND group_id=?').run(account, order, s.group_id)
          if (!g) { log(`venta ${order} · cancelada, pero su familia «${s.group_name}» ya no existe: sumá ${s.debitado} u a mano`); continue }
          log(`venta ${order} · cancelada sin despachar · ${g.name} · ${volver(g, s.debitado)}`)
          touched.push(g.id)
        }
      })
    }
    for (const groupId of touched) enqueue(`grupo ${groupId} por la web`, () => syncGroup(groupId, true, !!sale))
    return { body: { aplicado: touched.length > 0 } }
  }

  // Las opciones de compra de un producto comparten su stock: si una está en una familia, las demás entran solas con el mismo factor
  // (también las que se crean después). Sin esto sus ventas no descontaban. Se releen las ventas desde que se cargó el stock.
  async function linkOptions(account) {
    const known = new Map(q("SELECT product, group_id, factor FROM listings WHERE account=? AND product<>'' AND variation='' ORDER BY rowid DESC").all(account).map(r => [r.product, r]))
    if (!known.size) return
    for (const c of await catalog(account)) {
      const f = !c.variation && c.status !== 'closed' && known.get(c.product)
      if (!f || listing.get(account, c.id, '')) continue
      tx(() => {
        const g = groupRow.get(f.group_id)
        if (!g) return
        q('INSERT INTO listings(account, item, variation, group_id, factor, title, thumb, product, mlfamily) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(account, c.id, '', g.id, f.factor, c.title.slice(0, 120), c.thumb, c.product, c.mlfamily)
        if (g.loaded_at) q('UPDATE accounts SET checked_until=MIN(checked_until, ?) WHERE id=?').run(Math.max(g.loaded_at, now() - 30 * 86400000), account)
        log(`${c.id} · opción de compra vinculada sola a «${g.name}» ×${f.factor}`)
      })
    }
  }
  // Las ventas que llegan por aviso no esperan a que termine la ronda: se atienden entre una familia y otra.
  const waiting = new Map()
  async function attend() {
    for (const [key, [account, order]] of waiting) {
      waiting.delete(key)
      try { await processOrder(account, order, null, true) } catch (e) { log(`error · orden ${key} · ${e.message}`) }
    }
  }

  // Ronda de respaldo: trae las órdenes cambiadas desde la última ronda y corrige todos los avisos.
  async function round() {
    for (const { id } of q('SELECT id FROM accounts WHERE active=1').all()) {
      try { await linkOptions(id) } catch (e) { log(`error · opciones de compra de la cuenta ${id} · ${e.message}`) }
      const a = q('SELECT id, checked_until FROM accounts WHERE id=?').get(id)
      if (!a) continue
      try { await roundAccount(a) } catch (e) { log(`error · ronda de la cuenta ${a.id} · ${e.message}`) }
      try { await checkReturns(a.id) } catch (e) { log(`error · devoluciones de la cuenta ${a.id} · ${e.message}`) }
    }
    await fixyRound()
    save('ultima_ronda', now())
  }
  async function roundAccount(a) {
    const started = now()
    let hasta = started, topado = false
    // 10 minutos de margen: así no se pierden pagos tardíos; lo repetido no descuenta dos veces.
    const from = new Date(a.checked_until - 600000).toISOString()
    for (let offset = 0; ; offset += 50) {
      if (offset >= 10000) {
        // No se avanza la marca: es preferible repetir (no descuenta dos veces) que saltear ventas.
        log(`cuenta ${a.id} · más de 10000 órdenes cambiadas desde ${from}: revisar a mano`)
        topado = true
        break
      }
      const page = await ml(a.id, `/orders/search?seller=${a.id}&order.date_last_updated.from=${encodeURIComponent(from)}&sort=date_asc&limit=50&offset=${offset}`)
      for (const o of page?.results ?? []) {
        await attend()
        try { await processOrder(a.id, String(o.id), o) } catch (e) {
          hasta = Math.min(hasta, Date.parse(o.date_last_updated) || 0)
          log(`error · venta ${o.id} de la cuenta ${a.id} · ${e.message}`)
        }
      }
      if (offset + 50 >= (page?.paging?.total ?? 0)) break
    }
    // Una orden fallida frena la marca en su fecha (se reintenta; lo repetido no descuenta dos veces), pero el resto sigue.
    // ponytail: pasadas 6 h deja de reintentarse sola (queda en el registro), para que la ventana no crezca sin fin.
    // Sólo si nadie la movió mientras tanto (importar la rebobina para releer ventas del hueco).
    if (!topado) q('UPDATE accounts SET checked_until=? WHERE id=? AND checked_until=?').run(Math.max(a.checked_until, hasta, started - 6 * 3600000), a.id, a.checked_until)
    for (const g of q('SELECT id FROM groups WHERE account=?').all(a.id)) {
      await attend()
      try { await syncGroup(g.id, false, true) } catch (e) { log(`error · familia ${g.id} · ${e.message}`) }
    }
  }
  let timer = null
  let stopped = false
  const schedule = () => {
    clearTimeout(timer)
    const minutes = Number(setting('interval_min', 1))
    if (minutes > 0 && !stopped) timer = setTimeout(() => enqueue('ronda', round).then(schedule), minutes * 60000)
  }

  // ---- Formularios y datos de la sección
  async function route({ method, path, form: f, params, account }) {
    const group = () => groupRow.get(int(f.get('grupo'), 1, 1e12)) ?? (() => { throw new Error('La familia no existe') })()
    if (method === 'GET' && path === '/panel/stock/exportar') {
      const id = account()
      const copy = params.get('copia') ? q('SELECT data FROM backups WHERE id=? AND account=?').get(Number(params.get('copia')), id) : null
      if (params.get('copia') && !copy) throw new Error('Esa copia ya no existe')
      return { body: JSON.stringify(copy ? JSON.parse(copy.data) : familiesOf(id), null, 2), type: 'application/json; charset=utf-8',
        headers: { 'Content-Disposition': `attachment; filename="familias-${id}-${new Date(now() - 3 * 3600000).toISOString().slice(0, 10)}.json"` } }
    }
    if (method !== 'POST') return null
    switch (path) {
      case '/panel/stock/intervalo':
        save('interval_min', int(f.get('intervalo'), 0, 1440))
        schedule()
        return { ok: 'Revisión de respaldo guardada' }
      case '/panel/stock/devolucion': {
        // A mano: la devolución ya está en el depósito aunque Mercado Libre todavía no lo informe.
        const id = account(), order = String(f.get('venta') ?? '')
        if (!q('SELECT 1 FROM sales WHERE account=? AND order_id=? AND returned=2').get(id, order)) throw new Error('Esa devolución ya se sumó o no existe')
        const sinFamilia = q('SELECT 1 FROM sales WHERE account=? AND order_id=? AND returned=2 AND group_id NOT IN (SELECT id FROM groups)').get(id, order)
        const added = await creditReturn(id, order)
        if (sinFamilia) throw new Error('La familia de esa venta ya no existe: sumá las unidades a mano')
        return { ok: added ? `Devolución de la venta ${order} sumada al stock` : `Devolución de la venta ${order} marcada: el stock lo suma Fixy cuando la ingresa` }
      }
      case '/panel/stock/resumen': {
        // Disponible para vender y aviso por correo de todas las familias de la cuenta, con la opción «a todas igual».
        const id = account()
        let saved = false // la copia se guarda una vez y sólo si algo va a cambiar
        const before = () => { if (!saved) { snapshot(id, 'antes de cambiar cantidades'); saved = true } }
        const value = (name, all) => {
          const text = String(f.get(f.get(all) === 'on' ? name + '_todas' : name) ?? '').trim()
          return text === '' ? null : int(text, 0, 1e6)
        }
        let changes = 0, rewritten = 0
        for (const g of q('SELECT * FROM groups WHERE account=?').all(id)) {
          f.set('disp', f.get(`disp_${g.id}`) ?? ''); f.set('aviso', f.get(`aviso_${g.id}`) ?? '')
          const stock = value('disp', 'todas_disp')
          const below = value('aviso', 'todas_aviso')
          if (stock !== null && (stock !== g.stock || !g.loaded_at)) {
            before()
            q('UPDATE groups SET stock=?, loaded=?, loaded_at=?, alerted=0 WHERE id=?').run(stock, stock, now(), g.id)
            log(`${g.name} · stock cargado a mano: ${stock} (antes ${g.stock})`)
            enqueue(`grupo ${g.id}`, () => syncGroup(g.id))
            changes++
          } else if (g.problem && g.loaded_at) {
            // Mismo número con un problema a la vista (ML quedó abajo, una escritura falló): guardar lo vuelve a escribir.
            enqueue(`grupo ${g.id}`, () => syncGroup(g.id))
            rewritten++
          }
          if (below !== null && below !== g.alert_below) {
            before()
            q('UPDATE groups SET alert_below=?, alerted=0 WHERE id=?').run(below, g.id)
            enqueue(`aviso ${g.id}`, () => alert(g.id))
            changes++
          }
        }
        return { ok: changes ? `Guardado: ${changes} cambio(s)` : rewritten ? `Sin cambios de cantidad: ${rewritten} familia(s) con problema se vuelven a escribir` : 'No había cambios' }
      }
      case '/panel/stock/familia/agregar': {
        // Publicaciones elegidas en el buscador: a una familia existente o a una nueva. Todo o nada.
        const id = account()
        const keys = f.getAll('sel')
        if (!keys.length) throw new Error('Elegí al menos una publicación')
        const found = new Map((await catalog(id)).map(c => [`${c.id}:${c.variation}`, c]))
        const target = f.get('familia') === 'nueva' ? null : group()
        if (target && target.account !== id) throw new Error('La familia es de otra cuenta')
        const name = String(f.get('nombre') ?? '').trim().slice(0, 80)
        if (!target && !name) throw new Error('Poné el nombre de la familia nueva')
        const groupId = tx(() => {
          const gid = target?.id ?? Number(q('INSERT INTO groups(account, name) VALUES(?,?)').run(id, name).lastInsertRowid)
          const factors = new Map(q("SELECT product, factor FROM listings WHERE account=? AND product<>''").all(id).map(r => [r.product, r.factor]))
          for (const k of keys) {
            const c = found.get(k)
            if (!c) throw new Error(`${k.split(':')[0]} no está entre las publicaciones de la cuenta`)
            // Las opciones de compra de un producto comparten stock: tienen que tener el mismo factor.
            const factor = int(f.get(`f:${k}`) ?? 1, 1, 10)
            if (c.product && factors.has(c.product) && factors.get(c.product) !== factor) throw new Error(`${c.id} es opción de compra de un producto que ya está con factor ×${factors.get(c.product)}`)
            if (c.product) factors.set(c.product, factor)
            if (q('SELECT 1 FROM listings WHERE account=? AND item=? AND variation=?').get(id, c.id, c.variation)) throw new Error('Esa publicación ya está en una familia')
            q('INSERT INTO listings(account, item, variation, group_id, factor, title, thumb, product, mlfamily) VALUES(?,?,?,?,?,?,?,?,?)')
              .run(id, c.id, c.variation, gid, factor, c.title.slice(0, 120), c.thumb, c.product, c.mlfamily)
          }
          return gid
        })
        enqueue(`grupo ${groupId}`, async () => { await linkOptions(id).catch(() => {}); await syncGroup(groupId) })
        return { ok: `${keys.length} publicación(es) agregada(s) a «${target?.name ?? name}»` }
      }
      case '/panel/stock/grupo/renombrar': {
        const g = group()
        const name = String(f.get('nombre') ?? '').trim().slice(0, 80)
        if (!name) throw new Error('Poné un nombre')
        if (q('SELECT 1 FROM groups WHERE account=? AND name=? AND id<>?').get(g.account, name, g.id)) throw new Error(`Ya existe la familia «${name}»`)
        q('UPDATE groups SET name=? WHERE id=?').run(name, g.id)
        q('UPDATE sales SET group_name=? WHERE group_id=?').run(name, g.id)
        return { ok: `Familia renombrada: «${name}»` }
      }
      case '/panel/stock/grupo/borrar': {
        const g = group()
        snapshot(g.account, `antes de borrar «${g.name}»`)
        q('DELETE FROM groups WHERE id=?').run(g.id)
        return { ok: `Familia «${g.name}» borrada` }
      }
      case '/panel/stock/importar': {
        // Una exportación, una copia automática o el archivo de `--check-stock` del editor de la PC. Todo o nada.
        const id = account()
        let report
        try { report = JSON.parse(f.get('datos') ?? '') } catch { throw new Error('Pegá el archivo completo') }
        if (!Array.isArray(report?.grupos) || !report.grupos.length) throw new Error('El archivo no trae familias')
        // Hasta cuándo trae descontado el archivo: «consultado» o, en copias anteriores, «exportado». Sin fecha, desde ahora.
        // Sea cual sea su antigüedad, las ventas posteriores se cuentan: la ronda las relee desde ahí.
        const tomado = report.consultado > 0 && Number.isSafeInteger(report.consultado) ? report.consultado * 1000 : Date.parse(report.exportado)
        const copia = tomado > 0 ? Math.min(tomado, now()) : now()
        const created = tx(() => report.grupos.map(g => {
          const name = String(g?.grupo ?? '').trim().slice(0, 80)
          if (!name || !Array.isArray(g.vinculos) || !g.vinculos.length) throw new Error(`«${name}» no trae publicaciones`)
          if (q('SELECT 1 FROM groups WHERE account=? AND name=?').get(id, name)) throw new Error(`Ya existe la familia «${name}»`)
          const uid = /^[0-9a-f]{32}$/.test(g.id) ? g.id : ''
          const same = uid && q('SELECT name FROM groups WHERE account=? AND uid=?').get(id, uid)
          if (same) throw new Error(`«${name}» ya está cargada como «${same.name}»`)
          const stock = int(g.packs_disponibles, 0, 1e6)
          const gid = Number(q('INSERT INTO groups(account, name, uid, stock, loaded, loaded_at, alert_below) VALUES(?,?,?,?,?,?,?)')
            .run(id, name, uid, stock, stock, copia, int(g.avisar_con ?? 0, 0, 1e6)).lastInsertRowid)
          const nuevo = q('SELECT uid FROM groups WHERE id=?').get(gid).uid
          // Sus ventas sin familia: por id; las de antes del id fijo (sin él), por nombre.
          const suyas = "account=? AND group_id<0 AND (group_uid=? OR group_uid='' AND group_name=?)"
          // Vuelven las anteriores a la copia (su descuento ya está en el stock del archivo).
          q(`UPDATE OR IGNORE sales SET group_id=?, group_name=?, group_uid=? WHERE ${suyas} AND at<?`).run(gid, name, nuevo, id, nuevo, name, copia)
          // Las demás no están en el stock del archivo: la ronda las relee y las descuenta de nuevo.
          q(`DELETE FROM sales WHERE ${suyas} AND returned<>1`).run(id, nuevo, name)
          for (const l of g.vinculos) {
            const item = String(l?.aviso ?? '').toUpperCase()
            const variation = l?.variante == null ? '' : String(l.variante)
            if (!/^ML[A-Z]\d{1,15}$/.test(item) || !/^\d{0,20}$/.test(variation)) throw new Error(`Aviso inválido en «${name}»`)
            q('INSERT INTO listings(account, item, variation, group_id, factor) VALUES(?,?,?,?,?)').run(id, item, variation, gid, int(l.factor, 1, 10))
          }
          return gid
        }))
        q('UPDATE accounts SET checked_until=MIN(checked_until, ?) WHERE id=?').run(copia, id)
        log(`importadas ${created.length} familia(s)`)
        for (const gid of created) enqueue(`grupo ${gid}`, () => syncGroup(gid))
        return { ok: `Importadas ${created.length} familia(s)` }
      }
      case '/panel/stock/aviso/quitar': {
        const id = account()
        snapshot(id, `antes de quitar ${String(f.get('aviso')).slice(0, 20)}`)
        // Con todas sus opciones de compra: comparten el stock y en la familia se ven como una sola.
        const key = [id, String(f.get('aviso')), String(f.get('variante') ?? '')]
        const product = q('SELECT product FROM listings WHERE account=? AND item=? AND variation=?').get(...key)?.product
        if (product && !key[2]) q("DELETE FROM listings WHERE account=? AND product=? AND variation=''").run(id, product)
        q('DELETE FROM listings WHERE account=? AND item=? AND variation=?').run(...key)
        return { ok: 'Publicación quitada de la familia' }
      }
    }
    return null
  }

  // ---- Página: avisos, cantidades, buscador, familias, copias y ventas de la cuenta elegida.
  async function page(params, { accounts: all, shown }) {
    // Precarga el catálogo (en memoria) para que la primera búsqueda no espere.
    for (const a of all) catalog(a.id).catch(() => {})
    const mine = x => x.account === shown?.id
    const groups = q('SELECT * FROM groups ORDER BY name').all().filter(mine)
    const rows = q("SELECT * FROM listings ORDER BY factor, CASE product WHEN '' THEN item ELSE product END, item").all()
    const days = q(`SELECT date(at/1000, 'unixepoch', '-3 hours') AS day, account, group_name,
      (SELECT group_concat(DISTINCT l.sku) FROM listings l WHERE l.group_id=sales.group_id AND l.factor=1 AND l.sku<>'') AS sku,
      SUM(CASE WHEN returned=0 THEN units ELSE 0 END) AS units, SUM(returned=0) AS sales, SUM(CASE WHEN returned=1 THEN units ELSE 0 END) AS back
      FROM sales WHERE at >= ? GROUP BY 1, 2, 3, 4 ORDER BY 1 DESC, 3`).all(now() - 30 * 86400000).filter(mine)
    const last = q('SELECT * FROM sales WHERE account=? ORDER BY at DESC LIMIT 30').all(shown?.id ?? '')
    const form = (action, fields, button, extra = '') => `<form method="post" action="${action}" ${extra}>${fields}<button>${button}</button></form>`
    const hidden = (name, value) => `<input type="hidden" name="${name}" value="${esc(value)}">`
    const img = src => src ? `<img src="${esc(src)}" alt="" loading="lazy">` : '<span class="sinfoto"></span>'
    // Opciones de compra: mismo producto, mismo stock. Se muestra una fila por producto y se cuentan las demás.
    const main = list => list.reduce((out, x) => {
      const first = x.product && out.find(o => o.product === x.product)
      if (first) { first.options++; first.linked ||= x.linked } else out.push({ ...x, options: 0 })
      return out
    }, [])
    // Publicación con variantes (family_id de Mercado Libre): sus productos se muestran juntos y marcados.
    const together = list => {
      const key = x => x.mlfamily || x.product || x.item || x.id
      const count = new Map()
      for (const x of list) if (x.mlfamily) count.set(x.mlfamily, (count.get(x.mlfamily) ?? 0) + 1)
      return [...list].sort((x, y) => key(x).localeCompare(key(y)) || (x.factor ?? 0) - (y.factor ?? 0)).map(x => ({ ...x, joined: count.get(x.mlfamily) > 1 }))
    }
    const role = factor => factor === 1 ? '<span class="padre">Padre</span>' : `<span class="hijo">Hijo ×${factor}</span>`
    let problem = ''

    // Buscador: palabras sueltas, sin importar tildes ni mayúsculas; también por número de publicación.
    const words = norm(params.get('q')).split(/\s+/).filter(Boolean)
    let results = null
    if (shown && words.length) {
      try {
        const linked = new Map(rows.filter(mine).map(r => [`${r.item}:${r.variation}`, groups.find(g => g.id === r.group_id)?.name]))
        results = (await catalog(shown.id, params.get('recargar') === '1'))
          .filter(c => words.every(w => norm(`${c.title} ${c.id}`).includes(w)))
          .slice(0, 100).map(c => ({ ...c, linked: linked.get(`${c.id}:${c.variation}`) }))
      } catch (e) { problem = 'No se pudo buscar: ' + e.message }
    }

    // Lo que afecta al stock. El resumen del negocio (ventas, comparaciones, cobertura) está en Inicio.
    const interval = Number(setting('interval_min', 1))
    const warnings = [
      ...groups.filter(g => g.problem).map(g => `<b>${esc(g.name)}</b>: ${esc(g.problem)}`),
      ...groups.filter(g => !g.loaded_at).map(g => `<b>${esc(g.name)}</b>: sin stock cargado; el panel no toca sus publicaciones ni cuenta sus ventas hasta que cargues «Disponible para vender» (aunque sea 0).`),
      ...(setting('alert_to', '') && !mailReady ? ['Hay correo para avisos, pero falta la casilla que los envía (SMTP_USER y SMTP_PASS).'] : []),
      ...(interval > 0 && all.length && now() - Number(setting('ultima_ronda', now())) > Math.max(5, 3 * interval) * 60000
        ? [`La revisión de respaldo no corre desde hace ${Math.round((now() - Number(setting('ultima_ronda', 0))) / 60000)} min.`] : []),
    ]
    const returning = q('SELECT order_id, group_name, units, at FROM sales WHERE account=? AND returned=2 ORDER BY at DESC').all(shown?.id ?? '')
    const board = warnings.length ? `<section class="aviso-lista" role="status"><b>Para revisar (${warnings.length})</b><ul>${warnings.map(w => `<li>${w}</li>`).join('')}</ul></section>` : ''

    const family = g => `
      <details class="grupo" id="fam-${g.id}" ${g.problem ? 'open' : ''}>
        <summary><h3>${esc(g.name)}</h3><small>stock ${g.stock}${g.problem ? ' · revisar' : ''}</small></summary>
        <div class="cabeza">
          ${form('/panel/stock/grupo/renombrar', hidden('cuenta', g.account) + hidden('grupo', g.id) + `<label>Nombre<input name="nombre" maxlength="80" value="${esc(g.name)}" required></label>`, 'Renombrar', 'class="fila"')}
          ${form('/panel/stock/grupo/borrar', hidden('cuenta', g.account) + hidden('grupo', g.id), 'Borrar familia', 'class="borrar" onsubmit="return confirm(\'¿Borrar la familia y sus vínculos?\')"')}</div>
        ${g.problem ? `<p class="aviso">${esc(g.problem)}</p>` : ''}
        <table><tr><th></th><th>Publicación</th><th>Rol</th><th>Debe mostrar</th><th></th></tr>
          ${together(main(rows.filter(r => r.group_id === g.id))).map(r => `<tr class="${r.joined ? 'junto' : ''}"><td class="foto">${img(r.thumb)}</td>
            <td>${esc(r.title || r.item)}<small>${esc(r.item)}${r.variation ? ' · variante ' + esc(r.variation) : ''}${r.options ? ` · +${r.options} opción(es) de compra` : ''}${r.joined ? ' · misma publicación con variantes' : ''}</small></td>
            <td>${role(r.factor)}</td><td>${g.loaded_at ? Math.floor(g.stock / r.factor) : '—'}</td>
            <td>${form('/panel/stock/aviso/quitar', hidden('cuenta', r.account) + hidden('aviso', r.item) + hidden('variante', r.variation), 'Quitar')}</td></tr>`).join('')}
        </table>
      </details>`

    // Debería tener: lo disponible, lo que vuelve por devoluciones en camino y lo que falta en el depósito
    // (cancelaciones ya preparadas sin reingresar, roturas o pérdidas). Si Fixy no llega a ese número, falta mercadería.
    const total = g => {
      const back = q('SELECT COALESCE(SUM(units), 0) AS n FROM sales WHERE group_id=? AND returned=2').get(g.id).n
      const missing = viaFixy(g.id) ? g.missing : 0
      return `<b>${g.stock + back + missing}</b>${back ? `<small>${back} volviendo</small>` : ''}${missing ? `<small class="aviso">${missing} faltan en el depósito</small>` : ''}`
    }
    const summary = a => !groups.length ? '' : form('/panel/stock/resumen', hidden('cuenta', a.id) + `
      <div class="todas">
        <label class="check"><input type="checkbox" name="todas_disp"> Mismo disponible para todas</label><input name="disp_todas" type="number" min="0" placeholder="cantidad">
        <label class="check"><input type="checkbox" name="todas_aviso"> Mismo aviso por correo para todas</label><input name="aviso_todas" type="number" min="0" placeholder="con">
      </div>
      <div class="tabla"><table><tr><th>Familia</th><th>Cargado</th><th>Ahora</th><th>Debería tener</th><th>Disponible para vender</th><th>Avisarme por correo con</th></tr>
      ${groups.map(g => `<tr><td>${esc(g.name)}${viaFixy(g.id) ? q("SELECT DISTINCT l.sku, f.seen FROM listings l LEFT JOIN fixy f ON f.sku=l.sku WHERE l.group_id=? AND l.factor=1 AND l.sku<>''").all(g.id)
        .map(s => `<small>Fixy ${esc(s.sku)}: ${s.seen ?? 'sin leer'}</small>`).join('') : ''}${g.problem ? '<small class="aviso">Revisar abajo</small>' : ''}</td>
        <td>${g.loaded}<small>${date(g.loaded_at)}</small></td><td><b>${g.stock}</b><small>${g.loaded_at && g.loaded >= g.stock ? `${g.loaded - g.stock} vendidas` : ''}</small></td>
        <td>${total(g)}</td>
        <td><input name="disp_${g.id}" type="number" min="0" placeholder="${g.stock}"></td>
        <td><input name="aviso_${g.id}" type="number" min="0" value="${g.alert_below || ''}" placeholder="sin aviso"></td></tr>`).join('')}
      </table></div>`, 'Guardar cantidades', 'class="caja"')

    const finder = a => `
      <form method="get" action="/panel/stock" class="caja fila" role="search">${hidden('cuenta', a.id)}
        <label style="flex:1 1 260px">Buscar publicaciones por nombre o número<input name="q" autocomplete="off" value="${esc(params.get('q') ?? '')}" placeholder="paños max 60x90"></label>
        <label class="check"><input type="checkbox" name="recargar" value="1"> Volver a leer de Mercado Libre</label><button>Buscar</button></form>
      <div id="resultados-${esc(a.id)}">${problem ? `<p class="aviso">${esc(problem)}</p>` : ''}${results ? form('/panel/stock/familia/agregar', hidden('cuenta', a.id) + `
        <div class="tabla"><table><tr><th></th><th></th><th>Publicación</th><th>Stock en ML</th><th>Factor</th></tr>
        ${together(main(results)).map(c => `<tr class="${c.joined ? 'junto' : ''}"><td><input type="checkbox" name="sel" value="${esc(c.id + ':' + c.variation)}" ${c.linked ? 'disabled' : ''}></td><td class="foto">${img(c.thumb)}</td>
          <td>${esc(c.title)}<small>${esc(c.id)} · ${esc(c.status)}${c.options ? ` · +${c.options} opción(es) de compra` : ''}${c.joined ? ' · misma publicación con variantes' : ''}${c.linked ? ' · ya está en «' + esc(c.linked) + '»' : ''}</small></td><td>${c.qty ?? '—'}</td>
          <td><input name="${esc('f:' + c.id + ':' + c.variation)}" type="number" min="1" max="10" value="1" title="1 = padre; 2 a 10 = hijo de tantas unidades"></td></tr>`).join('') || '<tr><td colspan="5">Sin resultados.</td></tr>'}
        </table></div>
        <div class="fila"><label>Agregar a<select name="familia"><option value="nueva">Familia nueva…</option>
          ${groups.map(g => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select></label>
          <label style="flex:1 1 220px">Nombre de la familia nueva<input name="nombre" maxlength="80"></label>
          ${hidden('grupo', '')}</div>`, 'Agregar seleccionadas', 'class="caja" onsubmit="this.grupo.value=this.familia.value"') : ''}</div>`

    return `<style>${CSS}</style><h1>Stock dinámico</h1><p style="color:var(--suave)">Cada venta de Mercado Libre baja el stock de su familia. El padre muestra el stock; cada hijo ×N muestra stock ÷ N.</p>
${board}
${shown ? `<details class="bloque" id="para-imprimir" open><summary><h2>Etiquetas para imprimir</h2></summary><link rel="stylesheet" href="/panel/etiquetas/archivos/${version}/etiquetas.css">
  <div id="etiquetas" data-cuenta="${esc(shown.id)}" data-resumen><p class="caja">Cargando…</p></div><script type="module" src="/panel/etiquetas/archivos/${version}/app.js"></script></details>
  <details class="bloque" id="cantidades" open><summary><h2>Cantidades de ${esc(shown.name)}</h2></summary>${summary(shown) || '<p class="caja">Todavía no hay familias: armalas con el buscador.</p>'}</details>
` : '<p class="caja">Conectá una cuenta de Mercado Libre en Ajustes.</p>'}
${returning.length ? `<details class="bloque" id="devoluciones" open><summary><h2>Devoluciones en camino</h2></summary><div class="caja tabla"><p>Se suman al stock solas cuando Mercado Libre informa que llegaron a tu depósito. Si ya la tenés, sumala a mano.</p>
<table><tr><th>Venta</th><th>Familia</th><th>Unidades</th><th></th></tr>${returning.map(r => `<tr><td>${esc(r.order_id)}<small>${date(r.at)}</small></td><td>${esc(r.group_name)}</td><td>+${r.units}</td>
<td>${form('/panel/stock/devolucion', hidden('cuenta', shown.id) + hidden('venta', r.order_id), 'Ya la recibí')}</td></tr>`).join('')}</table></div></details>` : ''}
<details class="bloque" id="dias"><summary><h2>Descontado por día (últimos 30)</h2></summary><div class="caja tabla"><table><tr><th>Día</th><th>SKU</th><th>Familia</th><th>Unidades</th><th>Ventas</th><th>Canceladas o devueltas</th></tr>
${days.map(d => `<tr><td>${d.day}</td><td>${esc(d.sku ?? '')}</td><td>${esc(d.group_name)}</td><td>${d.units}</td><td>${d.sales}</td><td>${d.back || ''}</td></tr>`).join('') || '<tr><td colspan="6">Sin ventas todavía.</td></tr>'}</table></div></details>
<details class="bloque" id="ventas"><summary><h2>Últimas ventas</h2></summary><div class="caja tabla"><table><tr><th>Hora</th><th>Venta</th><th>Familia</th><th>Unidades</th><th>Stock</th></tr>
${last.map(s => `<tr><td>${date(s.at)}</td><td>${esc(s.order_id)}</td><td>${esc(s.group_name)}</td><td>${s.returned === 1 ? '+' : '−'}${s.units}</td><td>${s.before} → ${s.after}${s.returned === 1 ? ' (cancelada, devuelta)' : s.returned === 2 ? ' (devolución en camino)' : ''}</td></tr>`).join('') || '<tr><td colspan="5">Sin ventas todavía.</td></tr>'}</table></div></details>
${shown ? `<details class="bloque" id="buscar" ${words.length ? 'open' : ''}><summary><h2>Buscar publicaciones</h2></summary>${finder(shown)}</details>
  <details class="bloque" id="familias" open><summary><h2>Familias de ${esc(shown.name)}</h2></summary><p><a class="boton" href="/panel/stock/exportar?cuenta=${esc(shown.id)}" download>⤓ Exportar familias</a></p>${groups.map(family).join('')}
  <details class="caja" id="copias"><summary>Copias automáticas (antes de cada cambio que borra o pisa)</summary>
    <table><tr><th>Cuándo</th><th>Motivo</th><th></th></tr>${q('SELECT id, at, reason FROM backups WHERE account=? ORDER BY id DESC LIMIT 30').all(shown.id)
      .map(b => `<tr><td>${date(b.at)}</td><td>${esc(b.reason)}</td><td><a href="/panel/stock/exportar?cuenta=${esc(shown.id)}&copia=${b.id}">Descargar</a></td></tr>`).join('') || '<tr><td colspan="3">Todavía no hay copias.</td></tr>'}</table>
    <small>Para recuperar: descargá la copia, borrá la familia que se repite y pegala en «Importar».</small></details>
  <details class="caja"><summary>Importar familias (desde una exportación o desde el editor de la PC)</summary>
  ${form('/panel/stock/importar', hidden('cuenta', shown.id) + '<label style="display:flex">Pegá el archivo<textarea name="datos" rows="4" required style="font:12px monospace;width:100%"></textarea></label>', 'Importar')}</details></details>` : ''}
<details class="bloque" id="respaldo"><summary><h2>Revisión de respaldo</h2></summary>${form('/panel/stock/intervalo', `${shown ? hidden('cuenta', shown.id) : ''}<label>Revisar ventas cada (minutos, 0 = sólo webhook)<input name="intervalo" type="number" min="0" max="1440" value="${esc(interval)}"></label>`, 'Guardar', 'class="caja fila"')}</details>`
  }

  return {
    id: 'stock', title: 'Stock', page, route, channel,
    webhook({ topic, account, resource }) {
      const order = /^\/orders\/(\d{1,20})$/.exec(resource)?.[1]
      if (topic === 'orders_v2' && order) { waiting.set(`${account}:${order}`, [account, order]); enqueue('ventas', attend) }
    },
    accountRemoved: account => snapshot(account, 'antes de quitar la cuenta'),
    start() { enqueue('ronda', round).then(schedule) },
    stop() { stopped = true; clearTimeout(timer) },
    // Para las pruebas: ronda y sincronización a pedido.
    round, syncGroup,
  }
}

const CSS = `.todas{display:grid;grid-template-columns:max-content 8em;gap:8px 12px;align-items:center;margin-bottom:8px}
.padre,.hijo{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--linea)}.padre{background:var(--acento);color:#fff;border-color:var(--acento)}
a.boton{display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:0 16px;border-radius:8px;background:var(--acento);color:#fff;
 text-decoration:none;font-weight:600;box-shadow:0 1px 0 rgba(255,255,255,.25) inset,0 1px 2px rgba(0,0,0,.18);transition:transform .12s,filter .15s}
a.boton:hover{filter:brightness(1.08)}a.boton:active{transform:scale(.97)}a.boton:focus-visible{outline:2px solid var(--acento);outline-offset:2px}
.aviso-lista{border:1px solid color-mix(in srgb,var(--alerta) 40%,var(--linea));padding:8px 12px;margin:12px 0;background:color-mix(in srgb,var(--alerta) 5%,var(--fondo));border-radius:8px}
.aviso-lista ul{margin:6px 0 0;padding-left:18px}.aviso-lista li{margin:2px 0}
tr.junto td:first-child{box-shadow:inset 3px 0 0 var(--acento)}
@media (max-width:720px){.todas{grid-template-columns:minmax(0,1fr) 7em}}`
