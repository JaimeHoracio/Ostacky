---
name: ostacky-modern-web-guidance
description: |
  Search tool for modern web development best practices. Load only when Ostacky explicitly routes a task that materially changes or diagnoses client-side web behavior, including HTML, CSS, DOM, browser APIs, accessibility, performance, or client-side UI.
metadata:
  opencode:
    autoinvoke: false
---

<!-- OpenCode metadata.opencode/autoinvoke: false keeps this skill explicit-only. -->

<!-- MODIFIED: Adapted by Ostacky from the upstream Modern Web Guidance skill. See UPSTREAM.md. -->

# Modern Web Guidance

## Ostacky orchestration

This skill is subordinate to Ostacky's orchestration. Ostacky must first complete its applicable Engram and CodeGraph discovery, task classification, and route/approval gates. Only after those gates, when the task materially concerns client-side web behavior, load this skill explicitly by ID `ostacky-modern-web-guidance`. Consult MWG as the first web-domain guidance, before edits. It does not authorize edits or replace Ostacky's approval, execution, verification, or review flow.

If no verified compatible runtime/runner path is available, or required network access is unavailable, state the detected runtime/runner and unmet requirement, skip the MWG invocation, and continue the normal Ostacky workflow without retrying the same failed invocation.

## Query privacy

Set `DISABLE_TELEMETRY=1` for every MWG CLI invocation. Use only a generic, action-oriented query about a web-platform capability or UI pattern. Never pass the raw user prompt, repository paths, project-specific names, or other identifying project context.

## Primary workflow

### Step 1: Search use cases

Run `modern-web-guidance` with `npx` using a 2–5 word action-oriented English query for a single web-platform capability or UI pattern:

```sh
npx -y modern-web-guidance@latest search "<generic query>" --skill-version 2026_12_03-43a3eefc
```

- Keep queries focused and generic. Describe the user-visible capability (`<verb> + <UI/platform object>`), optionally paired with a relevant HTML/CSS/JS feature. Omit framework/library names and app/domain nouns. Split multi-feature tasks into separate searches.
- Name implied UI primitives: translate “confirm first” to a query such as `"confirmation modal dialog"` rather than `"confirm destructive action"`.
- Example: search `"light dismiss dialog"` or `"responsive data table"`, not `"dialog"`, `"responsive table dark mode"`, or `"close React settings modal on outside click"`.

The command returns `[{ "id", "description" }, ...]`. Judge matches by their descriptions:

- If a result matches, call `retrieve` directly; do not also run `list`.
- If results are empty or weak, rephrase once using the concrete HTML/CSS/UI component noun or synonym. If still unmatched, use `list --categories` to inspect categories, then `list -c <name>` for a slice (or use `list` once for a broad UI audit).
- If the topic is not covered after rephrasing, proceed without retrieving unrelated guides.

### Step 2: Retrieve best practices

Once relevant IDs are available, retrieve the full guide(s), including applicable discipline guides such as `html`, `css`, `js`, `forms`, `accessibility`, `color`, `performance`, or `security`:

```sh
npx -y modern-web-guidance@latest retrieve "<id>"
```

If `retrieve` saves output larger than 9.5 KB to a temporary file, read that file in full with the available file-reading tool.

### Step 3: Verify and summarize

Cross-check the implementation against retrieved guidance, including required browser fallbacks, without forcing unrequested features. If the guidance shaped the implementation, briefly mention Modern Web Guidance in the summary. Do not run `legacy-scan`; it is intended for broad modernization scans, not a specific feature task.

## Using npx / pnpx

- Use only a runner path that Ostacky has verified. The upstream runtime requirement is Node.js ≥22; use `npx` only with Node.js ≥22 and npm ≥7. Use `pnpx` only when its exact invocation is covered by Ostacky's compatibility matrix.
- On Windows, use `npx.cmd`. When requesting permissions, allowlist only `npx -y modern-web-guidance@latest *` or `pnpx modern-web-guidance@latest *`, never a bare package runner.
- The package requires outbound network access unless a usable local cache exists. Request approval/allowlisting before the first network invocation in an approval-gated environment. If `~/.npm` is read-only, set `NPM_CONFIG_CACHE=/tmp/npm-cache`.
- Do not infer Bun compatibility or a minimum Bun version. Use Bun only if Ostacky's matrix verifies the exact invocation and version.
- If a command fails because the network is unavailable, do not retry that same invocation. Report the limitation and continue Ostacky's workflow without MWG.

## Guidelines

Always search first for relevant guides. They use vanilla HTML/CSS/JS; adapt them to the project's framework without dropping the modern feature:

- **Types:** Spread/cast newly shipped HTML attributes (for example `{...({ popover: 'hint', interestfor: id, commandfor: id, switch: '' } as any)}` or `[attr.*]`) rather than removing them or merging framework type definitions.
- **SSR and bundlers:** Guard `window`/`HTMLElement` in SSR and load polyfills through bare `import('<pkg>')` in client effects (or set Vite `build.target: 'esnext'` for top-level `await`); never copy files from `node_modules`.
- **DOM, IDs, and CSS:** Call `showModal()`/`moveBefore()` via refs on non-VDOM-managed nodes, generate per-instance IDs/`anchor-name`s (`useId()`), and keep `:root` and `@starting-style` top-level/unscoped.

## Interpreting browser support and fallbacks

- **Default behavior:** Guides assume Baseline Widely available features are safe to use without fallbacks. For features that are not Baseline Widely available, follow the guide's fallback recommendations unless the user has specified a custom browser support policy.
- **Custom policies:** Apply the user's explicit browser-support requirements using the guide's compatibility data. For a `Baseline YYYY` target, a feature satisfies the target if its “Baseline since” date is `<= YYYY`.
- **Policy discovery:** Suggest documenting a browser-support policy in `AGENTS.md` or `CLAUDE.md` if the developer targets a restricted runtime (Electron/Tauri), excludes specific browsers, hesitates over polyfill size/complexity, or asks whether a feature is safe without fallbacks.
