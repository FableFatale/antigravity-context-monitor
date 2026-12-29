import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  Server,
  StdioServerTransport,
} from './dist/mcp-sdk.bundle.mjs';
import { readPluginManifest } from '../lib/paths.mjs';
import {
  getFullOverview,
  getAutoCompactStatus,
  updateAutoCompactConfig,
  triggerCompactNow,
  snoozeAutoCompact,
  evaluateAutoCompact,
  isSidecarWatcherAlive,
  installRtkCli,
  initRtkAntigravityPlugin,
  checkPluginUpdate,
  applyPluginUpdate,
  openExternalUrl,
  getIndexHtml,
} from '../sidecars/context-monitor/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://context-monitor/app.html';
const BRIDGE_BUNDLE_PATH = join(__dirname, 'dist', 'bridge.iife.js');
const PLUGIN_VERSION = readPluginManifest().version || '0.0.0';

let cachedBridgeBundle = null;

function getInlineBridgeBundle() {
  if (cachedBridgeBundle !== null) return cachedBridgeBundle;
  const raw = readFileSync(BRIDGE_BUNDLE_PATH, 'utf-8');
  cachedBridgeBundle = raw.replace(/<\/script/gi, '<\\/script');
  return cachedBridgeBundle;
}

function buildMcpAppHtml() {
  const baseHtml = getIndexHtml();
  const bridgeBundle = getInlineBridgeBundle();

  const shimScripts = `
<script>
(function () {
  window.__CONTEXT_MONITOR_VERSION__ = ${JSON.stringify(PLUGIN_VERSION)};
  var resolveBridge;
  window.__mcpBridgeReady = new Promise(function (resolve) { resolveBridge = resolve; });
  window.__resolveMcpBridge = resolveBridge;
  window.fetch = async function (input, init) {
    var handler = await window.__mcpBridgeReady;
    return handler(String(input || ''), init || {});
  };
})();
</script>
<script>${bridgeBundle}</script>
`;

  return baseHtml.replace('</head>', () => `${shimScripts}\n</head>`);
}

function fmtK(tokens) {
  const n = Number(tokens) || 0;
  return n >= 1000 ? `${Math.round(n / 100) / 10}K` : String(n);
}

const server = new Server(
  { name: 'context-monitor', version: PLUGIN_VERSION },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Context & Cache Monitor Dashboard',
      description: 'Live Gemini context compaction, prefix cache hit rate, and Auto-Compact dashboard.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${req.params.uri}`);
  }
  const html = buildMcpAppHtml();
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_context_monitor',
      title: 'Context & Cache',
      description:
        'Open the interactive Context & Cache Monitor dashboard (available full-page from the left sidebar and in the right side pane "+" menu).',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      annotations: {
        title: 'Open Context & Cache Monitor',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Context & Cache', hideFloatingComposer: true },
            { type: 'global', title: 'Context & Cache' },
          ],
        },
      },
    },
    {
      name: 'get_context_status',
      title: 'Get Context & Cache Status',
      description:
        'Inspect current active session context occupancy, prefix cache hit rate, dynamic per-model compaction threshold advice, RTK token savings, and up to 12 recent notable compaction/cache-drop/error events.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: {
            type: 'string',
            description: 'Optional conversation ID to scope metrics; defaults to "all".',
          },
          day: {
            type: 'string',
            description: 'Optional YYYY-MM-DD filter for daily aggregates.',
          },
          model: {
            type: 'string',
            description: 'Optional normalized model name filter; defaults to "all".',
          },
        },
      },
      annotations: {
        title: 'Get Context & Cache Status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: 'configure_auto_compact',
      title: 'Configure Auto-Compact',
      description:
        'Safely update Context & Cache Monitor Auto-Compact settings (mode, threshold, hook toggles, idle guard) without manually editing plugin_data JSON files.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          thresholdMode: {
            type: 'string',
            enum: ['auto', 'manual_next', 'manual_fixed'],
          },
          thresholdK: {
            type: 'number',
            minimum: 50,
            maximum: 500,
          },
          mode: {
            type: 'string',
            enum: ['auto_handoff', 'ui_send', 'toast_confirm', 'hook_block'],
          },
          subagentOffload: { type: 'boolean' },
          postCompactLedger: { type: 'boolean' },
          handoffArchiveOld: { type: 'boolean' },
          showHookBanners: { type: 'boolean' },
          idleGuardEnabled: { type: 'boolean' },
          idleGuardMode: {
            type: 'string',
            enum: ['auto', 'manual'],
          },
          idleGuardMinK: {
            type: 'number',
            minimum: 50,
            maximum: 400,
          },
          idleGuardResetMin: {
            type: 'number',
            minimum: 2,
            maximum: 30,
          },
          idleSeconds: {
            type: 'number',
            minimum: 2,
            maximum: 600,
          },
          cooldownSeconds: {
            type: 'number',
            minimum: 15,
            maximum: 3600,
          },
          syncRecommendedThreshold: {
            type: 'boolean',
            description: 'When true and thresholdMode is omitted, switches thresholdMode back to "auto".',
          },
        },
      },
      annotations: {
        title: 'Configure Auto-Compact',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: 'get_overview',
      title: 'Get Overview Data',
      description: 'App-only tool to fetch live overview metrics and event logs.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          day: { type: 'string' },
          model: { type: 'string' },
          hour: { type: 'string' },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    {
      name: 'get_auto_compact',
      title: 'Get Auto-Compact Status',
      description: 'App-only tool to inspect Auto-Compact configuration and active watermark.',
      inputSchema: { type: 'object', properties: {} },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'save_auto_compact',
      title: 'Save Auto-Compact Config',
      description: 'App-only tool to update Auto-Compact threshold and mode.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          thresholdMode: { type: 'string' },
          thresholdK: { type: 'number' },
          mode: { type: 'string' },
          idleSeconds: { type: 'number' },
          cooldownSeconds: { type: 'number' },
          showHookBanners: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'trigger_compact_now',
      title: 'Trigger Compact Now',
      description: 'App-only tool to immediately send /compact to the active Antigravity window.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'snooze_auto_compact',
      title: 'Snooze Auto-Compact Toast',
      description: 'App-only tool to snooze or temporarily bump threshold.',
      inputSchema: {
        type: 'object',
        properties: {
          seconds: { type: 'number' },
          bumpK: { type: 'number' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'test_auto_compact',
      title: 'Test Auto-Compact',
      description: 'App-only tool to test the selected Auto-Compact trigger mode.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'install_rtk',
      title: 'Install RTK CLI',
      description: 'App-only tool to auto-install RTK CLI via winget/brew/cargo and link telemetry.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'init_rtk_plugin',
      title: 'Init RTK Antigravity Plugin',
      description: 'App-only tool to initialize the Antigravity RTK plugin (never overwrites existing config).',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'check_plugin_update',
      title: 'Check Plugin Update',
      description: 'App-only on-demand tool to check GitHub tags for a newer plugin release.',
      inputSchema: { type: 'object', properties: {} },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'apply_plugin_update',
      title: 'Apply Plugin Update',
      description: 'App-only on-demand tool to fast-forward pull the latest plugin update from GitHub.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'open_external_url',
      title: 'Open External URL',
      description: 'App-only tool to open allowlisted GitHub repository or release URLs in the OS default browser.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
        },
        required: ['url'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;

  if (name === 'open_context_monitor') {
    const st = getAutoCompactStatus();
    const t = st.activeTarget;
    const summary = t
      ? `Context & Cache Monitor ready. Active session "${t.convTitle}" (${t.model}): ${fmtK(t.contextTotal)} / ${st.effectiveThresholdK}K.`
      : `Context & Cache Monitor ready. Effective threshold: ${st.effectiveThresholdK}K (${st.effectiveReason}).`;
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: { ok: true, effectiveThresholdK: st.effectiveThresholdK },
    };
  }

  if (name === 'get_context_status') {
    const ov = getFullOverview({
      id: args.conversationId || 'all',
      day: args.day || '',
      model: args.model || 'all',
      hour: '',
    });
    const ac = ov.autoCompact || {};
    const cfg = ac.config || {};
    const t = ac.activeTarget || null;
    const adv = ov.thresholdAdvice || {};
    const rtk = ov.rtkStats || {};

    const kpis = {
      totalTokens: ov.totalTokens || 0,
      totalRequests: ov.totalRequests || 0,
      totalCompactions: ov.totalCompactions || 0,
      nonCompactDrops: ov.nonCompactDrops || 0,
      totalErrors: ov.totalErrors || 0,
      overallHitRate: ov.overallHitRate || 0,
      estimatedUsdSavings: ov.cacheSavings?.estimatedUsd || 0,
    };

    const notableMap = new Map();
    for (const ev of [...(ov.checkpointEvents || []), ...(ov.dropEvents || []), ...(ov.errorEvents || [])]) {
      const key = `${ev.convId || ''}:${ev.step || 0}:${ev.ts || 0}:${ev.type || ''}`;
      if (!notableMap.has(key)) notableMap.set(key, ev);
    }
    const notableEvents = [...notableMap.values()]
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, 12);

    const lines = [
      `Context & Cache Monitor v${PLUGIN_VERSION}`,
      t
        ? `- Active session: "${t.convTitle}" (${t.model}) — ${fmtK(t.contextTotal)} / ${ac.effectiveThresholdK}K (hit ${t.hitRate}%, busy=${Boolean(t.agentBusy)})`
        : `- Active session: none detected`,
      `- Config: enabled=${Boolean(cfg.enabled)}, mode=${cfg.mode || 'auto_handoff'}, thresholdMode=${ac.thresholdMode || cfg.thresholdMode || 'auto'}, effective=${ac.effectiveThresholdK || 180}K, showHookBanners=${cfg.showHookBanners !== false}`,
      `- Totals (${ov.targetDay || 'all'}): ${fmtK(kpis.totalTokens)} tokens, ${kpis.totalRequests} requests, hit rate ${kpis.overallHitRate}%, ${kpis.totalCompactions} compactions, ${kpis.nonCompactDrops} non-compact drops, ${kpis.totalErrors} errors`,
      `- Recommended threshold: ${fmtK(adv.recommendedCompact || 0)} (observed ceiling ${fmtK(adv.observedCeiling || 0)}, source: ${adv.ceilingSource || 'default'})`,
      rtk.installed && rtk.summary
        ? `- RTK savings: -${fmtK(rtk.summary.totalSaved)} tokens (${rtk.summary.avgSavingsPct}% avg across ${rtk.summary.totalCommands} cmds, hookNeedsPatch=${Boolean(rtk.hookNeedsPatch)})`
        : `- RTK: not installed (Node output-budget fallback active)`,
    ];
    if (notableEvents.length > 0) {
      lines.push(`- Recent notable events (${notableEvents.length}):`);
      for (const ev of notableEvents) {
        const flags = [
          ev.type === 'CHECKPOINT' ? 'CHECKPOINT' : '',
          ev.cacheDrop ? `cacheDrop(${ev.dropReason || 'unknown'})` : '',
          ev.isError ? 'ERROR' : '',
        ].filter(Boolean).join('+');
        lines.push(`  - [${flags || ev.type}] ${ev.convTitle || ev.convId} (${ev.model || 'unknown'}): ${fmtK(ev.contextTotal)}, hit ${ev.hitRate}%`);
      }
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        pluginVersion: PLUGIN_VERSION,
        activeTarget: t,
        effectiveThresholdK: ac.effectiveThresholdK,
        thresholdMode: ac.thresholdMode,
        mode: cfg.mode,
        enabled: cfg.enabled,
        kpis,
        thresholdAdvice: adv,
        modelThresholds: ac.modelThresholds || {},
        rtkSummary: rtk.installed ? rtk.summary : null,
      },
    };
  }

  if (name === 'configure_auto_compact') {
    const patch = { ...args };
    if (patch.syncRecommendedThreshold === true && patch.thresholdMode === undefined) {
      patch.thresholdMode = 'auto';
    }
    delete patch.syncRecommendedThreshold;
    const st = updateAutoCompactConfig(patch);
    const cfg = st.config || {};
    const text = `Updated Auto-Compact config: enabled=${Boolean(cfg.enabled)}, mode=${cfg.mode}, thresholdMode=${st.thresholdMode}, effective=${st.effectiveThresholdK}K (manual=${cfg.thresholdK}K), subagentOffload=${cfg.subagentOffload !== false}, postCompactLedger=${cfg.postCompactLedger !== false}, showHookBanners=${cfg.showHookBanners !== false}.`;
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        ok: true,
        effectiveThresholdK: st.effectiveThresholdK,
        thresholdMode: st.thresholdMode,
        config: cfg,
      },
    };
  }

  if (name === 'get_overview') {
    const data = getFullOverview({
      id: args.id || 'all',
      day: args.day || '',
      model: args.model || 'all',
      hour: args.hour ?? '',
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: data,
    };
  }

  if (name === 'get_auto_compact') {
    const data = getAutoCompactStatus();
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  }

  if (name === 'save_auto_compact') {
    const data = updateAutoCompactConfig(args);
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  }

  if (name === 'trigger_compact_now') {
    const result = await triggerCompactNow('mcp_app_confirm');
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: { result, status: getAutoCompactStatus() },
    };
  }

  if (name === 'snooze_auto_compact') {
    const data = snoozeAutoCompact(args);
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  }

  if (name === 'test_auto_compact') {
    const result = await evaluateAutoCompact(true);
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: { result, status: getAutoCompactStatus() },
    };
  }

  if (name === 'install_rtk') {
    const result = await installRtkCli();
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: result,
    };
  }

  if (name === 'init_rtk_plugin') {
    const result = await initRtkAntigravityPlugin();
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: result,
    };
  }

  if (name === 'check_plugin_update') {
    const result = await checkPluginUpdate();
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: result,
    };
  }

  if (name === 'apply_plugin_update') {
    const result = await applyPluginUpdate();
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: result,
    };
  }

  if (name === 'open_external_url') {
    const result = await openExternalUrl(args.url);
    return {
      content: [{ type: 'text', text: result.message || 'ok' }],
      structuredContent: result,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);

const watcherTimer = setInterval(() => {
  if (isSidecarWatcherAlive()) return;
  evaluateAutoCompact(false).catch(() => {});
}, 3000);
if (typeof watcherTimer.unref === 'function') watcherTimer.unref();
