import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleSkewHint, controllerBundleSha256, fingerprintFromToolResult, isAuthoritativeFingerprintResult, resolveControllerBundlePath, skewEvidenceState } from '../assets/plugins/ostacky-controller/index.ts';
import { loadController } from './helpers/load-controller.js';

/**
 * controller-bundle-freshness-gate: el bundle instalado puede quedar viejo
 * respecto de la fuente (visto 2026-12-10: local 09/12 y global 26/10 contra
 * fuente del 10/12) y nada en la sesión lo señalaba — versión estática,
 * ping sin identidad, probe mínimo. El fingerprint es la identidad del
 * código cargado; el plugin compara contra el archivo resuelto (prioridad
 * local: proyecto → global → fallback) y avisa una vez por sesión.
 */

const controllerFile = fileURLToPath(new URL('../assets/mcp/ostacky-controller/index.js', import.meta.url));
const sha256 = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

let tmp: string;
let OstackyController: any;
let prevConfigDir: string | undefined;
beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'bundle-freshness-'));
    // Hermeticidad (F6 blind review): la resolución global no debe depender
    // de la config real de la máquina donde corre el test.
    prevConfigDir = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = join(tmp, 'globalcfg');
    mkdirSync(join(tmp, 'globalcfg'), { recursive: true });
    ({ OstackyController } = await loadController(tmp));
});
afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = prevConfigDir;
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
});

describe('fingerprint del controller', () => {
    it('getState expone buildSha256 igual al sha256 del archivo cargado y persiste entre cargas', async () => {
        const statePath = join(tmp, '.opencode', 'ostacky-state.json');
        mkdirSync(join(tmp, '.opencode'), { recursive: true });
        const c = new OstackyController({ statePath });
        await c.startRequest({ requestId: 'fp-test' });
        const expected = sha256(controllerFile);
        expect(expected).toMatch(/^[0-9a-f]{64}$/);
        const s1: any = await c.getState();
        expect(s1.buildSha256).toBe(expected);
        expect(c.buildSha256).toBe(expected);

        const c2 = new OstackyController({ statePath });
        const s2: any = await c2.getState();
        expect(s2.buildSha256).toBe(expected);
    });
});

describe('bundleSkewHint (pura)', () => {
    it('mismo sha → sin hint', () => {
        expect(bundleSkewHint({ buildSha256: 'aaa' }, 'aaa')).toBeNull();
    });
    it('sha distinto en disco → hint accionable (reinstalar + reiniciar sesión)', () => {
        const hint = bundleSkewHint({ buildSha256: 'aaa' }, 'bbb');
        expect(hint).toContain('reinici');
    });
    it('campo ausente (bundle anterior al fingerprint) → hint aunque el disco coincida con cualquier valor', () => {
        expect(bundleSkewHint({}, 'bbb')).not.toBeNull();
        expect(bundleSkewHint({ buildSha256: null }, 'bbb')).not.toBeNull();
        // F4: sin disco legible tampoco hay señal en esta rama.
        expect(bundleSkewHint({}, null)).toBeNull();
    });
    it('disco desconocido con fingerprint presente → sin hint (no inventa)', () => {
        expect(bundleSkewHint({ buildSha256: 'aaa' }, null)).toBeNull();
    });
    it('sin state → sin hint', () => {
        expect(bundleSkewHint(null, 'bbb')).toBeNull();
        expect(bundleSkewHint(undefined, 'bbb')).toBeNull();
    });
});

describe('skewEvidenceState (evidencia del prompt: sin señal != bundle viejo)', () => {
    it('sin captura y slot sin estampar → null: primer prompt sin hint aunque haya disco', () => {
        expect(skewEvidenceState(undefined, {})).toBeNull();
        expect(skewEvidenceState(undefined, { buildSha256: null })).toBeNull();
        expect(skewEvidenceState(undefined, null)).toBeNull();
        expect(bundleSkewHint(skewEvidenceState(undefined, {}), 'bbb')).toBeNull();
    });
    it('sin captura pero slot estampado → usa el fingerprint del slot', () => {
        expect(skewEvidenceState(undefined, { buildSha256: 'aaa' })).toEqual({ buildSha256: 'aaa' });
        expect(bundleSkewHint(skewEvidenceState(undefined, { buildSha256: 'aaa' }), 'aaa')).toBeNull();
        expect(bundleSkewHint(skewEvidenceState(undefined, { buildSha256: 'aaa' }), 'bbb')).not.toBeNull();
    });
    it('captura autoritativa "" (bundle anterior al fingerprint) → sigue avisando', () => {
        const ev = skewEvidenceState('', { buildSha256: 'aaa' });
        expect(ev?.buildSha256).toBeUndefined();
        expect(bundleSkewHint(ev, 'bbb')).not.toBeNull();
    });
    it('captura viva con hash manda sobre el slot', () => {
        expect(skewEvidenceState('ccc', { buildSha256: 'aaa' })).toEqual({ buildSha256: 'ccc' });
        expect(bundleSkewHint(skewEvidenceState('ccc', {}), 'ccc')).toBeNull();
    });
});

describe('resolveControllerBundlePath (prioridad local)', () => {
    it('sin config → fallback por convención local', () => {
        expect(resolveControllerBundlePath(tmp)).toBe(join(tmp, '.opencode', 'mcp', 'ostacky-controller', 'index.js'));
    });
    it('opencode.json del proyecto manda: devuelve el path del comando configurado', () => {
        writeFileSync(
            join(tmp, 'opencode.json'),
            JSON.stringify({ mcp: { 'ostacky-controller': { type: 'local', command: ['node', '/custom/bundle/index.js'] } } }),
            'utf-8',
        );
        expect(resolveControllerBundlePath(tmp)).toBe('/custom/bundle/index.js');
    });
    it('opencode.jsonc con comentarios también resuelve', () => {
        writeFileSync(
            join(tmp, 'opencode.jsonc'),
            '// config\n{\n  "mcp": { "ostacky-controller": { "command": ["node", "/jsonc/bundle/index.js"] } }\n}\n',
            'utf-8',
        );
        expect(resolveControllerBundlePath(tmp)).toBe('/jsonc/bundle/index.js');
    });
});

describe('controllerBundleSha256 (cache gateado por mtime)', () => {
    it('hashea el archivo, detecta el cambio por mtime y devuelve null si no existe', () => {
        const p = join(tmp, 'bundle.js');
        writeFileSync(p, 'abc', 'utf-8');
        const h1 = controllerBundleSha256(p);
        expect(h1).toBe(createHash('sha256').update('abc').digest('hex'));
        expect(controllerBundleSha256(p)).toBe(h1);

        writeFileSync(p, 'xyz', 'utf-8');
        const future = new Date(Date.now() + 5000);
        utimesSync(p, future, future);
        const h2 = controllerBundleSha256(p);
        expect(h2).not.toBe(h1);
        expect(h2).toBe(createHash('sha256').update('xyz').digest('hex'));

        expect(controllerBundleSha256(join(tmp, 'no-existe.js'))).toBeNull();
    });
});

describe('fingerprintFromToolResult (F3: evidencia viva del proceso cargado)', () => {
    const fp = 'a'.repeat(64);
    it('extrae el hash de un resultado objeto y de uno serializado', () => {
        expect(fingerprintFromToolResult({ pong: true, buildSha256: fp })).toBe(fp);
        expect(fingerprintFromToolResult(JSON.stringify({ state: { buildSha256: fp } }))).toBe(fp);
    });
    it('sin hash en el resultado → null (la ausencia nunca se inventa acá)', () => {
        expect(fingerprintFromToolResult({ pong: true })).toBeNull();
        expect(fingerprintFromToolResult(null)).toBeNull();
        expect(fingerprintFromToolResult(undefined)).toBeNull();
        expect(fingerprintFromToolResult('sin fingerprint visible')).toBeNull();
    });
    it('hash anidado en {output: "<json>"} se encuentra (regresión ronda 3)', () => {
        expect(fingerprintFromToolResult({ output: JSON.stringify({ buildSha256: fp }) })).toBe(fp);
    });
});

describe('isAuthoritativeFingerprintResult (ausencia solo con forma exitosa)', () => {
    const fp = 'b'.repeat(64);
    it('ping exitoso y get_state exitoso son autoritativos, con y sin hash', () => {
        expect(isAuthoritativeFingerprintResult({ pong: true, degraded: false })).toBe(true);
        expect(isAuthoritativeFingerprintResult({ pong: true, buildSha256: fp })).toBe(true);
        // get_state del MCP devuelve el state completo + callerSessionId (su marca exclusiva)
        expect(isAuthoritativeFingerprintResult({ state: 'EXECUTING_INLINE', revision: 3, callerSessionId: 'ses_1', buildSha256: fp })).toBe(true);
        expect(isAuthoritativeFingerprintResult({ state: 'EXECUTING_INLINE', revision: 3, callerSessionId: 'ses_1' })).toBe(true);
        expect(isAuthoritativeFingerprintResult({ state: 'EXECUTING_INLINE', revision: 3, callerSessionId: null })).toBe(true);
    });
    it('start_request no es autoritativo: su forma mínima {state,revision} no infiere ausencia', () => {
        expect(isAuthoritativeFingerprintResult({ state: 'INTERPRETATION_PENDING', revision: 24, requestId: 'req-1', ownerSessionId: 'ses_1', continued: false })).toBe(false);
        expect(isAuthoritativeFingerprintResult({ state: 'EXECUTION_ANALYSIS', revision: 26, routeChoice: 'DIRECT' })).toBe(false);
        expect(isAuthoritativeFingerprintResult({ state: 'ROUTE_DECISION_PENDING', revision: 3 })).toBe(false);
    });
    it('conflict de start_request (con callerSessionId) tampoco es autoritativo', () => {
        expect(isAuthoritativeFingerprintResult({ conflict: true, state: 'EXECUTING_INLINE', revision: 3, callerSessionId: 'ses_2' })).toBe(false);
    });
    it('errores y resultados sin forma no son autoritativos (no inferir ausencia)', () => {
        expect(isAuthoritativeFingerprintResult({ error: 'x', current_state: 'EXECUTING_INLINE' })).toBe(false);
        expect(isAuthoritativeFingerprintResult({})).toBe(false);
        expect(isAuthoritativeFingerprintResult(null)).toBe(false);
        expect(isAuthoritativeFingerprintResult('texto plano')).toBe(false);
    });
    it('formas envueltas {output:<json>} y content[].text también cuentan (regresión ronda 4)', () => {
        expect(isAuthoritativeFingerprintResult({ output: JSON.stringify({ pong: true }) })).toBe(true);
        expect(isAuthoritativeFingerprintResult({ output: JSON.stringify({ state: 'EXECUTING_INLINE', revision: 3, callerSessionId: 'ses_1' }) })).toBe(true);
        expect(isAuthoritativeFingerprintResult({ output: JSON.stringify({ state: 'INTERPRETATION_PENDING', revision: 24, continued: false }) })).toBe(false);
        expect(isAuthoritativeFingerprintResult([{ type: 'text', text: JSON.stringify({ pong: true }) }])).toBe(true);
        expect(isAuthoritativeFingerprintResult({ output: JSON.stringify({ error: 'x', current_state: 'EXECUTING_INLINE' }) })).toBe(false);
    });
});
