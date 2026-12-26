# Enrutado — resumen operativo (R1–R19)

## Dos routers

| | Router de subagentes | Router de razonamiento |
|---|---|---|
| Hook | `tool.execute.before` (`opencode.tool.subagent`) | `context`, `experimental.model.resolve`, `prompt`, `retry` |
| Decide | Modelo free del hijo | Nivel de esfuerzo (variante) |
| Cuándo | Antes de crear el hijo | Primaria siempre; hijos con modelo de pago |

**Regla clave:** un hijo con modelo **free** → máximo de ese modelo (`child-max` /
`free-max`); un hijo con modelo **de pago** (fallback al padre o pago pedido) → pasa
por el router de razonamiento igual que la primaria de pago. Free primaria → máximo
(R19). La primaria de pago → clasificador (remoto → local → perfil), con aprendizaje y
piso de sesión.

## Reglas del router de subagentes

- **R1 — El padre manda (si el modelo existe).** Si el input trae `model`, se valida
  contra el **catálogo completo** (free y pago; se ignora `#variant` al validar el
  nombre base) y se deja `leave: parent-pinned-model`. Si no existe, se sustituye por
  un free válido y se marca `parent-model-missing:<modelo>`.
- **R2 — Solo free.** Nunca elige pago; filtro `cost[0].input === 0 && output === 0`.
- **R3 — Con herramientas.** `capabilities.tools === true`.
- **R4 — Visión si hace falta.** Agente visual o pistas de imagen en el prompt →
  el candidato debe aceptar `image`; si no hay, `leave: no-vision-candidate`.
- **R5 — Naturaleza del agente.** `bounded` (acotados) / `writer` (escritores) /
  `system` / `unknown`. `system` y `unknown` no se tocan.
- **R6 — Acotadas:** el más capaz dentro de la **banda de tamaño** (small <333K,
  medium <341K, large sin techo), no el más barato.
- **R7–R8 — Escritores:** `implement`/`hard` buscan el más capaz dentro de la banda y
  capacidad comparable al padre; tolerancia según categoría (`trivial` 25,
  `research` 15, `implement`/`hard` 1.5). `trivial`/`research` van al más barato que
  cumpla contexto y visión.
- **R9–R10 — Contexto:** escritores por tamaño (`small` 256K/techo 333K, `medium`
  262K/techo 341K, `large` 1M); acotadas mínimo 128K (retry reemplazo exige ≥200K).
- **R11 — Razonamiento máximo del modelo elegido** (no el del padre).
- **R12 — Sin candidato válido → deja el modelo del padre** (`leave`:
  `pool-exhausted`, `no-writer-candidate`, `no-vision-candidate`, etc.). Nunca escala
  a un pago nuevo.
- **R13 — Salud/rotación:** `exhausted` 1 h (cuota), `stuck` 5 min (timeout),
  `broken` 10 min (2 fallos), `eol` 24 h (HTTP 410 / fin de vida). Un modelo excluido
  desaparece del pool. `recordSuccess` no limpia `eol` vigente.
- **R14 — Retry de la primaria/sesión:** solo rota modelos que eligió el router
  (`routerModels`/`pendingEffort`). Rotación:
  - error que impide arrancar (429/cuota/auth/transporte/invalid-request/`go-active`)
    → rota al primer fallo;
  - error tras correr (timeout/interno) → `maxAttempts` (3) y luego rota;
  - conserva rasgos del fallido (`vision`, `tools`, `maxEffort`, contexto ≥200K);
  - reemplazo: preferir otro origen si la capacidad está a ≤2.5; en la misma
    sesión **no repetir** un modelo fallido durante **60 min** aunque su cooldown
    global expire; si no quedan candidatos, `retry-parent` al modelo **real** del
    padre;
  - tras cambiar modelo fuerza `decision = { retry: true, delay: 0 }` (OpenCode no
    reintenta `invalid-request`/cuota);
  - un modelo de pago del padre o pedido por el usuario → `retry-skip`
    (`not-router-chosen`), no se rota a pago.
- **R15 — Rapidez:** criterio débil opcional (`speedBias off|soft|strong`).
- **R16 — Piso de sesión:** el nivel no baja dentro de la misma sesión (salvo
  restricciones de `allowRaise`).
- **R17 - Máximo real del modelo:** `topReasoningVariantOfModel(variants)` (nivel, `thinking` o `default`); nunca inventa un
  nivel no soportado (`VariantUnavailableError`).
- **R18 — Hijo free:** máximo de su modelo, variante real aplicada antes de resolver
  el modelo y persistida en la sesión (`experimental.model.resolve` +
  `ctx.session.switchModel`). Hijo pago: router de razonamiento (R18b).
- **R19 — Sesión free:** máximo de su modelo (primaria; hijos free si
  `childMaxEffort: false`). `freeMax: false` desactiva el máximo automático de la
  primaria free.

## Cómo se aplica el razonamiento

- En OpenCode el nivel de razonamiento es la **variante** del modelo (`withVariant`
  aplica overlay de `settings`/`body`). Para hijos free y primaria free el router la
  fija en `experimental.model.resolve` y la persiste en la sesión.
- Para primaria paga / hijo pago el hook `context` propaga `options.reasoningEffort`
  decidido por el clasificador como opción semántica (viaja como `providerOptions`).
- Diario: `ejemplo` de `source`:
  - `pool` / `leave` + `why`: decisión de subagente;
  - `child-max`: hijo free al máximo (`effort` = nivel del modelo);
  - `free-max`: free al máximo (`primaria free` / `subagente free`);
  - `remoto`, `local`, `static`, `cache`, `... + learn`, `... + hold/floor`: router de
    razonamiento;
  - `retry-never-ran`, `retry-ran`, `retry-switch`, `retry-parent`, `retry-skip`,
    `retry-exhausted`.
