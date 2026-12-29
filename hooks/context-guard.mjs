import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  findConversationPaths,
  getPluginDataPaths,
  loadJsonSafe,
  resolveHandoffScriptPath,
  resolvePluginDataDir,
  writeJsonAtomic,
} from '../lib/paths.mjs';
import { classifyToolCall } from '../lib/tool-calls.mjs';
import { detectSideQuestions } from '../lib/host-adapter.mjs';

const HOOK_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HOOK_STATE_MAX_ENTRIES = 60;

function readStdin() {
  try {
    return readFileSync(0, 'utf-8');
  } catch {
    return '';
  }
}

function pruneHookState(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return {};
  const cutoff = now - HOOK_STATE_TTL_MS;
  const entries = [];
  let pruned = false;
  for (const [id, entry] of Object.entries(state)) {
    if (!entry || typeof entry !== 'object') {
      pruned = true;
      continue;
    }
    const ts = Number(entry.updatedAt || entry.startedAt || entry.stoppedAt || entry.sessionStartedAt || 0);
    if (ts > 0 && ts < cutoff) {
      pruned = true;
      continue;
    }
    entries.push([id, entry, ts]);
  }
  if (!pruned && entries.length <= HOOK_STATE_MAX_ENTRIES) {
    return state;
  }
  entries.sort((a, b) => b[2] - a[2]);
  const next = {};
  for (const [id, entry] of entries.slice(0, HOOK_STATE_MAX_ENTRIES)) {
    next[id] = entry;
  }
  return next;
}

function readTail(filePath, maxBytes = 512 * 1024) {
  const st = statSync(filePath);
  const size = st.size;
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.alloc(len);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, len, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString('utf-8');
}

const TIER_MAP = { xhigh: 'XHigh', high: 'High', medium: 'Medium', low: 'Low', thinking: 'Thinking', preview: 'Preview' };
function formatTier(t) {
  if (!t) return '';
  return ` (${TIER_MAP[t] || t.charAt(0).toUpperCase() + t.slice(1)})`;
}

function normalizeModelName(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'unknown') return s;
  if (/[\s()]/.test(s)) return s;
  const low = s.toLowerCase();
  const gemMatch = low.match(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9]+)(?:-tiered)?(?:-(xhigh|high|medium|low|thinking|preview))?(?:-[a-z0-9]{1,3})?$/);
  if (gemMatch) {
    const ver = gemMatch[1];
    const fam = gemMatch[2].charAt(0).toUpperCase() + gemMatch[2].slice(1);
    return `Gemini ${ver} ${fam}${formatTier(gemMatch[3])}`;
  }
  const gemCodenameMatch = low.match(/^gemini-(helium|carbon|neon|hydrogen|argon|pro|flash|ultra)(?:-tiered)?(?:-(xhigh|high|medium|low|thinking|preview))?(?:-[a-z0-9]{1,3})?$/);
  if (gemCodenameMatch) {
    const fam = gemCodenameMatch[1].charAt(0).toUpperCase() + gemCodenameMatch[1].slice(1);
    return `Gemini ${fam}${formatTier(gemCodenameMatch[2])}`;
  }
  const claudeMatch = low.match(/^claude-([a-z]+)-(\d+)(?:[.-](\d+))?(?:-(thinking))?(?:-(xhigh|high|medium|low))?$/);
  if (claudeMatch) {
    const fam = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1);
    const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    const parts = [];
    if (claudeMatch[4]) parts.push(TIER_MAP[claudeMatch[4]] || claudeMatch[4]);
    if (claudeMatch[5]) parts.push(TIER_MAP[claudeMatch[5]] || claudeMatch[5]);
    const tier = parts.length > 0 ? ` (${parts.join(' · ')})` : '';
    return `Claude ${fam} ${ver}${tier}`;
  }
  const gptOssMatch = low.match(/^gpt-oss-([a-z0-9.]+)(?:-(xhigh|high|medium|low|thinking))?$/);
  if (gptOssMatch) {
    return `GPT-OSS ${gptOssMatch[1].toUpperCase()}${formatTier(gptOssMatch[2])}`;
  }
  const gptMatch = low.match(/^gpt-(\d+(?:\.\d+)?[a-z]?)(?:-(mini|nano|turbo|pro))?(?:-(xhigh|high|medium|low|thinking))?$/);
  if (gptMatch) {
    const sub = gptMatch[2] ? ` ${gptMatch[2].charAt(0).toUpperCase() + gptMatch[2].slice(1)}` : '';
    return `GPT-${gptMatch[1]}${sub}${formatTier(gptMatch[3])}`;
  }
  const oMatch = low.match(/^(o[134])(?:-(mini|pro|preview))?(?:-(xhigh|high|medium|low))?$/);
  if (oMatch) {
    const sub = oMatch[2] ? ` ${oMatch[2].charAt(0).toUpperCase() + oMatch[2].slice(1)}` : '';
    return `${oMatch[1].toUpperCase()}${sub}${formatTier(oMatch[3])}`;
  }
  return s;
}

function analyzeTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  const tail = readTail(transcriptPath, 512 * 1024);
  const lines = tail.split('\n');
  const objs = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || !line.startsWith('{')) continue;
    try {
      objs.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  if (objs.length === 0) return null;

  let latestSnap = null;
  let latestModel = '';
  let latestStep = 0;
  let lastCpIdx = -1;
  let lastCpStep = 0;
  let prevCpIdx = -1;

  for (let i = 0; i < objs.length; i++) {
    const o = objs[i];
    const step = Number(o.step_index) || i;
    if (step > latestStep) latestStep = step;
    if (typeof o.model === 'string' && o.model.trim() && o.model.trim() !== 'unknown') {
      latestModel = normalizeModelName(o.model);
    }
    if (o.type === 'CHECKPOINT') {
      prevCpIdx = lastCpIdx;
      lastCpIdx = i;
      lastCpStep = step;
    }
  }

  for (let i = objs.length - 1; i >= 0; i--) {
    const obj = objs[i];
    if (obj.type === 'CHECKPOINT') {
      if (!latestSnap) {
        latestSnap = { type: 'CHECKPOINT', step: Number(obj.step_index) || 0, contextTotal: 0, cacheRead: 0, input: 0, hitRate: 0 };
      }
      break;
    }
    const hasTokens = typeof obj.input_tokens === 'number' || typeof obj.cache_read_tokens === 'number';
    if (!hasTokens) continue;
    const input = obj.input_tokens ?? 0;
    const cacheRead = obj.cache_read_tokens ?? 0;
    const contextTotal = input + cacheRead;
    const hitRate = contextTotal > 0 ? Math.round((cacheRead / contextTotal) * 1000) / 10 : 0;
    latestSnap = {
      type: obj.type || 'PLANNER_RESPONSE',
      step: Number(obj.step_index) || 0,
      contextTotal,
      cacheRead,
      input,
      hitRate,
    };
    break;
  }

  function extractSegmentLedger(startIdx, endIdx, checkpointStep = 0) {
    const editedMap = new Map();
    const readMap = new Map();
    const commands = [];
    let lastSteps = null;
    let lastFocus = '';

    for (let i = Math.max(0, startIdx); i < Math.min(objs.length, endIdx); i++) {
      const o = objs[i];
      if (!Array.isArray(o.tool_calls)) continue;
      for (const tc of o.tool_calls) {
        const parsed = classifyToolCall(tc);
        if (parsed.kind === 'write' || parsed.kind === 'edit') {
          if (parsed.path) {
            editedMap.delete(parsed.path);
            editedMap.set(parsed.path, parsed.kind);
          }
        } else if (parsed.kind === 'read') {
          if (parsed.path) {
            readMap.delete(parsed.path);
            readMap.set(parsed.path, parsed.range);
          }
        } else if (parsed.kind === 'command') {
          if (parsed.summary) commands.push(parsed.summary);
        } else if (parsed.kind === 'update_steps') {
          if (parsed.steps.length > 0) lastSteps = parsed.steps;
        } else if (parsed.kind === 'update_focus') {
          if (parsed.focus) lastFocus = parsed.focus;
        }
      }
    }

    const editedFiles = [...editedMap.entries()].reverse().slice(0, 10).map(([p, op]) => `${p} (${op})`);
    const readFiles = [...readMap.entries()]
      .reverse()
      .filter(([p]) => !editedMap.has(p))
      .slice(0, 8)
      .map(([p, range]) => `${p} [${range}]`);
    const recentCommands = [...new Set(commands.reverse())].slice(0, 5);

    if (editedFiles.length === 0 && readFiles.length === 0 && recentCommands.length === 0 && !lastSteps) {
      return null;
    }
    return {
      checkpointStep,
      editedFiles,
      readFiles,
      recentCommands,
      lastSteps,
      lastFocus,
    };
  }

  let ledgerComputed = false;
  let ledgerValue = null;
  const getLedger = () => {
    if (!ledgerComputed) {
      ledgerComputed = true;
      if (lastCpIdx >= 0 && latestStep - lastCpStep <= 15) {
        const startIdx = Math.max(0, prevCpIdx + 1, lastCpIdx - 180);
        ledgerValue = extractSegmentLedger(startIdx, lastCpIdx, lastCpStep);
      }
    }
    return ledgerValue;
  };

  let activeLedgerComputed = false;
  let activeLedgerValue = null;
  const getActiveLedger = () => {
    if (!activeLedgerComputed) {
      activeLedgerComputed = true;
      const activeStartIdx = Math.max(0, lastCpIdx + 1, objs.length - 180);
      activeLedgerValue = extractSegmentLedger(activeStartIdx, objs.length, latestStep);
    }
    return activeLedgerValue;
  };

  return {
    snap: latestSnap,
    model: latestModel,
    latestStep,
    lastCpStep,
    getLedger,
    getActiveLedger,
  };
}

function fmtK(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

function detectRtkInstalled(customPath = '') {
  try {
    const trimmed = String(customPath || '').trim();
    if (trimmed && existsSync(trimmed)) return true;
    if (existsSync(join(homedir(), '.gemini', 'config', 'plugins', 'rtk', 'plugin.json'))) return true;
    const isWin = process.platform === 'win32';
    const binName = isWin ? 'rtk.exe' : 'rtk';
    const dirs = String(process.env.PATH || '').split(isWin ? ';' : ':').filter(Boolean);
    for (const dir of dirs) {
      if (existsSync(join(dir, binName))) return true;
    }
  } catch {}
  return false;
}

function buildSystemStep(systemText, userMarkdown, showBanners) {
  const step = { systemMessage: systemText };
  if (showBanners && userMarkdown) {
    step.metadata = { user_markdown: userMarkdown };
  }
  return { systemMessage: step };
}

function main() {
  const rawIn = readStdin();
  if (!rawIn) {
    process.stdout.write('{}');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(rawIn);
  } catch {
    process.stdout.write('{}');
    return;
  }

  const pluginDataDir = resolvePluginDataDir(payload.transcriptPath);
  const { configPath: CONFIG_PATH, statePath: STATE_PATH } = getPluginDataPaths(pluginDataDir);

  const convId = payload.conversationId || 'unknown';
  const now = Date.now();
  let state = loadJsonSafe(STATE_PATH, {});
  if (!state || typeof state !== 'object') state = {};
  const convState = state[convId] && typeof state[convId] === 'object' ? state[convId] : {};
  let stateDirty = false;

  const flushState = () => {
    if (!stateDirty) return;
    convState.updatedAt = now;
    state[convId] = convState;
    state = pruneHookState(state, now);
    writeJsonAtomic(STATE_PATH, state);
    stateDirty = false;
  };

  // Handle SessionStart lifecycle hook: prune stale state and initialize session slot cleanly
  if (payload.hookEventName === 'SessionStart') {
    convState.turnActive = false;
    convState.fullyIdle = true;
    convState.sessionStartedAt = now;
    stateDirty = true;
    flushState();
    process.stdout.write('{}');
    return;
  }

  // Handle Stop lifecycle hook: record exact turn termination & fullyIdle flag so Auto-Compact never fires mid-turn
  if (payload.hookEventName === 'Stop') {
    convState.turnActive = false;
    convState.fullyIdle = payload.fullyIdle !== false;
    convState.stoppedAt = now;
    convState.terminationReason = payload.terminationReason || '';
    stateDirty = true;
    flushState();
    process.stdout.write('{}');
    return;
  }

  // Mark turn active on PreInvocation only when state actually changes (avoids extra disk writes on tool loops)
  if (!convState.turnActive || convState.fullyIdle !== false) {
    convState.turnActive = true;
    convState.fullyIdle = false;
    convState.startedAt = now;
    stateDirty = true;
  }

  // Never interfere with an explicit /compact command
  const lastInput = String(payload.lastUserInput || '').trim();
  if (/^\/compact\b/i.test(lastInput)) {
    flushState();
    process.stdout.write('{}');
    return;
  }

  const cfg = loadJsonSafe(CONFIG_PATH, {
    enabled: true,
    thresholdMode: 'auto',
    thresholdK: 180,
    effectiveThresholdK: 180,
    mode: 'auto_handoff',
    subagentOffload: true,
    postCompactLedger: true,
    handoffArchiveOld: true,
    showHookBanners: true,
  });
  if (!cfg.enabled) {
    flushState();
    process.stdout.write('{}');
    return;
  }

  let transcriptPath = payload.transcriptPath || '';
  if ((!transcriptPath || !existsSync(transcriptPath)) && payload.conversationId) {
    transcriptPath = findConversationPaths(payload.conversationId, payload.transcriptPath).transcriptPath;
  }
  if (!transcriptPath || !existsSync(transcriptPath)) {
    flushState();
    process.stdout.write('{}');
    return;
  }

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    flushState();
    process.stdout.write('{}');
    return;
  }

  const invocationNum = Number(payload.invocationNum || 0);
  const cachedSnap = convState.lastSnap && typeof convState.lastSnap === 'object' ? convState.lastSnap : null;
  const canUseCachedSnap = Boolean(
    invocationNum > 0 &&
    cachedSnap &&
    Number(convState.lastTranscriptSize) === st.size &&
    Number(convState.lastTranscriptMtimeMs) === st.mtimeMs &&
    !(Number(cachedSnap.lastCpStep || 0) > 0 && Number(convState.lastLedgerCheckpointStep || 0) !== Number(cachedSnap.lastCpStep || 0))
  );

  let analysis = null;
  if (canUseCachedSnap) {
    analysis = {
      snap: cachedSnap.snap,
      model: cachedSnap.model,
      latestStep: cachedSnap.latestStep,
      lastCpStep: cachedSnap.lastCpStep,
      getLedger: () => analyzeTranscript(transcriptPath)?.getLedger() ?? null,
      getActiveLedger: () => analyzeTranscript(transcriptPath)?.getActiveLedger() ?? null,
    };
  } else {
    analysis = analyzeTranscript(transcriptPath);
    if (analysis) {
      convState.lastTranscriptSize = st.size;
      convState.lastTranscriptMtimeMs = st.mtimeMs;
      convState.lastSnap = {
        snap: analysis.snap,
        model: analysis.model,
        latestStep: analysis.latestStep,
        lastCpStep: analysis.lastCpStep,
      };
      stateDirty = true;
    }
  }

  if (!analysis) {
    flushState();
    process.stdout.write('{}');
    return;
  }

  const modelEntry = analysis.model && cfg.modelThresholds && typeof cfg.modelThresholds === 'object'
    ? cfg.modelThresholds[analysis.model]
    : null;
  const effectiveK = cfg.thresholdMode === 'auto'
    ? (Number(modelEntry?.autoK) || Number(cfg.effectiveThresholdK) || Number(cfg.thresholdK) || 180)
    : (Number(cfg.thresholdK) || Number(cfg.effectiveThresholdK) || 180);
  const thresholdTokens = Math.max(50, effectiveK) * 1000;
  const softWarningTokens = Math.round(thresholdTokens * 0.7);
  const showBanners = cfg.showHookBanners !== false;

  const { snap, lastCpStep, latestStep } = analysis;

  const VALID_LANGS = new Set(['en', 'zh', 'ja', 'fr', 'de']);
  const detectOsLang = () => {
    const raw = (Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || process.env.LC_ALL || 'en').toLowerCase();
    if (raw.startsWith('zh')) return 'zh';
    if (raw.startsWith('ja')) return 'ja';
    if (raw.startsWith('fr')) return 'fr';
    if (raw.startsWith('de')) return 'de';
    return 'en';
  };
  const lang = (cfg.lang && cfg.lang !== 'auto' && VALID_LANGS.has(cfg.lang))
    ? cfg.lang
    : (cfg.resolvedLang && VALID_LANGS.has(cfg.resolvedLang) ? cfg.resolvedLang : detectOsLang());

  // ============================================================================
  // Layer 1: Post-CHECKPOINT Deterministic State Ledger Injection
  // ============================================================================
  const enableLedger = cfg.postCompactLedger !== false;
  if (
    enableLedger &&
    lastCpStep > 0 &&
    latestStep - lastCpStep <= 15 &&
    Number(convState.lastLedgerCheckpointStep || 0) !== lastCpStep
  ) {
    const ledger = analysis.getLedger();
    if (ledger) {
      convState.lastLedgerCheckpointStep = lastCpStep;
      convState.lastLedgerAt = now;
      stateDirty = true;
      flushState();

      const eCount = ledger.editedFiles.length;
      const rCount = ledger.readFiles.length;
      const cCount = ledger.recentCommands.length;

      const LEDGER_BANNER = {
        en: `> 🧬 **Context & Cache · Post-Compaction Memory Ledger Injected**: Restored **${eCount} modified files**, **${rCount} inspected files**, and task state from pre-checkpoint Step #${lastCpStep} to prevent post-compaction amnesia.`,
        zh: `> 🧬 **Context & Cache · 压缩后防失忆账本已注入**：已从 Step #${lastCpStep} 压缩前的工具记录中无损恢复 **${eCount} 个修改文件**、**${rCount} 个读取文件** 与任务状态，防止压缩后丢失精确路径或幻觉。`,
        ja: `> 🧬 **Context & Cache · 圧縮後メモリ台帳を注入**：Step #${lastCpStep} 以前の履歴から **変更ファイル ${eCount} 件**・**参照ファイル ${rCount} 件** とタスク状態を復元し、圧縮後の記憶喪失を防止しました。`,
        fr: `> 🧬 **Context & Cache · Registre post-compaction injecté** : **${eCount} fichiers modifiés**, **${rCount} fichiers lus** et l'état des tâches restaurés depuis l'étape #${lastCpStep} pour éviter toute amnésie.`,
        de: `> 🧬 **Context & Cache · Post-Komprimierungs-Ledger injiziert**: **${eCount} geänderte Dateien**, **${rCount} gelesene Dateien** und Aufgabenstatus aus Schritt #${lastCpStep} wiederhergestellt, um Kontextverlust zu verhindern.`,
      };

      const sysLines = [
        `[Context & Cache Monitor · Post-Compaction Deterministic State Ledger (Checkpoint Step #${lastCpStep})]`,
        `IMPORTANT WORKING-MEMORY NOTICE: Context compaction just occurred. Raw file contents and tool outputs prior to Step #${lastCpStep} were evicted from active context. You MUST re-read files via \`read_file\` / \`view_file\` before quoting exact line numbers, symbols, or applying edits.`,
      ];
      if (ledger.lastFocus) {
        sysLines.push(`- Last Active Focus before compaction: ${ledger.lastFocus}`);
      }
      if (ledger.lastSteps && ledger.lastSteps.length > 0) {
        const stepsSummary = ledger.lastSteps
          .map((s) => `[${s.status === 'done' ? 'x' : s.status === 'in_progress' ? '/' : ' '}] ${s.title}`)
          .join(' | ');
        sysLines.push(`- Pre-Compaction Task Checklist: ${stepsSummary}`);
      }
      if (eCount > 0) {
        sysLines.push(`- Modified / Created Files prior to checkpoint (${eCount}):\n  ${ledger.editedFiles.join('\n  ')}`);
      }
      if (rCount > 0) {
        sysLines.push(`- Inspected Files prior to checkpoint (${rCount}):\n  ${ledger.readFiles.join('\n  ')}`);
      }
      if (cCount > 0) {
        sysLines.push(`- Recent Shell Commands prior to checkpoint: ${ledger.recentCommands.join(' ; ')}`);
      }

      const out = {
        injectSteps: [buildSystemStep(sysLines.join('\n'), LEDGER_BANNER[lang] || LEDGER_BANNER.en, showBanners)],
      };
      process.stdout.write(JSON.stringify(out));
      return;
    }
  }

  if (!snap || snap.type === 'CHECKPOINT' || snap.contextTotal < softWarningTokens) {
    flushState();
    process.stdout.write('{}');
    return;
  }

  const VALID_MODES = new Set(['ui_send', 'toast_confirm', 'hook_block', 'auto_handoff']);
  const mode = VALID_MODES.has(cfg.mode) ? cfg.mode : 'auto_handoff';
  const pct = Math.round((snap.contextTotal / thresholdTokens) * 100);
  const observedCeiling = Number(modelEntry?.observedCeiling || 0);
  const ceilingNote = observedCeiling > thresholdTokens
    ? `, ${Math.round((snap.contextTotal / observedCeiling) * 100)}% of ${fmtK(observedCeiling)} model ceiling`
    : '';
  const curStr = fmtK(snap.contextTotal);
  const thStr = fmtK(thresholdTokens);
  const hitStr = `${snap.hitRate}%`;
  const rtkInstalled = detectRtkInstalled(cfg.rtkPath);

  // ============================================================================
  // Layer 2: Tiered Subagent Offloading at Soft Warning (70% - 99%)
  // ============================================================================
  const enableOffload = cfg.subagentOffload !== false;
  if (snap.contextTotal < thresholdTokens) {
    if (!enableOffload) {
      flushState();
      process.stdout.write('{}');
      return;
    }
    const lastOffloadAt = Number(convState.lastOffloadAt || 0);
    const lastOffloadTokens = Number(convState.lastOffloadTokens || 0);
    if (now - lastOffloadAt < 180 * 1000 && snap.contextTotal - lastOffloadTokens < 20000) {
      flushState();
      process.stdout.write('{}');
      return;
    }
    convState.lastOffloadAt = now;
    convState.lastOffloadTokens = snap.contextTotal;
    stateDirty = true;
    flushState();

    const OFFLOAD_BANNER = {
      en: `> 🧭 **Context & Cache · Soft-Warning Subagent Offloading (${pct}%)**: Context **${curStr}** / **${thStr}** (cache hit ${hitStr}). Guided agent to delegate multi-file searches & heavy reads to isolated subagents (\`invoke_subagent\`) to preserve main-thread prefix cache.`,
      zh: `> 🧭 **Context & Cache · 软预警子代理分流 (${pct}%)**：当前上下文 **${curStr}** / 阈值 **${thStr}**（缓存命中 ${hitStr}）。已自动引导 Agent 将多文件检索与长输出任务分流至独立子代理（\`invoke_subagent\`），延缓主会话膨胀并保住高缓存命中。`,
      ja: `> 🧭 **Context & Cache · ソフト警告サブエージェント分流 (${pct}%)**：コンテキスト **${curStr}** / **${thStr}**（キャッシュヒット ${hitStr}）。メインスレッドのキャッシュ維持のため、重い調査や検索を \`invoke_subagent\` に委譲するよう誘導しました。`,
      fr: `> 🧭 **Context & Cache · Délégation sous-agent en pré-alerte (${pct}%)** : Contexte **${curStr}** / **${thStr}** (cache ${hitStr}). L'agent est guidé pour déléguer les recherches lourdes à \`invoke_subagent\` afin de préserver le cache préfixe.`,
      de: `> 🧭 **Context & Cache · Vorwarnung Subagent-Auslagerung (${pct}%)**: Kontext **${curStr}** / **${thStr}** (Cache ${hitStr}). Agent angewiesen, umfangreiche Suchen an \`invoke_subagent\` auszulagern, um den Präfix-Cache zu schonen.`,
    };

    const outputBudgetNote = rtkInstalled
      ? ` (3) RTK output condenser is active on this machine — keep shell commands batched and avoid \`rtk bypass\` unless raw uncondensed output is strictly required.`
      : ` (3) Command output budget (fallback): keep shell output compact with flags like \`git status -sb\`, \`git diff --stat\`, \`-n 40\`, \`Select-Object -First 40\`, or targeted failing tests so raw logs do not bloat active context.`;

    const out = {
      injectSteps: [
        buildSystemStep(
          `[Context & Cache Monitor · Tiered Subagent Offloading (${curStr} / ${thStr}, ${pct}% of threshold${ceilingNote}, cache hit ${hitStr})] ` +
            `Active context has entered the Soft Warning zone (70%-99% of compaction threshold). To preserve the main thread's prefix cache and avoid premature compaction: ` +
            `(1) Delegate multi-file searches, broad codebase exploration, or verbose test/build runs to non-interactive \`invoke_subagent\` workers (\`research\` with \`Model: "flash"\` for lightweight read-only surveys, \`self\` for isolated write/test sub-tasks) with an explicit concise output budget so bulky tool outputs stay in the subagent's isolated window and only a compact summary returns here; once a one-shot \`research\`/\`self\` subagent finishes and returns its result, immediately dispose of it via \`manage_subagents({ Action: "kill", ConversationIds: ["<id>"] })\` (leave \`browser\` subagents idle if follow-ups are expected). ` +
            `(2) When reading files directly in the main thread, always pass narrow \`StartLine\`/\`EndLine\` ranges.` +
            outputBudgetNote,
          OFFLOAD_BANNER[lang] || OFFLOAD_BANNER.en,
          showBanners
        ),
      ],
    };
    process.stdout.write(JSON.stringify(out));
    return;
  }

  // ============================================================================
  // Layer 3: Threshold Reached (>= 100% of thresholdTokens)
  // ============================================================================
  const HOOK_TEXT = {
    en: {
      block: `[Context Guard] Context occupancy ${curStr} reached threshold ${thStr} (${pct}%, cache hit ${hitStr}).\nPlease run /compact before continuing, or adjust the threshold in the **Context & Cache** panel (left sidebar / right \`+\` pane) or [context-monitor](customization://context-monitor).`,
    },
    zh: {
      block: `[Context Guard] 当前上下文占用 ${curStr} 已达到设定阈值 ${thStr} (${pct}%，缓存命中率 ${hitStr})。\n请发送 /compact 压缩上下文后再继续，或在左侧栏 / 右侧 \`+\` 菜单打开 **Context & Cache** 面板（或前往 [context-monitor](customization://context-monitor)）调整阈值/模式。`,
    },
    ja: {
      block: `[Context Guard] コンテキスト使用量 ${curStr} がしきい値 ${thStr} に達しました (${pct}%・キャッシュヒット率 ${hitStr})。\n続行する前に /compact を実行するか、左サイドバー / 右 \`+\` パネルの **Context & Cache**（または [context-monitor](customization://context-monitor)）で設定を調整してください。`,
    },
    fr: {
      block: `[Context Guard] L'occupation du contexte ${curStr} a atteint le seuil ${thStr} (${pct}%, cache ${hitStr}).\nExécutez /compact avant de continuer ou ajustez le seuil dans **Context & Cache** (barre latérale gauche / panneau droit \`+\`) ou [context-monitor](customization://context-monitor).`,
    },
    de: {
      block: `[Context Guard] Kontextauslastung ${curStr} hat den Schwellenwert ${thStr} erreicht (${pct}%, Cache-Trefferquote ${hitStr}).\nBitte führen Sie /compact aus oder passen Sie den Wert im **Context & Cache**-Panel (linke Seitenleiste / rechtes \`+\`-Menü) oder unter [context-monitor](customization://context-monitor) an.`,
    },
  };
  const tx = HOOK_TEXT[lang] || HOOK_TEXT.en;

  // Mode: Hard Block before crossing threshold
  if (mode === 'hook_block') {
    const lastBlockHist = Number(convState.lastBlockHistoryAt || 0);
    if (now - lastBlockHist >= 60 * 1000) {
      convState.lastBlockHistoryAt = now;
      stateDirty = true;

      const diskCfg = loadJsonSafe(CONFIG_PATH, { ...cfg });
      const blockMsg = `Context ${curStr} / ${thStr} (${pct}%), paused next invocation until /compact`;
      const entry = {
        ts: now,
        convId,
        convTitle: String(payload.conversationTitle || convId.slice(0, 8)),
        contextTotal: snap.contextTotal,
        thresholdTokens,
        mode: 'hook_block',
        triggerReason: 'threshold',
        ok: true,
        reason: 'HOOK_BLOCKED',
        message: blockMsg,
        isTest: false,
      };
      diskCfg.lastTriggeredAt = now;
      diskCfg.lastTriggeredConvId = convId;
      diskCfg.lastTriggeredStatus = `已拦截: ${blockMsg}`;
      diskCfg.history = [entry, ...(Array.isArray(diskCfg.history) ? diskCfg.history : [])].slice(0, 20);
      writeJsonAtomic(CONFIG_PATH, diskCfg);
    }
    flushState();

    const out = {
      injectSteps: [
        {
          errorMessage: {
            userMessage: tx.block,
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
    process.stdout.write(JSON.stringify(out));
    return;
  }

  // Throttle non-blocking threshold directives per conversation (at most once every 60s)
  const lastWarn = Number(convState.lastWarnAt || 0);
  if (now - lastWarn < 60 * 1000) {
    flushState();
    process.stdout.write('{}');
    return;
  }

  if (mode === 'ui_send') {
    convState.lastWarnAt = now;
    convState.lastContextTotal = snap.contextTotal;
    stateDirty = true;
    flushState();

    const activeLedger = enableOffload ? analysis.getActiveLedger() : null;
    const branchLines = [
      `[Context Guard · Threshold Reached (${curStr} / ${thStr})]`,
      `Active context has reached the compaction threshold. Auto-Compact will execute automatically as soon as this turn terminates (` +
        `Stop hook with fullyIdle=true).`,
    ];
    if (enableOffload) {
      branchLines.push(
        `AUTO-BRANCH SESSION HANDOFF DIRECTIVE: If the user's request requires multi-step implementation, code edits, or test runs before this turn ends, you SHOULD immediately spawn a clean branched session via \`invoke_subagent({ TypeName: "self", Workspace: "inherit", Role: "Branched Session Executor", Prompt: "<Compact Task Brief + Active File Ledger>" })\`. ` +
          `The branched session starts with a fresh ~25K context window and full write/command capabilities, returning only the compact result here — immediately dispose of the finished one-shot subagent via \`manage_subagents({ Action: "kill", ConversationIds: ["<id>"] })\` so this parent session terminates quickly and compacts cleanly.`
      );
      if (activeLedger) {
        if (activeLedger.editedFiles.length > 0) {
          branchLines.push(`- Active Modified Files to include in subagent handoff: ${activeLedger.editedFiles.slice(0, 6).join(', ')}`);
        }
        if (activeLedger.readFiles.length > 0) {
          branchLines.push(`- Active Inspected Files: ${activeLedger.readFiles.slice(0, 5).join(', ')}`);
        }
      }
    } else {
      branchLines.push(
        `Finish the current atomic step cleanly, avoid starting large broad searches or reading huge files inline, and keep output concise so compaction can run smoothly.`
      );
    }
    branchLines.push(
      rtkInstalled
        ? `- RTK output condenser active: keep final verification commands compact and avoid \`rtk bypass\`.`
        : `- Output budget (pure fallback): keep any final shell command output compact (\`--stat\`, \`-n 30\`, targeted tests only) before compaction.`
    );

    const UI_SEND_BANNER = {
      en: `> ⚡ **Context & Cache · Threshold Reached (${pct}%)**: Context **${curStr}** / **${thStr}** (cache hit ${hitStr}). Wrapping up this turn cleanly so Auto-Compact can run once idle.`,
      zh: `> ⚡ **Context & Cache · 已达压缩阈值 (${pct}%)**：当前上下文 **${curStr}** / **${thStr}**（缓存命中 ${hitStr}）。本轮收尾空闲后将自动执行 \`/compact\`。`,
      ja: `> ⚡ **Context & Cache · しきい値到達 (${pct}%)**：コンテキスト **${curStr}** / **${thStr}**（キャッシュヒット ${hitStr}）。アイドル状態になり次第、自動で \`/compact\` を実行します。`,
      fr: `> ⚡ **Context & Cache · Seuil atteint (${pct}%)** : Contexte **${curStr}** / **${thStr}** (cache ${hitStr}). Fin du tour en cours avant l'exécution d'Auto-Compact.`,
      de: `> ⚡ **Context & Cache · Schwellenwert erreicht (${pct}%)**: Kontext **${curStr}** / **${thStr}** (Cache ${hitStr}). Der aktuelle Schritt wird abgeschlossen, danach startet Auto-Compact.`,
    };

    const out = {
      injectSteps: [buildSystemStep(branchLines.join('\n'), UI_SEND_BANNER[lang] || UI_SEND_BANNER.en, showBanners)],
    };
    process.stdout.write(JSON.stringify(out));
    return;
  }

  // Mode: Non-intrusive Auto-Handoff via Agent run_command (which has ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN)
  if (mode === 'auto_handoff') {
    const scratchDir = payload.artifactDirectoryPath
      ? join(payload.artifactDirectoryPath, 'scratch')
      : join(findConversationPaths(convId, transcriptPath).brainConvDir, 'scratch');
    const doneMarker = join(scratchDir, '.handoff-done.json');
    if (existsSync(doneMarker)) {
      flushState();
      process.stdout.write('{}');
      return;
    }
    // Defer mid-turn handoff while safely below the hard compaction safety cap so the agent
    // finishes answering the current user turn and settling short background tasks first.
    const midTurnHardCap = Math.min(thresholdTokens + 30000, 235000);
    if (invocationNum > 0 && snap.contextTotal < midTurnHardCap) {
      flushState();
      process.stdout.write('{}');
      return;
    }

    convState.lastWarnAt = now;
    convState.lastContextTotal = snap.contextTotal;
    stateDirty = true;
    flushState();

    const handoffScript = resolveHandoffScriptPath().replace(/\\/g, '/');
    const briefFile = join(scratchDir, 'handoff-brief.md').replace(/\\/g, '/');
    const archiveFlag = cfg.handoffArchiveOld !== false ? ' --archive-old' : '';
    const sideQuestions = detectSideQuestions(convId);
    const sideChatNote = sideQuestions.length > 0
      ? `\n4. SIDE CONVERSATIONS DETECTED (${sideQuestions.length}): ${sideQuestions.map((sq) => `"${sq.title}" (${sq.id.slice(0, 8)})`).join(', ')}. Include any relevant conclusions from these side conversations in \`handoff-brief.md\`. Note that \`handoff.mjs\` will automatically carry side-chat excerpts into the new session and keep this original conversation unarchived so the user can still access the interactive side-chat panel in the sidebar — mention this clearly alongside the new session link.`
      : '';

    const HANDOFF_BANNER = {
      en: `> 🔁 **Context & Cache · Auto-Handoff Triggered (${pct}%)**: Context **${curStr}** / **${thStr}** (cache hit ${hitStr}). Preparing a lossless semantic handoff brief to continue in a fresh session.`,
      zh: `> 🔁 **Context & Cache · 已触发无侵入自动接力 (${pct}%)**：当前上下文 **${curStr}** / **${thStr}**（缓存命中 ${hitStr}）。正在整理语义交接简报并开启同模型新会话。`,
      ja: `> 🔁 **Context & Cache · 自動引き継ぎ開始 (${pct}%)**：コンテキスト **${curStr}** / **${thStr}**（キャッシュヒット ${hitStr}）。引き継ぎブリーフを作成し、新しいセッションを開始します。`,
      fr: `> 🔁 **Context & Cache · Transfert automatique déclenché (${pct}%)** : Contexte **${curStr}** / **${thStr}** (cache ${hitStr}). Préparation d'un résumé sémantique vers une nouvelle session.`,
      de: `> 🔁 **Context & Cache · Auto-Handoff ausgelöst (${pct}%)**: Kontext **${curStr}** / **${thStr}** (Cache ${hitStr}). Erstelle Übergabe-Briefing für eine neue Sitzung.`,
    };

    const sysText =
      `[Context Guard · Non-Intrusive Auto-Handoff (${curStr} / ${thStr}${ceilingNote})]\n` +
      `Active context has reached the compaction threshold. Execute a lossless non-intrusive session handoff once the current atomic step is done:\n` +
      `0. TURN & TASK SAFETY GUARD: (a) If the user's latest message in this turn has NOT yet received a complete visible answer, preserve the full findings/answer verbatim under \`## 0. Unanswered Current-Turn User Request & Findings (MUST DELIVER IMMEDIATELY)\` in \`handoff-brief.md\` so the new session delivers it immediately instead of dropping it. (b) Do NOT archive this session while a short non-daemon background task is still running; if a long-running background task will be interrupted by handoff, record its exact command and status under \`## Active / Interrupted Background Tasks (MUST CHECK OR RESTART)\` in \`handoff-brief.md\`.\n` +
      `1. Write a concise semantic handoff brief to \`${briefFile}\` via \`write_file\` / \`write_to_file\` (target total <= 6,000 chars; covering: Unanswered Current-Turn Findings if any, Core Goal, Key Decisions Made, Pending Proposals / Unexecuted Recommendations, Ruled-Out Options, Active User Constraints, Next Pending Steps, and a REQUIRED \`## Persistent Invariants\` section). IMPORTANT: If the last 1-2 assistant turns presented numbered suggestions, audit checklists, or option lists not yet executed by the user, preserve EVERY item's number and title verbatim under \`## Pending Proposals / Unexecuted Recommendations\` (never collapse a multi-item list into one vague sentence). Size budget: cap \`## 2. Key Decisions Made & Completed Work\` to <= 1,500 chars (keep only the latest 1-2 hops' key milestones; do NOT stack older completed logs across hops — reference the source transcript path for older history). Keep \`## Persistent Invariants\` compact, deduplicated, and lossless with 3 subsections: (a) Runtime & Dependencies (\`cwd\`, \`node_modules\`/venv paths, key commands); (b) Script & Business Invariants (non-negotiable logic rules); (c) Active Data Scope & Hard Boundaries (REQUIRED whenever a task has target date ranges/cutoffs such as \`start\`/\`end\`/\`<= YYYY-MM-DD\`, target entity/shop/account lists, output schemas, or explicit "do not exceed / do not modify" user boundaries — carry verbatim across every hop until explicitly changed by the user).\n` +
      `2. Run \`node "${handoffScript}" --brief-file "${briefFile}"${archiveFlag}\` via \`run_command\` (which has ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN).\n` +
      `3. Present the returned \`newConvId\` to the user as \`[继续新会话](conversation://<newConvId>)\`.` +
      sideChatNote;

    const out = {
      injectSteps: [buildSystemStep(sysText, HANDOFF_BANNER[lang] || HANDOFF_BANNER.en, showBanners)],
    };
    process.stdout.write(JSON.stringify(out));
    return;
  }

  // toast_confirm: let sidecar handle desktop toast without injecting extra model text
  convState.lastWarnAt = now;
  convState.lastContextTotal = snap.contextTotal;
  stateDirty = true;
  flushState();
  process.stdout.write('{}');
}

try {
  main();
} catch {
  process.stdout.write('{}');
}
