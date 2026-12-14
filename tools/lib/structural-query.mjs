import path from 'path';
import { OUTPUT_MAX_CHARS, isCodeFile } from './constants.mjs';
import {
  classifyFile,
  collectFiles,
  escapeRegExp,
  isExcludedPath,
  matchGlobs,
  prefilterMatchingFiles,
  readText
} from './config-fs.mjs';
import { LazyAstCache } from './cache-state.mjs';
import { die } from './format.mjs';

const MAX_STRUCTURAL_FILES = 260;
const MAX_SUBCLASS_DEPTH = 4;

const KIND_ALIASES = new Map([
  ['class', 'class'],
  ['struct', 'struct'],
  ['interface', 'interface'],
  ['iface', 'interface'],
  ['trait', 'trait'],
  ['impl', 'impl'],
  ['enum', 'enum'],
  ['type', 'type'],
  ['typedef', 'type'],
  ['fn', 'func'],
  ['func', 'func'],
  ['function', 'func'],
  ['method', 'method'],
  ['meth', 'method']
]);

const GENERIC_EXPANSION_BLOCK = new Set([
  'Object', 'object', 'Base', 'Model', 'Mixin', 'Node', 'Item', 'Error', 'Exception',
  'Test', 'TestCase', 'Handler', 'Service', 'Client', 'Server', 'Config', 'State',
  'Context', 'Manager', 'Factory', 'Builder', 'Visitor', 'Iterator', 'Protocol', 'ABC'
]);

export function parseKinds(rawKinds) {
  const out = new Set();
  for (const raw of rawKinds || []) {
    for (const seg of String(raw).split(',')) {
      const k = seg.trim().toLowerCase();
      if (!k) continue;
      const mapped = KIND_ALIASES.get(k);
      if (!mapped) {
        die(`Unknown --kind value '${seg.trim()}'. Valid kinds: class, struct, interface, trait, impl, enum, type, func (fn), method.`);
      }
      out.add(mapped);
    }
  }
  return out;
}

export function parseSubclassTargets(rawList) {
  const out = [];
  const seen = new Set();
  for (const raw of rawList || []) {
    for (const seg of String(raw).split(',')) {
      const cleaned = seg.trim().replace(/<[^<>]*>/g, '').replace(/\[[^\]]*\]/g, '').trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

function normalizeBaseToken(raw) {
  const stripped = String(raw || '')
    .replace(/<[^<>]*>/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+/g, '')
    .trim();
  const tail = stripped.split(/(?:::|\.)/).pop() || stripped;
  return { full: stripped, tail };
}

function collectAsAliases(block, targetMap, alsoMap = null) {
  const asRe = /\b([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)\b/g;
  let m;
  while ((m = asRe.exec(block)) !== null) {
    if (m[1] !== m[2]) {
      targetMap.set(m[2], m[1]);
      if (alsoMap) alsoMap.set(m[2], m[1]);
    }
  }
}

function extractImportAliases(text) {
  const local = new Map();
  const exportable = new Map();
  if (!text) return { local, exportable };

  // 1. Scoped `as` aliases ONLY inside import / from / export / use statements
  //    (avoids false positives on TS/Rust casts like `expr as TargetType` or Python `with/except ... as`).
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue;

    const isImport = /^(?:import|from)\b/.test(trimmed);
    const isExport = /^export\s+(?:type\s+)?(?:\*|\{)/.test(trimmed);
    const useMatch = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?use\b/);
    if (!isImport && !isExport && !useMatch) continue;

    let block = trimmed;
    let paren = (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length;
    let brace = (trimmed.match(/\{/g) || []).length - (trimmed.match(/\}/g) || []).length;
    let needsMore = paren > 0 || brace > 0 || trimmed.endsWith('\\') || (Boolean(useMatch) && !trimmed.includes(';'));

    let steps = 0;
    while (needsMore && i + 1 < lines.length && steps < 40) {
      i++;
      steps++;
      const next = lines[i].trim();
      block += ' ' + next;
      paren += (next.match(/\(/g) || []).length - (next.match(/\)/g) || []).length;
      brace += (next.match(/\{/g) || []).length - (next.match(/\}/g) || []).length;
      needsMore = paren > 0 || brace > 0 || next.endsWith('\\') || (Boolean(useMatch) && !next.includes(';'));
    }

    const isPublicReexport = isExport || Boolean(useMatch && useMatch[1]);
    collectAsAliases(block, local, isPublicReexport ? exportable : null);
  }

  // 2. Explicit type aliases: C++ `using Alias = Target;`, C/C++ `typedef Target Alias;`,
  //    and TS/Rust `(export|pub)? type Alias = Target;`.
  const usingRe = /^\s*using\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z_][\w:<>]*)\s*;/gm;
  let m;
  while ((m = usingRe.exec(text)) !== null) {
    if (m[1] !== m[2]) {
      local.set(m[1], m[2]);
      exportable.set(m[1], m[2]);
    }
  }
  const typedefRe = /^\s*typedef\s+([A-Za-z_][\w:<>]*)\s+([A-Za-z_]\w*)\s*;/gm;
  while ((m = typedefRe.exec(text)) !== null) {
    if (m[1] !== m[2]) {
      local.set(m[2], m[1]);
      exportable.set(m[2], m[1]);
    }
  }
  const typeRe = /^\s*(export\s+|pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z_][\w.:<>]*)\s*;/gm;
  while ((m = typeRe.exec(text)) !== null) {
    if (m[2] !== m[3]) {
      local.set(m[2], m[3]);
      if (m[1]) exportable.set(m[2], m[3]);
    }
  }

  return { local, exportable };
}

function baseMatchesName(rawBase, targetName, ignoreCase, aliasMap = null) {
  const b = normalizeBaseToken(rawBase);
  const t = normalizeBaseToken(targetName);
  if (!b.full || !t.full) return false;
  const checkPair = (bf, bt) => {
    if (ignoreCase) {
      const bfl = bf.toLowerCase();
      const btl = bt.toLowerCase();
      const tfl = t.full.toLowerCase();
      const ttl = t.tail.toLowerCase();
      return bfl === tfl || btl === ttl || bfl.endsWith(`.${tfl}`) || bfl.endsWith(`::${tfl}`);
    }
    return bf === t.full || bt === t.tail || bf.endsWith(`.${t.full}`) || bf.endsWith(`::${t.full}`);
  };
  if (checkPair(b.full, b.tail)) return true;
  if (aliasMap && aliasMap.size) {
    const resolved = aliasMap.get(b.tail) || aliasMap.get(b.full);
    if (resolved) {
      const rb = normalizeBaseToken(resolved);
      if (checkPair(rb.full, rb.tail)) return true;
    }
  }
  return false;
}

function buildNameMatcher(words, { substring, ignoreCase, regex, andMode }) {
  if (!words.length) return () => true;
  const flags = ignoreCase ? 'i' : '';
  const patterns = words.map(w => {
    if (regex) {
      try {
        return new RegExp(w, flags);
      } catch (err) {
        die(`Invalid regex pattern (${w}): ${err.message}`);
      }
    }
    const esc = escapeRegExp(w);
    if (substring) return new RegExp(esc, flags);
    const startWord = /^\w/.test(w) ? '\\b' : '';
    const endWord = /\w$/.test(w) ? '\\b' : '';
    return new RegExp(`${startWord}${esc}${endWord}`, flags);
  });
  return (sym) => {
    const hay = `${sym.name} ${sym.qualname}`;
    return andMode && patterns.length > 1
      ? patterns.every(re => re.test(hay))
      : patterns.some(re => re.test(hay));
  };
}

function orderCodeFiles(files, testGlobs, noTests) {
  const buckets = { product: [], test: [], generated: [] };
  for (const rel of files) {
    if (!isCodeFile(rel)) continue;
    const cls = classifyFile(rel, testGlobs);
    if (cls === 'doc') continue;
    if (cls === 'test' && noTests) continue;
    buckets[cls].push(rel);
  }
  buckets.product.sort();
  buckets.test.sort();
  buckets.generated.sort();
  return [...buckets.product, ...buckets.test, ...buckets.generated];
}

export async function cmdStructuralRefs(root, cfg, words, opts) {
  const {
    limit = 80,
    substring = false,
    ignoreCase = false,
    effectivePaths = [],
    effectiveExcludes = [],
    noTests = false,
    andMode = false,
    regex = false,
    beforeContext = 0,
    afterContext = 0,
    filesOnly = false,
    countOnly = false,
    subclasses = [],
    kinds = [],
    sharedCache = null
  } = opts;

  const kindSet = parseKinds(kinds);
  const subclassTargets = parseSubclassTargets(subclasses);
  const uniqueWords = [...new Set(words)].slice(0, 12);
  const matchSymName = buildNameMatcher(uniqueWords, { substring, ignoreCase, regex, andMode });
  const testGlobs = cfg.classify.test;
  const excludeGlobs = cfg.classify.exclude;

  const filterRepoRel = (rel) => {
    if (!rel || !isCodeFile(rel) || isExcludedPath(rel)) return false;
    if (excludeGlobs.length && matchGlobs(rel, excludeGlobs)) return false;
    return true;
  };

  const matchesOutputScope = (rel) => {
    if (effectivePaths.length && !effectivePaths.some(p => rel === p || rel.startsWith(`${p}/`))) return false;
    if (effectiveExcludes.length) {
      const low = rel.toLowerCase();
      if (effectiveExcludes.some(ex => low.includes(ex))) return false;
    }
    return true;
  };

  const filterRel = (rel) => filterRepoRel(rel) && matchesOutputScope(rel);

  let allCodeCache = null;
  const getAllCodeFiles = (scoped = true) => {
    if (!allCodeCache) {
      allCodeCache = orderCodeFiles(
        collectFiles(root, cfg).filter(filterRepoRel),
        testGlobs,
        noTests
      );
    }
    return scoped ? allCodeCache.filter(matchesOutputScope) : allCodeCache;
  };

  const cache = sharedCache || new LazyAstCache(root);
  const matches = [];
  let scannedFiles = 0;
  let skippedFiles = 0;

  if (subclassTargets.length > 0) {
    const parsedByFile = new Map();
    const aliasesByFile = new Map();
    const foundKeys = new Set();
    const expandedNames = new Set();
    let frontier = new Map();
    for (const t of subclassTargets) {
      frontier.set(t, { depth: 0, via: null });
    }

    for (let hop = 0; hop < MAX_SUBCLASS_DEPTH && frontier.size > 0; hop++) {
      const toSearch = [...frontier.keys()].filter(n => !expandedNames.has(n));
      if (!toSearch.length) break;
      for (const n of toSearch) expandedNames.add(n);

      const searchTokens = [...new Set(toSearch.map(n => normalizeBaseToken(n).tail).filter(Boolean))];
      // Expand transitive inheritance across the full repo so intermediate ancestors outside `--path`
      // still propagate to subclasses inside `--path`; apply `--path`/`--exclude` when collecting output.
      const fastHits = prefilterMatchingFiles(root, searchTokens, {
        wordBoundary: true,
        ignoreCase,
        andMode: false,
        regex: false,
        paths: []
      });
      const candidatePool = fastHits !== null
        ? orderCodeFiles([...fastHits].filter(filterRepoRel), testGlobs, noTests)
        : getAllCodeFiles(false);

      const newFiles = candidatePool.filter(rel => !parsedByFile.has(rel));
      const budgetLeft = Math.max(0, MAX_STRUCTURAL_FILES - scannedFiles);
      const toParse = newFiles.slice(0, budgetLeft);
      if (newFiles.length > toParse.length) skippedFiles += (newFiles.length - toParse.length);

      for (const rel of toParse) {
        scannedFiles++;
        const info = await cache.get(rel);
        parsedByFile.set(rel, info.symbols || []);
        aliasesByFile.set(rel, extractImportAliases(readText(root, rel)));
      }

      const nextFrontier = new Map();
      const checkTargets = [...frontier.entries()];
      for (const [rel, syms] of parsedByFile.entries()) {
        const cls = classifyFile(rel, testGlobs);
        const aliasInfo = aliasesByFile.get(rel);
        const aliasMap = aliasInfo ? aliasInfo.local : null;
        for (const sym of syms) {
          if (!Array.isArray(sym.bases) || !sym.bases.length) continue;
          let matchedParent = null;
          let parentInfo = null;
          for (const [tName, tInfo] of checkTargets) {
            if (sym.bases.some(b => baseMatchesName(b, tName, ignoreCase, aliasMap))) {
              matchedParent = tName;
              parentInfo = tInfo;
              break;
            }
          }
          if (!matchedParent) continue;

          const key = `${rel}:${sym.line}:${sym.qualname}`;
          const depth = parentInfo.depth + 1;
          const via = parentInfo.via || (parentInfo.depth > 0 ? matchedParent : null);
          if (!foundKeys.has(key)) {
            foundKeys.add(key);
            const passesKind = !kindSet.size || kindSet.has(sym.kind);
            const passesWord = matchSymName(sym);
            if (passesKind && passesWord && matchesOutputScope(rel)) {
              matches.push({ rel, cls, sym, depth, via });
            }
          }
          if (
            depth < MAX_SUBCLASS_DEPTH &&
            sym.name &&
            sym.name.length >= 3 &&
            !GENERIC_EXPANSION_BLOCK.has(sym.name) &&
            !expandedNames.has(sym.name) &&
            !nextFrontier.has(sym.name)
          ) {
            nextFrontier.set(sym.name, { depth, via: null });
          }
        }
        // Propagate cross-file exportable type aliases (e.g., C++ `using MyBase = Target;`,
        // `typedef`, TS `export type` / `export { ... as ... }`, Rust `pub use` / `pub type`).
        if (aliasInfo && aliasInfo.exportable.size) {
          for (const [aliasName, targetRaw] of aliasInfo.exportable.entries()) {
            if (
              !aliasName ||
              aliasName.length < 3 ||
              GENERIC_EXPANSION_BLOCK.has(aliasName) ||
              expandedNames.has(aliasName) ||
              nextFrontier.has(aliasName)
            ) continue;
            for (const [tName, tInfo] of checkTargets) {
              if (baseMatchesName(targetRaw, tName, ignoreCase, aliasMap)) {
                nextFrontier.set(aliasName, { depth: tInfo.depth, via: aliasName });
                break;
              }
            }
          }
        }
      }
      frontier = nextFrontier;
    }
  } else {
    let candidatePool;
    if (uniqueWords.length > 0) {
      const fastHits = prefilterMatchingFiles(root, uniqueWords, {
        wordBoundary: !substring,
        ignoreCase,
        andMode,
        regex,
        paths: effectivePaths
      });
      candidatePool = fastHits !== null
        ? orderCodeFiles([...fastHits].filter(filterRel), testGlobs, noTests)
        : getAllCodeFiles();
    } else {
      candidatePool = getAllCodeFiles();
    }

    const toParse = candidatePool.slice(0, MAX_STRUCTURAL_FILES);
    skippedFiles = Math.max(0, candidatePool.length - toParse.length);

    for (const rel of toParse) {
      scannedFiles++;
      const cls = classifyFile(rel, testGlobs);
      const { symbols } = await cache.get(rel);
      for (const sym of symbols) {
        if (kindSet.size && !kindSet.has(sym.kind)) continue;
        if (!matchSymName(sym)) continue;
        matches.push({ rel, cls, sym, depth: 0, via: null });
      }
    }
  }

  cache.flush();

  const bucketRank = { product: 0, test: 1, generated: 2, doc: 3 };
  matches.sort((a, b) =>
    (bucketRank[a.cls] ?? 9) - (bucketRank[b.cls] ?? 9) ||
    a.depth - b.depth ||
    a.rel.localeCompare(b.rel) ||
    a.sym.line - b.sym.line
  );

  const fileCounts = new Map();
  const fileCls = new Map();
  const dirCounts = new Map();
  const bucketFileCounts = { product: 0, test: 0, generated: 0, doc: 0 };
  for (const m of matches) {
    if (!fileCounts.has(m.rel)) {
      fileCls.set(m.rel, m.cls);
      bucketFileCounts[m.cls] = (bucketFileCounts[m.cls] || 0) + 1;
    }
    fileCounts.set(m.rel, (fileCounts.get(m.rel) || 0) + 1);
    const d = path.posix.dirname(m.rel);
    dirCounts.set(d, (dirCounts.get(d) || 0) + 1);
  }

  const labelParts = [];
  if (subclassTargets.length) labelParts.push(`subclasses:${subclassTargets.join(',')}`);
  if (uniqueWords.length) labelParts.push(uniqueWords.join(andMode ? ' & ' : ' | '));
  if (!labelParts.length) labelParts.push('*');
  const label = labelParts.join(' ');

  const meta = [];
  if (subclassTargets.length) meta.push('subclasses');
  else meta.push('defs');
  if (kindSet.size) meta.push(`kind: ${[...kindSet].join(',')}`);
  if (effectivePaths.length) meta.push(`path: ${effectivePaths.join(', ')}`);
  if (effectiveExcludes.length) meta.push(`exclude: ${effectiveExcludes.join(', ')}`);
  if (noTests) meta.push('no-tests');
  if (regex) meta.push('regex');
  if (filesOnly) meta.push('files');
  else if (countOnly) meta.push('count');
  const metaStr = ` [${meta.join(', ')}]`;

  const charBudget = OUTPUT_MAX_CHARS - 460;
  let usedChars = 0;
  let printed = 0;
  let truncatedByBudget = false;
  let truncatedByLimit = false;

  if (filesOnly || countOnly) {
    const fileRows = [...fileCounts.entries()].map(([rel, count]) => ({
      rel,
      count,
      cls: fileCls.get(rel) || 'product'
    }));
    fileRows.sort((a, b) =>
      (bucketRank[a.cls] ?? 9) - (bucketRank[b.cls] ?? 9) ||
      (countOnly ? b.count - a.count : 0) ||
      a.rel.localeCompare(b.rel)
    );
    for (const r of fileRows) {
      if (printed >= limit) {
        truncatedByLimit = true;
        break;
      }
      const line = countOnly ? `${r.rel}:${r.count}  [${r.cls}]` : r.rel;
      if (usedChars + line.length + 1 > charBudget && printed >= 10) {
        truncatedByBudget = true;
        break;
      }
      console.log(line);
      usedChars += line.length + 1;
      printed++;
    }
    const bucketSummary = `${bucketFileCounts.product} product, ${bucketFileCounts.test} test, ${bucketFileCounts.generated} generated`;
    const note = truncatedByBudget
      ? ` | showing top ${printed} files within ${OUTPUT_MAX_CHARS}-char budget`
      : truncatedByLimit ? ` | showing top ${limit} files (adjust with --limit)` : '';
    console.log(`\n# refs '${label}'${metaStr}: ${matches.length} defs (${fileCounts.size} files: ${bucketSummary})${note}`);
  } else {
    const hasCtx = beforeContext > 0 || afterContext > 0;
    for (const m of matches) {
      if (printed >= limit) {
        truncatedByLimit = true;
        break;
      }
      const baseTag = Array.isArray(m.sym.bases) && m.sym.bases.length ? ` : ${m.sym.bases.join(', ')}` : '';
      const viaTag = m.via ? `  (via ${m.via})` : '';
      const docTag = m.sym.doc ? `  # ${m.sym.doc.slice(0, 60)}` : '';
      const span = m.sym.end_line > m.sym.line ? `${m.sym.line}-${m.sym.end_line}` : `${m.sym.line}`;
      const row = `${m.rel}:${span}  [${m.sym.kind}]  ${m.sym.qualname}${baseTag}${viaTag}${docTag}`;

      const blockLines = [row];
      if (hasCtx) {
        const text = readText(root, m.rel);
        if (text !== null) {
          const allLines = text.split(/\r?\n/);
          const startIdx = Math.max(0, m.sym.line - 1 - beforeContext);
          const endIdx = Math.min(allLines.length - 1, m.sym.line - 1 + afterContext);
          for (let idx = startIdx; idx <= endIdx; idx++) {
            const sep = idx === m.sym.line - 1 ? ':' : '-';
            let body = allLines[idx];
            if (body.length > 140) body = `${body.slice(0, 139)}…`;
            blockLines.push(`  ${m.rel}${sep}${idx + 1}${sep}  ${body}`);
          }
        }
      }
      const blockStr = blockLines.join('\n');
      if (usedChars + blockStr.length + 1 > charBudget && printed >= 10) {
        truncatedByBudget = true;
        break;
      }
      console.log(blockStr);
      usedChars += blockStr.length + 1;
      printed++;
    }

    let note = '';
    if (truncatedByBudget) note = ` | showing top ${printed} defs within ${OUTPUT_MAX_CHARS}-char budget (narrow with --path/--exclude/--kind)`;
    else if (truncatedByLimit) note = ` | showing top ${limit} defs (adjust with --limit or --path)`;
    console.log(`\n# refs '${label}'${metaStr}: ${matches.length} defs (${fileCounts.size} files)${note}`);

    if ((truncatedByBudget || truncatedByLimit) && dirCounts.size >= 2) {
      const topDirs = [...dirCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 8)
        .map(([d, n]) => `${d}(${n})`)
        .join(', ');
      const moreDirs = dirCounts.size > 8 ? ` +${dirCounts.size - 8} dirs` : '';
      console.log(`# dir distribution: ${topDirs}${moreDirs} -> narrow with --path <dir>`);
    }
  }

  if (skippedFiles > 0) {
    console.log(`# note: AST-scanned ${scannedFiles} files (${skippedFiles} remaining skipped for safety cap; narrow with --path or a pattern)`);
  }
}
