import fs from 'fs';
import path from 'path';
import {
  CALL_IGNORE,
  DEFAULT_TEST_GLOBS,
  MAX_CALLER_AST_FILES,
  MAX_TARGETED_DEF_FILES,
  isCodeFile
} from './constants.mjs';
import {
  candidateFilePriority,
  classifyFile,
  escapeRegExp,
  normalizeRelPath,
  prefilterFiles,
  readText
} from './config-fs.mjs';
import { enclosingSymbol } from '../_ast.mjs';

export function normalizeSymQuery(query) {
  return query
    .trim()
    .split('@')[0]
    .replace(/\(.*\)$/, '')
    .replace(/\/\d+$/, '')
    .replace(/\./g, '::')
    .replace(/:{3,}/g, '::');
}

export function stripTemplateArgs(symStr) {
  return symStr.replace(/<[^<>]*>/g, '');
}

export function matchSymbolRank(sym, query) {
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

export async function resolveSymbolTargets(root, cfg, item, allFiles, cache) {
  const testGlobs = cfg.classify.test;

  if (item.includes('::')) {
    const sep = item.indexOf('::');
    const leftNorm = normalizeRelPath(item.slice(0, sep));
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

  const query = normalizeSymQuery(item);
  const parts = query.split('::').filter(Boolean);
  const shortBase = stripTemplateArgs(parts[parts.length - 1] || query);
  const ownerBase = parts.length >= 2 ? stripTemplateArgs(parts[parts.length - 2]) : '';
  const codeFiles = allFiles.filter(isCodeFile);

  const filterTokens = ownerBase && ownerBase.length >= 2 && ownerBase !== shortBase
    ? [ownerBase, shortBase]
    : [shortBase];

  let candidates = prefilterFiles(root, codeFiles, filterTokens, {
    wordBoundary: true,
    ignoreCase: false,
    andMode: filterTokens.length > 1
  });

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

const CALLEE_TIER_RANK = { spine: 0, state: 1, obs: 2 };

// 1. Language built-ins & stdlib observability / assertion primitives (ZERO third-party framework names)
const STDLIB_OBS_NAME_RE = /^(?:assert|static_assert|print|printf|fprintf|vprintf|snprintf|puts|fputs|perror|dump_debug\w*|record_metric\w*)$/;
const STDLIB_OBS_QUALIFIED_RE = /\b(?:logging|warnings|traceback|console|std::(?:cout|cerr|clog|println))\b/;

// 2. Library-agnostic UPPER_SNAKE_CASE assertion / logging / tracing / profiling macro morphology
const ASSERT_MACRO_RE = /^(?:assert|static_assert|[A-Z][A-Z0-9_]*_(?:ASSERT|CHECK)(?:_[A-Z0-9]+)*|(?:ASSERT|CHECK)_[A-Z0-9_]+|CHECK)$/;
const OBS_MACRO_NAME_RE = /^(?:[A-Z][A-Z0-9_]*_(?:ASSERT|CHECK|LOG|TRACE|WARN|ERROR|FATAL|RANGE|ZONE|PROFILE|METRIC)(?:_[A-Z0-9]+)*|(?:ASSERT|CHECK|LOG|TRACE|WARN|ERROR|FATAL)_[A-Z0-9_]+|CHECK)$/;

// 3. Library-agnostic void dead-end logger receiver/method morphology
const OBS_RECEIVER_RE = /(?:^|[^A-Za-z0-9_])(?:[A-Za-z_]\w*_)?(?:log|logger|logging|console|tracer|telemetry|profiler)\s*(?:\.|->|::)\s*([A-Za-z_]\w*)\s*\(/i;
const OBS_VOID_METHOD_RE = /(?:\.|->|::)\s*(trace|debug|info|warn|warning|error|fatal|critical|log_(?:trace|debug|info|warn|warning|error|fatal|msg|event|err|line|metric|stats))\s*\(/;
const OBS_LOG_FUNC_RE = /^log_(?:trace|debug|info|warn|warning|error|fatal|msg|event|err|line|metric|stats)$/;

const STATE_CALLEE_NAME_RE = /(?:save|store|stash|append|push|record|archive)_(?:frame|cache|history|snapshot|ring|kv)/i;
const STATE_RECEIVER_RE = /(?:^|[^A-Za-z0-9_])(?:[A-Za-z_]\w*_)?(?:cache|history|archive|ring|frame_buf|frames|replay)\s*(?:\.|->)\s*([A-Za-z_]\w*)\s*\(/i;
const GUARD_COND_FLAG_RE = /(?:^|[^A-Za-z0-9])(?:debug|trace|dump|verbose|profile|isEnabledFor|__debug__|kDebug|g_debug|enable_dump)(?:$|[^A-Za-z0-9])|\b[A-Za-z_]\w*\s*%\s*[A-Za-z0-9_]+|&\s*(?:0x[0-9a-f]+|\d+)\s*\)?\s*==\s*0/i;

function compileCustomSinkPatterns(patterns = []) {
  const out = [];
  for (const raw of (Array.isArray(patterns) ? patterns : [])) {
    const s = String(raw || '').trim();
    if (!s) continue;
    try {
      out.push(new RegExp(s));
    } catch {
      out.push(new RegExp(`^${escapeRegExp(s)}$`));
    }
  }
  return out;
}

function isObsName(name, customSinkRes = []) {
  if (STDLIB_OBS_NAME_RE.test(name) || OBS_MACRO_NAME_RE.test(name) || OBS_LOG_FUNC_RE.test(name)) {
    return true;
  }
  return customSinkRes.some(re => re.test(name));
}

function findClosingParenOnLine(line, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < line.length; i++) {
    if (line[i] === '(') depth++;
    else if (line[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function scanCalleeGuardLines(rawLines, codeLines, startLine, endLine) {
  const preprocDebugLines = new Set();
  const guardedBlockLines = new Set();

  // 1. Pre-scan preprocessor debug guards (#ifdef DEBUG, #if defined(DEBUG), #ifndef NDEBUG, #if 0)
  const pStack = [];
  for (let ln = Math.max(1, startLine); ln <= Math.min(rawLines.length, endLine); ln++) {
    const t = (rawLines[ln - 1] || '').trim();
    if (t.startsWith('#')) {
      if (/^#\s*ifdef\s+DEBUG\b/.test(t) ||
          /^#\s*if\s+defined\s*\(\s*DEBUG\s*\)/.test(t) ||
          /^#\s*ifndef\s+NDEBUG\b/.test(t) ||
          /^#\s*if\s+!\s*defined\s*\(\s*NDEBUG\s*\)/.test(t) ||
          /^#\s*if\s+0\b/.test(t)) {
        pStack.push(true);
        continue;
      }
      if (/^#\s*(?:if|ifdef|ifndef)\b/.test(t)) {
        pStack.push(false);
        continue;
      }
      if (/^#\s*else\b/.test(t)) {
        if (pStack.length > 0) pStack[pStack.length - 1] = !pStack[pStack.length - 1];
        continue;
      }
      if (/^#\s*endif\b/.test(t)) {
        if (pStack.length > 0) pStack.pop();
        continue;
      }
    }
    if (pStack.some(Boolean)) preprocDebugLines.add(ln);
  }

  // 2. Scan guarded `if` blocks (debug/trace/dump/periodic or early-abort error blocks) within sym span
  const linesSrc = (Array.isArray(codeLines) && codeLines.length >= endLine) ? codeLines : rawLines;
  const maxLn = Math.min(linesSrc.length, endLine);
  for (let ln = Math.max(1, startLine); ln <= maxLn; ln++) {
    const raw = linesSrc[ln - 1] || '';
    const trimmed = raw.trim();
    const ifHdrM = trimmed.match(/^(?:else\s+)?if\b/);
    if (!ifHdrM) continue;

    // Determine condition text and what follows closing `)` (C-family) or `:` (Python)
    const isPyColon = trimmed.endsWith(':') && !trimmed.includes('{');
    let condText = trimmed;
    let afterParen = '';
    const openP = trimmed.indexOf('(', ifHdrM[0].length);
    if (!isPyColon && openP >= 0) {
      const closeP = findClosingParenOnLine(trimmed, openP);
      if (closeP > openP) {
        condText = trimmed.slice(openP + 1, closeP);
        afterParen = trimmed.slice(closeP + 1).trim();
      }
    }
    const isFlagOrPeriodic = GUARD_COND_FLAG_RE.test(condText);

    const blockLines = [];
    let markSelfLine = false;

    if (isPyColon) {
      const baseIndent = raw.search(/\S/);
      for (let j = ln + 1; j <= maxLn; j++) {
        const s = linesSrc[j - 1] || '';
        if (!s.trim()) continue;
        if (s.search(/\S/) <= baseIndent) break;
        blockLines.push(j);
      }
    } else if (afterParen.startsWith('{') || (!afterParen && trimmed.includes('{'))) {
      let depth = 0;
      for (let j = ln; j <= maxLn; j++) {
        const s = linesSrc[j - 1] || '';
        for (const ch of s) {
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
        }
        blockLines.push(j);
        if (depth <= 0 && j >= ln) break;
      }
      markSelfLine = true;
    } else if (afterParen.length > 0) {
      // Single-line braceless `if (cond) stmt;` -> guard ONLY line `ln`, NEVER `ln + 1`
      blockLines.push(ln);
      markSelfLine = true;
    } else {
      // Nothing after `)` on line `ln`: check for Allman-style `{` on next non-empty line vs 2-line braceless `if`
      let nextLn = ln + 1;
      while (nextLn <= maxLn && !(linesSrc[nextLn - 1] || '').trim()) nextLn++;
      if (nextLn <= maxLn) {
        const nextTrim = (linesSrc[nextLn - 1] || '').trim();
        if (nextTrim.startsWith('{')) {
          let depth = 0;
          for (let j = nextLn; j <= maxLn; j++) {
            const s = linesSrc[j - 1] || '';
            for (const ch of s) {
              if (ch === '{') depth++;
              else if (ch === '}') depth--;
            }
            blockLines.push(j);
            if (depth <= 0) break;
          }
        } else {
          blockLines.push(nextLn);
        }
      }
    }

    const blockText = blockLines.map(j => (linesSrc[j - 1] || '').trim()).join(' ');
    const isEarlyAbort = /\b(?:return\b|throw\b|raise\b|abort\s*\(|exit\s*\(|sys\.exit\s*\()/.test(blockText) && blockLines.length <= 8;
    if (isFlagOrPeriodic || isEarlyAbort) {
      for (const bl of blockLines) {
        if (bl !== ln || markSelfLine) guardedBlockLines.add(bl);
      }
    }
  }

  return { preprocDebugLines, guardedBlockLines };
}

function isInsideAssertionContext(code, before, callName) {
  if (/^assert\b/.test(code)) return true;
  // Walk backwards across `before` to find any unclosed enclosing assertion call (e.g. `MY_ASSERT(compute_checksum(f) > 0)`)
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === ')') depth++;
    else if (ch === '(') {
      if (depth > 0) {
        depth--;
      } else {
        const head = before.slice(0, i).trimEnd();
        const nm = head.match(/([A-Za-z_]\w*)$/);
        if (nm && nm[1] !== callName && ASSERT_MACRO_RE.test(nm[1])) {
          return true;
        }
      }
    }
  }
  return false;
}

function classifyCalleeSite(callName, lnText, lnNo, { preprocDebugLines, guardedBlockLines, customSinkRes = [] }) {
  const esc = escapeRegExp(callName);
  const code = String(lnText || '').trim();

  // Check if call return value is consumed (assigned, accumulated, returned/yielded, or passed into non-obs outer call)
  const callIdx = code.search(new RegExp(`\\b${esc}\\s*(?:<[^;{}()]*>)?\\s*(?:<<<|\\()`));
  const before = callIdx > 0 ? code.slice(0, callIdx) : '';
  const beforeTrim = before.trim();

  // Calls nested inside assertion arguments (`*_ASSERT(fn() > 0)`, `*_CHECK(...)`, `assert fn() > 0`) are obs sinks
  if (isInsideAssertionContext(code, before, callName)) {
    return 'obs';
  }

  const isAssignedOrReturned =
    /(?:^|[^=!<>])=$/.test(beforeTrim) ||
    /(?:[^=!<>]=[^=]|return\b|yield\b|\+=|-=|\*=|\/=)/.test(before);
  let passedToNonObsOuter = false;
  if (callIdx > 0 && !isAssignedOrReturned) {
    const outerM = before.match(/\b([A-Za-z_]\w*)\s*\([^()]*$/);
    if (outerM && !isObsName(outerM[1], customSinkRes) && !OBS_RECEIVER_RE.test(before) && !STDLIB_OBS_QUALIFIED_RE.test(before)) {
      passedToNonObsOuter = true;
    }
  }
  const returnUsed = isAssignedOrReturned || passedToNonObsOuter;

  // Never classify a value-producing call on the compute spine (`returnUsed === true`) as an `'obs'` sink
  if (!returnUsed) {
    const obsRecvM = code.match(OBS_RECEIVER_RE);
    const isObsByReceiver = Boolean(obsRecvM && obsRecvM[1] === callName);
    const obsVoidMethodM = code.match(OBS_VOID_METHOD_RE);
    const isObsByVoidMethod = Boolean(obsVoidMethodM && obsVoidMethodM[1] === callName);
    if (isObsName(callName, customSinkRes) || isObsByReceiver || isObsByVoidMethod) {
      return 'obs';
    }
    if (preprocDebugLines.has(lnNo) || guardedBlockLines.has(lnNo)) {
      return 'obs';
    }
    // Tier 2 (state): standalone void call storing/accumulating frames, cache, history, ring, snapshots
    const stateRecvM = code.match(STATE_RECEIVER_RE);
    const isStateByReceiver = Boolean(stateRecvM && stateRecvM[1] === callName);
    if (STATE_CALLEE_NAME_RE.test(callName) || isStateByReceiver) {
      return 'state';
    }
  }

  // Tier 1 (spine): compute / dataflow route
  return 'spine';
}

function isForwardProtoSymbol(root, def) {
  if (!def || !def.sym || def.sym.end_line !== def.sym.line) return false;
  const txt = readText(root, def.rel);
  if (!txt) return false;
  const ln = (txt.split(/\r?\n/)[def.sym.line - 1] || '').trim();
  return !ln.includes('{') && ln.endsWith(';');
}

export async function resolveAstCallees(root, cfg, defRel, sym, fileAnalysis, allFiles, cache, maxCallees, options = {}) {
  const { includeSinkCallees = false } = options;
  const rawCalls = (fileAnalysis.calls || []).filter(c => c.line >= sym.line && c.line <= sym.end_line);
  const rawText = readText(root, defRel) || '';
  const rawLines = rawText.split(/\r?\n/);
  const codeLines = Array.isArray(fileAnalysis.codeLines) ? fileAnalysis.codeLines : rawLines;
  const guards = {
    ...scanCalleeGuardLines(rawLines, codeLines, sym.line, sym.end_line),
    customSinkRes: compileCustomSinkPatterns(cfg?.callees?.sink_patterns)
  };

  const metaByName = new Map();
  for (const c of rawCalls) {
    if (!c.name || c.name === sym.name || c.name.length < 3 || CALL_IGNORE.has(c.name)) continue;
    const lnText = codeLines[c.line - 1] || rawLines[c.line - 1] || '';
    const tier = classifyCalleeSite(c.name, lnText, c.line, guards);
    const tierRank = CALLEE_TIER_RANK[tier];
    const prev = metaByName.get(c.name);
    if (!prev) {
      metaByName.set(c.name, {
        name: c.name,
        tier,
        tierRank,
        firstCallLine: c.line,
        callCount: 1
      });
    } else {
      prev.callCount++;
      if (c.line < prev.firstCallLine) prev.firstCallLine = c.line;
      if (tierRank < prev.tierRank) {
        prev.tier = tier;
        prev.tierRank = tierRank;
      }
    }
  }

  const allMeta = [...metaByName.values()];
  const filteredObsCount = allMeta
    .filter(m => m.tier === 'obs')
    .reduce((acc, m) => acc + m.callCount, 0);

  const activeMeta = (includeSinkCallees ? allMeta : allMeta.filter(m => m.tier !== 'obs'))
    .sort((a, b) => a.tierRank - b.tierRank || a.firstCallLine - b.firstCallLine);

  if (!activeMeta.length) {
    return { shown: [], hidden: 0, exactCount: 0, ambigCount: 0, filteredObsCount };
  }

  const activeNameSet = new Set(activeMeta.map(m => m.name));
  const byName = new Map();
  const addSyms = (rel, syms) => {
    for (const s of syms) {
      if (!activeNameSet.has(s.name)) continue;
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

  // Order spine -> state (in execution order) BEFORE applying the 14-symbol cross-file cap.
  // Also treat a name as unresolved if `byName` only holds 1-line C/C++ forward prototypes.
  const hasRealDef = (name) => {
    const arr = byName.get(name);
    return Array.isArray(arr) && arr.some(d => !isForwardProtoSymbol(root, d));
  };
  const unresolved = activeMeta
    .filter(m => !hasRealDef(m.name))
    .slice(0, 14)
    .map(m => m.name);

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
  for (const m of activeMeta) {
    const rawDefs = byName.get(m.name);
    if (!rawDefs || !rawDefs.length) continue;
    // Prefer real definitions over 1-line C/C++ forward/header prototypes so prototypes don't inflate `(ambiguous 2)`
    const realDefs = rawDefs.filter(d => !isForwardProtoSymbol(root, d));
    const defs = realDefs.length > 0 ? realDefs : rawDefs;
    const roleTag = m.tier === 'state'
      ? '  [state/cache]'
      : (m.tier === 'obs' && includeSinkCallees ? '  [obs]' : '');
    if (defs.length === 1) {
      exactCount++;
      resolved.push({
        tierRank: m.tierRank,
        firstCallLine: m.firstCallLine,
        exact: true,
        line: `  ${defs[0].sym.qualname}  (${defs[0].rel}:${defs[0].sym.line})${roleTag}`
      });
    } else {
      ambigCount++;
      const preview = defs.slice(0, 2).map(d => `${d.rel}:${d.sym.line}`).join(', ');
      const more = defs.length > 2 ? ` +${defs.length - 2}` : '';
      resolved.push({
        tierRank: m.tierRank,
        firstCallLine: m.firstCallLine,
        exact: false,
        line: `  ${m.name}  (ambiguous ${defs.length}: ${preview}${more})${roleTag}`
      });
    }
  }

  resolved.sort((a, b) =>
    a.tierRank - b.tierRank ||
    Number(b.exact) - Number(a.exact) ||
    a.firstCallLine - b.firstCallLine
  );
  return {
    shown: resolved.slice(0, maxCallees).map(r => r.line),
    hidden: Math.max(0, resolved.length - maxCallees),
    exactCount,
    ambigCount,
    filteredObsCount
  };
}

export function dirBucket(rel) {
  const d = path.posix.dirname(rel);
  if (d === '.') return '.';
  return d.split('/').slice(0, 2).join('/');
}

export function balanceByBucket(items, limit) {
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

const DYNAMIC_DISPATCH_IGNORE_METHODS = new Set([
  'push_back', 'emplace_back', 'pop_back', 'begin', 'end', 'cbegin', 'cend', 'rbegin', 'rend',
  'size', 'length', 'empty', 'clear', 'resize', 'reserve', 'capacity', 'data', 'c_str', 'str',
  'find', 'count', 'contains', 'insert', 'emplace', 'erase', 'at', 'front', 'back', 'get', 'set',
  'reset', 'release', 'swap', 'lock', 'unlock', 'try_lock', 'wait', 'notify_one', 'notify_all',
  'push', 'pop', 'top', 'append', 'substr', 'compare', 'close', 'flush', 'eof', 'good', 'fail'
]);

const DISPATCH_RECEIVER_RE = /(?:^|_)(?:traits|vtable|vtbl|ops|op_table|iface|dispatch|impl|backend|hooks|callbacks|handlers|fn_table|funcs|kernel_ops|device_ops|driver|ctx|engine|tbl|table|buft)\b/i;
const DISPATCH_MEMBER_RE = /(?:dot|mul|gemm|gemv|mat|run|exec|call|apply|dispatch|eval|step|forward|backward|kernel|op|fn|func|cb|callback|handler|invoke|process|compute|decode|encode|quant|dequant|norm|attn|proj|to_float|from_float|alloc|get_alloc_size|set_tensor|cpy_tensor)/i;

/**
 * Return true if `lnNo` is itself a sibling definition of `symName` (in `fileSyms`) or a
 * C/C++ prototype declaration line (e.g. header `void quantize_row_q4_K(...);`), so it is
 * never falsely counted as a `direct` caller.
 */
function isFunctionDeclOrSiblingDef(lnText, cleanedText, symName, fileSyms, lnNo) {
  if (Array.isArray(fileSyms) && fileSyms.some(s => s.name === symName && s.line === lnNo)) {
    return true;
  }
  const code = String(cleanedText || lnText || '').trim();
  if (!code) return false;
  if (/^(?:return|if|while|for|switch|else|delete|throw|goto|case|typedef|using)\b/.test(code)) {
    return false;
  }
  const symIdx = code.search(new RegExp(`\\b${escapeRegExp(symName)}\\b`));
  if (symIdx <= 0) return false;
  const before = code.slice(0, symIdx);
  if (/[=?:(,!|&+\-*/%^~]/.test(before.replace(/[*&]/g, ''))) {
    return false;
  }
  const esc = escapeRegExp(symName);
  const protoRe = new RegExp(
    `^(?:(?:extern\\s+"C"\\s+|static|inline|__inline|__forceinline|virtual|explicit|constexpr|consteval|friend|const|volatile|unsigned|signed|struct|enum|class|typename|[A-Z][A-Z0-9_]*_API|[A-Z][A-Z0-9_]*_EXPORT)\\s+)*` +
    `(?:[A-Za-z_][\\w:<>]*\\s*(?:[*&]+\\s*|\\s+))+(?:[A-Za-z_]\\w*::)?${esc}\\s*\\(`
  );
  if (!protoRe.test(code)) return false;
  return /\)\s*(?:const|noexcept|override|final|=\s*0|=\s*default|=\s*delete)*\s*(?:;|\{)?\s*$/.test(code) || /,\s*$/.test(code);
}

/**
 * Classify whether a non-definition line referencing `symName` is a direct call or an
 * indirect runtime registration / FFI binding / table entry / callback reference.
 */
export function classifyCallerUsage(lnText, cleanedText, symName) {
  const esc = escapeRegExp(symName);
  const directRe = new RegExp(`\\b${esc}\\s*(?:<[^;{}()]*>)?\\s*\\(`);
  const codeView = cleanedText || lnText || '';
  if (directRe.test(codeView)) {
    return { kind: 'direct', tag: null };
  }

  const raw = lnText || '';
  if (
    /\bextern\s+"C"/.test(raw) ||
    /#\[(?:pyfunction|pymethods|wasm_bindgen|no_mangle)\b/.test(raw) ||
    /\b[A-Za-z_]\w*\.(?:def|impl|def_static|def_readwrite|def_property)\s*\(/.test(raw) ||
    /\b[A-Z][A-Z0-9_]*_(?:MODULE|LIBRARY|LIBRARY_IMPL|LIBRARY_FRAGMENT|BIND\w*|EXPORT\w*|FN)\s*\(/.test(raw)
  ) {
    return { kind: 'indirect', tag: '[ffi-bind]' };
  }
  const macroRegRe = new RegExp(`\\b[A-Z][A-Z0-9_]{2,}\\s*\\([^;]*\\b${esc}\\b`);
  if (macroRegRe.test(raw)) {
    return { kind: 'indirect', tag: '[macro-reg]' };
  }
  const desigInitRe = new RegExp(`\\.[A-Za-z_]\\w*\\s*=\\s*(?:\\(\\s*[^()\\n]+\\)\\s*)*&?(?:[\\w:]+::)?${esc}\\b`);
  const mapAssignRe = new RegExp(`\\[\\s*['"][^'"]+['"]\\s*\\]\\s*=\\s*(?:[\\w.]+\\.)?${esc}\\b`);
  const dictValRe = new RegExp(`['"][^'"]+['"]\\s*:\\s*(?:[\\w.]+\\.)?${esc}\\b`);
  const addrOfRe = new RegExp(`&\\s*(?:[\\w:]+::)?${esc}\\b`);
  const braceInitRe = new RegExp(`[{,]\\s*(?:\\(\\s*[^()\\n]+\\)\\s*)*&?(?:[\\w:]+::)?${esc}\\s*[,}]`);
  if (desigInitRe.test(raw) || mapAssignRe.test(raw) || dictValRe.test(raw) || addrOfRe.test(raw) || braceInitRe.test(raw)) {
    return { kind: 'indirect', tag: '[table-ref]' };
  }
  return { kind: 'indirect', tag: '[ref]' };
}

/**
 * Scan a symbol's body for runtime-indirect / dynamic dispatch calls that static AST
 * 1-hop callees cannot resolve to a fixed definition.
 */
export function detectDynamicDispatchCalls(bodyLines, codeLinesSlice, langKey, exactCount = 0) {
  const scanLines = Array.isArray(codeLinesSlice) && codeLinesSlice.length === bodyLines.length
    ? codeLinesSlice
    : bodyLines;
  const found = [];
  const seen = new Set();
  const add = (expr) => {
    const norm = String(expr || '').replace(/\s+/g, ' ').trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    found.push(norm);
  };

  const isCpp = langKey === 'cpp' || langKey === 'c';
  const isPyJs = langKey === 'python' || langKey === 'javascript' || langKey === 'typescript' || langKey === 'tsx';
  const isRustGo = langKey === 'rust' || langKey === 'go';

  // For C/C++ functions with a body `{`, skip signature parameter declarations (e.g. `void (*fn)(void)`)
  let inBody = !(isCpp && scanLines.some(l => (l || '').includes('{')));

  for (let i = 0; i < scanLines.length && found.length < 3; i++) {
    let ln = scanLines[i] || '';
    if (!inBody) {
      const braceIdx = ln.indexOf('{');
      if (braceIdx < 0) continue;
      inBody = true;
      ln = ln.slice(braceIdx + 1);
    }
    if (!ln.trim()) continue;

    if (isCpp) {
      let m;
      // 1. Explicit function-pointer deref call: `(*fn_ptr)(...)`
      const fpRe = /\(\s*\*\s*([A-Za-z_]\w*(?:(?:\.|->)[A-Za-z_]\w*)*)\s*\)\s*\(/g;
      while ((m = fpRe.exec(ln)) !== null) {
        add(`(*${m[1]})`);
        if (found.length >= 3) break;
      }
      // 2. Indexed table/array member call: `ops[i].run(...)`, `table[t]->vec_dot(...)`
      const tblRe = /\b([A-Za-z_]\w*\s*\[[^\]\n]+\]\s*(?:\.|->)\s*[A-Za-z_]\w*)\s*\(/g;
      while (found.length < 3 && (m = tblRe.exec(ln)) !== null) {
        add(m[1].replace(/\s*([.\->]+)\s*/g, '$1'));
      }
      // 3. Call-returned pointer dispatch: `fn()->from_float_ref(...)`, `get_traits(t)->to_float(...)`
      const callPtrRe = /\b([A-Za-z_]\w*\s*\([^()\n]*\)\s*->\s*[A-Za-z_]\w*(?:(?:\.|->)[A-Za-z_]\w*)*)\s*\(/g;
      while (found.length < 3 && (m = callPtrRe.exec(ln)) !== null) {
        const expr = m[1].replace(/\s*(->|\.)\s*/g, '$1');
        const lastMem = expr.split(/->|\./).pop();
        if (CALL_IGNORE.has(lastMem) || DYNAMIC_DISPATCH_IGNORE_METHODS.has(lastMem)) continue;
        add(expr);
      }
      // 4. Struct/traits/vtable pointer or chained member call: `type_traits->to_float(...)`, `buft->iface.get_alloc_size(...)`
      const ptrMemRe = /\b([A-Za-z_]\w*(?:->|\.)[A-Za-z_]\w*(?:(?:->|\.)[A-Za-z_]\w*)*)\s*\(/g;
      while (found.length < 3 && (m = ptrMemRe.exec(ln)) !== null) {
        const expr = m[1];
        if (!expr.includes('->') && !/\.(?:iface|ops|vtbl|vtable|traits)\./i.test(expr)) continue;
        const parts = expr.split(/->|\./);
        const rootRecv = parts[0];
        const mem = parts[parts.length - 1];
        const intermediates = parts.slice(0, -1);
        if (rootRecv === 'this' || CALL_IGNORE.has(mem) || DYNAMIC_DISPATCH_IGNORE_METHODS.has(mem)) continue;
        if (intermediates.some(p => DISPATCH_RECEIVER_RE.test(p)) || DISPATCH_MEMBER_RE.test(mem)) {
          add(expr);
        }
      }
      // 5. Runtime dispatch stub call: `add_stub(device_type, ...)`
      const stubRe = /\b([A-Za-z_]\w*_stub)\s*\(/g;
      while (found.length < 3 && (m = stubRe.exec(ln)) !== null) {
        add(m[1]);
      }
    } else if (isPyJs) {
      let m;
      const getAttrRe = /\bgetattr\s*\(([^)\n]+)\)\s*\(/g;
      while ((m = getAttrRe.exec(ln)) !== null) {
        add(`getattr(${m[1].trim()})`);
        if (found.length >= 3) break;
      }
      const idxCallRe = /\b([A-Za-z_]\w*\s*\[[^\]\n]+\])\s*\(/g;
      while (found.length < 3 && (m = idxCallRe.exec(ln)) !== null) {
        add(m[1]);
      }
    } else if (isRustGo && exactCount === 0) {
      let m;
      const fieldCallRe = /\(\s*(self\.[A-Za-z_]\w*)\s*\)\s*\(/g;
      while ((m = fieldCallRe.exec(ln)) !== null) {
        add(`(${m[1]})`);
        if (found.length >= 3) break;
      }
      const dynRe = /\b(dyn\s+[A-Za-z_]\w*)/g;
      while (found.length < 3 && (m = dynRe.exec(ln)) !== null) {
        add(m[1]);
      }
    }
  }
  return found.slice(0, 3);
}

export async function collectTargetedAstCallers(
  root,
  allFiles,
  cache,
  defFile,
  sym,
  maxCallers,
  testGlobs = DEFAULT_TEST_GLOBS,
  options = {}
) {
  const {
    dedupeByOwner = true,
    includeRecursive = false,
    productOnly = false,
    paths = [],
    excludes = []
  } = options;
  const esc = escapeRegExp(sym.name);
  const wordRe = new RegExp(`\\b${esc}\\b`);
  const callRe = new RegExp(`\\b${esc}\\s*\\(`);
  const codeRe = sym.kind === 'method' && sym.name.length <= 3
    ? new RegExp(`(?:\\.|->|::)\\s*${esc}\\b|\\b${esc}\\s*\\(`)
    : wordRe;

  let scopeFiles = allFiles;
  if (paths.length) {
    const normPaths = paths.map(p => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
    scopeFiles = scopeFiles.filter(f => normPaths.some(p => f === p || f.startsWith(`${p}/`)));
  }
  if (excludes.length) {
    scopeFiles = scopeFiles.filter(f => !excludes.some(ex => f.includes(ex)));
  }

  const matchedFiles = prefilterFiles(root, scopeFiles, [sym.name], { wordBoundary: true, ignoreCase: false });

  const prodFiles = [];
  const testFiles = [];
  const docFiles = [];
  for (const rel of matchedFiles) {
    const cls = classifyFile(rel, testGlobs);
    if (cls === 'doc') {
      if (!productOnly) docFiles.push({ bucket: dirBucket(rel), rel });
    } else if (cls === 'test') {
      if (!productOnly) testFiles.push({ bucket: dirBucket(rel), rel });
    } else {
      prodFiles.push({ bucket: dirBucket(rel), rel });
    }
  }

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
    const cls = classifyFile(rel, testGlobs);
    const hasAst = isCodeFile(rel);
    const lines = text.split(/\r?\n/);

    const rawHits = [];
    for (let i = 0; i < lines.length; i++) {
      const lnNo = i + 1;
      if (rel === defFile && lnNo >= sym.line && lnNo <= sym.end_line) {
        if (!includeRecursive || lnNo === sym.line) continue;
        if (callRe.test(lines[i]) && !/^\s*(?:export\s+)?(?:async\s+)?(?:function|def|fn|virtual|static|public|private|protected)\b/.test(lines[i])) {
          rawHits.push([lnNo, lines[i]]);
        }
        continue;
      }
      if (hasAst ? codeRe.test(lines[i]) : wordRe.test(lines[i])) rawHits.push([lnNo, lines[i]]);
    }
    if (!rawHits.length) continue;

    const bKey = dirBucket(rel);
    let hitLines = rawHits.map(([lnNo, lnText]) => [lnNo, lnText, lnText]);
    let fileSyms = null;

    if (hasAst && astParsedFiles < astFileCap) {
      astParsedFiles++;
      const info = await cache.get(rel, { includeCodeLines: true });
      fileSyms = info.symbols;
      if (info.codeLines) {
        hitLines = rawHits
          .map(([lnNo, lnText]) => [lnNo, lnText, info.codeLines[lnNo - 1] || ''])
          .filter(([, , cleaned]) => cleaned && codeRe.test(cleaned));
      }
    }
    if (!hitLines.length) continue;

    const bucketArr = cls === 'doc' ? docCallers : cls === 'test' ? testCallers : productCallers;
    for (const [lnNo, lnText, cleaned] of hitLines) {
      if (hasAst && isFunctionDeclOrSiblingDef(lnText, cleaned, sym.name, fileSyms, lnNo)) {
        continue;
      }
      totalHits++;
      const owner = fileSyms ? (enclosingSymbol(fileSyms, lnNo) || '(top-level)') : '(lexical)';
      const usage = hasAst ? classifyCallerUsage(lnText, cleaned, sym.name) : { kind: 'direct', tag: null };
      const isTopLevelIndirect = usage.kind === 'indirect' && owner === '(top-level)';
      const key = (dedupeByOwner && !isTopLevelIndirect) ? `${rel}::${owner}` : `${rel}:${lnNo}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let snippet = lnText.trim();
      if (snippet.length > 90) snippet = `${snippet.slice(0, 89)}…`;
      const tagCol = usage.tag ? `  ${usage.tag}` : '';
      const row = `  ${rel}:${lnNo}  [${owner}]${tagCol}  ${snippet}`;
      bucketArr.push({ bucket: bKey, row, kind: usage.kind, tag: usage.tag });
      if (cls !== 'doc' && cls !== 'test') {
        bucketCounts.set(bKey, (bucketCounts.get(bKey) || 0) + 1);
      }
    }
  }

  const pickedProd = balanceByBucket(productCallers, maxCallers);
  const remAfterProd = Math.max(0, maxCallers - pickedProd.length);
  const pickedTest = balanceByBucket(testCallers, remAfterProd);
  const remAfterTest = Math.max(0, remAfterProd - pickedTest.length);
  const pickedDoc = docCallers.slice(0, remAfterTest);
  const allPicked = [...pickedProd, ...pickedTest, ...pickedDoc];
  const shown = allPicked.map(x => x.row);
  const indirectShown = allPicked.filter(x => x.kind === 'indirect').map(x => x.row);
  const allItems = [...productCallers, ...testCallers, ...docCallers];
  const directCount = allItems.filter(x => x.kind === 'direct').length;
  const indirectCount = allItems.filter(x => x.kind === 'indirect').length;
  const productDirectCount = productCallers.filter(x => x.kind === 'direct').length;
  const productIndirectCount = productCallers.filter(x => x.kind === 'indirect').length;
  const uniqueTotal = productCallers.length + testCallers.length + docCallers.length;
  const topBuckets = [...bucketCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6);

  return {
    shown,
    indirectShown,
    uniqueTotal,
    productCount: productCallers.length,
    testCount: testCallers.length,
    docCount: docCallers.length,
    directCount,
    indirectCount,
    productDirectCount,
    productIndirectCount,
    topBuckets,
    hidden: Math.max(0, uniqueTotal - shown.length),
    totalHits
  };
}
