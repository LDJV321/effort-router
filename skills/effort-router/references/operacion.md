# Operación, diagnóstico y configuración

## Comandos en OpenCode/OpenChamber

| Comando | Qué hace |
|---|---|
| `/effort-router` | Muestra modelo real de la sesión, última decisión (`source`, `effort`, `previous`, `model`, `why`, latencia), historial reciente y estado de clasificadores remoto/local. |
| `/effort-router-modelos` | Fuerza relectura del catálogo y muestra cuántos modelos free válidos entran al pool y los 5 primeros. |
| `/effort-router-rapido off\|soft\|strong` | Cambia el peso de rapidez para elegir modelo de subagente. Por defecto `off`. |

## Diario

- Ruta: `~/.local/state/opencode/effort-router/decisions.jsonl` (o
  `XDG_STATE_HOME/opencode/effort-router/decisions.jsonl`).
- Estado adicional local: `learn.json` (piso aprendido por correcciones),
  `speed.json` (mediciones de latencia por modelo).
- Campos útiles de una entrada: `at`, `sessionID`, `agent`, `kind`
  (`subagent`/`primary`/`retry`/`outcome`/`learn`), `source`, `effort`, `previous`,
  `model`, `variants`, `why`, `ms`, `error`, `errorDetail`, `taskKind`,
  `taskCategory`, `taskSize`, `categorySource`, `speedBias`, `needsVision`, `tools`,
  `vision`, `contextTokens`, `capability`.
- Al reportar un problema, incluye `sessionID`, hora UTC, `kind`, `source`, `model`,
  `effort`, `why`, `error`/`errorDetail` y si es hijo (`parentID` o
  `metadata.openchamber.parentID`). No edites el diario ni `learn.json` a mano.

## Fallos y cooldowns

| Fallo | Tipo/Texto | Estado | Comportamiento |
|---|---|---|---|
| Fin de vida (EOL) | HTTP 410 `provider.invalid-request`, “end of life / no longer available / deprecated” | `eol` 24 h | Retry rota con visión/tools/maxEffort; no lo limpia `recordSuccess` |
| Cuota free | `provider.go-active`, `provider.go-limit`, `free usage limit`, `429`, `quota` | `exhausted` 1 h | Rota al primer fallo y fuerza retry |
| Timeout transporte | `provider.transport`, `Timed out waiting...` | `stuck` 5 min | Rota; 60 min vetado en la misma sesión; prefiere otro origen |
| Fallo interno | `provider.internal` (p.ej. safety screening) | `maxAttempts` 3 y luego rota | Cuenta intentos 2/3 → 3/3; `recordBroken` |
| Error genérico | otro | `broken` (2 fallos/10 min) | Rotación tras el margen |

- `retry-never-ran` = el modelo no arrancó; `retry-ran` = corrió y falló;
  `retry-switch` = cambió de modelo; `retry-parent` = sin reemplazo, vuelve al modelo
  real del padre; `retry-skip` = no era modelo del router; `retry-exhausted` = sin
  reemplazo ni padre.
- Un hijo en modelo de pago del padre o pago explícito **no** se rota (`retry-skip`);
  su razonamiento lo clasifica el router de razonamiento.
- En sesiones hijas `sessionParents` guarda el modelo real del padre
  (`ctx.session.get(parentID)`), no el inicial del hijo.

## Configuración (`opencode.jsonc` → `plugins` → `options`)

Valores por defecto actuales:

```jsonc
{
  "mode": "apply",            // "shadow" solo registra
  "chain": ["local"],
  "ceiling": "high",
  "allowRaise": false,
  "speedBias": "off",
  "retrySwitch": true,
  "maxAttempts": 3,
  "sessionFloor": true,
  "childMaxEffort": true,      // hijo free al máximo
  "freeMax": true,             // sesión free al máximo
  "journal": true,
  "local": { "keepAlive": "10m" }
}
```

- `childMaxEffort: false` → los hijos free pasan por `freeMax`; si ambos están a
  `false`, se clasifican como cualquier sesión.
- `freeMax: false` → primaria free pasa por el clasificador; los hijos free siguen
  en `child-max` si `childMaxEffort` está activo.
- `retrySwitch: false` → no rota modelos en reintentos.
- Sin activar servicios externos ni modelos de pago desde el router: nunca elige pago.

## Pruebas (para mantenedores)

En el repo del plugin:

```bash
node tests/run.mjs       # o npm test
```

Cubre 11 probes sin red (arnés): `architecture` (free vs pago, primary/subagent,
R1 pagos explícitos, fallback padre real, aprendizaje), `toggles`, `variant-persist`,
`fixes`, `cycle`, `goactive`, `clasificacion`, `eol`, `complete`, `setup`, `mods`.
Los probes usan un stub de `@opencode/plugin` en `node_modules/@opencode/plugin`
creado automáticamente por el runner si falta; el estado va a
`os.tmpdir()/effort-router-tests`.

Referencias de la skill: `enrutado.md` y `operacion.md` en esta misma carpeta.

## Límites conocidos

- No hay telemetría propia; el estado es local. La cadena por defecto es local; el clasificador remoto es opt-in y envía mensaje/historial a un servicio externo.
- La detección de visión en subagentes se basa en el agente y en pistas de imagen del
  prompt, no en adjuntos binarios.
- Un modelo free cuyo servicio devuelve errores de visión (`NO-VISION`) pese a
  catalogar `image` no puede detectarse desde el router sin una señal explícita.
- El clasificador puede infravalorar una tarea; con `allowRaise: false` no sube por
  encima de lo ya pedido.
- Si todo el pool free falla y no hay padre conocido, la sesión puede terminar con el
  error del servicio (`retry-exhausted`).
