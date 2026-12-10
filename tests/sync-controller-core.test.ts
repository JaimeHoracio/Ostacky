import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf-8");

describe("sync-controller-core — mirrors", () => {
  it("--check pasa: los mirrors generados coinciden con src/", () => {
    const run = Bun.spawnSync({
      cmd: ["bun", "run", join(root, "scripts", "sync-controller-core.ts"), "--check"],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });

});
