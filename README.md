# Panel Mercado Libre: portal por bloques

Un panel privado para vendedores de Mercado Libre. El portal se ocupa de lo común:

- conectar una o varias cuentas con OAuth (PKCE) y renovar los tokens;
- la contraseña del panel;
- recibir las notificaciones de Mercado Libre;
- mandar avisos por correo.

Cada sección es un **bloque**: una carpeta con un `bloque.mjs` dentro de un repo de GitHub (los oficiales están en [`bloques/`](bloques/)). El portal baja el repo en una **versión fija** (un tag), lo guarda al lado de la base y muestra cada bloque en la barra lateral. Los bloques se agregan, cambian de versión o se quitan desde **Ajustes → Bloques**, sin tocar el código del portal.

Tareas y avances: [proyecto Panel Mercado Libre](https://github.com/users/reyalejandro/projects/3).

Node 26, **sin dependencias** (`node:http`, `node:sqlite`, `node:crypto`, `node:tls`). Funciona igual en una PC y en un servidor.

| Bloque | Qué hace |
|---|---|
| [Inicio](bloques/inicio/) | Resumen del negocio, lo que costó cada envío (Flex con la tarifa del transporte y drop-off), lo que deja Mercado Libre y la **ganancia real** después de todos los gastos, con gráfico de torta y costos editables |
| [Stock dinámico](bloques/stock/) | Cada venta baja el stock de su familia de publicaciones (padre ×1, hijos ×N); las devoluciones vuelven solas al llegar al depósito. Con un token de Fixy, lo que entra al depósito de Fixy (por el SKU del padre) se suma solo. Una tienda web puede vender del mismo stock (`STOCK_CANAL_KEY`) |
| [Precios dinámicos](bloques/precios/) | Iguala la ganancia entre las opciones de compra de un producto, a mano o automático |
| [Etiquetas](bloques/etiquetas/) | Envíos para imprimir, etiquetas oficiales acomodadas en A4, desde la PC o el celular |

## Cómo funciona

```
Mercado Libre ──webhook──▶ portal ──▶ bloque.webhook({ topic, account, resource })
navegador ──/panel/<id>──▶ portal (contraseña, pestañas de cuenta, barra lateral) ──▶ bloque.page() / bloque.route()
GitHub ──repo en un tag fijo──▶ portal (al arrancar; copia guardada si GitHub no responde) ──▶ bloques/<nombre>/bloque.mjs
```

- **Cuentas:** los tokens se guardan cifrados con AES-256-GCM en SQLite. Sólo el portal renueva: el refresh token de Mercado Libre es de uso único. El editor de escritorio puede pedir el token vigente en `/editor/token`, con su propia clave.
- **Ritmo:** todas las llamadas a Mercado Libre pasan por `ml()`, con 650 ms entre consultas y reintentos ante un 429. Las urgentes (`mlUrgent`, una venta que llegó por aviso) pasan antes que el trabajo de fondo.
- **Página:** se ve bien en el celular (cada fila de tabla pasa a ser una tarjeta). Los formularios se mandan sin recargar y el aviso de Listo o Error aparece abajo a la derecha. El orden de las secciones se cambia con **Ordenar** y se guarda en el servidor.
- **Seguridad:**
  - Contraseña única: el usuario puede ser cualquiera. Tras 10 intentos fallidos, esa dirección queda bloqueada 10 minutos.
  - Los formularios sólo se aceptan si vienen de la misma página (Origin).
  - El webhook usa una ruta secreta.
  - Sólo se cargan bloques de la cuenta de GitHub configurada (`BLOQUES_DUENO`) y en la versión elegida: un commit nuevo en GitHub no llega al panel hasta que elegís esa versión y reiniciás.

## Escribir un bloque

1. En un repo de tu cuenta de GitHub (este mismo u otro), creá una carpeta con un `bloque.mjs` que exporte por defecto una función:

```js
export default function (ctx) {
  return {
    id: 'notas',                 // a-z, 2 a 20 letras: la sección vive en /panel/notas
    title: 'Notas',              // nombre en la barra lateral
    // Contenido de la sección. El portal agrega las pestañas de cuenta después del <h1>.
    async page(params, { accounts, shown }) { return `<h1>Notas</h1><p>Cuenta: ${ctx.esc(shown?.name)}</p>` },
    // Formularios y datos de /panel/notas/… Devolvé null si la ruta no es tuya.
    async route({ method, path, form, params, account, headers }) {
      if (method === 'POST' && path === '/panel/notas/guardar') { ctx.save('nota:' + account(), form.get('texto')); return { ok: 'Guardada' } }
      return null
    },
    webhook({ topic, account, resource }) {},   // opcional: avisos de Mercado Libre (orders_v2, items_prices…)
    start() {}, stop() {},                       // opcional: trabajo periódico
    accountRemoved(account) {},                  // opcional: antes de quitar una cuenta
  }
}
```

2. Publicá un tag (`git tag v1.0.0 && git push --tags`).
3. En el panel, en **Ajustes → Bloques**, agregá `tu-cuenta/tu-repo`, la versión y la carpeta (por ejemplo `bloques/notas`) y tocá **Reiniciar y aplicar**. «Ver versiones» cambia de una vez la versión de todos los bloques de un repo.

**Lo que recibe `ctx`:**

| Campo | Para qué |
|---|---|
| `ml(cuenta, ruta, método?, cuerpo?, versión?, bytes?)`, `mlUrgent(…)` | Llamada a la API de Mercado Libre con el token vigente de la cuenta; la urgente pasa primero |
| `itemsByIds`, `catalog(cuenta)` | Avisos por ID (de a 20) y catálogo completo de la cuenta (10 minutos en memoria) |
| `db`, `tx`, `setting`, `save` | La base SQLite (cada bloque crea sus tablas), transacciones y ajustes clave/valor |
| `notify(asunto, texto)` | Correo al destinatario de Ajustes |
| `queue()` | Cola en serie para trabajo en segundo plano |
| `accounts()`, `esc`, `int`, `norm`, `date`, `dayMonth`, `now`, `log`, `origin`, `mailReady`, `folder` | Cuentas activas, escape HTML, números, búsqueda sin tildes, fechas de Argentina, reloj, registro, dirección pública, si hay correo y carpeta del bloque |

Respuestas de `route()`:

- `{ ok: 'mensaje' }` vuelve a la sección con el aviso;
- `{ location }` redirige;
- `{ body, type, headers, status }` es una respuesta directa (JSON, PDF, archivos).

Un error lanzado vuelve como aviso. Si el error trae `status`, vuelve como texto.

**Probar un bloque sin publicarlo:** `BLOQUES='[{"dir":"bloques/mi-bloque"}]' node portal.mjs` lo carga desde la carpeta.

## Correr

| Variable | Valor |
|---|---|
| `STOCK_DATABASE` | Archivo SQLite (los bloques bajados quedan en `bloques/` al lado) |
| `STOCK_PUBLIC_URL` | Dirección pública del panel, por ejemplo `https://panel.tudominio.com` |
| `ML_APP_ID`, `ML_CLIENT_SECRET` | Tu app de Mercado Libre Developers. Retorno: `<STOCK_PUBLIC_URL>/panel/oauth`; notificaciones: `<STOCK_PUBLIC_URL>/webhooks/mercadolibre/<STOCK_CALLBACK_KEY>` |
| `STOCK_CALLBACK_KEY`, `STOCK_SECRET_KEY` | Dos claves hex de 64 caracteres distintas (`openssl rand -hex 32`) |
| `STOCK_PANEL_PASSWORD` | Contraseña del panel (12 caracteres o más) |
| `STOCK_EDITOR_KEY` | Opcional: clave hex para que un editor de escritorio pida el token |
| `STOCK_CANAL_KEY` | Opcional: clave hex para que otro canal (una tienda web) venda del mismo stock por `/canal/stock/…` |
| `FIXY_API_TOKEN`, `FIXY_API_TOKEN_<cuenta>` | Opcional: token de Fixy para todas las cuentas o para la cuenta de Mercado Libre con ese número |
| `SMTP_USER`, `SMTP_PASS`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, `SMTP_NAME` | Opcional: casilla para los avisos (SMTP con TLS directo en el 465) |
| `BLOQUES` | Opcional: lista JSON de `{ "repo": "cuenta/nombre", "ref": "v1.0.0", "path": "bloques/stock" }` o `{ "dir": "carpeta" }`. Sin ella, los cuatro bloques oficiales de este repo |
| `BLOQUES_DUENO` | Cuenta de GitHub de la que se aceptan bloques (por defecto `reyalejandro`) |

```sh
node portal.mjs                 # en la PC
docker build -t panel-mercadolibre . && docker run -v datos:/data --env-file … panel-mercadolibre
```

Para aplicar un cambio de bloques, el portal se cierra y Docker lo vuelve a levantar (`restart: unless-stopped`). En la PC, volvé a ejecutar `node portal.mjs`.

## Pruebas

```sh
node --test
```

Las pruebas usan un Mercado Libre y un GitHub falsos en localhost. Cubren ventas, duplicados, cancelaciones, devoluciones (con y sin reclamo, parciales), renovación del token, la ronda de respaldo, precios, etiquetas, la ganancia real con envíos Flex y drop-off, la carga de bloques desde GitHub (versión fija, cuenta dueña, copia guardada) y el correo.
