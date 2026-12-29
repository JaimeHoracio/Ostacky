import { afterEach, expect, test } from "bun:test";
import { startRun } from "./helpers/controller.ts";

let run: Awaited<ReturnType<typeof startRun>>;
afterEach(() => run.stop());

const complete = (taskId: string) => run.call("complete_task", { taskId, filePath: "a.yaml" });

test("el padre completa dos tareas sobre un archivo editado por subagentes", async () => {
  run = await startRun(
    { "a.yaml": "v: 1\n" },
    { "1": "file:a.yaml contiene v: 2", "2": "file:a.yaml contiene w: 2" },
    { session: "ses_parent", mode: "SUBAGENT_DRIVEN" },
  );

  await run.mutateAsChild("ses_child1", "edit", { path: "a.yaml", oldString: "v: 1", newString: "v: 2" }, { "a.yaml": "v: 2\n" });
  expect((await complete("1")).status).toBe("COMPLETED");

  await run.mutateAsChild("ses_child2", "edit", { path: "a.yaml", oldString: "v: 2", newString: "v: 2\nw: 2" }, { "a.yaml": "v: 2\nw: 2\n" });
  expect(await complete("2")).toMatchObject({ status: "COMPLETED" });
}, 30_000);

test("las pruebas que corre un subagente sirven de evidencia al padre", async () => {
  run = await startRun({ "a.yaml": "v: 1\n" }, { "1": "test:bun test x" }, { session: "ses_parent", mode: "SUBAGENT_DRIVEN" });

  await run.mutateAsChild("ses_child", "edit", { path: "a.yaml", oldString: "v: 1", newString: "v: 2" }, { "a.yaml": "v: 2\n" });
  await run.mutateAsChild("ses_child", "shell", { command: "bun test x" }, {}, { metadata: { exit: 0 } });
  expect(await run.call("complete_task", { taskId: "1" })).toMatchObject({ status: "COMPLETED" });
}, 30_000);
