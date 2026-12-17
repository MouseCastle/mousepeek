import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  DEFAULT_EXCLUDE_DIRS,
  DEFAULT_TEST_GLOBS,
  GENERATED_FILE_RE,
  MAX_FILE_BYTES,
  TOP_LEVEL_EXCLUDE_DIRS,
  isCodeFile,
  isDocFile,
  isLikelyBinaryFile,
  isSupportedFile
} from './constants.mjs';

export function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function toPosixRel(raw) {
  return String(raw || '').replace(/\\/g, '/');
}

export function normalizeRelPath(raw, { stripTrailingSlash = false } = {}) {
  let s = toPosixRel(raw).replace(/^\.\//, '');
  if (stripTrailingSlash) s = s.replace(/\/+$/, '');
  return s;
}

export function runGit(root, args, { encoding = 'utf8', maxBuffer = 32 * 1024 * 1024 } = {}) {
  return spawnSync('git', args, { cwd: root, encoding, maxBuffer });
}

const RG_BASE_ARGS = [
  '--no-config',
  '--color=never',
  '--no-messages',
  '--hidden',
  '--max-filesize', '2M',
  '--glob', '!.git',
  '--glob', '!.git/**',
  '--glob', '!.hg/**',
  '--glob', '!.svn/**',
  '--glob', '!node_modules/**',
  '--glob', '!__pycache__/**',
  '--glob', '!.venv/**'
];

let rgBinResolved = false;
let rgBinPath = null;

export function resolveRgBin() {
  if (rgBinResolved) return rgBinPath;
  rgBinResolved = true;
  const envBin = process.env.MOUSEPEEK_RG_BIN;
  if (envBin !== undefined) {
    const trimmed = String(envBin).trim();
    if (!trimmed || /^(?:0|false|off|none)$/i.test(trimmed)) {
      rgBinPath = null;
      return null;
    }
    const chk = spawnSync(trimmed, ['--version'], { encoding: 'utf8' });
    rgBinPath = (!chk.error && chk.status === 0) ? trimmed : null;
    return rgBinPath;
  }
  const chk = spawnSync('rg', ['--version'], { encoding: 'utf8' });
  rgBinPath = (!chk.error && chk.status === 0) ? 'rg' : null;
  return rgBinPath;
}

export function isRgAvailable() {
  return resolveRgBin() !== null;
}

export function runRg(root, args, { encoding = 'utf8', maxBuffer = 64 * 1024 * 1024 } = {}) {
  const bin = resolveRgBin();
  if (!bin) return null;
  return spawnSync(bin, args, { cwd: root, encoding, maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function parseSimpleToml(text) {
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

export function loadConfig(root) {
  const cfgPath = ['.mousepeek.toml', 'mousepeek.toml']
    .map(name => path.join(root, name))
    .find(p => fs.existsSync(p));
  const cfg = cfgPath ? parseSimpleToml(fs.readFileSync(cfgPath, 'utf8')) : {};
  cfg.find ||= {};
  cfg.find.mode ||= 'base';
  cfg.classify ||= {};
  cfg.classify.exclude ||= [];
  cfg.classify.test ||= [...DEFAULT_TEST_GLOBS];
  cfg.callees ||= {};
  cfg.callees.sink_patterns = Array.isArray(cfg.callees.sink_patterns) ? cfg.callees.sink_patterns : [];
  return cfg;
}

export function globToRegex(pattern) {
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

export function matchGlobs(rel, globs) {
  const norm = toPosixRel(rel);
  return globs.some(g => globToRegex(g).test(norm));
}

/**
 * Single canonical file classification shared by `refs`, `peek` callers, and symbol resolution.
 * Returns one of: 'product' | 'test' | 'generated' | 'doc'.
 */
export function classifyFile(rel, testGlobs = DEFAULT_TEST_GLOBS) {
  if (isDocFile(rel)) return 'doc';
  if (GENERATED_FILE_RE.test(rel)) return 'generated';
  if (matchGlobs(rel, testGlobs)) return 'test';
  return 'product';
}

export function candidateFilePriority(rel, testGlobs = DEFAULT_TEST_GLOBS) {
  const cls = classifyFile(rel, testGlobs);
  const isHeader = /\.(?:h|hpp|hh|hxx|pyi|d\.ts)$/i.test(rel);
  if (cls === 'product' && isHeader) return 0;
  if (cls === 'product') return 1;
  if (cls === 'test') return 2;
  return 3;
}

function rgFiles(root) {
  const res = runRg(root, ['--files', '--null', ...RG_BASE_ARGS], {
    encoding: null,
    maxBuffer: 64 * 1024 * 1024
  });
  if (!res || res.error || res.status !== 0) return null;
  return res.stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

function gitFiles(root) {
  const res = runGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: null,
    maxBuffer: 64 * 1024 * 1024
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

export function isExcludedPath(rel) {
  const dirs = rel.split('/').slice(0, -1);
  if (!dirs.length) return false;
  if (TOP_LEVEL_EXCLUDE_DIRS.has(dirs[0])) return true;
  return dirs.some(p => DEFAULT_EXCLUDE_DIRS.has(p));
}

export function collectFiles(root, cfg, { allText = false } = {}) {
  const excludeGlobs = cfg.classify.exclude;
  // Inside a git repo, `git ls-files` reads `.git/index` in one shot (faster than walking NTFS);
  // outside a git repo, `rg --files` beats JS recursive readdir.
  const rawList = gitFiles(root) ?? rgFiles(root);
  const result = [];

  if (rawList !== null) {
    for (const rawRel of rawList) {
      const rel = normalizeRelPath(rawRel);
      if (!rel || isExcludedPath(rel)) continue;
      if (allText) {
        if (isLikelyBinaryFile(rel)) continue;
      } else if (!isSupportedFile(rel)) {
        continue;
      }
      if (excludeGlobs.length && matchGlobs(rel, excludeGlobs)) continue;
      result.push(rel);
    }
    result.sort();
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
      } else if (entry.isFile()) {
        const rel = toPosixRel(path.relative(root, full));
        if (allText) {
          if (isLikelyBinaryFile(rel)) continue;
        } else if (!isSupportedFile(rel)) {
          continue;
        }
        if (excludeGlobs.length && matchGlobs(rel, excludeGlobs)) continue;
        result.push(rel);
      }
    }
  }
  walk(root, 0);
  return result;
}

const textMemo = new Map();
export function clearTextMemo() {
  textMemo.clear();
}
export function readText(root, rel) {
  const full = path.join(root, rel);
  if (textMemo.has(full)) return textMemo.get(full);
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) {
      textMemo.set(full, null);
      return null;
    }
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

export function rgMatchingFiles(root, words, { wordBoundary = true, ignoreCase = false, andMode = false, regex = false, paths = [] } = {}) {
  if (!words.length || !isRgAvailable()) return null;

  const parseNullOut = (buf) => {
    const out = new Set();
    if (!buf || !buf.length) return out;
    for (const raw of buf.toString('utf8').split('\0')) {
      if (!raw) continue;
      const rel = normalizeRelPath(raw);
      if (rel) out.add(rel);
    }
    return out;
  };

  const runSingle = (w, targetPaths) => {
    const args = ['--files-with-matches', '--null', ...RG_BASE_ARGS];
    if (!regex) args.push('-F');
    if (!regex && wordBoundary && /^\w+$/.test(w)) args.push('-w');
    if (ignoreCase) args.push('-i');
    args.push('-e', w, '--', ...(targetPaths.length ? targetPaths : ['.']));
    const res = runRg(root, args, { encoding: null, maxBuffer: 64 * 1024 * 1024 });
    if (!res || res.error || (res.status !== 0 && res.status !== 1)) return null;
    return parseNullOut(res.stdout);
  };

  if (andMode && words.length > 1) {
    const sorted = [...words].sort((a, b) => b.length - a.length);
    let acc = runSingle(sorted[0], paths);
    if (acc === null || acc.size === 0) return acc;
    for (let i = 1; i < sorted.length; i++) {
      const nextTargets = acc.size <= 120 ? [...acc] : paths;
      const cur = runSingle(sorted[i], nextTargets);
      if (cur === null) return null;
      if (acc.size <= 120) {
        acc = cur;
      } else {
        for (const f of [...acc]) {
          if (!cur.has(f)) acc.delete(f);
        }
      }
      if (acc.size === 0) return acc;
    }
    return acc;
  }

  const args = ['--files-with-matches', '--null', ...RG_BASE_ARGS];
  if (!regex) args.push('-F');
  if (!regex && wordBoundary && words.every(w => /^\w+$/.test(w))) args.push('-w');
  if (ignoreCase) args.push('-i');
  for (const w of words) args.push('-e', w);
  args.push('--', ...(paths.length ? paths : ['.']));
  const res = runRg(root, args, { encoding: null, maxBuffer: 64 * 1024 * 1024 });
  if (!res || res.error || (res.status !== 0 && res.status !== 1)) return null;
  return parseNullOut(res.stdout);
}

const UNSAFE_POSIX_ERE_RE = /\\(?:[dDwWsSbBxup0-9])|\(\?/;

export function gitGrepMatchingFiles(root, words, { wordBoundary = true, ignoreCase = false, andMode = false, regex = false, paths = [] } = {}) {
  if (!words.length) return null;
  if (regex && words.some(w => UNSAFE_POSIX_ERE_RE.test(w))) return null;
  const runSingle = (w) => {
    const args = ['grep', '-l', '-I', '--untracked', regex ? '-E' : '-F'];
    if (!regex && wordBoundary && /^\w+$/.test(w)) args.push('-w');
    if (ignoreCase) args.push('-i');
    args.push('--', w);
    if (paths.length) args.push(...paths);
    const res = runGit(root, args);
    if (res.error || (res.status !== 0 && res.status !== 1)) return null;
    const set = new Set();
    for (const ln of (res.stdout || '').split(/\r?\n/)) {
      if (ln) set.add(normalizeRelPath(ln));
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

  const args = ['grep', '-l', '-I', '--untracked', regex ? '-E' : '-F'];
  if (!regex && wordBoundary && words.every(w => /^\w+$/.test(w))) args.push('-w');
  if (ignoreCase) args.push('-i');
  for (const w of words) args.push('-e', w);
  if (paths.length) args.push('--', ...paths);
  const res = runGit(root, args);
  if (res.error || (res.status !== 0 && res.status !== 1)) return null;
  const out = new Set();
  for (const ln of (res.stdout || '').split(/\r?\n/)) {
    if (ln) out.add(normalizeRelPath(ln));
  }
  return out;
}

export function prefilterMatchingFiles(root, words, opts = {}) {
  const fromRg = rgMatchingFiles(root, words, opts);
  if (fromRg !== null) return fromRg;
  return gitGrepMatchingFiles(root, words, opts);
}

export function prefilterFiles(root, allowedFiles, words, opts = {}) {
  const fastHits = prefilterMatchingFiles(root, words, opts);
  if (fastHits !== null) {
    return allowedFiles.filter(rel => fastHits.has(rel));
  }
  const flags = opts.ignoreCase ? 'i' : '';
  const regexes = words.map(w => {
    if (opts.regex) return new RegExp(w, flags);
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

function parseColonCounts(stdout, allowedSet) {
  const map = new Map();
  for (const raw of (stdout || '').split(/\r?\n/)) {
    if (!raw) continue;
    const idx = raw.lastIndexOf(':');
    if (idx <= 0) continue;
    const count = Number(raw.slice(idx + 1));
    if (!Number.isFinite(count) || count <= 0) continue;
    const rel = normalizeRelPath(raw.slice(0, idx));
    if (allowedSet.has(rel)) map.set(rel, count);
  }
  return map;
}

export function countFilesByWord(root, allowedFiles, words) {
  const hits = words.map(() => new Map());
  if (!words.length || !allowedFiles.length) return hits;
  const allowedSet = new Set(allowedFiles);

  if (words.length === 1) {
    const w = words[0];
    if (isRgAvailable()) {
      const res = runRg(root, ['--count', '--with-filename', ...RG_BASE_ARGS, '-i', '-F', '-e', w, '--', '.']);
      if (res && !res.error && (res.status === 0 || res.status === 1)) {
        hits[0] = parseColonCounts(res.stdout, allowedSet);
        return hits;
      }
    }
    const gitRes = runGit(root, ['grep', '-c', '-I', '--untracked', '-i', '-F', '--', w]);
    if (!gitRes.error && (gitRes.status === 0 || gitRes.status === 1)) {
      hits[0] = parseColonCounts(gitRes.stdout, allowedSet);
      return hits;
    }
  }

  // For multi-word queries (or fallback), run ONE combined Stage-1 prefilter across all words
  // instead of N full-repo scans, then count per-word matching lines only on the matched subset.
  const fastUnion = prefilterMatchingFiles(root, words, {
    wordBoundary: false,
    ignoreCase: true,
    andMode: false,
    regex: false
  });
  const scanFiles = fastUnion !== null ? allowedFiles.filter(rel => fastUnion.has(rel)) : allowedFiles;
  if (!scanFiles.length) return hits;

  const patterns = words.map(w => new RegExp(escapeRegExp(w), 'i'));
  for (const rel of scanFiles) {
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
  return hits;
}
