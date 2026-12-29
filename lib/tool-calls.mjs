export function unquoteArg(val) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') return String(val);
  const s = val.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseMaybeJsonArray(val) {
  if (Array.isArray(val)) return val;
  const raw = unquoteArg(val);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function classifyToolCall(tc) {
  const name = String(tc?.name || '').trim();
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};

  if (name === 'write_file' || name === 'write_to_file' || name === 'create_file') {
    const path = unquoteArg(args.Path ?? args.TargetFile ?? args.AbsolutePath);
    return { kind: 'write', path };
  }

  if (name === 'edit_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
    const path = unquoteArg(args.Path ?? args.TargetFile ?? args.AbsolutePath);
    return { kind: 'edit', path };
  }

  if (name === 'read_file' || name === 'view_file') {
    const path = unquoteArg(args.Path ?? args.AbsolutePath);
    const sLine = unquoteArg(args.StartLine);
    const eLine = unquoteArg(args.EndLine);
    const range = sLine || eLine ? `L${sLine || 1}-${eLine || 'end'}` : 'full';
    return { kind: 'read', path, range };
  }

  if (name === 'view_file_outline' || name === 'view_code_item') {
    const path = unquoteArg(args.AbsolutePath ?? args.File ?? args.Path);
    return { kind: 'read', path, range: name === 'view_file_outline' ? 'outline' : 'symbol' };
  }

  if (name === 'run_command') {
    const commandLine = unquoteArg(args.CommandLine);
    const summary = unquoteArg(args.toolSummary) || commandLine.split(/\r?\n/)[0].slice(0, 72);
    return { kind: 'command', commandLine, summary };
  }

  if (name === 'search_web') {
    const q = unquoteArg(args.query).replace(/\s+/g, ' ').trim();
    return { kind: 'search', queries: q ? [q] : [] };
  }

  if (name === 'google_search') {
    const arr = parseMaybeJsonArray(args.queries);
    if (arr) {
      const queries = arr.map((q) => String(q || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
      return { kind: 'search', queries };
    }
    const q = unquoteArg(args.query).replace(/\s+/g, ' ').trim();
    return { kind: 'search', queries: q ? [q] : [] };
  }

  if (name === 'ask_question') {
    const parsedQ = parseMaybeJsonArray(args.questions);
    const questionsText = parsedQ
      ? parsedQ.map((item) => item?.question || '').filter(Boolean).join(' ; ')
      : '';
    return { kind: 'ask_question', questionsText };
  }

  if (name === 'update_steps') {
    const steps = parseMaybeJsonArray(args.steps) || [];
    return { kind: 'update_steps', steps };
  }

  if (name === 'update_focus') {
    return { kind: 'update_focus', focus: unquoteArg(args.focus) };
  }

  return { kind: 'other', name };
}
