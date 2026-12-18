import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getUpdateCandidates } from '../src/prompts/helpers.ts';

/**
 * Detección de updates hash-aware: dentro de un mismo release (misma
 * versión), un artefacto reconstruido tiene otro sha256 y debe ofrecerse
 * como actualización — antes el update comparaba solo el string de versión
 * y respondía "Todo está al día" con el bundle viejo instalado.
 */

let root: string;
let opencodeDir: string;

const item = (name: string, version: string, sha256: string | null, extra: any = {}) => ({
    name,
    file: `assets/${name}`,
    description: name,
    version,
    sha256,
    ...extra,
});

const manifest = (over: any = {}) => ({
    version: '0.11.8',
    tag: 'v0.11.8',
    repo: 'test',
    agents: [item('ostacky', '0.11.8', 'aaa')],
    commands: [],
    skills: [],
    mcpServers: [item('ostacky-controller', '0.11.8', 'bundlehash', { sourceSha256: 'treehash' })],
    ...over,
});

const lockEntry = (version: string, sha256?: string) => ({
    version,
    installedAt: '2026-01-01T00:00:00.000Z',
    ...(sha256 !== undefined ? { sha256 } : {}),
});

function writeLock(lock: any) {
    writeFileSync(join(opencodeDir, 'ostacky-lock.json'), JSON.stringify(lock), 'utf-8');
}

function paths(): any {
    return {
        root: opencodeDir,
        agents: join(opencodeDir, 'agents'),
        commands: join(opencodeDir, 'commands'),
        plugins: join(opencodeDir, 'plugins'),
        skills: join(opencodeDir, 'skills'),
        mcp: join(opencodeDir, 'mcp'),
        tools: join(opencodeDir, 'tools'),
    };
}

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'update-candidates-'));
    opencodeDir = join(root, '.opencode');
    mkdirSync(join(opencodeDir, 'agents'), { recursive: true });
    mkdirSync(join(opencodeDir, 'mcp', 'ostacky-controller'), { recursive: true });
    writeFileSync(join(opencodeDir, 'agents', 'ostacky.md'), '# agent');
    writeFileSync(join(opencodeDir, 'mcp', 'ostacky-controller', 'index.js'), '// bundle');
});

afterEach(() => {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
});

describe('getUpdateCandidates hash-aware', () => {
    it('misma versión y mismo hash → sin candidato', () => {
        writeLock({
            version: '0.11.8', agents: { ostacky: lockEntry('0.11.8', 'aaa') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8', 'bundlehash') },
        });
        expect(getUpdateCandidates(manifest() as any, paths())).toEqual([]);
    });

    it('misma versión, hash distinto (bundle reconstruido) → candidato mcpServers', () => {
        writeLock({
            version: '0.11.8', agents: { ostacky: lockEntry('0.11.8', 'aaa') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8', 'oldbundle') },
        });
        const c = getUpdateCandidates(manifest() as any, paths());
        expect(c.map((x) => `${x.type}:${x.item.name}`)).toEqual(['mcpServers:ostacky-controller']);
    });

    it('hash instalado del dominio fuente (sourceSha256) también cuenta como al día', () => {
        writeLock({
            version: '0.11.8', agents: { ostacky: lockEntry('0.11.8', 'aaa') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8', 'treehash') },
        });
        expect(getUpdateCandidates(manifest() as any, paths())).toEqual([]);
    });

    it('versión distinta sigue siendo candidato aunque el hash coincida', () => {
        writeLock({
            version: '0.11.3', agents: { ostacky: lockEntry('0.11.3', 'aaa') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.3', 'bundlehash') },
        });
        const c = getUpdateCandidates(manifest() as any, paths());
        expect(c.map((x) => x.item.name).sort()).toEqual(['ostacky', 'ostacky-controller']);
    });

    it('lockfile legado sin sha256 degrada a solo-versión (misma versión → sin candidato)', () => {
        writeLock({
            version: '0.11.8', agents: { ostacky: lockEntry('0.11.8') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8') },
        });
        expect(getUpdateCandidates(manifest() as any, paths())).toEqual([]);
    });

    it('commands y skills: misma versión y hash distinto → candidato', () => {
        mkdirSync(join(opencodeDir, 'commands'), { recursive: true });
        writeFileSync(join(opencodeDir, 'commands', 'mi-cmd.md'), '# cmd');
        mkdirSync(join(opencodeDir, 'skills', 'mi-skill'), { recursive: true });
        writeFileSync(join(opencodeDir, 'skills', 'mi-skill', 'SKILL.md'), '# skill');
        writeLock({
            version: '0.11.8',
            agents: { ostacky: lockEntry('0.11.8', 'aaa') },
            commands: { 'mi-cmd': lockEntry('0.11.8', 'oldcmd') },
            skills: { 'mi-skill': lockEntry('0.11.8', 'oldskill') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8', 'bundlehash') },
        });
        const m = manifest({
            commands: [item('mi-cmd', '0.11.8', 'cmdhash')],
            skills: [item('mi-skill', '0.11.8', 'skillhash')],
        });
        const c = getUpdateCandidates(m as any, paths());
        expect(c.map((x) => `${x.type}:${x.item.name}`).sort()).toEqual(['commands:mi-cmd', 'skills:mi-skill']);
    });

    it('manifest sin hashes degrada a solo-versión (misma versión → sin candidato aunque el lockfile difiera)', () => {
        writeLock({
            version: '0.11.8', agents: { ostacky: lockEntry('0.11.8', 'loquesea') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8', 'loquesea') },
        });
        const m = manifest({
            agents: [item('ostacky', '0.11.8', null)],
            mcpServers: [item('ostacky-controller', '0.11.8', null)],
        });
        expect(getUpdateCandidates(m as any, paths())).toEqual([]);
    });

    it('agentes: misma versión y hash distinto → candidato', () => {
        writeLock({
            version: '0.11.8', agents: { ostacky: lockEntry('0.11.8', 'oldcontent') },
            mcpServers: { 'ostacky-controller': lockEntry('0.11.8', 'bundlehash') },
        });
        const c = getUpdateCandidates(manifest() as any, paths());
        expect(c.map((x) => `${x.type}:${x.item.name}`)).toEqual(['agents:ostacky']);
    });
});
