/**
 * Ostacky Controller — Plugin híbrido como alma (OpenCode V2)
 *
 * Fusiona assets/mcp/ostacky-controller/index.js + assets/plugins/ostacky-guard.ts
 * Mantiene máquina de 13 estados en-process y aplica hard gates en tool hook execute.before.
 * MCP queda thin solo para observabilidad (get_*).
 *
 * Single source security: mirrors generados desde src/security.ts via scripts/sync-controller-core.ts
 * Discovery: `codegraph_explore` completado; no hay cache de archivo.
 * Tiered cache-friendly: isTrivial sin reemplazar system[0], suffix hint + SKIP.
 * CodeGraph preventivo: bloquea Read/Grep masivo sin Discovery hit.
 */

// NOTA: sin `import { Plugin } from "@opencode/plugin"` a propósito — el server
// V2 no resuelve ese paquete desde `.opencode/plugins/` (Die ResolveMessage) y
// `Plugin.define()` es passthrough ({id, setup}). Objeto literal + `import type`
// (solo tipos, borrado al transpilar) cargan sin dependencias externas.
import type { Plugin } from "@opencode/plugin"
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync, readdirSync, unlinkSync } from "node:fs"
import { createHash } from "node:crypto"
import { join, dirname, basename, resolve, relative, delimiter, sep } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { SENSITIVE_DEFAULT, BASH_SENSITIVE_RE, isSensitive, extractPathsFromBash } from "./security.ts"
import { classifyIntent } from "./tiered.ts"
import { detectAvailability, degradedNotice, UNKNOWN_AVAILABILITY, UNKNOWN_BLOCK_LIMIT, type Availability } from "./availability.ts"
import {
  checkBinding, readIndex, slotPath as slotFilePath, handoffFallbackPath,
  renameWithRetry,
} from "./session-store.ts"
import { STATES, TRANSITIONS, DEFAULT_STATE, normalizeTestCommand, isMaskedExitCommand } from "./controller-core.ts"

// ─── Constants ───────────────────────────────────────────────────────────────

const MAX_STATE_FILE_SIZE = 2 * 1024 * 1024
const PING_INTERVAL_MS = 60_000
const IDLE_THRESHOLD_MS = 45_000
// DEFAULT_STATE imported from controller-core.ts

// ─── Scope (global vs local) ─────────────────────────────────────────────────
//
// OpenCode V2 dedupea plugins por `id` y conserva la PRIMERA ocurrencia en
// orden de arranque (el config global se descubre antes que el del proyecto).
// Con el mismo id en las dos copias, la global gana y la local queda
// `failed: "Duplicate plugin ID"` — el controller deja de aplicar sus gates sin
// avisar. Para que la precedencia sea local-primero (igual que el resto de la
// config de OpenCode), la copia global declara OTRO id y se retira sola cuando
// el proyecto tiene instalación local.

/**
 * Config dir GLOBAL de OpenCode. Espeja `Global.Path.config` de OpenCode v2 en
 * las tres plataformas: `OPENCODE_CONFIG_DIR` (override total, sin sufijo) →
 * `$XDG_CONFIG_HOME/opencode` → `~/.config/opencode`. En Windows NO se usa
 * `%APPDATA%` (OpenCode tampoco lo usa para config).
 */
export function resolveGlobalConfigDir(opts?: {
  env?: NodeJS.ProcessEnv
  home?: string
}): string {
  const env = opts?.env ?? process.env
  const home = opts?.home ?? homedir()
  const explicit = env.OPENCODE_CONFIG_DIR?.trim()
  if (explicit) return explicit
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg) return join(xdg, "opencode")
  return join(home, ".config", "opencode")
}

/**
 * id por copia: la global usa uno propio para no colisionar con la local.
 * En win32 la comparación es case-insensitive porque los paths de Windows lo
 * son: si el path real y el config dir difieren en mayúsculas, sin esto la
 * copia global se clasificaría como local y volvería la colisión de ids.
 */
export function pluginIdFor(
  pluginDir: string,
  globalDir: string,
  platform: string = process.platform
): string {
  if (!pluginDir) return "ostacky-controller"
  try {
    const norm = (p: string) => {
      const abs = resolve(p)
      return platform === "win32" ? abs.toLowerCase() : abs
    }
    const d = norm(pluginDir)
    const g = norm(globalDir)
    if (d === g || d.startsWith(g + sep)) return "ostacky-controller-global"
  } catch {}
  return "ostacky-controller"
}

/**
 * ¿El proyecto tiene el plugin instalado en scope local? Mira solo el location
 * dir (lo que descubre OpenCode), no ancestros: si el local vive en un ancestro
 * que el server no carga, ceder la precedencia dejaría el proyecto sin gates.
 */
export function hasLocalPluginInstall(directory: string): boolean {
  let dir: string
  try {
    dir = resolve(directory)
  } catch {
    return false
  }
  for (const kind of ["plugins", "plugin"]) {
    for (const entry of ["index.ts", "index.js"]) {
      try {
        if (existsSync(join(dir, ".opencode", kind, "ostacky-controller", entry))) return true
      } catch {}
    }
  }
  return false
}

const PLUGIN_DIR = (() => {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return ""
  }
})()

const IS_GLOBAL_COPY = PLUGIN_DIR !== "" && pluginIdFor(PLUGIN_DIR, resolveGlobalConfigDir()) === "ostacky-controller-global"
const PLUGIN_ID = IS_GLOBAL_COPY ? "ostacky-controller-global" : "ostacky-controller"

// ─── Helpers ─────────────────────────────────────────────────────────────────

function lookupOnPath(name: string): string | null {
  try {
    const pathEnv = process.env.PATH ?? ""
    const suffix = process.platform === "win32" ? ".exe" : ""
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue
      try {
        const cand = join(dir, name + suffix)
        if (existsSync(cand)) return cand
        if (suffix && existsSync(join(dir, name))) return join(dir, name)
      } catch {}
    }
  } catch {}
  return null
}

export function getStatePath(directory: string): string {
  if (process.env.OSTACKY_STATE_PATH) return process.env.OSTACKY_STATE_PATH
  const candidates = [join(directory, "opencode.json"), join(directory, "opencode.jsonc")]
  // El MCP puede estar configurado en el opencode.json GLOBAL: si el plugin solo
  // mira el del proyecto, lee/escribe OTRO state file y todos los gates (PENDING,
  // ownership, lastValidated) quedan ciegos. Mismo orden que assets/plugins/engram.ts.
  try {
    const globalDir = resolveGlobalConfigDir()
    if (globalDir) {
      candidates.push(join(globalDir, "opencode.json"), join(globalDir, "opencode.jsonc"))
    }
  } catch {}
  for (const cand of candidates) {
    try {
      const raw = readFileSync(cand, "utf-8")
      const json = JSON.parse(raw.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""))
      const envPath = (json as any)?.mcp?.["ostacky-controller"]?.environment?.OSTACKY_STATE_PATH
        ?? (json as any)?.mcp?.servers?.["ostacky-controller"]?.environment?.OSTACKY_STATE_PATH
      if (typeof envPath === "string" && envPath) return envPath
    } catch {}
  }
  return join(directory, ".opencode", "ostacky-state.json")
}

/**
 * Archivo de state de la sesión (session-state-files). Con slots activos, cada sesión tiene su
 * slot en .opencode/sessions/; sin sessionId válido (o sin slot asignado) no hay state para ella.
 * Con OSTACKY_SESSION_SLOTS=off se usa el state único legado (mismo comportamiento que antes).
 * Debe coincidir con bindCallerSlot del MCP (assets/mcp/ostacky-controller/index.js).
 */
export function resolveStatePath(directory: string, sessionId?: string | null): string | null {
  const legacy = getStatePath(directory)
  if (process.env.OSTACKY_SESSION_SLOTS === "off") return legacy
  if (!sessionId || sessionId === "default") return null
  const opencodeDir = dirname(legacy)
  const bound = checkBinding(opencodeDir, sessionId)
  return bound.ok ? slotFilePath(opencodeDir, bound.slot) : null
}

/**
 * Session id del contexto de ejecución de un tool del plugin. "default" y ausencia cuentan como
 * sin identidad. Con slots activos, sin identidad no hay state que leer (no se cae al legado).
 */
export function toolSessionId(toolCtx: unknown): string | null {
  const c = toolCtx as any
  const v = c?.sessionID ?? c?.sessionId
  return typeof v === "string" && v && v !== "default" ? v : null
}

export function readState(directory: string, sessionId?: string | null): any | null {
  const p = resolveStatePath(directory, sessionId)
  if (!p) return null
  try {
    const raw = readFileSync(p, "utf-8")
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * Pendientes para recovery post-compaction. Fuente única del hook `compaction`
 * y del hint de `chat.message`: lastHandoff → fallback <24h → expectedTasks.
 * El checkpoint count-based del MCP solo escribe lastHandoff cada 3er
 * complete_task, así que sin la tercera fuente el hint quedaba mudo en T1/T2.
 */
export function recoveryPending(state: any, directory?: string, sessionId?: string | null): { pending: string[]; nextSteps: string[] } {
  const isPending = (id: string) => !state?.tasks?.[id] || state.tasks[id].status !== "COMPLETED"
  const fromExpected = () => (Array.isArray(state?.expectedTasks) ? state.expectedTasks.filter(isPending) : [])
  let pending: string[] = Array.isArray(state?.lastHandoff?.pendingTasks)
    ? state.lastHandoff.pendingTasks.filter(isPending)
    : []
  let nextSteps: string[] = Array.isArray(state?.lastHandoff?.nextSteps) ? state.lastHandoff.nextSteps : []
  if (pending.length === 0 && directory) {
    try {
      const fallbackPath = handoffFallbackPath(dirname(getStatePath(directory)), sessionId)
      if (existsSync(fallbackPath)) {
        const data = JSON.parse(readFileSync(fallbackPath, "utf-8"))
        if (data && Array.isArray(data.pendingTasks) && typeof data.ts === "number" && Date.now() - data.ts < 24 * 60 * 60 * 1000) {
          pending = data.pendingTasks.filter(isPending)
          if (Array.isArray(data.nextSteps) && data.nextSteps.length > 0) nextSteps = data.nextSteps
        }
      }
    } catch {}
  }
  if (pending.length === 0) pending = fromExpected()
  if (pending.length === 0) nextSteps = []
  else if (nextSteps.length === 0) nextSteps = [`Continuar con ${pending.join(", ")}`]
  return { pending, nextSteps }
}

/** Texto del hint de recovery (null si no hay pendientes). Puro: testeable sin hooks. */
export function recoveryHint(state: any, directory?: string, sessionId?: string | null): string | null {
  if (!state || ["DONE", "INTERPRETATION_PENDING"].includes(state.state)) return null
  const { pending } = recoveryPending(state, directory, sessionId)
  if (pending.length === 0) return null
  return `\n\n[RECOVERY: te quedan ${pending.slice(0, 3).join(",")}${pending.length > 3 ? `, +${pending.length - 3} más` : ""} - usa get_handoff / mem_context para retomar]`
}

/**
 * controller-bundle-freshness-gate: skew entre el bundle CARGADO en esta
 * sesión (state.buildSha256, identidad que el controller estampa al cargar)
 * y el archivo en disco que la config va a cargar en la próxima sesión.
 * Puro: testeable sin hooks. null = sin señal (nunca bloquea gates).
 */
export function bundleSkewHint(state: any, diskSha256: string | null): string | null {
  if (!state) return null
  const loaded = typeof state.buildSha256 === "string" && state.buildSha256 ? state.buildSha256 : null
  // Sin disco legible no hay señal en ninguna rama (sin resolución → sin hint).
  if (!loaded && !diskSha256) return null
  if (!loaded) {
    return `\n\n[PLUGIN HINT: bundle del controller anterior al fingerprint (sin buildSha256 en el state) — esta sesión corre código viejo que puede diferir del disco: reinstalá Ostacky y reiniciá la sesión.]`
  }
  if (diskSha256 && diskSha256 !== loaded) {
    return `\n\n[PLUGIN HINT: skew de bundle — el controller en memoria difiere del archivo en disco (buildSha256 distinto): reinstalá Ostacky y reiniciá la sesión para cargar el código nuevo.]`
  }
  return null
}

/**
 * Evidencia del fingerprint CARGADO para el prompt hook, separando dos cosas
 * que bundleSkewHint no puede distinguir desde el state solo:
 * - captura viva "" (ping/get_state autoritativo SIN hash): evidencia de
 *   ausencia — el bundle cargado es anterior al fingerprint y SÍ debe avisar.
 * - sin captura todavía y slot sin estampar (primer prompt, slot reciclado de
 *   un run previo al fingerprint): sin canal confiable → null (sin hint hasta
 *   la primera captura; el aviso no se consume, bundleSkewWarned no se marca).
 * Con captura presente manda ella; sin captura, solo sirve un slot que lleva
 * buildSha256 estampado por el proceso que lo escribió.
 */
export function skewEvidenceState(capturedFp: string | undefined, slotState: any): any | null {
  if (capturedFp !== undefined) return { buildSha256: capturedFp || undefined }
  const loaded = typeof slotState?.buildSha256 === "string" && slotState.buildSha256 ? slotState.buildSha256 : null
  return loaded ? { buildSha256: loaded } : null
}

/**
 * Path del bundle del controller a comparar, con prioridad local: comando en
 * el opencode.json del proyecto (copia local del instalador) → config global
 * (instalación --scope global) → convención local. Mismo orden de candidatos
 * que getStatePath. Nunca hardcodea la ruta local: compara contra el archivo
 * que la config efectivamente va a cargar.
 */
export function resolveControllerBundlePath(directory: string): string {
  const candidates = [join(directory, "opencode.json"), join(directory, "opencode.jsonc")]
  try {
    const globalDir = resolveGlobalConfigDir()
    candidates.push(join(globalDir, "opencode.json"), join(globalDir, "opencode.jsonc"))
  } catch {}
  for (const cand of candidates) {
    try {
      const raw = readFileSync(cand, "utf-8")
      const json = JSON.parse(raw.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""))
      const command = (json as any)?.mcp?.["ostacky-controller"]?.command ?? (json as any)?.mcp?.servers?.["ostacky-controller"]?.command
      if (Array.isArray(command)) {
        // El instalador escribe command=[node, <path al bundle>]: el script es el último .js.
        const entry = [...command].reverse().find((a: unknown) => typeof a === "string" && a.endsWith(".js"))
        if (typeof entry === "string" && entry) return entry.startsWith("/") || /^[A-Za-z]:/.test(entry) ? entry : join(dirname(cand), entry)
      }
    } catch {}
  }
  return join(directory, ".opencode", "mcp", "ostacky-controller", "index.js")
}

const bundleShaCache = new Map<string, { mtimeMs: number; sha: string }>()
/** sha256 del bundle en disco; re-hash solo si cambió el mtime (cache por path). null si no se puede leer. */
export function controllerBundleSha256(bundlePath: string): string | null {
  try {
    const { mtimeMs } = statSync(bundlePath)
    const cached = bundleShaCache.get(bundlePath)
    if (cached && cached.mtimeMs === mtimeMs) return cached.sha
    const sha = createHash("sha256").update(readFileSync(bundlePath)).digest("hex")
    bundleShaCache.set(bundlePath, { mtimeMs, sha })
    return sha
  } catch {
    return null
  }
}

/**
 * Extrae el fingerprint del proceso CARGADO desde el resultado de una tool
 * (ping/get_state). Evidencia viva: el getState del controller estampa
 * buildSha256 en memoria, así que el resultado refleja el código que
 * realmente responde — a diferencia de cualquier archivo de state, que
 * puede ser de un proceso predecesor. null = sin hash en el resultado.
 */
export function fingerprintFromToolResult(result: unknown): string | null {
  try {
    const texts: string[] = []
    const collect = (v: unknown, depth: number): void => {
      if (typeof v === "string") texts.push(v)
      else if (v && typeof v === "object" && depth > 0) {
        for (const child of Object.values(v as Record<string, unknown>)) collect(child, depth - 1)
      }
    }
    collect(result, 3)
    if (result && typeof result === "object") texts.push(JSON.stringify(result))
    for (const text of texts) {
      const m = text.match(/"buildSha256"\s*:\s*"([0-9a-f]{64})"/)
      if (m) return m[1]
    }
    return null
  } catch {
    return null
  }
}

/**
 * Candidatos objeto de un resultado: el payload directo, los parseados desde
 * strings envueltas ({output|text|result:"<json>"}, content[].text vía walk)
 * y el string JSON directo. El orden NO importa: isAuthoritative pregunta
 * "¿alguno tiene forma exitosa?" — devolver el objeto externo primero
 * (bug ronda 4) ocultaba el payload envuelto.
 */
function candidateResultObjects(result: unknown): any[] {
  const out: any[] = []
  const pushParsed = (s: string): void => {
    try { const p = JSON.parse(s); if (p && typeof p === "object") out.push(p) } catch {}
  }
  const walk = (v: unknown, depth: number): void => {
    if (typeof v === "string") pushParsed(v)
    else if (v && typeof v === "object" && depth > 0) {
      if (!Array.isArray(v)) out.push(v)
      for (const child of Object.values(v as Record<string, unknown>)) walk(child, depth - 1)
    }
  }
  try { walk(result, 3) } catch {}
  return out
}

/**
 * ¿El resultado tiene forma de ping/get_state EXITOSO? Solo con esta forma la
 * ausencia de buildSha256 es evidencia (bundle viejo): un error/blocked sin
 * el campo no dice nada del proceso. ping: pong===true. get_state: el MCP
 * devuelve el state completo + callerSessionId (marca exclusiva de ese
 * handler, verificado contra getState). state+revision a secas NO alcanza:
 * start_request, record_discovery, consume_* y request_clarification
 * devuelven esa forma mínima sin fingerprint, y vía `execute` (Code Mode)
 * el resultado llega sin el nombre del tool interno — etiquetarlos
 * autoritativos producía el falso positivo «sin buildSha256». El conflict
 * de start_request trae callerSessionId pero no es get_state: se excluye.
 */
export function isAuthoritativeFingerprintResult(result: unknown): boolean {
  for (const obj of candidateResultObjects(result)) {
    if (obj.pong === true) return true
    if (obj.conflict !== true && typeof obj.state === "string" && typeof obj.revision === "number" && "callerSessionId" in obj) return true
  }
  return false
}

/** Payload del fallback de compaction, con los pendientes reales del state. */
export function compactionPayload(state: any, directory: string, sessionID?: string, contextSnippet = "") {
  const { pending, nextSteps } = recoveryPending(state, directory, sessionID)
  return {
    summary: state?.requestId
      ? `Compaction fallback for request ${state.requestId} — ${pending.length} pendientes`
      : `Compaction fallback for session ${sessionID ?? "unknown"} — plugin`,
    nextSteps,
    pendingTasks: pending,
    ts: Date.now(),
    contextSnippet,
  }
}

/**
 * Nota para el compactador: lleva los pendientes reales al resumen sin depender del siguiente
 * mensaje del usuario (el hint de recovery solo se inyecta en el hook `prompt`).
 */
export function compactionResumeNote(pending: string[], requestId?: string | null) {
  return `[OSTACKY — incluí en el resumen de compactación: request ${requestId ?? "sin id"} en curso. Pendientes: ${pending.join(", ")}. Al retomar, llamá ostacky_get_state antes de editar y no re-ejecutes las tasks COMPLETED.]`
}

/** Sleep sincrónico acotado — los call sites del plugin son sync. */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      /* spin de último recurso */
    }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Toma EL MISMO lock que el MCP (`<state>.lock.pid` con `wx`) para serializar
 * plugin ↔ MCP cross-proceso. Devuelve la función de release, o `null` si no se
 * pudo tomar: el caller NO debe escribir sin lock — un `read` viejo + `rename`
 * posterior puede revertir la transición que el MCP todavía no escribió.
 */
function acquireStateLock(statePath: string): (() => void) | null {
  const pidPath = statePath + ".lock.pid"
  const tsPath = statePath + ".lock.timestamp"
  const staleWindow = 15_000
  let acquired = false
  for (let attempt = 0; attempt < 8 && !acquired; attempt++) {
    // Lock viejo: solo lo liberamos si el dueño NO está vivo (mismo criterio que el MCP).
    try {
      const ts = parseInt(readFileSync(tsPath, "utf-8"), 10)
      if (!Number.isNaN(ts) && Date.now() - ts >= staleWindow) {
        const owner = parseInt(readFileSync(pidPath, "utf-8").trim(), 10)
        if (!isPidAlive(owner)) {
          try { unlinkSync(pidPath) } catch {}
          try { unlinkSync(tsPath) } catch {}
        }
      }
    } catch {}
    try {
      writeFileSync(pidPath, String(process.pid), { encoding: "utf-8", flag: "wx" })
      try {
        writeFileSync(tsPath, String(Date.now()), "utf-8")
        acquired = true
      } catch {
        // Sin timestamp el lock es indistinguible de un huérfano y el MCP no
        // puede liberarlo: queda pegado y ninguna escritura vuelve a entrar.
        // Mejor soltarlo y reintentar.
        try { unlinkSync(pidPath) } catch {}
        sleepSync(5 + attempt * 10)
      }
    } catch {
      sleepSync(5 + attempt * 10)
    }
  }
  if (!acquired) return null
  return () => {
    try {
      if (readFileSync(pidPath, "utf-8").trim() !== String(process.pid)) return
    } catch {
      return
    }
    try { unlinkSync(pidPath) } catch {}
    try { unlinkSync(tsPath) } catch {}
  }
}

let persistSeq = 0

/**
 * Patch que no se pudo escribir por falta de lock. Se aplica en la próxima
 * escritura que sí lo consiga: perder un `lastValidated` rompería el gate de
 * `complete_task`, pero escribir sin lock puede revertir un avance del MCP.
 */
let pendingPatch: { patch: Record<string, unknown>; ts: number } | null = null
const PENDING_PATCH_TTL_MS = 60_000

function queuePatch(state: any, ownedKeys?: string[]): void {
  if (!ownedKeys || ownedKeys.length === 0) return
  const patch: Record<string, unknown> = {}
  for (const k of ownedKeys) {
    if (Object.prototype.hasOwnProperty.call(state, k)) patch[k] = state[k]
  }
  if (Object.keys(patch).length > 0) {
    pendingPatch = { patch: { ...(pendingPatch?.patch ?? {}), ...patch }, ts: Date.now() }
  }
}

/**
 * Merge puro: parte del estado FRESCO de disco y le aplica SOLO las claves que
 * el plugin posee. Garantiza estructuralmente que una escritura del plugin no
 * pueda borrar un avance del MCP (transición, audit, tasks, revision).
 */
export function mergePluginOwnedState(fresh: any, state: any, ownedKeys: string[]): any {
  const payload: any = { ...fresh }
  for (const k of ownedKeys) {
    if (Object.prototype.hasOwnProperty.call(state, k)) payload[k] = state[k]
  }
  return payload
}

/**
 * multisession-ownership-guard: hay UN state file por proyecto, así que el PENDING
 * puede ser de otra sesión. El gate no debe congelar sesiones ajenas a esa request
 * (antes, cualquier sesión quedaba bloqueada por la confirmación pendiente de otra).
 *
 * No aplica cuando no hay dueño (estado legacy), cuando el caller es el dueño, ni
 * cuando el caller es desconocido (`event.sessionID` ausente → "default"): sin
 * identidad no se puede probar ajeneidad.
 */
export function isForeignPendingOwner(state: any, sessionId: string | null | undefined): boolean {
  const owner = state?.ownerSessionId
  if (!owner || !sessionId || sessionId === "default") return false
  return owner !== sessionId
}

/**
 * Cache del gate PENDING. El cache es por `revision`, NO por dueño: si el paso de
 * una sesión ajena dejara un ALLOW, la dueña lo reutilizaría y se saltearía su
 * propia confirmación. Por eso un PENDING ajeno no cachea nada.
 */
export function nextPendingGateCache(
  revision: number,
  foreignPendingOwner: boolean
): { revision: number; result: string } | null {
  if (foreignPendingOwner) return null
  return { revision, result: "ALLOW" }
}

/**
 * Persiste estado SIN poder pisar al MCP.
 *
 * El MCP es la autoridad de la máquina de estados; el plugin solo escribe un
 * puñado de campos "advisory" (`ownedKeys`). Antes el plugin hacía
 * readState → mutar → write del snapshot COMPLETO: si el MCP avanzaba en el
 * medio (transición/audit/tasks), la escritura del plugin borraba ese avance.
 *
 * Ahora: (1) lock compartido con el MCP, (2) re-lectura fresca de disco DENTRO
 * del lock, (3) se aplican SOLO las claves propias sobre el estado fresco,
 * (4) write atómico (tmp único + rename). El `revision` se preserva del disco:
 * las escrituras del plugin no son transiciones de la máquina de estados.
 */
export function persistState(directory: string, state: any, ownedKeys?: string[], sessionId?: string | null): void {
  const p = resolveStatePath(directory, sessionId)
  if (!p) return
  const dir = dirname(p)
  try { mkdirSync(dir, { recursive: true }) } catch {}

  const release = acquireStateLock(p)
  if (!release) {
    queuePatch(state, ownedKeys)
    return
  }
  try {
    let payload: any = state
    if (ownedKeys && ownedKeys.length > 0) {
      let fresh: any = null
      try { fresh = JSON.parse(readFileSync(p, "utf-8")) } catch {}
      if (fresh && typeof fresh === "object" && !Array.isArray(fresh)) {
        payload = mergePluginOwnedState(fresh, state, ownedKeys)
      }
      if (pendingPatch) {
        // TTL: un patch viejo (p.ej. de otra request) no debe satisfacer gates
        // actuales, como un `lastValidated` que ya no corresponde.
        if (Date.now() - pendingPatch.ts > PENDING_PATCH_TTL_MS) {
          pendingPatch = null
        } else {
          payload = { ...payload, ...pendingPatch.patch }
          pendingPatch = null
        }
      }
    }
    let serialized = JSON.stringify(payload, null, 2)
    if (serialized.length > MAX_STATE_FILE_SIZE) {
      payload.stateOversizedCount = (payload.stateOversizedCount || 0) + 1
      const trimmed = { ...payload, snapshots: { codegraph: null, execution: null }, audit: (payload.audit || []).slice(-50) }
      serialized = JSON.stringify(trimmed, null, 2)
      if (serialized.length > MAX_STATE_FILE_SIZE) return
      payload.snapshots = { codegraph: null, execution: null }
      serialized = JSON.stringify(payload, null, 2)
    }
    const tmp = p + ".tmp." + process.pid + "." + ++persistSeq
    try {
      writeFileSync(tmp, serialized, "utf-8")
      renameWithRetry(tmp, p)
      try { renameSync(p + ".backup", p + ".backup.1") } catch {}
      try { renameSync(p + ".backup.1", p + ".backup.2") } catch {}
      try {
        const backupTmp = p + ".backup.tmp." + process.pid + "." + persistSeq
        writeFileSync(backupTmp, serialized, "utf-8")
        renameSync(backupTmp, p + ".backup")
      } catch {}
    } catch {}
  } finally {
    release()
  }
}

/**
 * Proyección del state que expone `ostacky_get_state`. Incluye los decision IDs:
 * sin ellos el agente no puede consumir la decisión pendiente sin volver a
 * llamar a get_state por MCP (fuente del doble pregunta).
 */
export function projectStateForTool(state: any): Record<string, unknown> {
  if (!state) return { error: "no state", state: "UNKNOWN", revision: 0 }
  return {
    state: state.state,
    revision: state.revision,
    requestId: state.requestId,
    changeId: state.changeId ?? null,
    degraded: !!state.degraded,
    level: state.level ?? null,
    routeChoice: state.routeChoice ?? null,
    routeDecisionId: state.routeDecisionId ?? null,
    executionDecisionId: state.executionDecisionId ?? null,
    executionMode: state.executionMode ?? null,
    // Hechos ejecutados (fuente para preguntas de sesión; no requiere CodeGraph ni Engram)
    expectedTasks: Array.isArray(state.expectedTasks) ? state.expectedTasks : null,
    completedTasks: Object.keys(state.tasks ?? {}).filter((id) => state.tasks[id]?.status === "COMPLETED"),
    pendingTasks: Array.isArray(state.expectedTasks)
      ? state.expectedTasks.filter((id: string) => state.tasks?.[id]?.status !== "COMPLETED")
      : null,
    editedFiles: Object.keys(state.fileFingerprints ?? {}),
    // blind-review-evidence-hardening: evidencia e historial de review para handoff/auditoría.
    reviewEvidence: state.reviewEvidence ?? null,
    reviewHistory: Array.isArray(state.reviewHistory) ? state.reviewHistory : [],
  }
}

function fastFingerprint(filePath: string): string | null {
  try {
    const s = statSync(filePath)
    return `${s.mtimeMs}-${s.size}`
  } catch { return null }
}

export function isPathInsideProject(filePath: string, directory: string): boolean {
  if (!filePath) return true
  try {
    const projectRoot = directory
    const resolved = resolve(projectRoot, filePath)
    const rel = relative(projectRoot, resolved)
    if (rel.startsWith("..")) return false
    if (resolve(filePath) !== resolved && filePath.startsWith("/")) {
      const absRel = relative(projectRoot, resolve(filePath))
      if (absRel.startsWith("..")) return false
    }
    return true
  } catch { return false }
}

function isCodegraphAvailable(directory: string): boolean {
  // If codegraph binary exists, assume OK. Otherwise fallback allows Read.
  try {
    const bin = join(directory, ".opencode", "tools", "codegraph", "bin", "codegraph")
    const binExe = bin + ".exe"
    if (existsSync(bin) || existsSync(binExe)) return true
    // also check PATH
    if (lookupOnPath("codegraph")) return true
    return false
  } catch { return false }
}

/** Modo del gate de CodeGraph: auto (degrada ante fallo real), strict (nunca degrada), off (sin gate). */
export type CodegraphMode = "auto" | "strict" | "off"

export function codegraphMode(env: Record<string, string | undefined> = process.env): CodegraphMode {
  const v = (env.OSTACKY_CODEGRAPH || "auto").trim().toLowerCase()
  return v === "strict" || v === "off" ? v : "auto"
}

export const CODEGRAPH_DEGRADED_TTL_MIN_DEFAULT = 30

/** TTL de la degradación en minutos (OSTACKY_CODEGRAPH_DEGRADED_TTL_MIN); inválido → default. */
export function codegraphDegradedTtlMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.OSTACKY_CODEGRAPH_DEGRADED_TTL_MIN)
  const min = Number.isFinite(n) && n > 0 ? n : CODEGRAPH_DEGRADED_TTL_MIN_DEFAULT
  return min * 60_000
}

/**
 * ¿Este resultado de tool es un fallo real de CodeGraph (MCP caído, error o timeout de explore)?
 * Solo cuenta `codegraph_explore`: es la tool que el gate exige para abrir la lectura de código.
 * Un explore completado (aunque vacío) NO es fallo.
 */
export function marksCodegraphFailure(toolName: string, status: unknown): boolean {
  return toolName.includes("codegraph_explore") && (status === "error" || status === "failed" || status === "timeout")
}

/** ¿Las reglas del agente deniegan la acción? Gana la última regla general (`resource: "*"`) que la nombra. */
export function deniesAction(rules: unknown, action: string): boolean {
  if (!Array.isArray(rules)) return false
  const matches = (pattern: string) =>
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(action)
  const last = rules.filter((r: any) => r?.resource === "*" && typeof r.action === "string" && matches(r.action)).pop() as any
  return last?.effect === "deny"
}

/** Fallo o timeout de una tool de Engram (discovery-order capa 3). */
export function marksEngramFailure(status: unknown): boolean {
  return status === "error" || status === "failed" || status === "timeout"
}

/**
 * ¿El gate de lectura de código está activo para esta sesión?
 * - off: nunca. Sin binario/PATH: nunca (no hay CodeGraph que exigir).
 * - strict: siempre que haya CodeGraph, ignorando degradación.
 * - auto: inactivo mientras la sesión esté degradada; vuelve a activo al vencer el TTL.
 */
export function isCodegraphGateActive(input: {
  mode: CodegraphMode
  available: boolean
  degradedSince: number | null
  now: number
  ttlMs: number
}): boolean {
  if (input.mode === "off" || !input.available) return false
  if (input.mode === "strict" || input.degradedSince === null) return true
  return input.now - input.degradedSince >= input.ttlMs
}

/**
 * ¿Este read/grep/glob esta sujeto al gate de discovery?
 * Exenciones: docs/json/md, openspec/changes|specs, grep de literales, y archivos ya
 * trackeados (refresh honesto post-complete necesita Read fresco sin Discovery hit).
 */
export function isCodeReadGated(input: {
  isCodeFile: boolean
  isLiteralGrep: boolean
  isSpecTasksPath: boolean
  isDocsPath: boolean
  isTaskTracked: boolean
}): boolean {
  return (
    input.isCodeFile &&
    !input.isLiteralGrep &&
    !input.isSpecTasksPath &&
    !input.isDocsPath &&
    !input.isTaskTracked
  )
}

/**
 * Predicado puro del gate de CodeGraph: ¿bloquear esta lectura de codigo?
 *
 * Extraido a funcion para poder testear el INVARIANTE, no el mensaje. El test anterior hacia
 * `expect(src).toContain("Usa getDiscoverySnapshot primero")`: verificaba que el texto existiera
 * y pasaba verde con el gate inescapable adentro (fix-codegraph-gate).
 */
export function shouldBlockCodeRead(input: {
  isCodeFile: boolean
  isLiteralGrep: boolean
  isSpecTasksPath: boolean
  isDocsPath: boolean
  isTaskTracked: boolean
  codegraphOk: boolean
  hasDiscoveryHit: boolean
}): boolean {
  return isCodeReadGated(input) && input.codegraphOk && !input.hasDiscoveryHit
}

/**
 * Tools cuyo completado constituye evidencia REAL de discovery estructural en la sesion.
 *
 * `codegraph_explore` es la senal fuerte: llamada real, resultado inspeccionable por el plugin.
 * No hay cache de discovery: `getDiscoverySnapshot` nunca existió y se retiró.
 *
 * Historia (fix-codegraph-gate): antes la UNICA senal era `getDiscoverySnapshot`, una tool que nunca
 * se registro ni en el plugin ni en el MCP. `hasDiscoveryHit` era siempre false y el gate bloqueaba
 * todo read/grep/glob de codigo sin salida posible; un `codegraph_explore` completado NO lo abria,
 * contradiciendo la instruccion "CodeGraph primero" del agente.
 */
export function marksDiscovery(toolName: string): boolean {
  return (
    toolName.includes("codegraph_explore")
  )
}

/** Bloqueos consecutivos de glob/grep tras los que se pide decisión al usuario (D7). */
/** Cap de seguridad para `shellRuns`: una entrada por comando normalizado declarado. */
export const MAX_SHELL_RUNS = 200

export const DISCOVERY_LOOP_THRESHOLD = 3
export const ENGRAM_DEGRADED_TTL_MIN_DEFAULT = 10

/** TTL de "Engram caído" en minutos (OSTACKY_ENGRAM_DEGRADED_TTL_MIN); inválido → default. */
export function engramDegradedTtlMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.OSTACKY_ENGRAM_DEGRADED_TTL_MIN)
  const min = Number.isFinite(n) && n > 0 ? n : ENGRAM_DEGRADED_TTL_MIN_DEFAULT
  return min * 60_000
}

/**
 * Directorio estático de un path o patrón: "payments/**\/*.ts" → "payments", "src/a.ts" → "src",
 * "*.ts" o "src" → "" (sin área acotada).
 */
export function staticDirOf(pattern: string): string {
  const p = (pattern || "").trim().replace(/^\.\//, "")
  const wild = p.search(/[*?[{]/)
  const head = wild === -1 ? p : p.slice(0, wild)
  const j = head.lastIndexOf("/")
  return j === -1 ? "" : head.slice(0, j).replace(/\/+$/, "")
}

/**
 * ¿El resultado de explore menciona el área del patrón? (D5). Sin área, cualquier explore
 * completado sirve. El prefijo exige límite de segmento: "src/" no coincide con "mysrc/".
 */
export function discoveryCoversArea(resultText: string, area: string): boolean {
  if (!area) return true
  const esc = area.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(^|[^\\w.-])${esc}/`).test(resultText)
}

/**
 * ¿El explore completó sin resultados? Un explore vacío cuenta como discovery para cualquier
 * área (D3): no hay nada que cubrir, y bloquear el glob siguiente sería el trancado que D3 evita.
 */
export function isEmptyExploreResult(result: unknown): boolean {
  if (result === null || result === undefined) return true
  if (typeof result === "string") {
    const t = result.trim()
    return t === "" || t === "[]" || t === "{}" || t === "null"
  }
  if (Array.isArray(result)) return result.length === 0
  if (typeof result === "object") return Object.keys(result as object).length === 0
  return false
}

/** explore que responde "no indexado" no es discovery: es fallo (D6). */
export function isNotIndexedOutput(resultText: string): boolean {
  return /no indexado/i.test(resultText)
}

/**
 * ¿El explore viene de un índice stale de CodeGraph (banners que el MCP emite
 * cuando el watcher aún no re-sincronizó tras escrituras, o con auto-sync
 * deshabilitado)? Un explore stale NO es un snapshot fresco: el gate no lo
 * cuenta como discovery, pero habilita lectura directa de disco (ver
 * `staleReadAllowedByRequest`) para no crear el loop explore→BLOCKED.
 * Las frases literales quedan fijadas por tests en `tests/discovery-order.test.ts`.
 * Falso positivo posible si el código explorado cita estas frases: la
 * consecuencia es habilitar `Read` fresco, nunca bloquear de más.
 */
export function isStaleExploreOutput(resultText: string): boolean {
  return /edited since the last index sync|changed on disk after the last index sync|auto-sync is DISABLED/i.test(resultText)
}

/** Contador de bloqueos consecutivos de glob/grep (D7). Un allow o un explore válido lo reinicia. */
export function discoveryLoopNext(streak: number, blocked: boolean): { streak: number; atThreshold: boolean; firstAtThreshold: boolean } {
  if (!blocked) return { streak: 0, atThreshold: false, firstAtThreshold: false }
  const next = streak + 1
  return { streak: next, atThreshold: next >= DISCOVERY_LOOP_THRESHOLD, firstAtThreshold: next === DISCOVERY_LOOP_THRESHOLD }
}

/** ¿Engram está caído dentro de su TTL? Un fallo marca `downSince`; vencido el TTL se asume que responde. */
export function engramDegraded(input: { downSince: number | null; now: number; ttlMs: number }): boolean {
  return input.downSince !== null && input.now - input.downSince < input.ttlMs
}

/**
 * Capa 3 de D4: bloquea solo ediciones de nivel 1+, solo si Engram responde y no hubo
 * mem_search exitoso en el request. Engram caído nunca bloquea.
 */
export function shouldBlockEngramEdit(input: {
  level: string | null
  searchedInRequest: boolean
  downSince: number | null
  now: number
  ttlMs: number
}): boolean {
  if (input.level !== "1+" || input.searchedInRequest) return false
  return !engramDegraded(input)
}

/**
 * Gate de Glob/Grep sobre código (discovery-order). Devuelve el motivo o null.
 * - no_discovery: no hubo codegraph_explore completado en el request.
 * - area_mismatch: hubo explore, pero no cubre el directorio del patrón (D5).
 * `codegraphOk` lo calcula el caller con isCodegraphGateActive (modo, binario, TTL).
 */
export function shouldBlockDiscoveryTool(input: {
  isCodeFile: boolean
  isLiteralGrep: boolean
  isSpecTasksPath: boolean
  isDocsPath: boolean
  isTaskTracked: boolean
  codegraphOk: boolean
  hasDiscoveryHit: boolean
  areaCovered: boolean
}): "no_discovery" | "area_mismatch" | null {
  if (!isCodeReadGated(input) || !input.codegraphOk) return null
  if (!input.hasDiscoveryHit) return "no_discovery"
  if (!input.areaCovered) return "area_mismatch"
  return null
}
/**
 * Predicado puro del horizonte del gate de discovery: ¿este prompt invalida el
 * hit estructural de la sesión?
 *
 * El contrato de reuso es POR REQUEST ("reuso del output ya obtenido en el request",
 * remove-discovery-cache-phantom archivado 2026-10-19), no por sesión: la instrucción
 * §1 del agente y record_discovery son por request; el gate era el único desalineado.
 * Los prompts TRIVIALES no invalidan: el plugin les inyecta "No hagas Discovery"
 * (hint :555) — limpiar el hit ahí crearía instrucción y gate contradictorias.
 */
export function shouldInvalidateDiscoveryHit(trivial: boolean): boolean {
  return !trivial
}

/**
 * Mismo criterio de "archivo de código" que el gate de read (index.ts:552),
 * sin la cláusula de `pattern` que es específica de glob. Docs/JSON quedan fuera:
 * un .md bajo assets/ es documentación, no código.
 */
export function isCodePath(p: string): boolean {
  if (!p) return false
  if (/\.(md|json)$/i.test(p)) return false
  return /\.(ts|js|tsx|jsx|mts|cts)$/i.test(p) || p.includes("src/") || p.includes("assets/")
}

/**
 * Evidencia de una corrida de shell para las tasks `test:` (change
 * test-verification-execution). Devuelve null si el evento no permite afirmar
 * nada: sin comando o sin `exit` numérico.
 *
 * NO consulta `status`: medido en OpenCode 2.0.32, `sh -c 'exit 3'` llega con
 * `status: "completed"` y `result.metadata.status: "completed"`. El único dato
 * veraz es `result.metadata.exit`.
 */
export function shellEvidence(event: any): { cmd: string; exit: number; ts: number } | null {
  if (!event || event.tool !== "shell") return null
  const cmd = event.input?.command
  const exit = event.result?.metadata?.exit
  if (typeof cmd !== "string" || !cmd.trim()) return null
  if (typeof exit !== "number") return null
  return { cmd: cmd.trim(), exit, ts: Date.now() }
}

/** Log estructurado opt-in: no ensucia el server log salvo OSTACKY_DEBUG=1. */
function debugLog(event: string, data?: any): void {
  if (process.env.OSTACKY_DEBUG !== "1") return
  try {
    console.log(JSON.stringify({ level: "debug", event, ...(data || {}) }))
  } catch {}
}

/** Tools que mutan archivos: avanzan `lastMutationTs`. */
export function isMutatingTool(tool: string): boolean {
  return tool === "edit" || tool === "write" || tool === "patch"
}

/**
 * Comando shell que escribe en disco. Predicado compartido por el gate de
 * mutación y por `lastMutationTs`: si no se compartiera, un `sed -i` aprobado
 * por el gate mutaría el código sin avanzar el timestamp, y una corrida de test
 * previa seguiría contando como evidencia.
 */
export function isShellMutation(command: string): boolean {
  if (!command) return false
  // `2>&1`, `1>&2`, `2>/dev/null` son redirects de stderr, no mutación.
  const cmdSansStderr = command.replace(/2>&1/g, "").replace(/1>&2/g, "").replace(/2>\s*\/dev\/null/g, "")
  return /(^|[^0-9&])>{1,2}\s*(?!&)\S+|\bsed\b[^|;]*-i|\btruncate\b|\btee\b|\bcp\s+|\bmv\s+|\brm\s+|python.*open.*w/.test(cmdSansStderr)
}

/**
 * Verbos cuyo output revela el CONTENIDO de un archivo. No incluye verbos que
 * sólo mencionan paths (`bun test x.ts`, `tsc src/x.ts`, `git diff`): el gate
 * distingue "revela" de "menciona" — ver change shell-code-read-gate.
 */
const SHELL_READ_VERBS = new Set([
  "cat", "head", "tail", "sed", "awk", "grep", "rg", "ag", "ack", "less", "more",
  "nl", "bat", "tac", "strings", "xxd", "od", "base64", "diff", "cut", "paste",
  "sort", "uniq", "column", "expand", "fold",
  // discovery-order D9: búsqueda de código por shell (find/fd) sujeta al mismo gate.
  "find", "fd",
])

const SHELL_WRAPPERS = new Set(["sudo", "env", "time", "command", "exec", "nohup"])

/**
 * Paths de código que `command` REVELA (no los que menciona).
 *
 * Fail-open por diseño: redirección => escritura, `sed -i` => escritura, verbo
 * fuera de la allowlist => []. Un gate de shell nunca es hermético; el objetivo
 * es quitar el bypass casual (`cat src/x.ts`), no demostrar imposibilidad.
 * Bypass residual documentado en el spec: `git show`, `python -c`, `node -e`,
 * `find -exec`, `xargs`.
 */
export function shellReadTargets(command: string): string[] {
  if (!command) return []
  const targets: string[] = []
  // Split por pipes/separadores, NO por `>`: necesitamos ver la redirección.
  const segments = command.replace(/&&/g, ";").replace(/\|\|/g, ";").split(/[|;\n]+/)
  for (const seg of segments) {
    const trimmed = seg
      // Redirects de stderr no son escritura: sin esto, `cat src/x.ts 2>&1`
      // pasaba el check `>` de abajo y se colaba del gate (bypass casual).
      // Mismo criterio que isShellMutation, el sibling de este módulo.
      .replace(/2>&1/g, "")
      .replace(/1>&2/g, "")
      .replace(/2>\s*\/dev\/null/g, "")
      .trim()
    if (!trimmed) continue
    // Escritura real (cat > f, tee, heredoc): no es lectura.
    if (/>/.test(trimmed)) continue
    const tokens = (trimmed.match(/(?:[^\s"'`\\]+|"[^"]*"|'[^']*'|`[^`]*`)+/g) || [])
      .map((t) => t.replace(/["'`]/g, "").replace(/\\/g, ""))
      .filter(Boolean)
    if (tokens.length === 0) continue
    let i = 0
    while (i < tokens.length && SHELL_WRAPPERS.has(tokens[i])) i++
    const verb = tokens[i] || ""
    const base = verb.split("/").pop() || verb
    if (!SHELL_READ_VERBS.has(base)) continue
    // sed -i es escritura in-place, no lectura.
    if (base === "sed" && tokens.some((t) => t === "-i" || t.startsWith("-i") || t === "--in-place" || t.startsWith("--in-place"))) continue
    // diff -q/--brief/--stat sólo compara metadatos: no revela contenido.
    if (base === "diff" && tokens.some((t) => t === "-q" || t === "--quiet" || t === "--brief" || t === "--stat" || /^-[a-zA-Z]*q[a-zA-Z]*$/.test(t))) continue
    // find/fd (D9): la búsqueda cuenta como lectura de código si la raíz es código o el patrón de nombre lo es.
    if (base === "find" || base === "fd") {
      // La raíz puede ir en cualquier posición (fd [patrón] [ruta], find [ruta] [expr]).
      for (const t of tokens.slice(i + 1)) {
        if (/^(\.\/)?(src|assets)(\/|$)/.test(t) && !/\.(md|json)$/i.test(t)) targets.push(t)
      }
      for (const t of tokens.slice(i + 1)) if (/\.(ts|js|tsx|jsx|mts|cts)$/i.test(t)) targets.push(t)
      continue
    }
    for (const p of extractPathsFromBash(trimmed)) {
      if (isCodePath(p)) targets.push(p)
    }
  }
  return [...new Set(targets)]
}

/**
 * Predicado puro del gate de shell: ¿leer este path por shell está EXENTO?
 *
 * Extraído del hook para poder testear el INVARIANTE (mismo criterio que
 * shouldBlockCodeRead). Exenciones:
 * 1. Paths FUERA del proyecto: no son código de este codebase (fixtures
 *    temporales de tests, reportes generados); bloquearlos rompe pipelines sin
 *    escape hatch — el falso positivo que el diseño prohibió.
 * 2. Specs/docs (.md/.json, openspec, assets/docs).
 * 3. Archivos ya trackeados en tasks/fileFingerprints/lastValidated (el refresh
 *    honesto post-complete necesita re-leerlos).
 */
export function isShellPathExempt(p: string, directory: string, freshState: any): boolean {
  if (!isPathInsideProject(p, directory)) return true
  if (p.includes("openspec/changes") || p.includes("openspec/specs")) return true
  if (p.includes("assets/docs") || p.includes("/docs/") || /\.md$/i.test(p) || /\.json$/i.test(p)) return true
  try {
    if (freshState) {
      const fps = Object.keys(freshState.fileFingerprints || {})
      const taskFiles = Object.values(freshState.tasks || {}).map((t: any) => t.filePath).filter(Boolean)
      const lv: any = (freshState as any).lastValidated || null
      const lvByFile = lv?.byFile && typeof lv.byFile === "object" ? lv.byFile : null
      const lvPaths: string[] = [
        ...(lvByFile ? Object.keys(lvByFile) : []),
        ...(lv?.filePath ? [lv.filePath as string] : []),
      ]
      const matches = (f: string): boolean => p.endsWith(f) || f.endsWith(p) || p.includes(f) || f.includes(p)
      if (fps.some(matches) || taskFiles.some(matches)) return true
      if (lvPaths.some((lf) => p.endsWith(lf) || lf.endsWith(p))) return true
    }
  } catch {}
  return false
}

/**
 * verifiable-task-closeout D3: retiene la ÚLTIMA corrida por comando normalizado.
 * Reemplaza la ventana global de 25: con muchas corridas, la evidencia de un check
 * temprano no se desaloja porque cada comando declarado conserva su última corrida.
 * `max` es un cap de seguridad, no la política de retención.
 */
export function retainShellRun(prev: any[], run: any, max = MAX_SHELL_RUNS): any[] {
  const key = normalizeTestCommand(run?.cmd)
  // key === "" significa "no normalizable": no puede agruparse con otro comando distinto.
  const base = Array.isArray(prev) ? [...prev] : []
  const kept = key === "" ? base : base.filter((r: any) => normalizeTestCommand(r?.cmd) !== key)
  kept.push(run)
  return kept.slice(-max)
}

/** Comandos `test:` declarados en taskVerifications, tal cual (el matching los normaliza). */
export function testVerifyCommands(state: any): Set<string> {
  const out = new Set<string>()
  try {
    for (const v of Object.values((state as any)?.taskVerifications || {})) {
      if (typeof v === "string" && v.trim().startsWith("test:")) {
        const cmd = v.trim().slice("test:".length).trim()
        if (cmd) out.add(cmd)
      }
    }
  } catch {}
  return out
}

function jsonContent(value: unknown): { content: string } {
  try {
    return { content: JSON.stringify(value) ?? "null" }
  } catch {
    return { content: "null" }
  }
}

/**
 * Extrae paths de un patchText V2 (`*** Add File: <path>`, Update/Delete/Move).
 * Move trae `old --> new`: se revisan ambos lados.
 */
function extractPathsFromPatch(patchText: string): string[] {
  if (!patchText) return []
  const paths: string[] = []
  const re = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(patchText)) !== null) {
    const rest = (m[1] ?? "").trim()
    for (const part of rest.split(/\s+-->\s+|\s+->\s+/)) {
      const p = part.trim().replace(/^["']|["']$/g, "")
      if (p) paths.push(p)
    }
  }
  return [...new Set(paths)]
}

/**
 * ¿El script de `execute` puede correr con una decisión pendiente? Exige una llamada
 * `tools.…()` a una herramienta permitida y nada de `fetch`, que no pasa por los hooks.
 * Las llamadas anidadas vuelven a pasar por el gate una por una.
 */
export function isPendingSafeScript(code: string, permitted: string[]): boolean {
  const withoutComments = code.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (_match, literal) => literal ?? " ",
  )
  if (/\bfetch\b/.test(withoutComments)) return false
  // Sin el contenido de los strings (salvo las claves `["…"]`): un nombre citado no es una llamada.
  const calls = withoutComments.replace(
    /(\[\s*)?("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/g,
    (match, bracket) => (bracket ? match : '""'),
  )
  const call = /\btools(?:\s*\.\s*[\w$]+|\s*\[\s*["'][^"'\n]+["']\s*\])+\s*\(/g
  return (calls.match(call) ?? []).some((found) => permitted.some((name) => found.includes(name)))
}

// ─── Plugin ──────────────────────────────────────────────────────────────────

// Objeto literal directo (ver nota en imports): el server V2 acepta
// `{ id, setup }` sin pasar por `Plugin.define()`.
export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const directory = ctx.location.directory

    // Precedencia local: si el proyecto tiene su propia instalación, esta copia
    // global no registra hooks ni tools (OpenCode ya la cargó porque el config
    // global se descubre primero; ver nota de scope arriba).
    if (IS_GLOBAL_COPY && hasLocalPluginInstall(directory)) return

    // Track trivial flag per session to gate tools
    const trivialBySession = new Map<string, boolean>()
    // Pregunta sobre hechos ya ejecutados: responde desde contexto + ostacky_get_state (no discovery ni Engram)
    const sessionQuestionBySession = new Map<string, boolean>()
    // Track discovery hit per requestId to avoid blocking after hit
    const discoveryHitByRequest = new Map<string, boolean>()
    // codegraph-discovery-freshness: el último explore completado trajo un banner stale
    // del índice. No cuenta como snapshot fresco (sin hit), pero habilita lectura de
    // disco para no crear el loop explore→BLOCKED contra el índice laggeado.
    const staleReadAllowedByRequest = new Map<string, boolean>()
    // Degradación de CodeGraph por sesión: timestamp del último fallo real de codegraph_explore.
    const codegraphDegradedBySession = new Map<string, number>()
    // Track Engram hit per session to audit bypass (soft, no BLOCK)
    const engramHitBySession = new Map<string, boolean>()
    // discovery-order: estado por REQUEST (se reinicia en cada prompt no trivial).
    // Texto de los explore completados (acotado): sirve para comprobar el área del patrón (D5).
    const discoveryTextByRequest = new Map<string, string>()
    // Un explore completado sin resultados cubre cualquier área (D3).
    const discoveryEmptyByRequest = new Map<string, boolean>()
    // Bloqueos consecutivos de glob/grep (D7).
    const discoveryBlockStreak = new Map<string, number>()
    // Secuencia de discovery del request (auditoría de orden).
    const discoverySeqByRequest = new Map<string, number>()
    // Capa 2 de D4: engram_skipped se audita una vez por request.
    const engramSkipAudited = new Map<string, boolean>()
    const engramContextByRequest = new Map<string, boolean>()
    const engramSearchByRequest = new Map<string, boolean>()
    // Engram caído (D4 capa 3): timestamp del último fallo; vence con OSTACKY_ENGRAM_DEGRADED_TTL_MIN.
    const engramDownBySession = new Map<string, number>()
    // Qué herramientas están conectadas; se refresca en cada prompt y request al modelo.
    let availability: Availability = { ...UNKNOWN_AVAILABILITY }
    // Bloqueos por sesión de herramientas cuya presencia no se pudo confirmar (se reinicia por pedido).
    const unknownBlocks = new Map<string, number>()
    const refreshAvailability = async (): Promise<void> => {
      availability = await detectAvailability(ctx)
    }
    /** true mientras quede margen para bloquear por una herramienta no confirmada. */
    const spendUnknownBlock = (sid: string, tool: "codegraph" | "engram"): boolean => {
      const key = `${sid}:${tool}`
      const used = unknownBlocks.get(key) ?? 0
      if (used >= UNKNOWN_BLOCK_LIMIT) {
        discoveryAudit(sid, `${tool}_degraded`, `sin confirmar disponibilidad tras ${used} bloqueos; se deja pasar`)
        return false
      }
      unknownBlocks.set(key, used + 1)
      return true
    }
    const codegraphPresent = (): boolean =>
      availability.codegraph === "available" || (availability.codegraph === "unknown" && isCodegraphAvailable(directory))
    // Sesiones cuyo agente (p.ej. `explore`) no tiene permiso para CodeGraph: exigirle
    // discovery lo dejaba sin poder leer código.
    const sessionsWithoutCodegraph = new Set<string>()
    const CODE_READ_TOOLS = new Set(["read", "grep", "glob", "read_mcp_resource", "shell"])
    const agentDeniesExplore = async (agentID: string): Promise<boolean> => {
      try {
        const info: any = await (ctx as any).agent.get({ agentID })
        return deniesAction((info?.data ?? info)?.permissions, "codegraph_codegraph_explore")
      } catch {
        return false
      }
    }
    const codegraphMayBlock = (sid: string): boolean =>
      !sessionsWithoutCodegraph.has(sid) &&
      (availability.codegraph === "available" || codegraphMode() === "strict" || spendUnknownBlock(sid, "codegraph"))
    // controller-bundle-freshness-gate: hint de skew una sola vez por sesión.
    const bundleSkewWarned = new Set<string>()
    // Fingerprint vivo capturado por sesión ("": el proceso cargado no lo expone = bundle viejo).
    const loadedFingerprintBySession = new Map<string, string>()
    // Un subagente escribe sobre el state de la sesión raíz: es la que llama complete_task.
    const stateOwnerBySession = new Map<string, string>()
    const resolveStateOwner = async (sessionId: string): Promise<string> => {
      let owner = sessionId
      try {
        for (let depth = 0; depth < 5; depth++) {
          const info: any = await (ctx.session as any).get({ sessionID: owner })
          const parent = info?.parentID ?? info?.data?.parentID
          if (!parent) break
          owner = parent
        }
      } catch {
        return sessionId
      }
      stateOwnerBySession.set(sessionId, owner)
      return owner
    }
    const discoveryAudit = (session: string, decision: string, reasoning: string): void => {
      const sid = stateOwnerBySession.get(session) ?? session
      try {
        const st = readState(directory, sid)
        if (!st) return
        const audit: any[] = Array.isArray(st.audit) ? st.audit : []
        st.audit = [...audit, { id: `aud-${Date.now()}-${audit.length}`, ts: Date.now(), phase: "WARN", decision, reasoning: String(reasoning).slice(0, 300) }].slice(-200)
        persistState(directory, st, ["audit"], sid)
      } catch {}
    }
    // ─── Heartbeat ping — evita sensación de trancado en tareas largas ──
    let pingInterval: ReturnType<typeof setInterval> | null = null

    const patterns = (() => {
      const raw = process.env.OSTACKY_SENSITIVE_PATTERNS
      if (!raw) return SENSITIVE_DEFAULT
      return raw.split(",").map((s: string) => s.trim()).filter(Boolean)
    })()

    let lastCheck: { revision: number; result: string } | null = null
    let checkCount = 0

    // Heartbeat ping por sesión — evita sensación de trancado en tareas largas.
    // Con slots se evalúa cada sesión con slot asignado; sin slots (legacy) el state único (sid null).
    // (V2: sin canal TUI en ctx; se loguea al server log y se persiste lastPingTs por sesión)
    const lastPingBySession = new Map<string, number>()
    const pingCandidateSessions = (): Array<string | null> => {
      if (process.env.OSTACKY_SESSION_SLOTS === "off") return [null]
      try {
        return Object.values(readIndex(dirname(getStatePath(directory))).slots)
          .map((r: any) => r?.sessionId)
          .filter((x: unknown): x is string => typeof x === "string" && !!x)
      } catch {
        return []
      }
    }
    if (!pingInterval) {
      pingInterval = setInterval(() => {
        const now = Date.now()
        for (const sid of pingCandidateSessions()) {
          try {
            const s = readState(directory, sid)
            if (!s || !["EXECUTING_INLINE", "EXECUTING_SUBAGENTS", "SYNC"].includes(s.state)) continue
            const lastHeartbeat = s.lastHeartbeat || s.ts || now
            const idle = now - lastHeartbeat
            if (idle < IDLE_THRESHOLD_MS) continue
            const key = sid ?? "__legacy__"
            if (now - (lastPingBySession.get(key) ?? 0) < PING_INTERVAL_MS) continue
            lastPingBySession.set(key, now)
            const completed = Object.values(s.tasks || {}).filter((t: any) => t.status === "COMPLETED").length
            const total = s.expectedTaskCount ?? s.expectedTasks?.length ?? "?"
            const pending = Array.isArray(s.expectedTasks) ? s.expectedTasks.filter((id: string) => !s.tasks?.[id] || s.tasks[id].status !== "COMPLETED").length : "?"
            const msg = `[ostacky] Sigo trabajando — ${s.state} • ${completed}/${total} (${pending} pendientes) • hace ${Math.round(idle / 1000)}s sin output`
            try { console.log(msg) } catch {}
            const st = readState(directory, sid)
            if (st) { st.lastPingTs = now; persistState(directory, st, ["lastPingTs"], sid) }
          } catch {}
        }
      }, 30_000)
      if (pingInterval && typeof (pingInterval as any).unref === 'function') (pingInterval as any).unref()
    }

    // ── Tiered: suffix hint on user message (cache-friendly, no system replace) ──
    await ctx.session.hook("context", async (event) => {
      await refreshAvailability()
      const notice = degradedNotice(availability)
      if (notice && (!event.agent || event.agent === "ostacky")) event.system.push({ type: "text", text: notice })
    })

    await ctx.session.hook("prompt", async (event) => {
      await refreshAvailability()
      const sessionId: string = event.sessionID ?? "default"
      const text = (event.prompt.text ?? "").trim()
      const state = readState(directory)
      // task-verification-integrity D4: registrar el texto ORIGINAL del usuario (antes de los
      // hints de abajo) para que `implementation_complete({force:true})` se apoye en evidencia
      // real y no en el audit, que lo redacta el agente. `ownedKeys` evita pisar el avance del MCP.
      // Cada prompt lleva `ts`: el MCP sólo acepta confirmaciones POSTERIORES al último
      // intento de force, así un "¿qué hace force:true?" viejo no abre el gate.
      if (text && state) {
        try {
          const prev = Array.isArray((state as any).lastUserPrompts) ? (state as any).lastUserPrompts : []
          ;(state as any).lastUserPrompts = [...prev, { text: text.slice(0, 500), ts: Date.now() }].slice(-5)
          persistState(directory, state, ["lastUserPrompts"])
        } catch {}
      }
      const currentState = state?.state ?? "DONE"
      const intent = classifyIntent(text, currentState)
      const trivial = intent === "greeting"
      trivialBySession.set(sessionId, trivial)
      sessionQuestionBySession.set(sessionId, intent === "session_question")
      // Horizonte por request: prompts NO-triviales invalidan el discovery hit —
      // la siguiente lectura de código exige un explore fresco (contrato
      // remove-discovery-cache-phantom + instrucción §1 del agente). El permiso
      // stale muere con el mismo horizonte: pertenece al request, no a la sesión.
      if (shouldInvalidateDiscoveryHit(trivial)) {
        discoveryHitByRequest.delete(sessionId)
        staleReadAllowedByRequest.delete(sessionId)
        discoveryTextByRequest.delete(sessionId)
        discoveryEmptyByRequest.delete(sessionId)
        discoveryBlockStreak.delete(sessionId)
        discoverySeqByRequest.delete(sessionId)
        engramSkipAudited.delete(sessionId)
        engramContextByRequest.delete(sessionId)
        engramSearchByRequest.delete(sessionId)
        unknownBlocks.delete(`${sessionId}:codegraph`)
        unknownBlocks.delete(`${sessionId}:engram`)
      }
      if (trivial) {
        // Preserve system FULL cacheable, add suffix hint to user prompt text
        const hint = "\n\n[PLUGIN HINT: Saludo trivial — responde breve sin tools. No hagas Discovery.]"
        event.prompt.text = (event.prompt.text ?? "") + hint
      } else if (intent === "session_question") {
        // A+B+C: respuesta desde contexto y ostacky_get_state. Solo relaja discovery/Engram; los gates de estado y edición siguen intactos.
        const hint = "\n\n[PLUGIN HINT: Pregunta sobre hechos ya ejecutados en esta sesión — responde desde el contexto y ostacky_get_state, sin codegraph ni mem_search. Si el dato no está ni en contexto ni en el state, decilo y no inventes.]"
        event.prompt.text = (event.prompt.text ?? "") + hint
      }
      // Capa 1 de D4 (discovery-order): el request arranca sin mem_context. Aviso, no bloqueo.
      if (!trivial && intent !== "session_question" && availability.engram !== "missing") {
        event.prompt.text = (event.prompt.text ?? "") + "\n\n[ENGRAM: no consultado en este request; revisá decisiones previas antes de proponer cambios]"
      }
      // harden-compaction-resume: auto-inject recovery hint when pending (determinístico, no depende del modelo)
      if (!trivial && availability.controller !== "missing" && state && !["DONE", "INTERPRETATION_PENDING"].includes(state.state)) {
        try {
          const hint = recoveryHint(state, directory, sessionId)
          if (hint) event.prompt.text = (event.prompt.text ?? "") + hint
        } catch {}
      }
      // controller-bundle-freshness-gate: aviso de skew sesión vs disco, una vez por sesión.
      // Re-hash gateado por mtime (controllerBundleSha256); el plugin nunca escribe buildSha256.
      // Fuente del fingerprint CARGADO, en orden de confianza: 1) captura viva de
      // execute.after (ping/get_state del proceso real de esta sesión); 2) state del slot
      // ya bindeado (escrito por ese mismo proceso). Sin ninguna de las dos —primer prompt,
      // slot sin bindear, aún sin tool calls del controller— no hay canal confiable: el
      // archivo legado NO sirve (bindCallerSlot lo migra/renombra; lo escribe un predecesor).
      // Degrada sin hint hasta la primera captura.
      const capturedFp = loadedFingerprintBySession.get(sessionId)
      const skewState = skewEvidenceState(capturedFp, readState(directory, sessionId) ?? state)
      if (!trivial && skewState && !bundleSkewWarned.has(sessionId)) {
        try {
          const diskSha = controllerBundleSha256(resolveControllerBundlePath(directory))
          const hint = bundleSkewHint(skewState, diskSha)
          if (hint) {
            event.prompt.text = (event.prompt.text ?? "") + hint
            bundleSkewWarned.add(sessionId)
          }
        } catch {}
      }
    })

    // ── Hard gates before any tool ──
    const gate = (event: any, stateId: string): void => {
      const tool: string = event.tool as string
      const args: any = (event.input ?? {}) as any
      const sessionId: string = (event.sessionID ?? "default") as string

      // ── 0) Trivial greeting blocks for expensive tools (SKIP, not BLOCKED) ──
      const isTrivialSession = trivialBySession.get(sessionId) ?? false
      const stateForTrivial = readState(directory, stateId)
      if (isTrivialSession && stateForTrivial?.state === "DONE") {
        const blockedForTrivial = [
          "engram_mem_context", "mem_context",
          "codegraph_codegraph_explore", "codegraph_explore",
          "codegraph_codegraph_status", "codegraph_status",
        ]
        if (blockedForTrivial.some(t => tool.includes(t))) {
          throw new Error(`SKIP: trivial greeting, answer directly`)
        }
      }

      // ── 1) PENDING hard gate (0 tokens) ──
      checkCount++
      const freshState = readState(directory, stateId)
      const controllerState = availability.controller === "missing" ? null : freshState
      const pendingStates = ["ROUTE_DECISION_PENDING", "EXECUTION_DECISION_PENDING", "CLARIFICATION_PENDING"]
      // multisession-ownership-guard: el PENDING de OTRA sesión no congela esta sesión.
      const foreignPendingOwner = !!freshState && isForeignPendingOwner(freshState, stateId)
      if (controllerState && pendingStates.includes(controllerState.state) && !foreignPendingOwner) {
        // cache ALLOW per revision, BLOCKED never cached
        if (lastCheck && freshState.revision === lastCheck.revision && checkCount % 5 !== 0 && lastCheck.result === "ALLOW") {
          // reuse cached ALLOW
        } else {
          lastCheck = { revision: freshState.revision, result: pendingStates.includes(freshState.state) ? "BLOCKED" : "ALLOW" }
        }
        if (lastCheck.result === "BLOCKED") {
          const allowed = ["consume_route_decision", "consume_execution_decision", "refresh_decision", "record_clarification", "abandon", "check_file_access", "consume_file_access_decision", "record_user_confirmation"]
          // Observabilidad read-only: leer estado/auditoría para obtener decisionId no debe deadloquear
          const observable = ["get_state", "get_audit", "get_metrics", "get_handoff", "get_available_transitions", "get_tasks"]
          const isControllerTool = tool.startsWith("ostacky-controller_") || tool.startsWith("ostacky_") || allowed.some(t => tool.includes(t)) || observable.some(t => tool.includes(t))
          // Code Mode deadlock fix: `execute` es wrapper cuyo outer siempre es "execute" — inspeccionar intent interno
          const codeStr = typeof (args as any)?.code === "string" ? (args as any).code : typeof (args as any)?.input === "string" ? (args as any).input : ""
          const isPendingSafeExecute = tool === "execute" && !!codeStr && isPendingSafeScript(codeStr, [...allowed, ...observable])
          if (!isControllerTool && !isPendingSafeExecute) {
            throw new Error(`BLOCKED: call consume_* first — controller is in ${freshState.state} (en execute: llamá la tool del Controller con tools.…() directamente y sin fetch)`)
          }
        }
      } else if (freshState) {
        lastCheck = nextPendingGateCache(freshState.revision, foreignPendingOwner)
      }

      // ── 1.6) Engram soft gate (auditable, no BLOCK) — refuerza SHALL 1 de ostacky.md ──
      // registra engram_skipped cuando no hubo mem_context en el request (capa 2 de D4)
      const isEngramRelevantTool = tool.includes("record_discovery") || (tool.includes("openspec") && (tool.includes("propose") || (typeof args?.filePath === "string" && args.filePath.includes("openspec/changes")) || (typeof args?.path === "string" && args.path.includes("openspec/changes"))))
      if (isEngramRelevantTool) {
        const hasEngramHit = engramHitBySession.get(sessionId) ?? false
        const isTrivialForEngram = (trivialBySession.get(sessionId) ?? false) || (sessionQuestionBySession.get(sessionId) ?? false)
        const stateForEngram = freshState
        const shouldAudit = !hasEngramHit && !isTrivialForEngram && stateForEngram && ["DISCOVERY", "ROUTE_DECISION_PENDING", "SPECIFICATION", "INTERPRETATION_PENDING"].includes(stateForEngram.state)
        if (shouldAudit) {
          try {
            const st = readState(directory, stateId)
            if (st) {
              st.engramBypassCount = (st.engramBypassCount || 0) + 1
              // no persist cada vez si es muy frecuente: single-writer ya persiste en after, pero acá persistimos directo para auditoría
              persistState(directory, st, ["engramBypassCount"], stateId)
            }
          } catch {}
        }
      }

      // ── 1.5) Router determinista: openspec-propose bloquea si 1+ no-downgradeable sin Alternatives ──
      const isOpenspecPropose = tool.includes("openspec") && (tool.includes("propose") || args?.filePath?.includes("openspec/changes") || args?.path?.includes("openspec/changes"))
      if (isOpenspecPropose && availability.controller !== "missing") {
        const s = readState(directory, stateId)
        if (s?.level === "1+" && s?._routerNeedsAlternatives) {
          // check if design.md has Alternatives
          try {
            const changeId = args?.changeId || s?.changeId || ""
            let designPath: string | null = null
            if (changeId) designPath = join(directory, "openspec", "changes", changeId, "design.md")
            else {
              // try to find any change dir with _routerNeedsAlternatives
              const changesDir = join(directory, "openspec", "changes")
              if (existsSync(changesDir)) {
                for (const entry of readdirSync(changesDir)) {
                  const p = join(changesDir, entry, "design.md")
                  if (existsSync(p)) { designPath = p; break }
                }
              }
            }
            if (designPath && existsSync(designPath)) {
              const design = readFileSync(designPath, "utf-8")
              if (!design.includes("## Alternatives")) {
                throw new Error(`BLOCKED: 1+ requiere brainstorming Alternatives en design.md antes de openspec-propose. Ejecuta skill(brainstorming) primero.`)
              }
            } else if (s?._routerNeedsAlternatives) {
              throw new Error(`BLOCKED: 1+ requiere brainstorming Alternatives en design.md antes de openspec-propose. Ejecuta skill(brainstorming) primero.`)
            }
          } catch (e: any) {
            if (e.message?.startsWith("BLOCKED")) throw e
          }
        }
      }

      // ── 1.7) discovery-order: Engram (capas 2 y 3 de D4). Nunca bloquea discovery ni lectura. ──
      const isEditTool = ["edit", "write", "patch", "multiedit", "apply_patch"].some((t) => tool === t || tool.startsWith(t + "_"))
      const isExploreTool = tool.includes("codegraph_explore")
      const engramRelevantNow = !(trivialBySession.get(sessionId) ?? false) && !(sessionQuestionBySession.get(sessionId) ?? false)
      // Capa 2: explore o edición sin mem_context/mem_search en el request → audit (una vez por request).
      if ((isExploreTool || isEditTool) && engramRelevantNow && !engramContextByRequest.get(sessionId) && !engramSearchByRequest.get(sessionId) && !engramSkipAudited.get(sessionId)) {
        engramSkipAudited.set(sessionId, true)
        discoveryAudit(sessionId, "engram_skipped", `${tool} sin mem_context al iniciar discovery`)
      }
      // Capa 3: edición 1+ exige mem_search exitoso cuando Engram responde.
      if (isEditTool && engramRelevantNow && availability.engram !== "missing" && shouldBlockEngramEdit({
        // El mem_search lo hace el orquestador: no se le exige otra vez al subagente.
        level: stateId === sessionId ? (controllerState as any)?.level ?? null : null,
        searchedInRequest: engramSearchByRequest.get(sessionId) === true,
        downSince: engramDownBySession.get(sessionId) ?? null,
        now: Date.now(),
        ttlMs: engramDegradedTtlMs(),
      }) && (availability.engram === "available" || spendUnknownBlock(sessionId, "engram"))) {
        discoveryAudit(sessionId, "engram_block", "edición 1+ sin mem_search exitoso en el request")
        throw new Error("BLOCKED: consultá memoria (mem_search) antes de cambiar decisiones de nivel 1+")
      }

      // ── 2) CodeGraph preventivo: Read/Grep/Glob sobre código sin Discovery hit → BLOCKED ──
      // discovery previo requerido: codegraph_explore
      const isCodeTool = tool === "read" || tool === "grep" || tool === "glob" || tool === "read_mcp_resource"
      if (isCodeTool) {
        let targetPath: string = args?.filePath || args?.path || args?.pattern || args?.include || args?.uri || ""
        if (tool === "grep" && args?.include) targetPath = args.include
        if (tool === "read_mcp_resource" && typeof args?.uri === "string") {
          const u = args.uri as string
          if (u.startsWith("file://")) targetPath = u.slice(7)
        }
        const isCodeFile = /\.(ts|js|tsx|jsx|mts|cts)$/i.test(targetPath) || targetPath.includes("src/") || targetPath.includes("assets/") || args?.pattern?.includes("*.ts")
        // harden-task-integrity 1.3: eximir reads de tasks.md del gate (no requiere CodeGraph)
        const isSpecTasksPath = targetPath.includes("openspec/changes") || targetPath.includes("openspec/specs")
        // Docs y markdown nunca son código: no exigir Discovery (fix over-blocking assets/docs)
        const isDocsPath = targetPath.includes("assets/docs") || targetPath.includes("/docs/") || /\.md$/i.test(targetPath) || /\.json$/i.test(targetPath)
        // Grep on *.md should not be blocked
        const isLiteralGrep = tool === "grep" && (args?.include?.endsWith(".md") || args?.include?.endsWith(".json"))
        // Refresh honesto: revalidación post-complete necesita Read fresco sin Discovery hit.
        // Vale para SPEC y DIRECT, INLINE y SUBAGENTS: si el path está trackeado en
        // tasks/fileFingerprints/lastValidated, no exigir Discovery.
        let isTaskTracked = false
        try {
          const st = freshState
          if (st && targetPath) {
            const fps = Object.keys(st.fileFingerprints || {})
            const taskFiles = Object.values(st.tasks || {}).map((t: any) => t.filePath).filter(Boolean)
            const lv: any = (st as any).lastValidated || null
            const lvByFile = lv?.byFile && typeof lv.byFile === 'object' ? lv.byFile : null
            const lvPaths: string[] = [
              ...(lvByFile ? Object.keys(lvByFile) : []),
              ...(lv?.filePath ? [lv.filePath as string] : []),
            ]
            const lvFile = lvPaths.length > 0 ? lvPaths : null
            isTaskTracked =
              fps.some((fp) => targetPath.endsWith(fp) || fp.endsWith(targetPath) || targetPath.includes(fp) || fp.includes(targetPath)) ||
              taskFiles.some((fp: string) => targetPath.endsWith(fp) || fp.endsWith(targetPath) || targetPath.includes(fp) || fp.includes(targetPath)) ||
              (lvFile ? lvFile.some((lf) => targetPath.endsWith(lf) || lf.endsWith(targetPath)) : false)
          }
        } catch {}
        // Orden cheap -> caro: el path no hace I/O; codegraph y la cache en disco solo se evalúan
        // si el path esta realmente sujeto al gate (`read`/`grep`/`glob` corren en cada turno).
        const gated = isCodeReadGated({ isCodeFile, isLiteralGrep, isSpecTasksPath, isDocsPath, isTaskTracked })
        const codegraphOk = gated
          ? isCodegraphGateActive({
              mode: codegraphMode(),
              available: codegraphPresent(),
              degradedSince: codegraphDegradedBySession.get(sessionId) ?? null,
              now: Date.now(),
              ttlMs: codegraphDegradedTtlMs(),
            })
          : false
        // Sin fallback a disco: la única evidencia válida es un codegraph_explore
        // COMPLETADO en este request (discoveryHitByRequest; el hook "prompt"
        // invalida el hit en cada prompt no-trivial). session.deleted también lo limpia.
        // codegraph-discovery-freshness: un explore stale no marca hit, pero el permiso
        // acotado deja pasar la lectura fresca de disco (mismo booleano, sin tocar firmas).
        const discoveryHit = codegraphOk
          ? discoveryHitByRequest.get(sessionId) === true || staleReadAllowedByRequest.get(sessionId) === true
          : false
        // glob/grep (discovery-order D5): el explore tiene que cubrir el directorio del patrón.
        const isDiscoverySearch = tool === "glob" || tool === "grep"
        const searchArea = isDiscoverySearch
          ? staticDirOf(typeof args?.path === "string" && args.path ? `${args.path}/` : String(args?.pattern || args?.include || ""))
          : ""
        const areaCovered = discoveryEmptyByRequest.get(sessionId) === true
          || discoveryCoversArea(discoveryTextByRequest.get(sessionId) ?? "", searchArea)
        const searchReason = isDiscoverySearch
          ? shouldBlockDiscoveryTool({ isCodeFile, isLiteralGrep, isSpecTasksPath, isDocsPath, isTaskTracked, codegraphOk, hasDiscoveryHit: discoveryHit, areaCovered })
          : null
        if (isDiscoverySearch && searchReason === null) discoveryBlockStreak.set(sessionId, 0)
        const readBlocked = !isDiscoverySearch && shouldBlockCodeRead({
          isCodeFile, isLiteralGrep, isSpecTasksPath, isDocsPath, isTaskTracked, codegraphOk, hasDiscoveryHit: discoveryHit,
        })
        if ((searchReason !== null || readBlocked) && codegraphMayBlock(sessionId)) {
          // Métrica de evasión real (misma convención que engramBypassCount:648):
          // cuántas lecturas de código saltaron el gate sin explore completado.
          try {
            const st = readState(directory, stateId)
            if (st) {
              st.codeReadBlockedCount = (st.codeReadBlockedCount || 0) + 1
              persistState(directory, st, ["codeReadBlockedCount"], stateId)
            }
          } catch {}
          if (isDiscoverySearch && searchReason !== null) {
            const loop = discoveryLoopNext(discoveryBlockStreak.get(sessionId) ?? 0, true)
            discoveryBlockStreak.set(sessionId, loop.streak)
            discoveryAudit(sessionId, searchReason === "area_mismatch" ? "discovery_area_mismatch" : "discovery_blocked", `${tool} ${searchArea || "(proyecto)"} (${searchReason})`)
            if (loop.firstAtThreshold) discoveryAudit(sessionId, "discovery_loop", `${loop.streak} bloqueos seguidos de ${tool}; pedir decisión al usuario`)
            const cause = searchReason === "area_mismatch"
              ? `el último explore no cubre el área "${searchArea}"`
              : "no hay codegraph_explore completado en este request"
            const askUser = loop.atThreshold
              ? " Ya van 3 bloqueos seguidos: preguntá al usuario una sola vez cómo proceder; el bloqueo sigue hasta un explore del área."
              : ""
            throw new Error(
              `BLOCKED: discovery previo requerido: codegraph_codegraph_explore("${searchArea || targetPath || "query"}") — ${cause}, antes de ${tool}.${askUser}`
            )
          }
          try { console.warn(`[ostacky] code_read_blocked: sin codegraph_explore completado en sesión (${targetPath || "query"})`) } catch {}
          throw new Error(
            `BLOCKED: sin discovery estructural en esta sesión — llamá codegraph_codegraph_explore("${targetPath || "query"}") antes de Read/Grep/Glob de código`
          )
        }
      }

      // ── 3) Sensitive gate (hard, even in degraded) ──
      if (tool === "shell") {
        const cmd: string = args?.command || args?.cmd || ""
        if (typeof cmd === "string" && cmd) {
          const normalized = cmd.replace(/["'`]/g, "").replace(/\\/g, "")
          const hasSensitivePattern = BASH_SENSITIVE_RE.test(normalized)
          const paths = extractPathsFromBash(cmd)
          const sensitivePaths = paths.filter((p) => isSensitive(p, patterns))
          if (hasSensitivePattern || sensitivePaths.length > 0) {
            if (sensitivePaths.length > 0) {
              for (const p of sensitivePaths) {
                const s = readState(directory, stateId)
                const candidates = [p, resolve(directory, p), join(directory, p)]
                const allowed = candidates.some((c) => s?.allowedFiles?.[c] || s?.allowedFiles?.[p])
                const baseAllowed = s?.allowedFiles?.[p] || s?.allowedFiles?.[basename(p)] || s?.allowedFiles?.[resolve(directory, p)]
                if (!allowed && !baseAllowed) {
                  const denied = s?.deniedFiles?.[p] || s?.deniedFiles?.[basename(p)]
                  if (denied) throw new Error(`BLOCKED: shell contiene acceso sensible (${p}) (previously denied) — Llamá check_file_access con reason antes.`)
                  throw new Error(`BLOCKED: shell contiene acceso sensible (${p}). Llamá check_file_access con reason antes.`)
                }
              }
            } else if (hasSensitivePattern) {
              const s = readState(directory, stateId)
              const hasAllowed = Object.keys(s?.allowedFiles || {}).some((k) => isSensitive(k, patterns))
              if (!hasAllowed) throw new Error(`BLOCKED: shell contiene acceso sensible (.env). Llamá check_file_access con reason antes.`)
            }
          }
        }
      }

      // ── 3.2) CodeGraph gate para shell: leer código sin discovery → BLOCKED ──
      // El gate de código (arriba) sólo mira read/grep/glob; `cat src/x.ts` revela
      // lo mismo y no costaba nada. Fail-open a propósito: `read` falla cerrado
      // porque es inequívoco; `shell` es ambiguo y un falso positivo rompe tests o
      // builds sin escape hatch para el usuario (change shell-code-read-gate).
      if (tool === "shell") {
        const cmdForRead: string = args?.command || args?.cmd || ""
        if (typeof cmdForRead === "string" && cmdForRead) {
          const shellTargets = shellReadTargets(cmdForRead)
          if (shellTargets.length > 0) {
            const gatedShell = shellTargets.filter((p) => !isShellPathExempt(p, directory, freshState))
            const codegraphOkShell = gatedShell.length > 0
              ? isCodegraphGateActive({
                  mode: codegraphMode(),
                  available: codegraphPresent(),
                  degradedSince: codegraphDegradedBySession.get(sessionId) ?? null,
                  now: Date.now(),
                  ttlMs: codegraphDegradedTtlMs(),
                })
              : false
            const hasDiscoveryShell = codegraphOkShell
              ? discoveryHitByRequest.get(sessionId) === true || staleReadAllowedByRequest.get(sessionId) === true
              : false
            if (gatedShell.length > 0 && codegraphOkShell && !hasDiscoveryShell && codegraphMayBlock(sessionId)) {
              throw new Error(
                `BLOCKED: sin discovery estructural en esta sesión — llamá codegraph_codegraph_explore("${gatedShell[0]}") antes de leer código por shell`
              )
            }
          }
        }
      }

      // ── 3.5) Shell file-mutation gate (harden-task-integrity: shell mutante requiere validate_edit) ──
      if (tool === "shell" && controllerState && ["EXECUTING_INLINE", "EXECUTING_SUBAGENTS"].includes(controllerState.state)) {
        const cmdForMutation: string = args?.command || args?.cmd || ""
        const isMutating = isShellMutation(cmdForMutation)
        if (isMutating) {
          const mPaths = extractPathsFromBash(cmdForMutation)
          for (const p of mPaths) {
            if (!p) continue
            const isProjectCode = p.includes("src/") || p.includes("assets/") || /\.(ts|js|tsx|jsx|mts|cts)$/i.test(p)
            if (!isProjectCode) continue
            if (!isPathInsideProject(p, directory)) continue
            const abs = resolve(directory, p)
            const exists = existsSync(abs)
            const isNewFile = !exists && !freshState.fileFingerprints?.[p] && !Object.values(freshState.tasks || {}).some((t: any) => t.filePath === p)
            if (isNewFile) continue
            const lv: any = (freshState as any).lastValidated
            const lvOk =
              lv && ((lv.byFile && typeof lv.byFile === 'object' && lv.byFile[p]) || (lv as any).filePath === p)
            if (!lvOk) {
              throw new Error(`BLOCKED: file mutation requires validate_edit/expectedTask for ${p} — usa validate_edit antes de shell mutante`)
            }
          }
        }
      }

      let filePath: string | undefined
      if (tool === "read" || tool === "read_mcp_resource" || tool === "grep" || tool === "glob" || tool === "edit" || tool === "write") {
        filePath = args?.filePath || args?.path || args?.pattern || args?.uri || ""
        if (tool === "grep" && args?.include) filePath = args.include
        if (tool === "edit" || tool === "write") filePath = args?.filePath || args?.path || ""
        if (tool === "read_mcp_resource" && typeof args?.uri === "string") {
          try {
            const u = args.uri as string
            if (u.startsWith("file://")) filePath = u.slice(7)
            else if (u.includes("/")) filePath = u
          } catch {}
        }
      }
      if (filePath && isSensitive(filePath, patterns)) {
        const s = readState(directory, stateId)
        const allowed = s?.allowedFiles?.[filePath] || s?.allowedFiles?.[resolve(directory, filePath)] || s?.allowedFiles?.[basename(filePath)]
        if (!allowed) {
          const denied = s?.deniedFiles?.[filePath] || s?.deniedFiles?.[basename(filePath)]
          if (denied) throw new Error(`BLOCKED: File ${filePath} requires check_file_access (previously denied)`)
          throw new Error(`BLOCKED: File ${filePath} requires check_file_access`)
        }
      }
      // patch usa patchText (no filePath): se chequean los paths mencionados
      if (tool === "patch" && typeof args?.patchText === "string" && args.patchText) {
        for (const patchPath of extractPathsFromPatch(args.patchText)) {
          if (!patchPath || !isSensitive(patchPath, patterns)) continue
          const s = readState(directory, stateId)
          const allowed = s?.allowedFiles?.[patchPath] || s?.allowedFiles?.[resolve(directory, patchPath)] || s?.allowedFiles?.[basename(patchPath)]
          if (!allowed) {
            const denied = s?.deniedFiles?.[patchPath] || s?.deniedFiles?.[basename(patchPath)]
            if (denied) throw new Error(`BLOCKED: File ${patchPath} requires check_file_access (previously denied)`)
            throw new Error(`BLOCKED: File ${patchPath} requires check_file_access`)
          }
        }
      }

      // ── 4) validate_edit in-process. Los modelos GPT-5+ reciben `patch` en vez de edit/write:
      // sin registrar sus rutas, complete_task quedaba bloqueado en "validate required".
      if (tool === "patch" && typeof args?.patchText === "string") {
        const patched = extractPathsFromPatch(args.patchText)
        for (const p of patched) {
          if (!isPathInsideProject(p, directory)) throw new Error(`BLOCKED: path outside project: ${p}`)
        }
        try {
          const st = readState(directory, stateId)
          if (st && patched.length > 0) {
            const byFile: Record<string, any> = { ...((st as any).lastValidated?.byFile ?? {}) }
            for (const p of patched) {
              const fullPath = resolve(directory, p)
              const entry = { hash: fastFingerprint(fullPath), ts: Date.now(), mode: existsSync(fullPath) ? "replace" : "create" }
              byFile[p] = entry
              ;(st as any).lastValidated = { byFile, filePath: p, ...entry }
            }
            persistState(directory, st, ["lastValidated"], stateId)
          }
        } catch {}
      }

      // edit/write
      if (tool === "edit" || tool === "write") {
        const oldString: string = args?.oldString ?? ""
        const newString: string = args?.newString ?? args?.content ?? ""
        const targetPath: string = args?.filePath || args?.path || ""
        if (targetPath && typeof oldString === "string" && typeof newString === "string") {
          if (oldString === newString) {
            throw new Error(`CONFLICT: oldString === newString`)
          }
          if (!isPathInsideProject(targetPath, directory)) {
            throw new Error(`BLOCKED: path outside project: ${targetPath}`)
          }
          // If oldString is hash:<fp> handle stale check
          if (oldString.startsWith("hash:")) {
            const claimed = oldString.slice(5)
            const currentFp = fastFingerprint(resolve(directory, targetPath))
            const s = readState(directory, stateId)
            const last: any = s?.lastValidated
            const lastEntry = last?.byFile?.[targetPath] || (last?.filePath === targetPath ? last : null)
            if (claimed !== currentFp || (lastEntry && lastEntry.hash !== currentFp)) {
              // mark stale attempt
              try {
                const st = readState(directory, stateId) || { ...DEFAULT_STATE }
                st.staleContentAttempts = (st.staleContentAttempts || 0) + 1
                persistState(directory, st, ["staleContentAttempts"], stateId)
              } catch {}
              throw new Error(`CONFLICT: stale fingerprint for ${targetPath}`)
            }
          } else if (oldString.length === 0) {
            // fix-new-file-gate: modo create explícito — solo válido si el archivo no existe en disco
            try {
              const fullPath = resolve(directory, targetPath)
              if (existsSync(fullPath)) {
                throw new Error(`CONFLICT: file exists, use replace mode for ${targetPath}`)
              }
            } catch (e: any) {
              if (e.message?.startsWith("CONFLICT")) throw e
              // error de fs distinto de existencia -> seguir (write decidirá)
            }
          } else if (oldString.length > 0) {
            // Check fresh content has exactly one occurrence
            try {
              const fullPath = resolve(directory, targetPath)
              if (existsSync(fullPath)) {
                const content = readFileSync(fullPath, "utf-8")
                // count occurrences literally, not regex
                let count = 0
                let idx = 0
                while ((idx = content.indexOf(oldString, idx)) !== -1) {
                  count++
                  idx += oldString.length
                  if (count > 1) break
                }
                if (count === 0) throw new Error(`CONFLICT: oldString not found in ${targetPath}`)
                if (count > 1) throw new Error(`CONFLICT: oldString appears ${count} times in ${targetPath} (must be exactly 1)`)
              }
            } catch (e: any) {
              if (e.message?.startsWith("CONFLICT")) throw e
              // file not exists -> allow write?
            }
          }
          // Record lastValidated per-file for future hash checks (fix-new-file-gate: mapa + fallback legacy)
          try {
            const st = readState(directory, stateId)
            if (st) {
              const fp = fastFingerprint(resolve(directory, targetPath))
              const prev: any = (st as any).lastValidated
              let byFile: Record<string, any> = {}
              if (prev) {
                if (prev.byFile && typeof prev.byFile === 'object') byFile = { ...prev.byFile }
                else if (prev.filePath)
                  byFile[prev.filePath] = { hash: prev.hash ?? null, ts: prev.ts ?? 0, mode: prev.mode ?? 'replace' }
              }
              const isCreate = oldString.length === 0
              byFile[targetPath] = { hash: fp, ts: Date.now(), mode: isCreate ? 'create' : 'replace' }
              ;(st as any).lastValidated = {
                byFile,
                filePath: targetPath,
                hash: fp,
                ts: Date.now(),
                mode: isCreate ? 'create' : 'replace',
              }
              // FIX multi-sesión: persistir lastValidated. Antes se mutaba un objeto
              // local y se descartaba → complete_task leía un lastValidated viejo
              // desde disco → CONFLICT → las tareas quedaban pending y el cierre
              // (implementation_complete) se bloqueaba.
              // `["lastValidated"]` = se escribe SOLO esa clave sobre el estado
              // fresco que se re-lee bajo el lock compartido con el MCP.
              persistState(directory, st, ["lastValidated"], stateId)
            }
          } catch {}
        }
      }
    }

    await ctx.tool.hook("execute.before", (event) => {
      const sessionId: string = (event.sessionID ?? "default") as string
      const run = () => {
        const known = stateOwnerBySession.get(sessionId)
        const get = (ctx.session as any)?.get
        if (known || !get || process.env.OSTACKY_SESSION_SLOTS === "off") return gate(event, known ?? sessionId)
        return resolveStateOwner(sessionId).then((owner) => gate(event, owner))
      }
      const agentId = (event as any).agent
      if (!CODE_READ_TOOLS.has(event.tool as string) || !agentId || !(ctx as any).agent?.get) return run()
      return agentDeniesExplore(agentId).then((denied) => {
        if (denied) sessionsWithoutCodegraph.add(sessionId)
        else sessionsWithoutCodegraph.delete(sessionId)
        return run()
      })
    })

    await ctx.tool.hook("execute.after", (event) => {
      // Track discovery hit to allow subsequent Reads
      const tool: string = event.tool as string
      const sessionId: string = (event.sessionID ?? "default") as string
      const stateId = stateOwnerBySession.get(sessionId) ?? sessionId
      // (fix-codegraph-gate) Evidencia REAL de discovery: un `codegraph_explore` completado en ESTE
      // request abre el gate de lecturas de código (el hook "prompt" invalida el hit en cada
      // prompt no-trivial). Se marca aunque el resultado venga vacío, a propósito:
      // "CodeGraph no tiene este archivo en su índice" es justamente el caso donde el
      // Read TIENE que poder pasar si hubo `codegraph_explore`.
      // discovery-order: texto del explore (acotado) para comprobar el área de glob/grep (D5).
      const exploreText = marksDiscovery(tool) ? (() => { try { return JSON.stringify(event.result ?? "") ?? "" } catch { return "" } })() : ""
      // "no indexado" es fallo, no discovery (D6).
      const exploreNotIndexed = marksDiscovery(tool) && event.status === "completed" && isNotIndexedOutput(exploreText)
      // codegraph-discovery-freshness: banner de índice stale → no es snapshot fresco.
      const exploreStale = marksDiscovery(tool) && event.status === "completed" && isStaleExploreOutput(exploreText)
      if (marksDiscovery(tool)) {
        try {
          if (event.status === "completed" && !exploreNotIndexed) {
            discoveryTextByRequest.set(sessionId, ((discoveryTextByRequest.get(sessionId) ?? "") + "\n" + exploreText).slice(-200_000))
            discoveryBlockStreak.set(sessionId, 0)
            if (exploreStale) {
              // Permiso acotado de lectura fresca; sin hit ni empty, y sin tocar la
              // degradación (stale es lag transitorio, no caída del servicio).
              staleReadAllowedByRequest.set(sessionId, true)
            } else {
              staleReadAllowedByRequest.delete(sessionId)
              discoveryHitByRequest.set(sessionId, true)
              if (isEmptyExploreResult(event.result)) discoveryEmptyByRequest.set(sessionId, true)
              // Recuperación: un explore OK vuelve a activar el gate estricto.
              codegraphDegradedBySession.delete(sessionId)
            }
          }
        } catch {}
      }
      // Fallo real de CodeGraph → sesión degradada: el gate deja de exigir discovery hasta el TTL.
      if ((marksCodegraphFailure(tool, event.status) || exploreNotIndexed) && !codegraphDegradedBySession.has(sessionId)) {
        codegraphDegradedBySession.set(sessionId, Date.now())
        const reason = exploreNotIndexed ? "proyecto no indexado" : `${tool} status=${String(event.status)}`
        discoveryAudit(sessionId, "codegraph_degraded", reason)
        try {
          const st = readState(directory, stateId)
          if (st) {
            st.codegraphDegradedCount = (st.codegraphDegradedCount || 0) + 1
            persistState(directory, st, ["codegraphDegradedCount"], stateId)
          }
        } catch {}
        try { console.warn(`[ostacky] codegraph_degraded: ${reason}; lectura de código sin gate hasta TTL`) } catch {}
      }
      // Track Engram hit (mem_search / mem_context / dedup) para soft gate 1.6
      if (tool.includes("engram_mem_search") || tool.includes("engram_mem_context") || tool.includes("mem_search") || tool.includes("mem_context") || tool.includes("engram_mem_")) {
        engramHitBySession.set(sessionId, true)
      }
      // discovery-order capa 3: estado de Engram. Éxito lo levanta; fallo o timeout lo marca caído.
      if (tool.includes("mem_")) {
        if (event.status === "completed") {
          engramDownBySession.delete(sessionId)
          if (tool.includes("mem_search")) engramSearchByRequest.set(sessionId, true)
          if (tool.includes("mem_context")) engramContextByRequest.set(sessionId, true)
        } else if (marksEngramFailure(event.status) && !engramDownBySession.has(sessionId)) {
          engramDownBySession.set(sessionId, Date.now())
          discoveryAudit(sessionId, "engram_degraded", `sin memoria: ${tool} status=${String(event.status)}`)
        }
      }
      // controller-bundle-freshness-gate (F3): capturar la identidad VIVA del proceso cargado
      // desde resultados ping/get_state de esta sesión. Guardas (blind review ronda 3):
      // solo status completed, solo tools ping/get_state/execute, y la ausencia "" solo con
      // forma autoritativa (ping/get_state exitoso) — un error/blocked sin el campo no
      // infiere nada. Un hash posterior siempre corrige un "" previo.
      if (event.status === "completed" && !loadedFingerprintBySession.get(sessionId) && (tool.includes("ping") || tool.includes("get_state") || tool === "execute")) {
        try {
          const fp = fingerprintFromToolResult(event.result)
          if (fp) {
            loadedFingerprintBySession.set(sessionId, fp)
          } else if (isAuthoritativeFingerprintResult(event.result)) {
            loadedFingerprintBySession.set(sessionId, "")
          }
        } catch {}
      }
      // Secuencia de discovery por request (auditoría de orden: engram → codegraph → glob/grep → read).
      const seqKind = tool.includes("mem_") ? "engram"
        : (tool.includes("codegraph") ? "codegraph" : tool === "glob" ? "glob" : tool === "grep" ? "grep" : (tool === "read" || tool === "read_mcp_resource") ? "read" : null)
      if (seqKind) {
        const n = (discoverySeqByRequest.get(sessionId) ?? 0) + 1
        discoverySeqByRequest.set(sessionId, n)
        discoveryAudit(sessionId, "discovery_seq", `${n}:${seqKind}`)
      }
      // test-verification-execution: evidencia para tasks `test:`.
      // `status` miente con exit != 0 (ver shellEvidence): sólo se registra con exit numérico.
      // D10 respectado: NO cada shell persiste (git/ls/builds no tienen valor de evidencia y
      // cada persist cuesta lock + re-read + write + 3 renames de backup). Se persisten sólo
      // las corridas cuyo comando matchea un `test:` declarado en taskVerifications — que son
      // las ÚNICAS que complete_task / verifyIntegrity consultan via findTestEvidence.
      // Tradeoff fail-closed: si taskVerifications aún no llegó al state cuando se corre el
      // test, la evidencia no se registra → complete_task pide re-correr (razón explícita).
      try {
        const ev = shellEvidence(event as any)
        // Un shell que escribe (exit 0) también invalida evidencia de test:
        // si no, `sed -i` mutaría el código sin avanzar el timestamp.
        const mutating =
          (isMutatingTool(tool) && event.status === "completed") ||
          (!!ev && ev.exit === 0 && isShellMutation(ev.cmd))
        const declaredTests = testVerifyCommands(readState(directory, stateId))
        const normalizedCmd = ev ? normalizeTestCommand(ev.cmd) : ""
        const isTestRun =
          !!ev &&
          normalizedCmd !== "" &&
          [...declaredTests].some((d) => normalizeTestCommand(d) === normalizedCmd)
        if (ev && !isTestRun && declaredTests.size > 0) {
          for (const d of declaredTests) {
            if (ev.cmd.includes(d) || (normalizedCmd !== "" && normalizeTestCommand(d) === normalizedCmd)) {
              debugLog("test_evidence_rejected", {
                declared: d,
                normalized: normalizedCmd,
                reason: normalizedCmd === "" ? "operadores" : "no_matchea",
              })
              break
            }
          }
        }
        if (isTestRun || mutating) {
          if (mutating) {
            // codegraph-discovery-freshness (D1): el disco cambió; el hit de discovery
            // ya no describe el estado actual. Fuera de `if (s)`: la invalidación es
            // en memoria y no depende de poder leer el state.
            discoveryHitByRequest.delete(sessionId)
            staleReadAllowedByRequest.delete(sessionId)
            discoveryTextByRequest.delete(sessionId)
            discoveryEmptyByRequest.delete(sessionId)
          }
          const s = readState(directory, stateId)
          if (s) {
            const owned: string[] = []
            if (ev && isTestRun) {
              // El cmd se guarda crudo (las mutaciones lo necesitan); maskedExit sólo
              // marca que el exit registrado es el del pager, no el del test.
              const run = isMaskedExitCommand(ev.cmd) ? { ...ev, maskedExit: true } : ev
              const prev = Array.isArray((s as any).shellRuns) ? (s as any).shellRuns : []
              // verifiable-task-closeout D3: retener la última corrida por comando
              // normalizado declarado (ver retainShellRun).
              ;(s as any).shellRuns = retainShellRun(prev, run)
              owned.push("shellRuns")
            }
            if (mutating) {
              ;(s as any).lastMutationTs = Date.now()
              owned.push("lastMutationTs")
            }
            if (owned.length > 0) persistState(directory, s, owned, stateId)
          }
        }
      } catch {}
      // Heartbeat: single-writer — plugin memo, no persist cada tool (D10)
      try {
        const s = readState(directory, stateId)
        if (s) {
          const now = Date.now()
          // Single-writer: solo persiste si OSTACKY_PLUGIN_PERSIST=1 o idle>30s o state cambió
          const shouldPersist = process.env.OSTACKY_PLUGIN_PERSIST === "1" || (now - (s.lastHeartbeat || 0) > 30000)
          if (shouldPersist) {
            s.lastHeartbeat = now
            try { persistState(directory, s, ["lastHeartbeat"], stateId) } catch {}
          }
        }
      } catch {}
    })

    const emptySchema = {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    } as const

    // ── Observable tools (MCP thin replacement) ──
    // Cada tool lee el state de SU sesión (sessionID del contexto de ejecución). Sin identidad con
    // slots activos devuelve error explícito en vez de leer el state de otra sesión.
    const withSessionState = (fn: (state: any, sid: string | null) => unknown) =>
      async (_args: unknown, toolCtx?: unknown) => {
        const sid = toolSessionId(toolCtx)
        if (!sid && process.env.OSTACKY_SESSION_SLOTS !== "off") {
          return jsonContent({
            error: "identity_unavailable",
            hint: "El tool no recibió sessionID; usa el MCP ostacky-controller (identidad por _meta).",
          })
        }
        return fn(readState(directory, sid), sid)
      }
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "ostacky_get_state",
        description: "Get Ostacky controller state (plugin, no MCP needed)",
        input: emptySchema,
        execute: withSessionState((state) => jsonContent(projectStateForTool(state))),
      })
      editor.add({
        name: "ostacky_get_audit",
        description: "Get audit trail (plugin)",
        input: emptySchema,
        execute: withSessionState((state) => jsonContent({ audit: state?.audit ?? [], revision: state?.revision ?? 0 })),
      })
      editor.add({
        name: "ostacky_get_metrics",
        description: "Get controller metrics (plugin)",
        input: emptySchema,
        execute: withSessionState((state) =>
          jsonContent({
            cacheHitCount: state?.cacheHitCount ?? 0,
            discoveryCacheHitCount: state?.discoveryCacheHitCount ?? 0,
            tokenSavingEstimate: state?.tokenSavingEstimate ?? 0,
            stateCheckCount: state?.stateCheckCount ?? 0,
            codegraphBypassCount: state?.codegraphBypassCount ?? 0,
            engramBypassCount: state?.engramBypassCount ?? 0,
            revision: state?.revision ?? 0,
          })
        ),
      })
      editor.add({
        name: "ostacky_get_handoff",
        description: "Get last handoff (plugin)",
        input: emptySchema,
        execute: withSessionState((state, sid) => {
          // Fallback de compaction por sesión (mismo ancla que el writer).
          try {
            const fallback = handoffFallbackPath(dirname(getStatePath(directory)), sid)
            if (existsSync(fallback)) {
              const data = JSON.parse(readFileSync(fallback, "utf-8"))
              if (data && !state?.lastHandoff) return jsonContent(data)
            }
          } catch {}
          return jsonContent(state?.lastHandoff ?? null)
        }),
      })
      editor.add({
        name: "ostacky_get_available_transitions",
        description: "Get available transitions from current state",
        input: emptySchema,
        execute: withSessionState((state) => {
          const cur = state?.state ?? "INTERPRETATION_PENDING"
          const trans = TRANSITIONS[cur] ?? []
          return jsonContent({ currentState: cur, transitions: trans })
        }),
      })
      // Compatibility for old MCP calls that expect deprecated response
      editor.add({
        name: "ostacky_check_pending_state",
        description: "[deprecated] plugin enforces — use tool before hook",
        input: emptySchema,
        execute: async () => {
          return jsonContent({ deprecated: true, hint: "plugin enforces", allowed: true })
        },
      })
      editor.add({
        name: "ostacky_validate_edit",
        description: "[deprecated] plugin enforces validate_edit in-process",
        input: emptySchema,
        execute: async () => {
          return jsonContent({ deprecated: true, hint: "plugin enforces" })
        },
      })
    })

    const eventController = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: eventController.signal })) {
        if (event.type === "session.deleted") {
          const sid = event.data.sessionID as string
          if (sid) {
            trivialBySession.delete(sid)
            stateOwnerBySession.delete(sid)
            sessionQuestionBySession.delete(sid)
            discoveryHitByRequest.delete(sid)
            staleReadAllowedByRequest.delete(sid)
            engramHitBySession.delete(sid)
            discoveryTextByRequest.delete(sid)
            discoveryEmptyByRequest.delete(sid)
            discoveryBlockStreak.delete(sid)
            discoverySeqByRequest.delete(sid)
            engramSkipAudited.delete(sid)
            engramContextByRequest.delete(sid)
            engramSearchByRequest.delete(sid)
            engramDownBySession.delete(sid)
          }
        }
      }
    })()

    await ctx.session.hook("compaction", (event) => {
      try {
        const statePath = getStatePath(directory)
        const dir = dirname(statePath)
        try { mkdirSync(dir, { recursive: true }) } catch {}
        const fallbackPath = handoffFallbackPath(dir, event.sessionID as string | undefined)
        const contextSnippet = (() => {
          try {
            return JSON.stringify(event.messages.slice(0, 2)).slice(0, 800)
          } catch { return "" }
        })()
        // Los pendientes salen del state real, no de una lista vacía: sin esto
        // el hint de recovery nunca disparaba mid-run (checkpoint cada 3 tasks).
        const current = readState(directory, event.sessionID as string | undefined)
        const payload = compactionPayload(current, directory, event.sessionID as string | undefined, contextSnippet)
        const tmp = `${fallbackPath}.tmp.${process.pid}`
        writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8")
        renameSync(tmp, fallbackPath)
        // Pendientes también al compactador (no solo al fallback): si la compactación ocurre en mitad
        // de un run, no hay siguiente mensaje del usuario donde se inyecte el hint de recovery.
        if (payload.pendingTasks.length > 0 && Array.isArray(event.system)) {
          event.system.push({ type: "text", text: compactionResumeNote(payload.pendingTasks, current?.requestId) })
        }
        // Hook nativo de handoff: persiste el fallback cuando OpenCode compacta.
      } catch {}
    })

    return () => {
      try { if (pingInterval) clearInterval(pingInterval) } catch {}
      pingInterval = null
      eventController.abort()
    }
  },
}
