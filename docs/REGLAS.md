# Reglas del router

Este documento resume las reglas públicas del plugin. La implementación está en
`src/` y los tests en `tests/`.

## Dos routers

| Router | Qué decide | Entrada |
|---|---|---|
| Subagentes | Qué modelo free usa una delegación y su variante máxima | Tool `subagent` |
| Razonamiento | Cuánto esfuerzo/variante usar en la sesión primaria y en hijos con modelo de pago | Hook `context` / `experimental.model.resolve` |

Regla base: **free → máximo; pago → clasificador**. El router nunca elige un
modelo de pago por su cuenta.

## Flujo de decisión

![Flujo de decisión](assets/flujo-decision.svg)

Más detalle de módulos y hooks en [`ARQUITECTURA.md`](ARQUITECTURA.md).

## Clasificador local (Ollama) y categor?as

La cadena por defecto es `["local"]`. El clasificador local usa Ollama en
`http://127.0.0.1:11434/api/generate` con el modelo
`hf.co/katanemo/Arch-Router-1.5B.gguf:latest` (configurable con `options.local`).
El modelo est? entrenado para enrutar la conversaci?n a rutas con nombre: las rutas
`trivial`, `research`, `implement` y `hard` se traducen a esfuerzo.

| Categor?a | Esfuerzo base |
|---|---|
| `trivial`, `research` | `low` |
| `implement` | `medium` |
| `hard` | `high` |

Despu?s se aplican techo, `allowRaise`, historial, aprendizaje y piso de sesi?n.
Si el clasificador local no responde, se usa el siguiente clasificador de `chain`
(remoto opt-in) o el perfil est?tico del agente. La categor?a se guarda en el diario
como `taskCategory` / `source`.

## Autoaprendizaje

El router aprende de correcciones expl?citas y de pedidos repetidos: sube un
escal?n el piso del agente (y de subagentes recientes) y lo baja tras 3 turnos
limpios. La clave es `agente#naturaleza` sin incluir el modelo. Los modelos free no
se clasifican ni aprenden. Detalle y estado local en
[`APRENDIZAJE.md`](APRENDIZAJE.md).


## Configuración de roles

La clasificación de agentes es configurable en `options.agents`:

```jsonc
{
  "agents": {
    "writers": ["general"],
    "bounded": ["explore"],
    "visual": []
  }
}
```

- `writers`: agentes que escriben, planifican o crean contenido.
- `bounded`: agentes de auditoría, revisión o pruebas acotadas.
- `visual`: agentes que trabajan con imágenes (además de las pistas de imagen del
  prompt).
- Los agentes del sistema (`build`, `plan`, auxiliares) y los desconocidos no se
  tocan por defecto (regla conservadora).

No hay nombres de agentes personalizados en el código: se configuran en `options`.

## Reglas R1–R19

- **R1 — El padre manda (si el modelo existe).** Si el input trae `model`, se valida
  contra el catálogo completo (free y pago) y se respeta. Un `provider/model#variant`
  se valida por su modelo base. Si el modelo no existe, se sustituye por un free
  válido y se registra `parent-model-missing`.
- **R2 — Solo free.** El router de subagentes nunca elige un modelo de pago.
- **R3 — Con herramientas.** El candidato debe admitir tool-calling.
- **R4 — Visión si hace falta.** Si el agente es visual o el prompt menciona una
  imagen, el candidato debe aceptar `image`.
- **R5 — Naturaleza del agente.** `bounded`, `writer`, `system` o `unknown`; el
  sistema y los desconocidos no se tocan.
- **R6 — Acotadas: capacidad y banda de tamaño.** Se elige el más capaz dentro de la
  banda de contexto que corresponde al tamaño de la tarea.
- **R7–R8 — Escritores: capacidad.** Según categoría (`trivial`, `research`,
  `implement`, `hard`) se elige el más capaz o el más barato que cumpla contexto,
  visión y capacidad comparables al padre.
- **R9–R10 — Contexto.** Los umbrales dependen del tamaño y del rol: los escritores
  exigen ventanas mayores; los acotados, un mínimo configurable.
- **R11 — Variante máxima real.** Al modelo elegido se le aplica su variante máxima:
  nivel de esfuerzo si lo expone, `thinking` si es un toggle, o `default` si no
  expone variantes. Nunca se inventa una variante inexistente.
- **R12 — Sin candidato válido, se deja el modelo del padre.** Nunca se escala a un
  modelo de pago.
- **R13 — Salud y rotación.** Un modelo con errores de cuota, timeout, fallo
  repetido o fin de vida se excluye temporalmente del pool.
- **R14 — Retry de la sesión.** Solo se rotan modelos elegidos por el router.
  - Fallo que impide arrancar: rota al primer fallo.
  - Fallo tras correr: margen de `maxAttempts` y luego rota.
  - Conserva visión y herramientas del fallido.
  - Evita repetir modelos fallidos en la misma sesión durante una ventana de tiempo.
  - Prefiere otro origen cuando la capacidad es parecida.
  - Sin reemplazo: vuelve al modelo real del padre. Nunca escala a pago nuevo.
  - Un modelo de pago del padre o pedido explícitamente no se rota (`retry-skip`).
- **R15 — Rapidez.** Criterio opcional y débil (`speedBias`: `off`, `soft`, `strong`).
- **R16 — Piso de sesión.** El nivel de razonamiento no baja dentro de la misma
  sesión cuando `sessionFloor` está activo.
- **R17 — Máximo real del modelo.** Se lee del catálogo: variante de esfuerzo más
  alta, `thinking` o `default`.
- **R18 — Hijo free al máximo; hijo pago al clasificador.** Un subagente con modelo
  free no se clasifica: usa la variante máxima de su modelo. Un subagente con modelo
  de pago pasa por el router de razonamiento (clasificador, historial, aprendizaje
  y piso).
- **R19 — Primaria free al máximo.** Si la sesión primaria usa un modelo free y
  `freeMax` está activo, usa su variante máxima. El modelo de la primaria nunca se
  cambia automáticamente por el router.

## Configuración por defecto

```jsonc
{
  "mode": "apply",
  "chain": ["local"],
  "ceiling": "high",
  "allowRaise": false,
  "speedBias": "off",
  "retrySwitch": true,
  "maxAttempts": 3,
  "sessionFloor": true,
  "childMaxEffort": true,
  "freeMax": true,
  "journal": true
}
```

La cadena por defecto usa solo el clasificador local. El clasificador remoto es
opt-in en `chain`; activarlo env?a el mensaje actual y parte del historial a un
servicio externo.
