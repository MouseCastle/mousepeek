/**
 * Single Tree-sitter AST engine (`web-tree-sitter` + declarative `.scm` queries) for mousepeek.
 *
 * Design:
 *   - Engine & queries cleanly separated: all 11 programming languages use `queries/<lang>.scm`.
 *   - Lazy grammar loading: initializes WASM and loads `<lang>.wasm` + `<lang>.scm` ONLY when
 *     a file of that extension is actually parsed (0 WASM loaded for `find start` or line spans).
 *   - Generic C/C++ declaration attribute-macro masking (1:1 line/col offset preserved) so
 *     real-world macro-annotated headers parse cleanly without repo-specific hardcoding.
 *   - Honest uncertainty: reports AST `ERROR` nodes and macro definitions/invocations so callers
 *     know when to cross-check with lexical `refs`.
 *   - Lightweight built-in fallback only for non-code structured files (Markdown, Protobuf, CMake).
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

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

const EXT_TO_LANG = new Map([
  ['.c', 'c'],
  ['.h', 'cpp'], // Parse .h with C++ grammar so both C structs and C++ classes/namespaces work
  ['.cc', 'cpp'], ['.cpp', 'cpp'], ['.cxx', 'cpp'],
  ['.hpp', 'cpp'], ['.hh', 'cpp'], ['.hxx', 'cpp'], ['.inl', 'cpp'], ['.cu', 'cpp'], ['.cuh', 'cpp'],
  ['.py', 'python'], ['.pyi', 'python'],
  ['.js', 'javascript'], ['.jsx', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'],
  ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'],
  ['.tsx', 'tsx'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.java', 'java'],
  ['.cs', 'c_sharp'],
  ['.kt', 'kotlin'], ['.kts', 'kotlin']
]);

const MD_EXTS = new Set(['.md', '.markdown', '.mdx']);

export function isCodeFile(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  return CODE_EXTENSIONS.has(ext);
}

export function isSupportedFile(relPath) {
  const base = path.posix.basename(relPath);
  if (SPECIAL_FILENAMES.has(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return CODE_EXTENSIONS.has(ext) || TEXT_EXTENSIONS.has(ext);
}

export function langKeyForFile(relPath) {
  const ext = path.posix.extname(relPath || '').toLowerCase();
  return EXT_TO_LANG.get(ext) || null;
}

// ---------------------------------------------------------------------------
// Generic C/C++ declaration attribute-macro masker (1:1 line/char offsets)
// ---------------------------------------------------------------------------

const KEEP_CPP_UPPER = new Set([
  'NULL', 'TRUE', 'FALSE', 'EOF', 'NAN', 'INF',
  'FILE', 'LINE', 'DATE', 'TIME', 'SIZE_MAX', 'INT_MAX', 'UINT_MAX'
]);

function isUpperMacro(tok) {
  return !KEEP_CPP_UPPER.has(tok) && /^[A-Z][A-Z0-9_]{2,}$/.test(tok) && tok.includes('_');
}

export function maskCppMacros(text) {
  const blank = s => ' '.repeat(s.length);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!/[A-Z]{2}_/.test(line)) continue;
    if (/^\s*#/.test(line)) continue;

    // 1. class/struct/union/enum [class] EXPORT_MACRO Name [FINAL_MACRO] [:|{]
    line = line.replace(
      /\b(class|struct|union|enum(?:\s+class)?)\s+([A-Z][A-Z0-9_]{2,}(?:\s+[A-Z][A-Z0-9_]{2,})*)\s+(?=[A-Za-z_])/g,
      (_m, kw, macs) => `${kw} ${macs.split(/(\s+)/).map(p => (isUpperMacro(p) ? blank(p) : p)).join('')} `
    );
    line = line.replace(
      /(\b(?:class|struct|union)\s+[A-Za-z_][A-Za-z0-9_<>:]*\s+)([A-Z][A-Z0-9_]{2,})(?=\s*(?::|\{|$|\/))/g,
      (m, pre, tok) => (isUpperMacro(tok) ? pre + blank(tok) : m)
    );

    // 2. Leading ALL_CAPS_MACRO(s) before member/function declaration
    line = line.replace(
      /^(\s*)((?:[A-Z][A-Z0-9_]{2,}\s+)+)(?=(?:virtual|static|inline|explicit|constexpr|consteval|friend|extern|template|typename|const|volatile|unsigned|signed|void|bool|char|short|int|long|float|double|auto|size_t|[A-Za-z_][A-Za-z0-9_<>:]*\s+[*&]*\s*[A-Za-z_~]))/g,
      (_m, indent, macs) => indent + macs.replace(/[A-Z][A-Z0-9_]{2,}/g, tok => (isUpperMacro(tok) ? blank(tok) : tok))
    );

    // 3. Standalone attribute macro on its own line (e.g. MY_EXPORT / Q_OBJECT)
    line = line.replace(
      /^(\s*)([A-Z][A-Z0-9_]{2,})(\s*)$/,
      (m, a, tok, c) => (isUpperMacro(tok) ? a + blank(tok) + c : m)
    );

    // 4. Trailing qualifier macro after `)` / `const` / `noexcept` (e.g. `) const MY_OVERRIDE;`)
    line = line.replace(
      /(\)(?:\s*(?:const|volatile|noexcept|&|&&))*\s+)([A-Z][A-Z0-9_]{2,}(?:\s+[A-Z][A-Z0-9_]{2,})*)(?=\s*(?:;|{|\=|:|$|\/))/g,
      (_m, pre, macs) => pre + macs.replace(/[A-Z][A-Z0-9_]{2,}/g, tok => (isUpperMacro(tok) ? blank(tok) : tok))
    );

    // 5. Parameter annotation macros: `(MY_OUT int& x, MY_IN_OUT Buf& b)`
    line = line.replace(
      /([(,]\s*)([A-Z][A-Z0-9_]{2,})(\s+)(?=(?:const\s+|volatile\s+|struct\s+|enum\s+)?[A-Za-z_][A-Za-z0-9_:<>]*[\s*&]+[A-Za-z_])/g,
      (m, pre, tok, sp) => (isUpperMacro(tok) ? pre + blank(tok) + sp : m)
    );

    // 6. Calling-convention/export macro between return type and function name: `void MY_CDECL foo(`
    line = line.replace(
      /(\b(?:void|int|bool|char|float|double|size_t|[A-Za-z_][A-Za-z0-9_:<>]*)[*&\s]+)([A-Z][A-Z0-9_]{2,})(\s+[A-Za-z_~][A-Za-z0-9_:]*\s*\()/g,
      (m, pre, tok, post) => (isUpperMacro(tok) ? pre + blank(tok) + post : m)
    );

    // 7. Leading attribute-macro with parenthesized arg: `MY_WRAP_AS(alias) int foo(`
    line = line.replace(
      /^(\s*)([A-Z][A-Z0-9_]{2,}\([^()]*\))(\s+)(?=[A-Za-z_~])/g,
      (m, indent, mac, sp) => (isUpperMacro(mac.split('(')[0]) ? indent + blank(mac) + sp : m)
    );

    lines[i] = line;
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Lazy Tree-sitter runtime & query loader
// ---------------------------------------------------------------------------

let ParserCtor = null;
let parserInst = null;
let wasmOutDir = null;
let queriesDir = null;
const loadedLangs = new Map(); // langKey -> { lang, query }

function resolveQueriesDir() {
  if (queriesDir) return queriesDir;
  const candidates = [
    path.resolve(__dirname, '..', 'queries'),
    path.resolve(__dirname, 'queries')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      queriesDir = dir;
      return dir;
    }
  }
  throw new Error(`mousepeek queries/ directory not found (checked: ${candidates.join(', ')})`);
}

async function ensureRuntime() {
  if (parserInst) return parserInst;
  try {
    ParserCtor = require('web-tree-sitter');
  } catch (err) {
    throw new Error(
      `Failed to load web-tree-sitter. Run \`npm install\` in the mousepeek repository first (${err.message})`
    );
  }
  try {
    const pkgPath = require.resolve('tree-sitter-wasms/package.json');
    wasmOutDir = path.join(path.dirname(pkgPath), 'out');
  } catch (err) {
    throw new Error(
      `Failed to locate tree-sitter-wasms. Run \`npm install\` in the mousepeek repository first (${err.message})`
    );
  }
  await ParserCtor.init();
  parserInst = new ParserCtor();
  return parserInst;
}

export async function ensureLanguage(langKey) {
  if (loadedLangs.has(langKey)) return loadedLangs.get(langKey);
  await ensureRuntime();
  const wasmPath = path.join(wasmOutDir, `tree-sitter-${langKey}.wasm`);
  if (!fs.existsSync(wasmPath)) {
    throw new Error(`Language WASM grammar not found: ${wasmPath}`);
  }
  const scmPath = path.join(resolveQueriesDir(), `${langKey}.scm`);
  if (!fs.existsSync(scmPath)) {
    throw new Error(`Language query file not found: ${scmPath}`);
  }
  const lang = await ParserCtor.Language.load(wasmPath);
  const scm = fs.readFileSync(scmPath, 'utf8');
  const query = lang.query(scm);
  const entry = { lang, query };
  loadedLangs.set(langKey, entry);
  return entry;
}

export function disposeAst() {
  for (const { query } of loadedLangs.values()) {
    try { query.delete(); } catch { /* ignore */ }
  }
  loadedLangs.clear();
  if (parserInst) {
    try { parserInst.delete(); } catch { /* ignore */ }
    parserInst = null;
  }
}

// ---------------------------------------------------------------------------
// AST node extraction helpers
// ---------------------------------------------------------------------------

function extractCppDeclName(node) {
  if (!node) return '';
  const t = node.type;
  if (
    t === 'identifier' ||
    t === 'field_identifier' ||
    t === 'type_identifier' ||
    t === 'destructor_name' ||
    t === 'operator_name'
  ) {
    return node.text;
  }
  if (t === 'qualified_identifier') {
    return node.text.replace(/\s+/g, '');
  }
  const inner = node.childForFieldName('declarator') || node.childForFieldName('name');
  if (inner) return extractCppDeclName(inner);
  for (let i = 0; i < node.namedChildCount; i++) {
    const c = node.namedChild(i);
    if (c.type !== 'parameter_list' && c.type !== 'type_qualifier' && c.type !== 'virtual_specifier') {
      const r = extractCppDeclName(c);
      if (r) return r;
    }
  }
  return '';
}

function extractGoReceiverType(methodNode) {
  const recv = methodNode.childForFieldName('receiver');
  if (!recv) return '';
  const txt = recv.text;
  const m = txt.match(/\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)/);
  return m ? m[1] : '';
}

function enclosingChain(node, langKey) {
  const parts = [];
  let cur = node.parent;
  while (cur) {
    const t = cur.type;
    if (
      t === 'class_specifier' ||
      t === 'struct_specifier' ||
      t === 'union_specifier' ||
      t === 'namespace_definition' ||
      t === 'class_definition' ||
      t === 'class_declaration' ||
      t === 'abstract_class_declaration' ||
      t === 'struct_declaration' ||
      t === 'interface_declaration' ||
      t === 'record_declaration' ||
      t === 'object_declaration'
    ) {
      const nm = cur.childForFieldName('name') ||
        (langKey === 'kotlin' ? cur.namedChildren.find(c => c.type === 'type_identifier') : null);
      if (nm) {
        const txt = nm.text.replace(/<.*>$/, '').replace(/\s+/g, '').trim();
        if (txt) parts.unshift(txt);
      }
    } else if (t === 'impl_item') {
      const ty = cur.childForFieldName('type');
      if (ty) {
        const txt = ty.text.replace(/<.*>$/, '').replace(/\s+/g, '').trim();
        if (txt) parts.unshift(txt);
      }
    } else if (t === 'trait_item') {
      const nm = cur.childForFieldName('name');
      if (nm) parts.unshift(nm.text.trim());
    } else if (langKey === 'python' && t === 'function_definition') {
      const nm = cur.childForFieldName('name');
      if (nm) parts.unshift(nm.text.trim());
    }
    cur = cur.parent;
  }
  return parts;
}

function extractPythonDocstring(node) {
  const body = node.childForFieldName('body');
  if (!body || body.namedChildCount === 0) return '';
  const first = body.namedChild(0);
  if (!first || first.type !== 'expression_statement' || first.namedChildCount === 0) return '';
  const str = first.namedChild(0);
  if (!str || str.type !== 'string') return '';
  const raw = str.text
    .replace(/^[rRuUbBfF]{0,2}(?:"""|'''|"|')/, '')
    .replace(/(?:"""|'''|"|')$/, '')
    .trim();
  const firstLine = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  if (!firstLine) return '';
  return firstLine.length > 90 ? `${firstLine.slice(0, 89)}…` : firstLine;
}

function extractCallName(targetNode) {
  if (!targetNode) return { name: '', raw: '' };
  const raw = targetNode.text.replace(/\s+/g, '');
  const t = targetNode.type;
  if (t === 'identifier' || t === 'field_identifier' || t === 'simple_identifier') {
    return { name: targetNode.text, raw };
  }
  if (t === 'attribute' || t === 'member_expression' || t === 'field_expression' || t === 'selector_expression' || t === 'scoped_identifier' || t === 'qualified_identifier') {
    const field = targetNode.childForFieldName('attribute') ||
      targetNode.childForFieldName('property') ||
      targetNode.childForFieldName('field') ||
      targetNode.childForFieldName('name');
    if (field) return { name: field.text, raw };
  }
  // Fallback: last identifier token in call target
  const m = raw.match(/([A-Za-z_]\w*)(?:<[^<>]*>)?$/);
  return { name: m ? m[1] : '', raw };
}

function normalizeImportText(node, langKey) {
  const txt = node.text.trim().replace(/\s+/g, ' ');
  if (langKey === 'cpp' || langKey === 'c') {
    const m = txt.match(/["<]([^">]+)[">]/);
    return m ? m[1] : txt;
  }
  if (langKey === 'python') {
    const fromM = txt.match(/^from\s+(\S+)\s+import/);
    if (fromM) return fromM[1];
    const impM = txt.match(/^import\s+(.+)$/);
    return impM ? impM[1].split(',')[0].trim().split(/\s+/)[0] : txt;
  }
  if (langKey === 'javascript' || langKey === 'typescript' || langKey === 'tsx') {
    const m = txt.match(/from\s+['"]([^'"]+)['"]/) || txt.match(/^import\s+['"]([^'"]+)['"]/);
    return m ? m[1] : txt;
  }
  if (langKey === 'rust') {
    return txt.replace(/^pub(?:\([^)]*\))?\s+/, '').replace(/^use\s+/, '').replace(/;$/, '').trim();
  }
  if (langKey === 'go') {
    const m = txt.match(/"([^"]+)"/);
    return m ? m[1] : txt;
  }
  return txt.replace(/;$/, '').slice(0, 80);
}

function maskSkipSpans(rawLines, skipSpans) {
  if (!skipSpans.length) return rawLines;
  const chars = rawLines.map(l => l.split(''));
  for (const [sr, sc, er, ec] of skipSpans) {
    for (let r = sr; r <= er && r < chars.length; r++) {
      const row = chars[r];
      const from = r === sr ? Math.max(0, sc) : 0;
      const to = r === er ? Math.min(row.length, ec) : row.length;
      for (let c = from; c < to; c++) row[c] = ' ';
    }
  }
  return chars.map(a => a.join(''));
}

function extractBases(node, langKey) {
  if (!node) return [];
  const cleanType = (raw) => raw
    .replace(/\b(?:public|private|protected|virtual|extends|implements)\b/g, '')
    .replace(/\(.*\)$/s, '')
    .replace(/\s+/g, ' ')
    .trim();

  const out = [];
  const pushClean = (raw) => {
    const t = cleanType(raw);
    if (t && t !== 'object' && !out.includes(t)) out.push(t);
  };

  if (langKey === 'cpp') {
    const bc = node.namedChildren.find(c => c.type === 'base_class_clause');
    if (bc) {
      const inner = bc.text.replace(/^:\s*/, '');
      for (const seg of inner.split(',')) pushClean(seg);
    }
  } else if (langKey === 'python') {
    const sc = node.childForFieldName('superclasses');
    if (sc) {
      for (let i = 0; i < sc.namedChildCount; i++) {
        const ch = sc.namedChild(i);
        if (ch.type !== 'keyword_argument') pushClean(ch.text);
      }
    }
  } else if (langKey === 'typescript' || langKey === 'tsx' || langKey === 'javascript') {
    const heritage = node.namedChildren.find(c => c.type === 'class_heritage');
    if (heritage) {
      for (let i = 0; i < heritage.namedChildCount; i++) {
        const clause = heritage.namedChild(i);
        const stripped = clause.text.replace(/^(?:extends|implements)\s+/, '');
        for (const seg of stripped.split(',')) pushClean(seg);
      }
    }
  } else if (langKey === 'java') {
    const sup = node.childForFieldName('superclass');
    if (sup) pushClean(sup.text);
    const ifaces = node.childForFieldName('interfaces');
    if (ifaces) {
      for (const seg of ifaces.text.replace(/^implements\s+/, '').split(',')) pushClean(seg);
    }
  } else if (langKey === 'c_sharp') {
    const bases = node.childForFieldName('bases');
    if (bases) {
      for (const seg of bases.text.replace(/^:\s*/, '').split(',')) pushClean(seg);
    }
  } else if (langKey === 'kotlin') {
    for (const ch of node.namedChildren) {
      if (ch.type === 'delegation_specifier') pushClean(ch.text);
    }
  } else if (langKey === 'rust' && node.type === 'impl_item') {
    const tr = node.childForFieldName('trait');
    if (tr) pushClean(tr.text);
  }
  return out.slice(0, 4);
}

function mapDefKind(capName, chain, langKey) {
  if (capName === 'def.class') return 'class';
  if (capName === 'def.struct') return 'struct';
  if (capName === 'def.enum') return 'enum';
  if (capName === 'def.interface') return 'interface';
  if (capName === 'def.trait') return 'trait';
  if (capName === 'def.type') return 'type';
  if (capName === 'def.impl') return 'impl';
  if (capName === 'def.method' || capName === 'def.method_decl') return 'method';
  if (capName === 'def.arrow') return 'func';
  if (capName === 'def.func' || capName === 'def.decl_fn') {
    if (langKey === 'python' && chain.length > 0) return 'method';
    if (langKey === 'rust' && chain.length > 0) return 'method';
    if ((langKey === 'cpp' || langKey === 'c') && chain.length > 0) return 'method';
    return 'func';
  }
  return 'func';
}

// ---------------------------------------------------------------------------
// Non-code structured extractors (Markdown, Protobuf, CMake) — 0 WASM
// ---------------------------------------------------------------------------

function extractMarkdown(text) {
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

function extractProtobuf(text) {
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

function extractCMake(text) {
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

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Analyze a single file with the lazy Tree-sitter AST engine (or lightweight text extractor for
 * Markdown/Protobuf/CMake). Always frees native WASM tree handles before returning.
 */
export async function analyzeFile(relPath, text, { includeCodeLines = false } = {}) {
  const base = path.posix.basename(relPath || '');
  const ext = path.posix.extname(base).toLowerCase();
  const emptyUncertainty = { errors: 0, macros: 0, hasError: false };

  if (text === null || text === undefined) {
    return { symbols: [], calls: [], imports: [], uncertainty: emptyUncertainty, codeLines: null };
  }

  if (MD_EXTS.has(ext)) {
    return { symbols: extractMarkdown(text), calls: [], imports: [], uncertainty: emptyUncertainty, codeLines: null };
  }
  if (ext === '.proto') {
    return { symbols: extractProtobuf(text), calls: [], imports: [], uncertainty: emptyUncertainty, codeLines: null };
  }
  if (base === 'CMakeLists.txt' || ext === '.cmake') {
    return { symbols: extractCMake(text), calls: [], imports: [], uncertainty: emptyUncertainty, codeLines: null };
  }

  const langKey = langKeyForFile(relPath);
  if (!langKey) {
    return { symbols: [], calls: [], imports: [], uncertainty: emptyUncertainty, codeLines: null };
  }

  const { lang, query } = await ensureLanguage(langKey);
  const parser = await ensureRuntime();
  parser.setLanguage(lang);

  const srcText = (langKey === 'cpp' || langKey === 'c') ? maskCppMacros(text) : text;
  const tree = parser.parse(srcText);
  try {
    const captures = query.captures(tree.rootNode);
    const symbols = [];
    const seenSym = new Map(); // `${line}:${qual}` -> index in symbols
    const calls = [];
    const imports = [];
    const seenImp = new Set();
    const skipSpans = [];
    let errors = 0;
    let macros = 0;

    for (const cap of captures) {
      const n = cap.node;
      const cname = cap.name;

      if (cname === 'uncertain.error') { errors++; continue; }
      if (cname === 'uncertain.macro_def' || cname === 'uncertain.macro_call') { macros++; continue; }
      if (cname === 'skip.comment' || cname === 'skip.string') {
        if (includeCodeLines) {
          skipSpans.push([n.startPosition.row, n.startPosition.column, n.endPosition.row, n.endPosition.column]);
        }
        continue;
      }
      if (cname === 'call.target') {
        const { name, raw } = extractCallName(n);
        if (name) calls.push({ name, raw, line: n.startPosition.row + 1 });
        continue;
      }
      if (cname === 'import') {
        const norm = normalizeImportText(n, langKey);
        if (norm && !seenImp.has(norm)) {
          seenImp.add(norm);
          imports.push({ text: norm, line: n.startPosition.row + 1 });
        }
        continue;
      }
      if (!cname.startsWith('def.') || cname === 'def.name' || cname === 'def.decl' || cname === 'def.impl_trait') continue;

      let rawName = '';
      if (cname === 'def.func' || cname === 'def.method_decl' || cname === 'def.decl_fn') {
        if (langKey === 'cpp' || langKey === 'c') {
          rawName = extractCppDeclName(n.childForFieldName('declarator'));
        } else if (langKey === 'kotlin') {
          const id = n.namedChildren.find(c => c.type === 'simple_identifier');
          rawName = id ? id.text : '';
        } else {
          rawName = n.childForFieldName('name')?.text || '';
        }
      } else if (cname === 'def.arrow') {
        const vd = n.namedChild(0);
        rawName = vd?.childForFieldName('name')?.text || '';
      } else if (cname === 'def.impl') {
        rawName = n.childForFieldName('type')?.text?.replace(/<.*>$/, '').replace(/\s+/g, '') || '';
      } else if (langKey === 'kotlin' && (cname === 'def.class')) {
        const id = n.namedChildren.find(c => c.type === 'type_identifier');
        rawName = id ? id.text : '';
      } else {
        rawName = n.childForFieldName('name')?.text?.replace(/\s+/g, '') || '';
      }
      if (!rawName) continue;

      const chain = enclosingChain(n, langKey);
      if (langKey === 'go' && cname === 'def.method') {
        const recv = extractGoReceiverType(n);
        if (recv) chain.push(recv);
      }

      let qualname;
      if (rawName.includes('::')) {
        qualname = chain.length && !rawName.startsWith(`${chain[0]}::`)
          ? [...chain, rawName].join('::')
          : rawName;
      } else {
        qualname = chain.length ? [...chain, rawName].join('::') : rawName;
      }
      const shortName = rawName.split('::').pop();
      const kind = mapDefKind(cname, chain, langKey);
      const line = n.startPosition.row + 1;
      const end_line = Math.max(line, n.endPosition.row + 1);
      const doc = langKey === 'python' ? extractPythonDocstring(n) : '';
      const bases = (kind === 'class' || kind === 'struct' || kind === 'interface' || kind === 'impl')
        ? extractBases(n, langKey)
        : [];

      const key = `${line}:${kind}:${qualname}`;
      if (!seenSym.has(key)) {
        seenSym.set(key, symbols.length);
        const symObj = { kind, name: shortName, qualname, line, end_line, doc };
        if (bases.length) symObj.bases = bases;
        symbols.push(symObj);
      }
    }

    symbols.sort((a, b) => a.line - b.line || (b.end_line - b.line) - (a.end_line - a.line));
    const codeLines = includeCodeLines ? maskSkipSpans(text.split(/\r?\n/), skipSpans) : null;

    return {
      symbols,
      calls,
      imports,
      uncertainty: { errors, macros, hasError: Boolean(tree.rootNode.hasError) },
      codeLines
    };
  } finally {
    tree.delete();
  }
}

export async function extractSymbols(relPath, text) {
  const res = await analyzeFile(relPath, text);
  return res.symbols;
}

export function enclosingSymbol(symbols, lineNo) {
  let best = null;
  let bestSpan = Infinity;
  for (const s of symbols) {
    if (s.line <= lineNo && lineNo <= s.end_line) {
      const span = s.end_line - s.line;
      if (span <= bestSpan) {
        bestSpan = span;
        best = s.qualname;
      }
    }
  }
  return best;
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
