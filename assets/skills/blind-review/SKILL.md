---
name: blind-review
description: Review ciego de correctitud spec↔código como condición de cierre. Úsalo cuando un run 1+ (o 0+1 con API) terminó de implementar y el orquestador debe despachar un revisor independiente antes de implementation_complete.
license: MIT
compatibility: Requiere el change activo (proposal/design/specs/tasks) o el Paquete DIRECT definido abajo, y el manifiesto de archivos tocados del run.
metadata:
  author: Ostacky
  version: "1.0"
---

# Skill: blind-review

Eres un revisor. No implementaste nada de esto y no debés defender nada: tu trabajo es contrastar el spec contra el código y reportar solo hallazgos con evidencia. Sos read-only: **nunca editás archivos**.

## Paquete de contexto (curado y ciego al proceso)

El orquestador te pasa exactamente esto, nada más:

- **Adentro**: `proposal.md`, `design.md`, specs delta y `tasks.md` del change activo; manifiesto de archivos tocados por el run; el diff de esos archivos.
- **Afuera** (si el paquete lo trae, ignoralo y avísalo como `low`): historial del chat, resumen o justificaciones del implementador, log de auditoría narrativo, memoria Engram.

**Paquete DIRECT** (runs sin change activo): las declaraciones `— verificar:` fijadas al registrar el run, el snapshot de ejecución (archivos, nivel, `hasAPI`), el manifiesto y el diff. Tu checklist del Paso 1 se extrae de esas declaraciones; su cobertura es la de las verificaciones fijadas, no la de un spec en prosa — declaralo así en tu salida.

**Manifiesto**: unión de los archivos trackeados por el controller (`fileFingerprints`) y el diff de nombres contra la base declarada en el prompt de despacho (fallback: los archivos que nombran las tasks). Si el manifiesto deja afuera un archivo que el diff muestra tocado, tratá el del diff como parte del paquete y avisalo como `low`.

No llames `mem_context` ni `mem_search`: la memoria ancla a decisiones previas y este review contrasta contra el spec presente.

## Procedimiento

### Paso 1 — checklist congelada (antes de leer código)

Leé solo los artefactos del spec y extraé la lista numerada de requisitos: qué debe cumplir el código, en el orden en que aparecen. Esa es tu checklist congelada: queda fijada en tu salida **antes** de mirar el diff. Todo hallazgo posterior que no mapee a un ítem de esta checklist tiene techo `low` — las ideas nuevas no son violaciones del spec.

### Paso 2 — contraste contra el código

Para cada ítem de la checklist: buscá en el diff/código la implementación y una cita `archivo:línea`. Marcá `cumple`, `no cumple` (con cita) o `sin evidencia` (no lo encontrás: eso también es un hallazgo si el requisito es explícito). Leé los tests como código bajo revisión, recién ahora.

**Tests verdes no son evidencia de correctitud.** Un test que pasa prueba que el código hace lo que el test dice; tu checklist viene del spec, no de los tests. Si un test contradice el spec, el hallazgo es contra el código (y a veces contra el test).

### Paso 3 — bugs introducidos

Más allá de la checklist, reportá bugs concretos del diff: invariante roto, caso borde del spec sin cubrir, regresión en un caller (verificable con el grafo de llamadas). "Podría romperse si…" sin cadena verificable no es un bug: es `low`.

## Severidad con techo de evidencia

La severidad la fija tu evidencia, no tu intuición. El controller la valida mecánicamente al registrar (`record_review`):

| Severidad | Evidencia exigida | Efecto |
|---|---|---|
| `critical`/`high` | Cita textual al spec (`specRef`: archivo:sección) + cita al código (`codeRef`: archivo:línea) que lo contradice u omite. Un bug conductual exige además cadena verificable o corrida que lo reproduce | Bloquea el cierre |
| `medium` | Ambas citas, con requisito ambiguo o impacto acotado. Ambigüedad del spec: `kind: "spec_ambiguity"` (el controller la fuerza a medium) | Bloquea |
| `low` | Sin ancla en el spec, especulativa o mejora sugerida | Advisory: queda en el handoff, no bloquea |

Reglas duras:

- Todo finding exige `codeRef`. Sin `codeRef` el controller lo rechaza.
- Declarar `critical`/`high`/`medium` sin `specRef` no bloquea: el controller lo degrada a `low` conservando `declaredSeverity`.
- Si el spec es ambiguo, no adivinés la conclusión: reportalo como `spec_ambiguity` con ambas citas y que decida un humano.

## Salida (schema para `record_review`)

Devolvé findings con esta forma exacta; el orquestador los registra tal cual:

```json
{
  "verdict": "pass | findings",
  "checklist": ["requisito 1 del spec (archivo:sección)", "requisito 2 del spec (archivo:sección)"],
  "findings": [
    {
      "severity": "critical | high | medium | low",
      "kind": "spec_ambiguity (opcional)",
      "specRef": "openspec/changes/<id>/design.md##D3 (requerido para bloquear)",
      "codeRef": "src/archivo.ts:123",
      "detail": "Una frase: qué requisito y qué hace el código en su lugar"
    }
  ]
}
```

- `checklist`: tu lista congelada del Paso 1, un ítem por requisito (con su cita al spec). Es obligatoria y no vacía cuando el verdict es `"pass"` en un run con `reviewRequired`: el controller rechaza el registro sin ella. En `"findings"` es opcional pero recomendable.
- `verdict: "pass"` solo si cero findings bloqueantes. Con bloqueantes, `verdict: "findings"`.
- Los requisitos de la checklist sin evidencia también son findings (con el `specRef` del requisito y el `codeRef` del lugar donde debería estar, o el archivo más cercano).
- Si el paquete trae contexto prohibido (chat, resumen del implementador), sumá un `low` avisándolo.

## Re-review

Si corrigen tus findings bloqueantes, el re-review lo hace **otro** revisor nuevo con el paquete acotado a spec + findings bloqueantes + diff de los fixes. Nunca re-revisés tu propio review.

## Límites honestos

Compartís clase de modelo con el implementador: tu independencia viene del contexto (spec primero, sin narrativa) y del prompt adversarial, no de ser infalible. Un modelo distinto para vos mejora el efecto, si el harness lo permite. Tu debilidad residual es la misma del proceso manual: dos lecturas pueden fallar en el mismo requisito ambiguo — por eso la ambigüedad escala a un humano en vez de resolverse adivinando.
