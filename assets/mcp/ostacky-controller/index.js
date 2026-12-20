#!/usr/bin/env node

/**
 * Ostacky Controller — MCP Server
 *
 * Máquina de estados persistida para Ostacky. Valida transiciones,
 * consume decisiones, autoriza side effects y persiste snapshots.
 *
 * Usage: node .opencode/mcp/ostacky-controller/index.js
 *
 * Environment:
 *   OSTACKY_STATE_PATH — Ruta al archivo de estado JSON (default: .opencode/ostacky-state.json)
 */

import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import {
    readFileSync,
    writeFileSync,
    renameSync,
    mkdirSync,
    readdirSync,
    unlinkSync,
    statSync,
    existsSync,
} from 'node:fs';
import { dirname, basename, join, resolve, relative } from 'node:path';
import { writeFile as writeFileAsync, rename as renameAsync, mkdir as mkdirAsync } from 'node:fs/promises';
import { SENSITIVE_DEFAULT, BASH_SENSITIVE_RE, isSensitive, extractPathsFromBash } from './security.js';
import { bindSession, checkBinding, recordRequestSummary, noteFileEdit, handoffFallbackPath, isHandoffFallbackFile } from './session-store.js';
import { parsePoolConfig, isActiveSlot, parseSessionListTitle } from './session-slots.js';
import { execFileSync } from 'node:child_process';
import {
    STATES,
    TRANSITIONS,
    TERMINAL_STATES,
    DEFAULT_STATE,
    MAX_TASKS,
    MAX_TASKS_DEFAULT,
    MAX_TASKS_CAP,
    MAX_SNAPSHOT_JSON_LENGTH,
    MAX_STATE_FILE_SIZE,
    DEGRADED_THRESHOLD,
    getMaxTasks,
    normalizeTestCommand,
    isMaskedExitCommand,
} from './controller-core.js';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// controller-bundle-freshness-gate: identidad del código CARGADO (sha256 del
// propio archivo, calculada una sola vez en memoria). Si el bundle en disco se
// reinstala después, este proceso conserva su hash viejo — exactamente lo que
// el plugin compara para detectar skew de sesión. Null si no se puede leer.
const BUILD_SHA256 = (() => {
    try {
        return createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
    } catch {
        return null;
    }
})();

/**
 * controller-bundle-freshness-gate: fail-fast de declaraciones. Devuelve los
 * IDs registrados sin check declarado (mismos IDs que #evaluateCloseout
 * marcaría `sin verificación declarada` al cerrar). Level 0 exento, igual que
 * la puerta de cierre. Solo lectura: nunca bloquea el registro.
 */
function undeclaredCheckTasks(level, taskIds, checks) {
    if (!level || level === '0') return [];
    const map = checks && typeof checks === 'object' ? checks : {};
    return (Array.isArray(taskIds) ? taskIds : []).filter((id) => !map[id]);
}

// --- approved-but-blocked recovery (sin timers) ---
// El PENDING que espera confirmación del usuario puede esperar indefinidamente (por diseño):
// acá NO hay timeouts ni watchdogs de idle (ver tests/controller-source.test.ts).
// Esto solo cuenta consumes fallidos cuando el usuario YA aprobó pero el consume no completa,
// y al umbral habilita recovery (refresh_decision) sin ejecutar nada por sí mismo.
const CONSUME_FAIL_THRESHOLD = 3;

// Ownership con heartbeat: un dueño sin latido por más de esto se considera
// muerto (TUI cerrada, proceso kill) y la sesión nueva puede reclamar la
// request sin pedirle takeover al usuario. 15 min cubre tools largas.
const OWNER_STALE_MS = 15 * 60 * 1000;

// --- Audit JSONL (D5) — single source: src/audit-jsonl.ts ---
function getAuditPath(projectRoot) {
    return join(projectRoot, '.opencode', 'ostacky-audit.jsonl');
}
function appendAuditJsonl(projectRoot, entry) {
    if (projectRoot === '/tmp' || projectRoot === '/') return;
    try {
        const p = join(projectRoot, '.opencode', 'ostacky-audit.jsonl');
        const dir = dirname(p);
        try {
            mkdirSync(dir, { recursive: true });
        } catch {}
        try {
            const prev = existsSync(p) ? readFileSync(p, 'utf-8') : '';
            writeFileSync(p, prev + JSON.stringify(entry) + '\n', 'utf-8');
            // Enforce OSTACKY_AUDIT_RETENTION
            try {
                const retention = (() => {
                    const raw = process.env.OSTACKY_AUDIT_RETENTION;
                    if (raw == null || raw === '') return 500;
                    const n = parseInt(raw, 10);
                    if (Number.isNaN(n) || n <= 0) return 500;
                    if (n > 2000) return 2000;
                    return n;
                })();
                const raw2 = readFileSync(p, 'utf-8');
                const entries = raw2.split('\n').filter(Boolean);
                if (entries.length > retention) {
                    const keep = entries.slice(-retention);
                    writeFileSync(p, keep.join('\n') + '\n', 'utf-8');
                }
            } catch {}
            try {
                const s = statSync(p);
                if (s.size > 500 * 1024) {
                    const raw = readFileSync(p, 'utf-8');
                    const entries = raw
                        .split('\n')
                        .filter(Boolean)
                        .map((l) => JSON.parse(l));
                    const keep = entries.slice(-500);
                    writeFileSync(p, keep.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf-8');
                }
            } catch {}
        } catch {}
    } catch {}
}
function readAuditJsonl(projectRoot, opts = {}) {
    try {
        const p = join(projectRoot, '.opencode', 'ostacky-audit.jsonl');
        if (!existsSync(p)) return [];
        const raw = readFileSync(p, 'utf-8');
        let entries = raw
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l));
        if (opts.phase) entries = entries.filter((e) => e.phase === opts.phase);
        if (opts.since) entries = entries.filter((e) => e.ts >= opts.since);
        const limit = opts.limit ?? 20;
        const offset = opts.offset ?? 0;
        const start = Math.max(0, entries.length - limit - offset);
        const end = entries.length - offset;
        return entries.slice(start, end).reverse();
    } catch {
        return [];
    }
}

// T1: non-blocking wait — replaces busy-wait spins that froze the event loop
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** Pid dueño del lock, o null si el archivo no existe / está corrupto. */
function readLockPid(pidPath) {
    try {
        const pid = parseInt(readFileSync(pidPath, 'utf8').trim(), 10);
        return Number.isNaN(pid) ? null : pid;
    } catch {
        return null;
    }
}

/**
 * Antigüedad del archivo de pid. Un lock sin timestamp recién escrito es una
 * adquisición en curso (el dueño escribe el timestamp inmediatamente después);
 * si ya pasó el grace, es basura de un crash.
 */
function lockPidAgeMs(pidPath) {
    try {
        return Date.now() - statSync(pidPath).mtimeMs;
    } catch {
        return Number.POSITIVE_INFINITY;
    }
}

/**
 * Primer ancestro de `startDir` que contiene `.opencode/`. La búsqueda no pasa
 * la raíz de git (dir con `.git`, o archivo en worktrees); sin git se limita a
 * `startDir`. Devuelve null si no encuentra ninguno.
 */
function findProjectRoot(startDir) {
    const start = resolve(startDir);
    let gitRoot = null;
    for (let d = start; ; d = dirname(d)) {
        if (existsSync(join(d, '.git'))) {
            gitRoot = d;
            break;
        }
        if (dirname(d) === d) break;
    }
    const limit = gitRoot ?? start;
    for (let d = start; ; d = dirname(d)) {
        if (existsSync(join(d, '.opencode'))) return d;
        if (d === limit) return null;
        if (dirname(d) === d) return null;
    }
}

/**
 * Raíz del proyecto, fijada una vez al cargar el módulo (ver "Decisión: workspace = raíz
 * del proyecto" en docs/superpowers/plans/2026-11-27-controller-projectroot-slots.md).
 *  1) `OSTACKY_PROJECT_ROOT` si está definido (override explícito).
 *  2) Si no, el primer ancestro de `process.cwd()` con `.opencode/`, sin pasar la raíz de git.
 * No se deriva del state file: un slot (`<root>/.opencode/sessions/pool-NN.json`) está un
 * nivel más abajo y cualquier derivación desde el state daría `<root>/.opencode`.
 * Si no hay raíz, el módulo no carga: el MCP falla al arrancar, con mensaje claro.
 */
const PROJECT_ROOT = (() => {
    if (process.env.OSTACKY_PROJECT_ROOT) return resolve(process.env.OSTACKY_PROJECT_ROOT);
    const found = findProjectRoot(process.cwd());
    if (!found) {
        throw new Error(
            `projectRoot no encontrado: ${process.cwd()} no contiene .opencode/ en ningún ancestro`
        );
    }
    return found;
})();

// `statePath` se conserva en la firma para no tocar los callers; no influye en el resultado.
function getProjectRoot(_statePath) {
    return PROJECT_ROOT;
}

/** Raíz para mensajes de error (siempre resuelta al cargar el módulo). */
function projectRootLabel(_statePath) {
    return PROJECT_ROOT;
}

function isPathInsideProject(filePath, statePath) {
    if (!filePath) return true;
    try {
        const projectRoot = getProjectRoot(statePath);
        const resolved = resolve(projectRoot, filePath);
        const rel = relative(projectRoot, resolved);
        // reject if rel starts with .. or is absolute outside
        if (rel.startsWith('..' + join('', '')) || rel === '..' || rel.startsWith('..')) return false;
        // also reject absolute paths outside project
        if (resolve(filePath) !== resolved && filePath.startsWith('/')) {
            const absRel = relative(projectRoot, resolve(filePath));
            if (absRel.startsWith('..')) return false;
        }
        return true;
    } catch {
        return false;
    }
}

export function parseTasksMd(changeId, statePath) {
    if (!changeId || typeof changeId !== 'string') return [];
    try {
        const projectRoot = getProjectRoot(statePath);
        const tasksPath = join(projectRoot, 'openspec', 'changes', changeId, 'tasks.md');
        let content = null;
        if (existsSync(tasksPath)) {
            content = readFileSync(tasksPath, 'utf-8');
        } else {
            // fallback to archive: YYYY-MM-DD-<changeId>
            try {
                const archiveDir = join(projectRoot, 'openspec', 'changes', 'archive');
                if (existsSync(archiveDir)) {
                    for (const entry of readdirSync(archiveDir)) {
                        if (entry.endsWith(`-${changeId}`) || entry === changeId) {
                            const alt = join(archiveDir, entry, 'tasks.md');
                            if (existsSync(alt)) {
                                content = readFileSync(alt, 'utf-8');
                                break;
                            }
                        }
                    }
                }
            } catch {}
            if (content === null) return [];
        }
        const re = /^- \[[ x]\]\s+([A-Za-z0-9][A-Za-z0-9\-_.\/:]*)/gm;
        const ids = [];
        let m;
        while ((m = re.exec(content)) !== null) {
            const id = m[1];
            if (isValidTaskId(id)) ids.push(id);
        }
        return ids;
    } catch {
        return [];
    }
}

export function parseTaskVerifications(changeId, statePath) {
    if (!changeId || typeof changeId !== 'string') return {};
    try {
        const projectRoot = getProjectRoot(statePath);
        const tasksPath = join(projectRoot, 'openspec', 'changes', changeId, 'tasks.md');
        let content = null;
        if (existsSync(tasksPath)) {
            content = readFileSync(tasksPath, 'utf-8');
        } else {
            try {
                const archiveDir = join(projectRoot, 'openspec', 'changes', 'archive');
                if (existsSync(archiveDir)) {
                    for (const entry of readdirSync(archiveDir)) {
                        if (entry.endsWith(`-${changeId}`) || entry === changeId) {
                            const alt = join(archiveDir, entry, 'tasks.md');
                            if (existsSync(alt)) {
                                content = readFileSync(alt, 'utf-8');
                                break;
                            }
                        }
                    }
                }
            } catch {}
            if (content === null) return {};
        }
        const verifs = {};
        const lines = content.split('\n');
        for (const line of lines) {
            const m = line.match(/^- \[[ x]\]\s+([A-Za-z0-9][A-Za-z0-9\-_.\/:]*)/);
            if (!m) continue;
            const id = m[1];
            if (!isValidTaskId(id)) continue;
            // lastIndexOf: la convención es que el marker va al FINAL de la línea. Con indexOf,
            // una task que MENCIONA el formato en su descripción ("usá — verificar: file:...") se
            // parseaba a sí misma mal: ganaba el ejemplo, no el marker real.
            const idx = line.lastIndexOf('verificar:');
            if (idx !== -1) {
                const v = line
                    .slice(idx + 'verificar:'.length)
                    .trim()
                    .slice(0, 200);
                if (v) verifs[id] = v;
            }
        }
        return verifs;
    } catch {
        return {};
    }
}

/**
 * test-verification-execution: evidencia real de una corrida de test.
 *
 * NO usa `status`: el shell tool de OpenCode reporta "completed" incluso con
 * exit != 0 (medido: `sh -c 'exit 3'` -> status "completed", metadata.exit 3).
 * El plugin registra {cmd, exit, ts} por cada corrida que matchea un test:
 * declarado; acá se compara la forma normalizada (cd/2>&1), se exige exit 0
 * y posterior a la última mutación, y se rechaza cualquier exit enmascarado
 * por un pipe a tail/head/grep.
 */
export function findTestEvidence({ runs, cmd, lastMutationTs, now = Date.now() } = {}) {
    const declared = String(cmd || '').trim();
    if (!declared) return { ok: false, reason: 'test: sin comando' };
    const expected = normalizeTestCommand(declared);
    if (!expected) return { ok: false, reason: `test: comando no verificable: "${declared}"` };
    if (!Array.isArray(runs) || runs.length === 0)
        return { ok: false, reason: `sin evidencia para "${declared}": el plugin no registró ninguna corrida de shell que matchee ese comando` };
    const matches = runs.filter((r) => r && normalizeTestCommand(r.cmd) === expected);
    if (matches.length === 0) {
        const recent = runs
            .filter((r) => r && typeof r.cmd === 'string' && r.cmd.trim())
            .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
        const similar = recent.find((r) => r.cmd.includes(declared)) || recent[0] || null;
        return {
            ok: false,
            reason: `nunca se ejecutó exactamente "${declared}"${similar ? `. La corrida más parecida fue "${similar.cmd}"` : ''}`,
        };
    }
    const last = matches.reduce((a, b) => ((Number(b.ts) || 0) >= (Number(a.ts) || 0) ? b : a));
    if (last.maskedExit === true || isMaskedExitCommand(last.cmd))
        return {
            ok: false,
            reason: `exit enmascarado: "${last.cmd}" usa un pipe a tail/head/grep; corré sin pipe o con "set -o pipefail"`,
            run: last,
        };
    if (typeof last.ts !== 'number' || typeof lastMutationTs !== 'number')
        return {
            ok: false,
            reason: `sin timestamps: no se puede probar que "${declared}" sea posterior a la última edición`,
            run: last,
        };
    if (last.ts <= lastMutationTs)
        return { ok: false, reason: `la última corrida de "${declared}" es anterior a la última edición`, run: last };
    if (last.exit !== 0)
        return { ok: false, reason: `la última corrida de "${declared}" salió con exit ${last.exit}`, run: last };
    return { ok: true, reason: `exit 0 hace ${Math.max(0, Math.round((now - last.ts) / 1000))}s`, run: last };
}

/**
 * verifiable-task-closeout: una declaración (`file:` / `codegraph:` / `test:`)
 * se evalúa con la misma evidencia local que `verifyTask`, sin persistir nada.
 * Devuelve { ok, reason } — el gate agrega el motivo a `failures`.
 */
function evaluateDeclaredCheck(verif, task, state, statePath) {
    const raw = String(verif || '').trim();
    if (!raw) return { ok: false, reason: 'sin verificación declarada' };
    let needle = raw;
    let declaredPath = null;
    if (needle.startsWith('codegraph:')) {
        needle = needle.slice('codegraph:'.length).trim();
    } else if (needle.startsWith('file:')) {
        const rest = needle.slice('file:'.length).trim();
        const parts = rest.split('contiene');
        declaredPath = (parts[0] || '').trim() || null;
        needle = (parts[1] || parts[0] || '').trim() || rest;
    } else if (needle.startsWith('test:')) {
        const cmd = needle.slice('test:'.length).trim();
        const ev = findTestEvidence({
            runs: state?.shellRuns,
            cmd,
            lastMutationTs: state?.lastMutationTs,
        });
        return { ok: ev.ok, reason: ev.reason, run: ev.run, command: cmd };
    }
    if (!needle) return { ok: false, reason: `verificación vacía: ${raw}` };
    let content = null;
    const fp = task?.filePath || declaredPath;
    if (fp) {
        try {
            const abs = fp.startsWith('/') || /^[A-Za-z]:/.test(fp) ? resolve(fp) : resolve(getProjectRoot(statePath), fp);
            if (existsSync(abs)) content = readFileSync(abs, 'utf-8');
        } catch {}
    }
    const ok = !!(content && content.includes(needle));
    return { ok, reason: ok ? 'encontrado' : `no encontrado en ${fp || 'archivo'}`, filePath: fp, needle };
}

/** Compara dos listas de IDs sin importar orden ni duplicados. */
function sameStringSet(a, b) {
    const as = Array.isArray(a) ? a : [];
    const bs = Array.isArray(b) ? b : [];
    if (as.length !== bs.length) return false;
    const setB = new Set(bs);
    const setA = new Set(as);
    if (setA.size !== setB.size) return false;
    for (const id of setA) if (!setB.has(id)) return false;
    return true;
}

/** Construye el `closeoutRun` que se fija al registrar el run. */
function buildCloseoutRun(snapshot, changeId, tasksMdIds, expectedTasks, taskVerifs, level) {
    const source =
        snapshot?.source === 'superpowers' || snapshot?.planSource === 'superpowers'
            ? 'superpowers'
            : Array.isArray(tasksMdIds) && tasksMdIds.length > 0
              ? 'tasks.md'
              : Array.isArray(expectedTasks) && expectedTasks.length > 0
                ? 'inline'
                : 'none';
    const checks = {};
    for (const [tid, v] of Object.entries(taskVerifs || {})) {
        if (typeof v === 'string' && v.trim()) checks[tid] = v.trim();
    }
    // task-correctness-review-gate: el review ciego se exige en 1+ siempre y en 0+1 solo con API.
    const effectiveLevel = level || snapshot?.level || null;
    const reviewRequired =
        snapshot?.reviewRequired === true ||
        effectiveLevel === '1+' ||
        (effectiveLevel === '0+1' && snapshot?.hasAPI === true);
    return {
        changeId: changeId || null,
        source,
        taskIds: Array.isArray(expectedTasks) ? [...expectedTasks] : [],
        checks,
        reviewRequired,
    };
}

function isValidTaskId(taskId) {
    return typeof taskId === 'string' && /^[a-zA-Z0-9-_.\/:]+$/.test(taskId);
}

/** Limpia un mapa taskId -> declaración; descarta IDs/declaraciones inválidas. */
function cleanCheckMap(input) {
    const out = {};
    if (input && typeof input === 'object') {
        for (const [tid, v] of Object.entries(input)) {
            if (isValidTaskId(tid) && typeof v === 'string' && v.trim()) out[tid] = v.trim();
        }
    }
    return out;
}

/**
 * fix-executing-inline-stuck: fusión no destructiva de declaraciones.
 * `incoming` gana por ID sobre `previous`; los IDs de `previous` ausentes en
 * `incoming` se conservan (registrar de nuevo nunca pisa checks ya fijados).
 * Si `ids` no está vacío, el resultado se limita a ese conjunto.
 */
function mergeCloseoutChecks(previous, incoming, ids) {
    const allowed = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
    const merged = {};
    for (const [tid, v] of Object.entries(cleanCheckMap(previous))) {
        if (!allowed || allowed.has(tid)) merged[tid] = v;
    }
    for (const [tid, v] of Object.entries(cleanCheckMap(incoming))) {
        if (!allowed || allowed.has(tid)) merged[tid] = v;
    }
    return merged;
}

/** IDs cuyo check cambia de valor entre `previo` y `fusionado` (para auditar el override). */
function changedCheckDeclarations(previous, merged) {
    const prev = cleanCheckMap(previous);
    const next = cleanCheckMap(merged);
    return Object.keys(next).filter((tid) => prev[tid] && prev[tid] !== next[tid]);
}

/**
 * IDs con check en `previo` que no sobreviven en `fusionado` (salieron del run
 * vigente). Omitir un ID en el mapa entrante NO descarta: lo conserva la fusión.
 * El descarte por filtro de IDs sí se audita (blind-review finding 3).
 */
function discardedCheckDeclarations(previous, merged) {
    const prev = cleanCheckMap(previous);
    const next = cleanCheckMap(merged);
    return Object.keys(prev).filter((tid) => !next[tid]);
}

function getAuditRetention() {
    const raw = process.env.OSTACKY_AUDIT_RETENTION;
    if (raw == null || raw === '') return 500;
    const n = parseInt(raw, 10);
    if (Number.isNaN(n) || n <= 0) return 500;
    if (n > 2000) return 2000;
    return n;
}

function getAuditRetentionSafe() {
    return getAuditRetention();
}

function redactSecrets(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const str = safeJsonStringify(obj);
    // redact after stringify for persistence — handled in persist
    return obj;
}

const SENSITIVE_REDACT_RE = /(apiKey|secret|token|password|api_key)/i;

// D1: source-of-truth — src/security.ts (via ./security.js) — isSensitive, SENSITIVE_DEFAULT, BASH_SENSITIVE_RE, extractPathsFromBash imported above

// TRANSITIONS imported from controller-core.js (D1 single source)

// --- O4: Pre-computed transition cache (O(1) lookup) ---
const ALLOWED_TRANSITIONS = Object.freeze(
    Object.fromEntries(
        Object.entries(TRANSITIONS).map(([state, transitions]) => [
            state,
            new Map(transitions.map((t) => [`${t.via}:${t.choice || t.mode || ''}`, t.to])),
        ])
    )
);

/**
 * Safe JSON.stringify that won't throw on circular references.
 *
 * Uses WeakSet (not Map/Set) so:
 * - Object references are tracked without preventing GC
 * - Nested non-cyclic objects are still serialized fully
 * - Symbol keys are silently dropped (JSON limitation, not a bug)
 * - Functions are dropped (JSON limitation)
 * - Returns "[Unstringifiable: ...]" on hard failures (BigInt, etc.)
 */
function safeJsonStringify(obj, pretty = false) {
    const seen = new WeakSet();
    try {
        return JSON.stringify(
            obj,
            (key, value) => {
                if (typeof value === 'object' && value !== null) {
                    if (seen.has(value)) return '[Circular]';
                    seen.add(value);
                }
                return value;
            },
            pretty ? 2 : undefined
        );
    } catch (e) {
        return `[Unstringifiable: ${e.message}]`;
    }
}

function redactForLog(data) {
    if (!data || typeof data !== 'object') return data;
    try {
        const str = safeJsonStringify(data);
        // redact sensitive keys
        if (SENSITIVE_REDACT_RE.test(str)) {
            const copy = JSON.parse(str);
            const redactRecursively = (obj) => {
                if (!obj || typeof obj !== 'object') return;
                for (const k of Object.keys(obj)) {
                    if (SENSITIVE_REDACT_RE.test(k)) obj[k] = '[REDACTED]';
                    else if (typeof obj[k] === 'object') redactRecursively(obj[k]);
                }
            };
            redactRecursively(copy);
            return copy;
        }
        return data;
    } catch {
        return data;
    }
}

function log(eventOrLevel, maybeEventOrData, maybeData) {
    let level = 'info';
    let event = eventOrLevel;
    let data = maybeEventOrData;
    if (maybeData !== undefined) {
        level = eventOrLevel;
        event = maybeEventOrData;
        data = maybeData;
    } else {
        // infer level from prefix
        if (event.startsWith('warn:')) {
            level = 'warn';
        } else if (event.startsWith('error:')) {
            level = 'error';
        } else if (event.startsWith('info:')) {
            level = 'info';
        } else if (event.startsWith('degraded_')) {
            level = 'warn';
        }
    }
    const ts = new Date().toISOString();
    const safeData = redactForLog(data);
    const payload = safeData ? ` ${safeJsonStringify(safeData)}` : '';
    console.error(`[${ts}] ${level}:${event}${payload}`);
}

/**
 * Cleans up stale .tmp.* and .lock.* files from a previous crash — C3 fix: never delete active locks of another process.
 * Also handles orphaned .ostacky-handoff-compaction.json (only if ts>24h).
 */
function cleanupTmpFiles(statePath) {
    if (!statePath) return;
    const dir = dirname(statePath);
    const name = basename(statePath);
    const staleWindow = 15000;
    const handoffTtl = 24 * 60 * 60 * 1000;
    try {
        for (const entry of readdirSync(dir)) {
            const isTmp = entry.startsWith(name + '.tmp.');
            const isLock = entry.startsWith(name + '.lock');
            const isHandoff = isHandoffFallbackFile(entry);
            const isHandoffTmp = entry.startsWith('.ostacky-handoff-compaction') && entry.includes('.json.tmp.');
            if (!isTmp && !isLock && !isHandoff && !isHandoffTmp) continue;
            // C3: don't delete active lock of another process
            if (isLock) {
                try {
                    const pidPath = join(dir, name + '.lock.pid');
                    const tsPath = join(dir, name + '.lock.timestamp');
                    // If we are checking a lock file, verify liveness
                    let lockPid = null;
                    let lockTs = null;
                    try {
                        lockPid = readFileSync(pidPath, 'utf8').trim();
                    } catch {}
                    try {
                        lockTs = parseInt(readFileSync(tsPath, 'utf8').trim(), 10);
                    } catch {}
                    if (lockPid && String(lockPid) !== String(process.pid) && isPidAlive(parseInt(lockPid, 10))) {
                        // Dueño vivo = lock activo, haya o no timestamp. Antes un
                        // lock sin timestamp se borraba igual y se robaba el lock
                        // de un proceso que estaba escribiendo.
                        continue;
                    }
                    if (lockPid && lockTs && !Number.isNaN(lockTs)) {
                        const age = Date.now() - lockTs;
                        if (age < staleWindow && String(lockPid) !== String(process.pid)) {
                            continue; // active lock of another process — skip
                        }
                    }
                } catch {}
            }
            if (isHandoff) {
                try {
                    const handoffPath = join(dir, entry);
                    const raw = readFileSync(handoffPath, 'utf8');
                    const data = JSON.parse(raw);
                    const ts = data?.ts ?? data?.timestamp ?? 0;
                    if (ts && Date.now() - ts < handoffTtl) continue; // keep recent handoff
                } catch {
                    // If unreadable, treat as stale and delete
                }
            }
            try {
                unlinkSync(join(dir, entry));
            } catch {
                /* best-effort */
            }
        }
    } catch {
        /* directory may not exist yet */
    }
}

// --- O6: Fast fingerprint (mtime + size) ---
function fastFingerprint(filePath) {
    try {
        const stat = statSync(filePath);
        return `${stat.mtimeMs}-${stat.size}`;
    } catch {
        return null;
    }
}

// Refresh honesto sin churn: resuelve a absoluto vía projectRoot para no depender de cwd.
// Usado por stale-checks, complete_task y refreshFingerprint (fix post-complete refine).
function fingerprintFor(filePath, statePath) {
    try {
        if (!filePath) return null;
        const projectRoot = getProjectRoot(statePath);
        const abs =
            filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                ? resolve(filePath)
                : resolve(projectRoot, filePath);
        return fastFingerprint(abs);
    } catch {
        return null;
    }
}

/**
 * blind-review-evidence-hardening H2: archivos cuyo fingerprint actual difiere del
 * snapshot guardado al registrar el review (o que ya no existen). Sin snapshot
 * (evidencia legacy) devuelve [] y manda la regla temporal vigente. Sin regex.
 */
function reviewSnapshotMismatches(ev, statePath) {
    const snap = ev && typeof ev === 'object' ? ev.fileFingerprints : null;
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return [];
    const out = [];
    for (const [p, fp] of Object.entries(snap)) {
        if (typeof fp !== 'string' || !fp) continue;
        if (fingerprintFor(p, statePath) !== fp) out.push(p);
    }
    return out;
}

class OstackyController {
    #statePath;
    #state;
    #loaded;
    #degraded = false;
    #consecutiveFailures = 0;
    #auditBuffer = [];
    #lockPath;
    #lockPidPath;
    #lockHeartbeatPath;
    #lockMaxAttempts = 5; // C1: 10→5 with jitter, overridable via opts for fast tests
    #lockOwner = false;
    #lockDepth = 0; // multi-sesión: reentrancy (el lock se toma una vez por tool call)
    #callerSessionId = null; // sessionId del caller (de _meta), solo en memoria
    #opencodeDir = null; // .opencode del proyecto (ancla fija del handoff, no cambia con el slot)
    #loadedSnapshot = null; // huella del estado recién leído, para detectar "dirty"
    #persistQueue = Promise.resolve(); // cola in-process: las escrituras nunca se solapan
    #persistSeq = 0; // sufijo único por escritura (tmp.<pid>.<seq>)
    #fileEditObserver = null;
    #notices = [];

    constructor(opts = {}) {
        this.#statePath = opts.statePath;
        this.#opencodeDir = opts.statePath ? dirname(opts.statePath) : null;
        this.#lockPath = opts.statePath ? opts.statePath + '.lock' : null;
        this.#lockPidPath = opts.statePath ? opts.statePath + '.lock.pid' : null;
        this.#lockHeartbeatPath = opts.statePath ? opts.statePath + '.lock.timestamp' : null;
        if (typeof opts.lockMaxAttempts === 'number' && opts.lockMaxAttempts > 0) {
            this.#lockMaxAttempts = opts.lockMaxAttempts;
        }
        if (opts.initialState) {
            this.#state = { ...structuredClone(DEFAULT_STATE), ...opts.initialState };
            this.#degraded = !!this.#state.degraded;
            this.#loaded = true;
        } else {
            this.#state = null;
            this.#loaded = false;
        }
    }

    /**
     * Returns whether the controller is in degraded mode.
     */
    get degraded() {
        return this.#degraded;
    }

    /**
     * Updates the lastHeartbeat timestamp to now.
     * Called after successful tool completion for external watchdog monitoring.
     * External watchdog contract: if Date.now() - lastHeartbeat > 30000 and watchdogEnabled === true,
     * the watchdog should restart the MCP server process.
     */
    updateHeartbeat() {
        if (this.#state) {
            this.#state.lastHeartbeat = Date.now();
        }
    }

    // ─── multi-sesión ────────────────────────────────────────────────────────
    /**
     * Re-lectura fresca desde disco. Invalida el cache #loaded y reusa la lógica
     * de #load() (migraciones + fallback de backups). Se llama al INICIO de cada
     * tool call, así dos procesos/sesiones nunca operan sobre un snapshot viejo
     * (antes: `if (this.#loaded) return` hacía que el estado quedara congelado).
     */
    reloadFresh() {
        this.#loaded = false;
        this.#load();
        this.#loadedSnapshot = this.#diffableState();
    }

    /**
     * Huella serializada del estado (para el diff de "dirty").
     * Excluye `lastHeartbeat` porque se actualiza en cada tool call y no debe
     * forzar una escritura a disco (rotaría backups sin cambios reales).
     */
    #diffableState() {
        if (!this.#state) return '';
        try {
            return safeJsonStringify({ ...this.#state, lastHeartbeat: 0 });
        } catch {
            return '';
        }
    }

    /**
     * Persiste si hubo mutaciones en memoria respecto de la última lectura/escritura.
     * Es OBLIGATORIO ahora que reloadFresh() descarta el estado en memoria al inicio
     * de cada tool call: sin esto, una mutación que no llamó a #persist (p.ej. el
     * buffer de auditoría, o los campos de ownership) se perdería al siguiente call.
     */
    async persistIfDirty() {
        if (!this.#statePath || !this.#state) return false;
        // Drenar auditoría pendiente: el buffer vive solo en memoria, así que si no
        // lo volcamos acá se perdería en el próximo reloadFresh().
        try {
            if (this.#auditBuffer.length > 0) await this.#flushAudit(false);
        } catch {}
        // controller-bundle-freshness-gate: estampar la identidad del código
        // cargado para que el plugin detecte skew sesión vs disco. Si el campo
        // ya coincide, el diff de abajo no escribe (sin rotación de backups).
        if (BUILD_SHA256 && this.#state.buildSha256 !== BUILD_SHA256) {
            this.#state.buildSha256 = BUILD_SHA256;
        }
        if (this.#diffableState() === this.#loadedSnapshot) return false;
        await this.#persist();
        this.#loadedSnapshot = this.#diffableState();
        return true;
    }

    /**
     * Apunta el controller al state file de un slot (session-state-files). Descarta el estado
     * en memoria: el próximo load lee el slot. Solo lo llama bindCallerSlot antes de cada tool call.
     */
    rebindStatePath(newPath) {
        if (newPath === this.#statePath) return;
        this.#statePath = newPath;
        this.#lockPath = newPath + '.lock';
        this.#lockPidPath = newPath + '.lock.pid';
        this.#lockHeartbeatPath = newPath + '.lock.timestamp';
        this.#state = null;
        this.#loaded = false;
        this.#loadedSnapshot = null;
    }

    get statePathValue() {
        return this.#statePath;
    }

    /** Fingerprint del bundle cargado (ver BUILD_SHA256). Lo expone ping. */
    get buildSha256() {
        return BUILD_SHA256;
    }

    /** Resumen de la request (para listar candidatas al usuario en el índice de sesiones). */
    stateSummary() {
        this.#load();
        return {
            requestId: this.#state?.requestId ?? null,
            changeId: this.#state?.changeId ?? null,
            state: this.#state?.state ?? null,
        };
    }

    async recordPoolAuditEvents(events = []) {
        this.#load();
        if (!Array.isArray(events) || events.length === 0) return 0;
        for (const event of events) {
            if (!event || typeof event.decision !== 'string' || typeof event.reasoning !== 'string') continue;
            await this.#audit(this.#state?.state || 'WARN', event.decision, event.reasoning);
        }
        await this.#flushAudit(true);
        return events.length;
    }

    /** Observador de ediciones por archivo (aviso concurrent_edit); lo fija el entry point. */
    setFileEditObserver(fn) {
        this.#fileEditObserver = typeof fn === 'function' ? fn : null;
    }

    #observeFileEdit(filePath) {
        if (!filePath || !this.#fileEditObserver) return;
        try {
            this.#fileEditObserver(filePath);
        } catch {}
    }

    /** Avisos no bloqueantes acumulados durante la llamada actual. */
    pushNotice(message) {
        this.#notices.push(message);
    }

    takeNotices() {
        const out = this.#notices;
        this.#notices = [];
        return out;
    }

    /** Registra el sessionId del caller actual (de `_meta["ai.opencode/sessionID"]`). */
    setCallerSession(sessionId) {
        this.#callerSessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
    }

    /** sessionId del caller actual, o null si el cliente no lo mandó. */
    get callerSessionId() {
        return this.#callerSessionId;
    }

    /**
     * Toma el lock de estado por toda la duración de un tool call (read-modify-write
     * serializado entre procesos/sesiones). Reentrante: #persist puede volver a
     * pedirlo dentro de la misma operación.
     */
    async beginWrite() {
        return this.#acquireLock();
    }

    /** Libera el lock tomado por beginWrite (reentrante). */
    endWrite() {
        this.#releaseLock();
    }

    /**
     * Validates that a parsed state object has the required fields and valid values.
     * Returns null if valid, or an error message if invalid.
     */
    #validateState(parsed) {
        if (typeof parsed !== 'object' || parsed === null) return 'State is not an object';
        if (typeof parsed.state !== 'string') return 'Missing or invalid "state" field';
        if (!STATES[parsed.state]) return `Unknown state: "${parsed.state}"`;
        if (typeof parsed.revision !== 'number') return 'Missing or invalid "revision" field';
        if (parsed.revision < 0) return `Invalid revision: ${parsed.revision}`;
        return null; // valid
    }

    // --- 3.4: State file locking (C1 fix: check stale BEFORE write, atomic wx, jitter, 15s stale, 1s timeout) ---
    async #acquireLock() {
        if (!this.#lockPath) return true;
        // Reentrante: el boundary del tool ya tomó el lock (beginWrite) y #persist lo
        // vuelve a pedir dentro de la MISMA operación. Sin esto, el segundo intento
        // chocaba con nuestro propio lock (EEXIST) y hacía fallar la persistencia.
        if (this.#lockDepth > 0) {
            this.#lockDepth++;
            return true;
        }
        const maxAttempts = this.#lockMaxAttempts;
        const lockTimeout = 1000;
        const staleWindow = 15000;
        const orphanGraceMs = 1000;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                // Check existing lock BEFORE overwriting — corrects mutual-exclusion bug.
                // Sin heartbeat legible el lock es huérfano (proceso muerto entre el
                // write del pid y el del timestamp) o una adquisición en curso. Antes
                // se seguía derecho al `wx`, que fallaba con EEXIST para siempre: el
                // controlador no podía persistir NINGUNA decisión y el consume se
                // perdía (el agente volvía a preguntar ruta/ejecución en loop).
                let lockAge = NaN;
                try {
                    lockAge = Date.now() - parseInt(readFileSync(this.#lockHeartbeatPath, 'utf8'), 10);
                } catch {
                    // sin timestamp
                }
                if (!Number.isNaN(lockAge) && lockAge < staleWindow) {
                    const base = Math.min(lockTimeout, 100 * Math.pow(2, attempt));
                    const jitter = Math.floor(Math.random() * 200) - 100;
                    const waitMs = Math.max(0, base + jitter);
                    if (waitMs > 0) await sleep(waitMs);
                    continue;
                }
                if (!Number.isNaN(lockAge) && lockAge >= staleWindow) {
                    // Stale: liberar SOLO si el dueño ya no existe. Un dueño vivo
                    // con heartbeat viejo puede estar en una operación larga:
                    // robarle el lock haría que su write se pierda. (`#releaseLock`
                    // no sirve acá: verifica ownership y no toca el lock ajeno, así
                    // que este camino era un no-op y el lock quedaba pegado.)
                    const ownerPid = readLockPid(this.#lockPidPath);
                    if (ownerPid === null || !isPidAlive(ownerPid)) this.#forceReleaseLock();
                } else if (Number.isNaN(lockAge)) {
                    const ownerPid = readLockPid(this.#lockPidPath);
                    // pid ausente, dueño muerto, o pid viejo sin timestamp (crash
                    // entre los dos writes) → basura: liberar. Un pid recién
                    // escrito es una adquisición en curso: esperar.
                    if (
                        ownerPid === null ||
                        !isPidAlive(ownerPid) ||
                        lockPidAgeMs(this.#lockPidPath) > orphanGraceMs
                    ) {
                        this.#forceReleaseLock();
                    }
                }
                // Atomic acquire with wx — fails if another process won the race
                try {
                    writeFileSync(this.#lockPidPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
                } catch (e) {
                    if (e && e.code === 'EEXIST') {
                        const base = Math.min(lockTimeout, 100 * Math.pow(2, attempt));
                        const jitter = Math.floor(Math.random() * 200) - 100;
                        const waitMs = Math.max(0, base + jitter);
                        if (waitMs > 0) await sleep(waitMs);
                        continue;
                    }
                    throw e;
                }
                this.#heartbeatLock();
                this.#lockOwner = true;
                this.#lockDepth = 1;
                return true;
            } catch {
                const base = Math.min(lockTimeout, 100 * Math.pow(2, attempt));
                const jitter = Math.floor(Math.random() * 200) - 100;
                const waitMs = Math.max(0, base + jitter);
                if (waitMs > 0) await sleep(waitMs);
            }
        }
        log('warn:lock_acquire_failed', { attempts: maxAttempts });
        this.#lockOwner = false;
        return false;
    }

    #releaseLock() {
        if (!this.#lockPath) return;
        // Reentrante: solo el nivel más externo libera de verdad.
        if (this.#lockDepth > 1) {
            this.#lockDepth--;
            return;
        }
        this.#lockDepth = 0;
        // D2: verify ownership before deleting — never delete another process's lock
        try {
            const ownerPid = readFileSync(this.#lockPidPath, 'utf8').trim();
            if (ownerPid !== String(process.pid)) {
                this.#lockOwner = false;
                return;
            }
        } catch {
            if (!this.#lockOwner) return;
        }
        try {
            unlinkSync(this.#lockPidPath);
        } catch {
            /* best-effort */
        }
        try {
            unlinkSync(this.#lockHeartbeatPath);
        } catch {
            /* best-effort */
        }
        this.#lockOwner = false;
    }

    /**
     * Libera un lock que NO es nuestro (huérfano o stale). `#releaseLock` se
     * niega por diseño a tocar el lock de otro proceso, así que el "force
     * release" viejo era un no-op y un lock de un proceso muerto quedaba
     * pegado para siempre (todas las escrituras fallaban con lock timeout).
     */
    #forceReleaseLock() {
        try {
            unlinkSync(this.#lockPidPath);
        } catch {
            /* best-effort */
        }
        try {
            unlinkSync(this.#lockHeartbeatPath);
        } catch {
            /* best-effort */
        }
    }

    #heartbeatLock() {
        if (!this.#lockHeartbeatPath) return;
        try {
            writeFileSync(this.#lockHeartbeatPath, String(Date.now()), 'utf8');
        } catch {
            /* best-effort */
        }
    }

    #load() {
        if (this.#loaded) return;
        if (!this.#statePath) {
            this.#state = structuredClone(DEFAULT_STATE);
            if (BUILD_SHA256) this.#state.buildSha256 = BUILD_SHA256;
            this.#loaded = true;
            return;
        }
        // Try primary state file
        try {
            const raw = readFileSync(this.#statePath, 'utf8');
            if (raw.length > MAX_STATE_FILE_SIZE) throw new Error(`State file too large: ${raw.length} bytes`);
            const parsed = JSON.parse(raw);
            const validationError = this.#validateState(parsed);
            if (validationError) throw new Error(`State validation failed: ${validationError}`);
            this.#state = { ...structuredClone(DEFAULT_STATE), ...parsed };
            // controller-bundle-freshness-gate: identidad del código cargado;
            // sobreescribe cualquier valor persistido por un proceso anterior.
            if (BUILD_SHA256) this.#state.buildSha256 = BUILD_SHA256;
            let migrated = false;
            if ((parsed.schemaVersion ?? 0) < 1) {
                if (typeof this.#state.snapshots?.codegraph === 'string') {
                    try {
                        this.#state.snapshots.codegraph = JSON.parse(this.#state.snapshots.codegraph);
                        migrated = true;
                    } catch {}
                }
                if (typeof this.#state.snapshots?.execution === 'string') {
                    try {
                        this.#state.snapshots.execution = JSON.parse(this.#state.snapshots.execution);
                        migrated = true;
                    } catch {}
                }
                if (typeof this.#state.expectedTasks === 'string') {
                    try {
                        const v = JSON.parse(this.#state.expectedTasks);
                        this.#state.expectedTasks = Array.isArray(v) ? v : v ? [String(v)] : null;
                        migrated = true;
                    } catch {}
                }
                if (Array.isArray(this.#state.audit)) {
                    for (const e of this.#state.audit) {
                        if (!e.id) {
                            e.id = `aud-${e.ts || Date.now()}-${this.#state.auditSeq++}`;
                            migrated = true;
                        }
                    }
                }
                this.#state.schemaVersion = 1;
                if (migrated) log('info:schema_migrated', { from: parsed.schemaVersion ?? 0, to: 1 });
            }
            // Migration for heartbeat fields (added in controller-resilience-improvements)
            if (this.#state.lastHeartbeat === undefined) {
                this.#state.lastHeartbeat = 0;
                migrated = true;
            }
            if (this.#state.watchdogEnabled === undefined) {
                this.#state.watchdogEnabled = true;
                migrated = true;
            }
            if (migrated)
                log('info:heartbeat_fields_migrated', {
                    lastHeartbeat: this.#state.lastHeartbeat,
                    watchdogEnabled: this.#state.watchdogEnabled,
                });
            // D9+D2: fix double-serialization and [REDACTED] pattern
            if (typeof this.#state.snapshots?.codegraph === 'string') {
                try {
                    this.#state.snapshots.codegraph = JSON.parse(this.#state.snapshots.codegraph);
                } catch {}
            }
            if (Array.isArray(this.#state.sensitivePatterns) && this.#state.sensitivePatterns.includes('[REDACTED]')) {
                this.#state.sensitivePatterns = [...SENSITIVE_DEFAULT];
                log('warn:patterns_restored', {});
            }
            if (this.#state.schemaVersion === 1) this.#state.schemaVersion = 2;
            this.#degraded = !!this.#state.degraded;
            this.#loaded = true;
            return;
        } catch (err) {
            log('warn:load_primary_failed', { error: err.message });
        }
        // Fallback: try .backup, .backup.1, .backup.2 (2.1 rotativo)
        for (const suffix of ['.backup', '.backup.1', '.backup.2']) {
            const backupPath = this.#statePath + suffix;
            try {
                const raw = readFileSync(backupPath, 'utf8');
                if (raw.length > MAX_STATE_FILE_SIZE) throw new Error(`Backup too large: ${raw.length} bytes`);
                const parsed = JSON.parse(raw);
                const validationError = this.#validateState(parsed);
                if (validationError) throw new Error(`Backup validation failed: ${validationError}`);
                this.#state = {
                    ...structuredClone(DEFAULT_STATE),
                    ...parsed,
                    error: suffix === '.backup' ? 'State restored from backup' : `State restored from ${suffix}`,
                };
                let backupMigrated = false;
                if ((parsed.schemaVersion ?? 0) < 1) {
                    if (typeof this.#state.snapshots?.codegraph === 'string') {
                        try {
                            this.#state.snapshots.codegraph = JSON.parse(this.#state.snapshots.codegraph);
                            backupMigrated = true;
                        } catch {}
                    }
                    if (typeof this.#state.snapshots?.execution === 'string') {
                        try {
                            this.#state.snapshots.execution = JSON.parse(this.#state.snapshots.execution);
                            backupMigrated = true;
                        } catch {}
                    }
                    if (Array.isArray(this.#state.audit)) {
                        for (const e of this.#state.audit) {
                            if (!e.id) {
                                e.id = `aud-${e.ts || Date.now()}-${this.#state.auditSeq++}`;
                                backupMigrated = true;
                            }
                        }
                    }
                    this.#state.schemaVersion = 1;
                }
                // Migration for heartbeat fields in backups
                if (this.#state.lastHeartbeat === undefined) {
                    this.#state.lastHeartbeat = 0;
                    backupMigrated = true;
                }
                if (this.#state.watchdogEnabled === undefined) {
                    this.#state.watchdogEnabled = true;
                    backupMigrated = true;
                }
                if (backupMigrated)
                    log('info:backup_heartbeat_fields_migrated', {
                        lastHeartbeat: this.#state.lastHeartbeat,
                        watchdogEnabled: this.#state.watchdogEnabled,
                    });
                this.#degraded = !!this.#state.degraded;
                log('warn:state_restored_from_backup', { suffix });
                this.#loaded = true;
                return;
            } catch {}
        }
        try {
            throw new Error('All backups failed');
        } catch (backupErr) {
            // No backup either — set error state instead of silent reset
            this.#state = {
                ...structuredClone(DEFAULT_STATE),
                error: `State file corrupt: ${backupErr.message}. No backup available. State reset to default.`,
            };
            this.#degraded = !!this.#state.degraded;
            log('warn:state_reset', { error: backupErr.message });
        }
        this.#loaded = true;
    }

    /**
     * Serializa las escrituras de estado DENTRO del proceso.
     * Sin esto, un flush fire-and-forget (#enterDegradedMode/#exitDegradedMode) o un
     * flush del watchdog puede interleavearse con el persist de un handler: ambos
     * escriben el MISMO `tmp.<pid>` y el segundo rename falla con ENOENT (o, peor,
     * se pierde la escritura). Ahora las escrituras se encolan: nunca se solapan.
     */
    #persist() {
        const run = () => this.#persistInner();
        const next = this.#persistQueue.then(run, run);
        this.#persistQueue = next.then(
            () => {},
            () => {}
        );
        return next;
    }

    async #persistInner() {
        if (!this.#statePath) return;
        if (BUILD_SHA256) this.#state.buildSha256 = BUILD_SHA256;

        const dir = dirname(this.#statePath);
        try {
            await mkdirAsync(dir, { recursive: true });
        } catch (err) {
            // mkdir failures also count toward degraded mode
            this.#consecutiveFailures++;
            log('error:persist_mkdir_failed', { consecutive: this.#consecutiveFailures, error: err.message });
            if (this.#consecutiveFailures >= DEGRADED_THRESHOLD && !this.#degraded) {
                this.#enterDegradedMode(`mkdir_failures: ${this.#consecutiveFailures} consecutive: ${err.message}`);
            }
            throw err;
        }

        let didAcquire = false;
        try {
            // 3.4: Acquire lock before writing
            const lockAcquired = await this.#acquireLock();
            if (!lockAcquired) {
                log('warn:persist_skipped_lock', { state: this.#state.state });
                throw new Error('Could not acquire state file lock');
            }
            didAcquire = lockAcquired;

            // 4.2: redact sensitive before serialize (do not mutate original long-term, but ensure file is redacted)
            const stateForSerialize = (() => {
                try {
                    const copy = JSON.parse(safeJsonStringify(this.#state));
                    const redactRecursively = (obj) => {
                        if (!obj || typeof obj !== 'object') return;
                        for (const k of Object.keys(obj)) {
                            if (k === 'sensitivePatterns') {
                                continue;
                            }
                            if (k === 'tokenSavingEstimate') {
                                if (typeof obj[k] === 'object') redactRecursively(obj[k]);
                                continue;
                            }
                            if (SENSITIVE_REDACT_RE.test(k)) {
                                obj[k] = '[REDACTED]';
                            } else if (typeof obj[k] === 'string' && SENSITIVE_REDACT_RE.test(obj[k])) {
                                obj[k] = obj[k]
                                    .replace(/(apiKey|secret|token|password|api_key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
                                    .replace(/sk-[a-zA-Z0-9_-]+/g, '[REDACTED]');
                                if (SENSITIVE_REDACT_RE.test(obj[k])) obj[k] = '[REDACTED]';
                            } else if (typeof obj[k] === 'object') {
                                redactRecursively(obj[k]);
                            }
                        }
                    };
                    redactRecursively(copy);
                    if (copy.snapshots) redactRecursively(copy.snapshots);
                    if (copy.audit) copy.audit.forEach(redactRecursively);
                    return copy;
                } catch {
                    return this.#state;
                }
            })();
            let serialized = safeJsonStringify(stateForSerialize, true);
            if (serialized.length > MAX_STATE_FILE_SIZE) {
                log('warn:state_oversized', { size: serialized.length });
                this.#state.stateOversizedCount = (this.#state.stateOversizedCount || 0) + 1;
                const trimmed = { ...stateForSerialize, snapshots: { codegraph: null, execution: null } };
                serialized = safeJsonStringify(trimmed, true);
                if (serialized.length > MAX_STATE_FILE_SIZE) {
                    log('error:state_too_large_even_after_trim');
                    return;
                }
                this.#state.snapshots = { codegraph: null, execution: null };
                // also reflect in file copy
                stateForSerialize.snapshots = { codegraph: null, execution: null };
                serialized = safeJsonStringify(stateForSerialize, true);
            }
            const tmp = this.#statePath + '.tmp.' + process.pid + '.' + ++this.#persistSeq;
            await writeFileAsync(tmp, serialized, 'utf8');
            await renameAsync(tmp, this.#statePath);
            // 2.1: backup rotativo 3 niveles best-effort
            try {
                try {
                    renameSync(this.#statePath + '.backup.1', this.#statePath + '.backup.2');
                } catch {}
                try {
                    renameSync(this.#statePath + '.backup', this.#statePath + '.backup.1');
                } catch {}
            } catch {}
            try {
                const backupTmp = this.#statePath + '.backup.tmp.' + process.pid;
                await writeFileAsync(backupTmp, serialized, 'utf8');
                await renameAsync(backupTmp, this.#statePath + '.backup');
            } catch {
                /* backup is best-effort */
            }
            // B1: persist success → reset failure counter + auto-exit degraded
            if (this.#consecutiveFailures > 0) {
                log('info:persist_recovered', { after: this.#consecutiveFailures });
            }
            this.#consecutiveFailures = 0;
            if (this.#degraded) this.#exitDegradedMode();
        } catch (err) {
            // B1: persist failure → increment counter, auto-degrade if threshold reached
            this.#consecutiveFailures++;
            log('error:persist_failed', { consecutive: this.#consecutiveFailures, error: err.message });
            if (this.#consecutiveFailures >= DEGRADED_THRESHOLD && !this.#degraded) {
                this.#enterDegradedMode(
                    `persistence_failures: ${this.#consecutiveFailures} consecutive persists: ${err.message}`
                );
            }
            throw err;
        } finally {
            if (didAcquire) this.#releaseLock();
        }
    }

    /**
     * Trims old completed tasks when we exceed MAX_TASKS.
     *
     * Invariant: entries in `state.tasks` are kept sorted by `completedAt` descending
     * (most recent first) as a side-effect of insertion order. We slice(0, MAX_TASKS)
     * to keep the newest MAX_TASKS entries and discard older ones.
     */

    #trimTasks() {
        if (!this.#state.tasks) return;
        const limit = getMaxTasks();
        const entries = Object.entries(this.#state.tasks);
        if (entries.length <= limit) return;
        const expectedSet = new Set(Array.isArray(this.#state.expectedTasks) ? this.#state.expectedTasks : []);
        const expectedEntries = entries.filter(([id]) => expectedSet.has(id));
        const nonExpectedEntries = entries.filter(([id]) => !expectedSet.has(id));
        const excess = entries.length - limit;
        if (nonExpectedEntries.length >= excess) {
            nonExpectedEntries.sort((a, b) => {
                const da = a[1].completedAt || '';
                const db = b[1].completedAt || '';
                return db.localeCompare(da);
            });
            const keepNonExpected = nonExpectedEntries.slice(0, nonExpectedEntries.length - excess);
            const kept = [...expectedEntries, ...keepNonExpected];
            kept.sort((a, b) => {
                const da = a[1].completedAt || '';
                const db = b[1].completedAt || '';
                return db.localeCompare(da);
            });
            this.#state.tasks = Object.fromEntries(kept.slice(0, limit));
            log('warn:tasks_trimmed', {
                before: entries.length,
                after: limit,
                preservedExpected: expectedEntries.length,
            });
            return;
        }
        const sortedExpected = [...expectedEntries].sort((a, b) => {
            const da = a[1].completedAt || '';
            const db = b[1].completedAt || '';
            return da.localeCompare(db);
        });
        const needToArchive = excess - nonExpectedEntries.length;
        if (needToArchive > 0) {
            for (let i = 0; i < Math.min(needToArchive, sortedExpected.length); i++) {
                const [taskId] = sortedExpected[i];
                log('info:task_archived_to_engram', {
                    taskId,
                    topic: `harness/archive/${this.#state.requestId || 'unknown'}-${taskId}`,
                });
            }
            sortedExpected.sort((a, b) => {
                const da = a[1].completedAt || '';
                const db = b[1].completedAt || '';
                return db.localeCompare(da);
            });
            const keepExpectedCount = expectedEntries.length - needToArchive;
            const keepExpected = sortedExpected.slice(0, keepExpectedCount);
            const kept = [...keepExpected, ...nonExpectedEntries];
            kept.sort((a, b) => {
                const da = a[1].completedAt || '';
                const db = b[1].completedAt || '';
                return db.localeCompare(da);
            });
            this.#state.tasks = Object.fromEntries(kept.slice(0, limit));
            log('warn:tasks_trimmed_with_archive', { before: entries.length, after: limit, archived: needToArchive });
            return;
        }
        log('warn:tasks_over_limit_no_trim', { before: entries.length, limit, expected: expectedEntries.length });
    }

    async #transition(to, changes = {}) {
        this.#state.revision++;
        this.#state.state = to;
        Object.assign(this.#state, changes);
        await this.#persist();
    }

    // --- O4: O(1) transition lookup via pre-computed cache ---
    #isAllowedTransition(from, via, choiceOrMode) {
        const key = `${via}:${choiceOrMode || ''}`;
        return ALLOWED_TRANSITIONS[from]?.get(key) || null;
    }

    // --- O5: Batched audit trail (C1: persistent ids + WARN force-flush) ---
    async #audit(phase, decision, reasoning) {
        let redactedReasoning = reasoning ? String(reasoning).slice(0, 300) : undefined;
        if (redactedReasoning && SENSITIVE_REDACT_RE.test(redactedReasoning)) {
            redactedReasoning = redactedReasoning.replace(SENSITIVE_REDACT_RE, '[REDACTED]');
            // also redact values after = if present
            redactedReasoning = redactedReasoning.replace(
                /(apiKey|secret|token|password|api_key)\s*[:=]\s*\S+/gi,
                '$1=[REDACTED]'
            );
        }
        const id = `aud-${Date.now()}-${this.#state.auditSeq++}`;
        this.#auditBuffer.push({
            id,
            ts: Date.now(),
            phase,
            decision,
            reasoning: redactedReasoning,
        });
        const isWarn = phase === 'WARN';
        if (this.#auditBuffer.length >= 10 || phase === 'DONE' || isWarn) {
            await this.#flushAudit(isWarn);
        }
    }

    async #flushAudit(forcePersist = false) {
        if (this.#auditBuffer.length === 0) return;
        if (!this.#state.audit) this.#state.audit = [];
        for (const e of this.#auditBuffer) {
            if (!e.id) e.id = `aud-${e.ts}-${this.#state.auditSeq++}`;
            if (e.reasoning && e.reasoning.length > 300) e.reasoning = e.reasoning.slice(0, 300);
            // 4.2: redact sensitive in audit
            if (e.reasoning && SENSITIVE_REDACT_RE.test(e.reasoning)) {
                e.reasoning = e.reasoning.replace(SENSITIVE_REDACT_RE, '[REDACTED]');
            }
            // redact any lingering snapshot data in reasoning
            if (e.reasoning && /(apiKey|secret|token|password)/i.test(e.reasoning)) {
                e.reasoning = e.reasoning.replace(/(apiKey|secret|token|password)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
            }
        }
        // D5: also append to jsonl (single source) — keep tail in state for perf
        try {
            const projectRoot = this.#statePath ? getProjectRoot(this.#statePath) : null;
            if (projectRoot) {
                for (const e of this.#auditBuffer) appendAuditJsonl(projectRoot, e);
            }
        } catch {}
        this.#state.audit.push(...this.#auditBuffer);
        const retention = getAuditRetentionSafe();
        if (this.#state.audit.length > retention) {
            this.#state.audit = this.#state.audit.slice(-retention);
        }
        // Keep only tail in state for size <5KB (full in jsonl)
        if (this.#state.audit.length > 20) {
            this.#state.auditTail = this.#state.audit.slice(-20);
            // keep full for backward compat but will be trimmed on persist if oversized
        }
        this.#auditBuffer = [];
        // O1: Skip persist for trivial Level 0, but WARN always persists (forcePersist)
        if (
            !forcePersist &&
            this.#state.level === '0' &&
            this.#state.state !== 'DONE' &&
            this.#state.state !== 'BLOCKED'
        ) {
            return;
        }
        await this.#persist();
    }

    // --- 3.5: Enriched error with available transitions ---
    #makeError(message, attemptedTransition) {
        const available = (TRANSITIONS[this.#state?.state] || []).map((t) => {
            let desc = t.via;
            if (t.choice) desc += ` (choice=${t.choice})`;
            if (t.mode) desc += ` (mode=${t.mode})`;
            return desc;
        });
        return {
            error: message,
            current_state: this.#state?.state || 'UNKNOWN',
            attempted_transition: attemptedTransition || null,
            available_transitions: available,
            suggestion: this.#suggestRecovery(this.#state?.state, attemptedTransition),
            timestamp: new Date().toISOString(),
        };
    }

    /**
     * multisession-ownership-guard: la request activa es de UNA sesión.
     * Si el caller es conocido y difiere del dueño, la mutación se rechaza
     * (consumir/cancelar/refrescar la decisión de otro invalidaba su resumen
     * y forzaba a re-presentarlo). Sin identidad (clientes legacy sin `_meta`)
     * o sin dueño, no aplica: comportamiento previo intacto.
     */
    async #foreignOwnerError(via) {
        const owner = this.#state?.ownerSessionId ?? null;
        const caller = this.#callerSessionId ?? null;
        if (!owner || !caller || owner === caller) return null;
        await this.#audit(
            'WARN',
            'cross_session_denied',
            `${via}: caller=${caller} owner=${owner} state=${this.#state?.state}`
        );
        return this.#makeError(
            `BLOCKED: la request activa pertenece a otra sesión (owner=${owner}). No consumas, refresques ni canceles su decisión; usá start_request({force:true}) para takeover explícito o esperá a que termine.`,
            via
        );
    }

    #suggestRecovery(state, transition) {
        const suggestions = {
            INTERPRETATION_PENDING: 'Call start_request or proceed_to_discovery first.',
            CLARIFICATION_PENDING: 'Answer the clarification question, then call record_clarification.',
            DISCOVERY: 'Call record_discovery with a level classification.',
            ROUTE_DECISION_PENDING: 'Call consume_route_decision with SPEC or DIRECT.',
            SPECIFICATION: 'Call spec_complete when specification is done.',
            EXECUTION_ANALYSIS: 'Call record_execution_analysis with a snapshot.',
            EXECUTION_DECISION_PENDING: 'Call consume_execution_decision with INLINE or SUBAGENT_DRIVEN.',
            EXECUTING_INLINE: 'Call implementation_complete when done.',
            EXECUTING_SUBAGENTS: 'Call implementation_complete when done.',
            BLOCKED: 'Call replan to restart, or abandon to stop.',
            SYNC: 'Call sync_complete to finish.',
            DONE: 'Session complete. Call start_request for a new session.',
            ABANDONED: 'Run abandoned (terminal). Call start_request for a new session.',
        };
        return suggestions[state] || `Unexpected state: ${state}`;
    }

    // --- approved-but-blocked: contador de consumes fallidos + hint de recovery ---
    async #noteConsumeFailure(via, reason) {
        const count = (this.#state.consumeFailedCount || 0) + 1;
        this.#state.consumeFailedCount = count;
        await this.#audit(
            'WARN',
            'consume_failed',
            `${via}: ${reason} (attempt ${count}/${CONSUME_FAIL_THRESHOLD})${count >= CONSUME_FAIL_THRESHOLD ? ' — recovery available: call refresh_decision for fresh IDs, then retry' : ''}`
        );
        // Durability: el fallo y su evidencia nunca deben perderse en un restart
        await this.#flushAudit(true);
        return count;
    }

    #consumeRecoveryHint(count) {
        if (count >= CONSUME_FAIL_THRESHOLD) {
            return 'Recovery: call refresh_decision for fresh decision IDs, then retry the consume. The user approval still stands — only the IDs are repaired.';
        }
        return undefined;
    }

    // --- 3.3: Degraded mode ---
    #enterDegradedMode(reason) {
        this.#degraded = true;
        if (this.#state) this.#state.degraded = true;
        log('degraded_mode_activated', { reason, state: this.#state?.state });
        if (this.#state && this.#statePath) {
            try {
                this.#persist().catch(() => {});
            } catch {}
        }
    }

    #exitDegradedMode() {
        if (!this.#degraded) return;
        this.#degraded = false;
        this.#consecutiveFailures = 0;
        if (this.#state) this.#state.degraded = false;
        log('degraded_mode_exited', { state: this.#state?.state });
        if (this.#state && this.#statePath) {
            try {
                this.#persist().catch(() => {});
            } catch {}
        }
    }

    // --- Core transitions ---

    async startRequest({ requestId, changeId, force = false } = {}) {
        this.#load();

        const caller = this.#callerSessionId;
        const owner = this.#state.ownerSessionId;
        const ownerHeartbeat = this.#state.ownerHeartbeat ?? 0;
        const ownerStale = !ownerHeartbeat || Date.now() - ownerHeartbeat > OWNER_STALE_MS;
        // OJO: `INTERPRETATION_PENDING` está en TERMINAL_STATES — es "terminal" para
        // decidir si se RESUME, pero NO significa que no haya trabajo. Por eso separamos:
        //  - resumeEligible: semántica ORIGINAL de start_request (no la tocamos).
        //  - foreignOwnedWork: hay una request de OTRA sesión que todavía no terminó.
        const resumeEligible = !TERMINAL_STATES.includes(this.#state.state) && !!this.#state.requestId;
        const foreignOwnedWork =
            !!this.#state.requestId &&
            this.#state.state !== STATES.DONE &&
            !!owner &&
            !!caller &&
            owner !== caller &&
            !ownerStale;

        // ── Guard de ownership (multi-sesión) ──
        // Si hay una request viva de OTRA sesión y no se fuerza, NO pisamos nada:
        // devolvemos el estado real para que el caller haga un takeover explícito
        // (force:true, auditado). Sin caller conocido (clientes que no mandan `_meta`)
        // el guard no aplica: comportamiento idéntico al anterior.
        if (foreignOwnedWork && !force) {
            await this.#audit(
                this.#state.state,
                'start_request_conflict',
                `caller=${caller} owner=${owner} requestId=${this.#state.requestId}`
            );
            return {
                conflict: true,
                state: this.#state.state,
                revision: this.#state.revision,
                requestId: this.#state.requestId,
                ownerSessionId: owner,
                callerSessionId: caller,
                message:
                    'Otra sesión posee la request activa. Reintentá con force:true para hacer takeover (queda auditado).',
            };
        }

        // Takeover automático de un dueño muerto (sin `force`): la request no se
        // pierde, solo cambia de manos. Queda auditado para poder rastrearlo.
        const staleTakeover =
            !!owner &&
            !!caller &&
            owner !== caller &&
            ownerStale &&
            this.#state.state !== STATES.DONE &&
            !!this.#state.requestId;
        if (staleTakeover) {
            await this.#audit(
                this.#state.state,
                'session_takeover_stale',
                `from=${owner} to=${caller} heartbeatAgeMs=${Date.now() - ownerHeartbeat} requestId=${this.#state.requestId}`
            );
        }

        // If not forcing and current state is active (not terminal), resume instead of reset
        if (!force && resumeEligible) {
            // Reclamamos ownership si no había dueño o si cambió (sesión única / reconexión).
            if (caller && this.#state.ownerSessionId !== caller) {
                this.#state.ownerSessionId = caller;
            }
            this.#state.ownerHeartbeat = Date.now();
            await this.#audit(
                this.#state.state,
                'start_request',
                `resumed from ${this.#state.state}, requestId=${this.#state.requestId}${caller ? `, session=${caller}` : ''}`
            );
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                requestId: this.#state.requestId,
                ownerSessionId: this.#state.ownerSessionId,
                continued: true,
            };
        }

        // Takeover EXPLÍCITO (force sobre una request viva de otra sesión) → auditado
        if (force && foreignOwnedWork) {
            await this.#audit(
                this.#state.state,
                'session_takeover',
                `from=${owner} to=${caller} requestId=${this.#state.requestId}`
            );
        }

        // Force reset or terminal state: create new session
        await this.#transition('INTERPRETATION_PENDING', {
            requestId: requestId || 'req-' + Date.now(),
            changeId: changeId || null,
            ownerSessionId: caller || null,
            ownerHeartbeat: Date.now(),
            routeDecisionId: null,
            routeChoice: null,
            executionDecisionId: null,
            executionMode: null,
            snapshots: { codegraph: null, execution: null },
            tasks: {},
            fileFingerprints: {},
            reviewEvidence: null,
            reviewHistory: [],
            closeoutRun: null,
            expectedTasks: null,
            expectedTaskCount: null,
            consumeFailedCount: 0,
            error: null,
        });
        await this.#audit(
            'INTERPRETATION_PENDING',
            'start_request',
            `requestId=${this.#state.requestId}${force ? ' (forced)' : ''}`
        );
        return {
            state: this.#state.state,
            revision: this.#state.revision,
            requestId: this.#state.requestId,
            ownerSessionId: this.#state.ownerSessionId,
            continued: false,
        };
    }

    async requestClarification({ question } = {}) {
        this.#load();
        const to = this.#isAllowedTransition(this.#state.state, 'request_clarification');
        if (!to)
            return this.#makeError(
                `Cannot request clarification from state ${this.#state.state}`,
                'request_clarification'
            );
        await this.#transition(to, { error: question ? `Clarification: ${question}` : null });
        await this.#audit('CLARIFICATION_PENDING', 'request_clarification', question || 'no question');
        return { state: this.#state.state, revision: this.#state.revision };
    }

    async recordClarification() {
        this.#load();
        const to = this.#isAllowedTransition(this.#state.state, 'record_clarification');
        if (!to)
            return this.#makeError(
                `Cannot record clarification from state ${this.#state.state}`,
                'record_clarification'
            );
        await this.#transition(to, { error: null });
        await this.#audit('DISCOVERY', 'record_clarification');
        await this.#flushAudit(true);
        return { state: this.#state.state, revision: this.#state.revision };
    }

    // --- O3: Compressed CodeGraph snapshots ---
    #compressCodegraphSnapshot(fullResult) {
        if (!fullResult || typeof fullResult !== 'object') return fullResult;
        // If it's already compressed (has our marker), return as-is
        if (fullResult._compressed) return fullResult;
        return {
            _compressed: true,
            symbols: (fullResult.symbols || []).map((s) => ({
                name: s.name,
                kind: s.kind,
                file: s.file,
            })),
            blastRadius: fullResult.blastRadius || null,
            fileCount: (fullResult.files || []).length,
            callPaths: fullResult.callPaths?.map((p) => p.map((s) => s.name || s)) || null,
            timestamp: Date.now(),
            // Intentionally NOT including: fullResult.source (too large)
        };
    }

    async recordDiscovery({ level, routeDecisionId, snapshot } = {}) {
        this.#load();
        // 4.4: validación de enums
        if (level && !['0', '0+1', '1+'].includes(level)) {
            return { error: `invalid level: ${level}`, available: ['0', '0+1', '1+'] };
        }
        const to = this.#isAllowedTransition(this.#state.state, 'record_discovery');
        if (!to) return this.#makeError(`Cannot record discovery from state ${this.#state.state}`, 'record_discovery');

        // C2/H3: validate evidence BEFORE compress — _compressed is NOT valid evidence
        const hasEvidence =
            snapshot && !snapshot._compressed && Array.isArray(snapshot.symbols) && snapshot.symbols.length > 0;
        const isTrivial = level === '0';

        // O3: Compress snapshot before persisting
        const compressedSnapshot = snapshot
            ? this.#compressCodegraphSnapshot(snapshot)
            : this.#state.snapshots.codegraph;
        const snapshotJson = compressedSnapshot ? safeJsonStringify(compressedSnapshot) : '';
        if (snapshotJson.length > MAX_SNAPSHOT_JSON_LENGTH) {
            return this.#makeError(
                `Snapshot exceeds maximum size of ${MAX_SNAPSHOT_JSON_LENGTH} bytes (compressed: ${snapshotJson.length})`,
                'record_discovery'
            );
        }

        const defaultChoice = level === '1+' ? 'SPEC' : 'DIRECT';
        // 8.1/8.2: lastProposal handling — reasoning con plan exigido
        let shownToUser = false;
        let proposalFiles = [];
        let estLines = 0;
        if (snapshot?.reasoning && typeof snapshot.reasoning === 'object') {
            if (Array.isArray(snapshot.reasoning.files) && typeof snapshot.reasoning.estLines === 'number') {
                shownToUser = true;
                proposalFiles = snapshot.reasoning.files;
                estLines = snapshot.reasoning.estLines;
            }
        } else if (snapshot?.files && snapshot?.estLines) {
            shownToUser = true;
            proposalFiles = snapshot.files;
            estLines = snapshot.estLines;
        }
        const lastProposal = {
            ts: Date.now(),
            requestId: this.#state.requestId,
            summary: `recordDiscovery level=${level} files=${proposalFiles.join(',')} estLines=${estLines}`,
            files: proposalFiles,
            estLines,
            level,
            routeChoice: defaultChoice,
            shownToUser,
        };
        // task-correctness-review-gate: hasAPI sobrevive a la compresión del snapshot
        // persistido en el state, para que el gate de review de un 0+1 con API no dependa
        // de que el snapshot de ejecución lo repita.
        const discoveryHasAPI = !!(snapshot?.hasAPI || snapshot?.reasoning?.hasAPI || snapshot?.hasExplicitContract);
        await this.#transition(to, {
            routeDecisionId: routeDecisionId || 'route-' + Date.now(),
            routeChoice: defaultChoice, // O2: persist default suggested choice
            level, // O1: persist level for conditional persistence
            hasAPI: discoveryHasAPI,
            snapshots: { ...this.#state.snapshots, codegraph: compressedSnapshot },
            lastProposal,
        });
        await this.#audit('ROUTE_DECISION_PENDING', 'record_discovery', `level=${level}, default=${defaultChoice}`);
        await this.#flushAudit(true);
        // 8.2: reasoning sin plan → WARN
        if (!shownToUser && !isTrivial) {
            const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:proposal_without_transparent_plan', { level, auditId });
            await this.#audit(
                'WARN',
                'proposal_without_transparent_plan',
                `level=${level} reasoning missing files/estLines`
            );
            this.#state.lastProposal.shownToUser = false;
            await this.#persist();
            const lastAudit = this.#state.audit?.[this.#state.audit.length - 1];
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                level,
                routeDecisionId: this.#state.routeDecisionId,
                defaultChoice,
                warning: 'proposal without transparent plan',
                auditId: lastAudit?.id || auditId,
            };
        }
        // C2: warning if no evidence and not degraded and not trivial — also count bypass
        if (!hasEvidence && !this.#degraded && !isTrivial) {
            this.#state.codegraphBypassCount = (this.#state.codegraphBypassCount || 0) + 1;
            const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:discovery_without_codegraph', { level, auditId });
            await this.#audit('WARN', 'discovery_without_codegraph', `level=${level} symbols missing`);
            await this.#persist();
            // auditId is the last pushed id
            const lastAudit = this.#state.audit?.[this.#state.audit.length - 1];
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                level,
                routeDecisionId: this.#state.routeDecisionId,
                defaultChoice,
                warning: 'discovery without codegraph evidence',
                auditId: lastAudit?.id || auditId,
            };
        }
        // Router determinista: 1+ exige Alternatives si estLines>30||fileCount>2||hasAPI, sino downgrade
        const fileCount = proposalFiles.length;
        const hasAPI = !!(snapshot?.hasAPI || snapshot?.reasoning?.hasAPI || snapshot?.hasExplicitContract);
        const estLinesVal = estLines || snapshot?.estLines || snapshot?.reasoning?.estLines || 0;
        const isOnePlus = level === '1+';
        const needsBrainstorming = isOnePlus && (estLinesVal > 30 || fileCount > 2 || hasAPI);
        const isDowngradeable = isOnePlus && estLinesVal < 30 && fileCount === 1 && !hasAPI;
        if (isOnePlus && needsBrainstorming) {
            // mark that Alternatives required — will be checked in openspec-propose gate
            this.#state._routerNeedsAlternatives = true;
            this.#state._routerDowngradeSuggested = false;
            log('info:router_brainstorming_required', { level, estLines: estLinesVal, fileCount, hasAPI });
        } else if (isDowngradeable) {
            this.#state._routerNeedsAlternatives = false;
            this.#state._routerDowngradeSuggested = true;
            log('info:router_downgrade_to_direct', { level, estLines: estLinesVal, fileCount, hasAPI });
            // override defaultChoice to DIRECT for downgradeable
            // keep stored defaultChoice as DIRECT already, but hint downgrade
        } else {
            this.#state._routerNeedsAlternatives = false;
            this.#state._routerDowngradeSuggested = false;
        }
        await this.#persist();
        // 8.6: Bypass solo para CI
        if (process.env.OSTACKY_REQUIRE_CONFIRMATION === 'false' && this.#state.state === 'ROUTE_DECISION_PENDING') {
            await this.#audit('AUTO', 'auto-confirm (CI)', `auto-consume ${defaultChoice} for CI`);
            const autoTo = this.#isAllowedTransition(this.#state.state, 'consume_route_decision', defaultChoice);
            if (autoTo) {
                await this.#transition(autoTo, { routeChoice: defaultChoice });
                await this.#audit(autoTo, 'consume_route_decision', `choice=${defaultChoice} auto-confirm (CI)`);
                return {
                    state: this.#state.state,
                    revision: this.#state.revision,
                    level,
                    routeDecisionId: this.#state.routeDecisionId,
                    defaultChoice,
                    autoConfirmed: true,
                };
            }
        }
        return {
            state: this.#state.state,
            revision: this.#state.revision,
            level,
            routeDecisionId: this.#state.routeDecisionId,
            defaultChoice,
            routerNeedsAlternatives: this.#state._routerNeedsAlternatives || false,
            routerDowngradeSuggested: this.#state._routerDowngradeSuggested || false,
        };
    }

    async proceedToRoute() {
        this.#load();
        // deprecated alias: if already ROUTE_DECISION_PENDING, return no-op deprecated
        if (this.#state.state === 'ROUTE_DECISION_PENDING') {
            await this.#audit('WARN', 'proceed_to_route', 'deprecated: already in ROUTE_DECISION_PENDING');
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                deprecated: true,
                warning: 'proceed_to_route deprecated, use record_discovery directly',
            };
        }
        const to = this.#isAllowedTransition(this.#state.state, 'proceed_to_route');
        if (!to) return this.#makeError(`Cannot proceed to route from state ${this.#state.state}`, 'proceed_to_route');
        await this.#transition(to);
        await this.#audit('ROUTE_DECISION_PENDING', 'proceed_to_route');
        return { state: this.#state.state, revision: this.#state.revision, deprecated: true };
    }

    async abandon({ reason } = {}) {
        this.#load();
        const denied = await this.#foreignOwnerError('abandon');
        if (denied) return denied;
        const to = this.#isAllowedTransition(this.#state.state, 'abandon');
        if (!to) return this.#makeError(`Cannot abandon from state ${this.#state.state}`, 'abandon');
        await this.#transition(to, { error: reason || 'Abandoned' });
        // D6: el abandono es terminal (ABANDONED), nunca DONE ni checks_passed.
        await this.#audit('ABANDONED', 'abandon', reason || 'no reason');
        // Terminal: dejar el registro visible aun cuando el buffer no llegue a 10.
        await this.#flushAudit();
        return { state: this.#state.state, revision: this.#state.revision };
    }

    async consumeRouteDecision({ decisionId, choice } = {}) {
        this.#load();
        const denied = await this.#foreignOwnerError('consume_route_decision');
        if (denied) return denied;
        if (choice && !['SPEC', 'DIRECT'].includes(choice)) {
            return { error: `invalid choice: ${choice}`, available: ['SPEC', 'DIRECT'] };
        }
        if (this.#state.state !== 'ROUTE_DECISION_PENDING') {
            return this.#makeError(
                `Cannot consume route decision from state ${this.#state.state}`,
                'consume_route_decision'
            );
        }
        if (this.#state.routeDecisionId !== decisionId) {
            const fails = await this.#noteConsumeFailure('consume_route_decision', 'Decision ID mismatch');
            const err = this.#makeError('Decision ID mismatch', 'consume_route_decision');
            const hint = this.#consumeRecoveryHint(fails);
            return hint ? { ...err, recovery: hint } : err;
        }
        const to = this.#isAllowedTransition(this.#state.state, 'consume_route_decision', choice);
        if (!to) {
            const fails = await this.#noteConsumeFailure('consume_route_decision', `choice ${choice} not allowed`);
            const err = this.#makeError(
                `Route ${choice} not allowed from ${this.#state.state}`,
                'consume_route_decision'
            );
            const hint = this.#consumeRecoveryHint(fails);
            return hint ? { ...err, recovery: hint } : err;
        }
        await this.#transition(to, { routeChoice: choice, consumeFailedCount: 0 });
        await this.#audit(to, 'consume_route_decision', `choice=${choice}`);
        await this.#flushAudit(true);
        return { state: this.#state.state, revision: this.#state.revision, routeChoice: choice };
    }

    async specComplete() {
        this.#load();
        const to = this.#isAllowedTransition(this.#state.state, 'spec_complete');
        if (!to) return this.#makeError(`Cannot complete spec from state ${this.#state.state}`, 'spec_complete');
        // D10: check spec_not_in_sync before transition
        let specNotInSync = false;
        let specHashDisk = null;
        let specHashHandoff = this.#state.lastHandoff?.specSnapshot?.specHash || null;
        try {
            if (this.#state.changeId && specHashHandoff) {
                const hasRecentAudit = [...(this.#state.audit || []), ...this.#auditBuffer].some(
                    (e) => e.phase === 'SPECIFICATION' && e.ts > (this.#state.lastHandoff?.ts || 0)
                );
                if (hasRecentAudit) specNotInSync = true;
            }
        } catch {}
        await this.#transition(to);
        if (specNotInSync) {
            const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:spec_not_in_sync', { auditId, specHashDisk, specHashHandoff });
            await this.#audit('WARN', 'spec_not_in_sync', `spec_not_in_sync ${specHashDisk} vs ${specHashHandoff}`);
            this.#state.specNotInSync = true;
            await this.#persist();
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                warning: 'spec_not_in_sync',
                auditId,
                specNotInSync: true,
            };
        }
        await this.#audit('EXECUTION_ANALYSIS', 'spec_complete');
        return { state: this.#state.state, revision: this.#state.revision };
    }

    async recordExecutionAnalysis({ executionDecisionId, snapshot } = {}) {
        this.#load();
        const to = this.#isAllowedTransition(this.#state.state, 'record_execution_analysis');
        if (!to)
            return this.#makeError(
                `Cannot record execution analysis from state ${this.#state.state}`,
                'record_execution_analysis'
            );
        if (snapshot && safeJsonStringify(snapshot).length > MAX_SNAPSHOT_JSON_LENGTH) {
            return this.#makeError(
                `Snapshot exceeds maximum size of ${MAX_SNAPSHOT_JSON_LENGTH} bytes`,
                'record_execution_analysis'
            );
        }
        // C2: strict contract — recommendation + reasons required (tiered recovery: fix-execution-analysis-validation)
        // Normalizar aliases para no bloquear snapshot válido enviado con nombre distinto
        if (snapshot && typeof snapshot === 'string') {
            try {
                snapshot = JSON.parse(snapshot);
            } catch {}
        }
        if (snapshot && !snapshot.recommendation && (snapshot.mode || snapshot.executionMode)) {
            snapshot.recommendation = snapshot.mode || snapshot.executionMode;
        }
        if (snapshot && !snapshot.reasons && snapshot.reason) {
            snapshot.reasons = Array.isArray(snapshot.reason) ? snapshot.reason : [String(snapshot.reason)];
        }
        if (snapshot && Array.isArray(snapshot.reasons) && snapshot.reasons.length === 0) {
            // vacío se considera missing para no dejar pasar snapshot inválido
            snapshot.reasons = undefined;
        }
        let _snapshotDefaulted = false;
        if (snapshot && (!snapshot.recommendation || !snapshot.reasons)) {
            const isDegradedOrEarlyExit =
                this.#degraded || (typeof snapshot.taskCount === 'number' && snapshot.taskCount <= 2);
            if (isDegradedOrEarlyExit) {
                snapshot.recommendation = snapshot.recommendation || 'INLINE';
                snapshot.reasons = snapshot.reasons || ['defaulted: snapshot incompleto en degraded/early-exit'];
                _snapshotDefaulted = true;
            } else {
                const available = (TRANSITIONS[this.#state.state] || []).map((t) => {
                    let desc = t.via;
                    if (t.choice) desc += ` (choice=${t.choice})`;
                    if (t.mode) desc += ` (mode=${t.mode})`;
                    return desc;
                });
                return {
                    error: 'Snapshot missing recommendation/reasons',
                    current_state: this.#state.state,
                    attempted_transition: 'record_execution_analysis',
                    available_transitions: available,
                    retryAllowed: true,
                    suggestion:
                        'Reintentá con {recommendation:"INLINE"|"SUBAGENT_DRIVEN", reasons:[...]} — ver skill execution-mode-evaluation',
                    timestamp: new Date().toISOString(),
                };
            }
        }
        // 1.7: exigir expectedTaskIds/taskIds/taskCount cuando taskCount>0 — con retryAllowed para no dejar en BLOCKED
        if (snapshot && typeof snapshot.taskCount === 'number' && snapshot.taskCount > 0) {
            const hasExpectedIds = Array.isArray(snapshot.expectedTaskIds) && snapshot.expectedTaskIds.length > 0;
            const hasTaskIds = Array.isArray(snapshot.taskIds) && snapshot.taskIds.length > 0;
            const hasCount = typeof snapshot.taskCount === 'number' && snapshot.taskCount > 0;
            if (!hasExpectedIds && !hasTaskIds && !hasCount) {
                const available = (TRANSITIONS[this.#state.state] || []).map((t) => {
                    let desc = t.via;
                    if (t.choice) desc += ` (choice=${t.choice})`;
                    if (t.mode) desc += ` (mode=${t.mode})`;
                    return desc;
                });
                return {
                    error: 'Snapshot missing expectedTaskIds/taskIds/taskCount when taskCount>0',
                    current_state: this.#state.state,
                    attempted_transition: 'record_execution_analysis',
                    available_transitions: available,
                    retryAllowed: true,
                    suggestion:
                        'Reintentá con {taskCount, expectedTaskIds:[...]} que matchee tasks.md — ver skill execution-mode-evaluation',
                    timestamp: new Date().toISOString(),
                };
            }
            if (!hasExpectedIds && !hasTaskIds) {
                const available = (TRANSITIONS[this.#state.state] || []).map((t) => {
                    let desc = t.via;
                    if (t.choice) desc += ` (choice=${t.choice})`;
                    if (t.mode) desc += ` (mode=${t.mode})`;
                    return desc;
                });
                return {
                    error: 'Snapshot missing expectedTaskIds or taskIds when taskCount>0',
                    current_state: this.#state.state,
                    attempted_transition: 'record_execution_analysis',
                    available_transitions: available,
                    retryAllowed: true,
                    suggestion:
                        'Reintentá con expectedTaskIds/taskIds que matchee tasks.md — ver skill execution-mode-evaluation',
                    timestamp: new Date().toISOString(),
                };
            }
        }
        // C2: capture expected tasks for gate — harden-task-integrity: tasks.md canonical
        let expectedTasks = snapshot?.expectedTaskIds || snapshot?.taskIds || null;
        let expectedTaskCount = snapshot?.taskCount ?? (Array.isArray(expectedTasks) ? expectedTasks.length : null);
        const isEarlyExitExec = snapshot?.globalRuleTriggered === 'early-exit' && (snapshot?.taskCount ?? 0) <= 2;
        // harden-task-integrity 1.1/1.2: tasks.md is source of truth
        let tasksMdIds = [];
        let taskCountMismatch = false;
        try {
            tasksMdIds = parseTasksMd(this.#state.changeId, this.#statePath);
        } catch {}
        if (tasksMdIds.length > 0) {
            const snapshotIds = Array.isArray(expectedTasks) ? expectedTasks : null;
            const snapshotSet = snapshotIds ? new Set(snapshotIds) : new Set();
            const tasksMdSet = new Set(tasksMdIds);
            const mismatch =
                !snapshotIds ||
                snapshotIds.length !== tasksMdIds.length ||
                [...snapshotSet].some((id) => !tasksMdSet.has(id)) ||
                [...tasksMdSet].some((id) => !snapshotSet.has(id));
            if (mismatch) taskCountMismatch = true;
            expectedTasks = [...tasksMdIds];
            expectedTaskCount = tasksMdIds.length;
        }
        // task-verification-integrity D1: las verificaciones viajan con el MISMO parse de
        // tasks.md que ya usa expectedTasks. Antes sólo las cargaba set_expected_tasks, una
        // tool que el prompt nunca menciona -> `— verificar:` quedaba muerto en la práctica.
        let taskVerifs = null;
        try {
            const parsedVerifs = parseTaskVerifications(this.#state.changeId, this.#statePath);
            taskVerifs = Object.keys(parsedVerifs).length ? parsedVerifs : null;
        } catch {}
        // DIRECT inline (Level 0+1 / 1+) declara checks en el snapshot: sin tasks.md no hay
        // otra fuente. Se aceptan `taskVerifications` o `checks` (mapa taskId -> declaración).
        if (!taskVerifs && snapshot && typeof snapshot === 'object') {
            const inlineChecks = snapshot.taskVerifications || snapshot.checks;
            if (inlineChecks && typeof inlineChecks === 'object') {
                const cleaned = {};
                for (const [tid, v] of Object.entries(inlineChecks)) {
                    if (isValidTaskId(tid) && typeof v === 'string' && v.trim()) cleaned[tid] = v.trim();
                }
                if (Object.keys(cleaned).length) taskVerifs = cleaned;
            }
        }
        // fix-executing-inline-stuck: re-registrar nunca pisa checks ya fijados en un
        // closeoutRun previo para los IDs vigentes (la fuente nueva gana por ID).
        const _prevChecksRecord = cleanCheckMap(this.#state.closeoutRun?.checks);
        const _checkOverridesRecord = changedCheckDeclarations(_prevChecksRecord, taskVerifs || {});
        if (Object.keys(_prevChecksRecord).length) {
            taskVerifs = mergeCloseoutChecks(_prevChecksRecord, taskVerifs, Array.isArray(expectedTasks) ? expectedTasks : []);
            if (!Object.keys(taskVerifs).length) taskVerifs = null;
        }
        const _checkDroppedRecord = discardedCheckDeclarations(_prevChecksRecord, taskVerifs || {});
        // verifiable-task-closeout: fijar la lista (IDs + declaraciones) al registrar el run.
        // task-correctness-review-gate: si el snapshot de ejecución no trae hasAPI, heredá
        // el de discovery (persistido en el state) para que reviewRequired en 0+1 no dependa
        // de que execution-mode-evaluation lo repita.
        if (snapshot && typeof snapshot === 'object' && snapshot.hasAPI === undefined && this.#state.hasAPI === true) {
            snapshot = { ...snapshot, hasAPI: true };
        }
        const closeoutRun = buildCloseoutRun(
            snapshot,
            this.#state.changeId,
            tasksMdIds,
            expectedTasks,
            taskVerifs,
            this.#state.level
        );
        // controller-bundle-freshness-gate: fail-fast — declarar acá lo que la
        // puerta de cierre recién revelaría como `sin verificación declarada`.
        const _undeclaredRecord = undeclaredCheckTasks(this.#state.level, closeoutRun.taskIds, closeoutRun.checks);
        // 8.1/8.2: lastProposal for execution — reasoning con plan
        let execShown = false;
        let execFiles = [];
        let execEst = 0;
        if (
            snapshot?.reasoning &&
            typeof snapshot.reasoning === 'object' &&
            Array.isArray(snapshot.reasoning.files) &&
            typeof snapshot.reasoning.estLines === 'number'
        ) {
            execShown = true;
            execFiles = snapshot.reasoning.files;
            execEst = snapshot.reasoning.estLines;
        } else if (snapshot?.files && snapshot?.estLines) {
            execShown = true;
            execFiles = snapshot.files;
            execEst = snapshot.estLines;
        } else if (snapshot?.sharedFiles && snapshot?.clusters) {
            // execution-mode-evaluation style: sharedFiles + clusters
            execShown = true;
            execFiles = snapshot.sharedFiles;
            execEst = snapshot.taskCount || 0;
        }
        const execLastProposal = {
            ts: Date.now(),
            requestId: this.#state.requestId,
            summary: `recordExecutionAnalysis files=${execFiles.join(',')} estLines=${execEst}`,
            files: execFiles,
            estLines: execEst,
            level: this.#state.level,
            routeChoice: this.#state.routeChoice,
            shownToUser: execShown,
        };
        await this.#transition(to, {
            executionDecisionId: executionDecisionId || 'exec-' + Date.now(),
            executionMode: null,
            snapshots: { ...this.#state.snapshots, execution: snapshot ? structuredClone(snapshot) : null },
            expectedTasks: Array.isArray(expectedTasks) ? [...expectedTasks] : null,
            expectedTaskCount: typeof expectedTaskCount === 'number' ? expectedTaskCount : null,
            taskVerifications: taskVerifs,
            closeoutRun,
            lastProposal: execLastProposal,
        });
        await this.#audit('EXECUTION_DECISION_PENDING', 'record_execution_analysis');
        await this.#flushAudit(true);
        if (_checkOverridesRecord.length) {
            await this.#audit('WARN', 'check_declaration_overridden', `declaraciones cambiadas al registrar: ${_checkOverridesRecord.join(',')}`);
            await this.#flushAudit(true);
        }
        if (_checkDroppedRecord.length) {
            await this.#audit('WARN', 'check_declaration_dropped', `checks descartados fuera del run vigente: ${_checkDroppedRecord.join(',')}`);
            await this.#flushAudit(true);
        }
        if (_undeclaredRecord.length) {
            await this.#audit('WARN', 'undeclared_checks', `tareas sin verificación declarada al registrar: ${_undeclaredRecord.join(',')}`);
            await this.#flushAudit(true);
        }
        // fix-execution-analysis-validation: degraded/early-exit defaulted snapshot → WARN
        if (_snapshotDefaulted) {
            const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:snapshot_defaulted', { auditId });
            await this.#audit(
                'WARN',
                'snapshot_defaulted',
                'snapshot missing recommendation/reasons, defaulted to INLINE'
            );
            const lastAudit = this.#state.audit?.[this.#state.audit.length - 1];
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                executionDecisionId: this.#state.executionDecisionId,
                undeclaredTasks: _undeclaredRecord,
                warning: 'snapshot missing recommendation/reasons, defaulted to INLINE',
                auditId: lastAudit?.id || auditId,
            };
        }
        // harden-task-integrity: emit WARN if tasks.md mismatch
        if (taskCountMismatch) {
            const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:task_count_mismatch', {
                auditId,
                snapshotCount: snapshot?.expectedTaskIds?.length ?? 0,
                tasksMdCount: tasksMdIds.length,
            });
            await this.#audit(
                'WARN',
                'task_count_mismatch',
                `expectedTasks from snapshot (${snapshot?.expectedTaskIds?.length ?? 0}) differs from tasks.md (${tasksMdIds.length}) - using tasks.md`
            );
        }
        // 8.2: reasoning sin plan → WARN (but allow early-exit style)
        if (!execShown && snapshot && !isEarlyExitExec) {
            // Only warn if snapshot was expected to have reasoning (taskCount>2 or not early-exit)
            const auditId2 = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:proposal_without_transparent_plan', { auditId: auditId2 });
            await this.#audit(
                'WARN',
                'proposal_without_transparent_plan',
                'execution reasoning missing files/estLines'
            );
            this.#state.lastProposal.shownToUser = false;
            await this.#persist();
        }
        // C2: warning if missing codegraphUsed+recommendation and not degraded — snapshot missing also counts
        // 1.7: early-exit with taskCount<=2 is valid without codegraphUsed, do not warn
        const hasEvidence =
            (snapshot &&
                Array.isArray(snapshot.codegraphUsed) &&
                snapshot.codegraphUsed.length > 0 &&
                snapshot.recommendation != null);
        if (!hasEvidence && !this.#degraded && !isEarlyExitExec) {
            this.#state.codegraphBypassCount = (this.#state.codegraphBypassCount || 0) + 1;
            const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
            log('warn:execution_without_codegraph', { auditId });
            await this.#audit('WARN', 'execution_without_codegraph', 'codegraphUsed/recommendation missing');
            const lastAudit = this.#state.audit?.[this.#state.audit.length - 1];
            return {
                state: this.#state.state,
                revision: this.#state.revision,
                executionDecisionId: this.#state.executionDecisionId,
                undeclaredTasks: _undeclaredRecord,
                warning: 'execution analysis without execution-mode-evaluation',
                auditId: lastAudit?.id || auditId,
            };
        }
        // 8.6: Bypass solo para CI
        if (
            process.env.OSTACKY_REQUIRE_CONFIRMATION === 'false' &&
            this.#state.state === 'EXECUTION_DECISION_PENDING'
        ) {
            await this.#audit('AUTO', 'auto-confirm (CI)', `auto-consume for CI`);
            const defaultMode =
                snapshot?.recommendation && ['INLINE', 'SUBAGENT_DRIVEN'].includes(snapshot.recommendation)
                    ? snapshot.recommendation
                    : 'INLINE';
            const autoTo = this.#isAllowedTransition(this.#state.state, 'consume_execution_decision', defaultMode);
            if (autoTo) {
                await this.#transition(autoTo, { executionMode: defaultMode });
                await this.#audit(autoTo, 'consume_execution_decision', `mode=${defaultMode} auto-confirm (CI)`);
                return {
                    state: this.#state.state,
                    revision: this.#state.revision,
                    executionDecisionId: this.#state.executionDecisionId,
                    undeclaredTasks: _undeclaredRecord,
                    executionMode: defaultMode,
                    autoConfirmed: true,
                };
            }
        }
        return {
            state: this.#state.state,
            revision: this.#state.revision,
            executionDecisionId: this.#state.executionDecisionId,
            undeclaredTasks: _undeclaredRecord,
        };
    }

    async consumeExecutionDecision({ decisionId, mode } = {}) {
        this.#load();
        const denied = await this.#foreignOwnerError('consume_execution_decision');
        if (denied) return denied;
        if (mode && !['INLINE', 'SUBAGENT_DRIVEN'].includes(mode)) {
            return { error: `invalid mode: ${mode}`, available: ['INLINE', 'SUBAGENT_DRIVEN'] };
        }
        if (this.#state.state !== 'EXECUTION_DECISION_PENDING') {
            return this.#makeError(
                `Cannot consume execution decision from state ${this.#state.state}`,
                'consume_execution_decision'
            );
        }
        if (this.#state.executionDecisionId !== decisionId) {
            const fails = await this.#noteConsumeFailure('consume_execution_decision', 'Decision ID mismatch');
            const err = this.#makeError('Decision ID mismatch', 'consume_execution_decision');
            const hint = this.#consumeRecoveryHint(fails);
            return hint ? { ...err, recovery: hint } : err;
        }
        const to = this.#isAllowedTransition(this.#state.state, 'consume_execution_decision', mode);
        if (!to) {
            const fails = await this.#noteConsumeFailure('consume_execution_decision', `mode ${mode} not allowed`);
            const err = this.#makeError(
                `Mode ${mode} not allowed from ${this.#state.state}`,
                'consume_execution_decision'
            );
            const hint = this.#consumeRecoveryHint(fails);
            return hint ? { ...err, recovery: hint } : err;
        }
        await this.#transition(to, { executionMode: mode, consumeFailedCount: 0 });
        await this.#audit(to, 'consume_execution_decision', `mode=${mode}`);
        await this.#flushAudit(true);
        return { state: this.#state.state, revision: this.#state.revision, executionMode: mode };
    }

    /**
     * Regenera decision IDs frescos dentro del PENDING actual.
     * Recovery para "usuario aprobó pero el consume no completa" (IDs viejos tras
     * restart/compactación). No ejecuta nada: solo repara el tubo, la aprobación sigue valiendo.
     */
    async refreshDecision() {
        this.#load();
        const denied = await this.#foreignOwnerError('refresh_decision');
        if (denied) return denied;
        const s = this.#state.state;
        const prevFails = this.#state.consumeFailedCount || 0;
        if (s === 'ROUTE_DECISION_PENDING') {
            const routeDecisionId = 'route-' + Date.now();
            await this.#transition(s, { routeDecisionId, consumeFailedCount: 0 });
            await this.#audit(s, 'refresh_decision', `fresh routeDecisionId after ${prevFails} failed consume(s)`);
            await this.#flushAudit(true);
            return { state: this.#state.state, revision: this.#state.revision, routeDecisionId };
        }
        if (s === 'EXECUTION_DECISION_PENDING') {
            const executionDecisionId = 'exec-' + Date.now();
            await this.#transition(s, { executionDecisionId, consumeFailedCount: 0 });
            await this.#audit(s, 'refresh_decision', `fresh executionDecisionId after ${prevFails} failed consume(s)`);
            await this.#flushAudit(true);
            return { state: this.#state.state, revision: this.#state.revision, executionDecisionId };
        }
        return this.#makeError(`No decision to refresh from state ${s}`, 'refresh_decision');
    }

    /**
     * task-verification-integrity D3: si el estado no tiene expectedTasks ni expectedTaskCount,
     * leer la fuente (tasks.md) en el momento del gate. El gate no puede quedar vacío sólo
     * porque record_execution_analysis nunca corrió o el cache se perdió.
     * Devuelve null cuando no hay tasks.md (trabajo no-spec: sin gate) o cuando manda el count.
     */
    #deriveExpectedTasks() {
        if (Array.isArray(this.#state.expectedTasks) && this.#state.expectedTasks.length > 0) {
            return this.#state.expectedTasks;
        }
        if (typeof this.#state.expectedTaskCount === 'number') return null;
        try {
            const ids = parseTasksMd(this.#state.changeId, this.#statePath);
            return ids.length > 0 ? ids : null;
        } catch {
            return null;
        }
    }

    /**
     * verifiable-task-closeout: la ÚNICA puerta de integridad.
     * Evalúa la lista fijada en `closeoutRun` (IDs + declaraciones), la evidencia
     * de shell observada y los fingerprints. La llaman `implementationComplete`
     * y `syncComplete` por igual; nunca transiciona por sí misma.
     */
    #evaluateCloseout() {
        const run = this.#state.closeoutRun;
        if (!run || typeof run !== 'object') {
            return {
                outcome: 'incomplete',
                pending: [],
                staleFiles: [],
                failures: ['run sin closeoutRun: volvé a registrar el run con record_execution_analysis'],
            };
        }
        if (run.source === 'superpowers') {
            return {
                outcome: 'not_covered',
                pending: [],
                staleFiles: [],
                failures: ['plan Superpowers no registrado por el controlador'],
            };
        }
        const taskIds = Array.isArray(run.taskIds) ? run.taskIds : [];
        if (taskIds.length === 0) {
            if (this.#state.level === '0' && this.#state.routeChoice === 'DIRECT') {
                return { outcome: 'not_required', pending: [], staleFiles: [], failures: [] };
            }
            return {
                outcome: 'incomplete',
                pending: [],
                staleFiles: [],
                failures: ['lista de tareas vacía: un run no-Level 0 requiere checks'],
            };
        }
        const declared = run.checks && typeof run.checks === 'object' ? run.checks : {};
        const failures = [];
        // D2: la fuente fijada se compara contra el disco en ambos cierres.
        if (run.source === 'tasks.md') {
            let currentIds = [];
            let currentChecks = {};
            try {
                currentIds = parseTasksMd(this.#state.changeId, this.#statePath);
            } catch {}
            try {
                currentChecks = parseTaskVerifications(this.#state.changeId, this.#statePath);
            } catch {}
            if (currentIds.length === 0) {
                failures.push('tasks.md ausente, ilegible o vacío al cerrar');
            } else if (!sameStringSet(taskIds, currentIds)) {
                failures.push(
                    `tasks.md cambió los IDs entre cierres (registrados: ${taskIds.join(',')}; actuales: ${currentIds.join(',')})`
                );
            }
            const allIds = new Set([...taskIds, ...currentIds]);
            for (const id of allIds) {
                // fix-executing-inline-stuck (blind review): binding asimétrico. Si
                // tasks.md declara hoy un check distinto al registrado, cambió entre
                // cierres. Si tasks.md no declara ese ID, el check registrado
                // (explícito/previo, suplemento) gobierna y se evalúa igual abajo —
                // exigir igualdad contra "" hacía irreparable todo run tasks.md sin marcador.
                if (currentChecks[id] && declared[id] !== currentChecks[id]) {
                    failures.push(`declaración de ${id} cambió entre cierres`);
                }
            }
        } else if (run.source === 'none') {
            failures.push('run sin fuente de tareas registrada');
        }
        const pending = taskIds.filter(
            (id) => !this.#state.tasks?.[id] || this.#state.tasks[id].status !== 'COMPLETED'
        );
        // D2/3.2: un run rastreado no-Level 0 exige una declaración por tarea completada.
        const requiresChecks = !!this.#state.level && this.#state.level !== '0';
        for (const id of taskIds) {
            const task = this.#state.tasks?.[id];
            if (!task || task.status !== 'COMPLETED') continue;
            const verif = declared[id];
            if (!verif) {
                if (requiresChecks) failures.push(`${id}: sin verificación declarada`);
                continue;
            }
            const res = evaluateDeclaredCheck(verif, task, this.#state, this.#statePath);
            if (!res.ok) failures.push(`${id}: ${verif} — ${res.reason}`);
        }
        // task-correctness-review-gate: el run exige evidencia de review ciego válida.
        // Válida = verdict pass, sin findings bloqueantes registrados, y posterior a la
        // última mutación observada (un fix posterior al review lo invalida: re-review).
        if (run.reviewRequired) {
            const ev = this.#state.reviewEvidence;
            const blocking = Array.isArray(ev?.findings)
                ? ev.findings.filter((f) => f && (f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium'))
                : [];
            const lastMut = typeof this.#state.lastMutationTs === 'number' ? this.#state.lastMutationTs : null;
            const reviewOk =
                !!ev &&
                ev.verdict === 'pass' &&
                blocking.length === 0 &&
                typeof ev.ts === 'number' &&
                (lastMut === null || ev.ts >= lastMut);
            if (!reviewOk) failures.push('sin review ciego válido posterior a la última edición');
            for (const p of reviewSnapshotMismatches(ev, this.#statePath)) {
                failures.push(`sin review ciego válido: ${p} cambió tras el review (snapshot)`);
            }
        }
        // Fingerprints stale o faltantes (misma regla que el gate previo).
        const staleFiles = [];
        const seenFp = new Set();
        try {
            for (const [taskId, info] of Object.entries(this.#state.tasks || {})) {
                if (info.status !== 'COMPLETED' || !info.filePath) continue;
                if (!info.fileHash) {
                    staleFiles.push(`${taskId}:${info.filePath} (missing hash)`);
                    seenFp.add(info.filePath);
                    continue;
                }
                const current = fingerprintFor(info.filePath, this.#statePath);
                if (!current) staleFiles.push(`${taskId}:${info.filePath} (missing)`);
                else if (current !== info.fileHash) staleFiles.push(`${taskId}:${info.filePath} (stale fingerprint)`);
                seenFp.add(info.filePath);
            }
            for (const [fp, stored] of Object.entries(this.#state.fileFingerprints || {})) {
                if (seenFp.has(fp)) continue;
                const cur = fingerprintFor(fp, this.#statePath);
                if (!cur) staleFiles.push(`${fp} (missing)`);
                else if (cur !== stored) staleFiles.push(`${fp} (stale fingerprint)`);
            }
        } catch {}
        const outcome =
            pending.length === 0 && staleFiles.length === 0 && failures.length === 0 ? 'checks_passed' : 'incomplete';
        return { outcome, pending, staleFiles, failures };
    }

    async implementationComplete({ force } = {}) {
        this.#load();
        const to = this.#isAllowedTransition(this.#state.state, 'implementation_complete');
        if (!to)
            return this.#makeError(
                `Cannot complete implementation from state ${this.#state.state}`,
                'implementation_complete'
            );
        // verifiable-task-closeout: puerta ÚNICA (misma que syncComplete).
        const { outcome, pending, staleFiles, failures } = this.#evaluateCloseout();
        const hasBlocking = outcome !== 'checks_passed' && outcome !== 'not_required';
        if (outcome === 'not_covered') {
            return {
                error: 'not_covered - el run no está cubierto por el controlador',
                outcome,
                state: this.#state.state,
                pending,
                failures,
                current_state: this.#state.state,
                attempted_transition: 'implementation_complete',
                suggestion:
                    'El plan Superpowers no fue registrado; registrá el run con tasks.md o ejecutá DIRECT con IDs y checks declarados. Este cierre no puede reportar checks_passed.',
            };
        }
        if (hasBlocking && !force) {
            const pendingMsg =
                pending.length > 0 ? `Te faltan ${pending.length} task(s) por completar: ${pending.join(', ')}.` : '';
            const staleMsg =
                staleFiles.length > 0
                    ? `Hay ${staleFiles.length} archivo(s) con fingerprint stale o faltante: ${staleFiles.join(', ')}.`
                    : '';
            const verifMsg =
                failures.length > 0
                    ? `Hay ${failures.length} verificación(es) fallida(s): ${failures.join(', ')}.`
                    : '';
            const detail = [pendingMsg, staleMsg, verifMsg].filter(Boolean).join(' ');
            const isVerif = failures.length > 0;
            return {
                // task-correctness-review-gate: con tasks pending el motivo primario es
                // la incompletitud (un failure de review no debe taparlo).
                error:
                    pending.length > 0
                        ? `tasks incomplete - No puedo cerrar: te faltan ${pending.length} task(s) por completar`
                        : isVerif
                          ? `verification failed - No puedo cerrar: ${failures.length} verificación(es) fallida(s)`
                          : `stale fingerprints - No puedo cerrar: ${pending.length} task(s) pendiente(s) y ${staleFiles.length} archivo(s) stale`,
                outcome: 'incomplete',
                state: this.#state.state,
                pending,
                staleFiles: staleFiles.length ? staleFiles : undefined,
                failures: failures.length ? failures : undefined,
                verificationFailed: failures.length ? failures : undefined,
                current_state: this.#state.state,
                attempted_transition: 'implementation_complete',
                suggestion: `${detail} Si refinaste archivos tras el complete (fingerprint stale), llamá refresh_fingerprint({filePath}) por cada archivo y reintentá implementation_complete sin force. Solo si hay edición real pendiente: Read fresco → validate_edit → edit → complete_task. Si el motivo es «sin verificación declarada», podés reparar el run con set_expected_tasks({taskIds:[...], taskVerifications:{...}}) —nunca pisa checks ya registrados— y reintentar sin force. Ojo: el force confirmado solo audita (forced_unverified) y NO cierra el run; no lo ofrezcas como cierre. Para descartar trabajo usá block/abandon. No propongo cancelar; propongo completar.`,
            };
        }
        if (hasBlocking && force) {
            // task-verification-integrity D4: la evidencia es el TEXTO DEL USUARIO, no el audit.
            // El audit lo redacta el agente: aceptar /forzar|confirmo|force/ ahí era self-attestation
            // (cualquier tool call con esa palabra abría el gate). El plugin registra lastUserPrompts
            // desde ctx.session.hook("prompt"), antes de inyectar hints.
            // Durden: cada prompt lleva ts y cada rechazo setea lastForceAttemptTs — sólo
            // cuenta una confirmación POSTERIOR al último intento ("¿qué hace force:true?"
            // previo al attempt ya no habilita). Strings sin ts = estado legacy: válidos
            // sólo si nunca hubo intento registrado.
            const userPrompts = Array.isArray(this.#state.lastUserPrompts) ? this.#state.lastUserPrompts : [];
            const lastAttempt = Number(this.#state.lastForceAttemptTs) || 0;
            const isUserPhrase = (p) => {
                const text = typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : null;
                if (!text || !/forzar|confirmo|force/i.test(text)) return false;
                const ts = typeof p?.ts === 'number' ? p.ts : null;
                if (ts === null) return lastAttempt === 0;
                return ts > lastAttempt;
            };
            const hasHuman = userPrompts.some(isUserPhrase);
            if (!hasHuman) {
                this.#state.lastForceAttemptTs = Date.now();
                await this.#persist();
                const pendingMsg =
                    pending.length > 0 ? `Te faltan ${pending.length} task(s): ${pending.join(', ')}.` : '';
                const staleMsg = staleFiles.length > 0 ? `Archivos stale: ${staleFiles.join(', ')}.` : '';
                const verifMsg = failures.length > 0 ? `Verificaciones fallidas: ${failures.join(', ')}.` : '';
                const detail = [pendingMsg, staleMsg, verifMsg].filter(Boolean).join(' ');
                return {
                    error: 'force requires human confirmation - force requiere confirmación humana explícita',
                    outcome: 'incomplete',
                    state: this.#state.state,
                    pending,
                    staleFiles: staleFiles.length ? staleFiles : undefined,
                    failures: failures.length ? failures : undefined,
                    verificationFailed: failures.length ? failures : undefined,
                    current_state: this.#state.state,
                    attempted_transition: 'implementation_complete',
                    suggestion: `${detail} El USUARIO puede escribir literal "confirmo forzar" en un mensaje NUEVO suyo (el plugin lo registra con timestamp; una frase previa a este aviso no cuenta, y el audit que redacta el agente tampoco) y luego reintentá con {force:true} — pero eso solo audita forced_unverified y NO cierra el run. Si el problema es evidencia reparable, repará el run (set_expected_tasks con taskVerifications, refresh_fingerprint, re-review) y reintentá sin force.`,
                };
            }
            // D4: force confirmado NO cierra el run. Registra forced_unverified y deja la
            // sesión en EXECUTING_*; nunca produce checks_passed ni DONE.
            const all = [...pending, ...staleFiles, ...failures].join(',');
            await this.#audit('FORCE', 'implementation_complete', `forced_unverified with pending: ${all}`);
            return {
                outcome: 'forced_unverified',
                forced: true,
                state: this.#state.state,
                revision: this.#state.revision,
                pending: pending.length ? pending : undefined,
                failures: failures.length ? failures : undefined,
                message:
                    'Force registrado: forced_unverified. La sesión permanece en ejecución; no avanza a SYNC ni a DONE. Usá block/abandon para descartar trabajo.',
            };
        }
        await this.#transition(to);
        await this.#audit('SYNC', 'implementation_complete');
        return {
            state: this.#state.state,
            revision: this.#state.revision,
            outcome,
            forced: false,
            pending: pending.length ? pending : undefined,
        };
    }

    async syncComplete() {
        this.#load();
        const to = this.#isAllowedTransition(this.#state.state, 'sync_complete');
        if (!to) return this.#makeError(`Cannot complete sync from state ${this.#state.state}`, 'sync_complete');
        // verifiable-task-closeout: sync NO evade la puerta. Sólo DONE con checks_passed/not_required.
        const { outcome, pending, staleFiles, failures } = this.#evaluateCloseout();
        if (outcome !== 'checks_passed' && outcome !== 'not_required') {
            const pendingMsg = pending.length > 0 ? `Task(s) pendiente(s): ${pending.join(', ')}.` : '';
            const staleMsg = staleFiles.length > 0 ? `Archivos stale: ${staleFiles.join(', ')}.` : '';
            const failMsg = failures.length > 0 ? `Fallos: ${failures.join(', ')}.` : '';
            const detail = [pendingMsg, staleMsg, failMsg].filter(Boolean).join(' ');
            return {
                error:
                    outcome === 'not_covered'
                        ? 'not_covered - el run no está cubierto por el controlador'
                        : `incomplete - No puedo cerrar sync: ${detail || 'evidencia incompleta'}`,
                outcome,
                state: this.#state.state,
                pending,
                staleFiles: staleFiles.length ? staleFiles : undefined,
                failures: failures.length ? failures : undefined,
                current_state: this.#state.state,
                attempted_transition: 'sync_complete',
                suggestion:
                    'Completá las tasks y reuní la evidencia observada antes de sync_complete. No hay force para sync: usá block/abandon si querés descartar el run.',
            };
        }
        await this.#transition(to);
        await this.#audit('DONE', 'sync_complete');
        // Flush remaining audit entries
        await this.#flushAudit();
        return { state: this.#state.state, revision: this.#state.revision, outcome, forced: false };
    }

    async block({ reason } = {}) {
        this.#load();
        const denied = await this.#foreignOwnerError('block');
        if (denied) return denied;
        const from = this.#state.state;
        const to = this.#isAllowedTransition(this.#state.state, 'block');
        if (!to) return this.#makeError(`Cannot block from state ${this.#state.state}`, 'block');
        // 1.9: block desde EXECUTING_* preserva tasks/fileFingerprints/expectedTasks y audita WARN
        const isExecuting = from === 'EXECUTING_INLINE' || from === 'EXECUTING_SUBAGENTS';
        await this.#transition(to, { error: reason || 'Blocked' });
        await this.#audit('BLOCKED', 'block', reason || 'no reason');
        if (isExecuting) {
            await this.#audit(
                'WARN',
                'block_from_executing',
                `block from ${from} preserved tasks: ${Object.keys(this.#state.tasks || {}).length}`
            );
        }
        // 10.6: increment subagentFailedCount if block reason indicates subagent failure
        if (reason && /subagent.*failed/i.test(reason)) {
            this.#state.subagentFailedCount = (this.#state.subagentFailedCount || 0) + 1;
            await this.#audit('WARN', 'subagent_failed', reason);
            try {
                await this.#persist();
            } catch {}
        }
        return { state: this.#state.state, revision: this.#state.revision };
    }

    async replan({ reason } = {}) {
        this.#load();
        // 1.9: replan desde EXECUTING_* rechazado sin limpiar tasks
        if (this.#state.state === 'EXECUTING_INLINE' || this.#state.state === 'EXECUTING_SUBAGENTS') {
            return this.#makeError(
                `Cannot replan from state ${this.#state.state} — replan only from BLOCKED`,
                'replan'
            );
        }
        const to = this.#isAllowedTransition(this.#state.state, 'replan');
        if (!to) return this.#makeError(`Cannot replan from state ${this.#state.state}`, 'replan');
        await this.#transition(to, {
            error: reason || null,
            routeDecisionId: null,
            routeChoice: null,
            executionDecisionId: null,
            executionMode: null,
            snapshots: { codegraph: null, execution: null },
            tasks: {},
            fileFingerprints: {},
            expectedTasks: null,
            expectedTaskCount: null,
            taskVerifications: null,
            taskVerificationResults: {},
            closeoutRun: null,
        });
        await this.#audit('INTERPRETATION_PENDING', 'replan', reason || 'no reason');
        return { state: this.#state.state, revision: this.#state.revision };
    }

    // --- C2: Expected tasks gate (controller as source of truth) — harden-task-integrity: tasks.md canonical ---
    async setExpectedTasks({ taskIds, taskCount, taskVerifications, checks } = {}) {
        this.#load();
        // fix-executing-inline-stuck: fusión no destructiva — registrar nunca pisa checks
        // ya fijados para los mismos IDs. Precedencia por ID: parámetro explícito >
        // tasks.md > registro previo (closeoutRun.checks, espejado en taskVerifications).
        const _prevRun = this.#state.closeoutRun && typeof this.#state.closeoutRun === 'object' ? this.#state.closeoutRun : null;
        const _baseChecks = mergeCloseoutChecks(this.#state.taskVerifications, _prevRun?.checks, null);
        const _explicitChecks = cleanCheckMap(taskVerifications || checks);
        let tasksMdIds = [];
        try {
            tasksMdIds = parseTasksMd(this.#state.changeId, this.#statePath);
        } catch {}
        if (tasksMdIds.length > 0) {
            const providedIds = Array.isArray(taskIds) ? taskIds : null;
            if (providedIds) {
                const setA = new Set(providedIds);
                const setB = new Set(tasksMdIds);
                const mismatch =
                    providedIds.length !== tasksMdIds.length ||
                    [...setA].some((id) => !setB.has(id)) ||
                    [...setB].some((id) => !setA.has(id));
                if (mismatch) {
                    const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
                    log('warn:task_count_mismatch', {
                        auditId,
                        provided: providedIds.length,
                        tasksMd: tasksMdIds.length,
                    });
                    await this.#audit(
                        'WARN',
                        'task_count_mismatch',
                        `expectedTasks from caller (${providedIds.length}) differs from tasks.md (${tasksMdIds.length}) - using tasks.md`
                    );
                }
            } else if (typeof taskCount === 'number' && taskCount !== tasksMdIds.length) {
                const auditId = `aud-${Date.now()}-${this.#state.auditSeq}`;
                log('warn:task_count_mismatch', { auditId, provided: taskCount, tasksMd: tasksMdIds.length });
                await this.#audit(
                    'WARN',
                    'task_count_mismatch',
                    `expectedTaskCount from caller (${taskCount}) differs from tasks.md (${tasksMdIds.length}) - using tasks.md`
                );
            }
            this.#state.expectedTasks = [...tasksMdIds];
            this.#state.expectedTaskCount = tasksMdIds.length;
            // --- Generico: extraer verificaciones de tasks.md (codegraph:/file:/test:)
            // fix-executing-inline-stuck: tasks.md sin marcadores no borra checks previos/inline.
            let _mdVerifs = {};
            try {
                _mdVerifs = parseTaskVerifications(this.#state.changeId, this.#statePath);
            } catch {}
            const _mergedMd = mergeCloseoutChecks(mergeCloseoutChecks(_baseChecks, _mdVerifs, tasksMdIds), _explicitChecks, tasksMdIds);
            const _overridesMd = changedCheckDeclarations(_baseChecks, _mergedMd);
            if (_overridesMd.length) {
                await this.#audit('WARN', 'check_declaration_overridden', `declaraciones cambiadas al registrar: ${_overridesMd.join(',')}`);
            }
            const _droppedMd = discardedCheckDeclarations(_baseChecks, _mergedMd);
            if (_droppedMd.length) {
                await this.#audit('WARN', 'check_declaration_dropped', `checks descartados fuera del run vigente: ${_droppedMd.join(',')}`);
            }
            const _undeclaredMd = undeclaredCheckTasks(this.#state.level, tasksMdIds, _mergedMd);
            if (_undeclaredMd.length) {
                await this.#audit('WARN', 'undeclared_checks', `tareas sin verificación declarada al registrar: ${_undeclaredMd.join(',')}`);
            }
            this.#state.taskVerifications = Object.keys(_mergedMd).length ? _mergedMd : null;
            if (!this.#state.taskVerificationResults) this.#state.taskVerificationResults = {};
            this.#state.closeoutRun = buildCloseoutRun(
                { hasAPI: this.#state.hasAPI === true, reviewRequired: this.#state.closeoutRun?.reviewRequired === true },
                this.#state.changeId,
                tasksMdIds,
                this.#state.expectedTasks,
                this.#state.taskVerifications,
                this.#state.level
            );
            await this.#persist();
            await this.#audit(
                'EXECUTING',
                'set_expected_tasks',
                `expected=${this.#state.expectedTaskCount} (from tasks.md)`
            );
            return {
                ok: true,
                expectedTasks: this.#state.expectedTasks,
                expectedTaskCount: this.#state.expectedTaskCount,
                taskVerifications: this.#state.taskVerifications,
                undeclaredTasks: _undeclaredMd,
                source: 'tasks.md',
            };
        }
        if (Array.isArray(taskIds) && taskIds.length > 0) {
            // Replan: un lastHandoff/fallback del plan anterior taparía los IDs nuevos en el hint de recovery.
            const _prevPlan = Array.isArray(this.#state.expectedTasks) ? this.#state.expectedTasks : [];
            const _planChanged = _prevPlan.length > 0 && (_prevPlan.length !== taskIds.length || _prevPlan.some((id, i) => id !== taskIds[i]));
            this.#state.expectedTasks = [...taskIds];
            this.#state.expectedTaskCount = taskIds.length;
            if (_planChanged) {
                const _hadHandoff = !!this.#state.lastHandoff;
                this.#state.lastHandoff = null;
                if (this.#statePath) {
                    try { unlinkSync(handoffFallbackPath(this.#opencodeDir, this.#callerSessionId)); } catch {}
                }
                await this.#audit('HANDOFF', 'handoff_invalidated', `expectedTasks cambió (${_prevPlan.length}→${taskIds.length}); fallback descartado; lastHandoff previo=${_hadHandoff}`);
            }
            // fix-executing-inline-stuck: fusionar, nunca pisar con null (este era el bug).
            const _mergedInline = mergeCloseoutChecks(_baseChecks, _explicitChecks, taskIds);
            const _overridesInline = changedCheckDeclarations(_baseChecks, _mergedInline);
            if (_overridesInline.length) {
                await this.#audit('WARN', 'check_declaration_overridden', `declaraciones cambiadas al registrar: ${_overridesInline.join(',')}`);
            }
            const _droppedInline = discardedCheckDeclarations(_baseChecks, _mergedInline);
            if (_droppedInline.length) {
                await this.#audit('WARN', 'check_declaration_dropped', `checks descartados fuera del run vigente: ${_droppedInline.join(',')}`);
            }
            this.#state.taskVerifications = Object.keys(_mergedInline).length ? _mergedInline : null;
            this.#state.closeoutRun = buildCloseoutRun({ hasAPI: this.#state.hasAPI === true, reviewRequired: _prevRun?.reviewRequired === true }, this.#state.changeId, [], this.#state.expectedTasks, this.#state.taskVerifications, this.#state.level);
        } else if (typeof taskCount === 'number' && taskCount > 0) {
            // Sin IDs nuevos: preservar el run previo si existe, nunca vaciarlo.
            const _prevIds = Array.isArray(_prevRun?.taskIds) ? _prevRun.taskIds : [];
            const _mergedCount = mergeCloseoutChecks(_baseChecks, _explicitChecks, _prevIds.length ? _prevIds : null);
            const _overridesCount = changedCheckDeclarations(_baseChecks, _mergedCount);
            if (_overridesCount.length) {
                await this.#audit('WARN', 'check_declaration_overridden', `declaraciones cambiadas al registrar: ${_overridesCount.join(',')}`);
            }
            const _droppedCount = discardedCheckDeclarations(_baseChecks, _mergedCount);
            if (_droppedCount.length) {
                await this.#audit('WARN', 'check_declaration_dropped', `checks descartados fuera del run vigente: ${_droppedCount.join(',')}`);
            }
            this.#state.expectedTasks = _prevIds.length ? [..._prevIds] : null;
            this.#state.expectedTaskCount = taskCount;
            this.#state.taskVerifications = Object.keys(_mergedCount).length ? _mergedCount : null;
            this.#state.closeoutRun = buildCloseoutRun({ hasAPI: this.#state.hasAPI === true, reviewRequired: _prevRun?.reviewRequired === true }, this.#state.changeId, [], _prevIds, this.#state.taskVerifications, this.#state.level);
        } else {
            return { error: 'taskIds (array) or taskCount (number) required' };
        }
        const _undeclaredFinal = undeclaredCheckTasks(this.#state.level, this.#state.expectedTasks || [], this.#state.taskVerifications);
        if (_undeclaredFinal.length) {
            await this.#audit('WARN', 'undeclared_checks', `tareas sin verificación declarada al registrar: ${_undeclaredFinal.join(',')}`);
        }
        await this.#persist();
        await this.#audit(
            'EXECUTING',
            'set_expected_tasks',
            `expected=${this.#state.expectedTaskCount ?? this.#state.expectedTasks?.length}`
        );
        return {
            ok: true,
            expectedTasks: this.#state.expectedTasks,
            expectedTaskCount: this.#state.expectedTaskCount,
            taskVerifications: this.#state.taskVerifications,
            undeclaredTasks: _undeclaredFinal,
        };
    }

    async verifyIntegrity() {
        this.#load();
        // D3: un cache vacío no vacía el gate — se deriva de tasks.md.
        const derivedExpected = this.#deriveExpectedTasks();
        let pending = [];
        if (Array.isArray(derivedExpected) && derivedExpected.length > 0) {
            pending = derivedExpected.filter(
                (id) => !this.#state.tasks[id] || this.#state.tasks[id].status !== 'COMPLETED'
            );
        } else if (typeof this.#state.expectedTaskCount === 'number') {
            const completed = Object.values(this.#state.tasks).filter((t) => t.status === 'COMPLETED').length;
            if (completed < this.#state.expectedTaskCount)
                pending = [`${completed}/${this.#state.expectedTaskCount} completed`];
        }
        // T3: fingerprints-vs-disk — detect stale/missing files after complete_task
        let staleFiles = [];
        const seenFp = new Set();
        try {
            for (const [taskId, info] of Object.entries(this.#state.tasks || {})) {
                if (info.status !== 'COMPLETED' || !info.filePath) continue;
                // task-verification-integrity D2: COMPLETED con filePath y sin hash es un fantasma
                if (!info.fileHash) {
                    staleFiles.push(`${taskId}:${info.filePath} (missing hash)`);
                    seenFp.add(info.filePath);
                    continue;
                }
                const current = fingerprintFor(info.filePath, this.#statePath);
                if (!current) staleFiles.push(`${taskId}:${info.filePath} (missing)`);
                else if (current !== info.fileHash) staleFiles.push(`${taskId}:${info.filePath} (stale fingerprint)`);
                seenFp.add(info.filePath);
            }
            for (const [fp, stored] of Object.entries(this.#state.fileFingerprints || {})) {
                if (seenFp.has(fp)) continue;
                const current = fingerprintFor(fp, this.#statePath);
                if (!current) staleFiles.push(`${fp} (missing)`);
                else if (current !== stored) staleFiles.push(`${fp} (stale fingerprint)`);
            }
        } catch {}
        // Generico: verificar tasks con verificacion definida
        let verificationFailed = [];
        try {
            const verifs = this.#state.taskVerifications || {};
            for (const [tid, verif] of Object.entries(verifs)) {
                const task = this.#state.tasks[tid];
                if (!task || task.status !== 'COMPLETED') continue;
                // Re-verificar via file content
                let needle = String(verif).trim();
                let declaredPath = null;
                if (needle.startsWith('codegraph:')) needle = needle.slice('codegraph:'.length).trim();
                else if (needle.startsWith('file:')) {
                    const rest = needle.slice('file:'.length).trim();
                    const parts = rest.split('contiene');
                    declaredPath = (parts[0] || '').trim() || null;
                    needle = (parts[1] || parts[0] || '').trim() || rest;
                } else if (needle.startsWith('test:')) {
                    // test-verification-execution: cierre re-verifica evidencia; antes se salteaba.
                    const cmd = needle.slice('test:'.length).trim();
                    const ev = findTestEvidence({
                        runs: this.#state.shellRuns,
                        cmd,
                        lastMutationTs: this.#state.lastMutationTs,
                    });
                    if (!ev.ok) verificationFailed.push(`${tid}: ${verif} — ${ev.reason}`);
                    continue;
                }
                if (!needle) continue;
                let content = null;
                // El path de la verificación es la fuente: `task.filePath` puede no
                // existir (tasks completadas sin archivo declarado).
                const fp = task.filePath || declaredPath;
                if (fp) {
                    try {
                        const abs =
                            fp.startsWith('/') || /^[A-Za-z]:/.test(fp)
                                ? resolve(fp)
                                : resolve(getProjectRoot(this.#statePath), fp);
                        if (existsSync(abs)) content = readFileSync(abs, 'utf-8');
                    } catch {}
                }
                const found = content ? content.includes(needle) : false;
                if (!found) verificationFailed.push(`${tid}: ${verif} no encontrado en ${fp || 'archivo'}`);
            }
        } catch {}
        // fix-executing-inline-stuck: verifyIntegrity refleja la puerta de cierre.
        // Sin esto el loop de arriba solo mira taskVerifications y puede dar ok:true
        // mientras implementationComplete rechaza por declaración ausente o review.
        try {
            const run = this.#state.closeoutRun;
            if (!run || typeof run !== 'object') {
                // blind review D2: sin run la puerta rechaza ('run sin closeoutRun');
                // verifyIntegrity no puede contradecirla con ok:true en Level≠0.
                const completedCount = Object.values(this.#state.tasks || {}).filter((t) => t.status === 'COMPLETED').length;
                if (this.#state.level && this.#state.level !== '0' && (completedCount > 0 || (Array.isArray(derivedExpected) && derivedExpected.length > 0))) {
                    verificationFailed.push('run sin closeoutRun: volvé a registrar el run con record_execution_analysis');
                }
            } else if (run && typeof run === 'object') {
                const declared = run.checks && typeof run.checks === 'object' ? run.checks : this.#state.taskVerifications || {};
                const requiresChecks = !!this.#state.level && this.#state.level !== '0';
                const trackedIds = Array.isArray(run.taskIds) && run.taskIds.length > 0 ? run.taskIds : Array.isArray(derivedExpected) ? derivedExpected : [];
                if (requiresChecks) {
                    for (const id of trackedIds) {
                        const task = this.#state.tasks?.[id];
                        if (task && task.status === 'COMPLETED' && !declared[id] && !verificationFailed.some((f) => f.startsWith(`${id}:`))) {
                            verificationFailed.push(`${id}: sin verificación declarada`);
                        }
                    }
                }
                if (run.source === 'tasks.md') {
                    // Espejo del binding de la puerta (asimétrico: manda lo que tasks.md declara hoy).
                    let currentIds = [];
                    let currentChecks = {};
                    try { currentIds = parseTasksMd(this.#state.changeId, this.#statePath); } catch {}
                    try { currentChecks = parseTaskVerifications(this.#state.changeId, this.#statePath); } catch {}
                    if (currentIds.length === 0) {
                        if (!verificationFailed.some((f) => f.includes('tasks.md ausente'))) verificationFailed.push('tasks.md ausente, ilegible o vacío al cerrar');
                    } else if (!sameStringSet(Array.isArray(run.taskIds) ? run.taskIds : [], currentIds)) {
                        verificationFailed.push(`tasks.md cambió los IDs entre cierres (registrados: ${(run.taskIds || []).join(',')}; actuales: ${currentIds.join(',')})`);
                    }
                    for (const id of new Set([...(Array.isArray(run.taskIds) ? run.taskIds : []), ...currentIds])) {
                        if (currentChecks[id] && declared[id] !== currentChecks[id] && !verificationFailed.some((f) => f.includes(`declaración de ${id} cambió`))) {
                            verificationFailed.push(`declaración de ${id} cambió entre cierres`);
                        }
                    }
                }
                if (run.reviewRequired) {
                    const ev = this.#state.reviewEvidence;
                    const blocking = Array.isArray(ev?.findings) ? ev.findings.filter((f) => f && (f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium')) : [];
                    const lastMut = typeof this.#state.lastMutationTs === 'number' ? this.#state.lastMutationTs : null;
                    const reviewOk = !!ev && ev.verdict === 'pass' && blocking.length === 0 && typeof ev.ts === 'number' && (lastMut === null || ev.ts >= lastMut);
                    if (!reviewOk && !verificationFailed.some((f) => f.includes('sin review ciego'))) {
                        verificationFailed.push('sin review ciego válido posterior a la última edición');
                    }
                    for (const p of reviewSnapshotMismatches(ev, this.#statePath)) {
                        const msg = `sin review ciego válido: ${p} cambió tras el review (snapshot)`;
                        if (!verificationFailed.includes(msg)) verificationFailed.push(msg);
                    }
                }
            }
        } catch {}
        const ok = pending.length === 0 && staleFiles.length === 0 && verificationFailed.length === 0;
        return {
            ok,
            pending,
            staleFiles,
            verificationFailed: verificationFailed.length ? verificationFailed : undefined,
            completed: Object.keys(this.#state.tasks).filter((k) => this.#state.tasks[k].status === 'COMPLETED').length,
            expected: this.#state.expectedTaskCount ?? this.#state.expectedTasks?.length ?? null,
            state: this.#state.state,
        };
    }

    /**
     * task-correctness-review-gate: registra la evidencia del reviewer ciego.
     * Solo en EXECUTING_* (sin transición: no cambia el estado, como verify_integrity).
     * Validación mecánica anti-falso-positivo: todo finding exige codeRef; el que se
     * declara bloqueante sin specRef se degrada a low (declaredSeverity conserva lo
     * declarado); spec_ambiguity se fuerza a medium. Verdict pass con bloqueantes → error.
     */
    async recordReview({ verdict, findings, checklist } = {}) {
        this.#load();
        const denied = await this.#foreignOwnerError('record_review');
        if (denied) return denied;
        if (this.#state.state !== 'EXECUTING_INLINE' && this.#state.state !== 'EXECUTING_SUBAGENTS') {
            return this.#makeError(`Cannot record review from state ${this.#state.state}`, 'record_review');
        }
        if (verdict !== 'pass' && verdict !== 'findings') {
            return { error: `invalid verdict: ${verdict} (expected "pass" or "findings")` };
        }
        const rawFindings = Array.isArray(findings) ? findings : [];
        // blind-review-evidence-hardening H1: checklist congelada, normalizada sin regex (tipos/longitudes).
        const normalizedChecklist = [];
        if (checklist !== undefined && checklist !== null) {
            if (!Array.isArray(checklist)) {
                return { error: 'checklist inválida: debe ser un arreglo de strings' };
            }
            if (checklist.length > 200) {
                return { error: `checklist excede 200 ítems (${checklist.length})` };
            }
            for (let i = 0; i < checklist.length; i++) {
                const item = checklist[i];
                if (typeof item !== 'string' || !item.trim()) {
                    return { error: `checklist[${i}] inválida: cada ítem debe ser un string no vacío` };
                }
                const trimmedItem = item.trim();
                if (trimmedItem.length > 500) {
                    return { error: `checklist[${i}] excede 500 caracteres` };
                }
                normalizedChecklist.push(trimmedItem);
            }
        }
        const SEVERITIES = ['critical', 'high', 'medium', 'low'];
        const normalized = [];
        for (let i = 0; i < rawFindings.length; i++) {
            const f = rawFindings[i] || {};
            const severity = f.severity;
            if (!SEVERITIES.includes(severity)) {
                return { error: `finding[${i}] invalid severity: ${severity} (expected critical|high|medium|low)` };
            }
            if (typeof f.codeRef !== 'string' || !f.codeRef.trim()) {
                return {
                    error: `finding[${i}] sin codeRef: todo hallazgo exige ubicación en el código (archivo:línea)`,
                };
            }
            if (typeof f.detail !== 'string' || !f.detail.trim()) {
                return { error: `finding[${i}] sin detail: describí el hallazgo en una frase` };
            }
            const specRef = typeof f.specRef === 'string' && f.specRef.trim() ? f.specRef.trim() : null;
            const kind = typeof f.kind === 'string' && f.kind.trim() ? f.kind.trim() : null;
            // spec_ambiguity versa sobre un texto del spec: sin specRef no hay ambigüedad
            // que escalar, y degradarla a low la haría cerrar con verdict pass en silencio.
            if (kind === 'spec_ambiguity' && !specRef) {
                return { error: `finding[${i}] spec_ambiguity sin specRef: citá el texto ambiguo del spec (archivo:sección)` };
            }
            let effective = severity;
            if (kind === 'spec_ambiguity') effective = 'medium';
            let declaredSeverity = effective !== severity ? severity : null;
            const isBlocking = (s) => s === 'critical' || s === 'high' || s === 'medium';
            if (isBlocking(effective) && !specRef) {
                declaredSeverity = effective;
                effective = 'low';
            }
            const entry = {
                severity: effective,
                ...(declaredSeverity ? { declaredSeverity } : {}),
                ...(kind ? { kind } : {}),
                ...(specRef ? { specRef } : {}),
                codeRef: f.codeRef.trim(),
                detail: f.detail.trim(),
            };
            normalized.push(entry);
        }
        const blocking = normalized.filter(
            (f) => f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium'
        );
        if (verdict === 'pass' && blocking.length > 0) {
            return {
                error: `verdict "pass" con ${blocking.length} finding(s) bloqueante(s): registrá verdict "findings", corregí y re-revisá con un reviewer nuevo`,
                blocking: blocking.length,
            };
        }
        // blind-review-evidence-hardening H3: un pass prematuro no es evidencia válida; primero completar las tasks.
        if (verdict === 'pass') {
            const runForPending =
                this.#state.closeoutRun && typeof this.#state.closeoutRun === 'object' ? this.#state.closeoutRun : null;
            const idsForPending =
                Array.isArray(runForPending?.taskIds) && runForPending.taskIds.length > 0
                    ? runForPending.taskIds
                    : Array.isArray(this.#state.expectedTasks)
                      ? this.#state.expectedTasks
                      : [];
            const pendingReview = idsForPending.filter(
                (id) => !this.#state.tasks?.[id] || this.#state.tasks[id].status !== 'COMPLETED'
            );
            if (pendingReview.length > 0) {
                return {
                    error: `verdict "pass" con tasks pendientes: ${pendingReview.join(', ')} — completá las tasks antes del review`,
                    pending: pendingReview,
                };
            }
        }
        // H1: en runs con reviewRequired, un pass sin checklist congelada no es evidencia completa.
        if (verdict === 'pass' && this.#state.closeoutRun?.reviewRequired === true && normalizedChecklist.length === 0) {
            return {
                error:
                    'pass sin checklist: en runs con reviewRequired el review exige la checklist congelada no vacía en el campo checklist',
            };
        }
        // blind-review-evidence-hardening H4: la evidencia previa no se pierde; queda en el historial.
        const prevReviewEvidence =
            this.#state.reviewEvidence && typeof this.#state.reviewEvidence === 'object' ? this.#state.reviewEvidence : null;
        // H2: snapshot de fingerprints corrientes de los archivos trackeados al momento del review.
        const reviewedFingerprints = {};
        for (const p of Object.keys(this.#state.fileFingerprints || {})) {
            const fp = fingerprintFor(p, this.#statePath);
            if (fp) reviewedFingerprints[p] = fp;
        }
        this.#state.reviewEvidence = {
            ts: Date.now(),
            lastMutationTs: typeof this.#state.lastMutationTs === 'number' ? this.#state.lastMutationTs : null,
            verdict,
            findings: normalized,
            checklist: normalizedChecklist,
            fileFingerprints: reviewedFingerprints,
        };
        if (prevReviewEvidence) {
            const hist = Array.isArray(this.#state.reviewHistory) ? this.#state.reviewHistory : [];
            this.#state.reviewHistory = [...hist, prevReviewEvidence].slice(-10);
        }
        await this.#persist();
        await this.#audit(
            this.#state.state,
            'record_review',
            `verdict=${verdict} findings=${normalized.length} blocking=${blocking.length}`
        );
        await this.#flushAudit(true);
        return {
            ok: true,
            verdict,
            findings: normalized.length,
            blocking: blocking.length,
            degraded: normalized.filter((f) => f.declaredSeverity).length,
            checklist: normalizedChecklist.length,
        };
    }

    async getAudit({ limit = 20, offset = 0, phase, since } = {}) {
        this.#load();
        // D5: try jsonl first (single source), fallback to state.audit
        try {
            const projectRoot = this.#statePath ? getProjectRoot(this.#statePath) : null;
            if (projectRoot) {
                const j = readAuditJsonl(projectRoot, { limit, offset, phase, since });
                if (j.length > 0)
                    return j.map((e) => ({
                        id: e.id,
                        ts: e.ts,
                        phase: e.phase,
                        decision: e.decision,
                        reasoning: e.reasoning ? String(e.reasoning).slice(0, 300) : undefined,
                    }));
            }
        } catch {}
        let all = this.#state.audit || [];
        if (phase) all = all.filter((e) => e.phase === phase);
        if (since) all = all.filter((e) => e.ts >= since);
        const slice = all.slice(Math.max(0, all.length - limit - offset), all.length - offset).reverse();
        return slice.map((e) => ({
            id: e.id,
            ts: e.ts,
            phase: e.phase,
            decision: e.decision,
            reasoning: e.reasoning ? String(e.reasoning).slice(0, 300) : undefined,
        }));
    }

    async getMetrics() {
        this.#load();
        let stateFileSize = 0;
        let auditSize = 0;
        let diskFreeMB = null;
        try {
            const stat = statSync(this.#statePath);
            stateFileSize = stat.size;
        } catch {}
        try {
            auditSize = (this.#state.audit || []).length;
        } catch {}
        try {
            // diskFree via statfs if available, fallback to null
            const { statfsSync } = await import('node:fs');
            if (typeof statfsSync === 'function' && this.#statePath) {
                try {
                    const s = statfsSync(dirname(this.#statePath));
                    diskFreeMB = Math.floor((s.bfree * s.bsize) / (1024 * 1024));
                } catch {}
            }
        } catch {}
        const completed = Object.values(this.#state.tasks || {}).filter((t) => t.status === 'COMPLETED').length;
        const total = Object.keys(this.#state.tasks || {}).length;
        const pending = Array.isArray(this.#state.expectedTasks)
            ? this.#state.expectedTasks.filter(
                  (id) => !this.#state.tasks[id] || this.#state.tasks[id].status !== 'COMPLETED'
              ).length
            : typeof this.#state.expectedTaskCount === 'number'
              ? Math.max(0, this.#state.expectedTaskCount - completed)
              : 0;
        return {
            revision: this.#state.revision,
            state: this.#state.state,
            // multi-sesión: quién posee la request y quién está preguntando AHORA.
            // Se calcula con el callerSessionId de ESTA llamada (no está persistido).
            ownership: {
                ownerSessionId: this.#state.ownerSessionId ?? null,
                callerSessionId: this.#callerSessionId,
                isOwner:
                    !!this.#callerSessionId && this.#callerSessionId === (this.#state.ownerSessionId ?? null),
                ownerHeartbeat: this.#state.ownerHeartbeat ?? 0,
            },
            degraded: this.#degraded || !!this.#state.degraded,
            consecutiveFailures: this.#consecutiveFailures,
            taskCounts: {
                completed,
                pending,
                total,
                expected: this.#state.expectedTaskCount ?? this.#state.expectedTasks?.length ?? null,
            },
            expectedTaskCount: this.#state.expectedTaskCount,
            auditSize,
            stateFileSize,
            diskFreeMB,
            uptimeMs: Date.now() - (this.#state.ts || Date.now()),
            stateOversizedCount: this.#state.stateOversizedCount || 0,
            codegraphBypassCount: this.#state.codegraphBypassCount || 0,
            degradedEditsCount: this.#state.degradedEditsCount || 0,
            cacheHitCount: this.#state.cacheHitCount || 0,
            cacheMissCount: this.#state.cacheMissCount || 0,
            tokenSavingEstimate: this.#state.tokenSavingEstimate || 0,
            sensitiveAccess: this.#state.sensitiveAccess || { allowed: 0, denied: 0, blockedAttempts: 0 },
            subagentFailedCount: this.#state.subagentFailedCount || 0,
            staleContentAttempts: this.#state.staleContentAttempts || 0,
            completeWithoutValidateCount: this.#state.completeWithoutValidateCount || 0,
            toolTimeoutCount: this.#state.toolTimeoutCount || 0,
            lastToolDurationMs: this.#state.lastToolDurationMs || 0,
            stateDurationMs: this.#state.stateDurationMs || 0,
            discoveryCacheHitCount: this.#state.discoveryCacheHitCount || 0,
            redundantCallCount: this.#state.redundantCallCount || 0,
            cacheMissWithoutPutCount: this.#state.cacheMissWithoutPutCount || 0,
            stateCheckCount: this.#state.stateCheckCount || 0,
            toolCallCount: this.#state.toolCallCount || 0,
        };
    }

    async _recordToolTimeout() {
        this.#load();
        this.#state.toolTimeoutCount = (this.#state.toolTimeoutCount || 0) + 1;
        this.#state.lastToolDurationMs = 5000;
        try {
            await this.#persist();
        } catch {}
    }

    async _recordToolDuration(ms) {
        this.#load();
        this.#state.lastToolDurationMs = ms;
        this.#state.stateDurationMs = Date.now() - (this.#state.ts || Date.now());
        try {
            await this.#persist();
        } catch {}
    }

    async recordUserConfirmation({ decisionId, confirmationText } = {}) {
        this.#load();
        if (!decisionId || typeof confirmationText !== 'string') {
            return { error: 'decisionId and confirmationText required' };
        }
        await this.#audit(
            'CONFIRMATION',
            'record_user_confirmation',
            `user confirmed: ${confirmationText} for ${decisionId}`
        );
        await this.#flushAudit(true);
        await this.#persist();
        return { ok: true, decisionId, confirmationText, ts: Date.now() };
    }

    // --- D11: Credential guard helpers — source-of-truth is src/security.ts (hardening-v2 D1) ---
    isSensitiveFile(filePath) {
        if (!filePath) return false;
        this.#load();
        const patterns =
            (this.#state && this.#state.sensitivePatterns) || DEFAULT_STATE.sensitivePatterns || SENSITIVE_DEFAULT;
        return isSensitive(filePath, patterns);
    }

    async checkFileAccess({ filePath, reason } = {}) {
        this.#load();
        if (!filePath) return { error: 'filePath required' };
        if (!this.isSensitiveFile(filePath)) return { allowed: true, reason: 'not sensitive' };
        if (this.#state.allowedFiles?.[filePath]) return { allowed: true, reason: 'previously allowed' };
        if (this.#state.deniedFiles?.[filePath]) {
            return {
                error: `BLOCKED: File ${filePath} requires check_file_access (previously denied)`,
                denied: true,
                filePath,
            };
        }
        const decisionId = `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        if (!this.#state.pendingFileAccess) this.#state.pendingFileAccess = {};
        this.#state.pendingFileAccess[decisionId] = { filePath, reason, ts: Date.now() };
        await this.#audit('SECURITY', 'check_file_access', `check ${filePath} reason=${reason || 'none'}`);
        this.#state.sensitiveAccess = this.#state.sensitiveAccess || { allowed: 0, denied: 0, blockedAttempts: 0 };
        this.#state.sensitiveAccess.blockedAttempts = (this.#state.sensitiveAccess.blockedAttempts || 0) + 1;
        await this.#persist();
        return { status: 'BLOCKED', decisionId, filePath, reason: `File ${filePath} requires check_file_access` };
    }

    async consumeFileAccessDecision({ decisionId, choice } = {}) {
        this.#load();
        if (!decisionId || !choice) return { error: 'decisionId and choice required' };
        if (!['ALLOW', 'DENY'].includes(choice))
            return { error: 'choice must be ALLOW or DENY', available: ['ALLOW', 'DENY'] };
        const pending = this.#state.pendingFileAccess?.[decisionId];
        let filePath = pending?.filePath;
        // fallback: if no pending, try to find by decisionId prefix? require filePath param alternative
        if (!filePath && decisionId.startsWith('file-')) {
            // try to extract from audit? For now return error if not found
            return { error: 'decisionId not found', decisionId };
        }
        if (!this.#state.allowedFiles) this.#state.allowedFiles = {};
        if (!this.#state.deniedFiles) this.#state.deniedFiles = {};
        if (!this.#state.sensitiveAccess) this.#state.sensitiveAccess = { allowed: 0, denied: 0, blockedAttempts: 0 };
        if (choice === 'ALLOW') {
            this.#state.allowedFiles[filePath] = true;
            delete this.#state.deniedFiles[filePath];
            this.#state.sensitiveAccess.allowed = (this.#state.sensitiveAccess.allowed || 0) + 1;
            await this.#audit('SECURITY', 'consume_file_access_decision', `ALLOW ${filePath}`);
        } else {
            this.#state.deniedFiles[filePath] = true;
            delete this.#state.allowedFiles[filePath];
            this.#state.sensitiveAccess.denied = (this.#state.sensitiveAccess.denied || 0) + 1;
            await this.#audit('WARN', 'consume_file_access_decision', `DENY ${filePath}`);
        }
        if (this.#state.pendingFileAccess) delete this.#state.pendingFileAccess[decisionId];
        await this.#persist();
        return { ok: true, decisionId, choice, filePath };
    }

    // --- B2: Handoff persistence for cross-session continuity ---
    async setHandoff({ summary, nextSteps, pendingTasks } = {}) {
        this.#load();
        if (!summary || typeof summary !== 'string') {
            return this.#makeError('summary is required and must be a string', 'set_handoff');
        }
        this.#state.lastHandoff = {
            ts: Date.now(),
            summary,
            nextSteps: Array.isArray(nextSteps) ? nextSteps : [],
            pendingTasks: Array.isArray(pendingTasks) ? pendingTasks : [],
        };
        await this.#audit('HANDOFF', 'set_handoff', summary.slice(0, 100));
        await this.#persist();
        return { ok: true, lastHandoff: this.#state.lastHandoff };
    }

    async getHandoff() {
        this.#load();
        if (this.#state.lastHandoff) return this.#state.lastHandoff;
        // C3: fallback to compaction file — same anchor as writer (dirname(statePath))
        if (!this.#statePath) return null;
        try {
            const fallbackPath = handoffFallbackPath(this.#opencodeDir, this.#callerSessionId);
            const raw = readFileSync(fallbackPath, 'utf8');
            const data = JSON.parse(raw);
            if (data && typeof data.summary === 'string') return data;
        } catch {}
        return null;
    }

    async clearHandoff() {
        this.#load();
        const prev = this.#state.lastHandoff;
        this.#state.lastHandoff = null;
        // C3: also delete fallback compaction file (same anchor)
        if (this.#statePath) {
            try {
                unlinkSync(handoffFallbackPath(this.#opencodeDir, this.#callerSessionId));
            } catch {}
        }
        await this.#audit('HANDOFF', 'clear_handoff', prev?.summary?.slice(0, 100) || 'none');
        await this.#persist();
        return { ok: true, cleared: prev };
    }

    async getState() {
        this.#load();
        if (BUILD_SHA256) this.#state.buildSha256 = BUILD_SHA256;
        // callerSessionId es de la llamada actual (no del estado persistido):
        // permite verificar de un vistazo qué sesión está operando.
        return { ...structuredClone(this.#state), callerSessionId: this.#callerSessionId };
    }

    async getTasks() {
        this.#load();
        return { ...this.#state.tasks };
    }

    async getAvailableTransitions() {
        this.#load();
        return {
            currentState: this.#state.state,
            transitions: TRANSITIONS[this.#state.state] || [],
        };
    }

    // --- fix-new-file-gate: ligadura validate → complete por filePath (mapa + fallback legacy) ---
    /**
     * Clave canónica de `lastValidated`. El plugin escribe paths absolutos y el
     * agente manda el path relativo (o al revés); comparar por string exacto
     * hacía que un validate reciente se viera ausente ("validate required").
     */
    _validatedKey(filePath) {
        if (!filePath) return null;
        try {
            const abs =
                filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                    ? resolve(filePath)
                    : resolve(getProjectRoot(this.#statePath), filePath);
            return process.platform === 'win32' ? abs.toLowerCase() : abs;
        } catch {
            return filePath;
        }
    }
    _getValidatedFor(filePath) {
        const lv = this.#state.lastValidated;
        if (!lv || !filePath) return null;
        const key = this._validatedKey(filePath);
        if (lv.byFile && typeof lv.byFile === 'object') {
            if (lv.byFile[filePath]) return lv.byFile[filePath];
            for (const [k, v] of Object.entries(lv.byFile)) {
                if (this._validatedKey(k) === key) return v;
            }
        }
        if (lv.filePath && this._validatedKey(lv.filePath) === key) return lv; // fallback slot legacy (single)
        return null;
    }
    async _setValidatedFor(filePath, hash, mode) {
        const prev = this.#state.lastValidated;
        let byFile = {};
        if (prev) {
            if (prev.byFile && typeof prev.byFile === 'object') byFile = { ...prev.byFile };
            else if (prev.filePath)
                byFile[prev.filePath] = { hash: prev.hash ?? null, ts: prev.ts ?? 0, mode: prev.mode ?? 'replace' };
        }
        if (filePath) byFile[filePath] = { hash: hash ?? null, ts: Date.now(), mode: mode || 'replace' };
        const keys = Object.keys(byFile);
        if (keys.length > 50) {
            keys.sort((a, b) => (byFile[a].ts || 0) - (byFile[b].ts || 0));
            for (const k of keys.slice(0, keys.length - 50)) delete byFile[k];
        }
        this.#state.lastValidated = {
            byFile,
            filePath: filePath || null,
            hash: hash ?? null,
            ts: Date.now(),
            mode: mode || 'replace',
        };
    }
    async _clearValidatedFor(filePath) {
        const lv = this.#state.lastValidated;
        if (lv && lv.byFile && typeof lv.byFile === 'object') {
            if (filePath) {
                const key = this._validatedKey(filePath);
                for (const k of Object.keys(lv.byFile)) {
                    if (k === filePath || this._validatedKey(k) === key) delete lv.byFile[k];
                }
            }
            if (Object.keys(lv.byFile).length === 0) this.#state.lastValidated = null;
            else this.#state.lastValidated = { byFile: lv.byFile, filePath: null, hash: null, ts: Date.now() };
        } else {
            this.#state.lastValidated = null;
        }
    }

    // --- O6: Validate edit with fast fingerprint + D6/D4 hard gate + 10.4 freshness ---
    async validateEdit({ oldString, newString, content, taskId, filePath } = {}) {
        this.#load();
        this.#observeFileEdit(filePath);
        if (this.#state.state !== 'EXECUTING_INLINE' && this.#state.state !== 'EXECUTING_SUBAGENTS') {
            return { outcome: 'CONFLICT', reason: `Cannot validate edit from state ${this.#state.state}` };
        }
        if (taskId && !isValidTaskId(taskId)) {
            return { outcome: 'CONFLICT', reason: `invalid taskId: ${taskId}` };
        }
        if (filePath && !isPathInsideProject(filePath, this.#statePath)) {
            return { outcome: 'CONFLICT', reason: `filePath outside projectRoot (${projectRootLabel(this.#statePath)}): ${filePath}` };
        }
        // 9.2: guard sensible en validate_edit
        if (filePath && this.isSensitiveFile(filePath) && !this.#state.allowedFiles?.[filePath]) {
            return { outcome: 'CONFLICT', reason: `BLOCKED: File ${filePath} requires check_file_access` };
        }
        // 8.5: contar edits en degraded sin confirmación auditada
        if (this.#degraded) {
            this.#state.degradedEditsCount = (this.#state.degradedEditsCount || 0) + 1;
            try {
                await this.#persist();
            } catch {}
        }
        // 10.4: validación de frescura — content debe coincidir con disco si filePath dado.
        // fix-new-file-gate: con oldString "" (intento create) no hay nada que comparar; la rama
        // create más abajo produce el error preciso (file exists vs EDITABLE).
        if (filePath && typeof content === 'string' && oldString !== '') {
            try {
                const projectRoot = getProjectRoot(this.#statePath);
                const absolutePath =
                    filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                        ? resolve(filePath)
                        : resolve(projectRoot, filePath);
                const diskContent = readFileSync(absolutePath, 'utf8');
                if (diskContent !== content) {
                    this.#state.staleContentAttempts = (this.#state.staleContentAttempts || 0) + 1;
                    await this.#persist();
                    return { outcome: 'CONFLICT', reason: 'content stale, re-read file', filePath };
                }
            } catch (e) {
                if (e.code && e.code !== 'ENOENT') {
                    // ignore ENOENT (new file), but other errors considered stale
                }
            }
        }
        // mejora-acciones-controller: hash: prefix alias for validate_edit without full content
        if (typeof content === 'string' && content.startsWith('hash:') && filePath) {
            const hashArg = content.slice(5);
            try {
                const projectRoot = getProjectRoot(this.#statePath);
                const absolutePath =
                    filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                        ? resolve(filePath)
                        : resolve(projectRoot, filePath);
                const currentHash = fastFingerprint(absolutePath);
                const _prevValidated = this._getValidatedFor(filePath);
                if (currentHash && hashArg === currentHash && _prevValidated && _prevValidated.hash === currentHash) {
                    try {
                        content = readFileSync(absolutePath, 'utf8');
                    } catch {
                        return { outcome: 'CONFLICT', reason: 'stale fingerprint', filePath };
                    }
                } else {
                    this.#state.staleContentAttempts = (this.#state.staleContentAttempts || 0) + 1;
                    await this.#persist();
                    return { outcome: 'CONFLICT', reason: 'stale fingerprint', filePath };
                }
            } catch (e) {
                return { outcome: 'CONFLICT', reason: 'hash validation failed' };
            }
        }
        // 5.3: optimization — si fastFingerprint no cambió, no re-enviar content completo
        const _optValidated = filePath ? this._getValidatedFor(filePath) : null;
        if ((typeof content !== 'string' || content.length === 0) && filePath && _optValidated) {
            try {
                const projectRoot = getProjectRoot(this.#statePath);
                const absolutePath =
                    filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                        ? resolve(filePath)
                        : resolve(projectRoot, filePath);
                const currentHash = fastFingerprint(absolutePath);
                if (currentHash && currentHash === _optValidated.hash) {
                    try {
                        const diskContent = readFileSync(absolutePath, 'utf8');
                        content = diskContent;
                    } catch {}
                }
            } catch {}
        }
        // fix-new-file-gate: modo create — oldString "" + archivo inexistente en disco
        if (typeof oldString === 'string' && oldString === '' && typeof newString === 'string' && filePath) {
            if (newString.length === 0) {
                return { outcome: 'CONFLICT', reason: 'newString required for create' };
            }
            try {
                const projectRoot = getProjectRoot(this.#statePath);
                const absolutePath =
                    filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                        ? resolve(filePath)
                        : resolve(projectRoot, filePath);
                if (existsSync(absolutePath)) {
                    return { outcome: 'CONFLICT', reason: 'file exists, use replace mode', filePath };
                }
            } catch {
                return { outcome: 'CONFLICT', reason: 'create validation failed', filePath };
            }
            await this._setValidatedFor(filePath, null, 'create');
            try {
                await this.#persist();
            } catch {}
            return { outcome: 'EDITABLE', taskId, mode: 'create' };
        }
        if (typeof content !== 'string' || typeof oldString !== 'string' || typeof newString !== 'string') {
            return { outcome: 'CONFLICT', reason: 'Missing required fields: content, oldString, newString' };
        }
        if (oldString.length === 0) {
            return { outcome: 'CONFLICT', reason: 'oldString cannot be empty' };
        }
        // Trivial idempotency: identical strings → nothing to do
        if (oldString === newString) {
            return { outcome: 'ALREADY_APPLIED', taskId, reason: 'oldString and newString are identical' };
        }
        // Count occurrences of oldString in content
        let oldCount = 0;
        let idx = 0;
        while ((idx = content.indexOf(oldString, idx)) !== -1) {
            oldCount++;
            idx += oldString.length;
        }
        // If oldString not found, check if newString is already present (edit was already applied)
        if (oldCount === 0) {
            if (content.includes(newString)) {
                return {
                    outcome: 'ALREADY_APPLIED',
                    taskId,
                    reason: 'oldString not found but newString is present — edit was already applied',
                };
            }
            return { outcome: 'CONFLICT', reason: 'oldString not found in content — file was modified externally' };
        }
        if (oldCount > 1) {
            return {
                outcome: 'CONFLICT',
                reason: `oldString found ${oldCount} times — need more context to disambiguate`,
            };
        }
        // oldString found exactly once → safe to replace
        // 10.5: ligadura validate → complete
        try {
            const projectRoot = getProjectRoot(this.#statePath);
            const absolutePath = filePath
                ? filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                    ? resolve(filePath)
                    : resolve(projectRoot, filePath)
                : null;
            const hash = absolutePath ? fastFingerprint(absolutePath) : null;
            await this._setValidatedFor(filePath || null, hash, 'replace');
            await this.#persist();
        } catch {}
        return { outcome: 'EDITABLE', taskId };
    }

    /**
     * Marks a task as completed and records a file fingerprint.
     * Only valid in EXECUTING_INLINE or EXECUTING_SUBAGENTS states.
     */
    async completeTask({ taskId, filePath, fileHash } = {}) {
        this.#load();
        this.#observeFileEdit(filePath);
        const denied = await this.#foreignOwnerError('complete_task');
        if (denied) return denied;
        if (this.#state.state !== 'EXECUTING_INLINE' && this.#state.state !== 'EXECUTING_SUBAGENTS') {
            return this.#makeError(`Cannot complete task from state ${this.#state.state}`, 'complete_task');
        }
        if (!taskId) return { error: 'taskId is required' };
        if (!isValidTaskId(taskId)) return { error: 'invalid taskId: must match /^[a-zA-Z0-9-_.\/:]+$/', taskId };
        if (filePath && !isPathInsideProject(filePath, this.#statePath)) {
            return { error: `filePath outside projectRoot (${projectRootLabel(this.#statePath)}): ${filePath}`, filePath };
        }
        // 9.2: guard de credenciales — rechazar sensibles sin ALLOW
        if (filePath && this.isSensitiveFile(filePath) && !this.#state.allowedFiles?.[filePath]) {
            return { error: `BLOCKED: File ${filePath} requires check_file_access`, filePath };
        }
        if (!this.#state.tasks) this.#state.tasks = {};

        // O6: Use fast fingerprint if no hash provided (absoluto vía projectRoot)
        const effectiveHash = fileHash || (filePath ? fingerprintFor(filePath, this.#statePath) : null);
        // 1.6: fingerprint obligatorio si archivo existe
        if (filePath) {
            const existsCheck = fingerprintFor(filePath, this.#statePath);
            if (existsCheck && !effectiveHash) {
                return { error: 'fingerprint required: file exists but fileHash is null' };
            }
        }
        // harden-task-integrity 2.2: hard gate unificado (new files eximidos) — antes INLINE hard vs SUBAGENTS WARN
        // Generico: test: tasks no requieren archivo nuevo (son verificaciones de comportamiento)
        const verifEarly = this.#state.taskVerifications?.[taskId];
        const isTestTaskEarly = verifEarly && verifEarly.trim().startsWith('test:');
        // task-verification-integrity D2: un filePath que no existe no puede quedar COMPLETED.
        // Antes se aceptaba con fileHash:null y verifyIntegrity lo salteaba -> fantasma invisible.
        // Sin excepción por tipo de task: un path declarado debe existir; una task `test:` no
        // necesita declarar filePath (y si lo declara, ese archivo ya se creó antes de completarla).
        if (filePath) {
            const absPath =
                filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
                    ? resolve(filePath)
                    : resolve(getProjectRoot(this.#statePath), filePath);
            if (!existsSync(absPath)) {
                return { error: `filePath does not exist: ${filePath}`, taskId, filePath };
            }
        }
        const isNewFile = !!(
            isTestTaskEarly ||
            (filePath &&
                !this.#state.fileFingerprints?.[filePath] &&
                !Object.values(this.#state.tasks || {}).some((t) => t.filePath === filePath))
        );
        // fix-new-file-gate: ligadura por-archivo (create o replace); se consume solo ese path
        const _ligadura = filePath ? this._getValidatedFor(filePath) : this.#state.lastValidated;
        if (!_ligadura) {
            if (!isNewFile) {
                return {
                    error: 'validate required',
                    outcome: 'CONFLICT',
                    reason: `complete_task without prior validate_edit for ${filePath || taskId} — hard gate (new files eximidos)`,
                };
            }
            this.#state.completeWithoutValidateCount = (this.#state.completeWithoutValidateCount || 0) + 1;
            await this.#audit(
                'WARN',
                'complete_without_validate',
                `complete_task without prior validate_edit for ${filePath || taskId}${isNewFile ? ' (new file, WARN not BLOCK)' : ''}`
            );
        } else {
            await this._clearValidatedFor(filePath);
        }

        // --- Generico: verificar task antes de marcar completa (evita invento)
        const verifForComplete = this.#state.taskVerifications?.[taskId];
        if (verifForComplete) {
            const vres = await this.verifyTask({ taskId, filePath });
            if (!vres.ok) {
                await this.#audit(
                    'WARN',
                    'verification_failed',
                    `task ${taskId} verification failed: ${verifForComplete}`
                );
                return {
                    error: `verification failed for ${taskId}: ${verifForComplete} — ${vres.reason || `not found in ${vres.fileHint || filePath || 'unknown file'}`}`,
                    taskId,
                    verification: verifForComplete,
                    verificationFailed: true,
                    vres,
                };
            }
        }

        this.#state.tasks[taskId] = {
            status: 'COMPLETED',
            completedAt: new Date().toISOString(),
            filePath: filePath || null,
            fileHash: effectiveHash,
        };
        if (filePath && effectiveHash) {
            if (!this.#state.fileFingerprints) this.#state.fileFingerprints = {};
            this.#state.fileFingerprints[filePath] = effectiveHash;
        }
        this.#trimTasks();
        const totalCompleted = Object.keys(this.#state.tasks).filter(
            (k) => this.#state.tasks[k].status === 'COMPLETED'
        ).length;
        // C2: checkpoint count-based cada 3er complete_task — mismo persist, sin escritura extra
        // 1.8: preservación de handoff manual reciente (<60s) con pendingTasks distintos
        if (totalCompleted % 3 === 0) {
            const pendingForHandoff = Array.isArray(this.#state.expectedTasks)
                ? this.#state.expectedTasks.filter(
                      (id) => !this.#state.tasks[id] || this.#state.tasks[id].status !== 'COMPLETED'
                  )
                : [];
            const existing = this.#state.lastHandoff;
            const isRecentManual =
                existing &&
                Date.now() - existing.ts < 60000 &&
                existing.summary &&
                !existing.summary.startsWith('Checkpoint auto');
            let shouldOverwrite = true;
            if (isRecentManual) {
                const existingPending = existing.pendingTasks || [];
                const isDistinct =
                    pendingForHandoff.length !== existingPending.length ||
                    pendingForHandoff.some((id) => !existingPending.includes(id));
                if (isDistinct && existingPending.length > 0) {
                    shouldOverwrite = false;
                }
            }
            if (shouldOverwrite) {
                this.#state.lastHandoff = {
                    ts: Date.now(),
                    summary: `Checkpoint auto: ${totalCompleted} tasks completadas`,
                    nextSteps: pendingForHandoff.length ? [`Continuar con ${pendingForHandoff.join(', ')}`] : [],
                    pendingTasks: pendingForHandoff,
                };
            }
        }
        await this.#persist();
        await this.#audit('EXECUTING', 'complete_task', `taskId=${taskId}`);
        return {
            taskId,
            status: 'COMPLETED',
            totalCompleted,
        };
    }

    /**
     * Refresh honesto sin churn: re-sincroniza fingerprints con disco tras refino
     * post-complete. Vale para SPEC y DIRECT, en EXECUTING_INLINE, EXECUTING_SUBAGENTS
     * y SPECIFICATION. No exige oldString/newString ni reeditar.
     */
    async refreshFingerprint({ filePath, taskId } = {}) {
        this.#load();
        const allowed = ['EXECUTING_INLINE', 'EXECUTING_SUBAGENTS', 'SPECIFICATION'];
        if (!allowed.includes(this.#state.state)) {
            return { error: `Cannot refresh fingerprint from state ${this.#state.state}`, ok: false };
        }
        if (taskId && !isValidTaskId(taskId)) return { error: `invalid taskId: ${taskId}`, ok: false };
        let target = filePath || null;
        if (!target && taskId && this.#state.tasks?.[taskId]?.filePath) {
            target = this.#state.tasks[taskId].filePath;
        }
        if (!target) return { error: 'filePath or taskId with file is required', ok: false };
        if (!isPathInsideProject(target, this.#statePath)) {
            return { error: `filePath outside projectRoot (${projectRootLabel(this.#statePath)}): ${target}`, ok: false, filePath: target };
        }
        if (this.isSensitiveFile(target) && !this.#state.allowedFiles?.[target]) {
            return { error: `BLOCKED: File ${target} requires check_file_access`, ok: false, filePath: target };
        }
        const projectRoot = getProjectRoot(this.#statePath);
        const abs =
            target.startsWith('/') || /^[A-Za-z]:/.test(target) ? resolve(target) : resolve(projectRoot, target);
        if (!existsSync(abs)) return { error: `file not found: ${target}`, ok: false, filePath: target };
        const current = fingerprintFor(target, this.#statePath);
        if (!current) return { error: `cannot fingerprint: ${target}`, ok: false, filePath: target };
        const updatedTasks = [];
        if (!this.#state.fileFingerprints) this.#state.fileFingerprints = {};
        this.#state.fileFingerprints[target] = current;
        if (taskId && this.#state.tasks?.[taskId]) {
            this.#state.tasks[taskId].fileHash = current;
            if (!this.#state.tasks[taskId].filePath) this.#state.tasks[taskId].filePath = target;
            updatedTasks.push(taskId);
        }
        for (const [tid, info] of Object.entries(this.#state.tasks || {})) {
            if (info.filePath === target && !updatedTasks.includes(tid)) {
                info.fileHash = current;
                updatedTasks.push(tid);
            }
        }
        await this.#persist();
        await this.#audit(
            'EXECUTING',
            'refresh_fingerprint',
            `filePath=${target} tasks=${updatedTasks.join(',') || '-'}`
        );
        return { ok: true, filePath: target, fingerprint: current, updatedTasks };
    }

    async verifyTask({ taskId, filePath: filePathParam } = {}) {
        this.#load();
        if (!taskId) return { error: 'taskId required' };
        const verif = this.#state.taskVerifications?.[taskId];
        if (!verif) {
            // verifiable-task-closeout 3.2: un run rastreado no-Level 0 exige declaración.
            const trackedRequiresChecks = !!this.#state.closeoutRun && !!this.#state.level && this.#state.level !== '0';
            if (trackedRequiresChecks) {
                return {
                    ok: false,
                    taskId,
                    reason: 'no verification defined for tracked Level 1+ run — declarala con "— verificar:" en tasks.md',
                };
            }
            return { ok: true, taskId, reason: 'no verification defined' };
        }
        try {
            const info = this.#state.tasks[taskId];
            // Try filePath from param, task, or verification prefix
            let needle = verif.trim();
            let fileHint = filePathParam || null;
            if (needle.startsWith('codegraph:')) {
                needle = needle.slice('codegraph:'.length).trim();
                fileHint = fileHint || info?.filePath || null;
            } else if (needle.startsWith('file:')) {
                const rest = needle.slice('file:'.length).trim();
                // file:path contiene string  -> split
                const parts = rest.split('contiene');
                needle = (parts[1] || parts[0] || '').trim();
                const parsedPath = (parts[0] || '').trim();
                if (parsedPath) fileHint = parsedPath;
                else fileHint = fileHint || info?.filePath || null;
                if (!needle) needle = rest;
            } else if (needle.startsWith('test:')) {
                // test-verification-execution: evidencia real registrada por el plugin
                // (exit + timestamp). Nunca "assumed ok"; el comando debe coincidir exacto.
                const cmd = needle.slice('test:'.length).trim();
                const ev = findTestEvidence({
                    runs: this.#state.shellRuns,
                    cmd,
                    lastMutationTs: this.#state.lastMutationTs,
                });
                if (!this.#state.taskVerificationResults) this.#state.taskVerificationResults = {};
                this.#state.taskVerificationResults[taskId] = {
                    ok: ev.ok,
                    verif,
                    reason: ev.reason,
                    // Copia plana, NO la referencia de shellRuns: el serializador seguro
                    // marca referencias repetidas como "[Circular]" y corrompería la
                    // evidencia persistida (bug detectado por el test de integración).
                    run: ev.run
                        ? {
                              cmd: ev.run.cmd,
                              exit: ev.run.exit,
                              ts: ev.run.ts,
                              ...(ev.run.maskedExit ? { maskedExit: true } : {}),
                          }
                        : null,
                    ts: Date.now(),
                };
                await this.#persist();
                return { ok: ev.ok, taskId, verif, command: cmd, reason: ev.reason, run: ev.run };
            }
            // Generic: check file content contains needle
            let content = null;
            let checkPath = fileHint || info?.filePath || filePathParam || null;
            if (checkPath) {
                const abs =
                    checkPath.startsWith('/') || /^[A-Za-z]:/.test(checkPath)
                        ? resolve(checkPath)
                        : resolve(getProjectRoot(this.#statePath), checkPath);
                if (existsSync(abs)) {
                    try {
                        content = readFileSync(abs, 'utf-8');
                    } catch {}
                }
            }
            let ok = false;
            if (content && needle && content.includes(needle)) ok = true;
            else if (!checkPath && needle) {
                // No file hint, search in any task file? For generic, require filePath
                ok = false;
            }
            if (!this.#state.taskVerificationResults) this.#state.taskVerificationResults = {};
            this.#state.taskVerificationResults[taskId] = { ok, verif, needle, fileHint: checkPath, ts: Date.now() };
            await this.#persist();
            return { ok, taskId, verif, needle, fileHint: checkPath, found: ok };
        } catch (e) {
            return { ok: false, taskId, verif, error: e.message };
        }
    }

    /**
     * Public flush — SYNCHRONOUS on purpose: SIGINT/SIGTERM handlers cannot await
     * (Node does not wait for async shutdown work). Drains the audit buffer into
     * state and runs a best-effort sync persist with a single non-spinning lock
     * attempt; skips persisting if another process currently holds the lock.
     */
    flush() {
        if (this.#auditBuffer.length > 0 && this.#state) {
            if (!this.#state.audit) this.#state.audit = [];
            for (const e of this.#auditBuffer) {
                if (!e.id) e.id = `aud-${e.ts}-${this.#state.auditSeq++}`;
                if (e.reasoning && SENSITIVE_REDACT_RE.test(e.reasoning))
                    e.reasoning = e.reasoning.replace(SENSITIVE_REDACT_RE, '[REDACTED]');
            }
            this.#state.audit.push(...this.#auditBuffer);
            const retention = getAuditRetentionSafe();
            if (this.#state.audit.length > retention) this.#state.audit = this.#state.audit.slice(-retention);
            this.#auditBuffer = [];
        }
        // T1: final persist path kept synchronous for graceful shutdown (+ D2 stale-aware 15s)
        if (!this.#statePath || !this.#state || !this.#loaded) return;
        try {
            // D2: replicate staleWindow logic sync — check timestamp before acquiring
            try {
                const tsRaw = readFileSync(this.#lockHeartbeatPath, 'utf8');
                const age = Date.now() - parseInt(tsRaw, 10);
                if (!Number.isNaN(age) && age >= 15000) {
                    try {
                        unlinkSync(this.#lockPidPath);
                    } catch {}
                    try {
                        unlinkSync(this.#lockHeartbeatPath);
                    } catch {}
                    this.#lockOwner = false;
                } else if (!Number.isNaN(age) && age < 15000) {
                    try {
                        const pidRaw = readFileSync(this.#lockPidPath, 'utf8').trim();
                        if (pidRaw !== String(process.pid)) return;
                    } catch {}
                }
            } catch {}
            try {
                writeFileSync(this.#lockPidPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
            } catch (e) {
                if (e && e.code === 'EEXIST') {
                    try {
                        const tsRaw2 = readFileSync(this.#lockHeartbeatPath, 'utf8');
                        const age2 = Date.now() - parseInt(tsRaw2, 10);
                        if (!Number.isNaN(age2) && age2 >= 15000) {
                            try {
                                unlinkSync(this.#lockPidPath);
                            } catch {}
                            try {
                                unlinkSync(this.#lockHeartbeatPath);
                            } catch {}
                            writeFileSync(this.#lockPidPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
                        } else return;
                    } catch {
                        return;
                    }
                } else throw e;
            }
            try {
                writeFileSync(this.#lockPidPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
                this.#heartbeatLock();
                this.#lockOwner = true;
            } catch {}
            const serialized = safeJsonStringify(this.#state, true);
            const tmp = this.#statePath + '.tmp.' + process.pid;
            writeFileSync(tmp, serialized, 'utf8');
            renameSync(tmp, this.#statePath);
            this.#releaseLock();
        } catch {
            /* shutdown persist is best-effort */
        }
    }
}

const statePath = resolve(process.env.OSTACKY_STATE_PATH || join(process.cwd(), '.opencode', 'ostacky-state.json'));
const controller = new OstackyController({ statePath });
controller.setFileEditObserver((filePath) => {
    if (process.env.OSTACKY_SESSION_SLOTS === 'off') return;
    const sid = controller.callerSessionId;
    if (!sid) return;
    const minutes = Number(process.env.OSTACKY_CONCURRENT_EDIT_WINDOW_MIN);
    const windowMs = (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60_000;
    const warnings = noteFileEdit(dirname(statePath), sid, filePath, Date.now(), windowMs);
    for (const w of warnings) {
        controller.pushNotice(
            `WARN concurrent_edit: ${w.file} lo editó hace ${w.minutesAgo} min "${w.otherName}" (request ${w.otherRequestId ?? 'sin request'}). No bloquea: coordiná antes de seguir.`
        );
    }
});

/**
 * Wraps an async tool handler to ALWAYS return a response (even on error).
 * Without this, an unhandled exception in any tool handler leaves the LLM
 * waiting forever — the root cause of agent freezes.
 * Supports configurable retry with exponential backoff for transient failures.
 * @param {Function} fn - The tool handler function
 * @param {Object} options - Retry options
 * @param {number} options.maxRetries - Maximum retry attempts (default: 0)
 * @param {number} options.baseTimeout - Base timeout in ms (default: 5000)
 */
/**
 * Extrae el sessionId de OpenCode del contexto del request.
 * OpenCode lo manda como `_meta["ai.opencode/sessionID"]` en cada tools/call
 * (aplica a tools directos y a Code Mode; puede faltar → degradamos a null,
 * y con null NO se aplica guard de ownership para no romper clientes viejos).
 */
function extractCallerSessionId(ctx) {
    try {
        const meta = ctx && ctx.mcpReq && ctx.mcpReq._meta;
        if (meta && typeof meta === 'object') {
            const v = meta['ai.opencode/sessionID'];
            if (typeof v === 'string' && v) return v;
        }
    } catch {}
    // Fallback: sessionId del transporte (stdio → puede ser único por proceso,
    // NO por sesión de OpenCode; por eso es solo fallback).
    try {
        if (ctx && typeof ctx.sessionId === 'string' && ctx.sessionId) return ctx.sessionId;
    } catch {}
    return null;
}

/**
 * Título visible de una sesión. OpenCode no lo manda en _meta (solo ai.opencode/sessionID),
 * así que se consulta con `opencode session list --format json`. Éxitos se cachean por proceso;
 * fallos se reintentan tras 60 s para no lanzar un subproceso en cada tool call.
 */
const sessionTitleCache = new Map(); // sid -> { title, at }
const SESSION_TITLE_MISS_TTL_MS = 60_000;
function sessionTitleFor(sid) {
    if (!sid) return null;
    const hit = sessionTitleCache.get(sid);
    if (hit && (hit.title || Date.now() - hit.at < SESSION_TITLE_MISS_TTL_MS)) return hit.title;
    let title = null;
    try {
        const out = execFileSync('opencode', ['session', 'list', '--format', 'json', '-n', '200'], {
            encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
        });
        title = parseSessionListTitle(out, sid);
    } catch {}
    sessionTitleCache.set(sid, { title, at: Date.now() });
    return title;
}

/** Nombre a mostrar: título de la sesión, o changeId/requestId si no hay título. */
function displayNameOf(c) {
    return c.sessionName || c.changeId || c.requestId || 'sesión sin nombre';
}

/**
 * Asigna/valida el slot de la sesión del caller antes de cada tool call (session-state-files).
 * Devuelve { block } si la tool no debe ejecutarse (pregunta al usuario o sesión sustituida),
 * y { notice } con avisos de capacidad para adjuntar a la respuesta.
 * Sin identidad de caller (clientes legacy) o con OSTACKY_SESSION_SLOTS=off: no aplica.
 */
function bindCallerSlot(params, ctx) {
    if (process.env.OSTACKY_SESSION_SLOTS === 'off') return { block: null, notice: [] };
    const sid = controller.callerSessionId;
    if (!sid) return { block: null, notice: [] };
    const cfg = parsePoolConfig(process.env);
    const opencodeDir = dirname(statePath);
    const res = bindSession({
        opencodeDir,
        sessionId: sid,
        sessionName: sessionTitleFor(sid),
        now: Date.now(),
        cfg,
        legacyStatePath: statePath,
        replaceSlot: (params && params.replaceSlot) || null,
        allowOverflow: !!(params && params.allowExtension),
    });
    if (res.kind === 'blocked') return { block: { error: `BLOCKED: ${res.reason}` }, notice: [], auditEvents: [] };
    if (res.kind === 'ask') {
        const now = Date.now();
        return {
            block: {
                conflict: true,
                question: 'slot_capacity',
                notify: res.notify,
                message:
                    'Pregunta al usuario antes de continuar: confirmar sustitución (replaceSlot), confirmar extensión del pool (allowExtension) o esperar a que termine una sesión activa. No cambies nada sin respuesta.',
                candidates: res.candidates.map((c) => ({
                    slot: c.slot,
                    name: displayNameOf(c),
                    changeId: c.changeId ?? null,
                    state: c.state ?? null,
                    active: isActiveSlot(c, now, cfg),
                    lastActivityMinutesAgo: Math.round((now - (c.lastUsedAt || 0)) / 60000),
                })),
            },
            notice: [],
            auditEvents: [],
        };
    }
    controller.rebindStatePath(res.statePath);
    return { block: null, notice: res.notify, auditEvents: res.auditEvents ?? [] };
}

// ── Cola in-process (fix-consume-race-lock) ──────────────────────────────────
// Code Mode emite varias tools en paralelo DENTRO del mismo proceso MCP y
// `#state` es un único objeto compartido. Un `reloadFresh()` concurrente (p.ej.
// un `get_state` en el mismo batch) reemplazaba `#state` mientras otro handler
// tenía una transición en vuelo: el `#persist` serializaba el snapshot viejo y
// el `consume_*` se perdía. El disco quedaba en `*_PENDING` y el agente volvía
// a preguntar DIRECT/SPEC e INLINE/SUBAGENT. Serializar restaura el invariante
// "un read-modify-write a la vez" también in-process.
let opQueue = Promise.resolve();

export function serializeOp(run) {
    const next = opQueue.then(run, run);
    opQueue = next.then(
        () => {},
        () => {}
    );
    return next;
}

function safeHandler(fn, options = {}) {
    const { maxRetries = 0, baseTimeout = 5000 } = options;

    return (params, ctx) => serializeOp(async () => {
        // ── multi-sesión: identidad + estado fresco + lock por operación ──
        // 1) sessionId del caller (de `_meta`), 2) lock durante TODO el
        // read-modify-write, 3) re-lectura fresca DENTRO del lock: leer antes de
        // tomarlo dejaba una ventana donde otro proceso escribía y el persist
        // posterior revertía esa escritura (lost update).
        let heldLock = false;
        let slotGate = { block: null, notice: [], auditEvents: [] };
        controller.takeNotices();
        try {
            controller.setCallerSession(extractCallerSessionId(ctx));
            slotGate = bindCallerSlot(params, ctx);
        } catch (error) {
            return { content: [{ type: 'text', text: safeJsonStringify({ error: `BLOCKED: no se pudo asignar slot de sesión: ${String(error?.message || error)}` }) }] };
        }
        if (slotGate.block) return { content: [{ type: 'text', text: safeJsonStringify(slotGate.block) }] };
        try {
            heldLock = await controller.beginWrite();
            controller.reloadFresh();
        } catch {}
        if (slotGate.auditEvents?.length) {
            try {
                await controller.recordPoolAuditEvents(slotGate.auditEvents);
            } catch {}
        }
        const endOp = () => {
            if (!heldLock) return;
            heldLock = false;
            try {
                controller.endWrite();
            } catch {}
        };
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            const currentTimeout = baseTimeout * Math.pow(1.5, attempt);
            const start = Date.now();
            try {
                const result = await Promise.race([
                    fn(params, ctx),
                    new Promise((_, reject) =>
                        setTimeout(() => reject(new Error(`timeout ${currentTimeout}ms`)), currentTimeout)
                    ),
                ]);
                const duration = Date.now() - start;
                try {
                    await controller._recordToolDuration(duration);
                } catch {}
                // Flush si el handler mutó el estado sin persistir (audit buffer, ownership…)
                try {
                    await controller.persistIfDirty();
                } catch {}
                // Update heartbeat on successful completion
                controller.updateHeartbeat();
                // Resumen de la request en el índice compartido (lista de candidatas y avisos).
                const sidNow = controller.callerSessionId;
                if (sidNow && process.env.OSTACKY_SESSION_SLOTS !== 'off') {
                    try {
                        recordRequestSummary(dirname(statePath), sidNow, controller.stateSummary(), Date.now());
                    } catch {}
                }
                endOp();
                const notices = controller.takeNotices();
                let out = slotGate.notice.length && result && typeof result === 'object' ? { ...result, slotNotice: slotGate.notice } : result;
                if (notices.length && out && typeof out === 'object') out = { ...out, concurrentEdit: notices };
                return { content: [{ type: 'text', text: safeJsonStringify(out) }] };
            } catch (error) {
                const isTimeout = error && error.message && error.message.includes('timeout');
                const isNetworkError =
                    error && error.code && ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'].includes(error.code);
                const isRetryable = isTimeout || isNetworkError;

                if (isRetryable && attempt < maxRetries) {
                    const backoff = 200 * Math.pow(2, attempt);
                    log('warn:tool_retry', {
                        tool: fn.name || 'anonymous',
                        attempt: attempt + 1,
                        maxRetries,
                        error: error.message,
                        backoff,
                    });
                    await sleep(backoff);
                    continue; // retry
                }

                if (isTimeout) {
                    log('warn:tool_timeout', { tool: fn.name || 'anonymous', durationMs: currentTimeout });
                    try {
                        await controller._recordToolTimeout();
                    } catch {}
                    endOp();
                    return {
                        content: [
                            {
                                type: 'text',
                                text: safeJsonStringify({ error: `timeout ${currentTimeout}ms`, degraded: true }),
                            },
                        ],
                        isError: true,
                    };
                }

                log('tool:error', {
                    name: fn.name || 'anonymous',
                    error: error.message,
                    stack: error.stack,
                });
                endOp();
                return {
                    content: [{ type: 'text', text: safeJsonStringify({ error: error.message }) }],
                    isError: true,
                };
            }
        }
        });
}

const server = new McpServer({
    name: 'ostacky-controller',
    version: '0.11.8',
});

server.registerTool(
    'start_request',
    {
        description: 'Start or resume request',
        inputSchema: z.object({
            requestId: z.string().optional().describe('Unique request ID'),
            changeId: z.string().optional().describe('Optional change ID for OpenSpec tracking'),
            force: z.boolean().optional().describe('Force reset even if work in progress (default: false)'),
            replaceSlot: z.string().optional().describe('Confirmación del usuario: slot a sustituir (ej. pool-03)'),
            allowExtension: z.boolean().optional().describe('Confirmación del usuario: crear slot de extensión con 10 sesiones activas'),
        }),
    },
    safeHandler(async ({ requestId, changeId, force }) => {
        log('tool:start_request', { force: !!force });
        return await controller.startRequest({ requestId, changeId, force: !!force });
    })
);

server.registerTool(
    'request_clarification',
    {
        description: 'Request clarification',
        inputSchema: z.object({
            question: z.string().optional().describe('The clarification question'),
        }),
    },
    safeHandler(async ({ question }) => {
        log('tool:request_clarification');
        return await controller.requestClarification({ question });
    })
);

server.registerTool(
    'record_clarification',
    {
        description: 'Record clarification',
        inputSchema: z.object({}),
    },
    safeHandler(async () => {
        log('tool:record_clarification');
        return await controller.recordClarification();
    })
);

server.registerTool(
    'record_discovery',
    {
        description: 'Record discovery (level)',
        inputSchema: z.object({
            level: z.enum(['0', '0+1', '1+']).describe('Impact level'),
            routeDecisionId: z.string().optional().describe('Unique route decision ID'),
            snapshot: z.any().optional().describe('Optional CodeGraph snapshot (auto-compressed)'),
        }),
    },
    safeHandler(async ({ level, routeDecisionId, snapshot }) => {
        log('tool:record_discovery', { level });
        return await controller.recordDiscovery({ level, routeDecisionId, snapshot });
    })
);

server.registerTool(
    'consume_route_decision',
    {
        description: 'Consume route decision (SPEC/DIRECT)',
        inputSchema: z.object({
            decisionId: z.string().describe('Route decision ID from record_discovery'),
            choice: z.enum(['SPEC', 'DIRECT']).describe('Route choice'),
        }),
    },
    safeHandler(async ({ decisionId, choice }) => {
        log('tool:consume_route_decision', { choice });
        return await controller.consumeRouteDecision({ decisionId, choice });
    })
);

server.registerTool(
    'spec_complete',
    {
        description: 'Spec complete',
        inputSchema: z.object({}),
    },
    safeHandler(async () => {
        log('tool:spec_complete');
        return await controller.specComplete();
    })
);

server.registerTool(
    'record_execution_analysis',
    {
        description: 'Record execution analysis',
        inputSchema: z.object({
            executionDecisionId: z.string().optional().describe('Unique execution decision ID'),
            snapshot: z.any().optional().describe('Execution analysis snapshot'),
        }),
    },
    safeHandler(async ({ executionDecisionId, snapshot }) => {
        log('tool:record_execution_analysis');
        return await controller.recordExecutionAnalysis({ executionDecisionId, snapshot });
    })
);

server.registerTool(
    'consume_execution_decision',
    {
        description: 'Consume execution decision (INLINE/SUBAGENT)',
        inputSchema: z.object({
            decisionId: z.string().describe('Execution decision ID from record_execution_analysis'),
            mode: z.enum(['INLINE', 'SUBAGENT_DRIVEN']).describe('Execution mode'),
        }),
    },
    safeHandler(async ({ decisionId, mode }) => {
        log('tool:consume_execution_decision', { mode });
        return await controller.consumeExecutionDecision({ decisionId, mode });
    })
);

server.registerTool(
    'refresh_decision',
    {
        description:
            'Regenerate fresh decision IDs within the current PENDING state (recovery when the user approved but consume keeps failing with stale IDs; executes nothing)',
        inputSchema: z.object({}),
    },
    safeHandler(async () => {
        log('tool:refresh_decision');
        return await controller.refreshDecision();
    })
);

server.registerTool(
    'implementation_complete',
    {
        description:
            'Mark implementation as complete. Transitions to SYNC only with outcome checks_passed/not_required. With blocking evidence and {force:true} + explicit user confirmation it audits forced_unverified and does NOT transition or close.',
        inputSchema: z.object({
            force: z
                .boolean()
                .optional()
                .describe('Audit forced_unverified (does NOT close the run); requires explicit user confirmation in a new user message'),
        }),
    },
    safeHandler(async ({ force }) => {
        log('tool:implementation_complete', { force: !!force });
        return await controller.implementationComplete({ force: !!force });
    })
);

server.registerTool(
    'sync_complete',
    {
        description: 'Sync complete',
        inputSchema: z.object({}),
    },
    safeHandler(async () => {
        log('tool:sync_complete');
        return await controller.syncComplete();
    })
);

server.registerTool(
    'block',
    {
        description: 'Block',
        inputSchema: z.object({
            reason: z.string().optional().describe('Reason for blocking'),
        }),
    },
    safeHandler(async ({ reason }) => {
        log('tool:block');
        return await controller.block({ reason });
    })
);

server.registerTool(
    'replan',
    {
        description: 'Replan',
        inputSchema: z.object({
            reason: z.string().optional().describe('Reason for replanning'),
        }),
    },
    safeHandler(async ({ reason }) => {
        log('tool:replan');
        return await controller.replan({ reason });
    })
);

server.registerTool(
    'set_expected_tasks',
    {
        description:
            'Register expected task IDs for the integrity gate (controller as source of truth). Non-destructive: never overwrites existing checks for the same task IDs, so order vs record_execution_analysis does not matter. Pass taskVerifications to declare checks or repair a stuck EXECUTING_INLINE run.',
        inputSchema: z.object({
            taskIds: z.array(z.string()).optional().describe('Array of expected task IDs'),
            taskCount: z.number().optional().describe('Fallback count when IDs not available'),
            taskVerifications: z
                .record(z.string(), z.string())
                .optional()
                .describe('Map taskId -> declared check (file:<path> contiene <str> | codegraph:<Symbol> | test:<cmd>)'),
        }),
    },
    safeHandler(async ({ taskIds, taskCount, taskVerifications }) => {
        log('tool:set_expected_tasks', { count: taskIds?.length ?? taskCount });
        return await controller.setExpectedTasks({ taskIds, taskCount, taskVerifications });
    })
);

server.registerTool(
    'verify_integrity',
    {
        description:
            'Verify execution integrity: pending tasks, stale fingerprints, declared-check failures (incl. sin verificación declarada) and missing blind review — mirrors the closeout gate. Use before implementation_complete.',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            log('tool:verify_integrity');
            return await controller.verifyIntegrity();
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'record_review',
    {
        description:
            'Record blind-reviewer evidence (task-correctness-review-gate). Only in EXECUTING_*. Blocking findings require specRef+codeRef; without specRef severity caps at low.',
        inputSchema: z.object({
            verdict: z.enum(['pass', 'findings']).describe('Reviewer verdict'),
            findings: z
                .array(
                    z.object({
                        severity: z.enum(['critical', 'high', 'medium', 'low']),
                        kind: z.string().optional().describe('Optional kind, e.g. spec_ambiguity'),
                        specRef: z.string().optional().describe('Spec citation (file:section) — required to block'),
                        codeRef: z.string().optional().describe('Code citation (file:line) — always required'),
                        detail: z.string().describe('One-sentence finding'),
                    })
                )
                .optional()
                .describe('Reviewer findings'),
            checklist: z
                .array(z.string())
                .optional()
                .describe('Frozen checklist items built from the spec before reading code — required non-empty for pass when reviewRequired'),
        }),
    },
    safeHandler(async ({ verdict, findings, checklist }) => {
        log('tool:record_review', { verdict });
        return await controller.recordReview({ verdict, findings, checklist });
    })
);

server.registerTool(
    'get_audit',
    {
        description: 'Get audit (paginated)',
        inputSchema: z.object({
            limit: z.number().optional().describe('Max entries (default 20)'),
            offset: z.number().optional().describe('Offset from end (default 0)'),
            phase: z.string().optional().describe('Filter by phase (e.g. WARN, ROUTE_DECISION_PENDING)'),
            since: z.number().optional().describe('Filter by timestamp >= since'),
        }),
    },
    safeHandler(
        async ({ limit, offset, phase, since }) => {
            log('tool:get_audit', { limit, offset, phase, since });
            return await controller.getAudit({ limit, offset, phase, since });
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'get_metrics',
    {
        description: 'Get metrics',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            log('tool:get_metrics');
            return await controller.getMetrics();
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'record_user_confirmation',
    {
        description:
            'Record user confirmation with decisionId and literal text. Required for force and human-in-the-loop gates.',
        inputSchema: z.object({
            decisionId: z.string().describe('Decision ID from pending state'),
            confirmationText: z.string().describe('Literal user confirmation text'),
        }),
    },
    safeHandler(async ({ decisionId, confirmationText }) => {
        log('tool:record_user_confirmation', { decisionId });
        return await controller.recordUserConfirmation({ decisionId, confirmationText });
    })
);

server.registerTool(
    'check_file_access',
    {
        description:
            '[deprecated if plugin active] Check if file is sensitive and requires ALLOW. plugin enforces when active.',
        inputSchema: z.object({
            filePath: z.string().describe('File path to check'),
            reason: z.string().optional().describe('Reason for access'),
        }),
    },
    safeHandler(async ({ filePath, reason }) => {
        log('tool:check_file_access', { filePath });
        try {
            const pluginPath = join(process.cwd(), '.opencode', 'plugins', 'ostacky-plugin.ts');
            const assetsPath = join(process.cwd(), 'assets', 'plugins', 'ostacky-plugin.ts');
            const legacyPluginPath = join(process.cwd(), '.opencode', 'plugins', 'ostacky-controller.ts');
            const legacyAssetsPath = join(process.cwd(), 'assets', 'plugins', 'ostacky-controller.ts');
            if (
                existsSync(pluginPath) ||
                existsSync(assetsPath) ||
                existsSync(legacyPluginPath) ||
                existsSync(legacyAssetsPath)
            ) {
                const res = await controller.checkFileAccess({ filePath, reason });
                return { ...res, deprecated: true, hint: 'plugin enforces' };
            }
        } catch {}
        return await controller.checkFileAccess({ filePath, reason });
    })
);

server.registerTool(
    'consume_file_access_decision',
    {
        description: 'Consume file access decision',
        inputSchema: z.object({
            decisionId: z.string().describe('Decision ID from check_file_access'),
            choice: z.enum(['ALLOW', 'DENY']).describe('Choice'),
        }),
    },
    safeHandler(async ({ decisionId, choice }) => {
        log('tool:consume_file_access_decision', { decisionId, choice });
        return await controller.consumeFileAccessDecision({ decisionId, choice });
    })
);

server.registerTool(
    'proceed_to_route',
    {
        description: 'Proceed to route (deprecated)',
        inputSchema: z.object({}),
    },
    safeHandler(async () => {
        log('tool:proceed_to_route deprecated');
        return { deprecated: true, state: 'ROUTE_DECISION_PENDING' };
    })
);

server.registerTool(
    'abandon',
    {
        description: 'Abandon request',
        inputSchema: z.object({
            reason: z.string().optional().describe('Reason for abandoning'),
        }),
    },
    safeHandler(async ({ reason }) => {
        log('tool:abandon');
        return await controller.abandon({ reason });
    })
);

server.registerTool(
    'ping',
    {
        description:
            'Health check — returns pong if controller is alive. Use this to verify controller availability before making other calls.',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            const state = await controller.getState();
            const metrics = await controller.getMetrics().catch(() => ({}));
            return {
                pong: true,
                buildSha256: BUILD_SHA256,
                degraded: controller.degraded,
                state: {
                    state: state.state,
                    revision: state.revision,
                    requestId: state.requestId,
                },
                diskFreeMB: metrics.diskFreeMB ?? null,
                stateFileSize: metrics.stateFileSize ?? null,
                auditSize: metrics.auditSize ?? null,
            };
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'get_state',
    {
        description: 'Get state',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            return await controller.getState();
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'get_tasks',
    {
        description: 'Get tasks',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            return await controller.getTasks();
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'get_available_transitions',
    {
        description: 'Get available transitions',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            return await controller.getAvailableTransitions();
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'set_handoff',
    {
        description:
            'Save handoff context for the next session. Call at session end if interrupted or before a context switch. Persists to controller state.',
        inputSchema: z.object({
            summary: z.string().describe('What we were working on (1-3 sentences)'),
            nextSteps: z.array(z.string()).optional().describe('Concrete next actions'),
            pendingTasks: z.array(z.string()).optional().describe('Task IDs or descriptions of pending work'),
        }),
    },
    safeHandler(async ({ summary, nextSteps, pendingTasks }) => {
        return await controller.setHandoff({ summary, nextSteps, pendingTasks });
    })
);

server.registerTool(
    'get_handoff',
    {
        description: 'Get handoff',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            return await controller.getHandoff();
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'clear_handoff',
    {
        description: 'Clear handoff',
        inputSchema: z.object({}),
    },
    safeHandler(async () => {
        return await controller.clearHandoff();
    })
);

server.registerTool(
    'check_pending_state',
    {
        description:
            '[deprecated] Check if in pending state. Returns ALLOW/BLOCKED. plugin enforces — deprecated:true if plugin active',
        inputSchema: z.object({}),
    },
    safeHandler(
        async () => {
            // If plugin active, delegate to hint
            try {
                const pluginPath = join(process.cwd(), '.opencode', 'plugins', 'ostacky-controller.ts');
                const assetsPath = join(process.cwd(), 'assets', 'plugins', 'ostacky-controller.ts');
                if (existsSync(pluginPath) || existsSync(assetsPath)) {
                    return { deprecated: true, hint: 'plugin enforces', status: 'ALLOW' };
                }
            } catch {}
            const state = await controller.getState();
            const pendingStates = ['CLARIFICATION_PENDING', 'ROUTE_DECISION_PENDING', 'EXECUTION_DECISION_PENDING'];
            if (pendingStates.includes(state.state)) {
                return {
                    status: 'BLOCKED',
                    state: state.state,
                    revision: state.revision,
                    reason: `Cannot execute tools while in ${state.state}. Wait for user response first.`,
                    degraded: controller.degraded,
                };
            }
            return { status: 'ALLOW', state: state.state, revision: state.revision, degraded: controller.degraded };
        },
        { maxRetries: 1 }
    )
);

server.registerTool(
    'validate_edit',
    {
        description: '[deprecated] Validate edit',
        inputSchema: z.object({
            oldString: z.string().describe('The exact string to find in content (must be unique).'),
            newString: z.string().describe('The replacement string.'),
            content: z.string().describe('Required: full file content or hash:<fp> if fingerprint unchanged.'),
            taskId: z.string().optional().describe('Optional task ID for tracking.'),
            filePath: z.string().optional().describe('Optional file path for traversal validation.'),
        }),
    },
    safeHandler(async ({ oldString, newString, content, taskId, filePath }) => {
        log('tool:validate_edit', {
            taskId,
            oldLen: oldString?.length,
            newLen: newString?.length,
            hasContent: !!content,
            filePath,
        });
        try {
            const pluginPath = join(process.cwd(), '.opencode', 'plugins', 'ostacky-plugin.ts');
            const assetsPath = join(process.cwd(), 'assets', 'plugins', 'ostacky-plugin.ts');
            const legacyPluginPath = join(process.cwd(), '.opencode', 'plugins', 'ostacky-controller.ts');
            const legacyAssetsPath = join(process.cwd(), 'assets', 'plugins', 'ostacky-controller.ts');
            if (
                existsSync(pluginPath) ||
                existsSync(assetsPath) ||
                existsSync(legacyPluginPath) ||
                existsSync(legacyAssetsPath)
            ) {
                return { deprecated: true, hint: 'plugin enforces' };
            }
        } catch {}
        if (typeof content !== 'string' || typeof oldString !== 'string' || typeof newString !== 'string') {
            return {
                outcome: 'CONFLICT',
                reason: 'Missing required fields: content, oldString, and newString are all required. Read the file first, then pass content to validate_edit.',
            };
        }
        return await controller.validateEdit({ oldString, newString, content, taskId, filePath });
    })
);

server.registerTool(
    'complete_task',
    {
        description:
            'Mark a task as completed and optionally record a file fingerprint. ' +
            'Only valid in EXECUTING_INLINE or EXECUTING_SUBAGENTS states.',
        inputSchema: z.object({
            taskId: z.string().describe('The task ID to mark as completed.'),
            filePath: z.string().optional().describe('Optional file path that was modified.'),
            fileHash: z
                .string()
                .optional()
                .describe('Optional SHA-256 or fast fingerprint of the file after modification.'),
        }),
    },
    safeHandler(async ({ taskId, filePath, fileHash }) => {
        log('tool:complete_task', { taskId, filePath });
        return await controller.completeTask({ taskId, filePath, fileHash });
    })
);

server.registerTool(
    'refresh_fingerprint',
    {
        description:
            'Re-sincroniza fingerprints con disco tras refino post-complete, sin reeditar. ' +
            'Vale para SPEC y DIRECT, en EXECUTING_INLINE, EXECUTING_SUBAGENTS y SPECIFICATION.',
        inputSchema: z.object({
            filePath: z.string().optional().describe('File path refinado tras complete.'),
            taskId: z.string().optional().describe('Task ID (si se omite filePath se usa su archivo).'),
        }),
    },
    safeHandler(async ({ filePath, taskId }) => {
        log('tool:refresh_fingerprint', { filePath, taskId });
        return await controller.refreshFingerprint({ filePath, taskId });
    })
);

/**
 * Graceful shutdown: clean up tmp/lock files and flush state.
 */
function setupGracefulShutdown(ctrl) {
    const shutdown = (signal) => {
        log('shutdown', { signal });
        // Final persist attempt (flush via public method, sync inside)
        try {
            if (ctrl) ctrl.flush();
        } catch {
            /* best-effort */
        }
        // Clean up own tmp and lock files
        try {
            cleanupTmpFiles(statePath);
        } catch {
            /* best-effort */
        }
        process.exit(signal === 'SIGINT' ? 130 : 0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => shutdown('SIGHUP'));
    process.on('SIGPIPE', () => shutdown('SIGPIPE'));
    // Prevent unhandled rejections from silently killing the server
    process.on('unhandledRejection', (reason) => {
        log('unhandled_rejection', { reason: String(reason) });
    });
}

async function main() {
    log('Starting ostacky-controller MCP v0.11.8...');
    log('State path:', { path: statePath });
    // Clean up stale tmp/lock files from previous runs
    cleanupTmpFiles(statePath);
    setupGracefulShutdown(controller);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    log('ostacky-controller connected and ready');
}

const isDirectRun =
    process.argv[1] && (process.argv[1].endsWith('/index.js') || process.argv[1].endsWith('\\index.js'));

if (isDirectRun) {
    main().catch((error) => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}

export { OstackyController, STATES, DEFAULT_STATE, getProjectRoot, findProjectRoot, isPathInsideProject };
