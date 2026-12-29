import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDoctorV2 } from "../src/doctor-v2.ts";

const report = (names: string[]) => {
  const root = mkdtempSync(join(tmpdir(), "ostacky-doctor-"));
  const servers = Object.fromEntries(names.map((name) => [name, { type: "local", command: ["node", "x.js"] }]));
  writeFileSync(join(root, "opencode.json"), JSON.stringify({ mcp: { servers } }));
  const lines = checkDoctorV2(root).join("\n");
  rmSync(root, { recursive: true, force: true });
  return lines;
};

test("doctor nombra lo que falta y recomienda /install-stack", () => {
  const lines = report(["ostacky-controller", "openspec"]);
  expect(lines).toContain("sin codegraph, engram en mcp.servers");
  expect(lines).toContain("/install-stack");
});

test("con todo registrado no recomienda reparar", () => {
  expect(report(["codegraph", "engram", "openspec", "ostacky-controller"])).not.toContain("modo básico");
});
