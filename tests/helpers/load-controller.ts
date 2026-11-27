/**
 * Carga una instancia fresca del MCP ostacky-controller con la raíz del proyecto fijada a
 * `projectRoot`. La raíz se resuelve una vez al cargar el módulo (ver
 * assets/mcp/ostacky-controller/index.js), así que cada raíz temporal necesita su propio
 * import con query de cache-bust y `OSTACKY_PROJECT_ROOT` activo durante ese import.
 */
let importSeq = 0;

export async function loadController(projectRoot: string): Promise<any> {
    const prev = process.env.OSTACKY_PROJECT_ROOT;
    process.env.OSTACKY_PROJECT_ROOT = projectRoot;
    try {
        return await import(`../../assets/mcp/ostacky-controller/index.js?root=${++importSeq}`);
    } finally {
        if (prev === undefined) delete process.env.OSTACKY_PROJECT_ROOT;
        else process.env.OSTACKY_PROJECT_ROOT = prev;
    }
}
