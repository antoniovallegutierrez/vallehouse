# Tedee PRO con Bridge

1. En el [portal de Tedee](https://portal.tedee.com/personal-access-keys), crea una clave de acceso personal con los permisos `Device.Read`, `Lock.Operate` y `DeviceActivity.Read` (historial). En la pantalla de permisos son **Devices › Read**, **Operate › Lock** y **Device activities › Read**. No hacen falta permisos de escritura de dispositivos ni de administración de cuentas, móviles, organizaciones, accesos o Bridge. Limita su acceso a la cerradura que quieras usar, si el portal ofrece esa opción, y revisa su fecha de caducidad.
2. En Cloudflare, añade esa clave como secreto con el nombre `TEDEE_KEY`. No la pongas en GitHub ni la compartas por el chat.
3. Copia el contenido actualizado de `worker.js` en tu Worker y pulsa Deploy. La app necesita también publicar `index.html` e `icons/tedee.svg`.

La tarjeta **Tedee** muestra el último estado comunicado por el servicio y la batería. El Bridge debe estar conectado a Internet y a la cerradura. «Cerrada con llave» describe el cierre, no confirma que la hoja de la puerta esté cerrada.

## Controles disponibles

- **Abrir:** desbloquea y recoge el resbalón (`unlock`, modo 4).
- **Cerrar con llave:** echa la llave (`lock`).
- **Desbloquear sin abrir:** quita el cierre sin recoger el resbalón (`unlock`, modo 3).
- **Solo resbalón:** recoge únicamente el resbalón, si ya está desbloqueada (`pull`).
- **Últimas actividades:** consulta bajo demanda las últimas 20 actividades, con fecha y el usuario que indique Tedee. Si el servicio no facilita el usuario, muestra «Sin usuario identificado». No se atribuyen acciones manuales o automáticas a una persona por suposición.
- **Información:** estado del cierre, conexión, batería y carga, último cambio y cierre automático (solo consulta). Si hay sensor de puerta, muestra su estado; no lo deduce de la posición de la cerradura.

Todas las órdenes piden confirmación y mantienen la protección de Face ID que ya usa el telefonillo. Si Tedee indica que la cerradura está ocupada, sin conexión o sin permiso de control remoto, no se envía la orden. Si el sensor indica que la puerta está abierta, se bloquea «Cerrar con llave». El control del resbalón requiere tenerlo configurado en Tedee.

No se incluyen órdenes forzadas, recalibración, cambios de ajustes, actualización de firmware ni administración de usuarios, llaves, accesos o permisos. Esas operaciones no forman parte del control cotidiano aprobado y se mantienen en Tedee.

La aceptación de una orden no demuestra que se haya completado el movimiento. La app vuelve a consultar el estado después de enviarla y permite actualizarlo manualmente. Ante un error, comprueba la cerradura antes de repetir. No se reintentan automáticamente las órdenes físicas.

## Comprobación real

Haz la primera prueba estando junto a la puerta y con una llave disponible. Comprueba estado, batería, cancelación de la confirmación, apertura y cierre. La comprobación local usa respuestas simuladas; el funcionamiento físico solo puede confirmarse con tu equipo conectado.

Documentación: [API oficial](https://api.tedee.com/swagger/index.html) y [claves de acceso personales](https://tedee-tedee-api-doc.readthedocs-hosted.com/en/latest/howtos/authenticate.html#personal-access-key).
