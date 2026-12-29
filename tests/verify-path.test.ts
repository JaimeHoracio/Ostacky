import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { startRun } from "./helpers/controller.ts";

let run: Awaited<ReturnType<typeof startRun>>;
afterEach(() => run.stop());

const touch = (file: string) => run.mutate("edit", { path: file, oldString: "v: 2", newString: "v: 2 " });
const complete = (taskId: string, filePath: string) => run.call("complete_task", { taskId, filePath });

test("el fallo muestra la ruta absoluta y si el archivo existe", async () => {
  run = await startRun({ "sub/w.yaml": "v: 2\n" }, { "1": "file:w.yaml contiene v: 2" });
  touch("sub/w.yaml");
  const result = await complete("1", "sub/w.yaml");
  expect(result.error).toContain(`no existe el archivo ${join(run.root, "w.yaml")}`);
});

test("la ruta declarada manda al completar y al cerrar", async () => {
  run = await startRun(
    { "a.yaml": "v: 2\n", "b.yaml": "v: 2\n" },
    { "1": "file:a.yaml contiene v: 2" },
  );
  touch("b.yaml");
  expect((await complete("1", "b.yaml")).status).toBe("COMPLETED");

  // Si el cierre leyera b.yaml (filePath de la tarea) en vez de a.yaml, daría checks_passed.
  run.mutate("edit", { path: "a.yaml", oldString: "v: 2", newString: "v: 3" }, { "a.yaml": "v: 3\n" });
  const closeout = await run.call("implementation_complete");
  expect(closeout.outcome).toBe("incomplete");
  expect(JSON.stringify(closeout.failures)).toContain(join(run.root, "a.yaml").replaceAll("\\", "\\\\"));
});

test("sin 'contiene' se sigue leyendo el archivo de la tarea", async () => {
  run = await startRun({ "a.yaml": "v: 2\nmarca\n" }, { "1": "file:marca" });
  touch("a.yaml");
  expect((await complete("1", "a.yaml")).status).toBe("COMPLETED");
});

test("reparar la declaración no exige volver a editar", async () => {
  run = await startRun({ "sub/w.yaml": "v: 2\n" }, { "1": "file:w.yaml contiene v: 2", "2": "file:sub/w.yaml contiene v: 2" });
  touch("sub/w.yaml");
  expect((await complete("2", "sub/w.yaml")).status).toBe("COMPLETED");
  touch("sub/w.yaml");
  expect((await complete("1", "sub/w.yaml")).verificationFailed).toBe(true);

  await run.call("set_expected_tasks", { taskIds: ["1", "2"], taskVerifications: { "1": "file:sub/w.yaml contiene v: 2" } });
  expect((await complete("1", "sub/w.yaml")).status).toBe("COMPLETED");
});
