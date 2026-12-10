import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadController } from "./helpers/load-controller.js";

const TMP_PREFIX = join(tmpdir(), "ostacky-blind-review-");
let tmp: string;
let OstackyController: any;
beforeEach(async () => {
    tmp = mkdtempSync(TMP_PREFIX);
    ({ OstackyController } = await loadController(tmp));
});
afterEach(() => {
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

function statePath(name = "ostacky-state.json"): string {
    mkdirSync(join(tmp, ".opencode"), { recursive: true });
    return join(tmp, ".opencode", name);
}

function rawState(sp: string): any {
    return JSON.parse(readFileSync(sp, "utf-8"));
}

function writeTasks(changeId: string, body: string): void {
    const dir = join(tmp, "openspec", "changes", changeId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tasks.md"), body, "utf-8");
}

function execSnapshot(overrides: any = {}) {
    return {
        recommendation: "INLINE",
        reasons: ["cluster único"],
        codegraphUsed: ["codegraph_codegraph_explore"],
        taskCount: 1,
        expectedTaskIds: ["T1"],
        hasAPI: true,
        reasoning: { files: ["src/a.ts"], estLines: 10 },
        taskVerifications: { T1: "file:src/a.ts contiene foo" },
        ...overrides,
    };
}

/** Controller en EXECUTING_INLINE con el run ya registrado (closeoutRun fijado). */
async function boot(opts: { level?: string; hasAPI?: boolean; withTask?: boolean } = {}) {
    const { level = "1+", hasAPI = true, withTask = true } = opts;
    const sp = statePath();
    const c = new OstackyController({
        statePath: sp,
        initialState: {
            state: "EXECUTION_ANALYSIS",
            level,
            routeChoice: "SPEC",
            degraded: false,
            audit: [],
            auditSeq: 0,
        } as any,
    });
    mkdirSync(join(tmp, "src"), { recursive: true });
    writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
    const rec: any = await c.recordExecutionAnalysis({
        executionDecisionId: "e1",
        snapshot: execSnapshot({
            hasAPI,
            ...(withTask
                ? {}
                : { taskCount: 0, expectedTaskIds: [], taskVerifications: {} }),
        }) as any,
    });
    expect(rec.error).toBeUndefined();
    const cons: any = await c.consumeExecutionDecision({
        decisionId: rec.executionDecisionId,
        mode: "INLINE",
    });
    expect(cons.error).toBeUndefined();
    return { c, sp };
}

async function completeT1(c: any) {
    const res: any = await c.completeTask({ taskId: "T1", filePath: "src/a.ts" });
    expect(res.error).toBeUndefined();
    return res;
}

const PASS = { verdict: "pass", findings: [] };

describe("blind-review-gate: registro de evidencia", () => {
    it("recordReview persiste evidencia válida con findings low", async () => {
        const { c, sp } = await boot();
        await completeT1(c);
        const res: any = await c.recordReview({
            verdict: "pass",
            findings: [{ severity: "low", codeRef: "src/a.ts:1", detail: "mejora menor" }],
        });
        expect(res.error).toBeUndefined();
        expect(res.ok).toBe(true);
        const raw = rawState(sp);
        expect(raw.reviewEvidence.verdict).toBe("pass");
        expect(raw.reviewEvidence.findings).toHaveLength(1);
        expect(typeof raw.reviewEvidence.ts).toBe("number");
    });

    it("finding bloqueante declarado sin specRef se degrada a low conservando declaredSeverity", async () => {
        const { c, sp } = await boot();
        await completeT1(c);
        const res: any = await c.recordReview({
            verdict: "findings",
            findings: [{ severity: "high", codeRef: "src/a.ts:1", detail: "sin ancla" }],
        });
        expect(res.error).toBeUndefined();
        const raw = rawState(sp);
        expect(raw.reviewEvidence.findings[0].severity).toBe("low");
        expect(raw.reviewEvidence.findings[0].declaredSeverity).toBe("high");
    });

    it("rechaza cualquier finding sin codeRef y no persiste", async () => {
        const { c, sp } = await boot();
        await completeT1(c);
        const res: any = await c.recordReview({
            verdict: "findings",
            findings: [{ severity: "low", detail: "flotando" }],
        });
        expect(res.error).toContain("codeRef");
        expect(rawState(sp).reviewEvidence ?? null).toBeNull();
    });

    it("rechaza verdict pass con finding bloqueante (cita doble)", async () => {
        const { c, sp } = await boot();
        await completeT1(c);
        const res: any = await c.recordReview({
            verdict: "pass",
            findings: [
                { severity: "high", specRef: "design.md##D1", codeRef: "src/a.ts:1", detail: "omite X" },
            ],
        });
        expect(res.error).toBeDefined();
        expect(rawState(sp).reviewEvidence ?? null).toBeNull();
    });

    it("rechaza record_review fuera de EXECUTING_*", async () => {
        const sp = statePath();
        const c = new OstackyController({
            statePath: sp,
            initialState: { state: "EXECUTION_ANALYSIS", audit: [], auditSeq: 0 } as any,
        });
        const res: any = await c.recordReview(PASS);
        expect(res.error).toBeDefined();
    });

    it("spec_ambiguity se fuerza a medium bloqueante", async () => {
        const { c } = await boot();
        await completeT1(c);
        const res: any = await c.recordReview({
            verdict: "findings",
            findings: [
                { severity: "low", kind: "spec_ambiguity", specRef: "design.md##D2", codeRef: "src/a.ts:1", detail: "ambiguo" },
            ],
        });
        expect(res.error).toBeUndefined();
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
    });
});

describe("blind-review-gate: cierre", () => {
    it("1+ sin review no cierra: failure de review aunque el resto esté verde", async () => {
        const { c } = await boot();
        await completeT1(c);
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
        expect(close.state).toBe("EXECUTING_INLINE");
        expect((close.failures ?? []).join(" ")).toContain("review");
    });

    it("1+ con review pass posterior a la última edición cierra checks_passed", async () => {
        const { c } = await boot();
        await completeT1(c);
        const rec: any = await c.recordReview(PASS);
        expect(rec.error).toBeUndefined();
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("checks_passed");
        expect(close.state).toBe("SYNC");
    });

    it("review anterior a una mutación posterior no satisface el gate", async () => {
        const { c, sp } = await boot();
        await completeT1(c);
        await c.recordReview(PASS);
        const raw = rawState(sp);
        raw.lastMutationTs = Date.now() + 60_000;
        writeFileSync(sp, JSON.stringify(raw), "utf-8");
        c.reloadFresh();
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
        expect((close.failures ?? []).join(" ")).toContain("review");
    });

    it("verdict findings con solo low tampoco cierra (hace falta pass)", async () => {
        const { c } = await boot();
        await completeT1(c);
        await c.recordReview({
            verdict: "findings",
            findings: [{ severity: "low", codeRef: "src/a.ts:1", detail: "menor" }],
        });
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
    });

    it("0+1 sin API no requiere review", async () => {
        const { c } = await boot({ level: "0+1", hasAPI: false });
        await completeT1(c);
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("checks_passed");
    });

    it("0+1 con API sí requiere review", async () => {
        const { c } = await boot({ level: "0+1", hasAPI: true });
        await completeT1(c);
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
        expect((close.failures ?? []).join(" ")).toContain("review");
    });

    it("0+1 con API por discovery: hasAPI se hereda aunque el snapshot de ejecución lo omita", async () => {
        const sp = statePath();
        const c = new OstackyController({
            statePath: sp,
            initialState: { state: "INTERPRETATION_PENDING", degraded: false, audit: [], auditSeq: 0 } as any,
        });
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
        const disc: any = await c.recordDiscovery({
            level: "0+1",
            routeDecisionId: "r-disc",
            snapshot: {
                symbols: [{ name: "x", kind: "fn", file: "src/a.ts" }],
                files: ["src/a.ts"],
                estLines: 10,
                hasAPI: true,
            } as any,
        });
        expect(disc.error).toBeUndefined();
        expect(rawState(sp).hasAPI).toBe(true);
        await c.consumeRouteDecision({ decisionId: "r-disc", choice: "DIRECT" });
        const rec: any = await c.recordExecutionAnalysis({
            executionDecisionId: "e1",
            snapshot: execSnapshot({ hasAPI: undefined }) as any,
        });
        expect(rec.error).toBeUndefined();
        expect(rawState(sp).closeoutRun.reviewRequired).toBe(true);
        await c.consumeExecutionDecision({ decisionId: rec.executionDecisionId, mode: "INLINE" });
        await completeT1(c);
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
        expect((close.failures ?? []).join(" ")).toContain("review");
    });

    it("nivel 0 sigue not_required sin review", async () => {
        const sp = statePath();
        const c = new OstackyController({
            statePath: sp,
            initialState: {
                state: "EXECUTION_ANALYSIS",
                level: "0",
                routeChoice: "DIRECT",
                degraded: false,
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const rec: any = await c.recordExecutionAnalysis({
            executionDecisionId: "e1",
            snapshot: execSnapshot({ taskCount: 0, expectedTaskIds: [], taskVerifications: {}, hasAPI: false }) as any,
        });
        expect(rec.error).toBeUndefined();
        await c.consumeExecutionDecision({ decisionId: rec.executionDecisionId, mode: "INLINE" });
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("not_required");
    });

    it("spec_ambiguity sin specRef se rechaza (no degrada a low ni cierra con pass)", async () => {
        const { c } = await boot();
        await completeT1(c);
        const res: any = await c.recordReview({
            verdict: "pass",
            findings: [
                { severity: "low", kind: "spec_ambiguity", codeRef: "src/a.ts:1", detail: "ambiguo sin cita" },
            ],
        });
        expect(res.error).toContain("specRef");
    });

    it("0+1 con API vía tasks.md: set_expected_tasks no apaga reviewRequired", async () => {
        writeTasks("change-rv", "## 1\n\n- [ ] T1 tocar a — verificar: file:src/a.ts contiene foo\n");
        const sp = statePath();
        const c = new OstackyController({
            statePath: sp,
            initialState: {
                state: "EXECUTION_ANALYSIS",
                level: "0+1",
                changeId: "change-rv",
                routeChoice: "SPEC",
                degraded: false,
                audit: [],
                auditSeq: 0,
            } as any,
        });
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
        const rec: any = await c.recordExecutionAnalysis({
            executionDecisionId: "e1",
            snapshot: execSnapshot({ hasAPI: true }) as any,
        });
        expect(rec.error).toBeUndefined();
        expect(rawState(sp).closeoutRun.reviewRequired).toBe(true);
        await c.consumeExecutionDecision({ decisionId: rec.executionDecisionId, mode: "INLINE" });
        const setRes: any = await c.setExpectedTasks({ taskIds: ["T1"] });
        expect(setRes.error).toBeUndefined();
        expect(rawState(sp).closeoutRun.reviewRequired).toBe(true);
        await completeT1(c);
        const close: any = await c.implementationComplete({});
        expect(close.outcome).toBe("incomplete");
        expect((close.failures ?? []).join(" ")).toContain("review");
    });
});
