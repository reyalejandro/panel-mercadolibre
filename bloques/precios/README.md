# Precios dinámicos

Escribís el precio de la opción principal y las otras opciones de compra del mismo producto (otro tipo de publicación o cuotas) quedan con la misma ganancia: precio − cargo de Mercado Libre − envío − impuestos, redondeado hacia arriba a $100. Las variantes son otro producto y no se tocan.

- **Editor de precios:** una tabla con todos los productos (también los de una sola opción), como las cantidades de stock: escribís el nuevo de los que quieras cambiar, **Calcular** muestra cómo quedarían y **Aplicar** los escribe juntos. Un switch elige qué escribís: **el precio que ve el cliente** (la principal queda con ese precio) o **lo que te queda** (precio − comisión − envío de Mercado Libre, sin impuestos ni otros gastos; se busca el menor precio de a $100 que deje al menos eso). En los dos casos las otras opciones de compra quedan con la misma ganancia que la principal.
- **Calcular y aplicar:** **Calcular** sólo muestra el resultado. **Aplicar** escribe y vuelve a leer cada precio.
- **Automático, por producto:** cuando cambia la principal en Mercado Libre (`items_prices`), iguala sus opciones solo y avisa por correo. Cada 30 minutos una revisión corrige lo que se haya perdido.
- **Impuestos:** salen de las retenciones de las últimas 50 ventas, o se cargan como un porcentaje por cuenta.
- **Bloqueos:** una opción no se iguala si tiene una promoción, automatización de precios, otra moneda, otros canales, no usa Mercado Envíos o no tiene envío gratis.
