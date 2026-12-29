import { afterEach, expect, test } from "bun:test";
import { ALL_TOOLS, loadPlugin } from "./helpers/plugin.ts";

let plugin: Awaited<ReturnType<typeof loadPlugin>>;
afterEach(() => plugin.stop());

const execute = (code: string) => plugin.before("execute", { code });
const start = async () => {
  plugin = await loadPlugin({ tools: ALL_TOOLS, state: { state: "ROUTE_DECISION_PENDING" } });
  await plugin.prompt("sí, directo");
  await plugin.context();
};

test("pendiente: deja pasar llamadas reales al controller", async () => {
  await start();
  for (const code of [
    `return await tools["ostacky-controller"].get_state({})`,
    `return await tools.ostacky_get_state({})`,
    `await tools['ostacky-controller'].consume_route_decision({ choice: "DIRECT", decisionId: "d1" })`,
    `const [s] = await Promise.all([tools.ostacky_controller.get_audit({})]); return s`,
  ]) {
    expect(() => execute(code)).not.toThrow();
  }
});

test("pendiente: una palabra suelta no abre el gate", async () => {
  await start();
  for (const code of [
    `// get_state\nawait tools.shell({ command: "rm -rf src" })`,
    `/* abandon */ return 1`,
    `return "tools.x.get_state()"`,
    `const nota = "consume_route_decision"; return nota`,
  ]) {
    expect(() => execute(code)).toThrow("consume_");
  }
});

test("pendiente: fetch no pasa aunque el script llame al controller", async () => {
  await start();
  const code = `await tools.ostacky_get_state({}); await fetch("opencode:///api/session", { method: "POST" })`;
  expect(() => execute(code)).toThrow("consume_");
});
