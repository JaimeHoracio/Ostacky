import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const assets = join(import.meta.dir, "..", "..", "assets");

/** Levanta el MCP y el plugin reales sobre un proyecto temporal, en EXECUTING_INLINE. */
export async function startRun(files: Record<string, string>, checks: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "ostacky-run-"));
  mkdirSync(join(root, ".opencode"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  process.env.OSTACKY_SESSION_SLOTS = "off";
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
    const response = await rpc("tools/call", { name, arguments: args });
    return JSON.parse(response.result.content[0].text);
  };

  const hooks: Record<string, (event: any) => unknown> = {};
  const plugin = (await import(join(assets, "plugins", "ostacky-controller", "index.ts"))).default;
  await plugin.setup({
    location: { directory: root },
    tool: {
      hook: async (name: string, fn: any) => {
        hooks[name] = fn;
      },
      transform: async () => {},
    },
    session: { hook: async () => {} },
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
  await call("consume_execution_decision", { mode: "INLINE", decisionId: analysis.executionDecisionId });

  /** Pasa por el gate del plugin y, si no bloquea, escribe en disco como haría la tool. */
  const mutate = (tool: string, input: unknown, writes: Record<string, string> = {}) => {
    hooks["execute.before"]({ tool, input, sessionID: "s1" });
    for (const [name, content] of Object.entries(writes)) writeFileSync(join(root, name), content);
  };
  const stop = async () => {
    await new Promise((resolve) => {
      child.once("exit", resolve);
      child.kill();
    });
    if (existsSync(root)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };

  return { root, call, mutate, stop };
}

export const patchText = (...sections: string[]) => ["*** Begin Patch", ...sections, "*** End Patch"].join("\n");
