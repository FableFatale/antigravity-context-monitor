# AGENTS.md — Coding Agent Guide

This document defines architecture invariants, runtime constraints, and verification commands for AI agents working on `antigravity-context-monitor`.

## Architecture Overview

This plugin coordinates zero-dependency shared modules (`lib/`), a headless managed Sidecar, a pre-bundled MCP App server, and lifecycle hooks over one core engine (`sidecars/context-monitor/server.mjs`):

1. **Shared Zero-Dependency Modules (`lib/`)**:
   - `lib/paths.mjs`: Resolves `PLUGIN_ROOT`, `PLUGIN_DATA`, multi-surface AppData directories (`antigravity` / `antigravity-ide` / `antigravity-cli` / `jetski`), `handoff.mjs` location, and atomic JSON writes (`writeJsonAtomic`).
   - `lib/tool-calls.mjs`: Normalizes tool calls across Antigravity CLI, App 2.0, and IDE (`read_file`/`view_file`, `write_file`/`write_to_file`, `edit_file`/`replace_file_content`/`multi_replace_file_content`, `search_web`/`google_search`, etc.).
   - `lib/host-adapter.mjs`: Isolates undocumented host probes (`ConversationService` Connect-RPC with diagnostics codes, read-only SQLite `gen_metadata` model detection, and `.pbtxt` side-conversation parsing).
2. **Headless Managed Sidecar (`sidecars/context-monitor/server.mjs`)**:
   - Started directly by Antigravity (`sidecar.json`: `has_web_ui: false`, `restart_policy: "always"`).
   - Owns the background Auto-Compact watcher loop via a leader heartbeat (`sidecar-heartbeat.json`), performs strictly read-only RTK status inspection, and handles Windows/macOS desktop automation (`toast_confirm`, `ui_send`).
   - Direct execution is guarded (`isDirectRun`), so importing it from `mcp/server.mjs` never spawns duplicate HTTP servers or background timers; standalone `node sidecars/context-monitor/server.mjs` still serves the HTTP dashboard for local debugging.
3. **Pre-Bundled MCP App Server (`mcp/server.mjs`)**:
   - Imports `@modelcontextprotocol/sdk` from the pre-bundled `mcp/dist/mcp-sdk.bundle.mjs` and injects `mcp/dist/bridge.iife.js` (built via `npm --prefix mcp run build`) into `sidecars/context-monitor/index.html` — zero runtime `mcp/node_modules` required.
   - Exposes `open_context_monitor` as the single UI entrypoint for both `global` (left sidebar full-page) and `aux_pane` (right side pane, `hideFloatingComposer: true`), plus model-visible `get_context_status` and `configure_auto_compact` tools and app-only RPC bridge tools.
   - Skips its fallback 3s watcher tick whenever `isSidecarWatcherAlive()` detects a live Sidecar heartbeat.
4. **Lifecycle Hook (`hooks/context-guard.mjs`)**:
   - Registered for `SessionStart`, `PreInvocation`, and `Stop` in `hooks.json`.
   - Reads the shared `plugin_data/context-monitor/auto-compact.json`, prunes and atomically writes `hook-state.json`, fast-paths repeated `invocationNum > 0` calls when `transcript.jsonl` size/mtime are unchanged, and always bypasses `/compact` prompts immediately (`{}`).
   - Implements the 3-layer context lifecycle engine with localized 5-language `metadata.user_markdown` banners (`showHookBanners`):
     1. **Post-Compaction Deterministic Memory Ledger (`postCompactLedger`)**: Detects recent `CHECKPOINT` steps and injects an exact manifest of pre-checkpoint modified/inspected files (CLI & App/IDE tool names), shell commands, and task checklist steps.
     2. **Soft-Warning Tiered Subagent Offloading (`subagentOffload`)**: Between 70% and 99% of the effective compaction threshold, guides the model to offload heavy searches/reads to `invoke_subagent`.
     3. **Threshold Action (`auto_handoff` / `ui_send` / `toast_confirm` / `hook_block`)**: At ≥100% threshold, injects handoff/wrap-up instructions or hard-blocks execution.

## Critical Invariants (Do Not Break)

1. **Zero Native OS Form Controls & Light Palette in `index.html`**:
   - Never use `<select>`. Use the custom Palermo `.p-select-wrap` + `<input type="hidden">` dropdown component and register it with `initCustomSelect(id)`.
   - Keep `<meta name="color-scheme" content="only light" />`, `:root { color-scheme: light; }`, and custom thin scrollbars so Electron/Chromium never renders dark Windows scrollbars or dark-mode inversion over light surfaces.
2. **Safe HTML Injection in `mcp/server.mjs`**:
   - When injecting bundled JS into `index.html`, always use a replacer callback: `baseHtml.replace('</head>', () => `${shimScripts}\n</head>`)`. Passing a replacement string directly breaks when minified bundles contain `$&`.
3. **PowerShell Encoding Safety in `sidecars/context-monitor/server.mjs`**:
   - Never pass inline multiline Chinese/Unicode scripts via `-Command` to Windows PowerShell 5.1. Always encode scripts as UTF-16LE Base64 with `-EncodedCommand` and set `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`.
4. **Zero External Dependencies in `lib/`, Sidecar & Hook (and Zero Runtime `mcp/node_modules`)**:
   - `lib/*.mjs`, `sidecars/context-monitor/server.mjs`, `sidecars/context-monitor/index.html`, `hooks/context-guard.mjs`, and `hooks/handoff.mjs` must remain zero-dependency (Node built-ins + vanilla HTML/CSS/JS). Only `mcp/` uses `package.json` dependencies at build time to regenerate `mcp/dist/mcp-sdk.bundle.mjs` and `mcp/dist/bridge.iife.js`.
5. **Read-Only Local Data & No Silent Cross-Plugin Mutation**:
   - Never mutate Antigravity's conversation logs, transcripts, SQLite databases, or `~/.gemini/config/config.json`. Never silently patch third-party plugins (e.g. `rtk/hooks.json`) in background timers; only mutate external RTK hook config on explicit user action (`/api/rtk/init` or `/api/rtk/install`). Persist plugin state strictly under `PLUGIN_DATA` (`plugin_data/context-monitor/`).

## Verification Checklist

Run after editing any `.mjs` or `.html` file:

```bash
# 1. Syntax check shared libs, backend, MCP App, and Hooks
node --check lib/paths.mjs
node --check lib/tool-calls.mjs
node --check lib/host-adapter.mjs
node --check sidecars/context-monitor/server.mjs
node --check mcp/server.mjs
node --check hooks/context-guard.mjs
node --check hooks/handoff.mjs

# 2. Validate index.html (zero <select>, zero missing DOM IDs, single </head>)
node -e "
const fs = require('fs');
const html = fs.readFileSync('sidecars/context-monitor/index.html', 'utf8');
const selects = (html.match(/<select\b/gi) || []).length;
const heads = (html.match(/<\/head>/gi) || []).length;
const ids = new Set([...html.matchAll(/\bid=['\"]([^'\"]+)['\"]/g)].map(m => m[1]));
const refs = [...html.matchAll(/getElementById\(['\"]([^'\"]+)['\"]\)/g)].map(m => m[1]);
const missing = [...new Set(refs.filter(r => !ids.has(r) && !r.startsWith('detail-') && r !== 'clearRankFilter'))];
console.log({ selects, heads, missing });
"

# 3. Run zero-dependency integration tests (works without mcp/node_modules)
npm test
```

## UI Design Principles

- **Calm First Screen**: Keep low-frequency Auto-Compact configuration inside the right slide-over drawer (`#settingsDrawer`); keep the main view focused on the live context strip, 4 KPIs, unified analytics card, and compact request table.
- **No Redundant Switches**: Auto-match chart type to metric (line for cache hit rate, bar for tokens/requests/compactions). Cross-filter from the ranking list and chart bars using removable topbar filter chips rather than duplicate topbar dropdowns.
