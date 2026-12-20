import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindSession, readIndex, recordRequestSummary } from '../src/session-store.ts';
import { parsePoolConfig } from '../src/session-slots.ts';
import { OstackyController } from '../assets/mcp/ostacky-controller/index.js';
import plugin, { compactionResumeNote, recoveryPending } from '../assets/plugins/ostacky-controller/index.ts';

/**
 * Cambios de progreso entre sesiones (pasos 1-5):
 *  1. aviso read-only de requests huérfanas al asignar slot
 *  2. nota de pendientes al compactador (hook compaction)
 *  3. replan invalida lastHandoff/fallback obsoletos
 *  4. replaceSlot emite evento de auditoría slot_takeover
 *  5. cobertura en modo slots y en el hook real
 */

const HOUR = 3_600_000;
const cfg = parsePoolConfig({});
let root = '';
let prevEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'progress-slot-mode-'));
  prevEnv = { OSTACKY_STATE_PATH: process.env.OSTACKY_STATE_PATH, OSTACKY_SESSION_SLOTS: process.env.OSTACKY_SESSION_SLOTS };
});

afterEach(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('1. aviso de requests huérfanas (solo lectura)', () => {
  it('una sesión nueva ve la request huérfana sin reasignarla', () => {
    const now = Date.now();
    const a = bindSession({ opencodeDir: root, sessionId: 'sesA', now: now - 2 * HOUR, cfg });
    if (a.kind !== 'bound') throw new Error('setup');
    recordRequestSummary(root, 'sesA', { requestId: 'req-A', changeId: 'chg-A', state: 'EXECUTING_INLINE' }, now - 2 * HOUR);

    const b = bindSession({ opencodeDir: root, sessionId: 'sesB', now, cfg });
    expect(b.kind).toBe('bound');
    expect(b.kind === 'bound' && b.slot).not.toBe(a.slot);
    expect(b.notify.join(' ')).toContain('chg-A');
    expect(b.notify.join(' ')).toContain('No se reasignan');
    expect(readIndex(root).slots[a.slot].requestId).toBe('req-A');
    expect(readIndex(root).slots[a.slot].sessionId).toBe('sesA');
  });

  it('no avisa de requests terminales', () => {
    const now = Date.now();
    bindSession({ opencodeDir: root, sessionId: 'sesA', now: now - 2 * HOUR, cfg });
    recordRequestSummary(root, 'sesA', { requestId: 'req-A', changeId: 'chg-A', state: 'DONE' }, now - 2 * HOUR);
    const b = bindSession({ opencodeDir: root, sessionId: 'sesB', now, cfg });
    expect(b.kind === 'bound' && b.notify.join(' ')).not.toContain('chg-A');
  });

  it('no avisa de sesiones activas (heartbeat reciente)', () => {
    const now = Date.now();
    bindSession({ opencodeDir: root, sessionId: 'sesA', now, cfg });
    recordRequestSummary(root, 'sesA', { requestId: 'req-A', changeId: 'chg-A', state: 'EXECUTING_INLINE' }, now);
    const b = bindSession({ opencodeDir: root, sessionId: 'sesB', now, cfg });
    expect(b.kind === 'bound' && b.notify.join(' ')).not.toContain('chg-A');
  });
});

describe('4. replaceSlot queda auditado', () => {
  it('emite slot_takeover con la sesión anterior y bloquea a la sesión sustituida', () => {
    const now = Date.now();
    const a = bindSession({ opencodeDir: root, sessionId: 'sesA', now: now - 2 * HOUR, cfg });
    if (a.kind !== 'bound') throw new Error('setup');
    recordRequestSummary(root, 'sesA', { requestId: 'req-A', changeId: 'chg-A', state: 'EXECUTING_INLINE' }, now - 2 * HOUR);

    const t = bindSession({ opencodeDir: root, sessionId: 'sesB', now, cfg, replaceSlot: a.slot });
    expect(t.kind).toBe('bound');
    const events = t.kind === 'bound' ? t.auditEvents ?? [] : [];
    expect(events).toHaveLength(1);
    expect(events[0].decision).toBe('slot_takeover');
    expect(events[0].reasoning).toContain('previousSessionId=sesA');
    expect(events[0].reasoning).toContain('requestId=req-A');

    const again = bindSession({ opencodeDir: root, sessionId: 'sesA', now, cfg });
    expect(again.kind).toBe('blocked');
  });
});

describe('3. replan invalida handoff obsoleto (modo legado)', () => {
  it('cambiar expectedTasks descarta lastHandoff y el hint muestra los IDs nuevos', async () => {
    const statePath = join(root, '.opencode', 'ostacky-state.json');
    const c = new OstackyController({ statePath });
    await c.setExpectedTasks({ taskIds: ['T1', 'T2'] });
    await c.setHandoff({ summary: 'antes del replan', nextSteps: [], pendingTasks: ['T1', 'T2'] });
    await c.setExpectedTasks({ taskIds: ['A1', 'A2'] });

    const st = await new OstackyController({ statePath }).getState();
    expect(st.lastHandoff).toBeNull();
    expect(recoveryPending(st, root).pending).toEqual(['A1', 'A2']);
  });

  it('re-registrar la misma lista conserva el handoff', async () => {
    const statePath = join(root, '.opencode', 'ostacky-state.json');
    const c = new OstackyController({ statePath });
    await c.setExpectedTasks({ taskIds: ['T1', 'T2'] });
    await c.setHandoff({ summary: 'manual', nextSteps: ['x'], pendingTasks: ['T2'] });
    await c.setExpectedTasks({ taskIds: ['T1', 'T2'] });

    const st = await new OstackyController({ statePath }).getState();
    expect(st.lastHandoff?.summary).toBe('manual');
  });
});

describe('2. compactación lleva los pendientes al compactador', () => {
  it('la nota incluye pendientes, request y la instrucción de retomar', () => {
    const note = compactionResumeNote(['T3', 'T4'], 'req-1');
    expect(note).toContain('T3, T4');
    expect(note).toContain('req-1');
    expect(note).toContain('ostacky_get_state');
  });

  it('el hook compaction real añade la nota a event.system y escribe el fallback', async () => {
    process.env.OSTACKY_SESSION_SLOTS = 'off';
    mkdirSync(join(root, '.opencode'), { recursive: true });
    const statePath = join(root, '.opencode', 'ostacky-state.json');
    process.env.OSTACKY_STATE_PATH = statePath;
    writeFileSync(statePath, JSON.stringify({
      requestId: 'req-1',
      state: 'EXECUTING_INLINE',
      expectedTasks: ['T1', 'T2', 'T3'],
      tasks: { T1: { status: 'COMPLETED' } },
      lastHandoff: null,
    }));

    const hooks: Record<string, (event: any) => unknown> = {};
    const ctx: any = {
      location: { directory: root },
      session: { hook: (name: string, fn: any) => { hooks[name] = fn; } },
      tool: { hook: () => {}, transform: () => {} },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: async function* () {} }) },
    };
    await (plugin as any).setup(ctx);

    const event: any = { sessionID: 'ses-x', messages: [], system: [] };
    await hooks.compaction(event);

    const note = event.system.map((p: any) => p.text).join('\n');
    expect(note).toContain('T2, T3');
    expect(note).toContain('req-1');
    expect(existsSync(join(root, '.opencode', '.ostacky-handoff-compaction.json'))).toBe(true);
    const fb = JSON.parse(readFileSync(join(root, '.opencode', '.ostacky-handoff-compaction.json'), 'utf-8'));
    expect(fb.pendingTasks).toEqual(['T2', 'T3']);
  });
});
