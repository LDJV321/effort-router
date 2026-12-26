# Arquitectura

![Arquitectura de los dos routers](assets/arquitectura.svg)

```mermaid
flowchart TD
  A[Sesión primaria] --> B[Router de razonamiento]
  B --> C[Variante de razonamiento]
  D[Tool subagent] --> E[Router de subagentes]
  E --> F[Sesión hija free]
  G[Retry de sesión] -.-> B
  G -.-> F
```

## Dos routers separados

| | Router de subagentes | Router de razonamiento |
|---|---|---|
| Cuándo actúa | Antes de crear la sesión hija | En cada request de la primaria y de hijos con modelo de pago |
| Qué decide | Modelo free y variante máxima | Nivel de esfuerzo o variante de razonamiento |
| Entrada | Tool `subagent` | `context`, `experimental.model.resolve`, `retry` |
| Precio | Solo modelos free | Clasificador; nunca cambia el modelo de la primaria |
| Si falla | Deja el modelo del padre | Usa perfil estático o caché |

## Módulos

| Módulo | Responsabilidad |
|---|---|
| `src/index.ts` | Hooks de sesión, retry, selección de subagentes y comandos |
| `src/subagent.ts` | Reglas de selección, roles de agentes y salud de candidatos |
| `src/candidates.ts` | Normalización del catálogo y filtros de modelos free |
| `src/catalog.ts` | Lectura y caché de variantes de modelos |
| `src/pool.ts` | Capacidad, salud, rotación y estado de modelos |
| `src/classifier.ts` | Clasificador remoto/local y circuit breaker |
| `src/local.ts` | Clasificador local opcional y su arranque |
| `src/learn.ts` | Aprendizaje por correcciones y piso por agente |
| `src/journal.ts` | Diario JSONL local de decisiones |
| `src/diagnose.ts` | Informe del comando `/effort-router` |
| `src/taskkind.ts` | Heurísticas de categoría y tamaño de tarea |
| `src/speed.ts` | Medición opcional de rapidez |
| `src/http.ts` | Límites y lectura segura de respuestas JSON |
| `src/atomic.ts` | Escritura atómica de estado |
| `src/state.ts` | Ruta de estado local |

## Hooks

```mermaid
flowchart LR
  T[subagent] -->|execute.before| R[Elegir free / respetar R1]
  R --> C[context del hijo]
  C -->|free| M[variante máxima]
  C -->|pago| G[clasificador]
  X[context de primaria] -->|free| M
  X -->|pago| G
  Y[experimental.model.resolve] -->|free| M
  Z[retry] -->|solo modelos del router| Q[rotar o volver al padre]
```

- **`tool.execute.before`**: clasifica el agente, elige un modelo free si corresponde
  y guarda la marca de la delegación.
- **`context`**: aplica el razonamiento de la sesión; los hijos free no se clasifican.
- **`experimental.model.resolve`**: aplica la variante real antes de resolver el
  modelo y la persiste en la sesión.
- **`retry`**: rota únicamente modelos elegidos por el router, conserva visión y
  herramientas, evita ciclos por sesión y vuelve al modelo real del padre si no hay
  reemplazo.
- **`tool.execute.after`**: registra el resultado de la delegación para la salud del
  pool; no borra cuarentenas de fin de vida.

## Estado local

Todo el estado es local y se guarda en
`~/.local/state/opencode/effort-router/` (o bajo `XDG_STATE_HOME`):

| Archivo | Contenido |
|---|---|
| `decisions.jsonl` | Diario de decisiones (`subagent`, `primary`, `retry`, `outcome`, `learn`) |
| `learn.json` | Piso aprendido por correcciones del usuario |
| `speed.json` | Medición opcional de latencias |

Los archivos se escriben de forma atómica cuando corresponde y nunca se envían
desde el plugin.

## Privacidad

- El plugin no tiene telemetría propia.
- La cadena de clasificación por defecto es local (`chain: ["local"]`).
- Un clasificador remoto es opt-in explícito en `chain`; al activarlo, el mensaje
  actual y parte del historial se envían a un servicio externo.
- El diario no se publica; los comandos de diagnóstico solo muestran la sesión
  actual.

## Configuración de roles

Los agentes no están listados por nombre en el código. Se clasifican por rol
configurable:

```jsonc
{
  "agents": {
    "writers": ["general"],
    "bounded": ["explore"],
    "visual": []
  }
}
```

Cualquier agente no listado se trata como desconocido y no se toca; así el router
no altera delegaciones que el usuario no configuró.

## Flujo de decisión

Ver [`REGLAS.md`](REGLAS.md) y el diagrama:

![Flujo de decisión](assets/flujo-decision.svg)
