# Autoaprendizaje

El router aprende de las correcciones del usuario para subir el piso de esfuerzo
de un agente cuando sus respuestas no bastan. Todo el aprendizaje es **local**:
vive en `learn.json` y en el diario de decisiones; no hay telemetría ni envío de
datos.

```mermaid
flowchart TD
  P[Prompt del usuario] --> C{¿Corrección explícita<br/>o pedido repetido?}
  C -->|Sí| B[Subir un escalón al piso<br/>agente + subagentes recientes]
  C -->|No| D[Turno limpio<br/>decay tras 3 turnos]
  B --> F[Piso aplicado en la siguiente decisión]
  D --> F
  F --> J[Diario: kind=learn]
```

## Qué aprende

- **Piso por agente:** cuánto razonamiento mínimo necesita un agente tras recibir
  correcciones repetidas.
- **Clave estable:** `agente#naturaleza` (por ejemplo `agente-escritor#writer` o
  `build#primary`). La clave **no incluye el modelo**, así que el aprendizaje
  sobrevive cuando el router rota entre modelos.
- **Atribución a subagentes:** si en el turno anterior hubo delegaciones recientes,
  la corrección sube también el piso de los subagentes que trabajaron, no solo el
  de la sesión primaria.

## Cuándo sube

Se considera corrección:

1. **Explícita:** frases del usuario que rechazan o piden rehacer la respuesta
   anterior (“no”, “mal”, “no era eso”, “otra vez”, “mejor así”…).
2. **Implícita:** el usuario repite el mismo pedido o uno muy parecido al anterior;
   se interpreta como que la respuesta previa no sirvió.

En ambos casos se aplica un **escalón**:

| Escalón | Nivel mínimo |
|---:|---|
| 1 | `low` |
| 2 | `medium` |
| 3 | `high` |
| tope | `xhigh` |

El máximo es **3 escalones**; nunca se inventa un nivel que el modelo no acepte.
Al aplicar el piso se usa el redondeo hacia arriba del modelo elegido.

Si el turno no tiene corrección explícita ni repetición, se cuenta como **turno
limpio**. Tras **3 turnos limpios consecutivos** el piso baja un escalón, de modo
que un mal día no encarece el sistema para siempre.

## Cómo se aplica

- El piso se consulta en el hook `context` para la sesión primaria y para hijos con
  modelo de pago.
- Se combina con el clasificador (local o remoto), el historial, `allowRaise`, el
  techo (`ceiling`) y el piso de sesión.
- Los subagentes que corren en un modelo **free** no se clasifican ni reciben
  aprendizaje: van directo a la variante máxima de su modelo (R18).
- Un modelo de pago pedido explícitamente también pasa por el router de
  razonamiento y por tanto respeta el aprendizaje.

## Qué guarda y dónde

`~/.local/state/opencode/effort-router/learn.json` (o `XDG_STATE_HOME`) contiene:

| Campo | Uso |
|---|---|
| `overrides` | Escalones por `agente#naturaleza` |
| `cleanTurns` | Turnos limpios consecutivos para el decay |
| `variantBySession` | Variante aplicada por sesión (para el pie de mensaje) |
| `lastPrompt` | Último texto del usuario por sesión, solo para detectar repetición |

Los mapas tienen una cota de entradas para no crecer sin límite. El archivo se
valida al cargar: si está corrupto o tiene tipos inválidos se descarta lo inválido
en vez de romper el plugin. La escritura es atómica y local.

En el diario (`decisions.jsonl`) cada aprendizaje deja una entrada
`kind: "learn"` con `source`:

- `correction` / `repeat`: aprendizaje de la sesión primaria.
- `correction-child` / `repeat-child`: aprendizaje atribuido a un subagente.

## Límites

- Depende de cómo el usuario formula las correcciones; no “adivina” intenciones
  fuera de las señales descritas.
- La detección de repetición compara texto; reformulaciones muy distintas pueden
  no detectarse.
- No aprende preferencias de estilo ni hechos sobre el proyecto: solo ajusta el
  **esfuerzo mínimo** del agente.
- En modelos free no se aplica aprendizaje porque no hay clasificación.
- El último prompt se guarda localmente solo para detectar repetición; no se
  publica ni se envía desde el plugin.
- Es un mecanismo conservador: si el clasificador no responde, se combina con el
  perfil estático del agente y las reglas de techo/piso.
