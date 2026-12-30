import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Engram no responde a /project/current: el plugin debe caer a .engram/config.json.
const root = mkdtempSync(join(tmpdir(), "ostacky-engram-proj-"));
mkdirSync(join(root, ".engram"));
writeFileSync(join(root, ".engram", "config.json"), JSON.stringify({ project_name: "desde-config" }));

const realFetch = globalThis.fetch;
const sessionProject = new Map<string, string>();
const hooks: Record<string, any> = {};
let dispose: (() => void) | undefined;

const fakeFetch = (async (url: string, init?: RequestInit) => {
  const { pathname } = new URL(url);
  if (pathname === "/project/current") throw new Error("connection refused");
  if (pathname === "/sessions" && init?.method === "POST") {
    const { id, project } = JSON.parse(init.body as string);
    sessionProject.set(id, project);
    return new Response(JSON.stringify({ id, status: "created" }), { status: 201 });
  }
  return new Response("{}");
}) as typeof fetch;

beforeAll(async () => {
  globalThis.fetch = fakeFetch;
  const plugin = (await import(join(import.meta.dir, "..", "assets", "plugins", "engram.ts"))).default;
  dispose = await plugin.setup({
    location: { directory: root },
    tool: { hook: async (name: string, fn: any) => (hooks[name] = fn), list: async () => [] },
    session: {
      hook: async (name: string, fn: any) => (hooks[name] = fn),
      get: async () => ({}),
    },
    event: {
      subscribe: async function* () {
        await new Promise(() => {});
      },
    },
  } as any);
});

afterAll(() => {
  dispose?.();
  globalThis.fetch = realFetch;
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("Proyecto de Engram cuando Engram no responde", () => {
  test("usa el project_name de .engram/config.json", async () => {
    await hooks["execute.after"]({ tool: "read", sessionID: "x" });
    expect(sessionProject.get("x")).toBe("desde-config");
  });
});
