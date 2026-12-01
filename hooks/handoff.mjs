import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const APP_DATA = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');

async function callConversationApi(addr, csrf, method, body) {
  const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${method} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  return data;
}

function unquoteArg(val) {
  if (val === undefined || val === null) return '';
  const s = String(val).trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseTranscript(convId) {
  const logPath = join(APP_DATA, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(logPath)) {
    throw new Error(`Transcript not found: ${logPath}`);
  }
  const lines = readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
  let lastModel = '';
  let lastTokens = 0;
  let userTurns = 0;
  let lastUserRequest = '';
  let lastFocus = '';
  let lastSteps = null;
  const editedFiles = new Map();
  const readFiles = new Map();
  const recentCommands = [];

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
      if (m && m[1]) lastUserRequest = m[1].trim().slice(0, 300);
    }
    if (o.type === 'PLANNER_RESPONSE') {
      if (o.model) lastModel = o.model;
      if (typeof o.input_tokens === 'number' || typeof o.cache_read_tokens === 'number') {
        lastTokens = (o.input_tokens || 0) + (o.cache_read_tokens || 0);
      }
    }
    if (Array.isArray(o.tool_calls)) {
      for (const tc of o.tool_calls) {
        const name = tc.name || '';
        const args = tc.args || {};
        if ((name === 'write_file' || name === 'edit_file') && args.Path) {
          const p = unquoteArg(args.Path);
          editedFiles.delete(p);
          editedFiles.set(p, name === 'write_file' ? 'write' : 'edit');
        } else if (name === 'read_file' && args.Path) {
          const p = unquoteArg(args.Path);
          const sLine = unquoteArg(args.StartLine);
          const eLine = unquoteArg(args.EndLine);
          const range = sLine || eLine ? `L${sLine || 1}-${eLine || 'end'}` : 'full';
          readFiles.delete(p);
          readFiles.set(p, range);
        } else if (name === 'run_command') {
          const sum = unquoteArg(args.toolSummary) || unquoteArg(args.CommandLine).split(/\r?\n/)[0].slice(0, 72);
          if (sum) recentCommands.push(sum);
        } else if (name === 'update_steps' && args.steps) {
          const rawSteps = unquoteArg(args.steps);
          try {
            const parsed = typeof rawSteps === 'string' ? JSON.parse(rawSteps) : rawSteps;
            if (Array.isArray(parsed) && parsed.length > 0) lastSteps = parsed;
          } catch {}
        } else if (name === 'update_focus' && args.focus) {
          const f = unquoteArg(args.focus);
          if (f) lastFocus = f;
        }
      }
    }
  }

  return {
    logPath,
    lastModel,
    lastTokens,
    userTurns,
    lastUserRequest,
    lastFocus,
    lastSteps,
    editedFiles: [...editedFiles.entries()].slice(-12).map(([p, op]) => `${p} (${op})`),
    readFiles: [...readFiles.entries()].slice(-10).map(([p, r]) => `${p} [${r}]`),
    recentCommands: recentCommands.slice(-8),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const archiveOld = args.includes('--archive-old');
  const noteIdx = args.indexOf('--note');
  const extraNote = noteIdx >= 0 && args[noteIdx + 1] ? args[noteIdx + 1] : '';
  const briefIdx = args.indexOf('--brief-file');
  const briefPath = briefIdx >= 0 && args[briefIdx + 1] ? args[briefIdx + 1] : '';

  let semanticBrief = '';
  if (briefPath) {
    if (!existsSync(briefPath)) {
      throw new Error(`Brief file not found: ${briefPath}`);
    }
    semanticBrief = readFileSync(briefPath, 'utf-8').trim();
  }

  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const convId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  const envProjectId = process.env.ANTIGRAVITY_PROJECT_ID || '';

  if (!addr || !csrf || !convId) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, or ANTIGRAVITY_CONVERSATION_ID. Must be executed from Agent run_command.');
  }

  // GetConversation returns top-level { id, metadata, annotations, state }
  const currentConv = await callConversationApi(addr, csrf, 'GetConversation', { conversationId: convId });
  const meta = currentConv.metadata || {};
  const ann = currentConv.annotations || {};
  const oldTitle = ann.title || currentConv.state?.summary || convId.slice(0, 8);
  const rawProjectId = envProjectId || meta.projectId || '';
  const projectId = rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : '';

  const summary = parseTranscript(convId);
  const targetModel = summary.lastModel || 'flash';
  const cleanTitle = oldTitle.replace(/^(\[(接力|已接力)\]\s*)+/, '').trim();
  const newTitle = `[接力] ${cleanTitle}`;

  const promptLines = [
    `[Auto-Handoff Summary from conversation ${convId}]`,
    `- Source context size: ~${Math.round(summary.lastTokens / 1000)}K tokens (${summary.userTurns} user turns)`,
    `- Source model: ${targetModel}`,
    `- Full source transcript (for on-demand lookup via read_file if any detail is missing): ${summary.logPath}`,
  ];
  if (summary.lastFocus) promptLines.push(`- Last active focus: ${summary.lastFocus}`);
  if (summary.lastSteps && summary.lastSteps.length > 0) {
    const stepsText = summary.lastSteps
      .map((s) => `[${s.status === 'done' ? 'x' : s.status === 'in_progress' ? '/' : ' '}] ${s.title}`)
      .join(' | ');
    promptLines.push(`- Task checklist: ${stepsText}`);
  }
  if (summary.lastUserRequest) promptLines.push(`- Last user request: ${summary.lastUserRequest}`);
  if (semanticBrief) {
    promptLines.push('', '## Semantic Handoff Brief (Decisions, Constraints & Next Steps)', semanticBrief);
  }
  if (extraNote) promptLines.push('', `- Additional handoff note: ${extraNote}`);
  if (summary.editedFiles.length > 0) {
    promptLines.push('', `- Modified files (${summary.editedFiles.length}):\n  ${summary.editedFiles.join('\n  ')}`);
  }
  if (summary.readFiles.length > 0) {
    promptLines.push(`- Inspected files (${summary.readFiles.length}):\n  ${summary.readFiles.join('\n  ')}`);
  }
  if (summary.recentCommands.length > 0) {
    promptLines.push(`- Recent commands: ${summary.recentCommands.join(' | ')}`);
  }
  promptLines.push(
    '',
    'IMPORTANT: Re-read any modified/inspected file via read_file before quoting exact line numbers or applying edits. If you need earlier discussion details not in this brief, inspect the source transcript path above.',
    'Acknowledge receipt of this handoff briefly and wait for the user to continue.'
  );

  const createBody = {
    title: newTitle,
    model: targetModel,
    tags: ['auto-handoff'],
    prompt: [{ text: promptLines.join('\n') }],
  };
  if (projectId) createBody.projectId = projectId;

  if (dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      convId,
      projectId: projectId || 'outside-of-project',
      targetModel,
      newTitle,
      archiveOld,
      hasSemanticBrief: Boolean(semanticBrief),
      hasSteps: Boolean(summary.lastSteps?.length),
      hasFocus: Boolean(summary.lastFocus),
      sourceTranscriptPath: summary.logPath,
      promptChars: createBody.prompt[0].text.length,
    }, null, 2));
    return;
  }

  const created = await callConversationApi(addr, csrf, 'CreateConversation', createBody);
  const newConvId = created.conversation?.id;
  if (!newConvId) {
    throw new Error(`CreateConversation did not return conversation.id: ${JSON.stringify(created)}`);
  }

  // UpdateConversation returns top-level Conversation object
  const oldAnnotations = {
    title: oldTitle.startsWith('[已接力]') ? oldTitle : `[已接力] ${cleanTitle}`,
    tags: ['handoff-done'],
  };
  if (archiveOld) oldAnnotations.archived = true;

  const updatedOld = await callConversationApi(addr, csrf, 'UpdateConversation', {
    conversationId: convId,
    annotations: oldAnnotations,
  });

  console.log(JSON.stringify({
    ok: true,
    sourceConvId: convId,
    newConvId,
    model: targetModel,
    projectId: projectId || 'outside-of-project',
    oldAnnotations: updatedOld.annotations || {},
  }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
