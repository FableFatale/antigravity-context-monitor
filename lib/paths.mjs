import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..');

export function resolvePluginRoot() {
  const envRoot = String(process.env.PLUGIN_ROOT || '').trim();
  if (envRoot && existsSync(join(envRoot, 'plugin.json'))) {
    return resolve(envRoot);
  }
  return DEFAULT_PLUGIN_ROOT;
}

export const PLUGIN_ROOT = resolvePluginRoot();

export function readPluginManifest(pluginRoot = resolvePluginRoot()) {
  const fallback = {
    name: 'context-monitor',
    displayName: 'Context & Cache Monitor',
    version: '0.0.0',
  };
  try {
    const manifestPath = join(pluginRoot, 'plugin.json');
    if (!existsSync(manifestPath)) return fallback;
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      ...fallback,
      ...parsed,
      version: typeof parsed.version === 'string' && parsed.version.trim()
        ? parsed.version.trim()
        : fallback.version,
    };
  } catch {
    return fallback;
  }
}

export function resolveHandoffScriptPath(pluginRoot = resolvePluginRoot()) {
  return join(pluginRoot, 'hooks', 'handoff.mjs');
}

export function inferAppDataFromTranscriptPath(transcriptPath) {
  const raw = String(transcriptPath || '').trim();
  if (!raw) return '';
  const norm = raw.replace(/\\/g, '/');
  const idx = norm.toLowerCase().indexOf('/brain/');
  if (idx <= 0) return '';
  const prefix = norm.slice(0, idx);
  if (!prefix) return '';
  try {
    const resolved = resolve(prefix);
    return existsSync(resolved) ? resolved : '';
  } catch {
    return '';
  }
}

export function getCandidateAppDataDirs(hintTranscriptPath = '') {
  const candidates = [];
  const seen = new Set();
  const add = (dir, mustExist = false) => {
    if (!dir) return;
    let abs;
    try {
      abs = resolve(dir);
    } catch {
      return;
    }
    if (mustExist && !existsSync(abs)) return;
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(abs);
  };

  const envAppData = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envAppData) add(envAppData, false);

  const inferred = inferAppDataFromTranscriptPath(hintTranscriptPath);
  if (inferred) add(inferred, false);

  const home = homedir();
  add(join(home, '.gemini', 'antigravity'), true);
  add(join(home, '.gemini', 'antigravity-ide'), true);
  add(join(home, '.gemini', 'antigravity-cli'), true);
  add(join(home, '.gemini', 'jetski'), true);

  if (candidates.length === 0) {
    add(envAppData || join(home, '.gemini', 'antigravity'), false);
  }
  return candidates;
}

export function resolvePrimaryAppDataDir(hintTranscriptPath = '') {
  const envAppData = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envAppData) return resolve(envAppData);

  const inferred = inferAppDataFromTranscriptPath(hintTranscriptPath);
  if (inferred) return inferred;

  const candidates = getCandidateAppDataDirs(hintTranscriptPath);
  let bestDir = '';
  let bestMtime = -1;
  for (const dir of candidates) {
    const brainDir = join(dir, 'brain');
    if (!existsSync(brainDir)) continue;
    try {
      const mtime = statSync(brainDir).mtimeMs;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        bestDir = dir;
      }
    } catch {}
  }
  return bestDir || candidates[0] || resolve(join(homedir(), '.gemini', 'antigravity'));
}

export function resolvePluginDataDir(hintTranscriptPath = '') {
  const envPluginData = String(process.env.PLUGIN_DATA || '').trim();
  if (envPluginData) return resolve(envPluginData);

  const envAppData = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envAppData) {
    return join(resolve(envAppData), 'plugin_data', 'context-monitor');
  }

  const defaultDir = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'context-monitor');
  if (existsSync(join(defaultDir, 'auto-compact.json'))) {
    return resolve(defaultDir);
  }

  return join(resolvePrimaryAppDataDir(hintTranscriptPath), 'plugin_data', 'context-monitor');
}

export function getPluginDataPaths(pluginDataDir = resolvePluginDataDir()) {
  return {
    pluginDataDir,
    configPath: join(pluginDataDir, 'auto-compact.json'),
    statePath: join(pluginDataDir, 'hook-state.json'),
    lockPath: join(pluginDataDir, 'auto-compact.lock'),
    handoffAuditPath: join(pluginDataDir, 'handoff-audit.jsonl'),
    parseCachePath: join(pluginDataDir, 'transcript-cache-v1.json'),
    sidecarHeartbeatPath: join(pluginDataDir, 'sidecar-heartbeat.json'),
  };
}

export function findConversationPaths(convId, hintTranscriptPath = '') {
  const id = String(convId || '').trim();
  if (!id || id.includes('..') || id.includes('/') || id.includes('\\')) {
    return {
      appDataDir: '',
      brainConvDir: '',
      transcriptPath: '',
      dbPath: '',
      annotationPbtxtPath: '',
    };
  }

  const candidates = getCandidateAppDataDirs(hintTranscriptPath);
  const makePaths = (dir) => ({
    appDataDir: dir,
    brainConvDir: join(dir, 'brain', id),
    transcriptPath: join(dir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'),
    dbPath: join(dir, 'conversations', `${id}.db`),
    annotationPbtxtPath: join(dir, 'annotations', `${id}.pbtxt`),
  });

  // Prefer directory containing the actual brain folder first
  for (const dir of candidates) {
    const paths = makePaths(dir);
    if (existsSync(paths.brainConvDir)) return paths;
  }
  // Then check conversations/<id>.db or annotations/<id>.pbtxt
  for (const dir of candidates) {
    const paths = makePaths(dir);
    if (existsSync(paths.dbPath) || existsSync(paths.annotationPbtxtPath)) return paths;
  }
  return makePaths(resolvePrimaryAppDataDir(hintTranscriptPath));
}

export function loadJsonSafe(filePath, fallback) {
  try {
    if (filePath && existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, 'utf-8'));
    }
  } catch {}
  return fallback;
}

export function writeJsonAtomic(filePath, data) {
  if (!filePath) return false;
  const serialized = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, serialized, 'utf-8');
    try {
      renameSync(tmpPath, filePath);
    } catch {
      writeFileSync(filePath, serialized, 'utf-8');
      try { unlinkSync(tmpPath); } catch {}
    }
    return true;
  } catch {
    try { unlinkSync(tmpPath); } catch {}
    return false;
  }
}
