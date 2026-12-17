import { OUTPUT_MAX_CHARS, isCodeFile } from '../constants.mjs';
import { collectFiles, matchGlobs, readText, runGit, toPosixRel } from '../config-fs.mjs';
import { LazyAstCache } from '../cache-state.mjs';
import { die, sliceByCharBudget } from '../format.mjs';
import { collectTargetedAstCallers } from '../symbols.mjs';
import { analyzeFile } from '../../_ast.mjs';

const CONTAINER_KINDS = new Set(['class', 'struct', 'interface', 'impl', 'trait', 'enum', 'namespace', 'module']);
const MAX_IMPACT_SYMBOLS = 8;

function gitChangedFiles(root, cfg, baseRef) {
  const execGitLines = (...args) => {
    const res = runGit(root, args);
    if (res.error || res.status !== 0) {
      die(`git command failed (${args.join(' ')}): ${(res.stderr || '').trim() || 'not a git repository'}`);
    }
    return res.stdout.split(/\r?\n/).filter(Boolean);
  };

  const rows = execGitLines('diff', '--name-status', '--no-renames', baseRef).map(ln => ln.split('\t'));
  for (const untracked of execGitLines('ls-files', '--others', '--exclude-standard')) {
    rows.push(['A', untracked]);
  }
  const excludeGlobs = cfg.classify.exclude;
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const status = r[0][0];
    const rel = toPosixRel(r[r.length - 1]);
    if (seen.has(rel) || !isCodeFile(rel) || matchGlobs(rel, excludeGlobs)) continue;
    seen.add(rel);
    out.push([status, rel]);
  }
  return out;
}

function getFileDiffHunks(root, baseRef, rel) {
  const res = runGit(root, ['diff', '-U0', '--no-color', baseRef, '--', rel], { maxBuffer: 4 * 1024 * 1024 });
  if (res.error || res.status !== 0 || !res.stdout) return [];
  const hunks = [];
  let cur = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      const start = Number(m[3]);
      const count = m[4] === undefined ? 1 : Number(m[4]);
      cur = { start, end: count > 0 ? start + count - 1 : start, lines: [] };
      hunks.push(cur);
    } else if (cur && (line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---')) {
      cur.lines.push(line);
    }
  }
  return hunks;
}

async function symbolBodies(rel, text) {
  const map = new Map();
  if (!text) return map;
  const lines = text.split(/\r?\n/);
  const { symbols } = await analyzeFile(rel, text);
  for (const sym of symbols) {
    const key = `${sym.kind}\0${sym.qualname}`;
    const snippet = lines.slice(sym.line - 1, sym.end_line).join('\n');
    const prev = map.get(key);
    if (prev) {
      prev.body = `${prev.body}\n${snippet}`;
    } else {
      map.set(key, { sym, body: snippet });
    }
  }
  return map;
}

function dropRedundantContainers(rows, fileHunksMap) {
  const byFile = new Map();
  for (const r of rows) {
    if (!byFile.has(r.rel)) byFile.set(r.rel, []);
    byFile.get(r.rel).push(r);
  }
  const kept = [];
  for (const r of rows) {
    if (!CONTAINER_KINDS.has(r.kind) || !r.sym) {
      kept.push(r);
      continue;
    }
    const siblings = byFile.get(r.rel) || [];
    const innerEdited = siblings.filter(
      s => s !== r && s.sym && s.sym.line > r.sym.line && s.sym.end_line <= r.sym.end_line
    );
    if (!innerEdited.length) {
      kept.push(r);
      continue;
    }
    const hunks = fileHunksMap.get(r.rel) || [];
    const hunksInContainer = hunks.filter(h => h.end >= r.sym.line && h.start <= r.sym.end_line);
    const allCoveredByInner = hunksInContainer.length > 0 && hunksInContainer.every(
      h => innerEdited.some(c => h.start >= c.sym.line && h.end <= c.sym.end_line)
    );
    if (!allCoveredByInner) kept.push(r);
  }
  return kept;
}

function formatDiffPreview(hunks, sym, maxLines = 6) {
  if (!hunks.length || !sym) return [];
  const matching = hunks.filter(h => h.end >= sym.line && h.start <= sym.end_line);
  const out = [];
  for (const h of matching) {
    for (const ln of h.lines) {
      if (out.length >= maxLines) break;
      const trimmed = ln.length > 110 ? `${ln.slice(0, 109)}…` : ln;
      out.push(`  diff  ${trimmed}`);
    }
    if (out.length >= maxLines) break;
  }
  return out;
}

export async function cmdChanged(root, cfg, baseRef, opts = {}) {
  const {
    maxCallers = null,
    noImpact = false,
    noTests = false,
    paths = [],
    excludes = [],
    sharedCache = null
  } = opts;
  const effCallers = noImpact || maxCallers === 0 ? 0 : (maxCallers ?? 12);

  const files = gitChangedFiles(root, cfg, baseRef);
  if (!files.length) {
    console.log(`No changed code files since ${baseRef}.`);
    return;
  }

  const added = [];
  const editedRaw = [];
  const removed = [];
  const fileHunksMap = new Map();

  for (const [status, rel] of files) {
    let beforeText = null;
    if (status !== 'A') {
      const res = runGit(root, ['show', `${baseRef}:${rel}`], { maxBuffer: 16 * 1024 * 1024 });
      if (!res.error && res.status === 0) beforeText = res.stdout;
      fileHunksMap.set(rel, getFileDiffHunks(root, baseRef, rel));
    }
    const afterText = status === 'D' ? null : readText(root, rel);
    const oldMap = await symbolBodies(rel, beforeText);
    const newMap = await symbolBodies(rel, afterText);

    for (const [k, entry] of newMap.entries()) {
      const [kind, qual] = k.split('\0');
      if (!oldMap.has(k)) added.push({ kind, qual, rel, sym: entry.sym });
      else if (oldMap.get(k).body !== entry.body) editedRaw.push({ kind, qual, rel, sym: entry.sym });
    }
    for (const [k, entry] of oldMap.entries()) {
      if (!newMap.has(k)) {
        const [kind, qual] = k.split('\0');
        removed.push({ kind, qual, rel, sym: entry.sym });
      }
    }
  }

  const edited = dropRedundantContainers(editedRaw, fileHunksMap);

  const lines = [];
  lines.push(`# changed (vs ${baseRef}): ${files.length} files, +${added.length} added, ~${edited.length} edited, -${removed.length} removed`);
  const sections = [
    ['Added symbols', added],
    ['Edited symbols', edited],
    ['Removed symbols (verify remaining refs)', removed]
  ];
  for (const [title, rows] of sections) {
    if (!rows.length) continue;
    lines.push(`\n## ${title}`);
    for (const { kind, qual, rel, sym } of rows) {
      const span = sym ? `:${sym.line}-${sym.end_line}` : '';
      lines.push(`  ${kind.padEnd(8)} ${qual.padEnd(56)} ${rel}${span}`);
    }
  }

  const impactTargets = [...edited, ...removed].slice(0, MAX_IMPACT_SYMBOLS);
  if (effCallers > 0 && impactTargets.length) {
    const allFiles = collectFiles(root, cfg);
    const cache = sharedCache || new LazyAstCache(root);
    const header = `\n## Impact (1-hop callers, ${noTests ? 'product-only' : 'product-first'} | bounded)`;
    lines.push(header);
    let usedChars = lines.reduce((acc, s) => acc + s.length + 1, 0);
    const totalBudget = OUTPUT_MAX_CHARS;

    for (let ti = 0; ti < impactTargets.length; ti++) {
      const target = impactTargets[ti];
      const remaining = totalBudget - usedChars;
      if (remaining < 300) {
        const skipped = impactTargets.length - ti;
        lines.push(`\n# impact output budget (${totalBudget} chars) reached; ${skipped} symbol(s) omitted (check individually with: peek <file::symbol> or refs <name>)`);
        break;
      }
      const perSymBudget = Math.max(400, Math.floor(remaining / (impactTargets.length - ti)));
      const span = target.sym ? `${target.rel}:${target.sym.line}-${target.sym.end_line}` : target.rel;
      const block = [`\n### ${target.qual}  ${span}  [${target.kind}]`];
      const diffLines = formatDiffPreview(fileHunksMap.get(target.rel) || [], target.sym, 6);
      block.push(...diffLines);

      const callers = await collectTargetedAstCallers(
        root,
        allFiles,
        cache,
        target.rel,
        target.sym,
        effCallers,
        cfg.classify.test,
        { dedupeByOwner: false, includeRecursive: true, productOnly: noTests, paths, excludes }
      );
      if (callers.shown.length) {
        const callerBudget = Math.max(250, perSymBudget - block.reduce((a, s) => a + s.length + 1, 0) - 120);
        const sliced = sliceByCharBudget(callers.shown, callerBudget, { minItems: 2 });
        block.push(...sliced.kept);
        const totalHidden = callers.hidden + sliced.hidden;
        const hiddenTag = totalHidden > 0 ? `, +${totalHidden} hidden` : '';
        const prodBreakdown = callers.indirectCount > 0
          ? ` (direct ${callers.productDirectCount}, indirect ${callers.productIndirectCount})`
          : '';
        block.push(
          `# summary: callers product ${callers.productCount}${prodBreakdown} / test ${callers.testCount} / docs ${callers.docCount} (lexical ${callers.totalHits} lines${hiddenTag}) | full check: refs ${target.sym.name}`
        );
      } else {
        block.push(`# summary: no lexical callers found (double-check dynamic refs: refs ${target.sym.name})`);
      }

      for (const ln of block) {
        lines.push(ln);
        usedChars += ln.length + 1;
      }
    }
    if (edited.length + removed.length > MAX_IMPACT_SYMBOLS) {
      lines.push(`\n# note: impact shown for first ${MAX_IMPACT_SYMBOLS} of ${edited.length + removed.length} edited/removed symbols.`);
    }
    cache.flush();
  }

  console.log(lines.join('\n'));
}
