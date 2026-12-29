import { afterEach, expect, test } from "bun:test";
import { ALL_TOOLS, loadPlugin } from "./helpers/plugin.ts";

let plugin: Awaited<ReturnType<typeof loadPlugin>>;
afterEach(() => plugin.stop());

const without = (part: string) => ALL_TOOLS.filter((id) => !id.includes(part));
const readCode = () => plugin.before("read", { path: "src/a.ts" });
const editCode = () => plugin.before("edit", { path: "src/a.ts", oldString: "a = 1", newString: "a = 2" });
const start = async (options: Parameters<typeof loadPlugin>[0]) => {
  plugin = await loadPlugin(options);
  await plugin.prompt("cambia el valor de a");
  await plugin.context();
};

test("con CodeGraph conectado se exige discovery", async () => {
  await start({ tools: ALL_TOOLS });
  for (let i = 0; i < 4; i++) expect(readCode).toThrow("codegraph_explore");
});

test("ejecutable presente pero MCP apagado: no bloquea la lectura", async () => {
  await start({ tools: without("codegraph") });
  expect(readCode).not.toThrow();
});

test("sin lista de herramientas, bloquea como máximo dos veces por pedido", async () => {
  await start({ tools: null });
  expect(readCode).toThrow("codegraph_explore");
  expect(readCode).toThrow("codegraph_explore");
  expect(readCode).not.toThrow();

  await plugin.prompt("otro cambio");
  expect(readCode).toThrow("codegraph_explore");
});

const level1 = { state: "EXECUTING_INLINE", level: "1+" };

test("con Engram conectado, una edición 1+ exige mem_search", async () => {
  await start({ tools: ALL_TOOLS.filter((id) => !id.includes("codegraph")), state: level1 });
  expect(editCode).toThrow("mem_search");
});

test("sin Engram, la edición 1+ no queda bloqueada", async () => {
  await start({ tools: ["ostacky-controller_ping"], state: level1 });
  expect(editCode).not.toThrow();
});

const pending = { state: "ROUTE_DECISION_PENDING" };

test("con Controller conectado, el estado pendiente bloquea", async () => {
  await start({ tools: ALL_TOOLS, state: pending });
  expect(() => plugin.before("shell", { command: "bun test" })).toThrow("consume_");
});

test("sin Controller, un estado pendiente viejo no bloquea", async () => {
  await start({ tools: [], state: pending });
  expect(() => plugin.before("shell", { command: "bun test" })).not.toThrow();
  expect(readCode).not.toThrow();
});

test("sin Controller, un run viejo no exige validate_edit al shell", async () => {
  await start({ tools: [], state: { state: "EXECUTING_INLINE" } });
  expect(() => plugin.before("shell", { command: "rm src/a.ts" })).not.toThrow();
});

test("sin ninguna herramienta, las credenciales siguen bloqueadas", async () => {
  await start({ tools: [] });
  expect(() => plugin.before("read", { path: ".env" })).toThrow("check_file_access");
});
