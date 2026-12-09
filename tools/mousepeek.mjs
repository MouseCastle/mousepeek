#!/usr/bin/env node
/**
 * mousepeek — Bounded 3-step code navigation & symbol-diff CLI
 * powered by a single lazy-loaded Tree-sitter AST engine (`web-tree-sitter` + `queries/*.scm`).
 *
 * Commands:
 *   mousepeek find start [--root DIR] [--base|--wide] [--session ID] [WORD...]
 *   mousepeek find skeleton [--root DIR] [--session ID] [--no-inline] FILE...
 *   mousepeek find body [--root DIR] [--session ID] TARGET...
 *   mousepeek find limits [--root DIR] [--session ID]
 *   mousepeek peek [--root DIR] [--callers N|--no-callers] [--callees N|--no-callees] [--body-lines N] TARGET...
 *   mousepeek refs [--root DIR] [--path|-p DIR|FILE] [--exclude|-x SUBSTR] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [--limit N] [--substring] [-i|--ignore-case] WORD...
 *   mousepeek changed [--root DIR] [--base-ref REF]
 *
 * Design:
 *   - Targeted 2-stage AST: fast lexical prefilter (`git grep -l` / JS fallback) -> lazy Tree-sitter AST
 *     parse ONLY on matched candidate files (never indexes the whole repository in WASM).
 *   - Zero pollution of target repositories (session state & incremental per-file cache live in OS temp dir).
 *   - Honest uncertainty: surfaces AST `ERROR` and macro counts with `refs` cross-check hints.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  analyzeFile,
  disposeAst,
  enclosingSymbol,
  findMarkdownSection,
  isCodeFile,
  isSupportedFile
} from './_ast.mjs';

const MODES = {
  base: { skeleton: 10, body: 15, skeletonRounds: 2, bodyRounds: 3 },
  wide: { skeleton: 20, body: 30, skeletonRounds: 4, bodyRounds: 5 }
};
const LISTED_DOCS = 30;
const BODY_LINES = 160;
const INLINE_SHORT_LINES = 80;
const TREE_CHAR_BUDGET = 4800;
const MAX_PEEK_TARGETS = 15;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const CACHE_SCHEMA_VERSION = (() => {
  const h = crypto.createHash('sha1').update('v6');
  try {
    const toolsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    const astPath = path.join(toolsDir, '_ast.mjs');
    if (fs.existsSync(astPath)) h.update(fs.readFileSync(astPath));
    for (const qDir of [path.resolve(toolsDir, '..', 'queries'), path.join(toolsDir, 'queries')]) {
      if (!fs.existsSync(qDir)) continue;
      for (const f of fs.readdirSync(qDir).filter(x => x.endsWith('.scm')).sort()) {
        h.update(f);
        h.update(fs.readFileSync(path.join(qDir, f)));
      }
      break;
    }
  } catch { /* fallback to base version */ }
  return `6-${h.digest('hex').slice(0, 10)}`;
})();
const OUTPUT_MAX_CHARS = 8500;
const MAX_TARGETED_DEF_FILES = 90;
const MAX_CALLER_AST_FILES = 60;

const GENERATED_FILE_RE = /(?:^|\/)(?:.*\.(?:pb|generated|gen|g|min)\.[^/]+|.*(?:_generated|_pb2)\.[^/]+)$/i;

const DEFAULT_EXCLUDE_DIRS = new Set([
  '.git', '.hg', '.svn', '.vs', '.idea', '.vscode', '.mousepeek',
  'node_modules', 'bower_components', 'dist', 'build', 'out', 'target',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.venv', 'venv',
  'coverage', 'x64', 'Win32', 'Debug', 'Release', 'ipch'
]);

// Excluded only at repository root so test/external/ or src/vendor/ are never hidden
const TOP_LEVEL_EXCLUDE_DIRS = new Set([
  'vendor', 'third_party', 'ThirdParty', 'external'
]);

const CLASS_OUTLINE_THRESHOLD = 60;
const CLASS_OUTLINE_HEAD_LINES = 24;
const CLASS_OUTLINE_MAX_MEMBERS = 30;
const PEEK_MAX_CHARS = OUTPUT_MAX_CHARS;

const DEFAULT_TEST_GLOBS = [
  'tests/**', 'test/**', '**/tests/**', '**/test/**', '**/__tests__/**',
  '**/*_test.*', '**/test_*.*', '**/*.test.*', '**/*.spec.*'
];

const CALL_IGNORE = new Set([
  'if', 'else', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'alignof',
  'decltype', 'typeof', 'new', 'delete', 'throw', 'super', 'this', 'self', 'cls',
  'assert', 'static_assert', 'print', 'len', 'str', 'int', 'float', 'bool', 'list',
  'dict', 'set', 'tuple', 'range', 'enumerate', 'zip', 'map', 'filter', 'min', 'max',
  'sum', 'any', 'all', 'isinstance', 'hasattr', 'getattr', 'setattr', 'open', 'type',
  'require', 'import', 'console', 'log', 'error', 'warn', 'push', 'pop', 'join',
  'split', 'slice', 'trim', 'match', 'replace', 'test', 'get', 'has', 'add', 'size',
  'empty', 'begin', 'end', 'find', 'insert', 'erase', 'clear', 'resize', 'reserve',
  'move', 'forward', 'make_shared', 'make_unique', 'static_cast', 'reinterpret_cast',
  'const_cast', 'dynamic_cast', 'std'
]);

// ---------------------------------------------------------------------------
// Configuration & file discovery (Zero-config + optional .mousepeek.toml)
// ---------------------------------------------------------------------------

function parseSimpleToml(text) {
  const data = {};
  let section = '';
  let bufKey = null;
  let bufLines = [];

  const commitList = (sec, key, raw) => {
    const items = [];
    const re = /"([^"]*)"|'([^']*)'/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      items.push(m[1] ?? m[2]);
    }
    data[sec] ||= {};
    data[sec][key] = items;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (bufKey !== null) {
      bufLines.push(line);
      if (line.includes(']')) {
        commitList(section, bufKey, bufLines.join(' '));
        bufKey = null;
        bufLines = [];
      }
      continue;
    }
    const secM = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (secM) {
      section = secM[1];
      data[section] ||= {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq !== -1) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (v.startsWith('[')) {
        if (v.includes(']')) commitList(section, k, v);
        else {
          bufKey = k;
          bufLines = [v];
        }
      } else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        data[section] ||= {};
        data[section][k] = v.slice(1, -1);
      }
    }
  }
  return data;
}

function loadConfig(root) {
  const cfgPath = path.join(root, '.mousepeek.toml');
  const cfg = fs.existsSync(cfgPath) ? parseSimpleToml(fs.readFileSync(cfgPath, 'utf8')) : {};
  cfg.find ||= {};
  cfg.find.mode ||= 'base';
  cfg.classify ||= {};
  cfg.classify.exclude ||= [];
  cfg.classify.test ||= [...DEFAULT_TEST_GLOBS];
  return cfg;
}

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__GLOBSTAR_SLASH__/g, '(?:.+/)?')
    .replace(/__GLOBSTAR__/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchGlobs(rel, globs) {
  const norm = rel.replace(/\\/g, '/');
  return globs.some(g => globToRegex(g).test(norm));
}

function gitFiles(root) {
  const res = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort();
}

function isExcludedPath(rel) {
  const dirs = rel.split('/').slice(0, -1);
  if (!dirs.length) return false;
  if (TOP_LEVEL_EXCLUDE_DIRS.has(dirs[0])) return true;
  return dirs.some(p => DEFAULT_EXCLUDE_DIRS.has(p));
}

function collectFiles(root, cfg) {
  const excludeGlobs = cfg.classify.exclude;
  const fromGit = gitFiles(root);
  const result = [];

  if (fromGit !== null) {
    for (const rawRel of fromGit) {
      const rel = rawRel.replace(/\\/g, '/');
      if (isExcludedPath(rel)) continue;
      if (!isSupportedFile(rel)) continue;
      if (matchGlobs(rel, excludeGlobs)) continue;
      try {
        const st = fs.statSync(path.join(root, rel));
        if (st.isFile() && st.size <= MAX_FILE_BYTES) result.push(rel);
      } catch {
        // ignore vanished file
      }
    }
    return result;
  }

  function walk(dir, depth = 0) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          DEFAULT_EXCLUDE_DIRS.has(entry.name) ||
          entry.name.startsWith('.') ||
          (depth === 0 && TOP_LEVEL_EXCLUDE_DIRS.has(entry.name))
        ) continue;
        walk(full, depth + 1);
      } else {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (!isSupportedFile(rel)) continue;
        if (matchGlobs(rel, excludeGlobs)) continue;
        try {
          const st = fs.statSync(full);
          if (st.size <= MAX_FILE_BYTES) result.push(rel);
        } catch {
          // ignore
        }
      }
    }
  }
  walk(root, 0);
  return result;
}

const textMemo = new Map();
function readText(root, rel) {
  const full = path.join(root, rel);
  if (textMemo.has(full)) return textMemo.get(full);
  try {
    const buf = fs.readFileSync(full);
    const checkLen = Math.min(buf.length, 8192);
    for (let i = 0; i < checkLen; i++) {
      if (buf[i] === 0) {
        textMemo.set(full, null);
        return null;
      }
    }
    const str = buf.toString('utf8');
    textMemo.set(full, str);
    return str;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Fast Stage-1 lexical prefilter (`git grep -l -I --untracked`, fallback JS)
// ---------------------------------------------------------------------------

function gitGrepMatchingFiles(root, words, { wordBoundary = true, ignoreCase = false, andMode = false, paths = [] } = {}) {
  if (!words.length) return null;
  const runSingle = (w) => {
    const args = ['grep', '-l', '-I', '--untracked', '-F'];
    if (wordBoundary && /^\w+$/.test(w)) args.push('-w');
    if (ignoreCase) args.push('-i');
    args.push('--', w);
    if (paths.length) args.push(...paths);
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    // exit 0 = matches found, exit 1 = valid git repo with 0 matches, exit 128+ = not a git repo / error
    if (res.error || (res.status !== 0 && res.status !== 1)) return null;
    const set = new Set();
    for (const ln of (res.stdout || '').split(/\r?\n/)) {
      if (ln) set.add(ln.replace(/\\/g, '/'));
    }
    return set;
  };

  if (andMode && words.length > 1) {
    let acc = null;
    for (const w of words) {
      const cur = runSingle(w);
      if (cur === null) return null;
      if (acc === null) acc = cur;
      else {
        for (const f of [...acc]) {
          if (!cur.has(f)) acc.delete(f);
        }
      }
      if (acc.size === 0) return acc;
    }
    return acc;
  }

  // OR mode: single `git grep` call with multiple `-e` patterns
  const args = ['grep', '-l', '-I', '--untracked', '-F'];
  if (wordBoundary && words.every(w => /^\w+$/.test(w))) args.push('-w');
  if (ignoreCase) args.push('-i');
  for (const w of words) args.push('-e', w);
  if (paths.length) args.push('--', ...paths);
  const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (res.error || (res.status !== 0 && res.status !== 1)) return null;
  const out = new Set();
  for (const ln of (res.stdout || '').split(/\r?\n/)) {
    if (ln) out.add(ln.replace(/\\/g, '/'));
  }
  return out;
}

function prefilterFiles(root, allowedFiles, words, opts = {}) {
  const fromGit = gitGrepMatchingFiles(root, words, opts);
  if (fromGit !== null) {
    return allowedFiles.filter(rel => fromGit.has(rel));
  }
  // Non-git fallback: fast JS substring/word scan
  const flags = opts.ignoreCase ? 'i' : '';
  const regexes = words.map(w => {
    const esc = escapeRegExp(w);
    if (opts.wordBoundary && /^\w+$/.test(w)) return new RegExp(`\\b${esc}\\b`, flags);
    return new RegExp(esc, flags);
  });
  return allowedFiles.filter(rel => {
    const txt = readText(root, rel);
    if (txt === null) return false;
    return opts.andMode ? regexes.every(r => r.test(txt)) : regexes.some(r => r.test(txt));
  });
}

// ---------------------------------------------------------------------------
// Out-of-tree state & lazy per-file incremental AST cache (OS temp dir)
// ---------------------------------------------------------------------------

function repoStateDir(root) {
  const base = process.env.MOUSEPEEK_STATE_DIR || path.join(os.tmpdir(), 'mousepeek');
  const key = crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(base, key);
}

function stateFile(root, session = 'default') {
  const safe = String(session || 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40) || 'default';
  return path.join(repoStateDir(root), safe === 'default' ? 'steps.json' : `steps-${safe}.json`);
}

function symCacheFile(root) {
  return path.join(repoStateDir(root), 'ast-cache.json');
}

function loadState(root, session = 'default') {
  try {
    return JSON.parse(fs.readFileSync(stateFile(root, session), 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomicJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function saveState(root, state, session = 'default') {
  writeAtomicJson(stateFile(root, session), JSON.stringify(state, null, 2) + '\n');
}

class LazyAstCache {
  constructor(root) {
    this.root = root;
    this.cachePath = symCacheFile(root);
    this.disk = { version: CACHE_SCHEMA_VERSION, files: {} };
    this.mem = new Map(); // rel -> full analyzeFile result (including codeLines when computed)
    this.dirty = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (parsed && parsed.version === CACHE_SCHEMA_VERSION && parsed.files) {
        this.disk = parsed;
      }
    } catch {
      // start fresh
    }
  }

  _fileSig(rel) {
    try {
      const st = fs.statSync(path.join(this.root, rel));
      return `${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch {
      return null;
    }
  }

  /**
   * Return cached or freshly parsed AST analysis for a SINGLE file.
   * Disk cache stores { sig, symbols, calls, imports, uncertainty } (compact, no raw source).
   * When `includeCodeLines` is true, AST runs live if codeLines aren't already in process memory.
   */
  async get(rel, { includeCodeLines = false } = {}) {
    const cachedMem = this.mem.get(rel);
    if (cachedMem && (!includeCodeLines || cachedMem.codeLines !== null || !isCodeFile(rel))) {
      return cachedMem;
    }

    const sig = this._fileSig(rel);
    const prev = sig ? this.disk.files[rel] : null;
    if (!includeCodeLines && prev && prev.sig === sig && Array.isArray(prev.symbols)) {
      const entry = {
        symbols: prev.symbols,
        calls: prev.calls || [],
        imports: prev.imports || [],
        uncertainty: prev.uncertainty || { errors: 0, macros: 0, hasError: false },
        codeLines: null
      };
      this.mem.set(rel, entry);
      return entry;
    }

    const text = readText(this.root, rel);
    const res = await analyzeFile(rel, text, { includeCodeLines });
    this.mem.set(rel, res);
    if (sig && isCodeFile(rel)) {
      this.disk.files[rel] = {
        sig,
        symbols: res.symbols,
        calls: res.calls,
        imports: res.imports,
        uncertainty: res.uncertainty
      };
      this.dirty = true;
    }
    return res;
  }

  flush() {
    if (!this.dirty) return;
    try {
      // Lock-free merge-on-flush: blend with any entries written concurrently by peer agents
      let mergedFiles = {};
      try {
        const latest = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
        if (latest && latest.version === CACHE_SCHEMA_VERSION && latest.files) {
          mergedFiles = { ...latest.files };
        }
      } catch {
        // first write or transient concurrent replace
      }
      Object.assign(mergedFiles, this.disk.files);
      writeAtomicJson(this.cachePath, JSON.stringify({ version: CACHE_SCHEMA_VERSION, files: mergedFiles }));
      this.dirty = false;
    } catch {
      // best-effort persistence
    }
  }
}

function consumeStep(root, step, items, session = 'default') {
  const state = loadState(root, session);
  if (!state) return 'Start a search first with `mousepeek find start <word>...`.';
  const mode = state.mode;
  const limit = MODES[mode];
  const maxRounds = step === 'skeleton' ? limit.skeletonRounds : limit.bodyRounds;
  if (!items.length) return `No targets passed to ${step}.`;
  if (items.length > limit[step]) {
    return `${step} accepts at most ${limit[step]} items per call (${mode} mode), got ${items.length}. Narrow candidates and retry.`;
  }
  if (state[step] >= maxRounds) {
    return `${step} limit reached: max ${maxRounds} rounds (${mode} mode, already used ${state[step]}). Finalize your scope plan from what you have read.`;
  }
  state[step] += 1;
  saveState(root, state, session);
  return null;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function die(msg, code = 2) {
  console.error(msg);
  disposeAst();
  process.exit(code);
}

function formatUncertaintyLine(uncertainty, hintTarget = '') {
  if (!uncertainty) return '';
  const parts = [];
  if (uncertainty.errors > 0 || uncertainty.hasError) {
    parts.push(`AST ERROR ${Math.max(1, uncertainty.errors)}`);
  }
  if (uncertainty.macros > 0) {
    parts.push(`macros ${uncertainty.macros}`);
  }
  if (!parts.length) return '';
  const hint = hintTarget ? ` -> cross-check with \`refs ${hintTarget}\`` : ' -> cross-check with `refs`';
  return `# uncertainty: ${parts.join(' / ')} detected${hint}`;
}

// ---------------------------------------------------------------------------
// find start (0 WASM loaded; pure fs + lexical scan + adaptive tree)
// ---------------------------------------------------------------------------

function renderStandardTree(byDir, testGlobs) {
  const lines = [];
  for (const d of [...byDir.keys()].sort()) {
    const rels = byDir.get(d);
    const onlyTest = rels.every(r => matchGlobs(r, testGlobs));
    const manyDocs = rels.length > LISTED_DOCS && rels.every(r => !isCodeFile(r));
    if (onlyTest || manyDocs) {
      const tag = onlyTest ? 'test' : 'docs';
      lines.push(`${d}/  (${rels.length} ${tag})`);
    } else {
      lines.push(`${d}/  ${rels.map(r => path.posix.basename(r)).join(' ')}`);
    }
  }
  return lines.join('\n');
}

function renderAdaptiveTree(byDir, testGlobs, matchedDirs) {
  const buckets = new Map();
  for (const [d, rels] of byDir.entries()) {
    const parts = d === '.' ? ['.'] : d.split('/');
    const key = parts.slice(0, 2).join('/');
    if (!buckets.has(key)) buckets.set(key, { files: 0, dirs: 0, allTest: true });
    const b = buckets.get(key);
    b.files += rels.length;
    b.dirs += 1;
    if (!rels.every(r => matchGlobs(r, testGlobs))) b.allTest = false;
  }

  const lines = [];
  for (const key of [...buckets.keys()].sort()) {
    const b = buckets.get(key);
    const tag = b.allTest ? ' test' : '';
    const dirNote = b.dirs > 1 ? `, ${b.dirs} dirs` : '';
    lines.push(`${key}/  (${b.files} files${dirNote}${tag})`);
  }

  if (matchedDirs.size) {
    lines.push('\n## Matched directories (top 12 expanded)\n');
    for (const d of [...matchedDirs].sort().slice(0, 12)) {
      const rels = byDir.get(d) || [];
      if (!rels.length) continue;
      const shown = rels.slice(0, 25).map(r => path.posix.basename(r)).join(' ');
      const extra = rels.length > 25 ? ` (+${rels.length - 25})` : '';
      lines.push(`${d}/  ${shown}${extra}`);
    }
  }
  return lines.join('\n');
}

function cmdFindStart(root, cfg, words, modeOverride, session = 'default') {
  const mode = modeOverride || cfg.find.mode;
  if (!MODES[mode]) die(`[find] mode must be one of ${Object.keys(MODES).join(', ')}; got: ${mode}`);

  saveState(root, { mode, skeleton: 0, body: 0 }, session);
  const limit = MODES[mode];
  console.log(`# mousepeek find start | ${mode} mode (skeleton ${limit.skeleton}/${limit.skeletonRounds} rounds, body ${limit.body}/${limit.bodyRounds} rounds)\n`);

  const every = collectFiles(root, cfg);
  const testGlobs = cfg.classify.test;
  const byDir = new Map();
  for (const rel of every) {
    const d = path.posix.dirname(rel);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(rel);
  }

  const hits = words.map(() => new Map());
  const matchedDirs = new Set();
  if (words.length) {
    const patterns = words.map(w => new RegExp(escapeRegExp(w), 'i'));
    for (const rel of every) {
      const text = readText(root, rel);
      if (text === null) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < patterns.length; i++) {
        let count = 0;
        for (const ln of lines) {
          if (patterns[i].test(ln)) count++;
        }
        if (count > 0) hits[i].set(rel, count);
      }
    }
    for (const counter of hits) {
      const prodTop = [...counter.entries()]
        .filter(([rel]) => !matchGlobs(rel, testGlobs))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 10);
      for (const [rel] of prodTop) {
        matchedDirs.add(path.posix.dirname(rel));
      }
    }
  }

  const standardTree = renderStandardTree(byDir, testGlobs);
  if (standardTree.length <= TREE_CHAR_BUDGET) {
    console.log(`## Repository structure (${every.length} files, ${byDir.size} dirs)\n`);
    console.log(standardTree);
  } else {
    console.log(`## Repository structure — auto-compressed (${every.length} files, ${byDir.size} dirs, depth-2 summary over ${TREE_CHAR_BUDGET}-char budget)\n`);
    console.log(renderAdaptiveTree(byDir, testGlobs, matchedDirs));
  }

  if (!words.length) return;

  const PRODUCT_HITS = 15;
  const TEST_HITS = 5;
  console.log(`\n## Candidate files by keyword (top ${PRODUCT_HITS} product + top ${TEST_HITS} test, counts = matching lines)\n`);
  for (let i = 0; i < words.length; i++) {
    const entries = [...hits[i].entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const prod = entries.filter(([f]) => !matchGlobs(f, testGlobs));
    const tests = entries.filter(([f]) => matchGlobs(f, testGlobs));
    const topProd = prod.slice(0, PRODUCT_HITS);
    const topTest = tests.slice(0, TEST_HITS);
    const moreProd = prod.length - topProd.length;
    const moreTest = tests.length - topTest.length;

    if (!entries.length) {
      console.log(`- ${words[i]}: none`);
      continue;
    }
    const parts = [];
    if (topProd.length) {
      parts.push(
        `[product] ${topProd.map(([f, n]) => `${f} (${n})`).join(', ')}` +
        (moreProd > 0 ? ` … +${moreProd}` : '')
      );
    }
    if (topTest.length) {
      parts.push(
        `[test] ${topTest.map(([f, n]) => `${f} (${n})`).join(', ')}` +
        (moreTest > 0 ? ` … +${moreTest}` : '')
      );
    }
    console.log(`- ${words[i]}: ${parts.join(' | ')}`);
  }
}

// ---------------------------------------------------------------------------
// find skeleton (targeted AST ONLY on requested files; short files auto-inlined)
// ---------------------------------------------------------------------------

function formatBodyLines(firstLine, lines, rel, maxLines = BODY_LINES) {
  const cap = Math.max(1, maxLines);
  const out = [];
  const shown = lines.slice(0, cap);
  for (let i = 0; i < shown.length; i++) {
    out.push(`${String(firstLine + i).padStart(5)}  ${shown[i]}`);
  }
  if (lines.length > cap) {
    const nextStart = firstLine + cap;
    const nextEnd = firstLine + lines.length - 1;
    out.push(`  ... ${lines.length - cap} more lines. Continue with: body ${rel}:${nextStart}-${nextEnd}`);
  }
  return out;
}

function emitBudgetedBody(firstLine, lines, rel, charBudget, maxLines = BODY_LINES) {
  const formatted = formatBodyLines(firstLine, lines, rel, maxLines);
  const out = [];
  let used = 0;
  let trimmedAt = -1;
  for (let i = 0; i < formatted.length; i++) {
    if (used + formatted[i].length + 1 > charBudget && i >= 6) {
      trimmedAt = i;
      break;
    }
    out.push(formatted[i]);
    used += formatted[i].length + 1;
  }
  if (trimmedAt !== -1) {
    const nextLineNo = firstLine + trimmedAt;
    const endLineNo = firstLine + lines.length - 1;
    out.push(`  ... (truncated for output budget; continue with: body ${rel}:${nextLineNo}-${endLineNo})`);
  }
  return out;
}

async function cmdFindSkeleton(root, files, { noInline = false, session = 'default' } = {}) {
  const refused = consumeStep(root, 'skeleton', files, session);
  if (refused) die(refused);

  const cache = new LazyAstCache(root);
  let remainingBudget = OUTPUT_MAX_CHARS;

  for (let fi = 0; fi < files.length; fi++) {
    const rawRel = files[fi];
    const filesLeft = files.length - fi;
    const fileBudget = Math.max(900, Math.floor(remainingBudget / filesLeft));
    const rel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
    const text = readText(root, rel);
    const outLines = [];
    if (text === null) {
      outLines.push(`\n## ${rel}\n  (failed to read file)`);
    } else {
      const lines = text.split(/\r?\n/);
      if (!noInline && lines.length <= INLINE_SHORT_LINES) {
        outLines.push(`\n## ${rel}  (short file, ${lines.length} lines — inlined)`);
        outLines.push(...emitBudgetedBody(1, lines, rel, Math.max(600, fileBudget - 80)));
      } else {
        outLines.push(`\n## ${rel}  (${lines.length} lines)`);
        const { symbols, uncertainty } = await cache.get(rel);
        if (!symbols.length) {
          outLines.push(`  (no declarations extracted | read body: \`body ${rel}:1-${Math.min(lines.length, BODY_LINES)}\`)`);
        } else {
          let used = outLines[0].length + 1;
          let shown = 0;
          for (const sym of symbols) {
            const span = sym.end_line > sym.line ? `${sym.line}-${sym.end_line}` : String(sym.line);
            const bases = Array.isArray(sym.bases) && sym.bases.length ? ` : ${sym.bases.join(', ')}` : '';
            const note = sym.doc ? `  — ${sym.doc}` : '';
            const row = `  ${span.padStart(11)}  ${sym.kind.padEnd(9)} ${sym.qualname}${bases}${note}`;
            if (used + row.length + 1 > fileBudget - 180 && shown >= 8) break;
            outLines.push(row);
            used += row.length + 1;
            shown++;
          }
          if (shown < symbols.length) {
            outLines.push(
              `  ... (+${symbols.length - shown} symbols omitted for output budget | narrow with: refs --path ${rel} <word> or peek ${rel}::<symbol>)`
            );
          }
        }
        const uncLine = formatUncertaintyLine(uncertainty, `--path ${rel} <symbol>`);
        if (uncLine) outLines.push(`  ${uncLine}`);
      }
    }
    const block = outLines.join('\n');
    console.log(block);
    remainingBudget = Math.max(0, remainingBudget - block.length - 1);
  }
  cache.flush();
}

// ---------------------------------------------------------------------------
// Targeted 2-stage symbol resolution (lexical prefilter -> AST on matched files)
// ---------------------------------------------------------------------------

function normalizeSymQuery(query) {
  return query
    .trim()
    .split('@')[0]
    .replace(/\(.*\)$/, '')
    .replace(/\/\d+$/, '')
    .replace(/\./g, '::')
    .replace(/:{3,}/g, '::');
}

function stripTemplateArgs(symStr) {
  return symStr.replace(/<[^<>]*>/g, '');
}

function matchSymbolRank(sym, query) {
  if (sym.qualname === query) return 1;
  if (sym.qualname.endsWith(`::${query}`)) return 2;
  if (sym.name === query) return 3;
  const qLower = query.toLowerCase();
  if (sym.qualname.toLowerCase() === qLower) return 4;
  if (sym.name.toLowerCase() === qLower) return 5;
  if (!query.includes('<') && sym.qualname.includes('<')) {
    const baseQual = stripTemplateArgs(sym.qualname);
    const baseName = stripTemplateArgs(sym.name);
    if (baseQual === query) return 2.5;
    if (baseQual.endsWith(`::${query}`)) return 2.7;
    if (baseName === query) return 3.5;
    if (baseName.toLowerCase() === qLower) return 5.5;
  }
  return 0;
}

function candidateFilePriority(rel, testGlobs) {
  const isTest = matchGlobs(rel, testGlobs);
  const isGen = GENERATED_FILE_RE.test(rel);
  const isHeader = /\.(?:h|hpp|hh|hxx|pyi|d\.ts)$/i.test(rel);
  if (!isTest && !isGen && isHeader) return 0;
  if (!isTest && !isGen) return 1;
  if (isTest) return 2;
  return 3;
}

async function resolveSymbolTargets(root, cfg, item, allFiles, cache) {
  const testGlobs = cfg.classify.test;

  // 1) File-qualified symbol: file::Symbol (parses ONLY that 1 file!)
  if (item.includes('::')) {
    const sep = item.indexOf('::');
    const leftNorm = item.slice(0, sep).replace(/\\/g, '/').replace(/^\.\//, '');
    const right = item.slice(sep + 2);
    const candidatePath = path.join(root, leftNorm);
    if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
      const query = normalizeSymQuery(right);
      const { symbols } = await cache.get(leftNorm);
      const matches = symbols
        .map(sym => ({ rank: matchSymbolRank(sym, query), rel: leftNorm, sym }))
        .filter(x => x.rank > 0)
        .sort((a, b) => a.rank - b.rank || a.sym.qualname.length - b.sym.qualname.length || a.sym.line - b.sym.line);
      return { scoped: true, scopedFile: leftNorm, label: `${leftNorm}::${query}`, matches };
    }
  }

  // 2) Repo-wide symbol lookup via Stage-1 lexical prefilter -> Stage-2 targeted AST
  const query = normalizeSymQuery(item);
  const parts = query.split('::').filter(Boolean);
  const shortBase = stripTemplateArgs(parts[parts.length - 1] || query);
  const ownerBase = parts.length >= 2 ? stripTemplateArgs(parts[parts.length - 2]) : '';
  const codeFiles = allFiles.filter(isCodeFile);

  // If qualified (e.g. `Algorithm::write`), intersect files mentioning BOTH `Algorithm` and `write`!
  const filterTokens = ownerBase && ownerBase.length >= 2 && ownerBase !== shortBase
    ? [ownerBase, shortBase]
    : [shortBase];

  let candidates = prefilterFiles(root, codeFiles, filterTokens, {
    wordBoundary: true,
    ignoreCase: false,
    andMode: filterTokens.length > 1
  });

  // Fallback to case-insensitive if exact-case found 0 files
  if (!candidates.length) {
    candidates = prefilterFiles(root, codeFiles, [shortBase], {
      wordBoundary: true,
      ignoreCase: true,
      andMode: false
    });
  }

  candidates.sort((a, b) =>
    candidateFilePriority(a, testGlobs) - candidateFilePriority(b, testGlobs) || a.localeCompare(b)
  );

  // Bound AST parse count on ultra-common names while prioritizing headers/product code
  const toParse = candidates.slice(0, MAX_TARGETED_DEF_FILES);
  const matches = [];
  for (const rel of toParse) {
    const { symbols } = await cache.get(rel);
    for (const sym of symbols) {
      const rank = matchSymbolRank(sym, query);
      if (rank > 0) matches.push({ rank, rel, sym });
    }
  }

  matches.sort((a, b) =>
    a.rank - b.rank ||
    candidateFilePriority(a.rel, testGlobs) - candidateFilePriority(b.rel, testGlobs) ||
    a.sym.qualname.length - b.sym.qualname.length ||
    a.rel.localeCompare(b.rel) ||
    a.sym.line - b.sym.line
  );
  return { scoped: false, label: item, matches, prefilterSkipped: Math.max(0, candidates.length - toParse.length) };
}

// ---------------------------------------------------------------------------
// find body
// ---------------------------------------------------------------------------

async function cmdFindBody(root, cfg, targets, { session = 'default' } = {}) {
  const refused = consumeStep(root, 'body', targets, session);
  if (refused) die(refused);

  let allFiles = null;
  const ensureFiles = () => {
    if (!allFiles) allFiles = collectFiles(root, cfg);
    return allFiles;
  };
  const cache = new LazyAstCache(root);
  let remainingBudget = OUTPUT_MAX_CHARS;

  for (let ti = 0; ti < targets.length; ti++) {
    const item = targets[ti];
    if (remainingBudget <= 200 && ti > 0) {
      const rest = targets.slice(ti);
      console.log(
        `\n# output budget (${OUTPUT_MAX_CHARS} chars) exhausted; ${rest.length} remaining target(s) omitted (batch 4-8 targets per call): body ${rest.slice(0, 6).join(' ')}${rest.length > 6 ? ' ...' : ''}`
      );
      break;
    }
    const targetsLeft = targets.length - ti;
    const targetBudget = Math.max(400, Math.floor(remainingBudget / targetsLeft));
    const outLines = [];

    // 1) Markdown section: file#Heading (0 WASM)
    const hashIdx = item.indexOf('#');
    if (hashIdx > 0) {
      const rel = item.slice(0, hashIdx).replace(/\\/g, '/').replace(/^\.\//, '');
      const heading = item.slice(hashIdx + 1);
      outLines.push(`\n## ${rel}#${heading}`);
      const text = readText(root, rel);
      if (text === null) {
        outLines.push('  (failed to read file)');
      } else {
        const found = findMarkdownSection(text, heading);
        if (!found) {
          outLines.push('  (section not found)');
        } else {
          outLines.push(`  [${found.title}] ${rel}:${found.start}-${found.end}`);
          outLines.push(...emitBudgetedBody(found.start, text.split(/\r?\n/).slice(found.start - 1, found.end), rel, Math.max(600, targetBudget - 100)));
        }
      }
      const block = outLines.join('\n');
      console.log(block);
      remainingBudget = Math.max(0, remainingBudget - block.length - 1);
      continue;
    }

    // 2) Line span: file:start-end (0 WASM)
    const spanM = item.match(/^(.+):(\d+)-(\d+)$/);
    if (spanM) {
      const rel = spanM[1].replace(/\\/g, '/').replace(/^\.\//, '');
      const a = Math.max(1, Number(spanM[2]));
      const b = Number(spanM[3]);
      outLines.push(`\n## ${rel}:${a}-${b}`);
      const text = readText(root, rel);
      if (text === null) {
        outLines.push('  (failed to read file)');
      } else {
        outLines.push(...emitBudgetedBody(a, text.split(/\r?\n/).slice(a - 1, b), rel, Math.max(600, targetBudget - 80)));
      }
      const block = outLines.join('\n');
      console.log(block);
      remainingBudget = Math.max(0, remainingBudget - block.length - 1);
      continue;
    }

    // 3) File-qualified or repo-wide symbol (targeted AST)
    const { label, matches } = await resolveSymbolTargets(root, cfg, item, ensureFiles(), cache);
    if (!matches.length) {
      outLines.push(`\n## ${label}\n  (symbol not found; cross-check with \`refs\`)`);
    } else {
      const picked = matches.slice(0, 4);
      let subRemaining = targetBudget;
      for (let mi = 0; mi < picked.length; mi++) {
        const { rel, sym } = picked[mi];
        const text = readText(root, rel);
        if (text === null) continue;
        const subBudget = Math.max(500, Math.floor(subRemaining / (picked.length - mi)));
        const hdr = `\n## ${sym.qualname}  ${rel}:${sym.line}-${sym.end_line}  [${sym.kind}]`;
        const bodyRows = emitBudgetedBody(sym.line, text.split(/\r?\n/).slice(sym.line - 1, sym.end_line), rel, Math.max(400, subBudget - hdr.length - 20));
        outLines.push(hdr, ...bodyRows);
        subRemaining = Math.max(0, subRemaining - hdr.length - bodyRows.reduce((acc, r) => acc + r.length + 1, 0));
      }
      if (matches.length > 4) {
        outLines.push(`\n  ... ${matches.length - 4} more candidates with same name (narrow with \`file::symbol\`)`);
      }
    }
    const block = outLines.join('\n');
    console.log(block);
    remainingBudget = Math.max(0, remainingBudget - block.length - 1);
  }
  cache.flush();
}

function cmdFindLimits(root, cfg, { session = 'default' } = {}) {
  const state = loadState(root, session);
  const mode = state ? state.mode : cfg.find.mode;
  const limit = MODES[mode];
  console.log(`${mode} mode: skeleton up to ${limit.skeleton} files (${limit.skeletonRounds} rounds), body up to ${limit.body} targets (${limit.bodyRounds} rounds)`);
  if (state) {
    console.log(`Current search usage: skeleton ${state.skeleton}/${limit.skeletonRounds}, body ${state.body}/${limit.bodyRounds}`);
  } else {
    console.log('No active search session (`mousepeek find start <word>...`)');
  }
}

// ---------------------------------------------------------------------------
// 1-shot `peek`: Body + AST 1-hop Callees + AST Imports + Targeted AST Callers + Uncertainty
// ---------------------------------------------------------------------------

async function resolveAstCallees(root, cfg, defRel, sym, fileAnalysis, allFiles, cache, maxCallees) {
  const rawCalls = (fileAnalysis.calls || []).filter(c => c.line >= sym.line && c.line <= sym.end_line);
  const uniqueNames = [];
  const seen = new Set();
  for (const c of rawCalls) {
    if (!c.name || c.name === sym.name || c.name.length < 3 || CALL_IGNORE.has(c.name) || seen.has(c.name)) continue;
    seen.add(c.name);
    uniqueNames.push(c.name);
  }
  if (!uniqueNames.length) {
    return { shown: [], hidden: 0, exactCount: 0, ambigCount: 0 };
  }

  // Stage 1: resolve against same file + cached files first, then targeted single-batch lexical prefilter
  const byName = new Map();
  const addSyms = (rel, syms) => {
    for (const s of syms) {
      if (!seen.has(s.name)) continue;
      if (!byName.has(s.name)) byName.set(s.name, []);
      const arr = byName.get(s.name);
      if (!arr.some(x => x.rel === rel && x.sym.line === s.line && x.sym.qualname === s.qualname)) {
        arr.push({ rel, sym: s });
      }
    }
  };

  addSyms(defRel, fileAnalysis.symbols);
  for (const [rel, entry] of Object.entries(cache.disk.files)) {
    if (rel === defRel || !Array.isArray(entry.symbols)) continue;
    addSyms(rel, entry.symbols);
  }

  // Targeted prefilter for callee names not yet resolved in disk cache (capped to keep latency low)
  const unresolved = uniqueNames.filter(n => !byName.has(n)).slice(0, 14);
  if (unresolved.length) {
    const codeFiles = allFiles.filter(isCodeFile);
    const hitFiles = prefilterFiles(root, codeFiles, unresolved, { wordBoundary: true, ignoreCase: false, andMode: false });
    const testGlobs = cfg.classify.test;
    hitFiles.sort((a, b) => candidateFilePriority(a, testGlobs) - candidateFilePriority(b, testGlobs) || a.localeCompare(b));
    const parseCap = Math.min(hitFiles.length, 35);
    for (let i = 0; i < parseCap; i++) {
      const rel = hitFiles[i];
      const info = await cache.get(rel);
      addSyms(rel, info.symbols);
    }
  }

  const resolved = [];
  let exactCount = 0;
  let ambigCount = 0;
  for (const name of uniqueNames) {
    const defs = byName.get(name);
    if (!defs || !defs.length) continue;
    if (defs.length === 1) {
      exactCount++;
      resolved.push({ exact: true, line: `  ${defs[0].sym.qualname}  (${defs[0].rel}:${defs[0].sym.line})` });
    } else {
      ambigCount++;
      const preview = defs.slice(0, 2).map(d => `${d.rel}:${d.sym.line}`).join(', ');
      const more = defs.length > 2 ? ` +${defs.length - 2}` : '';
      resolved.push({ exact: false, line: `  ${name}  (ambiguous ${defs.length}: ${preview}${more})` });
    }
  }

  resolved.sort((a, b) => Number(b.exact) - Number(a.exact) || a.line.localeCompare(b.line));
  return {
    shown: resolved.slice(0, maxCallees).map(r => r.line),
    hidden: Math.max(0, resolved.length - maxCallees),
    exactCount,
    ambigCount
  };
}

function dirBucket(rel) {
  const d = path.posix.dirname(rel);
  if (d === '.') return '.';
  return d.split('/').slice(0, 2).join('/');
}

function balanceByBucket(items, limit) {
  if (items.length <= limit || limit <= 0) return items.slice(0, Math.max(0, limit));
  const groups = new Map();
  for (const it of items) {
    if (!groups.has(it.bucket)) groups.set(it.bucket, []);
    groups.get(it.bucket).push(it);
  }
  if (groups.size <= 1) return items.slice(0, limit);
  const keys = [...groups.keys()];
  const out = [];
  let round = 0;
  while (out.length < limit) {
    let added = false;
    for (const k of keys) {
      const arr = groups.get(k);
      if (round < arr.length) {
        out.push(arr[round]);
        added = true;
        if (out.length >= limit) break;
      }
    }
    if (!added) break;
    round++;
  }
  return out;
}

async function collectTargetedAstCallers(root, allFiles, cache, defFile, sym, maxCallers, testGlobs = DEFAULT_TEST_GLOBS) {
  const esc = escapeRegExp(sym.name);
  const wordRe = new RegExp(`\\b${esc}\\b`);
  const codeRe = sym.kind === 'method' && sym.name.length <= 3
    ? new RegExp(`(?:\\.|->|::)\\s*${esc}\\b|\\b${esc}\\s*\\(`)
    : wordRe;

  // Stage 1: fast lexical prefilter across repo (only files mentioning `sym.name`)
  const matchedFiles = prefilterFiles(root, allFiles, [sym.name], { wordBoundary: true, ignoreCase: false });

  // Bucket files by priority: product -> test -> docs, and balance product files across directories
  const prodFiles = [];
  const testFiles = [];
  const docFiles = [];
  for (const rel of matchedFiles) {
    if (!isCodeFile(rel)) docFiles.push({ bucket: dirBucket(rel), rel });
    else if (matchGlobs(rel, testGlobs)) testFiles.push({ bucket: dirBucket(rel), rel });
    else prodFiles.push({ bucket: dirBucket(rel), rel });
  }

  // Round-robin order product files so even if we cap AST parses at MAX_CALLER_AST_FILES, all modules are represented!
  const balancedProdRels = balanceByBucket(prodFiles, prodFiles.length).map(x => x.rel);
  const balancedTestRels = balanceByBucket(testFiles, testFiles.length).map(x => x.rel);
  const orderedRels = [...balancedProdRels, ...balancedTestRels, ...docFiles.map(x => x.rel)];

  const productCallers = [];
  const testCallers = [];
  const docCallers = [];
  const bucketCounts = new Map();
  const seen = new Set();
  let totalHits = 0;
  let astParsedFiles = 0;

  const astFileCap = Math.min(MAX_CALLER_AST_FILES, Math.max(12, maxCallers * 2 + 8));

  for (const rel of orderedRels) {
    const text = readText(root, rel);
    if (text === null) continue;
    const isCode = isCodeFile(rel);
    const isTest = isCode && matchGlobs(rel, testGlobs);
    const lines = text.split(/\r?\n/);

    // Fast raw-line hit check first
    const rawHits = [];
    for (let i = 0; i < lines.length; i++) {
      const lnNo = i + 1;
      if (rel === defFile && lnNo >= sym.line && lnNo <= sym.end_line) continue;
      if (isCode ? codeRe.test(lines[i]) : wordRe.test(lines[i])) rawHits.push([lnNo, lines[i]]);
    }
    if (!rawHits.length) continue;

    const bKey = dirBucket(rel);
    let hitLines = rawHits;
    let fileSyms = null;

    // Stage 2: AST-verify comments/strings & enclosingSymbol for top balanced candidate files
    if (isCode && astParsedFiles < astFileCap) {
      astParsedFiles++;
      const info = await cache.get(rel, { includeCodeLines: true });
      fileSyms = info.symbols;
      if (info.codeLines) {
        hitLines = rawHits.filter(([lnNo]) => {
          const cleaned = info.codeLines[lnNo - 1];
          return cleaned && codeRe.test(cleaned);
        });
      }
    }
    if (!hitLines.length) continue;

    const bucketArr = !isCode ? docCallers : isTest ? testCallers : productCallers;
    for (const [lnNo, lnText] of hitLines) {
      totalHits++;
      const owner = fileSyms ? (enclosingSymbol(fileSyms, lnNo) || '(top-level)') : '(lexical)';
      const key = `${rel}::${owner}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let snippet = lnText.trim();
      if (snippet.length > 90) snippet = `${snippet.slice(0, 89)}…`;
      const row = `  ${rel}:${lnNo}  [${owner}]  ${snippet}`;
      bucketArr.push({ bucket: bKey, row });
      if (isCode && !isTest) {
        bucketCounts.set(bKey, (bucketCounts.get(bKey) || 0) + 1);
      }
    }
  }

  const pickedProd = balanceByBucket(productCallers, maxCallers);
  const remAfterProd = Math.max(0, maxCallers - pickedProd.length);
  const pickedTest = balanceByBucket(testCallers, remAfterProd);
  const remAfterTest = Math.max(0, remAfterProd - pickedTest.length);
  const pickedDoc = docCallers.slice(0, remAfterTest);
  const shown = [...pickedProd, ...pickedTest, ...pickedDoc].map(x => x.row);
  const uniqueTotal = productCallers.length + testCallers.length + docCallers.length;
  const topBuckets = [...bucketCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6);

  return {
    shown,
    uniqueTotal,
    productCount: productCallers.length,
    testCount: testCallers.length,
    docCount: docCallers.length,
    topBuckets,
    hidden: Math.max(0, uniqueTotal - shown.length),
    totalHits
  };
}

async function cmdPeek(root, cfg, targets, { maxCallers = null, maxCallees = null, bodyLines = null } = {}) {
  if (!targets.length) die('Pass at least one symbol to peek (`symbol` or `file::symbol`).');
  if (targets.length > MAX_PEEK_TARGETS) {
    die(`peek accepts at most ${MAX_PEEK_TARGETS} targets per call, got ${targets.length}. Narrow candidates and retry.`);
  }

  const n = targets.length;
  const effCallers = maxCallers !== null ? maxCallers : (n >= 5 ? 3 : n >= 4 ? 4 : n >= 2 ? 8 : 12);
  const effCallees = maxCallees !== null ? maxCallees : (n >= 5 ? 3 : n >= 4 ? 5 : n >= 2 ? 8 : 12);
  const effBodyLines = bodyLines !== null ? bodyLines : (n >= 5 ? 28 : n >= 4 ? 45 : n >= 2 ? 80 : BODY_LINES);
  const maxPickedPerTarget = n >= 2 ? 1 : 2;

  let remainingBudget = PEEK_MAX_CHARS;
  if (n >= 2) {
    const hdr = `# peek batch (${n} targets | budget: body ${effBodyLines} lines, callers ${effCallers}, callees ${effCallees}, max ${PEEK_MAX_CHARS} chars)`;
    console.log(hdr);
    remainingBudget -= hdr.length + 1;
  }

  const every = collectFiles(root, cfg);
  const cache = new LazyAstCache(root);

  for (let ti = 0; ti < targets.length; ti++) {
    const item = targets[ti];
    const targetsLeft = targets.length - ti;
    const targetBudget = Math.max(900, Math.floor(remainingBudget / targetsLeft));

    const { scoped, scopedFile, label, matches } = await resolveSymbolTargets(root, cfg, item, every, cache);
    if (!matches.length) {
      let extraUnc = '';
      if (scoped && scopedFile) {
        const fi = await cache.get(scopedFile);
        const u = formatUncertaintyLine(fi.uncertainty, `--path ${scopedFile} ${label.split('::').pop()}`);
        if (u) extraUnc = `\n  ${u}`;
      }
      const msg = `\n## peek ${label}\n  (symbol not found; cross-check with \`mousepeek refs ${label}\`)${extraUnc}`;
      console.log(msg);
      remainingBudget = Math.max(0, remainingBudget - msg.length - 1);
      continue;
    }

    const rankedMatches = matches.map(m => {
      const txt = readText(root, m.rel);
      const ln = txt ? (txt.split(/\r?\n/)[m.sym.line - 1] || '') : '';
      const isProto = m.sym.end_line === m.sym.line && !ln.includes('{') && ln.trim().endsWith(';');
      return { ...m, isProto };
    });
    rankedMatches.sort((a, b) =>
      a.rank - b.rank ||
      Number(a.isProto) - Number(b.isProto) ||
      a.sym.qualname.length - b.sym.qualname.length ||
      a.rel.localeCompare(b.rel) ||
      a.sym.line - b.sym.line
    );

    const primary = rankedMatches[0];
    const declPeer = rankedMatches.find(
      m => m !== primary && m.sym.qualname === primary.sym.qualname && m.isProto && !primary.isProto
    );
    const picked = declPeer ? [primary] : rankedMatches.slice(0, maxPickedPerTarget);
    const printedCallersFor = new Set();
    const outLines = [];
    let usedChars = 0;

    const pushLine = (ln) => {
      outLines.push(ln);
      usedChars += ln.length + 1;
    };

    for (const { rel, sym } of picked) {
      const text = readText(root, rel);
      if (text === null) continue;
      const allLines = text.split(/\r?\n/);
      const bodySlice = allLines.slice(sym.line - 1, sym.end_line);
      const declNote = declPeer && rel === primary.rel && sym === primary.sym
        ? `  (decl ${declPeer.rel}:${declPeer.sym.line})`
        : '';

      const baseTag = Array.isArray(sym.bases) && sym.bases.length ? ` : ${sym.bases.join(', ')}` : '';
      pushLine(`\n## ${sym.qualname}  ${rel}:${sym.line}-${sym.end_line}  [${sym.kind}${baseTag}]${declNote}`);

      const fileInfo = await cache.get(rel);
      const fileSyms = fileInfo.symbols || [];
      const childMembers = (sym.kind === 'class' || sym.kind === 'struct')
        ? fileSyms.filter(s => s.qualname.startsWith(`${sym.qualname}::`) && s.line > sym.line && s.end_line <= sym.end_line)
        : [];

      let rawBodyOut;
      if ((sym.kind === 'class' || sym.kind === 'struct') && bodyLines === null && bodySlice.length > CLASS_OUTLINE_THRESHOLD && childMembers.length > 0) {
        rawBodyOut = [];
        const headCount = Math.min(CLASS_OUTLINE_HEAD_LINES, effBodyLines, bodySlice.length);
        for (let i = 0; i < headCount; i++) {
          rawBodyOut.push(`${String(sym.line + i).padStart(5)}  ${bodySlice[i]}`);
        }
        rawBodyOut.push(`\n### Class member outline (${bodySlice.length} lines, ${childMembers.length} members)`);
        for (const m of childMembers.slice(0, CLASS_OUTLINE_MAX_MEMBERS)) {
          const span = m.end_line > m.line ? `${m.line}-${m.end_line}` : String(m.line);
          const note = m.doc ? `  — ${m.doc}` : '';
          rawBodyOut.push(`  ${span.padStart(11)}  ${m.kind.padEnd(9)} ${m.qualname}${note}`);
        }
        if (childMembers.length > CLASS_OUTLINE_MAX_MEMBERS) {
          rawBodyOut.push(`  ... +${childMembers.length - CLASS_OUTLINE_MAX_MEMBERS} more members`);
        }
        rawBodyOut.push(`  (member detail: peek ${rel}::${sym.qualname}::<member> | full body: --body-lines ${Math.min(bodySlice.length, BODY_LINES)})`);
      } else {
        rawBodyOut = formatBodyLines(sym.line, bodySlice, rel, effBodyLines);
      }

      const bodyCharCap = Math.max(600, Math.floor(targetBudget * (effCallers > 0 ? 0.58 : 0.8)));
      let bodyChars = 0;
      let bodyTrimmedAt = -1;
      for (let i = 0; i < rawBodyOut.length; i++) {
        if (bodyChars + rawBodyOut[i].length + 1 > bodyCharCap && i >= 6) {
          bodyTrimmedAt = i;
          break;
        }
        pushLine(rawBodyOut[i]);
        bodyChars += rawBodyOut[i].length + 1;
      }
      if (bodyTrimmedAt !== -1) {
        const nextLineNo = sym.line + bodyTrimmedAt;
        pushLine(`  ... (truncated for output budget; continue with: body ${rel}:${nextLineNo}-${sym.end_line})`);
      }

      const callees = effCallees > 0
        ? await resolveAstCallees(root, cfg, rel, sym, fileInfo, every, cache, effCallees)
        : { shown: [], hidden: 0, exactCount: 0, ambigCount: 0 };
      let calleesExtraHidden = 0;
      if (callees.shown.length) {
        const calleeHeader = '\n### 1-hop callees (AST project calls)';
        const calleeCap = Math.max(250, Math.floor((targetBudget - usedChars) * (effCallers > 0 ? 0.38 : 0.85)));
        let cChars = calleeHeader.length + 1;
        const keptCallees = [];
        for (const ln of callees.shown) {
          if (cChars + ln.length + 1 > calleeCap && keptCallees.length >= 2) {
            calleesExtraHidden = callees.shown.length - keptCallees.length;
            break;
          }
          keptCallees.push(ln);
          cChars += ln.length + 1;
        }
        if (keptCallees.length) {
          pushLine(calleeHeader);
          for (const ln of keptCallees) pushLine(ln);
        }
      }

      // Compact AST import graph preview when single/small batch and budget permits
      const imports = fileInfo.imports || [];
      if (imports.length && n <= 2 && targetBudget - usedChars > 350) {
        const impPreview = imports.slice(0, 6).map(x => x.text).join(', ');
        const impMore = imports.length > 6 ? ` +${imports.length - 6}` : '';
        pushLine(`\n# imports (${imports.length}): ${impPreview}${impMore}`);
      }

      if (!printedCallersFor.has(sym.name)) {
        printedCallersFor.add(sym.name);
        const totalHiddenCallees = callees.hidden + calleesExtraHidden;
        const calleesSummary = effCallees === 0
          ? 'callees skipped (--callees 0)'
          : `callees exact ${callees.exactCount} / ambig ${callees.ambigCount}${totalHiddenCallees > 0 ? `, +${totalHiddenCallees} hidden` : ''}`;

        if (effCallers === 0) {
          pushLine(`\n# summary: callers skipped (--callers 0) | ${calleesSummary} | full lexical check: refs ${sym.name}`);
        } else {
          const callers = await collectTargetedAstCallers(root, every, cache, rel, sym, effCallers, cfg.classify.test);
          const callersBudget = Math.max(0, targetBudget - usedChars - 220);
          const callerHeader = '\n### 1-hop callers (product-first | deduplicated refs)';
          let callersUsed = callerHeader.length + 1;
          const keptCallers = [];
          for (const ln of callers.shown) {
            if (callersUsed + ln.length + 1 > callersBudget && keptCallers.length >= 2) break;
            if (callersUsed + ln.length + 1 > callersBudget && callersBudget < 200) break;
            keptCallers.push(ln);
            callersUsed += ln.length + 1;
          }
          if (keptCallers.length) {
            pushLine(callerHeader);
            for (const ln of keptCallers) pushLine(ln);
          }
          const hiddenCallers = callers.uniqueTotal - keptCallers.length;
          const moreCallers = hiddenCallers > 0 ? `, +${hiddenCallers} hidden` : '';
          pushLine(
            `\n# summary: callers product ${callers.productCount} / test ${callers.testCount} / docs ${callers.docCount} ` +
            `(lexical ${callers.totalHits} lines${moreCallers}) | ${calleesSummary} | ` +
            `full lexical check: refs ${sym.name}`
          );
          if (hiddenCallers > 0 && callers.topBuckets.length >= 2) {
            const dist = callers.topBuckets.map(([b, cnt]) => `${b}(${cnt})`).join(', ');
            pushLine(`# callers distribution (top ${callers.topBuckets.length} product dirs): ${dist}`);
          }
        }
      }

      const uncLine = formatUncertaintyLine(fileInfo.uncertainty, sym.name);
      if (uncLine) pushLine(uncLine);
    }

    const shownCount = picked.length + (declPeer ? 1 : 0);
    if (rankedMatches.length > shownCount) {
      const shownSet = new Set(declPeer ? [...picked, declPeer] : picked);
      const rest = rankedMatches.filter(m => !shownSet.has(m));
      const others = rest.slice(0, 6).map(m => `${m.rel}::${m.sym.qualname}`).join(', ');
      pushLine(`\n  ... ${rest.length} more definition(s) with same name: ${others}`);
    }

    const block = outLines.join('\n');
    console.log(block);
    remainingBudget = Math.max(0, remainingBudget - block.length - 1);
  }
  cache.flush();
}

// ---------------------------------------------------------------------------
// refs (2-stage lexical/regex filter + AST --code-only & enclosingSymbol on hits)
// ---------------------------------------------------------------------------

function normalizePathFilter(raw) {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function buildSingleRefRegex(word, { substring, ignoreCase, regex }) {
  const flags = ignoreCase ? 'i' : '';
  if (regex) {
    try {
      return new RegExp(word, flags);
    } catch (err) {
      die(`Invalid regex pattern (${word}): ${err.message}`);
    }
  }
  const esc = escapeRegExp(word);
  if (substring) return new RegExp(esc, flags);
  const startWord = /^\w/.test(word) ? '\\b' : '';
  const endWord = /\w$/.test(word) ? '\\b' : '';
  return new RegExp(`${startWord}${esc}${endWord}`, flags);
}

function buildRefsMatcher(words, { substring, ignoreCase, regex, andMode }) {
  const patterns = words.map(w => buildSingleRefRegex(w, { substring, ignoreCase, regex }));
  if (andMode && patterns.length > 1) {
    return line => patterns.every(re => re.test(line));
  }
  if (patterns.length === 1) {
    const single = patterns[0];
    return line => single.test(line);
  }
  if (!regex) {
    const combined = new RegExp(`(?:${patterns.map(p => p.source).join('|')})`, ignoreCase ? 'i' : '');
    return line => combined.test(line);
  }
  return line => patterns.some(re => re.test(line));
}

async function cmdRefs(root, cfg, rawArgs, {
  limit, substring, ignoreCase, paths = [], excludes = [], codeOnly = false, noTests = false, andMode = false, regex = false
}) {
  const effectivePaths = [];
  for (const p of paths) {
    for (const seg of String(p).split(',')) {
      const norm = normalizePathFilter(seg.trim());
      if (norm) effectivePaths.push(norm);
    }
  }
  const effectiveExcludes = [];
  for (const x of excludes) {
    for (const seg of String(x).split(',')) {
      const norm = normalizePathFilter(seg.trim()).toLowerCase();
      if (norm) effectiveExcludes.push(norm);
    }
  }

  const words = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    const norm = normalizePathFilter(arg);
    const looksLikePath = !regex && (norm.includes('/') || /\.[A-Za-z0-9]{1,6}$/.test(norm));
    if (rawArgs.length >= 2 && looksLikePath && fs.existsSync(path.join(root, norm))) {
      effectivePaths.push(norm);
    } else {
      words.push(arg);
    }
  }
  if (!words.length) die('Pass at least one word or pattern to refs.');

  const uniqueWords = [...new Set(words)].slice(0, 12);
  const matchLine = buildRefsMatcher(uniqueWords, { substring, ignoreCase, regex, andMode });
  const testGlobs = cfg.classify.test;
  let every = collectFiles(root, cfg);

  if (effectivePaths.length) {
    every = every.filter(rel =>
      effectivePaths.some(p => rel === p || rel.startsWith(`${p}/`))
    );
    if (!every.length) {
      const sep = andMode ? ' & ' : ' | ';
      console.log(`# refs '${uniqueWords.join(sep)}' [path: ${effectivePaths.join(', ')}]: no files matched the specified path.`);
      return;
    }
  }
  if (effectiveExcludes.length) {
    every = every.filter(rel => {
      const low = rel.toLowerCase();
      return !effectiveExcludes.some(ex => low.includes(ex));
    });
  }

  // Order files: product -> test -> auto-generated -> non-code docs
  const prodFiles = [];
  const testFiles = [];
  const genFiles = [];
  const docFiles = [];
  for (const rel of every) {
    if (!isCodeFile(rel)) {
      if (!codeOnly) docFiles.push(rel);
    } else if (GENERATED_FILE_RE.test(rel)) {
      genFiles.push(rel);
    } else if (matchGlobs(rel, testGlobs)) {
      if (!noTests) testFiles.push(rel);
    } else {
      prodFiles.push(rel);
    }
  }
  let ordered = [...prodFiles, ...testFiles, ...genFiles, ...docFiles];

  // Stage-1 fast prefilter via `git grep -l` for non-regex queries (saves reading non-matching files)
  let prefilteredByGit = false;
  if (!regex && ordered.length > 40) {
    const gitHits = gitGrepMatchingFiles(root, uniqueWords, {
      wordBoundary: !substring,
      ignoreCase,
      andMode,
      paths: effectivePaths
    });
    if (gitHits !== null) {
      if (gitHits.size > 0) {
        ordered = ordered.filter(rel => gitHits.has(rel));
        prefilteredByGit = true;
      } else if (substring || andMode) {
        ordered = [];
        prefilteredByGit = true;
      }
      // If 0 exact hits and not substring/andMode, keep ordered so substring hint still computes accurately
    }
  }

  const cache = new LazyAstCache(root);
  let totalHits = 0;
  let matchedFiles = 0;
  let printed = 0;
  let truncatedByLimit = false;
  let truncatedByBudget = false;
  let usedChars = 0;
  const charBudget = OUTPUT_MAX_CHARS - 460;
  const dirCounts = new Map();
  const fileCounts = new Map();

  const wordsLower = !regex ? uniqueWords.map(w => w.toLowerCase()).filter(w => w.length >= 2) : [];
  let subHits = 0;
  const subFiles = [];

  for (const rel of ordered) {
    const text = readText(root, rel);
    if (text === null) continue;
    const isCode = isCodeFile(rel);
    const lines = text.split(/\r?\n/);

    // Fast raw-line hit check BEFORE invoking AST!
    const rawHits = [];
    for (let i = 0; i < lines.length; i++) {
      if (matchLine(lines[i])) rawHits.push([i + 1, lines[i]]);
    }

    if (!rawHits.length) {
      if (!prefilteredByGit && totalHits === 0 && !substring && !regex && !andMode && wordsLower.length) {
        const lowerText = text.toLowerCase();
        if (wordsLower.some(w => lowerText.includes(w))) {
          let count = 0;
          for (const ln of lines) {
            const ll = ln.toLowerCase();
            if (wordsLower.some(w => ll.includes(w))) count++;
          }
          if (count > 0) {
            subHits += count;
            subFiles.push(rel);
          }
        }
      }
      continue;
    }

    // Stage-2: Targeted AST on files with raw hits (only parse AST while still printing OR when codeOnly needs exact comment stripping)
    let hitLines = rawHits;
    let symbols = null;
    if (!truncatedByLimit && !truncatedByBudget) {
      const info = await cache.get(rel, { includeCodeLines: codeOnly && isCode });
      symbols = info.symbols;
      if (codeOnly && isCode && info.codeLines) {
        hitLines = rawHits.filter(([lnNo]) => {
          const cleaned = info.codeLines[lnNo - 1];
          return cleaned && matchLine(cleaned);
        });
      }
    } else if (codeOnly && isCode) {
      // After print budget is exhausted, use fast single-line comment filter for footer counts so we don't waste WASM parses
      hitLines = rawHits.filter(([, ln]) => {
        const t = ln.trimStart();
        return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('#'));
      });
    }

    if (!hitLines.length) continue;

    matchedFiles++;
    totalHits += hitLines.length;
    const dir = path.posix.dirname(rel);
    dirCounts.set(dir, (dirCounts.get(dir) || 0) + hitLines.length);
    fileCounts.set(rel, hitLines.length);
    if (truncatedByLimit || truncatedByBudget) continue;

    for (const [lineNo, ln] of hitLines) {
      if (printed >= limit) {
        truncatedByLimit = true;
        break;
      }
      const owner = enclosingSymbol(symbols || [], lineNo) || '(top-level)';
      let snippet = ln.trim();
      if (snippet.length > 120) snippet = `${snippet.slice(0, 119)}…`;
      const row = `${rel}:${lineNo}  [${owner}]  ${snippet}`;
      if (usedChars + row.length + 1 > charBudget && printed >= 10) {
        truncatedByBudget = true;
        break;
      }
      console.log(row);
      usedChars += row.length + 1;
      printed++;
    }
  }
  cache.flush();

  const label = uniqueWords.join(andMode ? ' & ' : ' | ');
  const meta = [];
  if (effectivePaths.length) meta.push(`path: ${effectivePaths.join(', ')}`);
  if (effectiveExcludes.length) meta.push(`exclude: ${effectiveExcludes.join(', ')}`);
  if (codeOnly) meta.push('code-only');
  if (noTests) meta.push('no-tests');
  if (andMode && uniqueWords.length > 1) meta.push('and');
  if (regex) meta.push('regex');
  const metaStr = meta.length ? ` [${meta.join(', ')}]` : '';
  let note = '';
  if (truncatedByBudget) note = ` | showing top ${printed} lines within ${OUTPUT_MAX_CHARS}-char budget (narrow with --path/--exclude/--and/-E)`;
  else if (truncatedByLimit) note = ` | showing top ${limit} lines (adjust with --limit or --path)`;

  console.log(`\n# refs '${label}'${metaStr}: ${totalHits} lines (${matchedFiles} files)${note}`);
  if ((truncatedByBudget || truncatedByLimit) && dirCounts.size >= 2) {
    const topDirs = [...dirCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([d, n]) => `${d}(${n})`)
      .join(', ');
    const moreDirs = dirCounts.size > 8 ? ` +${dirCounts.size - 8} dirs` : '';
    console.log(`# dir distribution: ${topDirs}${moreDirs} -> narrow with --path <dir>`);
    const topFile = [...fileCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (topFile && topFile[1] >= 20 && matchedFiles >= 3) {
      console.log(`# top matching file: ${topFile[0]} (${topFile[1]} lines) -> exclude with --exclude ${path.posix.basename(topFile[0])}`);
    }
  }
  if (totalHits === 0 && !substring && !regex && !andMode && subHits > 0) {
    const sample = subFiles.slice(0, 4).join(', ');
    const more = subFiles.length > 4 ? ` +${subFiles.length - 4}` : '';
    console.log(`# hint: ${subHits} partial matches in ${subFiles.length} files -> retry with --substring (e.g. ${sample}${more})`);
  }
}

// ---------------------------------------------------------------------------
// changed (symbol-level semantic diff vs git base ref — AST ONLY on changed files)
// ---------------------------------------------------------------------------

function gitChangedFiles(root, cfg, baseRef) {
  const runGit = (...args) => {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (res.error || res.status !== 0) {
      die(`git command failed (${args.join(' ')}): ${(res.stderr || '').trim() || 'not a git repository'}`);
    }
    return res.stdout.split(/\r?\n/).filter(Boolean);
  };

  const rows = runGit('diff', '--name-status', '--no-renames', baseRef).map(ln => ln.split('\t'));
  for (const untracked of runGit('ls-files', '--others', '--exclude-standard')) {
    rows.push(['A', untracked]);
  }
  const excludeGlobs = cfg.classify.exclude;
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const status = r[0][0];
    const rel = r[r.length - 1].replace(/\\/g, '/');
    if (seen.has(rel) || !isCodeFile(rel) || matchGlobs(rel, excludeGlobs)) continue;
    seen.add(rel);
    out.push([status, rel]);
  }
  return out;
}

async function symbolBodies(rel, text) {
  const map = new Map();
  if (!text) return map;
  const lines = text.split(/\r?\n/);
  const { symbols } = await analyzeFile(rel, text);
  for (const sym of symbols) {
    const key = `${sym.kind}\0${sym.qualname}`;
    const snippet = lines.slice(sym.line - 1, sym.end_line).join('\n');
    map.set(key, map.has(key) ? `${map.get(key)}\n${snippet}` : snippet);
  }
  return map;
}

async function cmdChanged(root, cfg, baseRef) {
  const files = gitChangedFiles(root, cfg, baseRef);
  if (!files.length) {
    console.log(`No changed code files since ${baseRef}.`);
    return;
  }

  const added = [];
  const edited = [];
  const removed = [];

  for (const [status, rel] of files) {
    let beforeText = null;
    if (status !== 'A') {
      const res = spawnSync('git', ['show', `${baseRef}:${rel}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (!res.error && res.status === 0) beforeText = res.stdout;
    }
    const afterText = status === 'D' ? null : readText(root, rel);
    const oldMap = await symbolBodies(rel, beforeText);
    const newMap = await symbolBodies(rel, afterText);

    for (const [k, body] of newMap.entries()) {
      const [kind, qual] = k.split('\0');
      if (!oldMap.has(k)) added.push({ kind, qual, rel });
      else if (oldMap.get(k) !== body) edited.push({ kind, qual, rel });
    }
    for (const k of oldMap.keys()) {
      if (!newMap.has(k)) {
        const [kind, qual] = k.split('\0');
        removed.push({ kind, qual, rel });
      }
    }
  }

  console.log(`# changed (vs ${baseRef}): ${files.length} files, +${added.length} added, ~${edited.length} edited, -${removed.length} removed`);
  const sections = [
    ['Added symbols', added],
    ['Edited symbols (check callers: mousepeek refs <name>)', edited],
    ['Removed symbols (must verify remaining refs: mousepeek refs <name>)', removed]
  ];
  for (const [title, rows] of sections) {
    if (!rows.length) continue;
    console.log(`\n## ${title}`);
    for (const { kind, qual, rel } of rows) {
      console.log(`  ${kind.padEnd(8)} ${qual.padEnd(56)} ${rel}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Argument parsing & dispatch
// ---------------------------------------------------------------------------

function usage() {
  console.log([
    'mousepeek — Peek the skeleton first (bounded Tree-sitter AST code navigation & 1-shot context CLI)',
    '',
    'Usage:',
    '  mousepeek find start [--root DIR] [--base|--wide] [--session ID] [WORD...]',
    '  mousepeek find skeleton [--root DIR] [--session ID] [--no-inline] FILE...',
    '  mousepeek find body [--root DIR] [--session ID] TARGET...',
    '  mousepeek find limits [--root DIR] [--session ID]',
    '  mousepeek peek [--root DIR] [--callers N|--no-callers] [--callees N|--no-callees] [--body-lines N] TARGET...',
    '  mousepeek refs [--root DIR] [--path|-p DIR|FILE] [--exclude|-x SUBSTR] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [--limit N] [--substring] [-i] WORD...',
    '  mousepeek changed [--root DIR] [--base-ref REF]'
  ].join('\n'));
}

function parseNonNegInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function parseCli(argv) {
  const opts = {
    root: '.',
    mode: null,
    session: 'default',
    limit: 80,
    maxCallers: null,
    maxCallees: null,
    bodyLines: null,
    noInline: false,
    substring: false,
    ignoreCase: false,
    codeOnly: false,
    noTests: false,
    andMode: false,
    regex: false,
    paths: [],
    excludes: [],
    baseRef: 'HEAD',
    help: false
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--root' && i + 1 < argv.length) opts.root = argv[++i];
    else if (a === '--session' && i + 1 < argv.length) opts.session = argv[++i];
    else if (a === '--base') opts.mode = 'base';
    else if (a === '--wide') opts.mode = 'wide';
    else if (a === '--limit' && i + 1 < argv.length) opts.limit = Math.max(1, parseNonNegInt(argv[++i], 80));
    else if (a === '--callers' && i + 1 < argv.length) opts.maxCallers = parseNonNegInt(argv[++i], 12);
    else if (a === '--callees' && i + 1 < argv.length) opts.maxCallees = parseNonNegInt(argv[++i], 12);
    else if (a === '--no-callers') opts.maxCallers = 0;
    else if (a === '--no-callees') opts.maxCallees = 0;
    else if (a === '--body-lines' && i + 1 < argv.length) opts.bodyLines = Math.max(1, parseNonNegInt(argv[++i], BODY_LINES));
    else if (a === '--no-inline') opts.noInline = true;
    else if (a === '--substring') opts.substring = true;
    else if (a === '-i' || a === '--ignore-case') opts.ignoreCase = true;
    else if (a === '--code-only') opts.codeOnly = true;
    else if (a === '--no-tests' || a === '--product-only') opts.noTests = true;
    else if (a === '--and') opts.andMode = true;
    else if (a === '--regex' || a === '-E') opts.regex = true;
    else if ((a === '--path' || a === '-p') && i + 1 < argv.length) opts.paths.push(argv[++i]);
    else if ((a === '--exclude' || a === '-x') && i + 1 < argv.length) opts.excludes.push(argv[++i]);
    else if (a === '--base-ref' && i + 1 < argv.length) opts.baseRef = argv[++i];
    else if (a.startsWith('-')) die(`Unknown option: ${a}`);
    else pos.push(a);
  }
  return { opts, pos };
}

async function main() {
  const { opts, pos } = parseCli(process.argv.slice(2));
  if (opts.help || !pos.length) {
    usage();
    process.exit(opts.help ? 0 : 2);
  }

  const root = path.resolve(opts.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    die(`Target path is not a directory: ${root}`);
  }
  const cfg = loadConfig(root);
  const [cmd, ...rest] = pos;

  try {
    if (cmd === 'find') {
      const [sub, ...args] = rest;
      if (sub === 'start') cmdFindStart(root, cfg, args, opts.mode, opts.session);
      else if (sub === 'skeleton') await cmdFindSkeleton(root, args, opts);
      else if (sub === 'body') await cmdFindBody(root, cfg, args, opts);
      else if (sub === 'limits') cmdFindLimits(root, cfg, opts);
      else {
        usage();
        process.exit(2);
      }
    } else if (cmd === 'peek') {
      await cmdPeek(root, cfg, rest, opts);
    } else if (cmd === 'refs') {
      if (!rest.length) die('Pass at least one word or pattern to refs.');
      await cmdRefs(root, cfg, rest, opts);
    } else if (cmd === 'changed') {
      await cmdChanged(root, cfg, opts.baseRef);
    } else {
      usage();
      process.exit(2);
    }
  } finally {
    disposeAst();
  }
}

process.stdout.on('error', err => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main().catch(err => {
  die(err?.message || String(err), 1);
});
