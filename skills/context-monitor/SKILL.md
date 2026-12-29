---
name: context-monitor
description: Open the Context & Cache Monitor dashboard, inspect Gemini context compaction (CHECKPOINT) and prefix cache hit rates via MCP tools, or configure Auto-Compact & lifecycle hook settings.
---

# Context & Cache Monitor

This plugin bundles:
1. **MCP App (`open_context_monitor`)** — single-source Palermo dashboard mounted in both the left sidebar (full-page `global` view) and the right auxiliary pane (`aux_pane`, `Context & Cache`, with `hideFloatingComposer: true`).
2. **Model-Visible MCP Tools** — `get_context_status` (read-only status, dynamic per-model threshold advice, RTK savings, and recent notable events) and `configure_auto_compact` (safe config updates without hand-editing JSON outside the workspace).
3. **Headless Sidecar Watcher (`sidecars/context-monitor/server.mjs`)** — zero-dependency background Auto-Compact leader daemon with heartbeat coordination (`sidecar-heartbeat.json`), transcript/SQLite read-only analytics, and desktop automation.
4. **Lifecycle Hook (`hooks/context-guard.mjs`)** — handles `SessionStart`, `PreInvocation`, and `Stop` events with 3-layer context lifecycle guards (post-compaction memory ledger, 70%–99% soft-warning subagent offloading, and ≥100% threshold action) plus localized `metadata.user_markdown` banners.

## Common Actions

- **Open the dashboard**: Call `open_context_monitor` or instruct the user to open **Context & Cache** from the left sidebar or the right pane `+` menu.
- **Inspect live context & cache health**: Prefer calling `get_context_status` (optional args: `conversationId`, `day`, `model`).
- **Adjust Auto-Compact settings**: Prefer calling `configure_auto_compact` instead of manually editing `~/.gemini/antigravity/plugin_data/context-monitor/auto-compact.json`:
  - `enabled` (`boolean`)
  - `thresholdMode` (`"auto"` | `"manual_next"` | `"manual_fixed"`)
  - `thresholdK` (`50..500`)
  - `mode` (`"auto_handoff"` | `"ui_send"` | `"toast_confirm"` | `"hook_block"`)
  - `subagentOffload`, `postCompactLedger`, `handoffArchiveOld`, `showHookBanners` (`boolean`)
  - `idleGuardEnabled` (`boolean`), `idleGuardMode` (`"auto"` | `"manual"`), `idleGuardMinK`, `idleGuardResetMin`
  - `idleSeconds`, `cooldownSeconds`, `syncRecommendedThreshold` (`boolean`)
- **Manage plugin (enable / disable / uninstall)**: Link to `[context-monitor](customization://context-monitor)`.
