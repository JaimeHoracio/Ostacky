import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROLLER_PLUGIN_FILES, copyControllerPlugin } from "../src/fs.ts";

const source = join(import.meta.dir, "..", "assets", "plugins", "ostacky-controller");

test("la lista cubre todos los archivos del plugin", () => {
  expect([...CONTROLLER_PLUGIN_FILES].sort()).toEqual(readdirSync(source).sort());
});

test("el plugin copiado se puede importar", async () => {
  const dest = mkdtempSync(join(tmpdir(), "ostacky-plugin-"));
  try {
    copyControllerPlugin(source, dest);
    const plugin = await import(join(dest, "index.ts"));
    expect(typeof plugin.default.setup).toBe("function");
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test("un archivo faltante en el paquete es un error", () => {
  const dir = mkdtempSync(join(tmpdir(), "ostacky-incomplete-"));
  try {
    writeFileSync(join(dir, "index.ts"), "");
    expect(() => copyControllerPlugin(dir, join(dir, "out"))).toThrow("controller-core.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
