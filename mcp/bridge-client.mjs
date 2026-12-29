import { App } from '@modelcontextprotocol/ext-apps';

const version = (typeof window !== 'undefined' && window.__CONTEXT_MONITOR_VERSION__) || '0.0.0';
const app = new App({ name: 'Context & Cache Monitor', version }, {});

const applyCtx = (ctx) => {
  try {
    if (ctx && ctx.theme) {
      document.documentElement.dataset.hostTheme = String(ctx.theme);
    }
    // Preserve Palermo light surface palette and thin light scrollbars even inside dark host themes
    document.documentElement.style.colorScheme = 'light';
  } catch {}
};

app.onhostcontextchanged = (ctx) => applyCtx(ctx);
app.ontoolresult = () => {};

let connected = false;
async function ensureConnected() {
  if (connected) return;
  await app.connect();
  applyCtx(app.getHostContext());
  connected = true;
}

function makeJsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  };
}

async function callAppTool(name, args) {
  await ensureConnected();
  const res = await app.callServerTool({ name, arguments: args || {} });
  if (res && res.structuredContent !== undefined) return res.structuredContent;
  const txt = res && Array.isArray(res.content) && res.content[0] && res.content[0].text;
  try { return txt ? JSON.parse(txt) : {}; } catch { return {}; }
}

async function mcpFetch(urlStr, opts) {
  const method = String((opts && opts.method) || 'GET').toUpperCase();
  const url = new URL(urlStr, 'http://localhost/');
  let body = {};
  if (opts && opts.body) {
    try { body = JSON.parse(opts.body); } catch {}
  }

  if (url.pathname.endsWith('/api/overview')) {
    const data = await callAppTool('get_overview', {
      id: url.searchParams.get('id') || 'all',
      day: url.searchParams.get('day') || '',
      model: url.searchParams.get('model') || 'all',
      hour: url.searchParams.get('hour') ?? '',
    });
    return makeJsonResponse(data);
  }
  if (url.pathname.endsWith('/api/auto-compact') && method === 'GET') {
    return makeJsonResponse(await callAppTool('get_auto_compact', {}));
  }
  if (url.pathname.endsWith('/api/auto-compact') && method === 'POST') {
    return makeJsonResponse(await callAppTool('save_auto_compact', body));
  }
  if (url.pathname.endsWith('/api/auto-compact/trigger-now') && method === 'POST') {
    return makeJsonResponse(await callAppTool('trigger_compact_now', {}));
  }
  if (url.pathname.endsWith('/api/auto-compact/snooze') && method === 'POST') {
    return makeJsonResponse(await callAppTool('snooze_auto_compact', body));
  }
  if (url.pathname.endsWith('/api/auto-compact/test') && method === 'POST') {
    return makeJsonResponse(await callAppTool('test_auto_compact', {}));
  }
  if (url.pathname.endsWith('/api/rtk/install') && method === 'POST') {
    return makeJsonResponse(await callAppTool('install_rtk', {}));
  }
  if (url.pathname.endsWith('/api/rtk/init') && method === 'POST') {
    return makeJsonResponse(await callAppTool('init_rtk_plugin', {}));
  }
  if (url.pathname.endsWith('/api/plugin/check-update') && method === 'POST') {
    return makeJsonResponse(await callAppTool('check_plugin_update', {}));
  }
  if (url.pathname.endsWith('/api/plugin/apply-update') && method === 'POST') {
    return makeJsonResponse(await callAppTool('apply_plugin_update', {}));
  }
  if (url.pathname.endsWith('/api/open-url') && method === 'POST') {
    return makeJsonResponse(await callAppTool('open_external_url', body));
  }
  return { ok: false, status: 404, async json() { return {}; }, async text() { return 'Not found'; } };
}

ensureConnected()
  .catch((err) => console.error('MCP App connect failed:', err))
  .finally(() => {
    if (typeof window.__resolveMcpBridge === 'function') {
      window.__resolveMcpBridge(mcpFetch);
    }
  });
