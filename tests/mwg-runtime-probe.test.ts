import { describe, expect, it } from 'bun:test';
import { assessRuntime, detectRuntime } from '../assets/skills/ostacky-modern-web-guidance/scripts/check-runtime.mjs';

describe('MWG runtime compatibility probe', () => {
  it('selects npx only when Node.js is at least 22 and npm is at least 7', () => {
    expect(assessRuntime({ nodeVersion: 'v22.0.0', runner: 'npm', runnerVersion: '10.5.0' })).toEqual({
      compatible: true,
      path: 'npx',
      warning: null,
    });
  });

  it('warns and skips npx when the Node.js runtime is below 22', () => {
    const result = assessRuntime({ nodeVersion: 'v20.19.0', runner: 'npm', runnerVersion: '10.5.0' });

    expect(result.compatible).toBe(false);
    expect(result.path).toBeNull();
    expect(result.warning).toContain('Node.js v20.19.0');
    expect(result.warning).toContain('requires Node.js >=22');
  });

  it('warns and skips npx when npm is below 7', () => {
    const result = assessRuntime({ nodeVersion: 'v22.1.0', runner: 'npm', runnerVersion: '6.14.18' });

    expect(result.compatible).toBe(false);
    expect(result.path).toBeNull();
    expect(result.warning).toContain('npm 6.14.18');
    expect(result.warning).toContain('requires npm >=7');
  });

  it('does not claim pnpx compatibility without a verified matrix entry', () => {
    const result = assessRuntime({ nodeVersion: 'v22.1.0', runner: 'pnpm', runnerVersion: '9.1.0' });

    expect(result.compatible).toBe(false);
    expect(result.path).toBeNull();
    expect(result.warning).toContain('pnpm 9.1.0');
    expect(result.warning).toContain('not verified');
  });

  it('warns for Bun package-runner paths until a version is verified', () => {
    for (const runner of ['bunx', 'bunx --bun']) {
      const result = assessRuntime({ nodeVersion: 'v22.1.0', runner, runnerVersion: '1.1.0' });

      expect(result.compatible).toBe(false);
      expect(result.path).toBeNull();
      expect(result.warning).toContain(`${runner} 1.1.0`);
      expect(result.warning).toContain('not verified');
    }
  });

  it('does not select npx when the detected runtime is Bun', () => {
    const result = assessRuntime({
      runtime: 'Bun',
      nodeVersion: 'v22.1.0',
      runner: 'npm',
      runnerVersion: '10.5.0',
    });

    expect(result.compatible).toBe(false);
    expect(result.path).toBeNull();
    expect(result.warning).toContain('Bun');
    expect(result.warning).toContain('not verified');
  });

  it('warns for an unknown package runner and includes its detected version', () => {
    const result = assessRuntime({ nodeVersion: 'v22.1.0', runner: 'yarn', runnerVersion: '4.2.0' });

    expect(result.compatible).toBe(false);
    expect(result.path).toBeNull();
    expect(result.warning).toContain('yarn 4.2.0');
    expect(result.warning).toContain('not verified');
  });

  it('reports an unavailable runner version as unknown rather than undefined', () => {
    const detected = detectRuntime(
      { npm_config_user_agent: 'npm/undefined node/v22.1.0' },
      { version: 'v22.1.0' },
    );

    expect(detected.runner).toBe('npm');
    expect(detected.runnerVersion).toBe('unknown');
  });
});
