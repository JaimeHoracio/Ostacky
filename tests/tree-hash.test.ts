import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../manifest.json";
import { computeTreeHash } from "../src/fs.ts";

const sha = (value: string) => createHash("sha256").update(value, "utf-8").digest("hex");

test("el hash de carpetas usa '/' en todos los sistemas", () => {
  const dir = mkdtempSync(join(tmpdir(), "ostacky-hash-"));
  try {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "SKILL.md"), "a");
    writeFileSync(join(dir, "scripts", "run.mjs"), "b");
    const expected = sha([`SKILL.md:${sha("a")}`, `scripts/run.mjs:${sha("b")}`].sort().join("\n"));
    expect(computeTreeHash(dir)).toBe(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("las skills bundleadas coinciden con el manifest", () => {
  for (const skill of manifest.skills) {
    const dir = join(import.meta.dir, "..", "assets", "skills", skill.name);
    expect([skill.name, computeTreeHash(dir)]).toEqual([skill.name, skill.sha256]);
  }
});
