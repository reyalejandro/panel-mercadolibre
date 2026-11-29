# Stock dinámico

Cada venta de Mercado Libre baja el stock de su familia de publicaciones. El padre (×1) muestra el stock y cada hijo ×N muestra stock ÷ N.

- **Ventas:** las avisa `orders_v2`. Cada 1 minuto (configurable) una revisión de respaldo corrige lo que se haya perdido. Cada venta queda registrada por orden y familia: nunca descuenta dos veces.
- **Escritura:** los avisos del mismo User Product se escriben una vez, en la dirección de venta y con `x-version`. Los Full no se tocan.
- **Cancelaciones antes de despachar:** vuelven al stock enseguida.
- **Devoluciones (venta cancelada después de despachar):** quedan «en camino» y suman cuando llegan al depósito.
  - Con reclamo, cuando el tramo hacia la dirección del vendedor figura entregado. Las devoluciones parciales suman sólo lo devuelto.
  - Sin reclamo, cuando el envío figura devuelto.
  - También se pueden sumar a mano con «Ya la recibí».
- **Página:**
  - cantidades con «para todas»;
  - buscador con foto;
  - familias, que se pueden renombrar;
  - copias automáticas antes de cada cambio que borra o pisa;
  - exportar e importar;
  - descontado por día y últimas ventas.
- **Correo:** avisa cuando una familia llega al número elegido.
- **Fixy:** con `FIXY_API_TOKEN` (todas las cuentas) o `FIXY_API_TOKEN_<cuenta>` (una cuenta de Mercado Libre), lo que entra al depósito por el SKU del padre se suma a la familia. Los despachos no descuentan de nuevo: la venta ya descontó.
- **Otro canal (tienda web), con `STOCK_CANAL_KEY`** y `Authorization: Bearer <clave>`:
  - `GET /canal/stock/saldo`: `{ saldos: [{ sku, stock }], pedidos: [{ pedido, cancelado }] }`. Saldo por SKU del padre y los pedidos web anotados en los últimos 40 días.
  - `POST /canal/stock/venta` `{ pedido, items: [{ sku, unidades }] }`: descuenta una sola vez por pedido y actualiza los avisos. Los SKU sin familia se ignoran.
  - `POST /canal/stock/cancelacion` `{ pedido }`: devuelve las unidades una sola vez. Sólo para pedidos que no salieron del depósito; lo devuelto después lo suma Fixy.
  - Las ventas web aparecen en «Últimas ventas» como `web:<pedido>`.
