# Regresión del estado del modo continuo

Desde la raíz del repositorio:

```sh
node --test tests/cmode-state.test.mjs
```

Estas pruebas usan únicamente módulos integrados de Node.js, Nuki simulado y
almacenamiento en memoria. No necesitan secretos ni envían órdenes a dispositivos.

Cuando existe un temporizador persistido pero Nuki no permite confirmar su
estado, `/cmode` devuelve sus metadatos con `active: null` y `stateError`. No
devuelve un `error` global que impida a la app recuperar el temporizador.
`active: null` no significa desactivado: la cuenta atrás y la parada siguen
disponibles, pero el estado físico es desconocido.

Una parada envía OFF al dispositivo guardado. Si no se puede leer su estado, el
temporizador y los reintentos permanecen hasta confirmar la desactivación.
Sin temporizador, los errores de Nuki mantienen la respuesta de error existente.
Los errores de almacenamiento tampoco se convierten en una respuesta parcial.
