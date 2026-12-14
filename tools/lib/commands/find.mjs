import path from 'path';
import {
  BODY_LINES,
  INLINE_SHORT_LINES,
  LISTED_DOCS,
  MODES,
  OUTPUT_MAX_CHARS,
  TREE_CHAR_BUDGET,
  isCodeFile
} from '../constants.mjs';
import {
  collectFiles,
  countFilesByWord,
  matchGlobs,
  normalizeRelPath,
  readText
} from '../config-fs.mjs';
import { LazyAstCache, consumeStep, loadState, saveState } from '../cache-state.mjs';
import {
  die,
  emitBudgetedBody,
  formatSymbolRow,
  formatUncertaintyLine,
  sliceByCharBudget
} from '../format.mjs';
import { resolveSymbolTargets } from '../symbols.mjs';
import { findMarkdownSection } from '../../_ast.mjs';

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

export function cmdFindStart(root, cfg, words, modeOverride, session = 'default') {
  const mode = modeOverride || cfg.find.mode;
  if (!MODES[mode]) die(`[find] mode must be one of ${Object.keys(MODES).join(', ')}; got: ${mode}`);

  saveState(root, { mode, skeleton: 0, body: 0 }, session);
  const limit = MODES[mode];
  console.log(`# mousepeek find start | ${mode} mode (skeleton ${limit.skeleton}/${limit.skeletonRounds} rounds, body ${limit.body}/${limit.bodyRounds} rounds)\n`);

  const every = collectFiles(root, cfg, { allText: true });
  const testGlobs = cfg.classify.test;
  const byDir = new Map();
  for (const rel of every) {
    const d = path.posix.dirname(rel);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(rel);
  }

  const hits = words.length ? countFilesByWord(root, every, words) : [];
  const matchedDirs = new Set();
  if (words.length) {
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

export async function cmdFindSkeleton(
  root,
  files,
  { noInline = false, session = 'default', defaultMode = 'base', sharedCache = null, enforceRoundLimit = true } = {}
) {
  if (enforceRoundLimit) {
    const refused = consumeStep(root, 'skeleton', files, session, defaultMode);
    if (refused) die(refused);
  } else if (!files.length) {
    die('No targets passed to skeleton.');
  } else if (files.length > 20) {
    die(`skeleton accepts at most 20 items per call, got ${files.length}. Narrow candidates and retry.`);
  }

  const cache = sharedCache || new LazyAstCache(root);
  let remainingBudget = OUTPUT_MAX_CHARS;

  for (let fi = 0; fi < files.length; fi++) {
    const filesLeft = files.length - fi;
    const fileBudget = Math.max(900, Math.floor(remainingBudget / filesLeft));
    const rel = normalizeRelPath(files[fi]);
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
          const rows = symbols.map(sym => formatSymbolRow(sym));
          const { kept, hidden } = sliceByCharBudget(rows, fileBudget - 180, {
            minItems: 8,
            initialChars: outLines[0].length + 1
          });
          outLines.push(...kept);
          if (hidden > 0) {
            outLines.push(
              `  ... (+${hidden} symbols omitted for output budget | narrow with: refs --path ${rel} <word> or peek ${rel}::<symbol>)`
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

export async function cmdFindBody(
  root,
  cfg,
  targets,
  { session = 'default', sharedCache = null, enforceRoundLimit = true } = {}
) {
  if (enforceRoundLimit) {
    const refused = consumeStep(root, 'body', targets, session, cfg?.find?.mode || 'base');
    if (refused) die(refused);
  } else if (!targets.length) {
    die('No targets passed to body.');
  } else if (targets.length > 30) {
    die(`body accepts at most 30 items per call, got ${targets.length}. Narrow candidates and retry.`);
  }

  let allFiles = null;
  const ensureFiles = () => {
    if (!allFiles) allFiles = collectFiles(root, cfg);
    return allFiles;
  };
  const cache = sharedCache || new LazyAstCache(root);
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

    const hashIdx = item.indexOf('#');
    if (hashIdx > 0) {
      const rel = normalizeRelPath(item.slice(0, hashIdx));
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

    const spanM = item.match(/^(.+):(\d+)-(\d+)$/);
    if (spanM) {
      const rel = normalizeRelPath(spanM[1]);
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

export function cmdFindLimits(root, cfg, { session = 'default' } = {}) {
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
