#!/usr/bin/env node
/**
 * mousepeek — Zero-config, deterministic bounded-step code navigation CLI.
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
 * Design goals:
 *   - Zero external dependencies (Node.js 18+ built-ins only)
 *   - Zero pollution of target repositories (find state & symbol cache live in OS temp dir)
 *   - Budget-driven output compression (`start` tree cap, `skeleton` short-file inline, `peek`/`refs`/`body` char cap)
 *   - Live-reads files for `refs`, `peek` callers, and `changed` so answers are never stale
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  enclosingSymbol,
  extractSymbols,
  findMarkdownSection,
  isCodeFile,
  isSupportedFile,
  stripCodeLines
} from './_extractors.mjs';

const MODES = {
  base: { skeleton: 10, body: 15, skeletonRounds: 2, bodyRounds: 3 },
  wide: { skeleton: 20, body: 30, skeletonRounds: 4, bodyRounds: 5 }
};
const WORD_FILES = 20;
const LISTED_DOCS = 30;
const BODY_LINES = 160;
const INLINE_SHORT_LINES = 80;    // Inline short files directly in skeleton to avoid an extra body round-trip
const TREE_CHAR_BUDGET = 4800;    // Auto-switch to depth-2 adaptive tree above this character budget
const MAX_PEEK_TARGETS = 15;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const CACHE_SCHEMA_VERSION = 4;
const OUTPUT_MAX_CHARS = 8500;    // Hard stdout budget so batched/verbose outputs stay under host truncation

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

function readText(root, rel) {
  try {
    const buf = fs.readFileSync(path.join(root, rel));
    const checkLen = Math.min(buf.length, 8192);
    for (let i = 0; i < checkLen; i++) {
      if (buf[i] === 0) return null; // binary
    }
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Out-of-tree state & mtime/size-keyed symbol cache (OS temp dir)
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
  return path.join(repoStateDir(root), 'symcache.json');
}

function loadState(root, session = 'default') {
  try {
    return JSON.parse(fs.readFileSync(stateFile(root, session), 'utf8'));
  } catch {
    return null;
  }
}

function saveState(root, state, session = 'default') {
  const file = stateFile(root, session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/**
 * Load or incrementally update per-file symbol cache in OS temp dir.
 * Uses (mtimeMs, size) fingerprint per file so unchanged files are never re-parsed.
 */
function loadSymbolIndex(root, files) {
  const cachePath = symCacheFile(root);
  let rawCache = { version: CACHE_SCHEMA_VERSION, files: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (parsed && parsed.version === CACHE_SCHEMA_VERSION && parsed.files) {
      rawCache = parsed;
    }
  } catch {
    // start fresh
  }

  const nextFiles = {};
  const byName = new Map(); // short name -> [{ rel, sym }]
  let dirty = false;

  for (const rel of files) {
    if (!isCodeFile(rel)) continue;
    let st;
    try {
      st = fs.statSync(path.join(root, rel));
    } catch {
      continue;
    }
    const sig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
    const prev = rawCache.files[rel];
    let syms;
    if (prev && prev.sig === sig && Array.isArray(prev.syms)) {
      syms = prev.syms;
    } else {
      const text = readText(root, rel);
      syms = text !== null ? extractSymbols(rel, text) : [];
      dirty = true;
    }
    nextFiles[rel] = { sig, syms };
    for (const sym of syms) {
      if (!byName.has(sym.name)) byName.set(sym.name, []);
      byName.get(sym.name).push({ rel, sym });
      const baseName = sym.name.includes('<') ? sym.name.split('<')[0] : null;
      if (baseName && baseName !== sym.name) {
        if (!byName.has(baseName)) byName.set(baseName, []);
        byName.get(baseName).push({ rel, sym });
      }
    }
  }

  if (dirty || Object.keys(rawCache.files).length !== Object.keys(nextFiles).length) {
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify({ version: CACHE_SCHEMA_VERSION, files: nextFiles }), 'utf8');
    } catch {
      // cache persistence is best-effort
    }
  }

  return { files: nextFiles, byName };
}

function consumeStep(root, step, items, session = 'default') {
  const state = loadState(root, session);
  if (!state) return '먼저 `mousepeek find start <낱말>...`로 찾기를 시작하세요.';
  const mode = state.mode;
  const limit = MODES[mode];
  const maxRounds = step === 'skeleton' ? limit.skeletonRounds : limit.bodyRounds;
  if (!items.length) return `${step}에 넘길 대상이 없습니다.`;
  if (items.length > limit[step]) {
    return `${step}는 한 번에 ${limit[step]}개까지입니다(${mode} 모드). 받은 것은 ${items.length}개입니다. 후보를 좁혀 다시 호출하세요.`;
  }
  if (state[step] >= maxRounds) {
    return `${step}는 이번 찾기에서 ${maxRounds}번까지입니다(${mode} 모드). 이미 ${state[step]}번 불렀습니다. 지금까지 읽은 근거로 목록을 확정하세요.`;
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
  process.exit(code);
}

// ---------------------------------------------------------------------------
// find start (with budget-driven adaptive depth-2 tree compression)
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
  const buckets = new Map(); // depth-2 bucket -> { files, dirs, allTest }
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
    lines.push('\n## 키워드 매칭 디렉터리 (상위 12개 폴더만 펼침)\n');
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
  if (!MODES[mode]) die(`[find] mode는 ${Object.keys(MODES).join(', ')} 중 하나여야 합니다. 받은 값: ${mode}`);

  saveState(root, { mode, skeleton: 0, body: 0 }, session);
  const limit = MODES[mode];
  console.log(`# mousepeek find start · ${mode} 모드 (skeleton ${limit.skeleton}개/${limit.skeletonRounds}회, body ${limit.body}개/${limit.bodyRounds}회)\n`);

  const every = collectFiles(root, cfg);
  const testGlobs = cfg.classify.test;
  const byDir = new Map();
  for (const rel of every) {
    const d = path.posix.dirname(rel);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(rel);
  }

  // Compute keyword hits first so adaptive compression can expand matched product directories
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
    console.log(`## 저장소 구조 (총 ${every.length}개 파일 · ${byDir.size}개 폴더)\n`);
    console.log(standardTree);
  } else {
    console.log(`## 저장소 구조 — 자동 압축 (총 ${every.length}개 파일 · ${byDir.size}개 폴더 · 출력 예산 ${TREE_CHAR_BUDGET}자 초과로 깊이 2 요약)\n`);
    console.log(renderAdaptiveTree(byDir, testGlobs, matchedDirs));
  }

  if (!words.length) return;

  const PRODUCT_HITS = 15;
  const TEST_HITS = 5;
  console.log(`\n## 낱말별 후보 파일 (제품 우선 상위 ${PRODUCT_HITS}개 + test 상위 ${TEST_HITS}개, 괄호는 매칭 줄 수)\n`);
  for (let i = 0; i < words.length; i++) {
    const entries = [...hits[i].entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const prod = entries.filter(([f]) => !matchGlobs(f, testGlobs));
    const tests = entries.filter(([f]) => matchGlobs(f, testGlobs));
    const topProd = prod.slice(0, PRODUCT_HITS);
    const topTest = tests.slice(0, TEST_HITS);
    const moreProd = prod.length - topProd.length;
    const moreTest = tests.length - topTest.length;

    if (!entries.length) {
      console.log(`- ${words[i]}: 없음`);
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
// find skeleton (auto-inlines short files <= 80 lines to avoid wasted body turn)
// ---------------------------------------------------------------------------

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
    out.push(`  … (출력 예산으로 본문 축약, 이어서 보려면: body ${rel}:${nextLineNo}-${endLineNo})`);
  }
  return out;
}

function cmdFindSkeleton(root, files, { noInline = false, session = 'default' } = {}) {
  const refused = consumeStep(root, 'skeleton', files, session);
  if (refused) die(refused);

  let remainingBudget = OUTPUT_MAX_CHARS;

  for (let fi = 0; fi < files.length; fi++) {
    const rawRel = files[fi];
    const filesLeft = files.length - fi;
    const fileBudget = Math.max(900, Math.floor(remainingBudget / filesLeft));
    const rel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
    const text = readText(root, rel);
    const outLines = [];
    if (text === null) {
      outLines.push(`\n## ${rel}\n  (파일을 읽지 못했습니다)`);
    } else {
      const lines = text.split(/\r?\n/);
      if (!noInline && lines.length <= INLINE_SHORT_LINES) {
        outLines.push(`\n## ${rel}  (짧은 파일 ${lines.length}줄 — 본문 바로 표시)`);
        outLines.push(...emitBudgetedBody(1, lines, rel, Math.max(600, fileBudget - 80)));
      } else {
        outLines.push(`\n## ${rel}  (${lines.length}줄)`);
        const symbols = extractSymbols(rel, text);
        if (!symbols.length) {
          outLines.push(`  (추출된 선언 없음 · 본문은 \`body ${rel}:1-${Math.min(lines.length, BODY_LINES)}\`)`);
        } else {
          let used = outLines[0].length + 1;
          let shown = 0;
          for (const sym of symbols) {
            const span = sym.end_line > sym.line ? `${sym.line}-${sym.end_line}` : String(sym.line);
            const note = sym.doc ? `  — ${sym.doc}` : '';
            const row = `  ${span.padStart(11)}  ${sym.kind.padEnd(9)} ${sym.qualname}${note}`;
            if (used + row.length + 1 > fileBudget - 140 && shown >= 8) break;
            outLines.push(row);
            used += row.length + 1;
            shown++;
          }
          if (shown < symbols.length) {
            outLines.push(
              `  … (+${symbols.length - shown}개 심볼 출력 예산으로 생략 | 좁혀 보기: refs --path ${rel} <키워드> 또는 peek ${rel}::<심볼>)`
            );
          }
        }
      }
    }
    const block = outLines.join('\n');
    console.log(block);
    remainingBudget = Math.max(0, remainingBudget - block.length - 1);
  }
}

// ---------------------------------------------------------------------------
// Symbol resolution helpers (shared by `find body` and 1-shot `peek`)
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
  // Base-name match for C++ template specializations (e.g., query `RGB2Gray` matches `RGB2Gray<float>`)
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

function resolveSymbolTargets(root, item, symIndex) {
  // File-qualified symbol: file::Symbol
  if (item.includes('::')) {
    const sep = item.indexOf('::');
    const leftNorm = item.slice(0, sep).replace(/\\/g, '/').replace(/^\.\//, '');
    const right = item.slice(sep + 2);
    const candidatePath = path.join(root, leftNorm);
    if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
      const query = normalizeSymQuery(right);
      const cached = symIndex.files[leftNorm];
      const syms = cached ? cached.syms : extractSymbols(leftNorm, readText(root, leftNorm) || '');
      const matches = syms
        .map(sym => ({ rank: matchSymbolRank(sym, query), rel: leftNorm, sym }))
        .filter(x => x.rank > 0)
        .sort((a, b) => a.rank - b.rank || a.sym.qualname.length - b.sym.qualname.length || a.sym.line - b.sym.line);
      return { scoped: true, label: `${leftNorm}::${query}`, matches };
    }
  }

  // Repo-wide symbol lookup using symbol index
  const query = normalizeSymQuery(item);
  const shortLower = query.split('::').pop().toLowerCase();
  const shortBaseLower = stripTemplateArgs(shortLower);
  const qLower = query.toLowerCase();
  const matches = [];
  for (const [rel, entry] of Object.entries(symIndex.files)) {
    for (const sym of entry.syms) {
      const symNameLower = sym.name.toLowerCase();
      const symBaseLower = stripTemplateArgs(symNameLower);
      if (symNameLower !== shortLower && symBaseLower !== shortBaseLower && sym.qualname.toLowerCase() !== qLower) continue;
      const rank = matchSymbolRank(sym, query);
      if (rank > 0) matches.push({ rank, rel, sym });
    }
  }
  matches.sort((a, b) =>
    a.rank - b.rank ||
    a.sym.qualname.length - b.sym.qualname.length ||
    a.rel.localeCompare(b.rel) ||
    a.sym.line - b.sym.line
  );
  return { scoped: false, label: item, matches };
}

function cmdFindBody(root, cfg, targets, { session = 'default' } = {}) {
  const refused = consumeStep(root, 'body', targets, session);
  if (refused) die(refused);

  let symIndex = null;
  const ensureIndex = () => {
    if (!symIndex) symIndex = loadSymbolIndex(root, collectFiles(root, cfg));
    return symIndex;
  };

  let remainingBudget = OUTPUT_MAX_CHARS;

  for (let ti = 0; ti < targets.length; ti++) {
    const item = targets[ti];
    if (remainingBudget <= 200 && ti > 0) {
      const rest = targets.slice(ti);
      console.log(
        `\n# 출력 예산(${OUTPUT_MAX_CHARS}자) 소진으로 남은 ${rest.length}개 타깃 생략 (4~8개 단위로 나누어 조회 권장): body ${rest.slice(0, 6).join(' ')}${rest.length > 6 ? ' ...' : ''}`
      );
      break;
    }
    const targetsLeft = targets.length - ti;
    const targetBudget = Math.max(400, Math.floor(remainingBudget / targetsLeft));
    const outLines = [];

    // 1) Markdown section: file#Heading
    const hashIdx = item.indexOf('#');
    if (hashIdx > 0) {
      const rel = item.slice(0, hashIdx).replace(/\\/g, '/').replace(/^\.\//, '');
      const heading = item.slice(hashIdx + 1);
      outLines.push(`\n## ${rel}#${heading}`);
      const text = readText(root, rel);
      if (text === null) {
        outLines.push('  (파일을 읽지 못했습니다)');
      } else {
        const found = findMarkdownSection(text, heading);
        if (!found) {
          outLines.push('  (해당 절을 찾지 못했습니다)');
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

    // 2) Line span: file:start-end
    const spanM = item.match(/^(.+):(\d+)-(\d+)$/);
    if (spanM) {
      const rel = spanM[1].replace(/\\/g, '/').replace(/^\.\//, '');
      const a = Math.max(1, Number(spanM[2]));
      const b = Number(spanM[3]);
      outLines.push(`\n## ${rel}:${a}-${b}`);
      const text = readText(root, rel);
      if (text === null) {
        outLines.push('  (파일을 읽지 못했습니다)');
      } else {
        outLines.push(...emitBudgetedBody(a, text.split(/\r?\n/).slice(a - 1, b), rel, Math.max(600, targetBudget - 80)));
      }
      const block = outLines.join('\n');
      console.log(block);
      remainingBudget = Math.max(0, remainingBudget - block.length - 1);
      continue;
    }

    // 3) File-qualified or repo-wide symbol
    const { label, matches } = resolveSymbolTargets(root, item, ensureIndex());
    if (!matches.length) {
      outLines.push(`\n## ${label}\n  (저장소에서 심볼을 찾지 못했습니다. \`refs\`로 어휘 확인을 권장합니다)`);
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
        outLines.push(`\n  … 동일 이름 후보 ${matches.length - 4}개 더 있음 (\`파일::심볼\`로 좁혀 조회 가능)`);
      }
    }
    const block = outLines.join('\n');
    console.log(block);
    remainingBudget = Math.max(0, remainingBudget - block.length - 1);
  }
}

function cmdFindLimits(root, cfg, { session = 'default' } = {}) {
  const state = loadState(root, session);
  const mode = state ? state.mode : cfg.find.mode;
  const limit = MODES[mode];
  console.log(`${mode} 모드: skeleton 한 번에 ${limit.skeleton}개(${limit.skeletonRounds}회), body 한 번에 ${limit.body}개(${limit.bodyRounds}회)까지`);
  if (state) {
    console.log(`이번 찾기 사용량: skeleton ${state.skeleton}/${limit.skeletonRounds}회, body ${state.body}/${limit.bodyRounds}회`);
  } else {
    console.log('아직 찾기를 시작하지 않았습니다 (`mousepeek find start <낱말>...`)');
  }
}

// ---------------------------------------------------------------------------
// 1-shot `peek`: Body + 1-hop Callees + Deduplicated 1-hop Callers + 1-line Uncertainty
// ---------------------------------------------------------------------------

function extractCallees(relPath, bodyLines, ownName, symIndex, maxCallees) {
  const callRe = /\b([A-Za-z_]\w*)\s*\(/g;
  const seen = new Set();
  const resolved = [];
  let exactCount = 0;
  let ambigCount = 0;

  const cleanedLines = stripCodeLines(relPath, bodyLines);
  for (const stripped of cleanedLines) {
    let m;
    while ((m = callRe.exec(stripped)) !== null) {
      const name = m[1];
      if (name === ownName || name.length < 3 || CALL_IGNORE.has(name) || seen.has(name)) continue;
      const defs = symIndex.byName.get(name);
      if (!defs || !defs.length) continue;
      seen.add(name);
      if (defs.length === 1) {
        exactCount++;
        resolved.push({ exact: true, line: `  ${defs[0].sym.qualname}  (${defs[0].rel}:${defs[0].sym.line})` });
      } else {
        ambigCount++;
        const preview = defs.slice(0, 2).map(d => `${d.rel}:${d.sym.line}`).join(', ');
        const more = defs.length > 2 ? ` 외 ${defs.length - 2}` : '';
        resolved.push({ exact: false, line: `  ${name}  (모호 ${defs.length}곳: ${preview}${more})` });
      }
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

function collectDedupCallers(root, files, symIndex, defFile, sym, maxCallers, testGlobs = DEFAULT_TEST_GLOBS) {
  const esc = escapeRegExp(sym.name);
  const wordRe = new RegExp(`\\b${esc}\\b`);
  // Short generic method names (<=3 chars like `to`, `run`, `get`, `set`, `add`) require attr/call syntax in code
  const codeRe = sym.kind === 'method' && sym.name.length <= 3
    ? new RegExp(`(?:\\.|->|::)\\s*${esc}\\b|\\b${esc}\\s*\\(`)
    : wordRe;
  const productCallers = [];
  const testCallers = [];
  const docCallers = [];
  const bucketCounts = new Map();
  const seen = new Set();
  let totalHits = 0;

  for (const rel of files) {
    const text = readText(root, rel);
    if (text === null || !text.includes(sym.name)) continue;
    const isCode = isCodeFile(rel);
    const lines = text.split(/\r?\n/);
    const cleanedLines = isCode ? stripCodeLines(rel, lines) : null;
    const hitLines = [];
    for (let i = 0; i < lines.length; i++) {
      const lnNo = i + 1;
      if (rel === defFile && lnNo >= sym.line && lnNo <= sym.end_line) continue;
      if (isCode) {
        const cleaned = cleanedLines[i];
        if (cleaned && codeRe.test(cleaned)) hitLines.push([lnNo, lines[i]]);
      } else if (wordRe.test(lines[i])) {
        hitLines.push([lnNo, lines[i]]);
      }
    }
    if (!hitLines.length) continue;

    const isTest = isCode && matchGlobs(rel, testGlobs);
    const bucketArr = !isCode ? docCallers : isTest ? testCallers : productCallers;
    const fileSyms = symIndex.files[rel]?.syms || extractSymbols(rel, text);
    const bKey = dirBucket(rel);
    for (const [lnNo, lnText] of hitLines) {
      totalHits++;
      const owner = enclosingSymbol(fileSyms, lnNo) || '(top-level)';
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

  // Balance product callers across module/dir buckets so large repos do not starve later modules alphabetically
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
    out.push(`  … ${lines.length - cap}줄 더 있음. 이어서 보려면: body ${rel}:${nextStart}-${nextEnd}`);
  }
  return out;
}

function cmdPeek(root, cfg, targets, { maxCallers = null, maxCallees = null, bodyLines = null } = {}) {
  if (!targets.length) die('peek에 조회할 심볼을 넘겨주세요 (`심볼` 또는 `파일::심볼`).');
  if (targets.length > MAX_PEEK_TARGETS) {
    die(`peek는 한 번에 ${MAX_PEEK_TARGETS}개까지입니다. 받은 것은 ${targets.length}개입니다. 후보를 좁혀 호출하세요.`);
  }

  const n = targets.length;
  const effCallers = maxCallers !== null ? maxCallers : (n >= 5 ? 3 : n >= 4 ? 4 : n >= 2 ? 8 : 12);
  const effCallees = maxCallees !== null ? maxCallees : (n >= 5 ? 3 : n >= 4 ? 5 : n >= 2 ? 8 : 12);
  const effBodyLines = bodyLines !== null ? bodyLines : (n >= 5 ? 28 : n >= 4 ? 45 : n >= 2 ? 80 : BODY_LINES);
  const maxPickedPerTarget = n >= 2 ? 1 : 2;

  let remainingBudget = PEEK_MAX_CHARS;
  if (n >= 2) {
    const hdr = `# peek 배치 ${n}개 (출력 예산: 본문 ${effBodyLines}줄, callers ${effCallers}, callees ${effCallees}, 총 ${PEEK_MAX_CHARS}자 상한)`;
    console.log(hdr);
    remainingBudget -= hdr.length + 1;
  }

  const every = collectFiles(root, cfg);
  const symIndex = loadSymbolIndex(root, every);

  for (let ti = 0; ti < targets.length; ti++) {
    const item = targets[ti];
    const targetsLeft = targets.length - ti;
    // Fair share of remaining stdout budget; unused chars from smaller targets roll forward
    const targetBudget = Math.max(900, Math.floor(remainingBudget / targetsLeft));

    const { label, matches } = resolveSymbolTargets(root, item, symIndex);
    if (!matches.length) {
      const msg = `\n## peek ${label}\n  (심볼을 찾지 못했습니다. \`mousepeek refs ${label}\`로 어휘 확인을 권장합니다)`;
      console.log(msg);
      remainingBudget = Math.max(0, remainingBudget - msg.length - 1);
      continue;
    }

    // Prefer real definitions (multi-line or `{` body) over 1-line header prototypes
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
        ? `  (선언 ${declPeer.rel}:${declPeer.sym.line})`
        : '';

      pushLine(`\n## ${sym.qualname}  ${rel}:${sym.line}-${sym.end_line}  [${sym.kind}]${declNote}`);

      // Large class bodies (>60L) default to compact head + member outline to avoid stdout truncation
      const fileSyms = symIndex.files[rel]?.syms || [];
      const childMembers = sym.kind === 'class'
        ? fileSyms.filter(s => s.qualname.startsWith(`${sym.qualname}::`) && s.line > sym.line && s.end_line <= sym.end_line)
        : [];
      let rawBodyOut;
      if (sym.kind === 'class' && bodyLines === null && bodySlice.length > CLASS_OUTLINE_THRESHOLD && childMembers.length > 0) {
        rawBodyOut = [];
        const headCount = Math.min(CLASS_OUTLINE_HEAD_LINES, effBodyLines, bodySlice.length);
        for (let i = 0; i < headCount; i++) {
          rawBodyOut.push(`${String(sym.line + i).padStart(5)}  ${bodySlice[i]}`);
        }
        rawBodyOut.push(`\n### 클래스 멤버 요약 (총 ${bodySlice.length}줄, 멤버 ${childMembers.length}개)`);
        for (const m of childMembers.slice(0, CLASS_OUTLINE_MAX_MEMBERS)) {
          const span = m.end_line > m.line ? `${m.line}-${m.end_line}` : String(m.line);
          const note = m.doc ? `  — ${m.doc}` : '';
          rawBodyOut.push(`  ${span.padStart(11)}  ${m.kind.padEnd(9)} ${m.qualname}${note}`);
        }
        if (childMembers.length > CLASS_OUTLINE_MAX_MEMBERS) {
          rawBodyOut.push(`  … +${childMembers.length - CLASS_OUTLINE_MAX_MEMBERS}개 멤버 더 있음`);
        }
        rawBodyOut.push(`  (메서드 상세: peek ${rel}::${sym.qualname}::<메서드> | 전체 본문: --body-lines ${Math.min(bodySlice.length, BODY_LINES)})`);
      } else {
        rawBodyOut = formatBodyLines(sym.line, bodySlice, rel, effBodyLines);
      }

      // Reserve room for summary/callees/callers so body alone cannot blow targetBudget
      const bodyCharCap = Math.max(600, Math.floor(targetBudget * (effCallers > 0 ? 0.6 : 0.8)));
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
        pushLine(`  … (출력 예산으로 본문 축약, 이어서 보려면: body ${rel}:${nextLineNo}-${sym.end_line})`);
      }

      const callees = effCallees > 0
        ? extractCallees(rel, bodySlice, sym.name, symIndex, effCallees)
        : { shown: [], hidden: 0, exactCount: 0, ambigCount: 0 };
      let calleesExtraHidden = 0;
      if (callees.shown.length) {
        const calleeHeader = '\n### 1-hop callees (프로젝트 내부 호출)';
        const calleeCap = Math.max(250, Math.floor((targetBudget - usedChars) * (effCallers > 0 ? 0.4 : 0.85)));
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

      if (!printedCallersFor.has(sym.name)) {
        printedCallersFor.add(sym.name);
        const totalHiddenCallees = callees.hidden + calleesExtraHidden;
        const calleesSummary = effCallees === 0
          ? 'callees 생략 (--callees 0)'
          : `callees 확정 ${callees.exactCount} / 모호 ${callees.ambigCount}${totalHiddenCallees > 0 ? `, +${totalHiddenCallees}개 미표시` : ''}`;

        if (effCallers === 0) {
          pushLine(`\n# summary: callers 생략 (--callers 0) | ${calleesSummary} | 전체 어휘 확인: refs ${sym.name}`);
        } else {
          const callers = collectDedupCallers(root, every, symIndex, rel, sym, effCallers, cfg.classify.test);
          const callersBudget = Math.max(0, targetBudget - usedChars - 180);
          const callerHeader = '\n### 1-hop callers (제품 코드 우선 | 중복 제거 참조)';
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
          const moreCallers = hiddenCallers > 0 ? `, +${hiddenCallers}곳 미표시` : '';
          pushLine(
            `\n# summary: callers 제품 ${callers.productCount} / test ${callers.testCount} / 문서 ${callers.docCount} ` +
            `(어휘 ${callers.totalHits}줄${moreCallers}) | ${calleesSummary} | ` +
            `전체 어휘 확인: refs ${sym.name}`
          );
          if (hiddenCallers > 0 && callers.topBuckets.length >= 2) {
            const dist = callers.topBuckets.map(([b, cnt]) => `${b}(${cnt})`).join(', ');
            pushLine(`# callers 분포 (제품 상위 ${callers.topBuckets.length}): ${dist}`);
          }
        }
      }
    }

    const shownCount = picked.length + (declPeer ? 1 : 0);
    if (rankedMatches.length > shownCount) {
      const shownSet = new Set(declPeer ? [...picked, declPeer] : picked);
      const rest = rankedMatches.filter(m => !shownSet.has(m));
      const others = rest.slice(0, 6).map(m => `${m.rel}::${m.sym.qualname}`).join(', ');
      pushLine(`\n  … 동일 이름 정의 ${rest.length}개 더 있음: ${others}`);
    }

    const block = outLines.join('\n');
    console.log(block);
    remainingBudget = Math.max(0, remainingBudget - block.length - 1);
  }
}

// ---------------------------------------------------------------------------
// refs (symbol-aware lexical/regex search, live-read, path-scoped, OR/AND, budgeted)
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
      die(`잘못된 정규식 패턴 (${word}): ${err.message}`);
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

function cmdRefs(root, cfg, rawArgs, {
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

  // Separate trailing/explicit path args when caller passes a path positionally alongside literal query words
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
  if (!words.length) die('refs에 찾을 낱말 또는 패턴을 넘겨주세요.');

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
      console.log(`# refs '${uniqueWords.join(sep)}' [path: ${effectivePaths.join(', ')}]: 지정한 경로에 일치하는 파일이 없습니다.`);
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
  const ordered = [...prodFiles, ...testFiles, ...genFiles, ...docFiles];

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
    const cleanedLines = codeOnly && isCode ? stripCodeLines(rel, lines) : null;
    const hitLines = [];
    for (let i = 0; i < lines.length; i++) {
      const targetLine = cleanedLines ? cleanedLines[i] : lines[i];
      if (targetLine && matchLine(targetLine)) hitLines.push([i + 1, lines[i]]);
    }
    if (!hitLines.length) {
      if (totalHits === 0 && !substring && !regex && !andMode && wordsLower.length) {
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
    matchedFiles++;
    totalHits += hitLines.length;
    const dir = path.posix.dirname(rel);
    dirCounts.set(dir, (dirCounts.get(dir) || 0) + hitLines.length);
    fileCounts.set(rel, hitLines.length);
    if (truncatedByLimit || truncatedByBudget) continue;

    const symbols = extractSymbols(rel, text);
    for (const [lineNo, ln] of hitLines) {
      if (printed >= limit) {
        truncatedByLimit = true;
        break;
      }
      const owner = enclosingSymbol(symbols, lineNo) || '(top-level)';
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
  if (truncatedByBudget) note = ` | 출력 예산(${OUTPUT_MAX_CHARS}자)으로 상위 ${printed}줄만 표시 (--path/--exclude/--and/-E로 좁히기 권장)`;
  else if (truncatedByLimit) note = ` | 상위 ${limit}줄만 표시 (--limit 또는 --path로 조절)`;

  console.log(`\n# refs '${label}'${metaStr}: ${totalHits}줄 (${matchedFiles}개 파일)${note}`);
  if ((truncatedByBudget || truncatedByLimit) && dirCounts.size >= 2) {
    const topDirs = [...dirCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([d, n]) => `${d}(${n})`)
      .join(', ');
    const moreDirs = dirCounts.size > 8 ? ` 외 ${dirCounts.size - 8}개` : '';
    console.log(`# 디렉터리 분포: ${topDirs}${moreDirs} -> --path <경로>로 좁히기 권장`);
    const topFile = [...fileCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (topFile && topFile[1] >= 20 && matchedFiles >= 3) {
      console.log(`# 최다 매칭 파일: ${topFile[0]}(${topFile[1]}줄) -> --exclude ${path.posix.basename(topFile[0])} 로 제외 가능`);
    }
  }
  if (totalHits === 0 && !substring && !regex && !andMode && subHits > 0) {
    const sample = subFiles.slice(0, 4).join(', ');
    const more = subFiles.length > 4 ? ` 외 ${subFiles.length - 4}` : '';
    console.log(`# 힌트: 부분 일치 후보 ${subHits}줄 (${subFiles.length}개 파일) 있음 -> --substring 사용 권장 (예: ${sample}${more})`);
  }
}

// ---------------------------------------------------------------------------
// changed (symbol-level semantic diff vs git base ref)
// ---------------------------------------------------------------------------

function gitChangedFiles(root, cfg, baseRef) {
  const runGit = (...args) => {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (res.error || res.status !== 0) {
      die(`git 명령 실패 (${args.join(' ')}): ${(res.stderr || '').trim() || 'git 저장소가 아닙니다'}`);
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

function symbolBodies(rel, text) {
  const map = new Map();
  if (!text) return map;
  const lines = text.split(/\r?\n/);
  for (const sym of extractSymbols(rel, text)) {
    const key = `${sym.kind}\0${sym.qualname}`;
    const snippet = lines.slice(sym.line - 1, sym.end_line).join('\n');
    map.set(key, map.has(key) ? `${map.get(key)}\n${snippet}` : snippet);
  }
  return map;
}

function cmdChanged(root, cfg, baseRef) {
  const files = gitChangedFiles(root, cfg, baseRef);
  if (!files.length) {
    console.log(`${baseRef} 이후 변경된 코드 파일이 없습니다.`);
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
    const oldMap = symbolBodies(rel, beforeText);
    const newMap = symbolBodies(rel, afterText);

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

  console.log(`# changed (vs ${baseRef}): 파일 ${files.length} · 추가 ${added.length} · 수정 ${edited.length} · 삭제 ${removed.length}`);
  const sections = [
    ['추가된 심볼', added],
    ['수정된 심볼 (호출자 확인: mousepeek refs <이름>)', edited],
    ['삭제된 심볼 (잔존 참조 확인 필수: mousepeek refs <이름>)', removed]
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
    'mousepeek — Peek the skeleton first (bounded code navigation & 1-shot context CLI)',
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
    else if (a.startsWith('-')) die(`알 수 없는 옵션: ${a}`);
    else pos.push(a);
  }
  return { opts, pos };
}

function main() {
  const { opts, pos } = parseCli(process.argv.slice(2));
  if (opts.help || !pos.length) {
    usage();
    process.exit(opts.help ? 0 : 2);
  }

  const root = path.resolve(opts.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    die(`대상 경로가 디렉터리가 아닙니다: ${root}`);
  }
  const cfg = loadConfig(root);
  const [cmd, ...rest] = pos;

  if (cmd === 'find') {
    const [sub, ...args] = rest;
    if (sub === 'start') cmdFindStart(root, cfg, args, opts.mode, opts.session);
    else if (sub === 'skeleton') cmdFindSkeleton(root, args, opts);
    else if (sub === 'body') cmdFindBody(root, cfg, args, opts);
    else if (sub === 'limits') cmdFindLimits(root, cfg, opts);
    else {
      usage();
      process.exit(2);
    }
  } else if (cmd === 'peek') {
    cmdPeek(root, cfg, rest, opts);
  } else if (cmd === 'refs') {
    if (!rest.length) die('refs에 찾을 낱말을 넘겨주세요.');
    cmdRefs(root, cfg, rest, opts);
  } else if (cmd === 'changed') {
    cmdChanged(root, cfg, opts.baseRef);
  } else {
    usage();
    process.exit(2);
  }
}

process.stdout.on('error', err => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main();
