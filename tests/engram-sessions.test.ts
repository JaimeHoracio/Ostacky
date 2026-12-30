import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "ostacky-engram-"));
const realFetch = globalThis.fetch;

// Engram simulado: reproduce la regla de ActiveRuntimeSessions (sin session_id
// y con 2+ sesiones activas, la escritura se rechaza).
const sessions = new Map<string, { ended: boolean }>();
let refuseRegistration = false;
// Engram colgado: no responde y solo corta si la petición trae una señal de aborto.
let hangRegistration = false;
// Proyecto que Engram resuelve para la carpeta (`GET /project/current`).
const engramProject: { value: string | null } = { value: "proyecto-config" };
const sessionProject = new Map<string, string>();

const fakeFetch = (async (url: string, init?: RequestInit) => {
  const { pathname } = new URL(url);
  if (pathname === "/project/current") {
    return new Response(JSON.stringify({ project: engramProject.value, project_source: "config" }));
  }
  if (pathname === "/sessions" && init?.method === "POST") {
    if (offline) throw new TypeError("fetch failed: ECONNREFUSED");
    if (refuseRegistration) return new Response(JSON.stringify({ error: "nope" }), { status: 409 });
    if (hangRegistration) {
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
      );
    }
    const { id, project } = JSON.parse(init.body as string);
    // Engram puede reanudar una sesión terminada y devolver otro ID (`:resume:`).
    const engramId = id === "resumable" ? "resumable:resume:1" : id;
    registrations[id] = (registrations[id] ?? 0) + 1;
    sessions.set(engramId, { ended: false });
    sessionProject.set(engramId, project);
    return new Response(JSON.stringify({ id: engramId, status: "created" }), { status: 201 });
  }
  const end = pathname.match(/^\/sessions\/([^/]+)\/end$/);
  if (end) sessions.get(decodeURIComponent(end[1]))!.ended = true;
  return new Response("{}");
}) as typeof fetch;

function memSave(args: { session_id?: string }): string {
  if (args.session_id) {
    const session = sessions.get(args.session_id);
    if (!session || session.ended) throw new Error("unknown_session");
    return args.session_id;
  }
  const active = [...sessions].filter(([, s]) => !s.ended);
  if (active.length > 1) throw new Error("multiple active runtime sessions");
  return active[0]?.[0] ?? "manual-save";
}

const parents: Record<string, string> = { child: "a", grandchild: "child" };
// Consultas a session.get de OpenCode por sesión (para medir la caché de rootSession).
const getCalls: Record<string, number> = {};
// Sesiones cuya consulta a OpenCode falla (padre no consultable).
const failGet = new Set<string>();
// Registros recibidos por sesión (para verificar renovación) y Engram apagado.
const registrations: Record<string, number> = {};
let offline = false;
const hooks: Record<string, any> = {};
const events: any[] = [];
let wake = () => {};
let dispose: (() => void) | undefined;

const emit = async (event: any) => {
  events.push(event);
  wake();
  await new Promise((r) => setTimeout(r, 20));
};

const call = async (sessionID: string, tool = "engram_mem_save", input: Record<string, unknown> = {}) => {
  const event = { tool, sessionID, input: { title: "t", ...input } as Record<string, unknown> };
  await hooks["execute.before"]?.(event);
  return event.input as Record<string, any>;
};

beforeAll(async () => {
  globalThis.fetch = fakeFetch;
  const register = async (name: string, fn: any) => {
    hooks[name] = fn;
  };
  const plugin = (await import(join(import.meta.dir, "..", "assets", "plugins", "engram.ts"))).default;
  dispose = await plugin.setup({
    location: { directory: root },
    tool: { hook: register, list: async () => [] },
    session: {
      hook: register,
      get: async ({ sessionID }: { sessionID: string }) => {
        getCalls[sessionID] = (getCalls[sessionID] ?? 0) + 1;
        if (failGet.has(sessionID)) throw new Error("opencode unavailable");
        return { parentID: parents[sessionID] };
      },
    },
    event: {
      subscribe: async function* () {
        for (;;) {
          while (events.length) yield events.shift();
          await new Promise<void>((r) => (wake = r));
        }
      },
    },
  } as any);
});

afterAll(() => {
  dispose?.();
  globalThis.fetch = realFetch;
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("Engram con varias sesiones", () => {
  test("dos sesiones simultáneas guardan cada una en la suya", async () => {
    await hooks["prompt"]({ sessionID: "a", prompt: { text: "implementar el cambio en la sesión a" } });
    await hooks["prompt"]({ sessionID: "b", prompt: { text: "implementar el cambio en la sesión b" } });

    expect(memSave(await call("a"))).toBe("a");
    expect(memSave(await call("b"))).toBe("b");
  });

  test("la sesión se registra con el proyecto que resuelve Engram, no con el de la carpeta", async () => {
    expect(sessionProject.get("a")).toBe("proyecto-config");
    expect(sessionProject.get("b")).toBe("proyecto-config");
  });

  test("cubre todas las escrituras y pisa un session_id inventado", async () => {
    for (const tool of ["engram_mem_save_prompt", "engram_mem_session_summary", "engram_mem_capture_passive"]) {
      expect((await call("b", tool)).session_id).toBe("b");
    }
    expect((await call("b", "engram_mem_save", { session_id: "inventado" })).session_id).toBe("b");
    expect((await call("b", "engram_mem_search")).session_id).toBeUndefined();
  });

  test("un project inventado por el modelo se descarta; solo la recuperación ambigua lo conserva", async () => {
    const inventado = await call("b", "engram_mem_save", { project: "inventado-y" });
    expect(inventado.project).toBeUndefined();

    const recuperado = await call("b", "engram_mem_save", {
      project: "proyecto-config",
      project_choice_reason: "user_selected_after_ambiguous_project",
    });
    expect(recuperado.project).toBe("proyecto-config");

    const prompt = await call("b", "engram_mem_save_prompt", { project: "inventado-y" });
    expect(prompt.project).toBeUndefined();
  });

  test("los subagentes escriben en la sesión principal y no se registran", async () => {
    expect((await call("child")).session_id).toBe("a");
    expect((await call("grandchild")).session_id).toBe("a");
    await hooks["execute.after"]({ tool: "read", sessionID: "grandchild" });
    expect([...sessions.keys()]).toEqual(["a", "b"]);
  });

  test("si Engram no confirma el registro, la llamada queda intacta", async () => {
    refuseRegistration = true;
    try {
      expect((await call("c")).session_id).toBeUndefined();
    } finally {
      refuseRegistration = false;
    }
  });

  test("Engram colgado: la escritura sigue dentro del tope de 5 s", async () => {
    hangRegistration = true;
    try {
      const t0 = Date.now();
      const input = await call("d");
      expect(Date.now() - t0).toBeLessThan(6000);
      expect(input.session_id).toBeUndefined();
    } finally {
      hangRegistration = false;
    }
  }, 10000);

  test("muchas herramientas en una sesión consultan a OpenCode una sola vez", async () => {
    const before = getCalls["e"] ?? 0;
    for (let i = 0; i < 5; i++) await hooks["execute.after"]({ tool: "read", sessionID: "e" });
    expect((getCalls["e"] ?? 0) - before).toBe(1);
  });

  test("al borrar una sesión, la siguiente herramienta vuelve a consultarla", async () => {
    await emit({ type: "session.deleted", data: { sessionID: "e" } });
    const before = getCalls["e"] ?? 0;
    await hooks["execute.after"]({ tool: "read", sessionID: "e" });
    expect((getCalls["e"] ?? 0) - before).toBe(1);
  });

  test("no se puede consultar la sesión padre: el subagente no se registra como sesión principal", async () => {
    failGet.add("orphan");
    await hooks["execute.after"]({ tool: "read", sessionID: "orphan" });
    expect(sessions.has("orphan")).toBe(false);
    expect((await call("orphan")).session_id).toBeUndefined();
  });

  test("una sesión ya registrada escribe de nuevo: se renueva el registro", async () => {
    const before = registrations["a"] ?? 0;
    await call("a");
    expect((registrations["a"] ?? 0) - before).toBe(1);
  });

  test("Engram devuelve un ID :resume: y se usa ese ID al escribir", async () => {
    const input = await call("resumable");
    expect(input.session_id).toBe("resumable:resume:1");
    expect(memSave(input)).toBe("resumable:resume:1");
  });

  test("Engram apagado: la herramienta sigue sin excepción, y cuando vuelve la siguiente escritura se atribuye", async () => {
    offline = true;
    try {
      expect((await call("f")).session_id).toBeUndefined();
    } finally {
      offline = false;
    }
    expect((await call("f")).session_id).toBe("f");
  });

  test("dos sesiones escriben a la vez: cada una en la suya", async () => {
    const [x, y] = await Promise.all([call("p1"), call("p2")]);
    expect(x.session_id).toBe("p1");
    expect(y.session_id).toBe("p2");
  });

  test("subagente conocido solo por eventos guarda en la sesión principal", async () => {
    await emit({ type: "session.created", data: { sessionID: "sub1", parentID: "a", location: { directory: root } } });
    expect((await call("sub1")).session_id).toBe("a");
    expect(sessions.has("sub1")).toBe(false);
  });

  test("borrar una sesión la cierra en Engram", async () => {
    await emit({ type: "session.deleted", data: { sessionID: "b" } });
    expect(sessions.get("b")!.ended).toBe(true);
    expect(sessions.get("a")!.ended).toBe(false);
  });
});
