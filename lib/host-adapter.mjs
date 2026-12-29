import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findConversationPaths, getCandidateAppDataDirs } from './paths.mjs';

const lsDiagnostics = {
  available: false,
  lastOkAt: 0,
  lastErrorCode: '',
  lastErrorMessage: '',
};

export function getLsCredentials(env = process.env) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  return {
    addr,
    csrf,
    available: Boolean(addr && csrf),
  };
}

export function getLsDiagnostics() {
  return { ...lsDiagnostics };
}

function recordLsError(code, message) {
  lsDiagnostics.available = false;
  lsDiagnostics.lastErrorCode = String(code || 'LS_ERROR');
  lsDiagnostics.lastErrorMessage = String(message || '').slice(0, 200);
}

function makeLsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export async function callConversationRpc(method, body, { addr, csrf, timeoutMs = 6000 } = {}) {
  const creds = addr && csrf ? { addr, csrf, available: true } : getLsCredentials();
  if (!creds.available) {
    const err = makeLsError('LS_ENV_MISSING', 'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
    recordLsError(err.code, err.message);
    throw err;
  }

  let res;
  try {
    res = await fetch(`http://${creds.addr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': creds.csrf,
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    const isTimeout = cause && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
    const code = isTimeout ? 'LS_TIMEOUT' : 'LS_NETWORK_ERROR';
    const msg = `${method} failed (${code}): ${String(cause?.message || cause).slice(0, 200)}`;
    recordLsError(code, msg);
    throw makeLsError(code, msg);
  }

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const code = `LS_HTTP_${res.status}`;
    const msg = `${method} failed (HTTP ${res.status}): ${text.slice(0, 300)}`;
    recordLsError(code, msg);
    throw makeLsError(code, msg);
  }

  lsDiagnostics.available = true;
  lsDiagnostics.lastOkAt = Date.now();
  lsDiagnostics.lastErrorCode = '';
  lsDiagnostics.lastErrorMessage = '';
  return data;
}

export function normalizeConversationRecord(raw, { defaultInteractive = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw.conversation && typeof raw.conversation === 'object' ? raw.conversation : raw;
  const id = String(item.id || item.conversationId || '').trim();
  if (!id) return null;
  const parentId = String(item.metadata?.parentConversationId || '').trim();
  const rootId = String(item.metadata?.rootConversationId || '').trim();
  return {
    id,
    title: String(item.annotations?.title || '').trim(),
    summary: String(item.state?.summary || '').trim(),
    runState: String(item.state?.runState || ''),
    archived: Boolean(item.annotations?.archived),
    pinned: Boolean(item.annotations?.pinned),
    interactive: defaultInteractive,
    parentConversationId: parentId,
    rootConversationId: rootId,
    isFork: Boolean(defaultInteractive && (parentId || (rootId && rootId !== id))),
    isSubagent: Boolean(!defaultInteractive && parentId),
    updateTime: String(item.state?.updateTime || ''),
    metadata: item.metadata || {},
    annotations: item.annotations || {},
    state: item.state || {},
  };
}

export async function listInteractiveConversations({ pageSize = 100, includeArchived = false, timeoutMs = 6000 } = {}) {
  const json = await callConversationRpc(
    'ListConversations',
    { pageSize, includeArchived },
    { timeoutMs }
  );
  const rawList = Array.isArray(json?.conversations) ? json.conversations : [];
  const results = [];
  for (const item of rawList) {
    const norm = normalizeConversationRecord(item, { defaultInteractive: true });
    if (norm) results.push(norm);
  }
  return results;
}

export async function getConversationMetadata(conversationId, { timeoutMs = 4000, addr, csrf } = {}) {
  const json = await callConversationRpc(
    'GetConversation',
    { conversationId },
    { timeoutMs, addr, csrf }
  );
  return normalizeConversationRecord(json, { defaultInteractive: false });
}

export function detectModelFromConversationDb(
  convId,
  {
    appDataDirs = getCandidateAppDataDirs(),
    modelRegex,
    normalizeModelName,
  } = {}
) {
  if (!convId || !modelRegex) return '';
  let dbPath = '';
  for (const dir of appDataDirs) {
    const candidate = join(dir, 'conversations', `${convId}.db`);
    if (existsSync(candidate)) {
      dbPath = candidate;
      break;
    }
  }
  if (!dbPath) return '';

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tableRow = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata' LIMIT 1")
      .get();
    if (!tableRow) return '';
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    if (!row?.data) return '';
    const txt = Buffer.from(row.data).toString('utf8').replace(/[^\x20-\x7e]/g, ' ');
    const matches = txt.match(modelRegex) || [];
    const filtered = matches.filter((m) => !/^gemini-api$/i.test(m));
    if (filtered.length === 0) return '';
    const last = filtered[filtered.length - 1];
    return typeof normalizeModelName === 'function' ? normalizeModelName(last) : last;
  } catch {
    return '';
  } finally {
    try { db?.close(); } catch {}
  }
}

export function unescapePbtxtString(raw) {
  const bytes = [];
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = s.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      const map = { n: 10, r: 13, t: 9, '"': 34, "'": 39, '\\': 92 };
      if (map[next] !== undefined) {
        bytes.push(map[next]);
        i += 1;
        continue;
      }
    }
    const chBuf = Buffer.from(s[i], 'utf-8');
    for (const b of chBuf) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf-8');
}

function truncateExcerpt(text, maxLen = 240) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen);
  const minCut = Math.floor(maxLen * 0.6);
  let cut = -1;
  for (let i = slice.length - 1; i >= minCut; i--) {
    if (/[\s，。；,;)\]`]/.test(slice[i])) {
      cut = i;
      break;
    }
  }
  const head = (cut >= minCut ? slice.slice(0, cut) : slice).replace(/[\s,;，；]+$/, '');
  return `${head}...`;
}

export function detectSideQuestions(
  convId,
  {
    appDataDirs = getCandidateAppDataDirs(),
    includeExcerpts = false,
    maxItems = 8,
  } = {}
) {
  if (!convId || convId === 'unknown') return [];
  let pbtxtPath = '';
  for (const dir of appDataDirs) {
    const candidate = join(dir, 'annotations', `${convId}.pbtxt`);
    if (existsSync(candidate)) {
      pbtxtPath = candidate;
      break;
    }
  }
  if (!pbtxtPath) return [];

  let text = '';
  try {
    text = readFileSync(pbtxtPath, 'utf-8');
  } catch {
    return [];
  }

  const ids = [];
  const seen = new Set();
  for (const m of text.matchAll(/side_question_cascade_ids\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
    const id = unescapePbtxtString(m[1]).trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 0) return [];

  const titleMap = new Map();
  for (const m of text.matchAll(/side_question_titles\s*:\s*\{[^}]*key\s*:\s*"((?:\\.|[^"\\])*)"[^}]*value\s*:\s*"((?:\\.|[^"\\])*)"[^}]*\}/g)) {
    const k = unescapePbtxtString(m[1]).trim();
    const v = unescapePbtxtString(m[2]).trim();
    if (k) titleMap.set(k, v);
  }

  const sliced = ids.slice(0, maxItems);
  if (!includeExcerpts) {
    return sliced.map((id) => ({ id, title: titleMap.get(id) || id.slice(0, 8) }));
  }

  const results = [];
  for (const sideId of sliced) {
    const { transcriptPath: sideLogPath } = findConversationPaths(sideId);
    const hasLog = Boolean(sideLogPath && existsSync(sideLogPath));
    let userTurns = 0;
    const questions = [];
    let lastReply = '';

    if (hasLog) {
      try {
        const lines = readFileSync(sideLogPath, 'utf-8').split('\n').filter(Boolean);
        for (const line of lines) {
          let o;
          try {
            o = JSON.parse(line);
          } catch {
            continue;
          }
          if (o.type === 'USER_INPUT') {
            userTurns++;
            const m = String(o.content || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
            if (m && m[1]) {
              const cleaned = m[1].replace(/^@\[Quote\]\s*/i, '').replace(/\s+/g, ' ').trim();
              if (cleaned) questions.push(truncateExcerpt(cleaned, 200));
            }
          } else if (o.type === 'PLANNER_RESPONSE' && typeof o.content === 'string' && o.content.trim()) {
            const norm = o.content.trim().replace(/\s+/g, ' ');
            if (norm.length >= 40 || !lastReply) {
              lastReply = truncateExcerpt(norm, 500);
            }
          }
        }
      } catch {}
    }

    results.push({
      id: sideId,
      title: titleMap.get(sideId) || sideId.slice(0, 8),
      logPath: hasLog ? sideLogPath : '',
      userTurns,
      recentQuestions: questions.slice(-2),
      lastReply,
    });
  }
  return results;
}
