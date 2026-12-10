/**
 * Lightweight zero-WASM structured text extractors (Markdown, Protobuf, CMake).
 */

export function extractMarkdown(text) {
  const lines = text.split(/\r?\n/);
  const headings = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      if (!fence) fence = ch;
      else if (fence === ch) fence = null;
      continue;
    }
    if (fence) continue;
    const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) headings.push({ level: m[1].length, title: m[2].trim(), line: i + 1 });
  }
  const syms = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    let end = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        end = headings[j].line - 1;
        break;
      }
    }
    syms.push({
      kind: `h${h.level}`,
      name: h.title,
      qualname: `${'#'.repeat(h.level)} ${h.title}`,
      line: h.line,
      end_line: Math.max(h.line, end),
      doc: ''
    });
  }
  return syms;
}

export function extractProtobuf(text) {
  const lines = text.split(/\r?\n/);
  const syms = [];
  const stack = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/\/\/.*$/, '');
    const m = clean.match(/^\s*(message|enum|service|rpc)\s+([A-Za-z_]\w*)/);
    if (m) {
      const kind = m[1];
      const name = m[2];
      const parent = stack.length ? stack[stack.length - 1].qual : '';
      const qual = parent ? `${parent}::${name}` : name;
      const sym = { kind, name, qualname: qual, line: i + 1, end_line: i + 1, doc: '' };
      syms.push(sym);
      if (clean.includes('{')) stack.push({ qual, depth: depth + 1, sym });
    }
    for (const ch of clean) {
      if (ch === '{') depth++;
      else if (ch === '}') {
        while (stack.length && stack[stack.length - 1].depth === depth) {
          stack.pop().sym.end_line = i + 1;
        }
        depth = Math.max(0, depth - 1);
      }
    }
  }
  return syms;
}

export function extractCMake(text) {
  const lines = text.split(/\r?\n/);
  const syms = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(add_library|add_executable|function|macro|project)\s*\(\s*([A-Za-z0-9_.-]+)/i);
    if (m) {
      const kind = m[1].toLowerCase().startsWith('add_') ? 'target' : m[1].toLowerCase();
      syms.push({ kind, name: m[2], qualname: m[2], line: i + 1, end_line: i + 1, doc: '' });
    }
  }
  return syms;
}

export function findMarkdownSection(text, headingQuery) {
  const lines = text.split(/\r?\n/);
  const needle = headingQuery.replace(/^#+\s*/, '').trim().toLowerCase();
  const headings = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trimStart();
    if (t.startsWith('```') || t.startsWith('~~~')) {
      const ch = t[0];
      if (!fence) fence = ch;
      else if (fence === ch) fence = null;
      continue;
    }
    if (fence) continue;
    const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) headings.push({ level: m[1].length, title: m[2].trim(), line: i + 1 });
  }
  let idx = headings.findIndex(h => h.title.toLowerCase() === needle);
  if (idx === -1) idx = headings.findIndex(h => h.title.toLowerCase().includes(needle));
  if (idx === -1) return null;
  const hit = headings[idx];
  let end = lines.length;
  for (let j = idx + 1; j < headings.length; j++) {
    if (headings[j].level <= hit.level) {
      end = headings[j].line - 1;
      break;
    }
  }
  return { title: hit.title, start: hit.line, end: Math.max(hit.line, end) };
}
