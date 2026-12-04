/**
 * Zero-dependency multi-language symbol & section extractors for mousepeek.
 *
 * Supports:
 *   - Python (.py, .pyi): indentation-aware class/function/method extractor + docstring preview
 *   - Markdown (.md, .markdown, .mdx): ATX headings & section spans (code-fence aware)
 *   - Protobuf (.proto): message, enum, service, rpc with nested qualnames
 *   - CMake (CMakeLists.txt, .cmake): targets, functions, macros
 *   - Brace-scoped languages: C/C++, TypeScript/JavaScript, Go, Rust, Java/C#/Kotlin
 *
 * All extractors return deterministic 1-based line ranges from live source text
 * without requiring a compiler, build database, or third-party dependencies.
 */
import path from 'path';

export const CODE_EXTENSIONS = new Set([
  '.py', '.pyi',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx', '.inl', '.cu', '.cuh',
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.go', '.rs', '.java', '.cs', '.kt', '.kts'
]);

export const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.proto', '.cmake',
  '.toml', '.yaml', '.yml', '.json', '.sql', '.graphql'
]);

export const SPECIAL_FILENAMES = new Set(['CMakeLists.txt', 'Makefile', 'Dockerfile']);

const CPP_EXTS = new Set(['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx', '.inl', '.cu', '.cuh']);
const JS_TS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const JVM_CS_EXTS = new Set(['.java', '.cs', '.kt', '.kts']);
const MD_EXTS = new Set(['.md', '.markdown', '.mdx']);
const HASH_COMMENT_EXTS = new Set(['.py', '.pyi', '.cmake']);

/**
 * Strip single-line comments, multi-line block comments (/* ... *\/ or Python triple-quoted blocks),
 * and string literals across a full file while preserving 1:1 line count.
 * Used by `refs --code-only` and `peek` callers/callees so multi-line doc comments never leak as code.
 */
export function stripCodeLines(relPath, lines) {
  const base = path.posix.basename(relPath || '');
  const ext = path.posix.extname(base).toLowerCase();
  const isPython = ext === '.py' || ext === '.pyi';
  const isHashLang = isPython || base === 'CMakeLists.txt' || HASH_COMMENT_EXTS.has(ext);
  const isCpp = CPP_EXTS.has(ext);
  const isRust = ext === '.rs';

  const result = new Array(lines.length);
  let inBlock = false;
  let pyTriple = null; // '"""' | "'''" | null

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let out = '';
    let i = 0;
    const n = line.length;

    if (isHashLang) {
      let quote = null;
      while (i < n) {
        if (pyTriple) {
          const endIdx = line.indexOf(pyTriple, i);
          if (endIdx === -1) {
            i = n;
            break;
          }
          i = endIdx + 3;
          pyTriple = null;
          out += ' ';
          continue;
        }
        const ch = line[i];
        if (quote) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) { quote = null; out += ' '; }
          i++;
          continue;
        }
        if (isPython && (ch === '"' || ch === "'") && line[i + 1] === ch && line[i + 2] === ch) {
          pyTriple = ch + ch + ch;
          out += ' ';
          i += 3;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          out += ' ';
          i++;
          continue;
        }
        if (ch === '#') break;
        out += ch;
        i++;
      }
      result[li] = out;
      continue;
    }

    // C-style comment languages (C/C++, JS/TS, Go, Rust, Java/C#/Kotlin, Protobuf)
    let quote = null;
    while (i < n) {
      if (inBlock) {
        const endIdx = line.indexOf('*/', i);
        if (endIdx === -1) {
          i = n;
          break;
        }
        inBlock = false;
        out += ' ';
        i = endIdx + 2;
        continue;
      }
      const ch = line[i];
      if (quote) {
        if (ch === '\\' && quote !== '`') { i += 2; continue; }
        if (ch === quote) { quote = null; out += ' '; }
        i++;
        continue;
      }
      if (ch === '/' && i + 1 < n && line[i + 1] === '/') break;
      if (ch === '/' && i + 1 < n && line[i + 1] === '*') {
        inBlock = true;
        out += ' ';
        i += 2;
        continue;
      }
      if (ch === '"' || ch === '`') {
        quote = ch;
        out += ' ';
        i++;
        continue;
      }
      if (ch === "'") {
        // Avoid mis-parsing C++14 digit separators (1'000) or Rust lifetimes ('a, 'static) as char literals
        if (isCpp || isRust) {
          const isCharLit =
            (i + 2 < n && line[i + 1] !== '\\' && line[i + 1] !== "'" && line[i + 2] === "'") ||
            (i + 3 < n && line[i + 1] === '\\' && line[i + 3] === "'");
          if (isCharLit) {
            i += line[i + 1] === '\\' ? 4 : 3;
            out += ' ';
            continue;
          }
          out += ch;
          i++;
          continue;
        }
        quote = "'";
        out += ' ';
        i++;
        continue;
      }
      out += ch;
      i++;
    }
    result[li] = out;
  }
  return result;
}

const CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'catch', 'try', 'finally',
  'return', 'sizeof', 'alignof', 'decltype', 'typeof', 'new', 'delete',
  'throw', 'do', 'goto', 'break', 'continue', 'using', 'typedef', 'namespace',
  'class', 'struct', 'enum', 'union', 'public', 'private', 'protected',
  'static_assert', 'assert', 'requires', 'noexcept', 'match', 'select', 'defer',
  'go', 'chan', 'package', 'import', 'export', 'from', 'default', 'await'
]);

export function isSupportedFile(relPath) {
  const base = path.posix.basename(relPath);
  if (SPECIAL_FILENAMES.has(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return CODE_EXTENSIONS.has(ext) || TEXT_EXTENSIONS.has(ext);
}

export function isCodeFile(relPath) {
  const base = path.posix.basename(relPath);
  if (base === 'CMakeLists.txt') return true;
  const ext = path.posix.extname(base).toLowerCase();
  return CODE_EXTENSIONS.has(ext) || ext === '.proto' || ext === '.cmake';
}

function cleanDoc(text, maxLen = 90) {
  const first = (text || '').trim().split(/\r?\n/)[0]?.trim() || '';
  if (first.length > maxLen) return `${first.slice(0, maxLen - 1).trimEnd()}…`;
  return first;
}

function leadingComment(lines, lineIdx) {
  const collected = [];
  let i = lineIdx - 1;
  while (i >= 0) {
    const s = lines[i].trim();
    if (!s) break;
    if (/^(?:\/\/\/|\/\/!|\/\/|#|\*\/|\/\*\*|\/\*|\*)/.test(s)) {
      const cleaned = s
        .replace(/^(?:\/\/\/|\/\/!|\/\/|#|\*\/|\/\*\*|\/\*|\*)\s*/, '')
        .replace(/\*\/\s*$/, '')
        .trim();
      if (cleaned && !/^(?:---|===|\*\*\*)/.test(cleaned)) {
        collected.push(cleaned);
      }
      i--;
      continue;
    }
    break;
  }
  if (!collected.length) return '';
  collected.reverse();
  return cleanDoc(collected[0]);
}

function splitLines(text) {
  return text.replace(/\r\n/g, '\n').split('\n');
}

// ---------------------------------------------------------------------------
// Python extractor (indentation-aware)
// ---------------------------------------------------------------------------

function extractPython(text) {
  const lines = splitLines(text);
  const total = lines.length;
  const symbols = [];
  const scope = []; // [{ indent, name }]
  const defRe = /^([ \t]*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)\b/;

  function indentOf(ws) {
    return ws.replace(/\t/g, '    ').length;
  }

  function findBlockEnd(startIdx, baseIndent) {
    // First advance past multi-line def/class signature header until `:` at paren depth 0
    let sigEnd = startIdx;
    let paren = 0;
    for (let j = startIdx; j < Math.min(startIdx + 30, total); j++) {
      const codeOnly = lines[j].replace(/#.*$/, '');
      for (const ch of codeOnly) {
        if (ch === '(' || ch === '[' || ch === '{') paren++;
        else if (ch === ')' || ch === ']' || ch === '}') paren = Math.max(0, paren - 1);
      }
      sigEnd = j;
      if (paren === 0 && codeOnly.trimEnd().endsWith(':')) break;
    }

    let lastNonEmpty = sigEnd;
    for (let j = sigEnd + 1; j < total; j++) {
      const raw = lines[j];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const ind = indentOf(raw.match(/^[ \t]*/)[0]);
      if (ind <= baseIndent) break;
      lastNonEmpty = j;
    }
    return lastNonEmpty + 1;
  }

  function pythonDocstring(startIdx, endLine) {
    for (let j = startIdx + 1; j < Math.min(startIdx + 6, endLine); j++) {
      const s = lines[j].trim();
      if (!s) continue;
      const m = s.match(/^[rRuUbBfF]{0,2}(?:"""|''')([\s\S]*)/);
      if (m) {
        const inline = m[1].replace(/(?:"""|''')[\s\S]*$/, '').trim();
        if (inline) return cleanDoc(inline);
        if (j + 1 < endLine) return cleanDoc(lines[j + 1].replace(/(?:"""|''')[\s\S]*$/, ''));
      }
      break;
    }
    return leadingComment(lines, startIdx);
  }

  for (let i = 0; i < total; i++) {
    const m = lines[i].match(defRe);
    if (!m) continue;
    const indent = indentOf(m[1]);
    const kw = m[2];
    const name = m[3];

    while (scope.length && scope[scope.length - 1].indent >= indent) {
      scope.pop();
    }
    const endLine = findBlockEnd(i, indent);
    const qualname = [...scope.map(s => s.name), name].join('::');
    const kind = kw === 'class' ? 'class' : scope.length ? 'method' : 'func';
    const doc = pythonDocstring(i, endLine);
    symbols.push({ kind, name, qualname, line: i + 1, end_line: endLine, doc });
    scope.push({ indent, name });
  }
  return symbols;
}

// ---------------------------------------------------------------------------
// Markdown extractor
// ---------------------------------------------------------------------------

const MD_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const MD_FENCE = /^\s*(```|~~~)/;

function extractMarkdown(text) {
  const lines = splitLines(text);
  const headings = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (MD_FENCE.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = lines[i].match(MD_HEADING);
    if (m) {
      headings.push({ line: i + 1, level: m[1].length, title: m[2].trim() });
    }
  }
  const total = lines.length;
  return headings.map((h, idx) => {
    let end = total;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        end = headings[j].line - 1;
        break;
      }
    }
    return {
      kind: `h${h.level}`,
      name: h.title,
      qualname: h.title,
      line: h.line,
      end_line: Math.max(h.line, end),
      doc: ''
    };
  });
}

export function findMarkdownSection(text, headingQuery) {
  const sections = extractMarkdown(text);
  const ql = headingQuery.trim().toLowerCase();
  const exact = sections.find(s => s.name.toLowerCase() === ql);
  if (exact) return { start: exact.line, end: exact.end_line, title: exact.name };
  const partial = sections.find(s => s.name.toLowerCase().includes(ql));
  if (partial) return { start: partial.line, end: partial.end_line, title: partial.name };
  return null;
}

// ---------------------------------------------------------------------------
// Shared brace-matching scanner (string & comment aware)
// ---------------------------------------------------------------------------

function scanBraces(text) {
  const src = text.replace(/\r\n/g, '\n');
  const n = src.length;
  const lineStarts = [0];
  const stack = [];
  const pairs = new Map();
  const maskedChars = new Array(n);

  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') {
      maskedChars[i] = '\n';
      lineStarts.push(i + 1);
      i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      const stop = nl === -1 ? n : nl;
      for (let k = i; k < stop; k++) maskedChars[k] = ' ';
      if (nl === -1) break;
      maskedChars[nl] = '\n';
      lineStarts.push(nl + 1);
      i = nl + 1;
      continue;
    }
    if (ch === '/' && i + 1 < n && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let k = i; k < stop; k++) {
        if (src[k] === '\n') {
          maskedChars[k] = '\n';
          lineStarts.push(k + 1);
        } else {
          maskedChars[k] = ' ';
        }
      }
      if (end === -1) break;
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      if (ch === "'" && i > 0 && /\d/.test(src[i - 1]) && i + 1 < n && /\d/.test(src[i + 1])) {
        // C++14 digit separator like 1'000
        maskedChars[i] = ch;
        i++;
        continue;
      }
      const quote = ch;
      maskedChars[i] = ch;
      i++;
      while (i < n) {
        const c = src[i];
        maskedChars[i] = c;
        if (c === '\n') {
          lineStarts.push(i + 1);
          if (quote !== '`') {
            i++;
            break;
          }
        } else if (c === '\\' && quote !== '`') {
          if (i + 1 < n) maskedChars[i + 1] = src[i + 1];
          i += 2;
          continue;
        } else if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{') {
      stack.push(i);
    } else if (ch === '}' && stack.length) {
      pairs.set(stack.pop(), i);
    }
    maskedChars[i] = ch;
    i++;
  }
  const codeLines = maskedChars.join('').split('\n');
  return { src, pairs, lineStarts, codeLines };
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function findBraceEndLine(src, pairs, lineStarts, startLine, maxLookahead = 8) {
  const startOff = lineStarts[startLine - 1];
  const endIdx = Math.min(startLine - 1 + maxLookahead, lineStarts.length - 1);
  const limitOff = endIdx === lineStarts.length - 1 ? src.length : lineStarts[endIdx];

  let i = startOff;
  let parenDepth = 0;
  while (i < limitOff) {
    const ch = src[i];
    if (ch === '/' && i + 1 < limitOff && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl === -1 ? limitOff : nl + 1;
      continue;
    }
    if (ch === '/' && i + 1 < limitOff && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? limitOff : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < limitOff && src[i] !== q) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        i++;
      }
      i++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === ';' && parenDepth === 0) return null;
    else if (ch === '{' && parenDepth === 0) {
      const closeOff = pairs.get(i);
      return closeOff !== undefined ? offsetToLine(lineStarts, closeOff) : null;
    }
    i++;
  }
  return null;
}

function activeScope(scopeStack, lineNo) {
  while (scopeStack.length && scopeStack[scopeStack.length - 1].end < lineNo) {
    scopeStack.pop();
  }
  return scopeStack.map(s => s.name);
}

// ---------------------------------------------------------------------------
// Protobuf & CMake extractors
// ---------------------------------------------------------------------------

function extractProto(text) {
  const { src, pairs, lineStarts, codeLines } = scanBraces(text);
  const lines = src.split('\n');
  const symbols = [];
  const scope = [];
  const blockRe = /^\s*(message|enum|service)\s+([A-Za-z_]\w*)\b/;
  const rpcRe = /^\s*rpc\s+([A-Za-z_]\w*)\s*\(/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const prefix = activeScope(scope, lineNo);
    const codeLine = codeLines[idx];
    const bm = codeLine.match(blockRe);
    if (bm) {
      const [, kind, name] = bm;
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 3) || lineNo;
      symbols.push({ kind, name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      if (endLine > lineNo) scope.push({ end: endLine, name });
      continue;
    }
    const rm = codeLine.match(rpcRe);
    if (rm) {
      const name = rm[1];
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 3) || lineNo;
      symbols.push({ kind: 'rpc', name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
    }
  }
  return symbols;
}

function extractCmake(text) {
  const lines = splitLines(text);
  const symbols = [];
  const re = /^\s*(add_library|add_executable|function|macro)\s*\(\s*([A-Za-z0-9_.-]+)/i;
  for (let idx = 0; idx < lines.length; idx++) {
    const m = lines[idx].match(re);
    if (!m) continue;
    const kw = m[1].toLowerCase();
    const name = m[2];
    const kind = kw.startsWith('add_') ? 'target' : kw;
    let endLine = idx + 1;
    if (kw === 'function' || kw === 'macro') {
      const endRe = new RegExp(`^\\s*end${kw}\\s*\\(`, 'i');
      for (let j = idx + 1; j < lines.length; j++) {
        if (endRe.test(lines[j])) {
          endLine = j + 1;
          break;
        }
      }
    }
    symbols.push({ kind, name, qualname: name, line: idx + 1, end_line: endLine, doc: leadingComment(lines, idx) });
  }
  return symbols;
}

// ---------------------------------------------------------------------------
// Go, Rust, JS/TS, C/C++, Java/C#/Kotlin extractors
// ---------------------------------------------------------------------------

function extractGo(text) {
  const { src, pairs, lineStarts, codeLines } = scanBraces(text);
  const lines = src.split('\n');
  const symbols = [];
  const typeRe = /^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface|\w+)/;
  const funcRe = /^\s*func\s+(?:\(\s*[A-Za-z_]\w*\s+\*?([A-Za-z_]\w*)(?:\[[^\]]+\])?\s*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const codeLine = codeLines[idx];
    const tm = codeLine.match(typeRe);
    if (tm) {
      const [, name, rawKind] = tm;
      const kind = rawKind === 'struct' || rawKind === 'interface' ? rawKind : 'type';
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 3) || lineNo;
      symbols.push({ kind, name, qualname: name, line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      continue;
    }
    const fm = codeLine.match(funcRe);
    if (fm) {
      const [, recv, name] = fm;
      const kind = recv ? 'method' : 'func';
      const qualname = recv ? `${recv}::${name}` : name;
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 5) || lineNo;
      symbols.push({ kind, name, qualname, line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
    }
  }
  return symbols;
}

function extractRust(text) {
  const { src, pairs, lineStarts, codeLines } = scanBraces(text);
  const lines = src.split('\n');
  const symbols = [];
  const scope = [];
  const typeRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod|type)\s+([A-Za-z_]\w*)\b/;
  const implRe = /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_:]*)/;
  const fnRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)\b/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const prefix = activeScope(scope, lineNo);
    const codeLine = codeLines[idx];
    const im = codeLine.match(implRe);
    if (im) {
      const target = im[1].split('<')[0];
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4);
      if (endLine && endLine > lineNo) scope.push({ end: endLine, name: target });
      continue;
    }
    const tm = codeLine.match(typeRe);
    if (tm) {
      const [, kind, name] = tm;
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4) || lineNo;
      symbols.push({ kind, name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      if (kind === 'mod' && endLine > lineNo) scope.push({ end: endLine, name });
      continue;
    }
    const fm = codeLine.match(fnRe);
    if (fm) {
      const name = fm[1];
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 6) || lineNo;
      symbols.push({ kind: prefix.length ? 'method' : 'func', name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
    }
  }
  return symbols;
}

function extractJsTs(text) {
  const { src, pairs, lineStarts, codeLines } = scanBraces(text);
  const lines = src.split('\n');
  const symbols = [];
  const scope = [];
  const typeRe = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/;
  const funcRe = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[<(]/;
  const arrowRe = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/;
  const methodRe = /^\s+(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{;]+)?\{/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const prefix = activeScope(scope, lineNo);
    const codeLine = codeLines[idx];
    const s = codeLine.trim();
    if (!s || s.startsWith('import ')) continue;

    const tm = codeLine.match(typeRe);
    if (tm) {
      const [, kind, name] = tm;
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4) || lineNo;
      symbols.push({ kind, name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      if ((kind === 'class' || kind === 'interface') && endLine > lineNo) scope.push({ end: endLine, name });
      continue;
    }
    const fm = codeLine.match(funcRe);
    if (fm) {
      const name = fm[1];
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 5) || lineNo;
      symbols.push({ kind: 'func', name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      continue;
    }
    const am = codeLine.match(arrowRe);
    if (am) {
      const name = am[1];
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4) || lineNo;
      symbols.push({ kind: 'func', name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      continue;
    }
    if (prefix.length) {
      const mm = codeLine.match(methodRe);
      if (mm && !CONTROL_KEYWORDS.has(mm[1])) {
        const name = mm[1];
        const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4) || lineNo;
        symbols.push({ kind: 'method', name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      }
    }
  }
  return symbols;
}

function extractBalancedAngles(line, startIdx) {
  let i = startIdx;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  if (line[i] !== '<') return '';
  let depth = 0;
  for (let j = i; j < line.length; j++) {
    const ch = line[j];
    if (ch === ';' || ch === '{' || ch === '}') return '';
    if (ch === '<') depth++;
    else if (ch === '>') {
      depth--;
      if (depth === 0) {
        const raw = line.slice(i, j + 1).replace(/\s+/g, ' ').replace(/<\s+/g, '<').replace(/\s+>/g, '>');
        return raw.length <= 60 ? raw : '';
      }
    }
  }
  return '';
}

function extractCpp(text) {
  const { src, pairs, lineStarts, codeLines } = scanBraces(text);
  const lines = src.split('\n');
  const symbols = [];
  const nsScope = [];
  const typeScope = [];
  let funcEnd = 0;

  const nsRe = /^\s*(?:inline\s+)?namespace\s+([A-Za-z_][\w:]*)/;
  const typeRe =
    /^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct|enum(?:\s+class|\s+struct)?|union)\s+(?:(?:[A-Z][A-Z0-9_]*|__declspec\s*\([^)]*\)|\[\[[^\]]*\]\])\s+)*?([A-Za-z_]\w*)\b(?=\s*(?:<|:|\{|final\b|[A-Z0-9_]*FINAL\b|$))/;
  const funcRe =
    /^\s*(?:(?:template\s*<[^>]*>|inline|static|virtual|explicit|constexpr|consteval|friend|extern\s*(?:"[^"]*")?|__forceinline)\s+)*(?:[\w:*&<>~,\s]+?\s+)?((?:[A-Za-z_]\w*(?:<[^;{}()<>]{1,40}>)?::)*~?[A-Za-z_]\w*|operator\s*[^\s(]+)\s*\(/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const nsPrefix = activeScope(nsScope, lineNo);
    const typePrefix = activeScope(typeScope, lineNo);
    const codeLine = codeLines[idx];
    const s = codeLine.trim();
    if (!s || s.startsWith('#') ||
        s.startsWith('return ') || s.startsWith('using ') || s.startsWith('typedef ')) {
      continue;
    }
    if (lineNo <= funcEnd) continue;

    const nm = codeLine.match(nsRe);
    if (nm && !codeLine.split('{')[0].includes('=')) {
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 3);
      if (endLine && endLine > lineNo) {
        for (const part of nm[1].split('::')) {
          if (part && part !== 'inline') nsScope.push({ end: endLine, name: part });
        }
      }
      continue;
    }

    const tm = codeLine.match(typeRe);
    if (tm && !s.endsWith(';')) {
      const kindMatch = s.match(/\b(class|struct|enum|union)\b/);
      const kind = kindMatch ? kindMatch[1] : 'struct';
      const baseName = tm[1];
      const angleSuffix = (kind === 'class' || kind === 'struct')
        ? extractBalancedAngles(codeLine, tm.index + tm[0].length)
        : '';
      const name = angleSuffix ? `${baseName}${angleSuffix}` : baseName;
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4);
      if (endLine) {
        const qualname = [...nsPrefix, ...typePrefix, name].join('::');
        symbols.push({ kind, name, qualname, line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
        if ((kind === 'class' || kind === 'struct') && endLine > lineNo) {
          typeScope.push({ end: endLine, name });
        }
        continue;
      }
    }

    if (s.includes('(') && !s.startsWith('.') && !s.startsWith('->') && !s.startsWith(':')) {
      const fm = codeLine.match(funcRe);
      if (fm) {
        const rawName = fm[1].replace(/\s+/g, '');
        const short = rawName.split('::').pop();
        if (CONTROL_KEYWORDS.has(short) || (rawName === rawName.toUpperCase() && /[A-Z]/.test(rawName))) {
          continue;
        }
        const braceEnd = findBraceEndLine(src, pairs, lineStarts, lineNo, 6);
        const isProto = braceEnd === null && (s.includes(';') || (idx + 1 < codeLines.length && codeLines[idx + 1].includes(';')));
        if (braceEnd === null && !(isProto && typePrefix.length)) continue;

        let qualname;
        if (rawName.includes('::')) {
          qualname = nsPrefix.length && !rawName.startsWith(`${nsPrefix[0]}::`)
            ? [...nsPrefix, rawName].join('::')
            : rawName;
        } else {
          qualname = [...nsPrefix, ...typePrefix, rawName].join('::');
        }
        const kind = typePrefix.length || rawName.includes('::') ? 'method' : 'func';
        const endLine = braceEnd || lineNo;
        symbols.push({ kind, name: short, qualname, line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
        if (braceEnd && braceEnd > lineNo) funcEnd = braceEnd;
      }
    }
  }
  return symbols;
}

function extractJvmCs(text) {
  const { src, pairs, lineStarts, codeLines } = scanBraces(text);
  const lines = src.split('\n');
  const symbols = [];
  const scope = [];
  const typeRe =
    /^\s*(?:(?:public|private|protected|internal|abstract|final|sealed|static|partial|data|open)\s+)*(class|interface|struct|enum|record)\s+([A-Za-z_]\w*)\b/;
  const methodRe =
    /^\s*(?:(?:public|private|protected|internal|static|final|virtual|override|abstract|async|synchronized|suspend|fun)\s+)+(?:[\w<>?\[\],.\s]+\s+)?([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const prefix = activeScope(scope, lineNo);
    const codeLine = codeLines[idx];
    const s = codeLine.trim();
    if (!s || s.startsWith('@') || s.startsWith('[')) continue;

    const tm = codeLine.match(typeRe);
    if (tm) {
      const [, kind, name] = tm;
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 4) || lineNo;
      symbols.push({ kind, name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
      if (endLine > lineNo) scope.push({ end: endLine, name });
      continue;
    }
    const mm = codeLine.match(methodRe);
    if (mm && !CONTROL_KEYWORDS.has(mm[1])) {
      const name = mm[1];
      const endLine = findBraceEndLine(src, pairs, lineStarts, lineNo, 5) || lineNo;
      symbols.push({ kind: prefix.length ? 'method' : 'func', name, qualname: [...prefix, name].join('::'), line: lineNo, end_line: endLine, doc: leadingComment(lines, idx) });
    }
  }
  return symbols;
}

// ---------------------------------------------------------------------------
// Public dispatch & enclosing-symbol lookup
// ---------------------------------------------------------------------------

export function extractSymbols(relPath, text) {
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base).toLowerCase();
  if (base === 'CMakeLists.txt' || ext === '.cmake') return extractCmake(text);
  if (ext === '.py' || ext === '.pyi') return extractPython(text);
  if (MD_EXTS.has(ext)) return extractMarkdown(text);
  if (ext === '.proto') return extractProto(text);
  if (ext === '.go') return extractGo(text);
  if (ext === '.rs') return extractRust(text);
  if (JS_TS_EXTS.has(ext)) return extractJsTs(text);
  if (CPP_EXTS.has(ext)) return extractCpp(text);
  if (JVM_CS_EXTS.has(ext)) return extractJvmCs(text);
  return [];
}

export function enclosingSymbol(symbols, lineNo) {
  let best = null;
  let bestSpan = Infinity;
  for (const sym of symbols) {
    if (sym.line <= lineNo && lineNo <= sym.end_line) {
      const span = sym.end_line - sym.line;
      if (span < bestSpan) {
        best = sym;
        bestSpan = span;
      }
    }
  }
  return best ? best.qualname : null;
}
