import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const agent = readFileSync(
  join(import.meta.dir, "..", "assets", "agents", "ostacky.md"),
  "utf-8",
);

describe("modern web guidance skill routing", () => {
  test("routes material client-side UI work to the managed skill after route gates", () => {
    const routing = agent.match(/#{2,3}[^#\n]*(?:routing|ruteo|ruta)[^\n]*[\s\S]*?(?=\n#{2,3} |$)/i)?.[0] ?? "";

    expect(routing).toMatch(/HTML|CSS|DOM/i);
    expect(routing).toMatch(/client-side|lado cliente/i);
    expect(routing).toMatch(/ostacky-modern-web-guidance/);
    expect(routing).toMatch(/autoinvoke\s*:\s*false/i);

    const discovery = agent.indexOf("### 1. Discovery");
    const classification = agent.indexOf("### 2. Clasificación");
    const execution = agent.indexOf("### 4. Execution");
    const skillRoute = agent.indexOf("ostacky-modern-web-guidance");
    expect(discovery).toBeGreaterThanOrEqual(0);
    expect(classification).toBeGreaterThan(discovery);
    expect(skillRoute).toBeGreaterThan(classification);
    expect(skillRoute).toBeGreaterThan(execution);
    expect(skillRoute).toBeLessThan(agent.indexOf("Por task: `Read` fresco"));
  });

  test("excludes backend and non-web work from modern web guidance routing", () => {
    const routing = agent.match(/#{2,3}[^#\n]*(?:routing|ruteo|ruta)[^\n]*[\s\S]*?(?=\n#{2,3} |$)/i)?.[0] ?? "";

    expect(routing).toMatch(/backend/i);
    expect(routing).toMatch(/non-web|no web|fuera de web/i);
    expect(routing).toMatch(/only|solo|únicamente/i);
  });
});
