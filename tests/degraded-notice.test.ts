import { afterEach, expect, test } from "bun:test";
import { ALL_TOOLS, loadPlugin } from "./helpers/plugin.ts";

let plugin: Awaited<ReturnType<typeof loadPlugin>>;
afterEach(() => plugin.stop());

test("avisa qué falta y el comando para repararlo", async () => {
  plugin = await loadPlugin({ tools: ["ostacky-controller_ping", "openspec_list"] });
  const system = await plugin.context();
  expect(system).toContain("falta CodeGraph y Engram");
  expect(system).toContain("`/install-stack`");
  expect(system).not.toContain("Sin Controller");
});

test("sin Controller indica cómo trabajar", async () => {
  plugin = await loadPlugin({ tools: [] });
  expect(await plugin.context()).toContain("Sin Controller");
});

test("con todo instalado no avisa", async () => {
  plugin = await loadPlugin({ tools: ALL_TOOLS });
  expect(await plugin.context()).not.toContain("modo básico");
});

test("sin lista de herramientas no afirma que falte nada", async () => {
  plugin = await loadPlugin({ tools: null });
  expect(await plugin.context()).not.toContain("modo básico");
});

test("el recordatorio de Engram solo aparece si Engram está", async () => {
  plugin = await loadPlugin({ tools: ["ostacky-controller_ping"] });
  expect(await plugin.prompt("cambia algo")).not.toContain("[ENGRAM:");
  plugin.stop();
  plugin = await loadPlugin({ tools: ALL_TOOLS });
  expect(await plugin.prompt("cambia algo")).toContain("[ENGRAM:");
});
