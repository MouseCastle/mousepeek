import fs from 'fs';
import path from 'path';
import { OUTPUT_MAX_CHARS, isCodeFile } from '../constants.mjs';
import {
  classifyFile,
  collectFiles,
  escapeRegExp,
  gitGrepMatchingFiles,
  normalizeRelPath,
  readText
} from '../config-fs.mjs';
import { LazyAstCache } from '../cache-state.mjs';
import { die } from '../format.mjs';
import { enclosingSymbol } from '../../_ast.mjs';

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

export async function cmdRefs(root, cfg, rawArgs, {
  limit, substring, ignoreCase, paths = [], excludes = [], codeOnly = false, noTests = false, andMode = false, regex = false
}) {
  const effectivePaths = [];
  for (const p of paths) {
    for (const seg of String(p).split(',')) {
      const norm = normalizeRelPath(seg.trim(), { stripTrailingSlash: true });
      if (norm) effectivePaths.push(norm);
    }
  }
  const effectiveExcludes = [];
  for (const x of excludes) {
    for (const seg of String(x).split(',')) {
      const norm = normalizeRelPath(seg.trim(), { stripTrailingSlash: true }).toLowerCase();
      if (norm) effectiveExcludes.push(norm);
    }
  }

  const words = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    const norm = normalizeRelPath(arg, { stripTrailingSlash: true });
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

  const buckets = { product: [], test: [], generated: [], doc: [] };
  for (const rel of every) {
    const cls = classifyFile(rel, testGlobs);
    if (cls === 'doc' && codeOnly) continue;
    if (cls === 'test' && noTests) continue;
    buckets[cls].push(rel);
  }
  let ordered = [...buckets.product, ...buckets.test, ...buckets.generated, ...buckets.doc];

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
