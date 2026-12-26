# Ahorro estimado: con router vs sin router

![Resumen de ahorro medido](assets/ahorro-resumen.svg)

![Ahorro semanal: sin router 100 % vs con router](assets/ahorro-vs.svg)

Este documento explica con detalle qué significa el **porcentaje de ahorro** del
README, cómo se calcula el escenario **“sin router”** y qué límites tiene la
estimación. No se publican importes, nombres de servicios, modelos concretos,
agentes personales ni datos de sesiones.

## Qué se compara: con router vs sin router

| Escenario | Qué representa |
|---|---|
| **Con router** | El trabajo de cada sesión hija ejecutado con el modelo free elegido por el router y su variante máxima. |
| **Sin router** (escenario base) | El mismo trabajo, con los mismos tokens de entrada, salida, razonamiento y caché, ejecutado en el modelo de pago que tenía la sesión padre cuando se creó la hija. |

La comparación solo es válida cuando **el padre era de pago**. Si el padre ya usaba
un modelo free, el escenario sin router también sería gratuito y no hay ahorro que
atribuir; esas sesiones se cuentan aparte como “hijas con padre free”.

### Fórmula

```text
coste_relativo_con_router = coste_real / coste_sin_router × 100
ahorro_%                  = 100 − coste_relativo_con_router
                          = (coste_sin_router − coste_real) / coste_sin_router × 100
```

- **Sin router** siempre vale **100 %** (es la base de comparación).
- **Con router** es cuánto queda del coste base: por ejemplo, 18,8 % significa que
  el coste real fue una quinta parte del escenario sin router.
- **Ahorro %** es `100 − coste_relativo_con_router`.

## Resultados agregados del periodo

Periodo: **2–26 de diciembre de 2026, 25 días completos (4 semanas)**.

| Semana | Sesiones hijas | En free (todas) | Con padre de pago | Free de esas | Coste real vs sin router | Ahorro % |
|---|---:|---:|---:|---:|---:|---:|
| Semana 1 · 2–6 dic | 77 | 60 (77,9 %) | 77 | 60 (77,9 %) | 17,5 % | **82,5 %** |
| Semana 2 · 7–13 dic | 675 | 675 (100 %) | 8 | 8 (100 %) | 0 % | **100 %** |
| Semana 3 · 14–20 dic | 307 | 298 (97,1 %) | 54 | 45 (83,3 %) | 13,3 % | **86,7 %** |
| Semana 4 · 21–26 dic | 122 | 108 (88,5 %) | 84 | 70 (83,3 %) | 21,7 % | **78,3 %** |
| **Total 25 días** | **1.181** | **1.141 (96,6 %)** | **223** | **183 (82,1 %)** | **18,8 %** | **81,2 %** |

### Cómo leer cada columna

- **Sesiones hijas:** todas las delegaciones registradas en el periodo.
- **En free (todas):** porcentaje de todas las hijas cuyo coste real fue cero.
- **Con padre de pago:** hijas cuyo padre usaba un modelo de pago al crearse. Es el
  denominador del ahorro.
- **Free de esas:** cuántas de las hijas con padre de pago corrieron en free.
- **Coste real vs sin router:** coste real dividido por el coste del escenario sin
  router, expresado como porcentaje de esa base (100 %).
- **Ahorro %:** diferencia entre el escenario sin router y el real, dividida por el
  escenario sin router.

## Muestra de control con atribución directa

Además de la estimación sobre todas las sesiones hijas, hay una muestra más
pequeña marcada directamente por el router (`child-max`) durante **24–26 de
diciembre**:

- **61 sesiones hijas**.
- **49 en free (80,3 %)**; 12 cayeron al modelo de pago del padre.
- Ahorro ponderado **65,2 %** frente al escenario sin router.

No se debe sumar esta muestra al total del periodo: esas sesiones ya están dentro
de la tabla general. La muestra solo sirve como control de que la tendencia se
mantiene cuando se identifica la delegación de forma directa.

## Ahorro de razonamiento

En el mismo tramo, **28,4 % de las decisiones primarias** bajaron el nivel de
esfuerzo respecto al nivel previo (1.072 de 3.780 decisiones). Es un porcentaje de
optimización de uso, no un porcentaje de coste: mide decisiones en las que el
router eligió un esfuerzo menor para una tarea que no necesitaba más.

## Metodología

1. Se parte de las sesiones hijas registradas por la base local de OpenCode.
2. Para cada hija se resuelve el modelo que tenía la sesión padre **en el momento
   de crear la hija**, no el modelo final de la sesión.
3. Si ese modelo padre era de pago, se calcula el coste que habría tenido la hija
   en el escenario sin router usando sus tokens y la valoración relativa del
   modelo padre.
4. Se compara con el coste real de la hija. Si era free, el coste real es cero; si
   cayó a un modelo de pago, se resta su coste real.
5. Se agrega por semana y por periodo; nunca se publican datos individuales.

## Límites de la estimación

- Es una **estimación porcentual** de coste evitado, no una factura ni una promesa
  de ahorro.
- Supone que sin el router el trabajo se habría hecho con el mismo volumen de
  tokens en el modelo del padre.
- Los valores dependen de la mezcla de tareas, del tamaño de las sesiones y de los
  precios vigentes del momento; cambian con el uso.
- Las sesiones con padre free se reportan aparte y no inflan el porcentaje de
  ahorro.
- Las decisiones de razonamiento se reportan como porcentaje de uso y no se mezclan
  con el porcentaje de coste.
