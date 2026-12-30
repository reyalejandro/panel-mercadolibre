# Inicio

El resumen del negocio y lo que realmente se gasta y se gana en Mercado Libre. Cinco apartados: **Resumen**, **Envíos**, **Paquetes**, **Ganancia** y **Costos**. El período (día, semana, mes, 7 días, 30 días o fechas elegidas) se aplica al elegirlo y se mueve con las flechas.

- **Datos exactos de Mercado Libre:** cada 15 minutos trae las ventas de los últimos 60 días con sus cargos (`/billing/integration/group/ML/order/details`: comisión `CVFV`, cargo fijo `CVFF`, retenciones), el costo de envío (`/shipments/{id}/costs`) y la localidad de entrega. Quedan guardados: la página abre al instante. Con la página abierta se actualiza sola: se vuelve a leer cada minuto y pide datos nuevos si tienen más de 5 minutos.
- **Cargos de la cuenta:** una vez por día lee la facturación de los dos últimos períodos (`/billing/integration/periods/key/{key}/group/ML/details`) y guarda lo que no es de una venta: publicidad (Product Ads y seguidores, menos sus anulaciones), mantenimiento de Mi página, el dinero en garantía de reputación y percepciones. Se descuentan en la fecha de cada cargo, en «Lo que deja Mercado Libre» y en la ganancia real; al buscar una venta no se cuentan.
- **Consulta directa:** `/panel/inicio/consulta?cuenta=…&ruta=/users/…` devuelve la respuesta de Mercado Libre tal cual. Sólo lee, y sólo reputación, ventas, envíos y reclamos.
- **Volvieron a comprarte** (en Resumen): con todas las ventas guardadas (la primera vez trae las que da Mercado Libre, los últimos 12 meses; desde ahí se acumulan), los compradores con más de una compra, agrupados por cantidad de compras. Cada uno muestra su recorrido: fecha de cada compra y los días entre una y la siguiente. Un carrito con varios productos es una compra; las canceladas no cuentan. El nombre es el destinatario de su último envío (una consulta por comprador que vuelve). Tiene su propio filtro (todas las compras, un año, un mes, una semana de lunes a domingo o un rango de fechas): sólo cuentan las compras dentro de ese lapso. **Exportar compradores (CSV)** baja todos los compradores del filtro, también los de una sola compra, con ID, apodo, nombre, cantidad de compras, primera y última, días entre compras, fechas, total comprado y números de pedido (punto y coma, para abrir en Excel).
- **Envíos:** por día, semana o mes, con búsqueda y filtro Flex / drop-off (los dos de entrada).
  - **Drop-off:** se toma lo que cobra Mercado Libre.
  - **Flex:** el transporte cobra por zona (tarifas editables) y Mercado Libre paga su parte. Mientras no la informe, se estima con el 100 % de su costo debajo del umbral (por defecto $33.000 por compra) y con el porcentaje configurado desde el umbral (por defecto 10 %).
  - La tabla trae los partidos de Fixy y las localidades de cada uno que Mercado Libre informa a veces en lugar del partido (Villa Ballester, Olivos, Bella Vista…). Una localidad que no está se elige una sola vez y queda guardada.
- **Paquetes:** lo que cuesta la mercadería de cada paquete (un carrito es un paquete), día por día, con el costo por unidad de Costos y cuántos productos hay que entregar: los packs de cada familia de stock (80 paños son 8 packs de 10) o, sin familia, las unidades vendidas.
  - Cada paquete cuenta el día que sale: el escaneo en el punto de despacho (drop-off) o la salida a la calle (Flex). Mientras no salga, el límite de despacho de Mercado Libre (`/shipments/{id}/sla`), que ya tiene en cuenta el horario de corte, los fines de semana y los feriados.
  - **Costo por paño:** se cambia ahí mismo o en Costos y recalcula todas las familias que en Costos dicen cuántos paños traen. Vale para todos los paquetes, también los anteriores.
- **Ganancia:** gráfico de torta con dos vistas.
  - **Lo que deja Mercado Libre:** lo que te deposita.
  - **Ganancia real:** descuenta además el transporte, el costo de la mercadería y los gastos del negocio. No descuenta ocio ni inversiones.
- **Costos:**
  - el costo por unidad de cada familia de stock (si está el bloque de stock);
  - gastos por venta, por unidad, por mes (se reparten según los días del período), como porcentaje de lo vendido o por envío Flex o drop-off;
  - las tarifas del transporte.
