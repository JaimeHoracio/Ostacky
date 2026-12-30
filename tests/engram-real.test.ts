import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Casos contra el binario real de Engram. Se omiten, indicándolo, si no hay ENGRAM_TEST_BIN.
// Usan puerto, carpeta de datos y repositorio temporales: nunca el Engram del usuario (7437).
const BIN = process.env.ENGRAM_TEST_BIN;
const suite = BIN ? describe : describe.skip;
if (!BIN) console.warn("engram-real: omitido, define ENGRAM_TEST_BIN para ejecutarlo contra el binario real");

suite("Engram real (ENGRAM_TEST_BIN)", () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const data = mkdtempSync(join(tmpdir(), "ostacky-engram-data-"));
  const repo = mkdtempSync(join(tmpdir(), "ostacky-engram-repo-"));
  const hooks: Record<string, any> = {};
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let dispose: (() => void) | undefined;

  beforeAll(async () => {
    mkdirSync(join(repo, ".engram"));
    writeFileSync(join(repo, ".engram", "config.json"), JSON.stringify({ project_name: "proyecto-real" }));
    server = Bun.spawn([BIN!, "serve", String(port)], {
      env: { ...process.env, ENGRAM_DATA_DIR: data },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`${base}/health`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }

    // El módulo se importa con su propia instancia para leer ENGRAM_PORT de este proceso.
    process.env.ENGRAM_PORT = String(port);
    const plugin = (await import(join(import.meta.dir, "..", "assets", "plugins", "engram.ts?real=1"))).default;
    dispose = await plugin.setup({
      location: { directory: repo },
      tool: { hook: async (n: string, fn: any) => (hooks[n] = fn), list: async () => [] },
      session: { hook: async (n: string, fn: any) => (hooks[n] = fn), get: async () => ({}) },
      event: {
        subscribe: async function* () {
          await new Promise(() => {});
        },
      },
    } as any);
  });

  afterAll(async () => {
    dispose?.();
    server?.kill();
    // Esperar a que el servidor temporal cierre antes de borrar sus datos.
    await server?.exited;
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(repo, { recursive: true, force: true });
  });

  const writeFor = async (sessionID: string, content: string) => {
    const event = { tool: "engram_mem_save", sessionID, input: { title: "t", content } as Record<string, unknown> };
    await hooks["execute.before"](event);
    const res = await fetch(`${base}/observations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...event.input, type: "discovery" }),
    });
    return { status: res.status, input: event.input as Record<string, any> };
  };

  test("el proyecto es el de .engram/config.json, no el de la carpeta ni el remoto", async () => {
    const { status } = await writeFor("real-1", "**What**: prueba de proyecto");
    expect(status).toBeGreaterThanOrEqual(200);
    expect(status).toBeLessThan(300);
    const projects = (await (await fetch(`${base}/projects`)).json()) as { projects: { name: string }[] };
    expect(projects.projects.map((p) => p.name)).toContain("proyecto-real");
  });

  test("dos sesiones guardan cada una en la suya, con el mismo proyecto", async () => {
    await writeFor("real-2", "**What**: sesión dos");
    const projects = (await (await fetch(`${base}/projects`)).json()) as {
      projects: { name: string; session_count: number; observation_count: number }[];
    };
    const p = projects.projects.find((x) => x.name === "proyecto-real")!;
    expect(p.session_count).toBeGreaterThanOrEqual(2);
    expect(p.observation_count).toBeGreaterThanOrEqual(2);
  });

  test("el plugin no envía un project inventado por el modelo", async () => {
    const event = { tool: "engram_mem_save", sessionID: "real-3", input: { title: "t", project: "inventado-y" } as Record<string, unknown> };
    await hooks["execute.before"](event);
    expect(event.input.project).toBeUndefined();
  });
});
