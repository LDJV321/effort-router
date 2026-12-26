---
name: effort-router
description: "Usar el plugin effort-router de OpenCode/OpenChamber: delegar a subagentes sin fijar modelo (el router elige el mejor free y le da su máximo razonamiento), pedir un modelo concreto solo si el usuario lo pide, entender por qué la primaria free va a máximo y la de pago la clasifica el router de razonamiento, qué esperar ante fallos/cuotas/EOL, y diagnosticar con /effort-router, /effort-router-modelos y /effort-router-rapido. Invocar cuando se vaya a usar la herramienta subagent, elegir modelo free, o depurar enrutado/razonamiento en OpenCode u OpenChamber."
license: MIT
---

# effort-router — cómo usarlo desde un agente

Plugin de OpenCode/OpenChamber con **dos routers distintos**:

1. **Router de subagentes:** elige el **mejor modelo free** para una delegación según
   tarea, capacidad, visión, herramientas, tamaño y salud; al modelo free elegido le
   aplica su **máximo razonamiento**. Solo rota modelos que él eligió.
2. **Router de razonamiento:** decide cuánto pensar en la **primaria** y en los
   **subagentes que usan modelo de pago** (fallback al padre o pago pedido). Usa
   clasificador (remoto o local, segun configuracion), historial de la sesion,
   aprendizaje por correcciones y piso de sesión.

Regla base: **free → máximo; pago → clasificador**. El precio nunca es criterio de
selección: el router nunca elige un modelo de pago por su cuenta.

## Al delegar con `subagent`

- **No pongas `model`** salvo que el usuario pida explícitamente un modelo concreto.
  El router rellena el mejor free y el hijo nace con el máximo de ese modelo.
- Escribe el prompt con la tarea y su alcance claros. Menciona las imágenes o
  archivos relevantes (`.jpg`, `.png`, screenshot, mockup, contact sheet…) para que
  se activen visión (R4) y la estimación de tamaño/dificultad.
- Usa el agente adecuado:
- Agentes configurados como `writers` (por defecto el subagente gen?rico `general`): se enrutan por capacidad y tama?o.
- Agentes configurados como `bounded` (por defecto `explore`): se tratan como tareas acotadas.
- Agentes del sistema (`build`, `plan` y auxiliares) y desconocidos: no se tocan por defecto. Los roles se configuran en `options.agents`.
- Si el usuario pide un **modelo concreto**, pásalo en el input de la tool:
  `model: "providerID/modelID"` o `"providerID/modelID#variant"`. El router lo
  respeta (R1) aunque sea de pago. Para un pago pedido, el razonamiento lo elige el
  router según la tarea; para un free, se aplica su máximo.
- No elijas tú un modelo free "mejor" ni cambies el modelo de un hijo a mano: el
  router ya aplica capacidad, visión, herramientas, contexto y salud. Si no hay free
  válido, deja el modelo real del padre (nunca escala a un pago nuevo).

## Si un subagente falla

**No cambies el modelo ni reintentes manualmente**: el hook de retry del router lo
hace solo y el resultado llega como `<background-result>`.

- EOL/410 (`end of life`) → modelo vetado 24 h; retry conserva visión/herramientas y
  máximo esfuerzo del reemplazo.
- Cuota free (`provider.go-active` / `provider.go-limit` / `free usage limit`) →
  rota al primer fallo y queda `exhausted` 1 h.
- Timeout de transporte (`provider.transport`) → `stuck` 5 min; fallo interno
  (`provider.internal`, p.ej. safety screening) → margen de `maxAttempts: 3` y luego
  rota.
- En una misma sesión, un modelo que ya falló no se reintenta durante **60 min**,
  aunque su cooldown global haya expirado. Se prefiere otro proveedor si la capacidad
  es parecida. Si no quedan candidatos nuevos, se vuelve al modelo **real del padre**.
- Un subagente que corre sobre el **modelo de pago del padre** (o un pago pedido) no
  se rota a otro pago: `retry-skip`. Lo maneja el padre.

## En la primaria

- No fijes `variant`/nivel de razonamiento a mano salvo que el usuario lo pida; el
  router aplica:
  - modelo **free** → máximo real de su modelo (variante + persistencia en sesión);
  - modelo **de pago** → clasificador por tarea + historial + aprendizaje + piso de
    sesión, con techo `ceiling: high` y `allowRaise: false` por defecto.
- Las correcciones/repetitions del usuario alimentan el aprendizaje (`learn.json`)
  y pueden subir el piso para ese agente.
- El router no cambia el modelo de la primaria elegido por el usuario; si el modelo
  free de la primaria agota cuota, `retry-skip` (no es modelo elegido por el router).

## Comandos y diagnóstico

- `/effort-router` — última decisión de esta sesión, modelo real y estado de
  clasificadores.
- `/effort-router-modelos` — fuerza relectura del catálogo y muestra cuántos free
  entran al pool.
- `/effort-router-rapido off|soft|strong` — peso opcional de la rapidez en
  subagentes (`off` por defecto).
- Diario local: `~/.local/state/opencode/effort-router/decisions.jsonl` (o
  `XDG_STATE_HOME/opencode/effort-router/decisions.jsonl`).
- Para diagnosticar, cita: `sessionID`, hora, `kind` (`subagent`/`primary`/`retry`),
  `source`, `model`, `effort`, `previous`, `why`, `error`/`errorDetail` y, en
  delegaciones, `taskKind`, `taskCategory`, `taskSize`, `needsVision`, `vision`,
  `contextTokens`, `capability`. No edites el estado ni el diario para "arreglar"
  una decisión.

## Configuración (solo si el usuario la pide)

Opciones del plugin en `opencode.jsonc` (`options`):
`mode: "apply" | "shadow"`, `chain: ["local"]` (clasificador remoto opt-in), `ceiling: "high"`,
`allowRaise: false`, `maxAttempts: 3`, `retrySwitch: true`, `childMaxEffort: true`,
`freeMax: true`, `sessionFloor: true`, `speedBias: "off"`,
`local.keepAlive: "10m"`, `journal: true`.

No hay telemetría propia: el estado (diario, aprendizaje, salud) es local del proceso o
de `~/.local/state/opencode/effort-router/`. La cadena por defecto es local; si se añade
el clasificador remoto a `chain`, el mensaje e historial se envían a un servicio externo.

## Referencias

- [`references/enrutado.md`](references/enrutado.md) — reglas resumidas R1–R19 y los
  dos routers.
- [`references/operacion.md`](references/operacion.md) — fallos/cooldowns, comandos,
  diario, configuración, pruebas y límites conocidos.
