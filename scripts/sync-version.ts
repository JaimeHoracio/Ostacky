import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

interface VersionedItem {
  version?: string;
}

interface Manifest {
  version?: string;
  tag?: string;
  agents?: VersionedItem[];
  commands?: VersionedItem[];
  mcpServers?: VersionedItem[];
  skills?: VersionedItem[];
}

/**
 * Synchronizes package.json's version into manifest.json before builds.
 * Returns whether the manifest changed.
 * If checkOnly is true, throws when version is stale instead of writing.
 */
export function syncVersion(projectRoot: string, checkOnly = false): boolean {
  const packagePath = join(projectRoot, "package.json");
  const manifestPath = join(projectRoot, "manifest.json");
  const packageJson = JSON.parse(readFileSync(packagePath, "utf-8")) as { version?: unknown };
  const version = typeof packageJson.version === "string" ? packageJson.version : "";
  if (!version) throw new Error(`package.json no contiene una versión válida: ${packagePath}`);

  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Manifest;
  let changed = false;
  const update = (target: VersionedItem) => {
    if (target.version !== version) {
      target.version = version;
      changed = true;
    }
  };

  if (manifest.version !== version) {
    manifest.version = version;
    changed = true;
  }
  const tag = `v${version}`;
  if (manifest.tag !== tag) {
    manifest.tag = tag;
    changed = true;
  }
  for (const items of [manifest.agents, manifest.commands, manifest.mcpServers, manifest.skills]) {
    for (const item of items ?? []) update(item);
  }

  if (changed) {
    if (checkOnly) throw new Error(`Versión desactualizada en manifest.json (esperado ${version}, tag v${version})`);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  }

  // Sincronizar versión al agente para que sepa responder "qué versión tenés"
  try {
    const agentPath = join(projectRoot, "assets", "agents", "ostacky.md");
    let agentContent = readFileSync(agentPath, "utf-8");
    const original = agentContent;
    // frontmatter version: version: x.y.z
    if (/^version:\s*.*$/m.test(agentContent)) {
      agentContent = agentContent.replace(/^version:\s*.*$/m, `version: ${version}`);
    } else if (/^---\s*\n/.test(agentContent)) {
      // insert after first --- block
      agentContent = agentContent.replace(/^(---\s*\n[^\-]*?)(\n---)/m, `$1version: ${version}$2`);
    }
    // body: Sos **Ostacky vX.Y.Z**
    agentContent = agentContent.replace(/Sos \*\*Ostacky v[^*]+\*\*/, `Sos **Ostacky v${version}**`);
    // Versión: `x.y.z` — preciso solo el primer backtick tras **Versión:**
    agentContent = agentContent.replace(/(> \*\*Versión:\*\* `)[^`]+(`)/, `$1${version}$2`);
    agentContent = agentContent.replace(/"Ostacky v[^"]+"/, `"Ostacky v${version}"`);
    agentContent = agentContent.replace(/`v[^`]+` si te piden solo el número/, `\`v${version}\` si te piden solo el número`);
    if (agentContent !== original) {
      if (checkOnly) throw new Error(`Versión desactualizada en ${agentPath}`);
      writeFileSync(agentPath, agentContent, "utf-8");
      changed = true;
    }
  } catch (e) {
    if (checkOnly && e instanceof Error && e.message.startsWith("Versión desactualizada")) throw e;
  }

  // Sincronizar versión del controller: literales del McpServer y del log de
  // arranque, y el package.json del árbol dev (quedó en 0.9.6 sin que nada
  // lo verificara). Mismo patrón checkOnly/tolerancia que el agente.
  try {
    let controllerStale = false;
    const controllerPkgPath = join(projectRoot, "assets", "mcp", "ostacky-controller", "package.json");
    if (existsSync(controllerPkgPath)) {
      const controllerPkg = JSON.parse(readFileSync(controllerPkgPath, "utf-8")) as { version?: unknown };
      if (controllerPkg.version !== version) {
        controllerStale = true;
        if (!checkOnly) {
          controllerPkg.version = version;
          writeFileSync(controllerPkgPath, JSON.stringify(controllerPkg, null, 2) + "\n", "utf-8");
        }
      }
    }
    const controllerIndexPath = join(projectRoot, "assets", "mcp", "ostacky-controller", "index.js");
    if (existsSync(controllerIndexPath)) {
      const originalIndex = readFileSync(controllerIndexPath, "utf-8");
      // Falla ruidosa si el formato cambió: un replace sin match dejaría el
      // literal stale con --check en verde (pattern-miss ≠ ya-sincronizado).
      if (!/new McpServer\(\{\s*name:\s*'ostacky-controller',\s*version:\s*'[^']+'/.test(originalIndex)) {
        throw new Error("Versión desactualizada en assets/mcp/ostacky-controller/index.js: patrón McpServer no encontrado (el formato cambió; actualizar scripts/sync-version.ts)");
      }
      if (!/Starting ostacky-controller MCP v[^']*\.\.\./.test(originalIndex)) {
        throw new Error("Versión desactualizada en assets/mcp/ostacky-controller/index.js: patrón de log de arranque no encontrado (el formato cambió; actualizar scripts/sync-version.ts)");
      }
      let indexContent = originalIndex.replace(
        /new McpServer\(\{\s*name:\s*'ostacky-controller',\s*version:\s*'[^']+'/,
        (m) => m.replace(/'[^']*'$/, `'${version}'`)
      );
      indexContent = indexContent.replace(
        /Starting ostacky-controller MCP v[^']*\.\.\./g,
        `Starting ostacky-controller MCP v${version}...`
      );
      if (indexContent !== originalIndex) {
        controllerStale = true;
        if (!checkOnly) writeFileSync(controllerIndexPath, indexContent, "utf-8");
      }
    }
    if (controllerStale) {
      if (checkOnly) throw new Error(`Versión desactualizada en assets/mcp/ostacky-controller (esperado ${version})`);
      changed = true;
    }
  } catch (e) {
    // Stale en checkOnly y pattern-miss (siempre) propagan: nunca verde silencioso.
    if (e instanceof Error && e.message.startsWith("Versión desactualizada")) throw e;
  }

  return changed;
}

const scriptPath = fileURLToPath(import.meta.url);
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath);
if (isDirectRun) {
  const checkOnly = process.argv.includes("--check");
  const projectRoot = resolve(dirname(scriptPath), "..");
  try {
    const changed = syncVersion(projectRoot, checkOnly);
    console.log(checkOnly ? "Versiones verificadas" : changed ? "Versiones sincronizadas en manifest.json" : "Versiones ya estaban sincronizadas");
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
