/**
 * controller-core — CANÓNICO Single source of truth para TRANSITIONS, STATES, DEFAULT_STATE y helpers.
 * Mirrors generados en assets/plugins/ostacky-controller/controller-core.ts y assets/mcp/ostacky-controller/controller-core.js
 * via `bun run scripts/sync-controller-core.ts` (prebuild). No editar mirrors directamente.
 */

import { SENSITIVE_DEFAULT } from "./security.js";

// --- Constants (headroom generoso) ---
export const MAX_TASKS = 100;
export const MAX_TASKS_DEFAULT = 100;
export const MAX_TASKS_CAP = 500;
export const MAX_SNAPSHOT_JSON_LENGTH = 50 * 1024;
export const MAX_STATE_FILE_SIZE = 2 * 1024 * 1024;
export const DEGRADED_THRESHOLD = 3;

export const STATES = Object.freeze({
  INTERPRETATION_PENDING: "INTERPRETATION_PENDING",
  CLARIFICATION_PENDING: "CLARIFICATION_PENDING",
  DISCOVERY: "DISCOVERY",
  ROUTE_DECISION_PENDING: "ROUTE_DECISION_PENDING",
  SPECIFICATION: "SPECIFICATION",
  EXECUTION_ANALYSIS: "EXECUTION_ANALYSIS",
  EXECUTION_DECISION_PENDING: "EXECUTION_DECISION_PENDING",
  EXECUTING_INLINE: "EXECUTING_INLINE",
  EXECUTING_SUBAGENTS: "EXECUTING_SUBAGENTS",
  SYNC: "SYNC",
  DONE: "DONE",
  BLOCKED: "BLOCKED",
  ABANDONED: "ABANDONED",
} as const);

export const TRANSITIONS: Record<string, Array<{ via: string; to: string; choice?: string; mode?: string }>> = {
  INTERPRETATION_PENDING: [
    { via: "request_clarification", to: "CLARIFICATION_PENDING" },
    { via: "proceed_to_discovery", to: "DISCOVERY" },
    { via: "record_discovery", to: "ROUTE_DECISION_PENDING" },
    { via: "block", to: "BLOCKED" },
  ],
  CLARIFICATION_PENDING: [
    { via: "record_clarification", to: "DISCOVERY" },
    { via: "block", to: "BLOCKED" },
    { via: "abandon", to: "BLOCKED" },
  ],
  DISCOVERY: [
    { via: "record_discovery", to: "ROUTE_DECISION_PENDING" },
    { via: "block", to: "BLOCKED" },
    { via: "abandon", to: "BLOCKED" },
  ],
  ROUTE_DECISION_PENDING: [
    { via: "consume_route_decision", to: "SPECIFICATION", choice: "SPEC" },
    { via: "consume_route_decision", to: "EXECUTION_ANALYSIS", choice: "DIRECT" },
    { via: "block", to: "BLOCKED" },
    { via: "abandon", to: "BLOCKED" },
  ],
  SPECIFICATION: [
    { via: "spec_complete", to: "EXECUTION_ANALYSIS" },
    { via: "block", to: "BLOCKED" },
    { via: "abandon", to: "BLOCKED" },
  ],
  EXECUTION_ANALYSIS: [
    { via: "record_execution_analysis", to: "EXECUTION_DECISION_PENDING" },
    { via: "block", to: "BLOCKED" },
    { via: "abandon", to: "BLOCKED" },
  ],
  EXECUTION_DECISION_PENDING: [
    { via: "consume_execution_decision", to: "EXECUTING_INLINE", mode: "INLINE" },
    { via: "consume_execution_decision", to: "EXECUTING_SUBAGENTS", mode: "SUBAGENT_DRIVEN" },
    { via: "block", to: "BLOCKED" },
    { via: "abandon", to: "BLOCKED" },
  ],
  EXECUTING_INLINE: [
    { via: "implementation_complete", to: "SYNC" },
    { via: "block", to: "BLOCKED" },
  ],
  EXECUTING_SUBAGENTS: [
    { via: "implementation_complete", to: "SYNC" },
    { via: "block", to: "BLOCKED" },
  ],
  BLOCKED: [
    { via: "replan", to: "INTERPRETATION_PENDING" },
    { via: "abandon", to: "ABANDONED" },
  ],
  SYNC: [
    { via: "sync_complete", to: "DONE" },
    { via: "block", to: "BLOCKED" },
  ],
  DONE: [],
  ABANDONED: [],
};

export const TERMINAL_STATES = Object.freeze([
  STATES.INTERPRETATION_PENDING,
  STATES.CLARIFICATION_PENDING,
  STATES.BLOCKED,
  STATES.DONE,
  STATES.ABANDONED,
]);

export const DEFAULT_STATE: any = {
  state: STATES.INTERPRETATION_PENDING,
  revision: 0,
  requestId: null,
  changeId: null,
  routeDecisionId: null,
  routeChoice: null,
  level: null,
  // task-correctness-review-gate: API pública detectada en discovery (alimenta reviewRequired en 0+1).
  hasAPI: false,
  executionDecisionId: null,
  executionMode: null,
  snapshots: { codegraph: null, execution: null },
  tasks: {},
  fileFingerprints: {},
  error: null,
  lastHandoff: null,
  expectedTasks: null,
  expectedTaskCount: null,
  taskVerifications: null,
  taskVerificationResults: {},
  // verifiable-task-closeout: lista de tareas y declaraciones fijadas al registrar el run.
  // { changeId, source: 'tasks.md'|'inline'|'superpowers'|'none', taskIds: string[], checks: Record<string,string> }
  closeoutRun: null,
  // task-correctness-review-gate: evidencia del reviewer ciego registrada con record_review.
  // { ts, lastMutationTs, verdict: 'pass'|'findings', findings: [{severity, declaredSeverity?, kind?, specRef?, codeRef, detail}], checklist?, fileFingerprints? }
  reviewEvidence: null,
  // blind-review-evidence-hardening: evidencias previas reemplazadas (últimas 10); el gate NO lo lee.
  reviewHistory: [],
  auditSeq: 0,
  degraded: false,
  schemaVersion: 2,
  stateOversizedCount: 0,
  codegraphBypassCount: 0,
  degradedEditsCount: 0,
  cacheHitCount: 0,
  cacheMissCount: 0,
  tokenSavingEstimate: 0,
  discoveryCacheHitCount: 0,
  redundantCallCount: 0,
  cacheMissWithoutPutCount: 0,
  stateCheckCount: 0,
  toolCallCount: 0,
  lastProposal: null,
  allowedFiles: {},
  deniedFiles: {},
  sensitivePatterns: [...SENSITIVE_DEFAULT],
  sensitiveAccess: { allowed: 0, denied: 0, blockedAttempts: 0 },
  staleContentAttempts: 0,
  completeWithoutValidateCount: 0,
  toolTimeoutCount: 0,
  lastToolDurationMs: 0,
  stateDurationMs: 0,
  subagentFailedCount: 0,
  lastValidated: null,
  pendingFileAccess: {},
  lastHeartbeat: 0,
  watchdogEnabled: true,
  // multi-sesión: dueño de la request activa (sessionId de OpenCode vía _meta).
  // null = sin dueño conocido. Es UN campo (se sobreescribe) — nunca un archivo por sesión.
  ownerSessionId: null,
  ownerHeartbeat: 0,
  ts: Date.now(),
  specNotInSync: false,
  engramBypassCount: 0,
};

export function safeJsonStringify(obj: any, pretty = false): string {
  const seen = new WeakSet();
  try {
    return JSON.stringify(
      obj,
      (key, value) => {
        if (typeof value === "object" && value !== null) {
          if (seen.has(value)) return "[Circular]";
          seen.add(value);
        }
        return value;
      },
      pretty ? 2 : undefined
    );
  } catch (e: any) {
    return `[Unstringifiable: ${e.message}]`;
  }
}

const SENSITIVE_REDACT_RE = /(apiKey|secret|token|password|api_key)/i;

export function redactForLog(data: any): any {
  if (!data || typeof data !== "object") return data;
  try {
    const str = safeJsonStringify(data);
    if (SENSITIVE_REDACT_RE.test(str)) {
      const copy = JSON.parse(str);
      const redactRecursively = (obj: any) => {
        if (!obj || typeof obj !== "object") return;
        for (const k of Object.keys(obj)) {
          if (SENSITIVE_REDACT_RE.test(k)) obj[k] = "[REDACTED]";
          else if (typeof obj[k] === "object") redactRecursively(obj[k]);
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

export function getMaxTasks(): number {
  const raw = process.env.OSTACKY_MAX_TASKS;
  if (raw == null || raw === "") return MAX_TASKS_DEFAULT;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n <= 0) return MAX_TASKS_DEFAULT;
  if (n > MAX_TASKS_CAP) return MAX_TASKS_CAP;
  return n;
}

export function getAuditRetention(): number {
  const raw = process.env.OSTACKY_AUDIT_RETENTION;
  if (raw == null || raw === "") return 500;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n <= 0) return 500;
  if (n > 2000) return 2000;
  return n;
}

/**
 * Forma canónica de un comando shell para compararlo con un `test:` declarado.
 * Devuelve "" si el comando no califica como evidencia (operadores que alteran
 * el resultado). Es sólo para matching: shellEvidence sigue exponiendo el
 * comando crudo, que es lo que usa la detección de mutaciones.
 */
export function normalizeTestCommand(cmd: any): string {
  let s = String(cmd == null ? "" : cmd).trim();
  if (!s) return "";
  // `cd <path> && ...` sólo cambia el cwd.
  const cd = s.match(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/);
  if (cd) s = s.slice(cd[0].length).trim();
  // `2>&1` no altera el exit (puede no ser sufijo: `cmd 2>&1 | tail`).
  s = s.replace(/\s*2>&1\b/g, "").trim();
  // Pipe a pager: se recorta para comparar; la corrida queda enmascarada.
  const pager = s.search(/\|\s*(?:tail|head|grep)\b/);
  if (pager >= 0) s = s.slice(0, pager).trim();
  // Cualquier otro operador altera el resultado: no es evidencia.
  if (/[|;&<>]/.test(s)) return "";
  return s;
}

/**
 * true si el comando canaliza a tail/head/grep: el exit registrado es el del
 * pager, no el del test. Se persiste como maskedExit y nunca se acepta verde.
 */
export function isMaskedExitCommand(cmd: any): boolean {
  return /\|\s*(?:tail|head|grep)\b/.test(String(cmd == null ? "" : cmd));
}
