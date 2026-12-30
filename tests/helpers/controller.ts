import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { snapshotEnv } from "./env.ts";

const assets = join(import.meta.dir, "..", "..", "assets");

/**
 * Levanta el MCP y el plugin reales sobre un proyecto temporal, en ejecución.
 * Con `session`, usa slots: el MCP recibe ese sessionID como hace OpenCode.
 */
export async function startRun(
  files: Record<string, string>,
  checks: Record<string, string>,
  { session, mode = "INLINE" }: { session?: string; mode?: "INLINE" | "SUBAGENT_DRIVEN" } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ostacky-run-"));
  mkdirSync(join(root, ".opencode"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const restoreEnv = snapshotEnv(["OSTACKY_SESSION_SLOTS", "OSTACKY_STATE_PATH"]);
  process.env.OSTACKY_SESSION_SLOTS = session ? "on" : "off";
  delete process.env.OSTACKY_STATE_PATH;
  const statePath = join(root, ".opencode", "ostacky-state.json");

  const child = spawn("node", [join(assets, "mcp", "ostacky-controller", "index.js")], {
    cwd: root,
    env: { ...process.env, OSTACKY_PROJECT_ROOT: root, OSTACKY_STATE_PATH: statePath },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const waiting = new Map<number, (message: any) => void>();
  let buffer = "";
  let id = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      try {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      } catch {}
    }
  });
  const rpc = (method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const _meta = session ? { "ai.opencode/sessionID": session } : undefined;
    const response = await rpc("tools/call", { name, arguments: args, _meta });
    return JSON.parse(response.result.content[0].text);
  };

  const hooks: Record<string, (event: any) => unknown> = {};
  const parents = new Map<string, string>();
  const plugin = (await import(join(assets, "plugins", "ostacky-controller", "index.ts"))).default;
  await plugin.setup({
    location: { directory: root },
    tool: {
      hook: async (name: string, fn: any) => {
        hooks[name] = fn;
      },
      transform: async () => {},
    },
    session: {
      hook: async () => {},
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: parents.get(sessionID) }),
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  } as any);

  await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const taskIds = Object.keys(checks);
  await call("start_request", { requestId: "r1" });
  await call("record_discovery", { level: "0+1", snapshot: { files: Object.keys(files) } });
  const route = await call("get_state");
  await call("consume_route_decision", { choice: "DIRECT", decisionId: route.routeDecisionId });
  const analysis = await call("record_execution_analysis", {
    snapshot: { taskCount: taskIds.length, taskIds, checks, recommendation: "INLINE", reasons: ["test"] },
  });
  await call("consume_execution_decision", { mode, decisionId: analysis.executionDecisionId });

  const write = (writes: Record<string, string>) => {
    for (const [name, content] of Object.entries(writes)) writeFileSync(join(root, name), content);
  };
  /** Pasa por el gate del plugin y, si no bloquea, escribe en disco como haría la tool. */
  const mutate = (tool: string, input: unknown, writes: Record<string, string> = {}) => {
    hooks["execute.before"]({ tool, input, sessionID: session ?? "s1" });
    write(writes);
  };
  /** Igual que `mutate`, pero desde una sesión hija (subagente) de `session`. */
  const mutateAsChild = async (child: string, tool: string, input: unknown, writes: Record<string, string> = {}, result?: unknown) => {
    parents.set(child, session!);
    await hooks["execute.before"]({ tool, input, sessionID: child });
    write(writes);
    await hooks["execute.after"]({ tool, input, sessionID: child, status: "completed", result });
  };
  const stop = async () => {
    restoreEnv();
    await new Promise((resolve) => {
      child.once("exit", resolve);
      child.kill();
    });
    // Windows retiene la carpeta un momento tras salir el proceso (EBUSY) y Bun no aplica `maxRetries`.
    for (let attempt = 0; existsSync(root) && attempt < 50; attempt++) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        await Bun.sleep(100);
      }
    }
  };

  return { root, call, mutate, mutateAsChild, stop };
}

export const patchText = (...sections: string[]) => ["*** Begin Patch", ...sections, "*** End Patch"].join("\n");
