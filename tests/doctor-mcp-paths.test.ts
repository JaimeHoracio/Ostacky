import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDoctorV2 } from "../src/doctor-v2.ts";

test("doctor señala un script de MCP que no existe, no solo el ejecutable", () => {
  const root = mkdtempSync(join(tmpdir(), "ostacky-doctor-"));
  const present = join(root, "ok.js");
  const missing = join(root, "mcp", "index.js");
  writeFileSync(present, "");
  const local = (...args: string[]) => ({ type: "local", command: [process.execPath, ...args] });
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({ mcp: { servers: { openspec: local(missing), engram: local(present, "/d", "serve") } } }),
  );

  const lines = checkDoctorV2(root);
  rmSync(root, { recursive: true, force: true });

  expect(lines.filter((line) => line.includes("no existe"))).toEqual([expect.stringContaining(missing)]);
});
