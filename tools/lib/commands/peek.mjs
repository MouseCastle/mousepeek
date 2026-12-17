import path from 'path';
import {
  BODY_LINES,
  CLASS_OUTLINE_HEAD_LINES,
  CLASS_OUTLINE_MAX_MEMBERS,
  CLASS_OUTLINE_THRESHOLD,
  MAX_PEEK_TARGETS,
  PEEK_MAX_CHARS,
  langKeyForFile
} from '../constants.mjs';
import { collectFiles, readText } from '../config-fs.mjs';
import { LazyAstCache } from '../cache-state.mjs';
import {
  die,
  formatBodyLines,
  formatSymbolRow,
  formatUncertaintyLine,
  sliceByCharBudget
} from '../format.mjs';
import {
  collectTargetedAstCallers,
  detectDynamicDispatchCalls,
  resolveAstCallees,
  resolveSymbolTargets
} from '../symbols.mjs';

const CPP_HEADER_EXT_RE = /\.(?:h|hpp|hh|hxx|cuh|inl)$/i;

async function hasNearbyTokenPasteOrXMacro(rel, fileInfo, every, cache) {
  if (fileInfo?.uncertainty?.hasTokenPaste || fileInfo?.uncertainty?.hasXMacro) return true;
  const dir = path.posix.dirname(rel);
  const siblings = every.filter(f => f !== rel && path.posix.dirname(f) === dir && CPP_HEADER_EXT_RE.test(f)).slice(0, 4);
  for (const sib of siblings) {
    const si = await cache.get(sib);
    if (si?.uncertainty?.hasTokenPaste || si?.uncertainty?.hasXMacro) return true;
  }
  return false;
}

export async function cmdPeek(root, cfg, targets, { maxCallers = null, maxCallees = null, bodyLines = null, includeSinkCallees = false, sharedCache = null } = {}) {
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
  const cache = sharedCache || new LazyAstCache(root);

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

      const fileInfo = await cache.get(rel, { includeCodeLines: true });
      const langKey = langKeyForFile(rel);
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
          rawBodyOut.push(formatSymbolRow(m, { includeBases: false }));
        }
        if (childMembers.length > CLASS_OUTLINE_MAX_MEMBERS) {
          rawBodyOut.push(`  ... +${childMembers.length - CLASS_OUTLINE_MAX_MEMBERS} more members`);
        }
        rawBodyOut.push(`  (member detail: peek ${rel}::${sym.qualname}::<member> | full body: --body-lines ${Math.min(bodySlice.length, BODY_LINES)})`);
      } else {
        rawBodyOut = formatBodyLines(sym.line, bodySlice, rel, effBodyLines);
      }

      const bodyCharCap = Math.max(600, Math.floor(targetBudget * (effCallers > 0 ? 0.58 : 0.8)));
      const bodySliced = sliceByCharBudget(rawBodyOut, bodyCharCap, { minItems: 6 });
      for (const ln of bodySliced.kept) pushLine(ln);
      if (bodySliced.cutIndex !== -1) {
        const nextLineNo = sym.line + bodySliced.cutIndex;
        pushLine(`  ... (truncated for output budget; continue with: body ${rel}:${nextLineNo}-${sym.end_line})`);
      }

      const callees = effCallees > 0
        ? await resolveAstCallees(root, cfg, rel, sym, fileInfo, every, cache, effCallees, { includeSinkCallees })
        : { shown: [], hidden: 0, exactCount: 0, ambigCount: 0, filteredObsCount: 0 };
      let calleesExtraHidden = 0;
      if (callees.shown.length) {
        const calleeHeader = '\n### 1-hop callees (AST project calls)';
        const calleeCap = Math.max(250, Math.floor((targetBudget - usedChars) * (effCallers > 0 ? 0.38 : 0.85)));
        const calleeSliced = sliceByCharBudget(callees.shown, calleeCap, {
          minItems: 2,
          initialChars: calleeHeader.length + 1
        });
        calleesExtraHidden = calleeSliced.hidden;
        if (calleeSliced.kept.length) {
          pushLine(calleeHeader);
          for (const ln of calleeSliced.kept) pushLine(ln);
        }
      }
      if (effCallees > 0 && callees.filteredObsCount > 0 && !includeSinkCallees) {
        pushLine(`# filtered-sinks: ${callees.filteredObsCount} logging/assert calls hidden (pass --all-callees to include)`);
      }
      if (effCallees > 0) {
        const bodyCodeSlice = Array.isArray(fileInfo.codeLines)
          ? fileInfo.codeLines.slice(sym.line - 1, sym.end_line)
          : null;
        const dynCallees = detectDynamicDispatchCalls(bodySlice, bodyCodeSlice, langKey, callees.exactCount);
        if (dynCallees.length > 0) {
          pushLine(`# dynamic-callees: dispatches via runtime lookup/pointer (e.g. ${dynCallees.join(', ')})`);
        }
      }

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
          const callerHeader = callers.directCount === 0 && callers.indirectShown.length > 0
            ? '\n### Indirect registrations & bindings (runtime-dispatched)'
            : '\n### 1-hop callers (product-first | deduplicated refs)';
          const callerSliced = sliceByCharBudget(callers.shown, callersBudget, {
            minItems: callersBudget < 200 ? 0 : 2,
            initialChars: callerHeader.length + 1
          });
          if (callerSliced.kept.length) {
            pushLine(callerHeader);
            for (const ln of callerSliced.kept) pushLine(ln);
          }
          const hiddenCallers = callers.uniqueTotal - callerSliced.kept.length;
          const moreCallers = hiddenCallers > 0 ? `, +${hiddenCallers} hidden` : '';
          const prodBreakdown = (callers.productIndirectCount || 0) > 0
            ? ` (direct ${callers.productDirectCount}, indirect ${callers.productIndirectCount})`
            : '';
          pushLine(
            `\n# summary: callers product ${callers.productCount}${prodBreakdown} / test ${callers.testCount} / docs ${callers.docCount} ` +
            `(lexical ${callers.totalHits} lines${moreCallers}) | ${calleesSummary} | ` +
            `full lexical check: refs ${sym.name}`
          );
          if (hiddenCallers > 0 && callers.topBuckets.length >= 2) {
            const dist = callers.topBuckets.map(([b, cnt]) => `${b}(${cnt})`).join(', ');
            pushLine(`# callers distribution (top ${callers.topBuckets.length} product dirs): ${dist}`);
          }
          if ((langKey === 'cpp' || langKey === 'c') && callers.productCount === 0 && callers.testCount === 0) {
            if (await hasNearbyTokenPasteOrXMacro(rel, fileInfo, every, cache)) {
              pushLine('# uncertainty: 0 static callers, but token-pasting/X-macro patterns (## / .def) exist — verify macro-expanded call sites before removing.');
            }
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
