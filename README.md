# effort-router

Plugin para **OpenCode V2 / OpenChamber** escrito en TypeScript, sin dependencias de
runtime. Hace dos cosas distintas:

1. **Router de subagentes:** antes de crear un subagente elige el **mejor modelo free**
   para la tarea (capacidad, contexto, visión, herramientas y salud) y le asigna su
   **máximo razonamiento** disponible. Nunca elige un modelo de pago.
2. **Router de razonamiento:** decide cuánto pensar en la **sesión primaria** y en los
   **subagentes con modelo de pago** (fallback al modelo real del padre o un pago
   pedido explícitamente). Usa clasificador local, historial de sesión, aprendizaje
   por correcciones y piso de sesión.

Regla base: **free → máximo; pago → clasificador**. El precio no es criterio de
selección: el router nunca escala por su cuenta a un modelo de pago.

## Características

- **Delegación automática a free:** `subagent` sin `model` recibe el mejor modelo free
  compatible con el agente, la tarea y sus necesidades de visión/herramientas.
- **Respeta el modelo pedido:** si el input trae `model`, se valida contra el catálogo
  completo y se respeta (incluido un pago pedido explícitamente).
- **Máximo razonamiento real:** aplica la variante máxima que acepta el modelo elegido
  (nivel de esfuerzo, `thinking` o `default`) y la persiste en la sesión.
- **Rotación ante fallos:** EOL/410, cupo free, timeouts, errores internos y caídas de
  proveedor; memoria de fallidos por sesión, preferencia por otro origen y fallback
  al modelo real del padre. Un modelo de pago del padre o pedido explícitamente no se
  rota.
- **Aprendizaje y piso de sesión:** las correcciones repetidas del usuario alimentan
  `learn.json` y pueden subir el piso de razonamiento para ese agente.
- **Privacidad por defecto:** sin telemetría del plugin y todo el estado es local. La
  cadena por defecto es local; el clasificador remoto es **opt-in**.
- **Skill incluida:** [`skills/effort-router/SKILL.md`](skills/effort-router/SKILL.md)
  enseña a los agentes a usar el plugin sin duplicar sus reglas internas.

## Requisitos

- [OpenCode](https://opencode.ai) V2 o OpenChamber.
- Node.js 24 o superior (OpenCode quita los tipos de TypeScript directamente; no hay
  paso de compilación).
- Opcional: un clasificador local compatible con la API configurada. Sin ?l, el router usa el perfil est?tico del agente.
  Sin él, el router usa el perfil estático del agente.

## Instalación

1. Clona o descarga este repositorio en una carpeta local.
2. Regístralo explícitamente en `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "~/opencode-plugins/effort-router",
      "options": {
        "mode": "apply"
      }
    }
  ]
}
```

3. **No** lo copies a `~/.config/opencode/plugins/`: esa carpeta se autodescubre y puede
   provocar recarga en bucle o carga duplicada.
4. Reinicia OpenCode/OpenChamber con el plugin registrado.

### Instalar la skill para agentes (opcional)

```bash
cp -r skills/effort-router ~/.config/opencode/skills/effort-router
```

En PowerShell:

```powershell
Copy-Item -Recurse -Force skills/effort-router "$env:USERPROFILE\.config\opencode\skills\effort-router"
```

Añade `"skills/effort-router"` a `skills.paths` en tu configuración de OpenCode. La skill
se invoca automáticamente cuando un agente va a usar `subagent`, elegir un modelo free o
depurar el enrutado, o manualmente con `@effort-router`.

## Uso

### Delegar en un subagente

Pide la delegación **sin fijar `model`**; el router rellena el mejor free:

```jsonc
{
  "agent": "general",
  "description": "Revisar API de pagos",
  "prompt": "Revisa los endpoints de pago y sus tests..."
}
```

Si el usuario pide un modelo concreto, pásalo tal cual:

```jsonc
{ "model": "provider/model" }
{ "model": "provider/model#variant" }
```

El router valida que exista en el catálogo y lo respeta. Un modelo de pago pedido
explícitamente recibe razonamiento según el clasificador; un modelo free, su máximo.

### Comandos

| Comando | Qué hace |
|---|---|
| `/effort-router` | Última decisión de la sesión, modelo real y estado de clasificadores |
| `/effort-router-modelos` | Fuerza relectura del catálogo y muestra modelos free disponibles |
| `/effort-router-rapido off\|soft\|strong` | Peso opcional de rapidez al elegir modelo de subagente |

### Diagnóstico

El diario local está en `~/.local/state/opencode/effort-router/decisions.jsonl`
(respetando `XDG_STATE_HOME`). Contiene entradas JSON por decisión (`subagent`, `primary`,
`retry`, `outcome`, `learn`) con el modelo, nivel de esfuerzo, motivo y errores.

## Configuración

Valores por defecto en `opencode.jsonc` → `plugins` → `options`:

```jsonc
{
  "mode": "apply",            // "shadow" solo registra decisiones
  "chain": ["local"],         // clasificador local; el remoto es opt-in
  "ceiling": "high",
  "allowRaise": false,
  "speedBias": "off",
  "retrySwitch": true,
  "maxAttempts": 3,
  "sessionFloor": true,
  "childMaxEffort": true,     // subagente free al máximo de su modelo
  "freeMax": true,            // sesión primaria free al máximo
  "journal": true,
  "local": { "keepAlive": "10m" }
}
```

Si se a?ade el clasificador remoto a `chain`, el mensaje actual y parte del historial se env?an a
servicio remoto de clasificación; por defecto no sale nada de la máquina.

## Arquitectura

![Arquitectura de los dos routers](docs/assets/arquitectura.svg)

El plugin tiene dos decisiones independientes:

- **Router de subagentes:** elige un modelo free para una delegaci?n y le aplica su
  variante m?xima. Los roles de agentes son configurables (`writers`, `bounded`,
  `visual`); nunca elige un modelo de pago autom?ticamente.
- **Router de razonamiento:** decide el nivel de esfuerzo de la sesi?n primaria y de
  las hijas con modelo de pago, usando clasificador local/remoto opt-in, historial,
  aprendizaje y piso de sesi?n.

```mermaid
flowchart LR
  A[Sesi?n primaria] --> B[Router de razonamiento]
  D[Tool subagent] --> E[Router de subagentes]
  E --> F[Sesi?n hija free]
  G[Retry] -.-> B
  G -.-> F
```

Detalle de m?dulos, hooks y estado local en
[`docs/ARQUITECTURA.md`](docs/ARQUITECTURA.md).

### Clasificador local (Ollama)

La cadena por defecto es **local** (`chain: ["local"]`), as? que la mayor?a de las
decisiones de razonamiento se clasifican en la propia m?quina:

- **Modelo por defecto:** `hf.co/katanemo/Arch-Router-1.5B.gguf:latest`.
- **Endpoint por defecto:** `http://127.0.0.1:11434/api/generate`.
- **Por qu? se usa:** es un modelo de enrutado entrenado para asignar una
  conversaci?n a rutas definidas, no para responder. Las rutas coinciden con las
  categor?as del router: `trivial`, `research`, `implement` y `hard`.
- **Privacidad:** corre en local, sin API key y sin sacar el mensaje de la m?quina;
  el clasificador remoto es opt-in.
- **Contexto acotado:** se env?an como m?ximo 8 turnos de 700 caracteres y 3.000
  caracteres del mensaje actual, dentro de la ventana de 4K del modelo.
- **Rapidez:** con `keepAlive: "10m"` el modelo queda cargado y responde en
  d?cimas de segundo; en fr?o puede tardar m?s, por eso hay `warmOnStart` y
  timeout configurable.
- **Configuraci?n:** `options.local.url`, `options.local.model`,
  `options.local.timeoutMs`, `options.local.keepAlive`, `options.local.warmOnStart`.
- **Si Ollama no est? instalado o el modelo falla:** el router no se bloquea; pasa
  al siguiente clasificador de `chain` o al perfil est?tico del agente.

La categor?a se traduce en esfuerzo:

| Categor?a | Esfuerzo base |
|---|---|
| `trivial`, `research` | `low` |
| `implement` | `medium` |
| `hard` | `high` |

Despu?s se aplican techo (`ceiling: "high"`), `allowRaise`, historial, aprendizaje
y piso de sesi?n.

## Ahorro medido: con router vs sin router

![Resumen de ahorro medido](docs/assets/ahorro-resumen.svg)

![Ahorro semanal: sin router 100 % vs con router](docs/assets/ahorro-vs.svg)

La comparaci?n responde a **??cu?nto costar?a sin el router??**: el escenario **sin
router** valora los mismos tokens en el modelo de pago que ten?a la sesi?n padre al
crear la hija; el escenario **con router** es el coste real de esa hija. El ahorro
se expresa como porcentaje del escenario sin router; no se publican importes ni
datos individuales.

```text
coste_real_vs_sin_router = coste_real / coste_sin_router ? 100
ahorro_%                 = 100 ? coste_real_vs_sin_router
```

### Periodo medido: 2?26 dic 2026 (25 d?as, 4 semanas)

| Semana | Sesiones hijas | En free (todas) | Con padre de pago | Free de esas | Coste real vs sin router | Ahorro % |
|---|---:|---:|---:|---:|---:|---:|
| 2?6 dic 2026 | 77 | 60 (77,9 %) | 77 | 60 (77,9 %) | 17,5 % | **82,5 %** |
| 7?13 dic 2026 | 675 | 675 (100 %) | 8 | 8 (100 %) | 0 % | **100 %** |
| 14?20 dic 2026 | 307 | 298 (97,1 %) | 54 | 45 (83,3 %) | 13,3 % | **86,7 %** |
| 21?26 dic 2026 | 122 | 108 (88,5 %) | 84 | 70 (83,3 %) | 21,7 % | **78,3 %** |
| **Total 25 d?as** | **1.181** | **1.141 (96,6 %)** | **223** | **183 (82,1 %)** | **18,8 %** | **81,2 %** |

- **Sin router** = 100 % en cada fila (escenario base).
- **Con padre de pago** es el denominador del ahorro; las hijas con padre free se
  cuentan aparte porque tampoco habr?an costado en el escenario base.
- **Free de esas** indica cu?ntas de las hijas con padre de pago corrieron en free.
- **Coste real vs sin router** es el coste real como porcentaje del escenario base.
- **Ahorro %** es `100 ? coste_real_vs_sin_router`.

En una muestra de control identificada directamente por el diario (**61 sesiones
hijas, 24?26 dic**), 49 corrieron en free (80,3 %) y el ahorro ponderado fue **65,2 %**.
No se suma a la tabla: esas sesiones ya est?n incluidas en el periodo.

Tambi?n se midi? que **28,4 %** de las decisiones primarias (1.072 de 3.780) bajaron
el nivel de esfuerzo respecto al previo. Es un porcentaje de uso, no de coste.
Metodolog?a completa, l?mites y definiciones en [`docs/AHORRO.md`](docs/AHORRO.md).

## Autoaprendizaje

El router aprende de las correcciones del usuario para subir el **piso de esfuerzo**
de un agente. Todo es local: se guarda en `learn.json` y en el diario, sin
telemetr?a.

- **Se?ales:** correcci?n expl?cita (?no?, ?mal?, ?no era eso?, ?otra vez??) o
  repetici?n del mismo pedido; un turno sin ninguna de las dos se considera limpio.
- **Cambio:** cada correcci?n sube un escal?n del piso (`low ? medium ? high ?
  xhigh`, m?ximo 3); tras 3 turnos limpios consecutivos baja un escal?n.
- **Clave:** `agente#naturaleza` sin incluir el modelo, para que sobreviva a la
  rotaci?n de modelos.
- **Subagentes:** si hubo delegaciones recientes, la correcci?n tambi?n sube el
  piso de esos subagentes.
- **L?mites:** los free no se clasifican/aprenden; el ?ltimo prompt se guarda solo
  localmente para detectar repetici?n y no se publica.

Detalle del algoritmo, estado guardado y l?mites en
[`docs/APRENDIZAJE.md`](docs/APRENDIZAJE.md).

```mermaid
flowchart LR
  P[Prompt] --> Q{?Correcci?n o repetici?n?}
  Q -->|S?| U[Subir piso]
  Q -->|No| D[Decay tras 3 turnos]
  U --> F[Piso aplicado]
  D --> F
```

## Pruebas

El arn?s de pruebas no necesita red ni servidor vivo:

```bash
node tests/run.mjs
# o
npm test
```

El runner crea autom?ticamente un stub de `@opencode/plugin` en `node_modules` si
falta y ejecuta **13 probes** independientes con estado en el directorio temporal
del sistema. Resultado actual: **13/13 probes OK, 138 checks OK**. Cubre enrutado
free/pago, roles de agentes configurables, toggles, persistencia de variante,
correcciones, rotaci?n/retries, clasificaci?n, modelos sin niveles de esfuerzo
(`thinking`/`default`) y comprobaciones de seguridad. Tabla de probes, cobertura y
c?mo a?adir nuevos tests en [`docs/PRUEBAS.md`](docs/PRUEBAS.md).

## Estructura del repositorio

```text
effort-router/
??? src/                      # C?digo del plugin (TypeScript, sin compilaci?n)
??? tests/                    # Arn?s sin red y 13 probes
??? skills/effort-router/     # Skill para agentes + referencias
??? docs/                     # Reglas, arquitectura, ahorro, pruebas y SVG
??? package.json
??? LICENSE
??? README.md
```

## Documentaci?n

- [`docs/REGLAS.md`](docs/REGLAS.md) ? reglas R1?R19, flujo de decisi?n y roles de agentes.
- [`docs/ARQUITECTURA.md`](docs/ARQUITECTURA.md) ? m?dulos, hooks, estado local, clasificador local y privacidad.
- [`docs/AHORRO.md`](docs/AHORRO.md) ? metodolog?a ?con router vs sin router?, tablas y l?mites.
- [`docs/APRENDIZAJE.md`](docs/APRENDIZAJE.md) ? autoaprendizaje por correcciones, decay y estado local.
- [`docs/PRUEBAS.md`](docs/PRUEBAS.md) ? 13 probes, cobertura y c?mo ejecutar las pruebas.
- [`skills/effort-router/SKILL.md`](skills/effort-router/SKILL.md) ? skill para agentes.

## Licencia

[MIT](LICENSE).
