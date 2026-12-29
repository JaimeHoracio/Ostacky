import { afterEach, expect, test } from "bun:test";
import { patchText, startRun } from "./helpers/controller.ts";

let run: Awaited<ReturnType<typeof startRun>>;
afterEach(() => run.stop());

const complete = (taskId: string, filePath: string) => run.call("complete_task", { taskId, filePath });
const update = (file: string) => ({ patchText: patchText(`*** Update File: ${file}`) });

for (const tool of ["edit", "patch"]) {
  test(`dos tareas seguidas sobre el mismo archivo con ${tool}`, async () => {
    run = await startRun({ "a.yaml": "v: 1\n" }, { "1": "file:a.yaml contiene v: 2", "2": "file:a.yaml contiene w: 2" });

    const first = tool === "edit" ? { path: "a.yaml", oldString: "v: 1", newString: "v: 2" } : update("a.yaml");
    run.mutate(tool, first, { "a.yaml": "v: 2\n" });
    expect((await complete("1", "a.yaml")).status).toBe("COMPLETED");

    const second = tool === "edit" ? { path: "a.yaml", oldString: "v: 2", newString: "v: 2\nw: 2" } : update("a.yaml");
    run.mutate(tool, second, { "a.yaml": "v: 2\nw: 2\n" });
    expect((await complete("2", "a.yaml")).status).toBe("COMPLETED");
  });
}

test("patch fuera del proyecto se bloquea", async () => {
  run = await startRun({ "a.yaml": "v: 1\n" }, { "1": "file:a.yaml contiene v: 2" });
  expect(() => run.mutate("patch", update("../fuera.yaml"))).toThrow("outside project");
});

test("patch que mueve a una ruta sensible se bloquea", async () => {
  run = await startRun({ "a.yaml": "v: 1\n" }, { "1": "file:a.yaml contiene v: 2" });
  const move = { patchText: patchText("*** Update File: a.yaml", "*** Move to: .env") };
  expect(() => run.mutate("patch", move)).toThrow("check_file_access");
});
