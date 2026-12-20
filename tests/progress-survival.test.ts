import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OstackyController } from '../assets/mcp/ostacky-controller/index.js';
import { compactionPayload } from '../assets/plugins/ostacky-controller/index.ts';

/**
 * Regresión del objetivo "el progreso sobrevive": el state en disco es la única
 * fuente. Cada escenario reinstancia el controller sobre el mismo archivo, como
 * ocurre tras compactación, cambio de modelo en la misma sesión o reinicio.
 */

let tmp = '';
let statePath = '';

beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ostacky-progress-'));
    statePath = join(tmp, '.opencode', 'ostacky-state.json');
});

afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
});

/** Simula tasks ya completadas por complete_task, escritas en el state real. */
function markCompleted(ids: string[]) {
    const raw = JSON.parse(readFileSync(statePath, 'utf-8'));
    raw.tasks = raw.tasks ?? {};
    for (const id of ids) raw.tasks[id] = { ...(raw.tasks[id] ?? {}), status: 'COMPLETED' };
    writeFileSync(statePath, JSON.stringify(raw, null, 2), 'utf-8');
}

describe('progreso sobrevive a reinstanciación del controller', () => {
    it('expectedTasks y tasks COMPLETED se leen tras reinstanciar', async () => {
        const c1 = new OstackyController({ statePath });
        await c1.setExpectedTasks({ taskIds: ['T1', 'T2', 'T3'] });
        markCompleted(['T1']);

        const c2 = new OstackyController({ statePath });
        const st = await c2.getState();
        expect(st.expectedTasks).toEqual(['T1', 'T2', 'T3']);
        expect(st.tasks.T1.status).toBe('COMPLETED');
        expect(st.tasks.T2).toBeUndefined();
    });

    it('una escritura posterior de otra instancia no borra el progreso previo', async () => {
        const c1 = new OstackyController({ statePath });
        await c1.setExpectedTasks({ taskIds: ['T1', 'T2'] });
        markCompleted(['T1']);

        const c2 = new OstackyController({ statePath });
        await c2.setHandoff({ summary: 'tras cambio de modelo', nextSteps: ['seguir con T2'] });

        const c3 = new OstackyController({ statePath });
        const st = await c3.getState();
        expect(st.tasks.T1.status).toBe('COMPLETED');
        expect(st.expectedTasks).toEqual(['T1', 'T2']);
    });

    it('la compactación reinyecta solo los pendientes del state recargado', async () => {
        const c1 = new OstackyController({ statePath });
        await c1.setExpectedTasks({ taskIds: ['T1', 'T2', 'T3'] });
        markCompleted(['T1']);

        const reloaded = await new OstackyController({ statePath }).getState();
        const payload = compactionPayload(reloaded, tmp, 'ses-x');
        expect(payload.pendingTasks).toEqual(['T2', 'T3']);
    });
});
