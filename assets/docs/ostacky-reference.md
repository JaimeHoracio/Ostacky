# Ostacky Reference — Detalle no crítico para prompt

Este archivo NO se inyecta en el prompt. Se lee on-demand con `Read assets/docs/ostacky-reference.md` cuando el LLM necesita detalle exacto.

## TRANSITIONS (controller)

```
INTERPRETATION_PENDING: request_clarification→CLARIFICATION_PENDING, proceed_to_discovery→DISCOVERY, record_discovery→ROUTE_DECISION_PENDING, block→BLOCKED
CLARIFICATION_PENDING: record_clarification→DISCOVERY, block→BLOCKED, abandon→BLOCKED
DISCOVERY: record_discovery→ROUTE_DECISION_PENDING, block→BLOCKED, abandon→BLOCKED
ROUTE_DECISION_PENDING: consume_route_decision(SPEC→SPECIFICATION, DIRECT→EXECUTION_ANALYSIS), block→BLOCKED
SPECIFICATION: spec_complete→EXECUTION_ANALYSIS, block→BLOCKED
EXECUTION_ANALYSIS: record_execution_analysis→EXECUTION_DECISION_PENDING, block→BLOCKED
EXECUTION_DECISION_PENDING: consume_execution_decision(INLINE→EXECUTING_INLINE, SUBAGENT→EXECUTING_SUBAGENTS), block→BLOCKED
EXECUTING_INLINE/SUBAGENTS: implementation_complete→SYNC, block→BLOCKED (block preserva tasks, replan prohibido)
SYNC: sync_complete→DONE
BLOCKED: replan→INTERPRETATION_PENDING, abandon→ABANDONED
SYNC: sync_complete→DONE (sólo si la puerta de cierre da checks_passed/not_required)
```

`ABANDONED` es terminal (no `DONE`): no reporta `checks_passed` y sus slots son reciclables como cualquier request terminada.

`proceed_to_route` deprecated → no-op alias retorna `{deprecated:true, state:"ROUTE_DECISION_PENDING"}` (compat).

## Pool de slots (session-state-files)

- **Reciclaje bajo presión (A):** con el pool lleno, un slot terminal (sin request, `DONE` o `ABANDONED`), sano y sin uso en `OSTACKY_SESSION_ACTIVE_MIN` (15 min) se reasigna sin preguntar, del `lastUsedAt` más antiguo al más reciente. La edad en días no es condición.
- **Abandono por inactividad (B2):** si no hay terminal reciclable, un request no-terminal con `ownerHeartbeat` más viejo que `OSTACKY_SESSION_ABANDON_DAYS` (5 días) se marca `ABANDONED` + `staleAbandonedAt` en `sessions/index.json` y se recicla. El archivo del slot no se toca por la marca; si la sesión vuelve antes, su próximo uso reescribe el estado real y limpia el marcador.
- **Pregunta de capacidad:** sólo cuando todas las slots ocupadas tienen trabajo no-terminal con heartbeat dentro de la ventana de abandono. La sesión sustituida queda `BLOCKED`.
- `OSTACKY_SESSION_RECYCLE_DAYS` está deprecada: se acepta como alias de `OSTACKY_SESSION_ABANDON_DAYS` y `doctor` lo reporta.

## Retry / Timeouts

| Tool | Timeout | Reintentos | Fallback |
|------|---------|------------|----------|
| codegraph_* | 10s | 1 | Engram → Read+Glob |
| controller_* | 5s | 1 | degraded |
| engram_* | 5s | 1 | sin memoria |

## Discovery

- Sin cache de archivo: discovery = `codegraph_explore` + `mem_search`; el reuso es del output ya presente en el contexto del request. `src/discovery-cache.ts` y `src/cache-codegraph.ts` se retiraron (change `remove-discovery-cache-phantom`).
- `OSTACKY_CACHE_DISABLE` ya no existe: no hay cache filesystem que desactivar.
- Los contadores `cacheHitCount`/`tokenSavingEstimate` quedan en `get_metrics` por compatibilidad, en 0: nada los incrementa.
## Metrics (get_metrics)

`revision, state, degraded, taskCounts{completed,pending,total,expected}, expectedTaskCount, auditSize, stateFileSize, diskFreeMB, uptimeMs, stateOversizedCount, codegraphBypassCount, degradedEditsCount, cacheHitCount, cacheMissCount, tokenSavingEstimate, sensitiveAccess, subagentFailedCount, discoveryCacheHitCount, redundantCallCount, cacheMissWithoutPutCount, stateCheckCount, toolCallCount`

## BASH_SENSITIVE_RE

```js
/(?:^|[^a-zA-Z0-9_.-])(\.env(\b|[_.-])|\.secrets\b|\.pem\b|\.key\b|credentials\.json|\.aws\b|\.ssh\b|\.npmrc\b)/i
```
Allowlist: `.env.example/.template/.sample` nunca bloquea. `extractPathsFromBash` tokeniza `| ; && || > >> <`.

## validate_edit contrato

`content` requerido salvo `content:"hash:"+fastFingerprint` cuando `lastValidated.filePath==filePath && fingerprint==hash` y fingerprint coincide con disco → EDITABLE sin body. Hash stale → CONFLICT `stale fingerprint`.

## refresh_fingerprint (revalidación sin churn)

Tras refino post-complete (archivo ya correcto, sin edición pendiente): `refresh_fingerprint({filePath})` o `refresh_fingerprint({taskId})` re-sincroniza `tasks[].fileHash` + `fileFingerprints` con disco, sin `oldString/newString`. Vale para SPEC y DIRECT, en `EXECUTING_INLINE`, `EXECUTING_SUBAGENTS` y `SPECIFICATION`. Luego `verifyIntegrity.ok` → `implementation_complete` sin `force`.

## Enforcement (plugin)

El plugin hace cumplir `PENDING` en `ctx.tool.hook("execute.before")`; `lastCheck={revision, result}` cachea ALLOW por revisión, revalida si cambia o >5 tools; `BLOCKED` nunca cacheado. Métricas `stateCheckCount` cuentan checks del plugin (no del LLM).

## Gate de CodeGraph (alcance real)

Cubre `read`/`grep`/`glob`/`read_mcp_resource` y **`shell`** cuando el comando revela contenido (`cat`, `head`, `tail`, `sed` sin `-i`, `grep`, `rg`, `awk`, `diff`…). Predicado puro: `shellReadTargets(command)` devuelve los paths de código **revelados**, no los mencionados — `bun test x.ts`, `tsc src/x.ts` y `git diff` pasan.

**Fail-open:** redirección a archivo (`>`/`>>` a path), `sed -i` y verbo fuera de la allowlist → se permite. `read` falla cerrado porque es inequívoco; `shell` no, y un falso positivo rompe tests/builds sin escape hatch. Los redirects de stderr (`2>&1`, `1>&2`, `2>/dev/null`) NO cuentan como escritura (mismo criterio que `isShellMutation`): `cat src/x.ts 2>&1` sigue gateado.

**Exenciones `isShellPathExempt(p, directory, freshState)`:** paths FUERA del projectRoot (fixtures temporales, reportes generados — `cat /tmp/out.ts` nunca bloquea), specs/docs (openspec, `assets/docs`, `.md`, `.json`) y archivos ya trackeados en tasks/fileFingerprints/lastValidated.

**No es un sandbox.** Bypass residual por diseño: `git show`, `python -c`, `node -e`, `find -exec`, `xargs`, `base64`. El objetivo es quitar el bypass casual (`cat src/x.ts`, incluida su variante `cat src/x.ts 2>&1`), no probar imposibilidad.

`execute` (Code Mode) **no** se gatea por el gate de código: su catálogo no expone `read`/`grep`/`shell` ni filesystem, y las tools anidadas pasan por los hooks una por una. `fetch` no pasa por ningún hook: desde OpenCode 2.7.0 alcanza la API `opencode:///` (incluido `/api/vcs/diff`, que devuelve contenido de archivos), así que el agente Ostacky la deniega con la permission `opencode_api` (no alcanza a los subagentes, que usan sus propios permisos). Con una decisión pendiente, `execute` solo pasa si llama `tools.…()` del Controller y no usa `fetch` (`isPendingSafeScript`, heurística de texto). Si una versión futura expone filesystem, el gate debe extenderse.

**Subagentes:** una sesión hija lee y escribe el state de la sesión raíz (`ctx.session.get` → `parentID`), para que sus ediciones y corridas de test valgan en el `complete_task` del orquestador.

**Evidencia válida de discovery:** únicamente un `codegraph_codegraph_explore` COMPLETADO en esta sesión (`discoveryHitByRequest`, memo limpiado con `session.deleted`). No hay fallback a cache en disco (el legado `getDiscoveryCacheHit` se retiró con discovery-cache).

## Evidencia de ejecución (`test:`)

`test:<cmd>` no se puede verificar sin ejecutar. El plugin observa cada `shell` pero **sólo persiste** `{cmd, exit, ts}` cuando el comando matchea un `test:` declarado en `taskVerifications` (D10: `git`/`ls`/`builds` no son evidencia; cada persist cuesta lock + re-read + write + backups). `complete_task` exige comando exacto (trim), `exit 0` y `ts` posterior a `lastMutationTs` (que avanza en cada `edit`/`write`/`patch` completado y en cada `shell` que escribe con exit 0: `cp`, `mv`, `rm`, `sed -i`, `tee`, redirección). `verifyIntegrity` re-verifica en el cierre: una edición posterior vence la evidencia y bloquea.

**Fail-closed en orden de operaciones:** si el test corre antes de `record_execution_analysis` (que carga `taskVerifications` en el state), el plugin no lo registra como evidencia → `complete_task` pide re-correr con razón explícita. El orden correcto es analysis → tests → complete.

**No se usa `status`:** en OpenCode 2.0.32, `sh -c 'exit 3'` llega con `status: "completed"` y `result.metadata.status: "completed"`. El único campo veraz es `result.metadata.exit`.

**Límites declarados:** un test débil pasa (semántica, no mecánica); sin el plugin no hay `shellRuns` y `test:` falla cerrado.

**Retención (D3):** `shellRuns` guarda la ÚLTIMA corrida por comando normalizado declarado (no una ventana global de 25). Un check temprano no se desaloja porque el run tenga muchas corridas después; el cap de seguridad es 200 entradas. La normalización recorta `cd … &&` y `2>&1`; un pipe a `tail|head|grep` queda marcado `maskedExit` y no vale como verde.

## Cierre verificable (closeout gate)

`implementation_complete` y `sync_complete` comparten una única puerta interna. Al registrar el run (`record_execution_analysis` o `set_expected_tasks`) el controlador fija `closeoutRun = {changeId, source, taskIds, checks, reviewRequired}`; el cierre re-evalúa esa lista contra el disco y la evidencia observada. El registro es **no destructivo**: `set_expected_tasks` fusiona por ID (precedencia: parámetro `taskVerifications` > `tasks.md` > registro previo) y conserva los checks de los IDs no enviados; un valor nuevo explícito reemplaza el anterior, así que el orden entre ambas tools es irrelevante; además puede reparar un run trabado en `EXECUTING_INLINE`/`SYNC` sin `replan`. Un override explícito de una declaración queda auditado (`check_declaration_overridden`). Nota de compatibilidad: sesiones MCP vivas conservan el código cargado — la reparación aplica al recargar la sesión.

Resultados:

| outcome | cuándo | efecto |
|---------|--------|--------|
| `checks_passed` | todo COMPLETED, declaraciones presentes y verdes, fingerprints frescos y, si `reviewRequired`, review ciego válido posterior a la última edición | transiciona (`SYNC` o `DONE`) |
| `incomplete` | pending, declaración faltante/roja, `tasks.md` ausente/vacío/cambiado, fingerprint stale, o review ausente/anterior a la última mutación/con findings bloqueantes | NO transiciona; devuelve `pending`, `staleFiles`, `failures` |
| `not_required` | Level 0 DIRECT sin tareas | transiciona, sin exigir checks |
| `forced_unverified` | `force:true` con confirmación humana y evidencia incompleta (D4) | NO transiciona: queda en ejecución y audita `FORCE` |
| `not_covered` | plan Superpowers sin registrar | NO transiciona ni reporta `checks_passed` |

Reglas: `source: tasks.md` se re-parsea en cada cierre y falla si cambian IDs o declaraciones entre cierres; `source: inline` usa `checks` del snapshot (`taskVerifications`/`checks`); un run rastreado Level ≠ 0 exige una declaración `— verificar:` por tarea completada, y `verify_task` sin declaración devuelve `ok:false`. `sync_complete` no tiene `force`: con evidencia incompleta responde error y deja el estado en `SYNC`. Para descartar trabajo se usa `block`/`abandon`; `abandon` desde `BLOCKED` termina en `ABANDONED` (D6), nunca en `DONE`.

**Review ciego (`reviewEvidence`):** un run con `reviewRequired` (nivel 1+, o 0+1 con API en el snapshot) exige además evidencia de review independiente. La escribe únicamente `record_review({verdict, findings})`, válida solo en EXECUTING_*: persiste `{ts, lastMutationTs, verdict, findings}` y el gate la da por válida solo con `verdict: "pass"`, sin findings bloqueantes y con `ts` posterior a la última edición observada (un fix tras el review lo invalida: hace falta re-review). Severidad con techo de evidencia: todo finding exige `codeRef` (sin él, el registro se rechaza); declararse `critical|high|medium` sin `specRef` degrada a `low` conservando `declaredSeverity`; `kind: "spec_ambiguity"` se fuerza a `medium`, exige `specRef` (sin él el registro se rechaza) y escala a un humano. El despacho (skill `blind-review`, paquete spec+tasks+manifiesto+diff sin chat ni resumen del implementador, checklist congelada antes de leer código) es responsabilidad del orquestador en INLINE y SUBAGENT por igual. **Límites:** el revisor comparte clase de modelo con el implementador (independencia contextual, no garantizada); cuesta un despacho por run requerido; sin el plugin que registre mutaciones, la posterioridad temporal se degrada (sin `lastMutationTs` la evidencia por sí sola basta, igual que `test:` sin timestamps falla cerrado — acá se acepta por compatibilidad con fixes vía shell, que el plugin no observa como mutación). **Endurecimiento (`blind-review-evidence-hardening`):** la evidencia además persiste `checklist` (exigida no vacía en `pass` cuando `reviewRequired`) y `fileFingerprints` (snapshot de los archivos trackeados al registrar; el cierre lo compara contra disco con la misma primitiva `mtime+size` del stale-check, y sin snapshot rige la regla temporal legacy); la evidencia previa queda en `reviewHistory` (cap 10, expuesto por `ostacky_get_state`, sin participación en el gate). En runs DIRECT sin change el paquete es el Paquete DIRECT de la skill y el manifiesto se define como `fileFingerprints` ∪ diff contra base declarada: los archivos nunca fingerprinteados (p.ej. tasks `test:` sin `filePath`) quedan fuera del snapshot y del manifiesto mínimo.

## Force gate (human confirmation, D4)

`implementation_complete({force:true})` exige una frase del USUARIO (`/forzar|confirmo|force/i`) en `lastUserPrompts` — no en el audit, que redacta el agente. El plugin registra cada prompt con `{text, ts}` antes de inyectar hints. Cada rechazo del gate setea `lastForceAttemptTs`: sólo cuenta una frase con `ts` POSTERIOR al último intento (un "¿qué hace force:true?" previo no habilita). Prompts legacy sin `ts` (formato viejo en disco) pasan sólo si nunca hubo intento registrado.

## Tiered Behaviour

`isTrivial(msg,state) = state==DONE && msg.trim().length<30 && /^(hola|hey|gracias|buenas|hi|hello)\b/i.test(msg) && !/(necesito|quiero|agregá|fix|bug|feature|auth|spec|implementar)/i.test(msg)`

- **Trivial + DONE**: `output.system[0]` permanece `FULL` diet cacheable (10% hit), plugin añade suffix hint `[PLUGIN HINT: Saludo trivial — responde breve sin tools]` y bloquea `mem_context`/`codegraph_*` con `SKIP`. Solo Engram pointer 1 línea, no `MEMORY_INSTRUCTIONS`.
- **Pregunta de sesión** (`classifyIntent` → `session_question`): regex de recuerdo (`qué hicimos/cambiamos/falta…`, `resumí…`, `por qué elegiste…`) sin verbos de acción/propuesta (`propon*`, `arregl*`, `cambiá`…). Hint `[PLUGIN HINT: Pregunta sobre hechos ya ejecutados…]`, exime el Engram audit. Responde desde contexto + `ostacky_get_state` (`completedTasks`, `pendingTasks`, `editedFiles`). No bloquea tools ni relaja gates de estado/edición; ante duda gana `work`.
- **TIER1** (0/0+1 con intent): hint `TIER1` en suffix, `FULL` sigue cacheado, `DIRECT` sin `Alternatives`.
- **FULL** (1+): sin hint, `FULL` con `MEMORY_INSTRUCTIONS` lazy (solo si `!isTrivial` o nudge >15m).

Principio: **eficacia > recorte** — si recorte rompiera caché y saliera más caro, se prioriza mantener `FULL` estable.

## Security single-source

`src/security.ts` único origen de `SENSITIVE_DEFAULT`/`BASH_SENSITIVE_RE`/`isSensitive`/`extractPathsFromBash` (import `node:crypto`); mirrors generados en `assets/plugins/ostacky-controller/security.ts` (solo Sensitive guard, sin crypto) y `assets/mcp/ostacky-controller/security.js` vía `bun run scripts/sync-controller-core.ts`. `assets/plugins/ostacky-controller/index.ts` importa de `./security.ts` self-contained (no `../../src`). `BASH_SENSITIVE_RE` arriba. `OSTACKY_SENSITIVE_PATTERNS` override.

## Tiered single-source

`src/tiered.ts` único origen de `isTrivial(msg,state)` + `getControllerState(dir)`. `index.ts` importa de `./tiered.ts` mirror (generado vía `sync-controller-core.ts`), `engram.ts` inlined (misma regex, evita import dinámico). No duplicar regex. Ver `assets/plugins/ostacky-controller/` y `assets/plugins/engram.ts`.

## Controller single-source

`src/controller-core.ts` CANÓNICO para `STATES/TRANSITIONS/DEFAULT_STATE`; mirrors generados en `assets/plugins/ostacky-controller/controller-core.ts` (TS) y `assets/mcp/ostacky-controller/controller-core.js` (JS strippado) vía `bun run scripts/sync-controller-core.ts` (prebuild). No editar mirrors. `index.ts` importa de `./controller-core.ts` self-contained. Import siempre `./security.ts` (el server V2 no resuelve `.js→.ts`).

## Release — MCP bundles (`dist/mcp`)

`bun run build:mcp` compila cada `mcpServers[]` del manifest a `dist/mcp/<name>/index.js` autocontenido (sin `node_modules` al lado). `installMcpServer` prefiere ese artefacto; si no existe cae al fallback dev (copiar `assets/mcp/<name>/` + `bun install`/`npm install` en la máquina del usuario).

- `manifest.json`: `mcpServers[].sha256` = hash del **artefacto** que se copia (bundle si existe, si no el tree hash del source); `sourceSha256` = tree hash de `assets/mcp/<name>/` siempre. `assertBundledTreeHash(category, name, hash, field)` valida el campo que corresponde al camino elegido.
- `bun run hash:update` (build:mcp + hashes) es el camino para actualizar el manifest; `hash:check` corre en CI después del build.
- CI pinnea `bun-version` (1.4.2): el hash del bundle depende del output de bun.

## Versiones e identidad de artefactos

Fuente única de verdad: la versión de `package.json`. `bun run scripts/sync-version.ts` (corre en `prebuild`) la propaga a todos los lugares que la referencian vía `manifest.json` (versión, tag `vX.Y.Z` y campo `version` de cada ítem), el frontmatter/cuerpo del agente (`assets/agents/ostacky.md`), el literal del `McpServer` y el log de arranque del controller (`assets/mcp/ostacky-controller/index.js`), y el `package.json` del árbol dev (`assets/mcp/ostacky-controller/package.json`). Antes de este sync, el package dev estaba en `0.9.6` y los literales del controller se actualizaban a mano en cada release sin verificación alguna. `--check` falla si algo quedó stale (y también si el formato de esos literales cambió y el patrón de sync ya no los encuentra — falla ruidosa, nunca silenciosa). Cambiar la versión = bumpear `package.json` + correr el sync (o el `prebuild` completo) + `hash:update`.

La versión NO prueba identidad de contenido: un bundle reconstruido dentro del mismo release conserva `0.11.6`. Para eso existen dos capas independientes:

- **Update (instalación):** la detección de candidatos es hash-aware — un ítem se ofrece como actualización si la versión instalada difiere de la del manifest **o** el `sha256` registrado en el lockfile (`ostacky-lock.json`, escrito al instalar) no coincide con ningún hash del manifest (`sha256` del artefacto o `sourceSha256` del árbol, `src/prompts/helpers.ts` `getUpdateCandidates` + `src/lockfile.ts` `getInstalledHash`). Sin hash en lockfile (instalaciones legadas) degrada a solo-versión. En el momento de instalar, el artefacto se revalida contra el manifest según el tipo: `assertBundledTreeHash` para skills y mcpServers; `verifyChecksum` en la descarga para agentes y commands (su fallback a copia bundleada local no verifica checksum).
- **Runtime (sesión):** `ping.buildSha256` / `state.buildSha256` es el sha256 del bundle *cargado* en memoria (controller-bundle-freshness-gate), comparado por el plugin contra el archivo en disco resuelto (prioridad local: proyecto → global → convención). Detecta el skew sesión-vs-disco aunque la versión sea la misma.

## Prompt-efficiency

- `ostacky.md` 109→72 líneas (diet estable cacheable). Tiered vía suffix, no reemplazo `system[0]`.
- `controller` descriptions <150 chars
- `MEMORY_INSTRUCTIONS` lazy: siempre pointer (~1 línea) en `system.transform`; full vive en `assets/docs/engram-protocol.md` on-demand via `Read` (ahorro ~1.2k en FULL, trivial ya era pointer)

## Propose Flow (1+)

`openspec-propose` SHALL Paso 0: `codegraph_codegraph_explore` + `engram_mem_search` sobre el área (si no se hicieron ya en el request) **antes** de `openspec new`. Citá símbolos existentes en `proposal/design`; sin esto dispara `WARN:codegraphBypass` y `design.md` alucina API. Ver `assets/skills/openspec-propose/SKILL.md: Paso 0` y `brainstorming` (router por nivel: `brainstorming` decide 0/0+1/1+, `openspec-explore` es stance sin nivel).

## CI — openspec validate (remediación)

El job `test` de `.github/workflows/ci.yml` corre `bunx openspec validate --all --strict` (dep pinneada en `package.json`). Si falla en `main`: un delta/spec inválido entró — NO archivearlo roto ni hacer workaround. Protocolo:
1. El output lista el item roto (`✗ change/<id>` / `✗ spec/<name>`) + `Details: openspec validate <id> --type change|spec` — ese comando da la causa exacta y los next steps (el CLI es autoexplicativo: headers `## ADDED/MODIFIED/REMOVED/RENAMED Requirements`, cada requirement con al menos un `#### Scenario:`).
2. Debug de deltas parseados: `openspec show <id> --json --deltas-only`.
3. Change WIP incompleto en `main` → completarlo o removerlo del repo; specs de `openspec/specs/` rotos → fixear el formato in-place.
4. Si tocás `assets/` regenerá hashes (`bun run hash:update`) y usá `bun run test:safe` (nunca `bun test` full: se cuelga).
