# Pruebas

El arnés es local y no necesita red ni un servidor vivo:

```bash
node tests/run.mjs
# o
npm test
```

El runner crea automáticamente un stub de `@opencode/plugin` en `node_modules` si
falta y ejecuta probes independientes con estado en el directorio temporal del
sistema. El plugin se ejecuta con Node 24 quitando tipos (sin compilación).

## Resultado

**13/13 probes OK, 138 checks OK.**

| Probe | Qué cubre |
|---|---|
| `mods.mjs` | Los módulos del plugin se importan correctamente |
| `probe-setup.mjs` | Registro de hooks y limpieza, sin red ni estado real |
| `probe-architecture.mjs` | Routers de subagentes y razonamiento, R1, retry-parent, aprendizaje |
| `probe-toggles.mjs` | `childMaxEffort` y `freeMax` en sus combinaciones |
| `probe-variant-persist.mjs` | Variante real aplicada y persistida en sesión |
| `probe-fixes.mjs` | Rotación con visión, EOL, detalle de errores y diario |
| `probe-cycle.mjs` | Evitar ciclos de retry, TTL por sesión y preferencia de otro origen |
| `probe-goactive.mjs` | Rotación inmediata ante cuota agotada |
| `probe-clasificacion.mjs` | Clasificación de errores a estados de salud |
| `probe-eol.mjs` | End-of-life (410) excluye 24 h e ignora `#variant` |
| `probe-seguridad.mjs` | R1 sin catálogo, no mutación, límite de respuestas JSON |
| `probe-r11.mjs` | Modelos sin niveles: `thinking` y `default` |
| `probe-complete.mjs` | Flujos completos con y sin modelos free |

Los probes usan catálogos, respuestas y sesiones ficticias (`provider`/`modelo`
genéricos), con `XDG_STATE_HOME` apuntando a un directorio temporal. No usan datos
reales ni red.

## Cómo añadir un probe

1. Crear `tests/probe-*.mjs` siguiendo el formato de los existentes: `console.log`
   con `OK  : ...` o `FAIL: ...` y salida `0`/`1`.
2. Añadirlo a la lista de `tests/run.mjs`.
3. Ejecutar `node tests/run.mjs`: el runner exige que cada probe emita al menos un
   check.
