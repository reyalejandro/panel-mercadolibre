# Ventas y etiquetas

Las ventas de un período por cuenta, como en Mercado Libre, y sus etiquetas oficiales para imprimir.

- **Cabecera:** el próximo corte del día con lo que falta (el de Flex sale de la suscripción Flex de la cuenta en Mercado Libre; si no hay, el plazo de despacho más cercano) y el resumen del período: ventas, unidades y lo que te queda neto.
- **Filtros:** pendientes (al entrar: todo lo que tiene la etiqueta lista y no se despachó, sin importar qué día se vendió), hoy, ayer, 7 días o un rango de hasta 31 días; y para imprimir, para entregar o todas, con la cantidad de cada una. Las entregadas no se listan, pero suman en el resumen.
- **Cada venta:** foto, día y hora en que se hizo (en un carrito, la primera compra), Flex o el tipo de envío, unidades, ciudad, «entregar / despachar hoy antes de las X» (`estimated_handling_limit` del envío), precio y lo que te queda. El neto sale de Inicio cuando ya leyó la facturación de la venta; si no, se estima con la comisión de la venta y se marca «aprox.».
- **Impresión:** las elegidas, en **hoja A4** (1 a 20 por hoja; 3 es el tamaño oficial; las etiquetas van derechas o de costado solas, como salgan más grandes), **térmica 10 × 15** (una por rótulo) o **Zebra** (el ZPL de Mercado Libre, para descargar). Arranca en térmica si la cuenta tiene una impresora térmica elegida en Mercado Libre. **Compartir por WhatsApp** abre el menú de compartir con el mismo PDF; en una computadora sin ese menú, lo descarga. Mercado Libre marca las etiquetas como impresas al traerlas.

El armado del PDF y la impresión pasan en el navegador con pdf.js y pdf-lib (en `archivos/lib`, con sus licencias), que se sirven comprimidos sólo en esta sección. En iPhone se imprime desde el PDF («Abrir para imprimir» → Imprimir): Safari encoge las páginas web al imprimirlas. Sin animaciones, por pedido del dueño.
