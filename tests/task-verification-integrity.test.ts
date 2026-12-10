import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadController } from "./helpers/load-controller.js";

const TMP_PREFIX = join(tmpdir(), "ostacky-task-verif-");
let tmp: string;
let OstackyController: any;
let parseTaskVerifications: any;
beforeEach(async () => {
    tmp = mkdtempSync(TMP_PREFIX);
    ({ OstackyController, parseTaskVerifications } = await loadController(tmp));
});
afterEach(() => {
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

function statePath(name = "ostacky-state.json"): string {
    mkdirSync(join(tmp, ".opencode"), { recursive: true });
    return join(tmp, ".opencode", name);
}

function writeTasks(changeId: string, body: string): void {
    const dir = join(tmp, "openspec", "changes", changeId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tasks.md"), body, "utf-8");
}

function snapshot(overrides: any = {}) {
    return {
        recommendation: "INLINE",
        reasons: ["cluster único"],
        codegraphUsed: ["codegraph_codegraph_explore"],
        taskCount: 1,
        expectedTaskIds: ["T1"],
        sharedFiles: {},
        fileClusters: [["T1"]],
        clusterCount: 1,
        sequentialDeps: [],
        estLines: 10,
        hasExplicitContract: false,
        filesPerTask: { T1: ["src/a.ts"] },
        globalRuleTriggered: "3a",
        reasoning: { files: ["src/a.ts"], estLines: 10 },
        ...overrides,
    };
}

describe("task-verification-integrity", () => {
    it("carga taskVerifications desde tasks.md sin tool manual", async () => {
        writeTasks("change-x", "## 1\n\n- [ ] T1 tocar a — verificar: file:src/a.ts contiene foo\n");
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "bar", "utf-8");

        const sp = statePath();
        const c = new OstackyController({
            statePath: sp,
            initialState: { state: "EXECUTION_ANALYSIS", changeId: "change-x", degraded: false, audit: [], auditSeq: 0 } as any,
        });
        const res: any = await c.recordExecutionAnalysis({ executionDecisionId: "e1", snapshot: snapshot() as any });
        expect(res.error).toBeUndefined();

        const raw = JSON.parse(readFileSync(sp, "utf-8"));
        expect(raw.taskVerifications?.T1).toContain("file:src/a.ts contiene foo");
    });

    it("parsea el marker real aunque la descripción mencione el formato", () => {
        writeTasks("change-z", "## 1\n\n- [ ] T1 documentar el formato «— verificar: file:x» — verificar: file:src/a.ts contiene foo\n");
        const verifs = parseTaskVerifications("change-z", join(tmp, ".opencode", "ostacky-state.json"));
        expect(verifs.T1).toBe("file:src/a.ts contiene foo");
    });

    it("filePath inexistente se rechaza y no marca COMPLETED", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: { state: "EXECUTING_INLINE", tasks: {}, expectedTasks: ["T1"], expectedTaskCount: 1, audit: [], auditSeq: 0 } as any,
        });
        const res: any = await c.completeTask({ taskId: "T1", filePath: "src/no-existe.ts" });
        expect(res.error).toContain("filePath does not exist");

        const tasks: any = await c.getTasks();
        expect(tasks.T1).toBeUndefined();
    });

    it("filePath existente sigue funcionando (no over-blocking)", async () => {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "contenido", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: { state: "EXECUTING_INLINE", tasks: {}, expectedTasks: ["T1"], expectedTaskCount: 1, audit: [], auditSeq: 0 } as any,
        });
        const res: any = await c.completeTask({ taskId: "T1", filePath: "src/a.ts" });
        expect(res.error).toBeUndefined();
        const tasks: any = await c.getTasks();
        expect(tasks.T1.status).toBe("COMPLETED");
    });

    it("task COMPLETED con filePath y sin hash es stale", async () => {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "contenido", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                tasks: { T1: { status: "COMPLETED", filePath: "src/a.ts", fileHash: null } },
                expectedTasks: ["T1"],
                expectedTaskCount: 1,
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const res: any = await c.verifyIntegrity();
        expect(res.ok).toBe(false);
        expect(res.staleFiles.join(" ")).toContain("missing hash");
    });

    it("force exige la frase del usuario, no la del agente", async () => {
        const base = {
            state: "EXECUTING_INLINE",
            tasks: { T1: { status: "COMPLETED" } },
            expectedTasks: ["T1", "T2"],
            expectedTaskCount: 2,
            auditSeq: 1,
        };
        // La frase en el audit (lo que escribía el agente) ya NO abre el gate.
        const c1 = new OstackyController({
            statePath: statePath("s1.json"),
            initialState: { ...base, audit: [{ reasoning: "confirmo forzar" }], lastUserPrompts: [] } as any,
        });
        const blocked: any = await c1.implementationComplete({ force: true });
        expect(blocked.error).toContain("force requires human confirmation");

        // La frase en un prompt real del usuario (lo que registra el plugin) sí lo abre.
        const c2 = new OstackyController({
            statePath: statePath("s2.json"),
            initialState: { ...base, audit: [], lastUserPrompts: [{ text: "dale, confirmo forzar el cierre", ts: Date.now() }] } as any,
        });
        const allowed: any = await c2.implementationComplete({ force: true });
        expect(allowed.outcome).toBe("forced_unverified");
        expect(allowed.state).toBe("EXECUTING_INLINE");
    });

    it("force rechaza prompts ANTES del último force attempt; acepta posteriores", async () => {
        const base = {
            state: "EXECUTING_INLINE",
            tasks: { T1: { status: "COMPLETED" } },
            expectedTasks: ["T1", "T2"],
            expectedTaskCount: 2,
            auditSeq: 1,
            audit: [],
        };
        // Un "¿qué hace force:true?" PREVIO al attempt no habilita: el plugin registró
        // el intento (lastForceAttemptTs=5000) y la frase es de ts=1000.
        const c1 = new OstackyController({
            statePath: statePath("f1.json"),
            initialState: { ...base, lastUserPrompts: [{ text: "qué hace force:true", ts: 1000 }], lastForceAttemptTs: 5000 } as any,
        });
        const blocked: any = await c1.implementationComplete({ force: true });
        expect(blocked.error).toContain("force requires human confirmation");

        // El mismo texto con ts posterior al attempt sí habilita (el usuario respondió después).
        const c2 = new OstackyController({
            statePath: statePath("f2.json"),
            initialState: { ...base, lastUserPrompts: [{ text: "dale, confirmo forzar", ts: 9000 }], lastForceAttemptTs: 5000 } as any,
        });
        const allowed: any = await c2.implementationComplete({ force: true });
        expect(allowed.outcome).toBe("forced_unverified");
        expect(allowed.state).toBe("EXECUTING_INLINE");
    });

    it("legacy: prompt string sin ts pasa sólo si nunca hubo force attempt", async () => {
        const base = {
            state: "EXECUTING_INLINE",
            tasks: { T1: { status: "COMPLETED" } },
            expectedTasks: ["T1", "T2"],
            expectedTaskCount: 2,
            auditSeq: 1,
            audit: [],
        };
        const c1 = new OstackyController({
            statePath: statePath("l1.json"),
            initialState: { ...base, lastUserPrompts: ["dale, confirmo forzar el cierre"] } as any,
        });
        const allowed: any = await c1.implementationComplete({ force: true });
        expect(allowed.outcome).toBe("forced_unverified");
        expect(allowed.state).toBe("EXECUTING_INLINE");

        const c2 = new OstackyController({
            statePath: statePath("l2.json"),
            initialState: { ...base, lastUserPrompts: ["dale, confirmo forzar el cierre"], lastForceAttemptTs: 1 } as any,
        });
        const blocked: any = await c2.implementationComplete({ force: true });
        expect(blocked.error).toContain("force requires human confirmation");
    });

    it("gate vacío deriva de tasks.md y bloquea", async () => {
        writeTasks("change-y", "## 1\n\n- [ ] T1 uno\n- [ ] T2 dos\n");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                changeId: "change-y",
                tasks: {},
                closeoutRun: { changeId: "change-y", source: "tasks.md", taskIds: ["T1", "T2"], checks: {} },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const integrity: any = await c.verifyIntegrity();
        expect(integrity.ok).toBe(false);
        expect(integrity.pending.length).toBe(2);

        const blocked: any = await c.implementationComplete({});
        expect(blocked.error).toContain("tasks incomplete");
    });
});

describe("verifiable-task-closeout: binding y puerta común", () => {
    it("recordExecutionAnalysis fija closeoutRun desde tasks.md", async () => {
        writeTasks(
            "change-bind",
            "## 1\n\n- [ ] T1 uno — verificar: file:src/a.ts contiene foo\n- [ ] T2 dos — verificar: test: bun test tests/a.test.ts\n"
        );
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: { state: "EXECUTION_ANALYSIS", changeId: "change-bind", level: "1+", routeChoice: "SPEC", audit: [], auditSeq: 0 } as any,
        });
        const res: any = await c.recordExecutionAnalysis({
            executionDecisionId: "e1",
            snapshot: { recommendation: "INLINE", reasons: ["t"], taskCount: 2, expectedTaskIds: ["T1", "T2"] } as any,
        });
        expect(res.error).toBeUndefined();
        const s: any = await c.getState();
        expect(s.closeoutRun.source).toBe("tasks.md");
        expect(s.closeoutRun.taskIds).toEqual(["T1", "T2"]);
        expect(s.closeoutRun.checks.T1).toContain("file:src/a.ts");
        expect(s.closeoutRun.checks.T2).toContain("test: bun test tests/a.test.ts");
    });

    it("recordExecutionAnalysis acepta checks inline para DIRECT", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: { state: "EXECUTION_ANALYSIS", level: "0+1", routeChoice: "DIRECT", audit: [], auditSeq: 0 } as any,
        });
        const res: any = await c.recordExecutionAnalysis({
            executionDecisionId: "e2",
            snapshot: {
                recommendation: "INLINE",
                reasons: ["t"],
                taskCount: 1,
                expectedTaskIds: ["T1"],
                taskVerifications: { T1: "file:src/a.ts contiene foo" },
            } as any,
        });
        expect(res.error).toBeUndefined();
        const s: any = await c.getState();
        expect(s.closeoutRun.source).toBe("inline");
        expect(s.closeoutRun.checks.T1).toBe("file:src/a.ts contiene foo");
    });

    it("sin closeoutRun el cierre es incomplete (runs previos al cambio)", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                level: "1+",
                tasks: { T1: { status: "COMPLETED" } },
                expectedTasks: ["T1"],
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("closeoutRun");
        expect(res.state).toBe("EXECUTING_INLINE");
    });

    it("tasks.md ausente después de registrar es incomplete", async () => {
        writeTasks("change-gone", "- [ ] T1 uno — verificar: file:src/a.ts contiene foo\n");
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                changeId: "change-gone",
                level: "1+",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: "change-gone", source: "tasks.md", taskIds: ["T1"], checks: { T1: "file:src/a.ts contiene foo" } },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        rmSync(join(tmp, "openspec", "changes", "change-gone"), { recursive: true, force: true });
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("ausente");
    });

    it("tasks.md vacío después de registrar no es éxito", async () => {
        writeTasks("change-empty", "- [ ] T1 uno — verificar: file:src/a.ts contiene foo\n");
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                changeId: "change-empty",
                level: "1+",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: "change-empty", source: "tasks.md", taskIds: ["T1"], checks: { T1: "file:src/a.ts contiene foo" } },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        writeTasks("change-empty", "");
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("ausente");
    });

    it("un ID agregado entre cierres es incomplete", async () => {
        writeTasks("change-ids", "- [ ] T1 uno — verificar: file:src/a.ts contiene foo\n");
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                changeId: "change-ids",
                level: "1+",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: "change-ids", source: "tasks.md", taskIds: ["T1"], checks: { T1: "file:src/a.ts contiene foo" } },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        writeTasks(
            "change-ids",
            "- [ ] T1 uno — verificar: file:src/a.ts contiene foo\n- [ ] T2 dos — verificar: file:src/a.ts contiene foo\n"
        );
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("cambió los IDs");
    });

    it("una declaración cambiada entre cierres es incomplete", async () => {
        writeTasks("change-decl", "- [ ] T1 uno — verificar: file:src/a.ts contiene foo\n");
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo bar", "utf-8");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                changeId: "change-decl",
                level: "1+",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: "change-decl", source: "tasks.md", taskIds: ["T1"], checks: { T1: "file:src/a.ts contiene foo" } },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        writeTasks("change-decl", "- [ ] T1 uno — verificar: file:src/a.ts contiene bar\n");
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("declaración de T1 cambió");
    });

    it("plan Superpowers no registrado es not_covered", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                level: "1+",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: null, source: "superpowers", taskIds: ["T1"], checks: {} },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("not_covered");
        expect(res.state).toBe("EXECUTING_INLINE");
    });

    it("Level 0 DIRECT sin tareas es not_required y llega a DONE", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                level: "0",
                routeChoice: "DIRECT",
                tasks: {},
                closeoutRun: { changeId: null, source: "none", taskIds: [], checks: {} },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const imp: any = await c.implementationComplete({});
        expect(imp.outcome).toBe("not_required");
        expect(imp.state).toBe("SYNC");
        const sync: any = await c.syncComplete();
        expect(sync.outcome).toBe("not_required");
        expect(sync.state).toBe("DONE");
    });

    it("Level 1+ con lista vacía es incomplete", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                level: "1+",
                routeChoice: "SPEC",
                tasks: {},
                closeoutRun: { changeId: null, source: "none", taskIds: [], checks: {} },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("lista de tareas vacía");
        expect(res.state).toBe("EXECUTING_INLINE");
    });

    it("DIRECT Level 0+1 inline sin checks es incomplete", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE",
                level: "0+1",
                routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1"], checks: {} },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const res: any = await c.implementationComplete({});
        expect(res.outcome).toBe("incomplete");
        expect(res.verificationFailed?.join(" ")).toContain("sin verificación declarada");
    });

    it("syncComplete no evade la puerta: pendiente no llega a DONE", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "SYNC",
                level: "1+",
                tasks: {},
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1"], checks: {} },
                audit: [],
                auditSeq: 0,
            } as any,
        });
        const res: any = await c.syncComplete();
        expect(res.outcome).toBe("incomplete");
        expect(res.pending).toContain("T1");
        expect(res.state).toBe("SYNC");
    });
});

describe("fix-executing-inline-stuck: registro no destructivo y reparación", () => {
    function seedFile() {
        mkdirSync(join(tmp, "src"), { recursive: true });
        writeFileSync(join(tmp, "src", "a.ts"), "foo bar", "utf-8");
    }

    it("setExpectedTasks tras record con checks inline no los pisa y el cierre pasa", async () => {
        seedFile();
        const c = new OstackyController({
            statePath: statePath(),
            initialState: { state: "EXECUTION_ANALYSIS", level: "0+1", routeChoice: "DIRECT", audit: [], auditSeq: 0 } as any,
        });
        const rec: any = await c.recordExecutionAnalysis({
            executionDecisionId: "fx1",
            snapshot: snapshot({ taskVerifications: { T1: "file:src/a.ts contiene foo" } }) as any,
        });
        expect(rec.error).toBeUndefined();
        await c.setExpectedTasks({ taskIds: ["T1"] });
        const s: any = await c.getState();
        expect(s.closeoutRun.checks.T1).toBe("file:src/a.ts contiene foo");
        expect(s.taskVerifications?.T1).toBe("file:src/a.ts contiene foo");

        const c2 = new OstackyController({
            statePath: statePath("fx1b.json"),
            initialState: {
                state: "EXECUTING_INLINE", level: "0+1", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: s.closeoutRun, audit: [], auditSeq: 0,
            } as any,
        });
        const closed: any = await c2.implementationComplete({});
        expect(closed.outcome).toBe("checks_passed");
        expect(closed.state).toBe("SYNC");
    });

    it("setExpectedTasks repara un run trabado en EXECUTING_INLINE sin replan", async () => {
        seedFile();
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE", level: "0+1", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                expectedTasks: ["T1"], expectedTaskCount: 1, taskVerifications: null,
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1"], checks: {}, reviewRequired: false },
                audit: [], auditSeq: 0,
            } as any,
        });
        const blocked: any = await c.implementationComplete({});
        expect(blocked.outcome).toBe("incomplete");
        expect(blocked.verificationFailed?.join(" ")).toContain("sin verificación declarada");

        await c.setExpectedTasks({ taskIds: ["T1"], taskVerifications: { T1: "file:src/a.ts contiene foo" } } as any);
        const closed: any = await c.implementationComplete({});
        expect(closed.outcome).toBe("checks_passed");
        expect(closed.state).toBe("SYNC");
    });

    it("rama tasks.md sin marcadores no pierde los checks inline previos", async () => {
        seedFile();
        writeTasks("fx-tasksmd", "- [ ] T1 uno\n- [ ] T2 dos\n");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: { state: "EXECUTION_ANALYSIS", changeId: "fx-tasksmd", level: "0+1", routeChoice: "DIRECT", audit: [], auditSeq: 0 } as any,
        });
        const rec: any = await c.recordExecutionAnalysis({
            executionDecisionId: "fx3",
            snapshot: snapshot({ taskCount: 2, expectedTaskIds: ["T1", "T2"], taskVerifications: { T1: "file:src/a.ts contiene foo", T2: "file:src/a.ts contiene bar" } }) as any,
        });
        expect(rec.error).toBeUndefined();
        await c.setExpectedTasks({ taskIds: ["T1", "T2"] });
        const s: any = await c.getState();
        expect(s.closeoutRun.checks.T1).toBe("file:src/a.ts contiene foo");
        expect(s.closeoutRun.checks.T2).toBe("file:src/a.ts contiene bar");
    });

    it("rama taskCount preserva el run previo en vez de vaciarlo", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE", level: "0+1", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                expectedTasks: ["T1"], expectedTaskCount: 1,
                taskVerifications: { T1: "file:src/a.ts contiene foo" },
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1"], checks: { T1: "file:src/a.ts contiene foo" }, reviewRequired: false },
                audit: [], auditSeq: 0,
            } as any,
        });
        await c.setExpectedTasks({ taskCount: 1 });
        const s: any = await c.getState();
        expect(s.closeoutRun.taskIds).toEqual(["T1"]);
        expect(s.closeoutRun.checks.T1).toBe("file:src/a.ts contiene foo");
    });

    it("recordExecutionAnalysis preserva checks de un closeoutRun previo si el snapshot no trae", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTION_ANALYSIS", level: "0+1", routeChoice: "DIRECT",
                taskVerifications: { T1: "file:src/a.ts contiene foo" },
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1"], checks: { T1: "file:src/a.ts contiene foo" }, reviewRequired: false },
                audit: [], auditSeq: 0,
            } as any,
        });
        const rec: any = await c.recordExecutionAnalysis({ executionDecisionId: "fx6", snapshot: snapshot() as any });
        expect(rec.error).toBeUndefined();
        const s: any = await c.getState();
        expect(s.closeoutRun.checks.T1).toBe("file:src/a.ts contiene foo");
    });

    it("verifyIntegrity reporta sin verificación declarada y review requerido ausente", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE", level: "1+", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                expectedTasks: ["T1"], expectedTaskCount: 1, taskVerifications: null, reviewEvidence: null,
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1"], checks: {}, reviewRequired: true },
                audit: [], auditSeq: 0,
            } as any,
        });
        const res: any = await c.verifyIntegrity();
        expect(res.ok).toBe(false);
        const joined = (res.verificationFailed ?? []).join(" ");
        expect(joined).toContain("sin verificación declarada");
        expect(joined).toContain("sin review ciego válido");
    });

    // Blind review findings (fix-executing-inline-stuck, re-review):
    it("tasks.md sin marcador + check explícito cierra checks_passed (suplemento, no cambió)", async () => {
        seedFile();
        writeTasks("fx-suplemento", "- [ ] T1 uno\n");
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE", changeId: "fx-suplemento", level: "0+1", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                closeoutRun: { changeId: "fx-suplemento", source: "tasks.md", taskIds: ["T1"], checks: {}, reviewRequired: false },
                audit: [], auditSeq: 0,
            } as any,
        });
        await c.setExpectedTasks({ taskIds: ["T1"], taskVerifications: { T1: "file:src/a.ts contiene foo" } } as any);
        const closed: any = await c.implementationComplete({});
        expect(closed.outcome).toBe("checks_passed");
        expect(closed.state).toBe("SYNC");
    });

    it("verifyIntegrity sin closeoutRun en Level≠0 no da ok:true", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE", level: "1+", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                expectedTasks: ["T1"], expectedTaskCount: 1,
                audit: [], auditSeq: 0,
            } as any,
        });
        const res: any = await c.verifyIntegrity();
        expect(res.ok).toBe(false);
        expect((res.verificationFailed ?? []).join(" ")).toContain("run sin closeoutRun");
    });

    it("descartar un check previo fuera del run vigente deja WARN check_declaration_dropped", async () => {
        const c = new OstackyController({
            statePath: statePath(),
            initialState: {
                state: "EXECUTING_INLINE", level: "0+1", routeChoice: "DIRECT",
                tasks: { T1: { status: "COMPLETED" } },
                expectedTasks: ["T1"], expectedTaskCount: 1,
                taskVerifications: { T1: "file:src/a.ts contiene foo", T9: "file:src/a.ts contiene bar" },
                closeoutRun: { changeId: null, source: "inline", taskIds: ["T1", "T9"], checks: { T1: "file:src/a.ts contiene foo", T9: "file:src/a.ts contiene bar" }, reviewRequired: false },
                audit: [], auditSeq: 0,
            } as any,
        });
        await c.setExpectedTasks({ taskIds: ["T1"] });
        const s: any = await c.getState();
        expect(s.closeoutRun.taskIds).toEqual(["T1"]);
        expect(s.closeoutRun.checks.T9).toBeUndefined();
        expect(JSON.stringify(s.audit)).toContain("check_declaration_dropped");
        expect(JSON.stringify(s.audit)).toContain("T9");
    });
});
