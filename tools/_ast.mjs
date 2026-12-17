/**
 * Public facade + lazy Tree-sitter (WASM) AST runtime for mousepeek.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import {
  CODE_EXTENSIONS,
  MD_EXTS,
  SPECIAL_FILENAMES,
  TEXT_EXTENSIONS,
  isCodeFile,
  isSupportedFile,
  langKeyForFile,
  resolveQueriesDir
} from './lib/constants.mjs';
import {
  enclosingChain,
  extractBases,
  extractCallName,
  extractCppDeclName,
  extractGoReceiverType,
  extractPythonDocstring,
  mapDefKind,
  maskCppMacros,
  maskSkipSpans,
  normalizeImportText
} from './lib/ast-helpers.mjs';
import {
  extractCMake,
  extractMarkdown,
  extractProtobuf,
  findMarkdownSection
} from './lib/ast-text-extractors.mjs';

const require = createRequire(import.meta.url);

export {
  CODE_EXTENSIONS,
  TEXT_EXTENSIONS,
  SPECIAL_FILENAMES,
  isCodeFile,
  isSupportedFile,
  langKeyForFile,
  maskCppMacros,
  findMarkdownSection
};

let ParserCtor = null;
let parserInst = null;
let wasmOutDir = null;
const loadedLangs = new Map(); // langKey -> { lang, query }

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

export async function analyzeFile(relPath, text, { includeCodeLines = false } = {}) {
  const base = path.posix.basename(relPath || '');
  const ext = path.posix.extname(base).toLowerCase();
  const emptyUncertainty = { errors: 0, macros: 0, hasError: false };

  if (text === null || text === undefined) {
    return { symbols: [], calls: [], imports: [], uncertainty: emptyUncertainty, skipSpans: [], codeLines: null };
  }
  if (MD_EXTS.has(ext)) {
    return { symbols: extractMarkdown(text), calls: [], imports: [], uncertainty: emptyUncertainty, skipSpans: [], codeLines: null };
  }
  if (ext === '.proto') {
    return { symbols: extractProtobuf(text), calls: [], imports: [], uncertainty: emptyUncertainty, skipSpans: [], codeLines: null };
  }
  if (base === 'CMakeLists.txt' || ext === '.cmake') {
    return { symbols: extractCMake(text), calls: [], imports: [], uncertainty: emptyUncertainty, skipSpans: [], codeLines: null };
  }

  const langKey = langKeyForFile(relPath);
  if (!langKey) {
    return { symbols: [], calls: [], imports: [], uncertainty: emptyUncertainty, skipSpans: [], codeLines: null };
  }

  const { lang, query } = await ensureLanguage(langKey);
  const parser = await ensureRuntime();
  parser.setLanguage(lang);

  const srcText = (langKey === 'cpp' || langKey === 'c') ? maskCppMacros(text) : text;
  const tree = parser.parse(srcText);
  try {
    const captures = query.captures(tree.rootNode);
    const symbols = [];
    const seenSym = new Map();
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
        skipSpans.push(n.startPosition.row, n.startPosition.column, n.endPosition.row, n.endPosition.column);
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
      } else if (langKey === 'kotlin' && cname === 'def.class') {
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
    const isCppLang = langKey === 'cpp' || langKey === 'c';
    const hasTokenPaste = isCppLang && /^\s*#\s*define\b[^\n]*[A-Za-z0-9_]\s*##\s*[A-Za-z0-9_]/m.test(text);
    const hasXMacro = isCppLang && /^\s*#\s*include\s*["<][^">]+\.(?:inc|def)[">]/m.test(text);

    return {
      symbols,
      calls,
      imports,
      uncertainty: {
        errors,
        macros,
        hasError: Boolean(tree.rootNode.hasError),
        ...(hasTokenPaste ? { hasTokenPaste: true } : {}),
        ...(hasXMacro ? { hasXMacro: true } : {})
      },
      skipSpans,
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
