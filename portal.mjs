// Portal privado para vendedores de Mercado Libre: cuentas, autorización OAuth y un panel web cuyas secciones
// son bloques independientes (stock, precios, etiquetas…) que se bajan de GitHub en una versión fija.
// Node 24, sin dependencias: node:http, node:sqlite, node:crypto, node:tls.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connect as tlsConnect } from 'node:tls'
import { pathToFileURL } from 'node:url'

const hex64 = /^[0-9a-f]{64}$/
const email = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/
const sameText = (a, b) => {
  const x = createHash('sha256').update(String(a)).digest()
  return timingSafeEqual(x, createHash('sha256').update(String(b)).digest())
}
export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const int = (v, min, max) => {
  const n = Number(v)
  if (!/^\d+$/.test(String(v ?? '').trim()) || n < min || n > max) throw new Error(`Número fuera de rango (${min}–${max})`)
  return n
}
// Rutas que son del portal: ningún bloque puede llamarse así.
const RESERVED = new Set(['ajustes', 'conectar', 'oauth', 'secciones', 'bloques', 'cuenta'])

export async function portal(cfg) {
  const { database, publicUrl, appId, clientSecret, callbackKey, panelPassword, secretKey, channelKey = null, channelAccount = null,
    api = 'https://api.mercadolibre.com', auth = 'https://auth.mercadolibre.com.ar',
    github = { api: 'https://api.github.com', raw: 'https://raw.githubusercontent.com' }, owner = 'reyalejandro', blocks = [],
    smtp = null, sendMail = smtpSend, now = Date.now, log = console.log, spacing = 650, restart = () => process.exit(0) } = cfg
  if (!database || !/^\d{1,20}$/.test(String(appId)) || !clientSecret || !hex64.test(callbackKey ?? '') ||
    !hex64.test(secretKey ?? '') || callbackKey === secretKey || String(panelPassword ?? '').length < 12 ||
    (channelKey !== null && (!hex64.test(channelKey) || [callbackKey, secretKey].includes(channelKey) || !/^\d{1,20}$/.test(channelAccount ?? '')))) {
    throw new Error('Configuración incompleta del portal')
  }
  const origin = new URL(publicUrl).origin
  const key = Buffer.from(secretKey, 'hex')
  const db = new DatabaseSync(database)
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, name TEXT NOT NULL, tokens BLOB NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, checked_until INTEGER NOT NULL, problem TEXT NOT NULL DEFAULT '');
  `)
  const q = sql => db.prepare(sql)
  const setting = (name, fallback) => q('SELECT value FROM settings WHERE key=?').get(name)?.value ?? fallback
  const save = (name, value) => q('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, String(value))
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE')
    try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  // ---- Autorizaciones de Mercado Libre: cifradas en la base; sólo el portal las renueva.
  const seal = value => {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([c.update(JSON.stringify(value)), c.final()])
    return Buffer.concat([iv, c.getAuthTag(), body])
  }
  const unseal = blob => {
    const b = Buffer.from(blob)
    const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
    d.setAuthTag(b.subarray(12, 28))
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]))
  }
  async function oauth(form) {
    const r = await fetch(api + '/oauth/token', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: String(appId), client_secret: clientSecret, ...form }), signal: AbortSignal.timeout(20000),
    })
    const t = await r.json().catch(() => null)
    if (!r.ok || !t?.access_token || !t?.refresh_token || !/^\d+$/.test(String(t.user_id))) {
      throw new Error(`Mercado Libre rechazó la autorización (HTTP ${r.status}${t?.error ? ' ' + t.error : ''})`)
    }
    return { access: t.access_token, refresh: t.refresh_token, user: String(t.user_id), expires: now() + t.expires_in * 1000 }
  }
  const refreshing = new Map()
  const token = async account => (await current(account)).access
  async function current(account) {
    while (refreshing.has(account)) await refreshing.get(account).catch(() => {})
    const row = q('SELECT tokens FROM accounts WHERE id=?').get(account)
    if (!row) throw new Error('La cuenta ya no está conectada')
    let t
    try { t = unseal(row.tokens) } catch { throw new Error('No se pudo abrir la autorización (¿cambió STOCK_SECRET_KEY?). Reconectá la cuenta') }
    if (now() < t.expires - 120000) return t
    // El refresh token es de uso único: dos renovaciones a la vez dejarían la cuenta desconectada.
    const renewal = oauth({ grant_type: 'refresh_token', refresh_token: t.refresh })
    refreshing.set(account, renewal)
    let fresh
    try { fresh = await renewal } catch (e) {
      const before = q('SELECT name, problem FROM accounts WHERE id=?').get(account)
      q('UPDATE accounts SET problem=? WHERE id=?').run('Reconectá la cuenta: ' + e.message, account)
      if (before && !before.problem) {
        notify(`Reconectá ${before.name} en el panel`, `La cuenta ${before.name} perdió la autorización de Mercado Libre: el panel dejó de actualizarla.\n\nReconectala en ${origin}/panel/ajustes\n`)
          .catch(err => log(`correo de cuenta desconectada no enviado · ${err.message}`))
      }
      throw e
    } finally { refreshing.delete(account) }
    // Se guarda antes de usar el nuevo acceso.
    q("UPDATE accounts SET tokens=?, problem='' WHERE id=?").run(seal(fresh), account)
    return fresh
  }
  // El límite de Mercado Libre es por app: 650 ms entre consultas deja el ritmo bajo 100 por minuto.
  // Ante un 429 espera 2, 4 y 8 s con algo de azar. Las llamadas urgentes (una venta que llegó por aviso) pasan primero:
  // el trabajo de fondo (Inicio, Etiquetas, revisión) espera mientras haya alguna pendiente.
  let lastCall = 0
  let urgent = 0
  const sleep = ms => new Promise(ok => setTimeout(ok, ms))
  async function ml(account, path, method = 'GET', body, version, bytes = false, fast = false) {
    if (fast) urgent++
    try {
      if (!fast) while (urgent > 0) await sleep(50)
      return await call(account, path, method, body, version, bytes)
    } finally { if (fast) urgent-- }
  }
  async function call(account, path, method, body, version, bytes) {
    let r
    for (let attempt = 0; ; attempt++) {
      const wait = lastCall + spacing - Date.now()
      lastCall = Date.now() + Math.max(0, wait)
      if (wait > 0) await sleep(wait)
      r = await fetch(api + path, {
        method, signal: AbortSignal.timeout(20000),
        headers: { Authorization: 'Bearer ' + await token(account), Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}), ...(version ? { 'x-version': version } : {}) },
        body: body && JSON.stringify(body),
      })
      if (r.status !== 429 || attempt === 3) break
      await r.body?.cancel()
      await sleep(spacing ? 2000 * 2 ** attempt + Math.random() * 1000 : 0)
    }
    if (!r.ok) {
      const code = await r.json().then(b => b?.error ?? b?.code ?? '', () => '')
      throw Object.assign(new Error(`Mercado Libre ${method} ${path.split('?')[0]} respondió HTTP ${r.status}${code ? ' (' + String(code).slice(0, 60) + ')' : ''}`), { http: r.status })
    }
    if (r.status === 204) return null
    if (bytes) return Buffer.from(await r.arrayBuffer())
    const json = await r.json()
    // La versión del stock por ubicación viaja en un encabezado y protege la escritura siguiente.
    if (json && typeof json === 'object' && r.headers.get('x-version')) Object.defineProperty(json, 'version', { value: r.headers.get('x-version') })
    return json
  }

  // Colas en serie para el trabajo en segundo plano de cada bloque. ponytail: una cola por bloque, para todas las cuentas.
  const queues = []
  const queue = () => {
    let chain = Promise.resolve()
    const queued = new Set()
    const add = (label, fn) => {
      if (queued.has(label)) return chain
      queued.add(label)
      chain = chain.then(() => { queued.delete(label); return fn() })
        .catch(e => log(`error · ${label} · ${e.message}`))
      return chain
    }
    add.idle = () => chain
    queues.push(add)
    return add
  }

  // Lee hasta 20 avisos por pedido con /items/bulk (/items?ids= quedó dado de baja en 10/2026).
  async function itemsByIds(account, ids) {
    const found = []
    for (let i = 0; i < ids.length; i += 20) {
      for (const entry of await ml(account, `/items/bulk?ids=${ids.slice(i, i + 20).join(',')}`) ?? []) {
        if (entry?.status_code === 200 && entry.body) found.push(entry.body)
      }
    }
    return found
  }
  // Catálogo de la cuenta: todas las publicaciones con título, foto, tipo y precio, 10 minutos en memoria.
  const catalogs = new Map()
  const reading = new Map()
  function catalog(account, fresh = false) {
    const cached = catalogs.get(account)
    if (cached && !fresh && now() - cached.at < 600000) return Promise.resolve(cached.items)
    if (!fresh && reading.has(account)) return reading.get(account)
    const job = readCatalog(account).finally(() => reading.delete(account))
    reading.set(account, job)
    return job
  }
  async function readCatalog(account) {
    const ids = []
    let scroll = ''
    for (let page = 0; page < 200; page++) {
      const found = await ml(account, `/users/${account}/items/search?search_type=scan&limit=100${scroll ? '&scroll_id=' + encodeURIComponent(scroll) : ''}`)
      if (!Array.isArray(found?.results) || !found.results.length) break
      ids.push(...found.results)
      scroll = found.scroll_id
      if (!scroll) break
    }
    const items = await itemsByIds(account, ids)
    const photo = it => String(it.secure_thumbnail || it.thumbnail || '').replace(/^http:/, 'https:')
    const list = items.flatMap(it => it.variations?.length
      ? it.variations.map(v => ({ id: it.id, variation: String(v.id), product: String(it.user_product_id ?? ''), mlfamily: String(it.family_id ?? ''), status: it.status, qty: v.available_quantity, thumb: photo(it),
        title: `${it.title} · ${(v.attribute_combinations ?? []).map(a => a.value_name).join(' / ')}` }))
      : [{ id: it.id, variation: '', product: String(it.user_product_id ?? ''), mlfamily: String(it.family_id ?? ''), status: it.status, qty: it.available_quantity, thumb: photo(it), title: String(it.title ?? ''),
        type: it.listing_type_id, price: it.price }])
      // Las opciones de compra del mismo producto quedan juntas.
      .sort((x, y) => (x.mlfamily || x.product || x.id).localeCompare(y.mlfamily || y.product || y.id) || (x.product || x.id).localeCompare(y.product || y.id) || x.id.localeCompare(y.id))
    catalogs.set(account, { at: now(), items: list })
    return list
  }

  // Correo: un fallo no frena nada; después de un fallo se espera 15 minutos (una contraseña mala no se prueba cada minuto).
  async function notify(subject, text) {
    const to = setting('alert_to', '')
    if (!smtp || !to) { log(`${subject} · sin correo configurado`); return false }
    if (setting('correo_error', '') && now() - Number(setting('correo_fallo', 0)) < 900000) return false
    try { await sendMail({ helo: new URL(origin).hostname, ...smtp }, to, subject, text) } catch (e) {
      log(`correo no enviado · ${subject} · ${e.message}`)
      save('correo_error', e.message.slice(0, 200))
      save('correo_fallo', now())
      return false
    }
    save('correo_error', '')
    return true
  }

  const argentina = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', dateStyle: 'short', timeStyle: 'short' })
  const date = ms => ms ? argentina.format(ms) : '—'
  const dayMonth = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit' })
  const norm = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  // En el orden en que se conectaron: la primera cuenta es la que se abre y las nuevas van al final.
  const accounts = (all = false) => q(`SELECT * FROM accounts ${all ? '' : 'WHERE active=1'} ORDER BY rowid`).all()

  // ---- Bloques: cada sección es una carpeta con bloque.mjs dentro de un repo de GitHub: { repo, ref, path }.
  // El repo se baja una vez por versión fija (tag o commit) y queda guardado al lado de la base;
  // si GitHub no responde, se usa la copia ya bajada. Para desarrollar, un bloque puede ser una carpeta local: { "dir": "bloques/nuevo" }.
  const mlUrgent = (account, path, method = 'GET', body, version, bytes = false) => ml(account, path, method, body, version, bytes, true)
  const ctx = { db, ml, mlUrgent, itemsByIds, catalog, setting, save, tx, now, log, notify, esc, int, norm, origin, date, dayMonth, queue, accounts, channelAccount, mailReady: !!smtp }
  const store = join(dirname(resolve(database)), 'bloques')
  const sources = () => { try { const saved = JSON.parse(setting('bloques', 'null')); return Array.isArray(saved) ? saved : blocks } catch { return blocks } }
  const repoName = new RegExp(`^${owner.replace(/[^\w-]/g, '')}/[\\w.-]{1,100}$`)
  const validRef = ref => /^[\w.\-/]{1,100}$/.test(ref ?? '') && !ref.includes('..')
  const validPath = path => /^[\w\-/]{0,100}$/.test(path ?? '') && !String(path).split('/').some(p => p === '..' || p.startsWith('.'))
  const id = s => s.dir ?? `${s.repo}:${s.path ?? ''}`
  async function gh(path) {
    const r = await fetch(github.api + path, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'panel-mercadolibre' }, signal: AbortSignal.timeout(20000) })
    if (!r.ok) throw new Error(`GitHub respondió HTTP ${r.status} a ${path.split('?')[0]}`)
    return r.json()
  }
  async function download(repo, ref) {
    if (!repoName.test(repo)) throw new Error(`Sólo se aceptan bloques de la cuenta ${owner}`)
    if (!validRef(ref)) throw new Error('Versión inválida')
    const dir = join(store, `${repo.replace('/', '__')}@${ref.replace(/\//g, '_')}`)
    if (existsSync(join(dir, '.completo'))) return dir
    const tree = await gh(`/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`)
    const files = (tree?.tree ?? []).filter(t => t.type === 'blob' && t.size <= 5e6 && t.path.split('/').every(p => p && p !== '..' && !p.startsWith('.')))
    if (!files.some(f => f.path.endsWith('bloque.mjs'))) throw new Error(`${repo}@${ref} no tiene ningún bloque.mjs`)
    if (files.length > 600) throw new Error(`${repo}@${ref} tiene demasiados archivos`)
    const tmp = `${dir}.bajando-${randomBytes(4).toString('hex')}`
    try {
      for (const f of files) {
        const r = await fetch(`${github.raw}/${repo}/${encodeURIComponent(ref)}/${f.path.split('/').map(encodeURIComponent).join('/')}`, { signal: AbortSignal.timeout(30000) })
        if (!r.ok) throw new Error(`no se pudo bajar ${f.path} (HTTP ${r.status})`)
        await mkdir(dirname(join(tmp, f.path)), { recursive: true })
        await writeFile(join(tmp, f.path), Buffer.from(await r.arrayBuffer()))
      }
      await writeFile(join(tmp, '.completo'), '')
      await rename(tmp, dir)
    } catch (e) { await rm(tmp, { recursive: true, force: true }); throw e }
    log(`bloque ${repo}@${ref} bajado de GitHub (${files.length} archivos)`)
    return dir
  }
  const loaded = new Map() // id → bloque cargado
  const problems = []
  const startedWith = JSON.stringify(sources())
  for (const source of sources()) {
    const label = source.dir ?? `${source.repo}@${source.ref}${source.path ? '/' + source.path : ''}`
    try {
      if (!source.dir && !validPath(source.path)) throw new Error('carpeta inválida')
      const dir = source.dir ? resolve(source.dir) : join(await download(source.repo, source.ref), source.path ?? '')
      const mod = await import(pathToFileURL(join(dir, 'bloque.mjs')).href)
      const block = mod.default({ ...ctx, folder: dir })
      if (!/^[a-z]{2,20}$/.test(block?.id ?? '') || RESERVED.has(block.id) || loaded.has(block.id)) throw new Error(`id de bloque inválido o repetido (${block?.id})`)
      if (typeof block.page !== 'function' || !block.title) throw new Error('el bloque necesita title y page()')
      loaded.set(block.id, { ...block, source })
      log(`bloque «${block.title}» cargado (${label})`)
    } catch (e) {
      problems.push(`${label}: ${e.message}`)
      log(`bloque ${label} sin cargar · ${e.message}`)
    }
  }
  // Un bloque nuevo, que todavía no está en el orden guardado, aparece primero para que se vea.
  const order = () => {
    const saved = setting('secciones', '').split(',').filter(k => loaded.has(k))
    return [...new Set([...[...loaded.keys()].filter(k => !saved.includes(k)), ...saved])]
  }
  const home = () => order().length ? `/panel/${order()[0]}` : '/panel/ajustes'

  // ---- Servidor
  const pending = new Map() // state de OAuth → { verifier, created }
  const failures = new Map() // dirección → horas de sus intentos fallidos de contraseña
  async function body(req, limit) {
    let text = ''
    for await (const chunk of req) {
      text += chunk
      if (text.length > limit) throw Object.assign(new Error('Demasiado grande'), { status: 413 })
    }
    return text
  }

  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, async (req, res) => {
    let url
    try { url = new URL(req.url, origin) } catch { return res.writeHead(400).end() } // «//» y parecidos: sin esto, un pedido cualquiera apagaba el panel
    const section = /^\/panel\/([a-z]{2,20})(?=\/|$)/.exec(url.pathname)?.[1]
    const block = loaded.get(section)
    const back = block ? `/panel/${section}` : '/panel/ajustes'
    let tab = '' // la pestaña de cuenta a la que vuelve el formulario
    const send = (status, text = '', type = 'text/plain; charset=utf-8', extra = {}) =>
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', ...extra }).end(text)
    const go = (kind, message) => send(303, '', undefined, { Location: `${back}?${kind}=${encodeURIComponent(message)}${tab ? '&cuenta=' + encodeURIComponent(tab) : ''}` })
    try {
      // Se lee el cuerpo antes de responder: cortar un pedido a medio leer resetea la conexión.
      const raw = req.method === 'POST' ? await body(req, url.pathname.startsWith('/panel/') ? 262144 : 8192) : ''
      if (raw) tab = new URLSearchParams(raw).get('cuenta') ?? ''
      if (req.method === 'GET' && url.pathname === '/salud') return send(200, 'ok')

      if (req.method === 'POST' && url.pathname.startsWith('/webhooks/mercadolibre/')) {
        if (!sameText(url.pathname, '/webhooks/mercadolibre/' + callbackKey)) return send(404)
        let event = null
        try { event = JSON.parse(raw) } catch { /* se responde 200 igual */ }
        // Mercado Libre desactiva el tópico si no recibe 200 enseguida: se contesta primero y se procesa después.
        send(200)
        const account = String(event?.user_id ?? '')
        if (String(event?.application_id) !== String(appId) || !q('SELECT 1 FROM accounts WHERE id=? AND active=1').get(account)) return
        for (const b of loaded.values()) {
          try { b.webhook?.({ topic: String(event.topic ?? ''), account, resource: String(event.resource ?? '') }) } catch (e) { log(`bloque ${b.id} · aviso · ${e.message}`) }
        }
        return
      }

      // Otro canal de venta (la tienda web) habla con un bloque con su propia clave: /canal/<bloque>/...
      if (url.pathname.startsWith('/canal/') && channelKey) {
        if (!sameText(req.headers.authorization ?? '', 'Bearer ' + channelKey)) return send(401)
        let data = null
        try { data = raw ? JSON.parse(raw) : null } catch { return send(400, '{"error":"JSON inválido"}', 'application/json') }
        const answer = await loaded.get(/^\/canal\/([a-z]{2,20})\//.exec(url.pathname)?.[1])?.channel?.({ method: req.method, path: url.pathname, data, account: channelAccount })
        if (!answer) return send(404)
        return send(answer.status ?? 200, JSON.stringify(answer.body), 'application/json')
      }

      // Un solo enlace: la dirección sola abre la primera sección.
      if (url.pathname === '/') return send(303, '', undefined, { Location: home() })
      if (!url.pathname.startsWith('/panel')) return send(404)
      const [, password = ''] = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(/:(.*)/s)
      // Freno por dirección: la última de X-Forwarded-For es la que vio el proxy.
      const client = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim() || req.socket.remoteAddress
      const tries = (failures.get(client) ?? []).filter(t => now() - t < 600000)
      if (tries.length >= 10) return send(429, 'Demasiados intentos; esperá 10 minutos')
      if (!sameText(password, panelPassword)) {
        if (req.headers.authorization) failures.set(client, [...tries, now()])
        if (failures.size > 1000) failures.clear()
        return send(401, 'Contraseña requerida', 'text/plain; charset=utf-8', { 'WWW-Authenticate': 'Basic realm="Panel", charset="UTF-8"' })
      }
      // La contraseña viaja sola en cada pedido: sólo se aceptan formularios de la propia página.
      if (req.method === 'POST' && req.headers.origin !== origin) return send(403, 'Origen no permitido')
      const f = new URLSearchParams(raw)
      const account = () => {
        const id = String(f.get('cuenta') ?? url.searchParams.get('cuenta') ?? '')
        if (!q('SELECT 1 FROM accounts WHERE id=?').get(id)) throw new Error('La cuenta no está conectada')
        return id
      }

      if (req.method === 'GET' && url.pathname === '/panel') return send(303, '', undefined, { Location: home() })
      if (req.method === 'GET' && url.pathname === '/panel/ajustes') return send(200, layout('ajustes', await settingsPage(url.searchParams), toastOf(url.searchParams)), 'text/html; charset=utf-8')
      if (req.method === 'GET' && url.pathname === '/panel/conectar') {
        const state = randomBytes(24).toString('base64url')
        const verifier = randomBytes(48).toString('base64url')
        for (const [k, v] of pending) if (now() - v.created > 600000) pending.delete(k)
        pending.set(state, { verifier, created: now() })
        const to = new URL(auth + '/authorization')
        to.search = new URLSearchParams({ response_type: 'code', client_id: String(appId), redirect_uri: origin + '/panel/oauth', state,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })
        return send(303, '', undefined, { Location: to.href })
      }
      if (req.method === 'GET' && url.pathname === '/panel/oauth') {
        const attempt = pending.get(url.searchParams.get('state') ?? '')
        pending.delete(url.searchParams.get('state') ?? '')
        if (!attempt || now() - attempt.created > 600000 || !url.searchParams.get('code')) throw new Error('La conexión venció o no corresponde; volvé a conectar')
        const t = await oauth({ grant_type: 'authorization_code', code: url.searchParams.get('code'), redirect_uri: origin + '/panel/oauth', code_verifier: attempt.verifier })
        const me = await fetch(api + '/users/me', { headers: { Authorization: 'Bearer ' + t.access }, signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.json() : null)
        q(`INSERT INTO accounts(id, name, tokens, checked_until) VALUES(?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name, tokens=excluded.tokens, problem=''`).run(t.user, me?.nickname ?? t.user, seal(t), now())
        log(`cuenta ${t.user} conectada`)
        return send(303, '', undefined, { Location: '/panel/ajustes?ok=' + encodeURIComponent('Cuenta conectada') })
      }

      if (req.method === 'POST') switch (url.pathname) {
        case '/panel/cuenta': {
          const id = account()
          if (f.get('accion') === 'quitar') {
            for (const b of loaded.values()) b.accountRemoved?.(id)
            q('DELETE FROM accounts WHERE id=?').run(id)
          } else q('UPDATE accounts SET active=? WHERE id=?').run(f.get('accion') === 'activar' ? 1 : 0, id)
          log(`cuenta ${id} · ${f.get('accion')}`)
          tab = ''
          return go('ok', { quitar: 'Cuenta quitada', activar: 'Cuenta activada' }[f.get('accion')] ?? 'Cuenta pausada')
        }
        case '/panel/ajustes': {
          const to = String(f.get('correo') ?? '').trim()
          if (to && !email.test(to)) throw new Error('Correo inválido')
          save('alert_to', to)
          return go('ok', 'Correo guardado')
        }
        case '/panel/secciones': {
          const keys = String(f.get('orden') ?? '').split(',')
          if (keys.length !== loaded.size || new Set(keys).size !== keys.length || keys.some(k => !loaded.has(k))) throw Object.assign(new Error('Orden inválido'), { status: 400 })
          save('secciones', keys.join(','))
          return send(204)
        }
        case '/panel/bloques/agregar': {
          const repo = String(f.get('repo') ?? '').trim(), ref = String(f.get('version') ?? '').trim()
          if (!repoName.test(repo)) throw new Error(`Escribí el repo como ${owner}/nombre`)
          if (!validRef(ref)) throw new Error('Escribí la versión (por ejemplo v1.0.0)')
          // Sin carpeta: cambia la versión de todos los bloques de ese repo. Con carpeta: agrega o reemplaza ese bloque.
          if (!f.get('carpeta')) {
            if (!sources().some(s => s.repo === repo)) throw new Error('Ese repo no tiene bloques en el panel: indicá la carpeta')
            save('bloques', JSON.stringify(sources().map(s => s.repo === repo ? { ...s, ref } : s)))
            return go('ok', `${repo} pasa a ${ref}: reiniciá para aplicarlo`)
          }
          const path = String(f.get('carpeta')).trim().replace(/^\/+|\/+$/g, '')
          if (!validPath(path)) throw new Error('Carpeta inválida')
          save('bloques', JSON.stringify([...sources().filter(s => id(s) !== `${repo}:${path}`), { repo, ref, path }]))
          return go('ok', `${repo}@${ref}/${path} guardado: reiniciá para aplicarlo`)
        }
        case '/panel/bloques/quitar': {
          const target = String(f.get('origen') ?? '')
          save('bloques', JSON.stringify(sources().filter(s => id(s) !== target)))
          return go('ok', 'Bloque quitado: reiniciá para aplicarlo')
        }
        case '/panel/bloques/reiniciar': {
          log('reinicio pedido desde el panel para aplicar los bloques')
          setTimeout(restart, 300)
          return go('ok', 'Reiniciando: en unos segundos vuelve con los bloques nuevos')
        }
      }

      // Lo demás es de la sección: su página, sus archivos, sus datos y sus formularios.
      if (!block) return send(404)
      const all = accounts()
      const shown = all.find(a => a.id === url.searchParams.get('cuenta')) ?? all[0]
      if (req.method === 'GET' && url.pathname === back) {
        const content = await block.page(url.searchParams, { accounts: all, shown })
        return send(200, layout(section, content.replace('</h1>', '</h1>' + tabs(back, all, shown)), toastOf(url.searchParams)), 'text/html; charset=utf-8')
      }
      const answer = await block.route?.({ method: req.method, path: url.pathname, form: f, params: url.searchParams, account, headers: req.headers })
      if (!answer) return send(404)
      if (answer.location) return send(303, '', undefined, { Location: answer.location })
      if (answer.ok) return go('ok', answer.ok)
      return send(answer.status ?? 200, answer.body ?? '', answer.type ?? 'text/plain; charset=utf-8', answer.headers ?? {})
    } catch (e) {
      const message = e.message?.includes('UNIQUE') ? 'Ese dato ya existe' : e.message
      if (res.headersSent) return
      // En el panel el error vuelve a la página como aviso; un error con estado (pedidos de datos) vuelve como texto.
      if (url.pathname.startsWith('/panel') && e.status === undefined) return go('error', message)
      send(e.status ?? 400, message)
    }
  })

  // ---- Página de ajustes del portal: cuentas, correo y bloques.
  async function settingsPage(params) {
    const all = accounts(true)
    const form = (action, fields, button, extra = '') => `<form method="post" action="${action}" ${extra}>${fields}<button>${button}</button></form>`
    const hidden = (name, value) => `<input type="hidden" name="${name}" value="${esc(value)}">`
    const wanted = params.get('versiones')
    let tags = null
    if (wanted && repoName.test(wanted)) tags = await gh(`/repos/${wanted}/tags?per_page=30`).then(t => t.map(x => x.name), e => ({ error: e.message }))
    const list = sources()
    const changed = JSON.stringify(list) !== startedWith
    return `<h1>Ajustes</h1>
<p style="color:var(--suave)">Cuentas de Mercado Libre, correo para avisos y bloques del panel.</p>
<details class="bloque" id="cuentas" open><summary><h2>Cuentas</h2></summary><div class="caja">
${all.map(a => `<div class="fila"><b>${esc(a.name)}</b><span>${esc(a.id)}</span><span>${a.active ? 'Activa' : 'Pausada'}</span>
  ${a.problem ? `<span class="aviso">${esc(a.problem)}</span>` : ''}
  ${form('/panel/cuenta', hidden('cuenta', a.id) + hidden('accion', a.active ? 'pausar' : 'activar'), a.active ? 'Pausar' : 'Activar')}
  ${form('/panel/cuenta', hidden('cuenta', a.id) + hidden('accion', 'quitar'), 'Quitar', 'class="borrar" onsubmit="return confirm(\'¿Quitar la cuenta con todos sus datos?\')"')}</div>`).join('') || '<p>Todavía no hay cuentas.</p>'}
<p><a href="/panel/conectar">Conectar una cuenta de Mercado Libre</a></p></div></details>
<details class="bloque" id="correo" open><summary><h2>Correo</h2></summary>${form('/panel/ajustes', `<label>Correo para los avisos<input name="correo" type="email" value="${esc(setting('alert_to', ''))}"></label>
  ${smtp ? '' : '<small class="aviso">Falta la casilla que envía (SMTP_USER y SMTP_PASS)</small>'}`, 'Guardar', 'class="caja fila"')}</details>
<details class="bloque" id="bloques" open><summary><h2>Bloques</h2></summary><div class="caja">
  <p>Cada sección es un repo de GitHub de <b>${esc(owner)}</b> con un <code>bloque.mjs</code>. Se usa la versión elegida (un tag): un cambio en GitHub no llega hasta que elegís la versión nueva y reiniciás.</p>
  ${changed ? `<div class="aviso-reinicio"><b>Hay cambios sin aplicar.</b>${form('/panel/bloques/reiniciar', '', 'Reiniciar y aplicar')}</div>` : ''}
  ${problems.length ? `<ul class="aviso">${problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
  <div class="tabla"><table><tr><th>Bloque</th><th>Origen</th><th>Versión</th><th></th></tr>
  ${list.map(s => {
    const b = [...loaded.values()].find(x => JSON.stringify(x.source) === JSON.stringify(s))
    return `<tr><td>${b ? esc(b.title) : '<span class="aviso">sin cargar</span>'}</td>
      <td>${s.repo ? `<a href="https://github.com/${esc(s.repo)}/tree/${esc(s.ref)}/${esc(s.path ?? '')}" rel="noopener" target="_blank">${esc(s.repo)}</a><small>${esc(s.path || 'raíz')}</small>` : `carpeta ${esc(s.dir)}`}</td>
      <td>${s.repo ? `${esc(/^[0-9a-f]{40}$/.test(s.ref) ? s.ref.slice(0, 7) : s.ref)} <a href="/panel/ajustes?versiones=${encodeURIComponent(s.repo)}#bloques">ver versiones</a>` : 'local'}</td>
      <td>${form('/panel/bloques/quitar', hidden('origen', id(s)), 'Quitar', 'class="borrar" onsubmit="return confirm(\'¿Quitar este bloque del panel? Sus datos quedan guardados.\')"')}</td></tr>`
  }).join('') || '<tr><td colspan="4">No hay bloques.</td></tr>'}</table></div>
  ${tags ? `<div class="caja"><b>Versiones de ${esc(wanted)}</b>${tags.error ? `<p class="aviso">${esc(tags.error)}</p>` : tags.length
    ? form('/panel/bloques/agregar', hidden('repo', wanted) + `<label>Versión para todos sus bloques<select name="version">${tags.map(t => `<option>${esc(t)}</option>`).join('')}</select></label>`, 'Usar esta versión', 'class="fila"')
    : '<p>Ese repo todavía no tiene versiones (tags).</p>'}</div>` : ''}
  ${form('/panel/bloques/agregar', `<label style="flex:1 1 240px">Repo<input name="repo" placeholder="${esc(owner)}/bloque-nuevo" required></label>
    <label>Versión<input name="version" placeholder="v1.0.0" required></label><label>Carpeta<input name="carpeta" placeholder="bloques/nuevo" required></label>`, 'Agregar bloque', 'class="fila"')}
</div></details>`
  }

  // ---- Marco común: barra lateral (arriba en el teléfono), estilos, pestañas de cuenta y envío sin recargar.
  const tabs = (path, all, shown) => !all.length ? '' : `<nav class="pestanas" aria-label="Cuentas">${all.map(a =>
    `<a data-swap href="${path}?cuenta=${encodeURIComponent(a.id)}" ${a.id === shown?.id ? 'aria-current="page"' : ''}>${esc(a.name)}${a.problem ? ' ⚠' : ''}</a>`).join('')}</nav>`
  const toastOf = params => params.get('ok') ? ['ok', params.get('ok')] : params.get('error') ? ['error', params.get('error')] : null
  const layout = (active, content, toast) => `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(loaded.get(active)?.title ?? 'Ajustes')}</title><style>
:root{--fondo:#f6f1e8;--papel:#fffdf8;--tinta:#2b2620;--suave:#7a6f62;--linea:#e3d9c8;--acento:#9a4a1f;--alerta:#a3261b;--bien:#2f6b3a}
@media (prefers-color-scheme:dark){:root{--fondo:#1d1a16;--papel:#26221d;--tinta:#efe7da;--suave:#a89c8c;--linea:#3a342c;--acento:#e08a55;--alerta:#f07060;--bien:#7fc48b}}
body{margin:0;background:var(--fondo);color:var(--tinta);font:15px/1.45 system-ui,sans-serif}
main{max-width:1040px;margin:0 auto;padding:24px 16px 64px}h1{margin:0 0 4px}h2{margin:32px 0 12px;font-size:18px}h3{margin:0;font-size:16px}
section,.caja{background:var(--papel);border:1px solid var(--linea);border-radius:10px;padding:16px;margin:12px 0}
.fila{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:end}form{margin:6px 0}label{display:inline-flex;flex-direction:column;font-size:13px;color:var(--suave);gap:2px}
label.check{flex-direction:row;align-items:center;gap:6px;color:var(--tinta)}
input,select{font:inherit;padding:6px 8px;border:1px solid var(--linea);border-radius:6px;background:var(--fondo);color:var(--tinta);min-width:0;max-width:100%;box-sizing:border-box}
input[type=number]{width:7em}input[type=checkbox]{width:auto}
button{font:inherit;padding:6px 12px;border-radius:6px;border:1px solid var(--acento);background:var(--acento);color:#fff;cursor:pointer}
.borrar button,td button,button.secundario{background:none;color:var(--acento)}table{width:100%;border-collapse:collapse;margin:8px 0;font-size:14px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--linea);vertical-align:middle}td small{display:block;color:var(--suave);font-size:12px}
td.foto{width:52px}td.foto img,.sinfoto{display:block;width:44px;height:44px;object-fit:cover;border-radius:6px;background:var(--linea)}
summary .foto img,summary .sinfoto{display:block;width:36px;height:36px;object-fit:cover;border-radius:6px;background:var(--linea)}
.cabeza{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:end;gap:8px}form[aria-busy] button{opacity:.6;pointer-events:none}
details.grupo{background:var(--papel);border:1px solid var(--linea);border-radius:10px;padding:12px 16px;margin:12px 0}
summary{cursor:pointer;list-style:none;display:flex;align-items:center;gap:10px}summary::-webkit-details-marker{display:none}
summary::before{content:'';flex:none;width:7px;height:7px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(-45deg);transition:transform .15s}
details[open]>summary::before{transform:rotate(45deg)}summary h2{margin:28px 0 8px}summary small{color:var(--suave)}
a{color:var(--acento)}.aviso{color:var(--alerta)}.tabla{overflow-x:auto}p{margin:4px 0}code{font-size:13px}
.aviso-reinicio{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:10px 12px;margin:8px 0;border-radius:8px;border:1px solid color-mix(in srgb,var(--acento) 45%,var(--linea));background:color-mix(in srgb,var(--acento) 8%,var(--papel))}
.toast{position:fixed;right:16px;bottom:16px;max-width:min(420px,calc(100vw - 32px));padding:12px 16px;border-radius:10px;background:var(--papel);
 border:1px solid var(--linea);border-left:6px solid var(--bien);box-shadow:0 8px 24px rgba(0,0,0,.18);animation:toast 6s forwards}
.toast.error{border-left-color:var(--alerta);animation-duration:12s}.toast b{display:block}
@keyframes toast{0%{opacity:0;transform:translateY(8px)}5%,85%{opacity:1;transform:none}100%{opacity:0;visibility:hidden}}
@media (prefers-reduced-motion:reduce){.toast{animation:none}}
.pestanas{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--linea);margin:8px 0 12px}
.pestanas a{padding:8px 14px;border:1px solid transparent;border-bottom:0;border-radius:8px 8px 0 0;color:var(--suave);text-decoration:none;margin-bottom:-1px;transition:color .15s,background .15s}
.pestanas a:hover{color:var(--tinta)}.pestanas a[aria-current]{background:var(--papel);border-color:var(--linea);color:var(--tinta);font-weight:600}
.pestanas a:focus-visible{outline:2px solid var(--acento);outline-offset:2px}
.marco{display:grid;grid-template-columns:200px minmax(0,1fr);min-height:100vh}
.secciones{position:sticky;top:0;align-self:start;display:flex;flex-direction:column;gap:2px;padding:24px 12px;height:100vh;box-sizing:border-box;border-right:1px solid var(--linea);background:var(--papel)}
.secciones b{font-size:12px;letter-spacing:.04em;text-transform:uppercase;color:var(--suave);padding:0 10px 8px}
.secciones a{padding:8px 10px;border-radius:8px;color:var(--tinta);text-decoration:none;transition:background .15s}
.secciones a:hover{background:var(--fondo)}.secciones a[aria-current]{background:var(--acento);color:#fff}
.secciones a:focus-visible{outline:2px solid var(--acento);outline-offset:2px}
.seccion{display:flex;align-items:center;gap:4px}.seccion a{flex:1}
.mover{display:none;gap:2px}.secciones.ordenando .mover{display:inline-flex}
.mover button,.ordenar{background:none;border:1px solid var(--linea);color:var(--suave);border-radius:6px;padding:0;min-width:32px;min-height:32px;font-size:14px;transition:color .15s,border-color .15s,transform .12s}
.mover button:hover,.ordenar:hover{color:var(--acento);border-color:var(--acento)}.mover button:active{transform:scale(.94)}
.seccion:first-of-type .mover [data-mover="-1"],.seccion:last-of-type .mover [data-mover="1"]{visibility:hidden}
.pie{margin-top:auto;display:flex;flex-direction:column;gap:6px}.ordenar{align-self:flex-start;padding:4px 10px;font-size:12px}.ordenar[aria-pressed="true"]{color:#fff;background:var(--acento);border-color:var(--acento)}
@media (max-width:720px){
  main{padding:16px 16px 64px}h1{font-size:26px}
  main table,main tbody,main td{display:block}main tr:has(th){display:none}
  main tr{display:flex;flex-wrap:wrap;align-items:flex-start;gap:6px 14px;padding:10px 0;border-bottom:1px solid var(--linea)}
  main td{border:0;padding:0;min-width:0;flex:1 1 40%}main td.foto{flex:0 0 44px}main td.ancho{flex:1 1 calc(100% - 64px)}
  main td.accion{flex:0 0 auto;margin-left:auto}
  main td[data-l]:not([data-l=""])::before{content:attr(data-l);display:block;font-size:11px;color:var(--suave);margin-bottom:2px}
  main td input[type=number],main td input:not([type]){width:100%}
  .tabla{overflow:visible}
  .marco{display:block}.secciones{position:static;height:auto;flex-direction:row;flex-wrap:wrap;padding:8px 16px;border-right:0;border-bottom:1px solid var(--linea)}
  .secciones b{display:none}.pie{margin:0 0 0 auto;flex-direction:row;align-items:center}
}
</style>
<div class="marco"><nav class="secciones" aria-label="Secciones">
  <b>Mercado Libre</b>
  ${order().map(k => { const t = esc(loaded.get(k).title); return `<div class="seccion" data-seccion="${k}"><a href="/panel/${k}" ${active === k ? 'aria-current="page"' : ''}>${t}</a>
    <span class="mover"><button type="button" data-mover="-1" aria-label="Subir ${t}">↑</button><button type="button" data-mover="1" aria-label="Bajar ${t}">↓</button></span></div>` }).join('')}
  <div class="pie"><a href="/panel/ajustes" ${active === 'ajustes' ? 'aria-current="page"' : ''}>Ajustes</a>${active === 'ajustes' ? '<button type="button" class="ordenar" aria-pressed="false">Ordenar secciones</button>' : ''}</div>
</nav><main>
${content}
</main></div><script>
function setup() {
  // Rótulos para las tarjetas del celular: cada celda toma el título de su columna.
  for (const t of document.querySelectorAll('main table')) {
    const heads = [...(t.rows[0]?.cells ?? [])].map(c => c.textContent.trim())
    for (const r of [...t.rows].slice(1)) [...r.cells].forEach((c, i) => {
      if (c.colSpan > 1 || c.dataset.l !== undefined) return
      c.dataset.l = heads[i] ?? ''
      if (['Publicación', 'Opción', 'Familia', 'Aviso', 'Motivo', 'Bloque'].includes(heads[i])) c.classList.add('ancho')
      if (!heads[i] && c.querySelector('form,a')) c.classList.add('accion')
    })
  }
  // Recuerda qué partes dejaste abiertas o cerradas en este navegador.
  for (const d of document.querySelectorAll('details[id]')) {
    try { const v = localStorage.getItem('parte:' + d.id); if (v !== null) d.open = v === '1' } catch {}
    // Con el toque y no con «toggle», que también salta al cargar la página y guardaba como elegido lo que venía abierto.
    d.querySelector('summary')?.addEventListener('click', () => { try { localStorage.setItem('parte:' + d.id, d.open ? '0' : '1') } catch {} })
  }
  // Un enlace a una parte cerrada la abre antes de saltar.
  for (const a of document.querySelectorAll('main a[href^="#"]')) a.addEventListener('click', () => {
    const target = document.querySelector(a.getAttribute('href'))
    if (target?.tagName === 'DETAILS') { target.open = true; const outer = target.parentElement?.closest('details'); if (outer) outer.open = true }
  })
}
setup()
// Al llegar de otra sección a una parte cerrada (#fam-3), se abre.
{ const t = location.hash && document.getElementById(location.hash.slice(1)); if (t?.tagName === 'DETAILS') { t.open = true; t.scrollIntoView() } }
// Sin recargar: los formularios se mandan en segundo plano y se reemplaza sólo lo que cambió. Si algo falla, se mandan como siempre.
const parse = async r => new DOMParser().parseFromString(await r.text(), 'text/html')
const showToast = doc => { document.querySelector('.toast')?.remove(); const t = doc.querySelector('.toast'); if (t) document.body.append(t) }
function swap(doc) {
  const next = doc.querySelector('main')
  if (!next) throw new Error('La respuesta no es una página del panel')
  document.querySelector('main').replaceWith(next)
  setup()
}
async function search(f) {
  const url = new URL(f.action, location).pathname + '?' + new URLSearchParams(new FormData(f))
  const doc = await parse(await fetch(url))
  // Un buscador cambia sólo sus resultados; un filtro sin lista propia (período, agrupar) cambia la página entera.
  const id = 'resultados-' + f.elements.cuenta?.value, results = document.getElementById(id), next = doc.getElementById(id)
  results && next ? results.replaceWith(next) : swap(doc)
  history.replaceState(null, '', url)
  showToast(doc)
  if (!results) document.dispatchEvent(new Event('panel:cambio'))
}
document.addEventListener('submit', async e => {
  const f = e.target
  if (e.defaultPrevented) return
  e.preventDefault()
  f.setAttribute('aria-busy', 'true')
  try {
    if (f.method === 'get') return await search(f)
    const doc = await parse(await fetch(e.submitter?.getAttribute('formaction') || f.action, { method: 'POST', body: new URLSearchParams(new FormData(f, e.submitter)) }))
    const y = scrollY
    swap(doc); scrollTo(0, y); showToast(doc)
    document.dispatchEvent(new Event('panel:cambio'))
  } catch { f.submit() } finally { f.removeAttribute('aria-busy') }
})
// Pestañas de cuenta y períodos: cambian el contenido sin recargar la página.
document.addEventListener('click', async e => {
  const a = e.target.closest('a[data-swap]')
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return
  e.preventDefault()
  try {
    const doc = await parse(await fetch(a.href))
    swap(doc)
    history.pushState(null, '', a.href)
    document.dispatchEvent(new Event('panel:cambio'))
  } catch { location.href = a.href }
})
addEventListener('popstate', () => location.reload())
// Ordenar secciones: «Ordenar» muestra ↑ ↓ y cada cambio se guarda al instante, igual en todos los dispositivos.
document.querySelector('.ordenar')?.addEventListener('click', e => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'
  e.currentTarget.setAttribute('aria-pressed', String(on)); e.currentTarget.textContent = on ? 'Listo' : 'Ordenar secciones'
  document.querySelector('.secciones').classList.toggle('ordenando', on)
})
document.querySelector('.secciones')?.addEventListener('click', async e => {
  const b = e.target.closest('[data-mover]'); if (!b) return
  const item = b.closest('.seccion'), other = b.dataset.mover === '-1' ? item.previousElementSibling : item.nextElementSibling
  if (!other?.classList.contains('seccion')) return
  b.dataset.mover === '-1' ? other.before(item) : other.after(item)
  b.focus()
  const orden = [...document.querySelectorAll('.seccion')].map(x => x.dataset.seccion).join(',')
  await fetch('/panel/secciones', { method: 'POST', body: new URLSearchParams({ orden }) }).catch(() => {})
})
// La búsqueda filtra mientras escribís.
let typing
document.addEventListener('input', e => {
  if (e.target.name !== 'q' || !e.target.form || !document.querySelector('[id^="resultados-"]')) return
  clearTimeout(typing)
  typing = setTimeout(() => search(e.target.form).catch(() => {}), 250)
})
</script>${toast ? `<div class="toast ${toast[0]}" role="status"><b>${toast[0] === 'ok' ? 'Listo' : 'Error'}</b>${esc(toast[1])}</div>` : ''}</html>`

  const idle = () => Promise.all(queues.map(add => add.idle()))
  return {
    server, blocks: loaded, problems, idle,
    start() { for (const b of loaded.values()) b.start?.() },
    async close() {
      for (const b of loaded.values()) b.stop?.()
      await new Promise(ok => server.close(ok))
      await idle()
      db.close()
    },
  }
}

// ponytail: SMTP mínimo por TLS directo (puerto 465), sin STARTTLS ni reintentos; alcanza para un aviso.
export async function smtpSend({ host, port = 465, user, pass, from, helo = 'localhost.localdomain', name = 'Panel' }, to, subject, text, connect = tlsConnect) {
  if (![from, to].every(a => email.test(a))) throw new Error('Remitente o destinatario inválido')
  const sock = connect(port, host, { servername: host })
  sock.setEncoding('utf8')
  let buffer = ''
  let wake = () => {}
  sock.on('data', d => { buffer += d; wake() })
  const ended = new Promise((_, fail) => {
    sock.once('error', fail)
    sock.once('close', () => fail(new Error('El servidor de correo cerró la conexión')))
  })
  ended.catch(() => {})
  // El error nombra sólo el paso: nunca lo enviado, que en el inicio de sesión es el usuario o la contraseña.
  const expect = async (ok, line, step) => {
    if (line !== undefined) sock.write(line + '\r\n')
    for (;;) {
      const m = /(?:^|\n)(\d{3}) [^\n]*\n$/.exec(buffer)
      if (m) {
        buffer = ''
        if (!ok.includes(Number(m[1]))) throw new Error(`El servidor de correo respondió ${m[1]} ${step}`)
        return
      }
      let timer
      await Promise.race([new Promise(r => { wake = r }), ended,
        new Promise((_, f) => { timer = setTimeout(() => f(new Error('Correo sin respuesta')), 15000) })])
        .finally(() => clearTimeout(timer))
    }
  }
  try {
    await expect([220], undefined, 'al conectar')
    // Algunos servidores (Postfix de DonWeb) rechazan con 504 un saludo que no sea un dominio completo.
    await expect([250], `EHLO ${helo}`, 'al saludo (EHLO)')
    await expect([334], 'AUTH LOGIN', 'al pedir el inicio de sesión')
    await expect([334], Buffer.from(user).toString('base64'), 'al usuario')
    await expect([235], Buffer.from(pass).toString('base64'), 'a la contraseña: revisá SMTP_USER y SMTP_PASS')
    await expect([250], `MAIL FROM:<${from}>`, 'al remitente')
    await expect([250, 251], `RCPT TO:<${to}>`, 'al destinatario')
    await expect([354], 'DATA', 'al empezar el mensaje')
    const message = [`From: =?UTF-8?B?${Buffer.from(name).toString('base64')}?= <${from}>`, `To: <${to}>`,
      `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`, `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '',
      ...text.split(/\r?\n/).map(l => l.startsWith('.') ? '.' + l : l)].join('\r\n')
    await expect([250], message + '\r\n.', 'al mensaje')
    sock.write('QUIT\r\n')
  } finally { sock.end() }
}

// Bloques que usa el portal si nadie configuró otros: los de este repo, en su versión publicada.
export const officialBlocks = ['inicio', 'stock', 'precios', 'etiquetas']
  .map(name => ({ repo: 'reyalejandro/panel-mercadolibre', ref: 'v1.0.4', path: 'bloques/' + name }))

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const service = await portal({
    database: env.STOCK_DATABASE, publicUrl: env.STOCK_PUBLIC_URL, appId: env.ML_APP_ID, clientSecret: env.ML_CLIENT_SECRET,
    callbackKey: env.STOCK_CALLBACK_KEY, panelPassword: env.STOCK_PANEL_PASSWORD, secretKey: env.STOCK_SECRET_KEY,
    channelKey: env.STOCK_CANAL_KEY || null, channelAccount: env.STOCK_CANAL_CUENTA || null,
    owner: env.BLOQUES_DUENO || 'reyalejandro',
    // BLOQUES: lista JSON de { "repo": "dueño/nombre", "ref": "v1.0.0" } o { "dir": "carpeta local" }.
    blocks: env.BLOQUES ? JSON.parse(env.BLOQUES) : officialBlocks,
    smtp: env.SMTP_USER && env.SMTP_PASS ? { host: env.SMTP_HOST || 'smtp.gmail.com', port: Number(env.SMTP_PORT || 465),
      user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.SMTP_FROM || env.SMTP_USER, name: env.SMTP_NAME || 'Panel' } : null,
  })
  service.server.listen(Number(env.PORT || 8080), '0.0.0.0', () => console.log(`portal escuchando en ${env.PORT || 8080}`))
  service.start()
  process.on('SIGTERM', () => service.close().then(() => process.exit(0)))
}
