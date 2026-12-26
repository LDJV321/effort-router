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
  proveedor; memoria de fallidos por sesión, preferencia por otro proveedor y fallback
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

## Ahorro medido

En una muestra agregada de **25 d?as (4 semanas)** de uso del router:

| Periodo | Ahorro ponderado estimado |
|---|---:|
| Semana 1 | 82,5 % |
| Semana 2 | 100,0 % |
| Semana 3 | 86,7 % |
| Semana 4 | 78,3 % |
| **Periodo completo** | **81,2 %** |

El ahorro ponderado compara el coste real con el escenario contrafactual sin router.
Tambi?n se midi? que el **28,4 %** de las decisiones primarias bajaron el nivel de
esfuerzo respecto al previo. Son porcentajes agregados; no se publican importes ni
datos individuales.

## Pruebas

El arnés de pruebas no necesita red ni servidor vivo:

```bash
node tests/run.mjs
# o
npm test
```

El runner crea automáticamente un stub de `@opencode/plugin` en `node_modules` si falta
y ejecuta probes independientes con estado en el directorio temporal del sistema.
Cubre enrutado free/pago, toggles, persistencia de variante, correcciones,
rotación/retries, clasificación, modelos sin niveles de esfuerzo (`thinking`/`default`)
y comprobaciones de seguridad.

## Estructura del repositorio

```text
effort-router/
├── src/                      # Código del plugin (TypeScript, sin compilación)
├── tests/                    # Arnés sin red y probes
├── skills/effort-router/     # Skill para agentes + referencias
├── package.json
├── LICENSE
└── README.md
```

## Documentaci?n

- [`docs/REGLAS.md`](docs/REGLAS.md) ? reglas R1?R19 y configuraci?n de roles de agentes.
- [`docs/PRUEBAS.md`](docs/PRUEBAS.md) ? probes, cobertura y c?mo ejecutar las pruebas.
- [`skills/effort-router/SKILL.md`](skills/effort-router/SKILL.md) ? skill para agentes.

## Licencia

[MIT](LICENSE).
