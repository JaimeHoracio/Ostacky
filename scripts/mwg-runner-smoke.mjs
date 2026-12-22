#!/usr/bin/env node
/**
 * Opt-in network smoke tests for candidate Modern Web Guidance runners.
 *
 * `--matrix` is deliberately offline: it only reports locally detectable
 * versions and does not invoke MWG. A smoke invocation requires both an
 * explicit runner and `--network`.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

const PACKAGE = "modern-web-guidance@latest";
const SKILL_VERSION = "2026_12_03-43a3eefc";
// Keep this generic and action-oriented; never substitute user prompts or paths.
const QUERY = "improve accessible responsive web layouts";
const NODE_MINIMUM = 22;
const NPM_MINIMUM = 7;

const args = process.argv.slice(2);
const matrix = args.includes("--matrix");
const networkOptIn = args.includes("--network");
const runnerIndex = args.indexOf("--runner");
const runner = runnerIndex === -1 ? undefined : args[runnerIndex + 1];
const allowedArgs = new Set(["--matrix", "--network", "--runner"]);
const unknownArgs = args.filter((arg, index) =>
  !allowedArgs.has(arg) && !(index > 0 && args[index - 1] === "--runner")
);

function versionOf(command, commandArgs = ["--version"]) {
  const result = spawnSync(command, commandArgs, {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, DISABLE_TELEMETRY: "1" },
  });
  if (result.error || result.status !== 0) return null;
  return `${result.stdout}${result.stderr}`.trim().split(/\s+/).at(-1) ?? null;
}

function major(version) {
  const match = version?.match(/(?:^|v)(\d+)/);
  return match ? Number(match[1]) : null;
}

function findOnPath(command) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    try {
      accessSync(join(directory, command), constants.X_OK);
      return true;
    } catch {
      // Keep searching; do not execute package-manager shims during matrix mode.
    }
  }
  return false;
}

function runMatrix() {
  const nodeVersion = versionOf(process.execPath);
  const npmVersion = versionOf("npm");
  const pnpmAvailable = findOnPath("pnpm") || findOnPath("pnpx");
  const bunVersion = versionOf("bun");
  const nodeOK = major(nodeVersion) !== null && major(nodeVersion) >= NODE_MINIMUM;
  const npmOK = major(npmVersion) !== null && major(npmVersion) >= NPM_MINIMUM;
  const rows = [
    {
      runner: "npx",
      version: npmVersion,
      status: !nodeOK || !npmOK ? "unsupported" : "untested",
      detail: !nodeOK
        ? `requires Node.js >=${NODE_MINIMUM}`
        : !npmOK
          ? `requires npm >=${NPM_MINIMUM}`
          : "candidate; actual smoke not recorded",
    },
    {
      runner: "pnpx",
      version: pnpmAvailable ? "version not executed (offline-safe)" : null,
      status: !nodeOK || !pnpmAvailable ? "unsupported" : "untested",
      detail: !nodeOK
        ? `requires Node.js >=${NODE_MINIMUM}`
        : pnpmAvailable
          ? "candidate; actual smoke not recorded"
          : "pnpm not detected",
    },
    {
      runner: "bunx",
      version: bunVersion,
      status: !bunVersion ? "unsupported" : "untested",
      detail: bunVersion ? "candidate; actual smoke not recorded" : "Bun not detected",
    },
    {
      runner: "bunx --bun",
      version: bunVersion,
      status: !bunVersion ? "unsupported" : "untested",
      detail: bunVersion ? "candidate; actual smoke not recorded" : "Bun not detected",
    },
  ];

  console.log(`Node.js: ${nodeVersion ?? "not detected"}`);
  console.log("Matrix (offline; no MWG/network command executed):");
  for (const row of rows) {
    console.log(`- ${row.runner} ${row.version ?? "(not detected)"}: ${row.status} — ${row.detail}`);
  }
}

if (unknownArgs.length || (matrix && (runner || networkOptIn)) || (!matrix && !runner)) {
  console.error(
    "Usage:\n" +
      "  node scripts/mwg-runner-smoke.mjs --matrix\n" +
      "  node scripts/mwg-runner-smoke.mjs --runner <npx|pnpx|bunx|bunx-bun> --network"
  );
  process.exit(2);
}

if (matrix) {
  runMatrix();
} else if (!networkOptIn) {
  console.error("Refusing to run a network smoke test without explicit --network opt-in.");
  process.exit(2);
} else {
  const nodeVersion = versionOf(process.execPath);
  if (major(nodeVersion) === null || major(nodeVersion) < NODE_MINIMUM) {
    console.error(`Refusing MWG smoke: Node.js >=${NODE_MINIMUM} is required (detected ${nodeVersion ?? "unknown"}).`);
    process.exit(2);
  }

  let command;
  let commandArgs;
  switch (runner) {
    case "npx": {
      const npmVersion = versionOf("npm");
      if (major(npmVersion) === null || major(npmVersion) < NPM_MINIMUM) {
        console.error(`Refusing npx smoke: npm >=${NPM_MINIMUM} is required (detected ${npmVersion ?? "unknown"}).`);
        process.exit(2);
      }
      command = "npx";
      commandArgs = ["-y", PACKAGE, "search", QUERY, "--skill-version", SKILL_VERSION];
      break;
    }
    case "pnpx":
      command = "pnpx";
      commandArgs = [PACKAGE, "search", QUERY, "--skill-version", SKILL_VERSION];
      break;
    case "bunx":
      command = "bunx";
      commandArgs = [PACKAGE, "search", QUERY, "--skill-version", SKILL_VERSION];
      break;
    case "bunx-bun":
      command = "bunx";
      commandArgs = ["--bun", PACKAGE, "search", QUERY, "--skill-version", SKILL_VERSION];
      break;
    default:
      console.error(`Unknown runner: ${runner}`);
      process.exit(2);
  }

  console.log(`Running explicit ${runner} MWG network smoke with a generic query (telemetry disabled).`);
  const result = spawnSync(command, commandArgs, {
    stdio: "inherit",
    env: { ...process.env, DISABLE_TELEMETRY: "1" },
  });
  if (result.error) {
    console.error(`Smoke failed: ${result.error.message}`);
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
    if (result.status === 0) {
      const version =
        runner === "npx" ? versionOf("npm") :
        runner === "pnpx" ? "pnpm (version not queried)" :
        versionOf("bun");
      console.log(`Smoke passed: ${runner} ${version ?? "(version unavailable)"} — this runner/version pair is supported.`);
    }
  }
}
