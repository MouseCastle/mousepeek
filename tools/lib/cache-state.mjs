import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CACHE_SCHEMA_VERSION, MODES, isCodeFile } from './constants.mjs';
import { readText } from './config-fs.mjs';
import { maskSkipSpans } from './ast-helpers.mjs';
import { analyzeFile } from '../_ast.mjs';

export function repoStateDir(root) {
  const base = process.env.MOUSEPEEK_STATE_DIR || path.join(os.tmpdir(), 'mousepeek');
  const key = crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(base, key);
}

export function stateFile(root, session = 'default') {
  const safe = String(session || 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40) || 'default';
  return path.join(repoStateDir(root), safe === 'default' ? 'steps.json' : `steps-${safe}.json`);
}

export function symCacheFile(root) {
  return path.join(repoStateDir(root), 'ast-cache.json');
}

export function writeAtomicJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function loadState(root, session = 'default') {
  try {
    return JSON.parse(fs.readFileSync(stateFile(root, session), 'utf8'));
  } catch {
    return null;
  }
}

export function saveState(root, state, session = 'default') {
  writeAtomicJson(stateFile(root, session), JSON.stringify(state, null, 2) + '\n');
}

export function consumeStep(root, step, items, session = 'default', defaultMode = 'base') {
  let state = loadState(root, session);
  if (!state) {
    const mode = MODES[defaultMode] ? defaultMode : 'base';
    state = { mode, skeleton: 0, body: 0 };
  }
  const mode = MODES[state.mode] ? state.mode : 'base';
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

export class LazyAstCache {
  constructor(root) {
    this.root = root;
    this.cachePath = symCacheFile(root);
    this.disk = { version: CACHE_SCHEMA_VERSION, files: {} };
    this.mem = new Map();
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

  async get(rel, { includeCodeLines = false } = {}) {
    const isCode = isCodeFile(rel);
    const sig = this._fileSig(rel);
    const cachedMem = this.mem.get(rel);
    if (cachedMem && (!sig || cachedMem.sig === sig)) {
      if (!includeCodeLines || cachedMem.codeLines !== null || !isCode) {
        return cachedMem;
      }
      if (Array.isArray(cachedMem.skipSpans)) {
        const text = readText(this.root, rel);
        cachedMem.codeLines = text !== null ? maskSkipSpans(text.split(/\r?\n/), cachedMem.skipSpans) : null;
        return cachedMem;
      }
    }

    const prev = sig ? this.disk.files[rel] : null;
    if (prev && prev.sig === sig && Array.isArray(prev.symbols)) {
      const hasSpans = Array.isArray(prev.skipSpans);
      if (!includeCodeLines || hasSpans || !isCode) {
        const skipSpans = hasSpans ? prev.skipSpans : [];
        let codeLines = null;
        if (includeCodeLines && isCode) {
          const text = readText(this.root, rel);
          codeLines = text !== null ? maskSkipSpans(text.split(/\r?\n/), skipSpans) : null;
        }
        const entry = {
          sig,
          symbols: prev.symbols,
          calls: prev.calls || [],
          imports: prev.imports || [],
          uncertainty: prev.uncertainty || { errors: 0, macros: 0, hasError: false },
          skipSpans,
          codeLines
        };
        this.mem.set(rel, entry);
        return entry;
      }
    }

    const text = readText(this.root, rel);
    const res = await analyzeFile(rel, text, { includeCodeLines });
    res.sig = sig;
    this.mem.set(rel, res);
    if (sig && isCode) {
      this.disk.files[rel] = {
        sig,
        symbols: res.symbols,
        calls: res.calls,
        imports: res.imports,
        uncertainty: res.uncertainty,
        skipSpans: res.skipSpans || []
      };
      this.dirty = true;
    }
    return res;
  }

  flush() {
    if (!this.dirty) return;
    try {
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
