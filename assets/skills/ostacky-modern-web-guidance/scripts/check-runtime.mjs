#!/usr/bin/env node

const NODE_FLOOR = 22;
const NPM_FLOOR = 7;

function versionTuple(version) {
  const match = String(version ?? '').match(/(?:^|v)(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return match ? match.slice(1, 4).map((part) => Number(part ?? 0)) : null;
}

function atLeast(version, minimum) {
  const actual = versionTuple(version);
  if (!actual) return false;
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

export function assessRuntime({ runtime, runtimeVersion, nodeVersion, runner, runnerVersion }) {
  const prefix = `${runner || 'unknown runner'} ${runnerVersion || 'version unknown'}`;
  if (!atLeast(nodeVersion, [NODE_FLOOR])) {
    return {
      compatible: false,
      path: null,
      warning: `Skipping MWG: ${runtime || 'unknown runtime'} ${runtimeVersion || 'version unknown'}; ${prefix}; detected Node.js ${nodeVersion || 'version unknown'}, requires Node.js >=22.`,
    };
  }

  if (runtime && runtime !== 'Node.js') {
    return {
      compatible: false,
      path: null,
      warning: `Skipping MWG: ${runtime} ${runtimeVersion || 'version unknown'} with ${prefix} is not verified in the Ostacky compatibility matrix.`,
    };
  }

  if (runner === 'npm') {
    if (!atLeast(runnerVersion, [NPM_FLOOR])) {
      return {
        compatible: false,
        path: null,
        warning: `Skipping MWG: ${prefix}; npx requires npm >=7.`,
      };
    }
    return { compatible: true, path: 'npx', warning: null };
  }

  return {
    compatible: false,
    path: null,
    warning: `Skipping MWG: ${prefix} is not verified in the Ostacky compatibility matrix.`,
  };
}

export function detectRuntime(env = process.env, runtime = process) {
  const userAgent = env.npm_config_user_agent ?? '';
  const match = userAgent.match(/(?:^|\s)(npm|pnpm|bun)\/([^\s]+)/i);
  let runner = env.OSTACKY_MWG_RUNNER ?? match?.[1]?.toLowerCase();
  let runnerVersion = env.OSTACKY_MWG_RUNNER_VERSION ?? match?.[2];
  if (!runnerVersion || runnerVersion === 'undefined' || runnerVersion === 'unknown') {
    runnerVersion = undefined;
  }
  const isBun = typeof globalThis.Bun !== 'undefined' || Boolean(env.BUN_VERSION);
  const runtimeName = isBun ? 'Bun' : 'Node.js';
  const runtimeVersion = isBun
    ? (globalThis.Bun?.version ?? env.BUN_VERSION ?? 'unknown')
    : (runtime.version ?? 'unknown');

  if (!runner && isBun) {
    runner = 'bunx';
    runnerVersion = runtimeVersion;
  }
  return {
    runtime: runtimeName,
    runtimeVersion,
    nodeVersion: runtime.version ?? 'unknown',
    runner: runner ?? 'unknown',
    runnerVersion: runnerVersion ?? 'unknown',
  };
}

function main() {
  const detected = detectRuntime();
  const decision = assessRuntime(detected);
  process.stdout.write(`${JSON.stringify({ ...detected, ...decision }, null, 2)}\n`);
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  main();
}
