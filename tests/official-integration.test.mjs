import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function makeTempDir(prefix = 'acm-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runHook(payload, envOverrides = {}) {
  const res = spawnSync('node', [join(REPO_ROOT, 'hooks', 'context-guard.mjs')], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...envOverrides,
    },
    timeout: 10000,
  });
  assert.equal(res.status, 0, `context-guard failed: stderr=${res.stderr}`);
  return JSON.parse(res.stdout || '{}');
}

function assertStrictHookResultKeys(result) {
  const allowed = new Set(['injectSteps', 'terminationBehavior']);
  for (const key of Object.keys(result)) {
    assert.ok(allowed.has(key), `Unexpected top-level hook key: ${key}`);
  }
}

test('lib/paths.mjs resolves PLUGIN_ROOT, PLUGIN_DATA, multi-surface AppData, and writes atomically', async () => {
  const tmp = makeTempDir('acm-paths-');
  const prevPluginData = process.env.PLUGIN_DATA;
  try {
    const customData = join(tmp, 'custom-plugin-data');
    process.env.PLUGIN_DATA = customData;

    const paths = await import('../lib/paths.mjs');
    assert.ok(existsSync(join(paths.PLUGIN_ROOT, 'plugin.json')));
    assert.equal(paths.resolveHandoffScriptPath(), join(paths.PLUGIN_ROOT, 'hooks', 'handoff.mjs'));
    assert.equal(paths.resolvePluginDataDir(), resolve(customData));

    for (const surface of ['antigravity', 'antigravity-ide', 'antigravity-cli', 'jetski']) {
      const appData = join(tmp, '.gemini', surface);
      const tPath = join(appData, 'brain', 'abc12345-0000-0000-0000-000000000001', '.system_generated', 'logs', 'transcript.jsonl');
      mkdirSync(dirname(tPath), { recursive: true });
      writeFileSync(tPath, '', 'utf-8');
      assert.equal(paths.inferAppDataFromTranscriptPath(tPath), resolve(appData));
    }

    const atomicFile = join(customData, 'sample.json');
    assert.equal(paths.writeJsonAtomic(atomicFile, { ok: true, n: 42 }), true);
    assert.deepEqual(JSON.parse(readFileSync(atomicFile, 'utf-8')), { ok: true, n: 42 });
    const leftovers = readdirSync(customData).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
    else process.env.PLUGIN_DATA = prevPluginData;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('lib/tool-calls.mjs normalizes CLI and App/IDE tool schemas', async () => {
  const { classifyToolCall } = await import('../lib/tool-calls.mjs');

  assert.deepEqual(
    classifyToolCall({ name: 'read_file', args: { Path: '"/tmp/a.js"', StartLine: '10', EndLine: '20' } }),
    { kind: 'read', path: '/tmp/a.js', range: 'L10-20' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'view_file', args: { AbsolutePath: '/tmp/b.js', StartLine: 1, EndLine: 50 } }),
    { kind: 'read', path: '/tmp/b.js', range: 'L1-50' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'view_file', args: { AbsolutePath: '/tmp/full.js' } }),
    { kind: 'read', path: '/tmp/full.js', range: 'full' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'write_file', args: { Path: '/tmp/w1.js' } }),
    { kind: 'write', path: '/tmp/w1.js' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'write_to_file', args: { TargetFile: '/tmp/w2.js' } }),
    { kind: 'write', path: '/tmp/w2.js' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'edit_file', args: { Path: '/tmp/e1.js' } }),
    { kind: 'edit', path: '/tmp/e1.js' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'replace_file_content', args: { TargetFile: '/tmp/e2.js' } }),
    { kind: 'edit', path: '/tmp/e2.js' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'multi_replace_file_content', args: { TargetFile: '/tmp/e3.js' } }),
    { kind: 'edit', path: '/tmp/e3.js' }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'search_web', args: { query: 'antigravity hooks' } }),
    { kind: 'search', queries: ['antigravity hooks'] }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'google_search', args: { queries: ['one', 'two'] } }),
    { kind: 'search', queries: ['one', 'two'] }
  );
  assert.deepEqual(
    classifyToolCall({ name: 'google_search', args: { queries: '["three","four"]' } }),
    { kind: 'search', queries: ['three', 'four'] }
  );
});

test('lib/host-adapter.mjs parses .pbtxt side questions, probes SQLite safely, and reports RPC env error', async () => {
  const tmp = makeTempDir('acm-host-');
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    process.env.ANTIGRAVITY_APP_DATA_DIR = tmp;

    const { callConversationRpc, detectModelFromConversationDb, detectSideQuestions, getLsDiagnostics } =
      await import('../lib/host-adapter.mjs');

    await assert.rejects(
      () => callConversationRpc('ListConversations', {}),
      (err) => err && err.code === 'LS_ENV_MISSING'
    );
    assert.equal(getLsDiagnostics().lastErrorCode, 'LS_ENV_MISSING');

    const convId = '11111111-1111-1111-1111-111111111111';
    const sideId = '22222222-2222-2222-2222-222222222222';
    mkdirSync(join(tmp, 'annotations'), { recursive: true });
    writeFileSync(
      join(tmp, 'annotations', `${convId}.pbtxt`),
      [
        `side_question_cascade_ids: "${sideId}"`,
        `side_question_titles: { key: "${sideId}" value: "Side \\346\\265\\213\\350\\257\\225" }`,
      ].join('\n'),
      'utf-8'
    );
    const sideLog = join(tmp, 'brain', sideId, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(dirname(sideLog), { recursive: true });
    writeFileSync(
      sideLog,
      [
        JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Explain cache TTL</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'The prefix cache TTL depends on model tier and idle gap.' }),
      ].join('\n'),
      'utf-8'
    );

    const basicSide = detectSideQuestions(convId, { appDataDirs: [tmp], includeExcerpts: false });
    assert.deepEqual(basicSide, [{ id: sideId, title: 'Side 测试' }]);

    const richSide = detectSideQuestions(convId, { appDataDirs: [tmp], includeExcerpts: true });
    assert.equal(richSide.length, 1);
    assert.equal(richSide[0].userTurns, 1);
    assert.match(richSide[0].lastReply, /prefix cache TTL/);

    // SQLite DB with gen_metadata table
    mkdirSync(join(tmp, 'conversations'), { recursive: true });
    const dbWithTable = join(tmp, 'conversations', `${convId}.db`);
    const db1 = new DatabaseSync(dbWithTable);
    db1.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db1.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, Buffer.from('\x01gemini-2.5-pro-high\x02'));
    db1.close();

    const detected = detectModelFromConversationDb(convId, {
      appDataDirs: [tmp],
      modelRegex: /\b(gemini-[a-z0-9._-]+)\b/gi,
      normalizeModelName: (s) => `NORM:${s}`,
    });
    assert.equal(detected, 'NORM:gemini-2.5-pro-high');

    // SQLite DB without gen_metadata table should return '' gracefully
    const noTableId = '33333333-3333-3333-3333-333333333333';
    const dbNoTable = join(tmp, 'conversations', `${noTableId}.db`);
    const db2 = new DatabaseSync(dbNoTable);
    db2.exec('CREATE TABLE other_table (id INTEGER PRIMARY KEY);');
    db2.close();
    const missingModel = detectModelFromConversationDb(noTableId, {
      appDataDirs: [tmp],
      modelRegex: /\b(gemini-[a-z0-9._-]+)\b/gi,
    });
    assert.equal(missingModel, '');
  } finally {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('hooks/context-guard.mjs handles SessionStart pruning, /compact bypass, ledger recovery, soft warning, auto_handoff, and Stop', () => {
  const tmp = makeTempDir('acm-hook-');
  try {
    const appData = join(tmp, 'appdata');
    const pluginData = join(tmp, 'plugindata');
    const convId = '44444444-4444-4444-4444-444444444444';
    const tPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
    const artDir = join(appData, 'brain', convId);
    mkdirSync(dirname(tPath), { recursive: true });
    mkdirSync(pluginData, { recursive: true });

    const env = {
      ANTIGRAVITY_APP_DATA_DIR: appData,
      PLUGIN_DATA: pluginData,
      PLUGIN_ROOT: REPO_ROOT,
    };

    // Seed stale >7d entry in hook-state.json
    const staleId = 'stale-conv-0001';
    writeFileSync(
      join(pluginData, 'hook-state.json'),
      JSON.stringify({
        [staleId]: { turnActive: true, updatedAt: Date.now() - 10 * 24 * 60 * 60 * 1000 },
      }),
      'utf-8'
    );
    writeFileSync(
      join(pluginData, 'auto-compact.json'),
      JSON.stringify({
        enabled: true,
        lang: 'en',
        thresholdMode: 'manual_fixed',
        thresholdK: 100,
        mode: 'auto_handoff',
        subagentOffload: true,
        postCompactLedger: true,
        showHookBanners: true,
      }),
      'utf-8'
    );

    // 1. SessionStart prunes stale entry
    const startRes = runHook({ hookEventName: 'SessionStart', conversationId: convId, transcriptPath: tPath }, env);
    assert.deepEqual(startRes, {});
    const stateAfterStart = JSON.parse(readFileSync(join(pluginData, 'hook-state.json'), 'utf-8'));
    assert.equal(staleId in stateAfterStart, false);
    assert.equal(stateAfterStart[convId].fullyIdle, true);

    // 2. /compact bypasses immediately
    const compactRes = runHook(
      { hookEventName: 'PreInvocation', conversationId: convId, lastUserInput: '/compact now', transcriptPath: tPath },
      env
    );
    assert.deepEqual(compactRes, {});

    // 3. Post-CHECKPOINT ledger recovers App/IDE tool calls & emits metadata.user_markdown
    const ledgerLines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-2.5-pro-high',
        tool_calls: [
          { name: 'view_file', args: { AbsolutePath: '/repo/src/read.js', StartLine: 5, EndLine: 25 } },
          { name: 'write_to_file', args: { TargetFile: '/repo/src/new.js' } },
          { name: 'replace_file_content', args: { TargetFile: '/repo/src/edit.js' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'CHECKPOINT' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 15000 }),
    ];
    writeFileSync(tPath, ledgerLines.join('\n') + '\n', 'utf-8');
    const ledgerRes = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, transcriptPath: tPath, artifactDirectoryPath: artDir },
      env
    );
    assertStrictHookResultKeys(ledgerRes);
    const ledgerStep = ledgerRes.injectSteps[0].systemMessage;
    assert.match(ledgerStep.systemMessage, /\/repo\/src\/new\.js \(write\)/);
    assert.match(ledgerStep.systemMessage, /\/repo\/src\/edit\.js \(edit\)/);
    assert.match(ledgerStep.systemMessage, /\/repo\/src\/read\.js \[L5-25\]/);
    assert.ok(ledgerStep.metadata?.user_markdown?.includes('Memory Ledger Injected'));

    // 4. Soft-warning (70% - 99%)
    writeFileSync(
      tPath,
      [
        ...ledgerLines,
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 70000 }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const softRes = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, transcriptPath: tPath, artifactDirectoryPath: artDir },
      env
    );
    assertStrictHookResultKeys(softRes);
    assert.match(softRes.injectSteps[0].systemMessage.systemMessage, /Tiered Subagent Offloading/);
    assert.ok(softRes.injectSteps[0].systemMessage.metadata?.user_markdown?.includes('Soft-Warning Subagent Offloading'));

    // 5. Threshold >= 100% auto_handoff references resolved PLUGIN_ROOT/hooks/handoff.mjs
    writeFileSync(
      tPath,
      [
        ...ledgerLines,
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 20000, cache_read_tokens: 90000 }),
      ].join('\n') + '\n',
      'utf-8'
    );
    const handoffRes = runHook(
      { hookEventName: 'PreInvocation', invocationNum: 0, conversationId: convId, transcriptPath: tPath, artifactDirectoryPath: artDir },
      env
    );
    assertStrictHookResultKeys(handoffRes);
    const expectedScript = join(REPO_ROOT, 'hooks', 'handoff.mjs').replace(/\\/g, '/');
    assert.ok(handoffRes.injectSteps[0].systemMessage.systemMessage.includes(expectedScript));
    assert.ok(handoffRes.injectSteps[0].systemMessage.metadata?.user_markdown?.includes('Auto-Handoff Triggered'));

    // 6. Stop marks turnActive false & fullyIdle true
    const stopRes = runHook(
      { hookEventName: 'Stop', conversationId: convId, fullyIdle: true, terminationReason: 'NO_TOOL_CALL', transcriptPath: tPath },
      env
    );
    assert.deepEqual(stopRes, {});
    const stateAfterStop = JSON.parse(readFileSync(join(pluginData, 'hook-state.json'), 'utf-8'));
    assert.equal(stateAfterStop[convId].turnActive, false);
    assert.equal(stateAfterStop[convId].fullyIdle, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('sidecar.json is headless, heartbeat checks live vs dead PIDs, RTK probe is read-only, and getPluginInfo reports installSource', async () => {
  const sidecarJson = JSON.parse(readFileSync(join(REPO_ROOT, 'sidecars', 'context-monitor', 'sidecar.json'), 'utf-8'));
  assert.equal(sidecarJson.has_web_ui, false);
  assert.equal(sidecarJson.ui_config, undefined);

  const tmp = makeTempDir('acm-sidecar-');
  const fakePluginData = join(tmp, 'plugindata');
  const fakeAppData = join(tmp, 'appdata');
  const fakeRtkDir = join(tmp, 'rtk-plugin');
  const fakeAgyDir = join(tmp, 'plugins', 'context-monitor');
  mkdirSync(fakePluginData, { recursive: true });
  mkdirSync(fakeAppData, { recursive: true });
  mkdirSync(fakeRtkDir, { recursive: true });
  mkdirSync(fakeAgyDir, { recursive: true });
  writeFileSync(join(fakeRtkDir, 'plugin.json'), JSON.stringify({ name: 'rtk' }), 'utf-8');
  const origRtkHooks = JSON.stringify({
    rtk: { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'rtk hook antigravity' }] }] },
  }, null, 2);
  writeFileSync(join(fakeRtkDir, 'hooks.json'), origRtkHooks, 'utf-8');
  writeFileSync(join(fakeAgyDir, 'plugin.json'), JSON.stringify({ name: 'context-monitor', version: '1.8.38' }), 'utf-8');

  const sleeper = spawn('node', ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    const aliveScript = `
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const srv = await import(${JSON.stringify(join(REPO_ROOT, 'sidecars', 'context-monitor', 'server.mjs'))});
      const hbPath = join(process.env.PLUGIN_DATA, 'sidecar-heartbeat.json');
      writeFileSync(hbPath, JSON.stringify({ pid: ${sleeper.pid}, ts: Date.now() }));
      const live = srv.isSidecarWatcherAlive(12000);
      writeFileSync(hbPath, JSON.stringify({ pid: 999999, ts: Date.now() }));
      const dead = srv.isSidecarWatcherAlive(12000);
      await new Promise((r) => setTimeout(r, 300));
      const ov = srv.getFullOverview({});
      console.log(JSON.stringify({ live, dead, rtk: ov.rtkStats, pluginInfo: ov.pluginInfo }));
      process.exit(0);
    `;
    const run = spawnSync('node', ['--input-type=module', '-e', aliveScript], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        PLUGIN_DATA: fakePluginData,
        ANTIGRAVITY_APP_DATA_DIR: fakeAppData,
        ANTIGRAVITY_RTK_PLUGIN_DIR: fakeRtkDir,
        PLUGIN_ROOT: REPO_ROOT,
      },
      timeout: 10000,
    });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout.trim());
    assert.equal(out.live, true);
    assert.equal(out.dead, false);
    assert.equal(out.rtk.pluginInstalled, true);
    assert.equal(out.rtk.hookNeedsPatch, true);
    assert.equal(out.pluginInfo.installSource, 'git');
    assert.equal(out.pluginInfo.updateCommand, '');
    // Verify background RTK probe never mutated hooks.json
    assert.equal(readFileSync(join(fakeRtkDir, 'hooks.json'), 'utf-8'), origRtkHooks);

    // Verify agy_cli installSource detection when PLUGIN_ROOT points to .../plugins/context-monitor
    const agyRun = spawnSync(
      'node',
      [
        '--input-type=module',
        '-e',
        `const srv = await import(${JSON.stringify(join(REPO_ROOT, 'sidecars', 'context-monitor', 'server.mjs'))}); console.log(JSON.stringify(srv.getFullOverview({}).pluginInfo)); process.exit(0);`,
      ],
      {
        encoding: 'utf-8',
        env: {
          ...process.env,
          PLUGIN_DATA: fakePluginData,
          ANTIGRAVITY_APP_DATA_DIR: fakeAppData,
          ANTIGRAVITY_RTK_PLUGIN_DIR: fakeRtkDir,
          PLUGIN_ROOT: fakeAgyDir,
        },
        timeout: 10000,
      }
    );
    assert.equal(agyRun.status, 0, agyRun.stderr);
    const agyInfo = JSON.parse(agyRun.stdout.trim());
    assert.equal(agyInfo.installSource, 'agy_cli');
    assert.match(agyInfo.updateCommand, /^agy plugin install /);
  } finally {
    sleeper.kill('SIGKILL');
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mcp/server.mjs runs with zero mcp/node_modules and serves tools/list, config tools, and UI resource', async () => {
  assert.equal(existsSync(join(REPO_ROOT, 'mcp', 'node_modules')), false, 'mcp/node_modules must be absent');
  const tmp = makeTempDir('acm-mcp-');
  const pluginData = join(tmp, 'plugindata');
  const appData = join(tmp, 'appdata');
  mkdirSync(pluginData, { recursive: true });
  mkdirSync(appData, { recursive: true });

  const child = spawn('node', [join(REPO_ROOT, 'mcp', 'server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PLUGIN_DATA: pluginData,
      ANTIGRAVITY_APP_DATA_DIR: appData,
    },
  });

  const pending = new Map();
  let buf = '';
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {}
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`RPC timeout for ${method}; stderr=${stderr}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) rej(new Error(JSON.stringify(msg.error)));
        else res(msg.result);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const init = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'integration-test', version: '1.0.0' },
    });
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf-8'));
    assert.equal(init.serverInfo.version, manifest.version);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsRes = await rpc(2, 'tools/list');
    const byName = new Map(toolsRes.tools.map((t) => [t.name, t]));
    assert.equal(toolsRes.tools.length, 14);
    for (const pubTool of ['open_context_monitor', 'get_context_status', 'configure_auto_compact']) {
      assert.ok(byName.has(pubTool), `Missing tool ${pubTool}`);
      assert.equal(byName.get(pubTool)._meta?.ui?.visibility, undefined, `${pubTool} should be model-visible`);
    }

    const resRead = await rpc(3, 'resources/read', { uri: 'ui://context-monitor/app.html' });
    const item = resRead.contents[0];
    assert.equal(item.mimeType, 'text/html;profile=mcp-app');
    assert.equal((item.text.match(/<\/head>/gi) || []).length, 1);
    assert.ok(item.text.includes('<meta name="color-scheme" content="only light" />'));
    assert.ok(item.text.includes('color-scheme: light;'));
    assert.equal((item.text.match(/<select\b/gi) || []).length, 0);
    assert.ok(item.text.includes(`window.__CONTEXT_MONITOR_VERSION__ = "${manifest.version}"`));

    const cfgRes = await rpc(4, 'tools/call', {
      name: 'configure_auto_compact',
      arguments: { mode: 'hook_block', thresholdMode: 'manual_fixed', thresholdK: 160, showHookBanners: false },
    });
    assert.equal(cfgRes.structuredContent.ok, true);
    assert.equal(cfgRes.structuredContent.config.mode, 'hook_block');
    assert.equal(cfgRes.structuredContent.config.showHookBanners, false);

    const statusRes = await rpc(5, 'tools/call', { name: 'get_context_status', arguments: {} });
    assert.equal(statusRes.structuredContent.pluginVersion, manifest.version);
    assert.equal(statusRes.structuredContent.mode, 'hook_block');
    assert.equal(statusRes.structuredContent.effectiveThresholdK, 160);
    assert.match(statusRes.content[0].text, /Context & Cache Monitor v/);
  } finally {
    child.kill('SIGTERM');
    rmSync(tmp, { recursive: true, force: true });
  }
});
