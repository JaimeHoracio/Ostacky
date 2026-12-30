import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

interface PackEntry {
  path: string;
  size: number;
}

function packEntries(): { files: PackEntry[]; unpackedSize: number } {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: root,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  // npm 11 devuelve un arreglo; npm 12 devuelve un objeto indexado por nombre.
  const parsed = JSON.parse(out) as
    | Array<{ files: PackEntry[]; unpackedSize: number }>
    | Record<string, { files: PackEntry[]; unpackedSize: number }>;
  return Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
}

describe("published package contents", () => {
  const pack = packEntries();
  const paths = pack.files.map((f) => f.path);

  it("does not ship any node_modules directory", () => {
    const leaked = paths.filter((p) => p.includes("node_modules"));
    expect(leaked).toEqual([]);
  });

  it("ships the license, manifest and bundled entrypoints", () => {
    expect(paths).toContain("LICENSE");
    expect(paths).toContain("manifest.json");
    expect(paths).toContain("dist/cli.js");
    expect(paths).toContain("dist/mcp/ostacky-controller/index.js");
    expect(paths).toContain("dist/mcp/openspec/index.js");
  });

  it("keeps the unpacked size under 5 MB", () => {
    expect(pack.unpackedSize).toBeLessThan(5 * 1024 * 1024);
  });
});
