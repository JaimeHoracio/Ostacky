import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// El root del controller se resuelve una vez por instancia de módulo, así que cada
// caso importa el MCP desde cero (query de cache-bust) con el cwd que corresponde.
let importSeq = 0;

const EXECUTING = {
    state: 'EXECUTING_INLINE',
    executionMode: 'INLINE',
    tasks: {},
    expectedTasks: [],
    audit: [],
    auditSeq: 0,
    allowedFiles: {},
    deniedFiles: {},
    sensitivePatterns: ['**/.env*'],
    fileFingerprints: {},
};

type AnyController = { completeTask: (args: any) => Promise<any> };

/**
 * Importa una instancia fresca del MCP con cwd en `cwd` y state en `statePath`.
 * La resolución del root se fuerza antes de devolver, así un root inválido
 * rechaza la promesa acá (equivale a fallar al arrancar el MCP).
 */
async function loadControllerWithCwd(cwd: string, statePath: string): Promise<AnyController> {
    const prevCwd = process.cwd();
    const prevEnvRoot = process.env.OSTACKY_PROJECT_ROOT;
    delete process.env.OSTACKY_PROJECT_ROOT;
    process.chdir(cwd);
    try {
        const mod = await import(`../assets/mcp/ostacky-controller/index.js?slot-test=${++importSeq}`);
        // Fuerza la resolución del root (lanza si no existe).
        mod.getProjectRoot(statePath);
        return new mod.OstackyController({ statePath, initialState: structuredClone(EXECUTING) });
    } finally {
        process.chdir(prevCwd);
        if (prevEnvRoot === undefined) delete process.env.OSTACKY_PROJECT_ROOT;
        else process.env.OSTACKY_PROJECT_ROOT = prevEnvRoot;
    }
}

/** Caso real: el MCP arranca en la raíz del proyecto y el state es un slot. */
function loadControllerWithStatePath(statePath: string): Promise<AnyController> {
    const root = dirname(dirname(dirname(statePath))); // <root>/.opencode/sessions/pool-NN.json
    return loadControllerWithCwd(root, statePath);
}

describe('projectRoot con session slots', () => {
    let root: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'ostacky-root-'));
        mkdirSync(join(root, '.opencode', 'sessions'), { recursive: true });
        mkdirSync(join(root, 'app'), { recursive: true });
        writeFileSync(join(root, 'app', 'x.ts'), 'export const a = 1;\n');
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('acepta ruta relativa dentro del proyecto con state de slot', async () => {
        const ctl = await loadControllerWithStatePath(join(root, '.opencode', 'sessions', 'pool-01.json'));
        const r = await ctl.completeTask({ taskId: 'T1', filePath: 'app/x.ts' });
        expect(r.error).toBeUndefined();
    });

    it('acepta ruta absoluta dentro del proyecto con state de slot', async () => {
        const ctl = await loadControllerWithStatePath(
            join(root, '.opencode', 'sessions', 'pool-01.json')
        );
        const r = await ctl.completeTask({ taskId: 'T1', filePath: join(root, 'app', 'x.ts') });
        expect(r.error).toBeUndefined();
    });

    it('con cwd en un subdirectorio, la raíz es el ancestro con .opencode/', async () => {
        // Un repo real tiene .git; sin .git la búsqueda no sube (ver el caso siguiente).
        mkdirSync(join(root, '.git'), { recursive: true });
        const ctl = await loadControllerWithCwd(
            join(root, 'app'),
            join(root, '.opencode', 'sessions', 'pool-01.json')
        );
        const r = await ctl.completeTask({ taskId: 'T1', filePath: 'app/x.ts' });
        expect(r.error).toBeUndefined();
    });

    it('no sube más allá de la raíz de git (un .opencode/ por encima del repo no se usa)', async () => {
        // Estructura: <outer>/.opencode/ (padre) y <outer>/repo/.git + repo/app (sin .opencode/)
        const outer = mkdtempSync(join(tmpdir(), 'ostacky-outer-'));
        mkdirSync(join(outer, '.opencode'), { recursive: true });
        mkdirSync(join(outer, 'repo', '.git'), { recursive: true });
        mkdirSync(join(outer, 'repo', 'app'), { recursive: true });
        await expect(loadControllerWithCwd(join(outer, 'repo', 'app'), join(outer, 'x.json'))).rejects.toThrow(
            'no contiene .opencode/'
        );
        rmSync(outer, { recursive: true, force: true });
    });

    it('sin git no sube: solo mira process.cwd()', async () => {
        const outer = mkdtempSync(join(tmpdir(), 'ostacky-nogit-'));
        mkdirSync(join(outer, '.opencode'), { recursive: true });
        mkdirSync(join(outer, 'sub'), { recursive: true });
        await expect(loadControllerWithCwd(join(outer, 'sub'), join(outer, 'x.json'))).rejects.toThrow(
            'no contiene .opencode/'
        );
        rmSync(outer, { recursive: true, force: true });
    });

    it('sin .opencode/ en ningún ancestro, falla con mensaje claro', async () => {
        const bare = mkdtempSync(join(tmpdir(), 'ostacky-bare-'));
        await expect(loadControllerWithCwd(bare, join(bare, 'x.json'))).rejects.toThrow('no contiene .opencode/');
        rmSync(bare, { recursive: true, force: true });
    });

    it('el error de ruta muestra la raíz usada', async () => {
        const ctl = await loadControllerWithStatePath(
            join(root, '.opencode', 'sessions', 'pool-01.json')
        );
        const r = await ctl.completeTask({ taskId: 'T1', filePath: '../../etc/passwd' });
        expect(r.error).toContain(root);
    });

    it('paridad plugin/MCP: misma ruta, mismo veredicto con state de slot', async () => {
        const statePath = join(root, '.opencode', 'sessions', 'pool-01.json');
        const prevCwd = process.cwd();
        const prevEnvRoot = process.env.OSTACKY_PROJECT_ROOT;
        delete process.env.OSTACKY_PROJECT_ROOT;
        process.chdir(root);
        try {
            const mcp = await import(`../assets/mcp/ostacky-controller/index.js?parity=${++importSeq}`);
            const plugin = await import('../assets/plugins/ostacky-controller/index.ts');
            const cases = ['app/x.ts', '../x', 'app/../../etc/passwd', join(root, 'app', 'x.ts'), '/etc/passwd'];
            for (const filePath of cases) {
                expect(mcp.isPathInsideProject(filePath, statePath)).toBe(
                    plugin.isPathInsideProject(filePath, root)
                );
            }
        } finally {
            process.chdir(prevCwd);
            if (prevEnvRoot === undefined) delete process.env.OSTACKY_PROJECT_ROOT;
            else process.env.OSTACKY_PROJECT_ROOT = prevEnvRoot;
        }
    });
});
