import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { snapshotEnv } from "./helpers/env.ts";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameWithRetry } from "../src/session-store.ts";

const assets = join(import.meta.dir, "..", "assets", "plugins");
const root = mkdtempSync(join(tmpdir(), "ostacky-e2e-"));
mkdirSync(join(root, "src"));
writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
// Este archivo fija OSTACKY_* en sus tests: se restaura al terminar para no contaminar la suite.
let restoreEnv: (() => void) | undefined;
beforeAll(() => {
  restoreEnv = snapshotEnv(["OSTACKY_SESSION_SLOTS", "OSTACKY_STATE_PATH", "OSTACKY_CODEGRAPH"]);
});
afterAll(() => {
  restoreEnv?.();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const failing = (code: string, times: number) => {
  let calls = 0;
  const rename = (from: string, to: string) => {
    if (++calls <= times) throw Object.assign(new Error(code), { code });
    renameSync(from, to);
  };
  return { rename, calls: () => calls };
};

describe("renameWithRetry", () => {
  test("reintenta un EPERM transitorio", () => {
    writeFileSync(join(root, "x.tmp"), "1");
    const { rename, calls } = failing("EPERM", 2);
    renameWithRetry(join(root, "x.tmp"), join(root, "x.json"), rename);
    expect(calls()).toBe(3);
  });

  test("otros errores no se reintentan y el EPERM permanente se propaga", () => {
    const other = failing("ENOENT", 99);
    expect(() => renameWithRetry("a", "b", other.rename)).toThrow("ENOENT");
    expect(other.calls()).toBe(1);
    const locked = failing("EPERM", 99);
    expect(() => renameWithRetry("a", "b", locked.rename)).toThrow("EPERM");
    expect(locked.calls()).toBe(6);
  });
});

test("un agente sin permiso de CodeGraph puede leer código; el resto sigue exigiendo discovery", async () => {
  process.env.OSTACKY_SESSION_SLOTS = "off";
  delete process.env.OSTACKY_STATE_PATH;
  delete process.env.OSTACKY_CODEGRAPH;
  const agents: Record<string, unknown[]> = {
    explore: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }],
    general: [{ action: "*", resource: "*", effect: "allow" }],
  };
  const hooks: Record<string, any> = {};
  const register = async (name: string, fn: any) => {
    hooks[name] = fn;
  };
  const plugin = (await import(join(assets, "ostacky-controller", "index.ts"))).default;
  await plugin.setup({
    location: { directory: root },
    tool: { hook: register, transform: async () => {}, list: async () => [{ id: "codegraph_codegraph_explore" }] },
    session: { hook: register },
    agent: { get: async ({ agentID }: { agentID: string }) => ({ data: { permissions: agents[agentID] } }) },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  } as any);
  await hooks["context"]({ sessionID: "s1", system: [] });
  const read = async (agent: string) =>
    hooks["execute.before"]({ tool: "read", input: { path: join(root, "src", "a.ts") }, sessionID: agent, agent });

  await read("explore");
  expect(read("general")).rejects.toThrow("BLOCKED");
});

test("Engram guarda la respuesta final del subagente en la sesión padre", async () => {
  const posted: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/observations/passive")) posted.push(JSON.parse(init!.body as string));
    return new Response("{}");
  }) as typeof fetch;
  try {
    const answer = "## Key Learnings\n1. La respuesta final del subagente llega por eventos, no por la tool.";
    let done!: () => void;
    const consumed = new Promise<void>((resolve) => (done = resolve));
    const events = async function* () {
      const location = { directory: root };
      yield { type: "session.created", data: { sessionID: "child", parentID: "parent", location } };
      yield { type: "session.text.ended", data: { sessionID: "child", text: answer } };
      yield { type: "session.text.ended", data: { sessionID: "parent", text: answer } };
      yield { type: "session.execution.succeeded", data: { sessionID: "child" } };
      yield { type: "session.execution.succeeded", data: { sessionID: "parent" } };
      done();
    };
    const plugin = (await import(join(assets, "engram.ts"))).default;
    const dispose = await plugin.setup({
      location: { directory: root },
      tool: { hook: async () => {}, list: async () => [] },
      session: { hook: async () => {} },
      event: { subscribe: events },
    } as any);
    await consumed;
    dispose?.();
    expect(posted.map((p) => [p.session_id, p.content])).toEqual([["parent", answer]]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
