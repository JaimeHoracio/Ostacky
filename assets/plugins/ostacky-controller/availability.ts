/**
 * availability — qué herramientas del stack están realmente conectadas.
 * "unknown" cubre un OpenCode sin lista de herramientas o un MCP que aún arranca.
 */
export type ToolStatus = "available" | "missing" | "unknown"

export interface Availability {
  codegraph: ToolStatus
  engram: ToolStatus
  controller: ToolStatus
  openspec: ToolStatus
}

/** Bloqueos por pedido antes de dejar pasar cuando no se sabe si la herramienta existe. */
export const UNKNOWN_BLOCK_LIMIT = 2

export const UNKNOWN_AVAILABILITY: Availability = {
  codegraph: "unknown",
  engram: "unknown",
  controller: "unknown",
  openspec: "unknown",
}

const MARKERS: Record<keyof Availability, { server: string; matches: (id: string) => boolean }> = {
  codegraph: { server: "codegraph", matches: (id) => id.includes("codegraph_explore") },
  engram: { server: "engram", matches: (id) => id.includes("mem_search") },
  controller: { server: "ostacky-controller", matches: (id) => id.startsWith("ostacky-controller_") },
  openspec: { server: "openspec", matches: (id) => id.startsWith("openspec_") },
}

export async function detectAvailability(ctx: any): Promise<Availability> {
  let ids: string[]
  try {
    ids = (await ctx.tool.list()).map((tool: { id: string }) => tool.id)
  } catch {
    return { ...UNKNOWN_AVAILABILITY }
  }
  const pending = new Set<string>()
  try {
    const response: any = await ctx.mcp.list()
    for (const server of response?.data ?? response ?? []) {
      if (server?.status?.status === "pending") pending.add(server.name)
    }
  } catch {}
  const result = { ...UNKNOWN_AVAILABILITY }
  for (const key of Object.keys(MARKERS) as (keyof Availability)[]) {
    const { server, matches } = MARKERS[key]
    result[key] = ids.some(matches) ? "available" : pending.has(server) ? "unknown" : "missing"
  }
  return result
}

const NAMES: Record<keyof Availability, string> = {
  codegraph: "CodeGraph",
  engram: "Engram",
  controller: "Ostacky-Controller",
  openspec: "OpenSpec",
}

/** Instrucción de modo básico para el modelo, o null si no falta nada. */
export function degradedNotice(availability: Availability): string | null {
  const missing = (Object.keys(NAMES) as (keyof Availability)[]).filter((key) => availability[key] === "missing")
  if (missing.length === 0) return null
  const names = missing.map((key) => NAMES[key])
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}` : names[0]
  const lines = [
    `[OSTACKY — modo básico: falta ${list}. No llames sus herramientas ni afirmes haberlas usado.`,
    `Avisá al usuario una sola vez por sesión, con este texto: "Ostacky en modo básico: falta ${list}. Ejecutá \`/install-stack\` y reiniciá OpenCode."`,
  ]
  if (availability.controller === "missing") {
    lines.push(
      "Sin Controller: analizá y editá igual; pedí confirmación en lenguaje natural antes de editar, leé antes de editar, corré las pruebas y decí que el cierre no fue verificado por el Controller."
    )
  }
  return `${lines.join(" ")}]`
}
