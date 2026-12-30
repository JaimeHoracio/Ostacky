import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const plugins = join(import.meta.dir, "..", "..", "assets", "plugins");

import { snapshotEnv } from "./env.ts";

export const ALL_TOOLS = [
  "codegraph_codegraph_explore",
  "engram_mem_search",
  "ostacky-controller_ping",
  "openspec_list",
];

/**
 * Carga el plugin real sobre un proyecto temporal. `tools` es lo que devolvería
 * `ctx.tool.list()`; con `null` simula un OpenCode que no expone la lista.
 */
export async function loadPlugin(options: {
  tools: string[] | null;
  state?: Record<string, unknown>;
  plugin?: string;
}) {
  const root = mkdtempSync(join(tmpdir(), "ostacky-plugin-"));
  const files: Record<string, string> = {
    "src/a.ts": "export const a = 1;\n",
    ".env": "SECRET=1\n",
    // Ejecutable presente: el caso "binario instalado, MCP apagado".
    ".opencode/tools/codegraph/bin/codegraph.exe": "",
    ".opencode/tools/codegraph/bin/codegraph": "",
  };
  if (options.state) {
    files[".opencode/ostacky-state.json"] = JSON.stringify({ revision: 1, tasks: {}, audit: [], ...options.state });
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const restoreEnv = snapshotEnv(["OSTACKY_SESSION_SLOTS", "OSTACKY_STATE_PATH", "OSTACKY_CODEGRAPH"]);
  process.env.OSTACKY_SESSION_SLOTS = "off";
  delete process.env.OSTACKY_STATE_PATH;
  delete process.env.OSTACKY_CODEGRAPH;

  const hooks: Record<string, (event: any) => any> = {};
  const register = async (name: string, fn: any) => {
    hooks[name] = fn;
  };
  const plugin = (await import(join(plugins, options.plugin ?? "ostacky-controller/index.ts"))).default;
  await plugin.setup({
    location: { directory: root },
    tool: {
      hook: register,
      transform: async () => {},
      ...(options.tools ? { list: async () => options.tools!.map((id) => ({ id })) } : {}),
    },
    session: { hook: register },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  } as any);

  const prompt = async (text: string) => {
    const event = { sessionID: "s1", prompt: { text } };
    await hooks["prompt"]?.(event);
    return event.prompt.text;
  };
  const context = async () => {
    const event = { sessionID: "s1", system: [] as { text: string }[] };
    await hooks["context"]?.(event);
    return event.system.map((part) => part.text).join("\n");
  };
  const before = (tool: string, input: unknown) => hooks["execute.before"]({ tool, input, sessionID: "s1" });
  const stop = () => {
    restoreEnv();
    if (existsSync(root)) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  };

  return { root, prompt, context, before, stop };
}
