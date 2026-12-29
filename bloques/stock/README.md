# Stock dinámico

Cada venta de Mercado Libre baja el stock de su familia de publicaciones. El padre (×1) muestra el stock y cada hijo ×N muestra stock ÷ N.

- **Ventas:** las avisa `orders_v2`. Cada 1 minuto (configurable) una revisión de respaldo corrige lo que se haya perdido. Cada venta queda registrada por orden y familia: nunca descuenta dos veces.
- **Escritura:** los avisos del mismo User Product se escriben una vez, en la dirección de venta y con `x-version`. Los Full no se tocan.
- **Cancelaciones antes de despachar:** vuelven al stock enseguida, sin pasar lo que informa Fixy: si el depósito ya la había preparado, falta hasta que la reingrese.
- **Devoluciones (venta cancelada después de despachar):** quedan «en camino» y suman cuando llegan al depósito.
  - Con reclamo, cuando el tramo hacia la dirección del vendedor figura entregado. Las devoluciones parciales suman sólo lo devuelto.
  - Sin reclamo, cuando el envío figura devuelto.
  - También se pueden sumar a mano con «Ya la recibí».
- **Página:**
  - etiquetas para imprimir: las pendientes de la cuenta, de cualquier día (la lista de Ventas y etiquetas, resumida);
  - cantidades con «para todas»;
  - buscador con foto;
  - familias, que se pueden renombrar;
  - copias automáticas antes de cada cambio que borra o pisa;
  - exportar e importar;
  - descontado por día y últimas ventas.
- **Correo:** avisa cuando una familia llega al número elegido.
- **Fixy:** `FIXY_API_TOKEN_<cuenta>` asigna un depósito al vendedor correspondiente. Las instalaciones sin `STOCK_CANAL_CUENTA` admiten `FIXY_API_TOKEN` como valor general. Lo que entra al depósito por el SKU del padre se suma a la familia. Los despachos ya fueron descontados por la venta.
- **Otro canal (tienda web), con `STOCK_CANAL_KEY` y `STOCK_CANAL_CUENTA`**. La cuenta identifica al vendedor cuyas familias y pedidos puede consultar o modificar el canal. Cada pedido usa `Authorization: Bearer <clave>`:
  - `GET /canal/stock/saldo`: `{ saldos: [{ sku, stock }], pedidos: [{ pedido, cancelado }] }`. Saldo por SKU del padre y los pedidos web anotados en los últimos 40 días.
  - `POST /canal/stock/venta` `{ pedido, items: [{ sku, unidades }] }`: descuenta una sola vez por pedido y actualiza los avisos. Los SKU sin familia se ignoran.
  - `POST /canal/stock/cancelacion` `{ pedido }`: devuelve las unidades una sola vez. Sólo para pedidos que no salieron del depósito; lo devuelto después lo suma Fixy.
  - Las ventas web aparecen en «Últimas ventas» como `web:<pedido>`.
