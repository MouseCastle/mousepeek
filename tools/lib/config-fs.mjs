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
  const cfgPath = path.join(root, '.mousepeek.toml');
  const cfg = fs.existsSync(cfgPath) ? parseSimpleToml(fs.readFileSync(cfgPath, 'utf8')) : {};
  cfg.find ||= {};
  cfg.find.mode ||= 'base';
  cfg.classify ||= {};
  cfg.classify.exclude ||= [];
  cfg.classify.test ||= [...DEFAULT_TEST_GLOBS];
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
  if (!isCodeFile(rel)) return 'doc';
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

function gitFiles(root) {
  const res = runGit(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    encoding: null,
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

export function collectFiles(root, cfg) {
  const excludeGlobs = cfg.classify.exclude;
  const fromGit = gitFiles(root);
  const result = [];

  if (fromGit !== null) {
    for (const rawRel of fromGit) {
      const rel = toPosixRel(rawRel);
      if (isExcludedPath(rel)) continue;
      if (!isSupportedFile(rel)) continue;
      if (matchGlobs(rel, excludeGlobs)) continue;
      try {
        const st = fs.statSync(path.join(root, rel));
        if (st.isFile() && st.size <= MAX_FILE_BYTES) result.push(rel);
      } catch { /* ignore vanished file */ }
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
        const rel = toPosixRel(path.relative(root, full));
        if (!isSupportedFile(rel)) continue;
        if (matchGlobs(rel, excludeGlobs)) continue;
        try {
          const st = fs.statSync(full);
          if (st.size <= MAX_FILE_BYTES) result.push(rel);
        } catch { /* ignore */ }
      }
    }
  }
  walk(root, 0);
  return result;
}

const textMemo = new Map();
export function readText(root, rel) {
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

export function gitGrepMatchingFiles(root, words, { wordBoundary = true, ignoreCase = false, andMode = false, paths = [] } = {}) {
  if (!words.length) return null;
  const runSingle = (w) => {
    const args = ['grep', '-l', '-I', '--untracked', '-F'];
    if (wordBoundary && /^\w+$/.test(w)) args.push('-w');
    if (ignoreCase) args.push('-i');
    args.push('--', w);
    if (paths.length) args.push(...paths);
    const res = runGit(root, args);
    if (res.error || (res.status !== 0 && res.status !== 1)) return null;
    const set = new Set();
    for (const ln of (res.stdout || '').split(/\r?\n/)) {
      if (ln) set.add(toPosixRel(ln));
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

  const args = ['grep', '-l', '-I', '--untracked', '-F'];
  if (wordBoundary && words.every(w => /^\w+$/.test(w))) args.push('-w');
  if (ignoreCase) args.push('-i');
  for (const w of words) args.push('-e', w);
  if (paths.length) args.push('--', ...paths);
  const res = runGit(root, args);
  if (res.error || (res.status !== 0 && res.status !== 1)) return null;
  const out = new Set();
  for (const ln of (res.stdout || '').split(/\r?\n/)) {
    if (ln) out.add(toPosixRel(ln));
  }
  return out;
}

export function prefilterFiles(root, allowedFiles, words, opts = {}) {
  const fromGit = gitGrepMatchingFiles(root, words, opts);
  if (fromGit !== null) {
    return allowedFiles.filter(rel => fromGit.has(rel));
  }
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
