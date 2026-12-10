import { isCodeFile } from '../constants.mjs';
import { matchGlobs, readText, runGit, toPosixRel } from '../config-fs.mjs';
import { die } from '../format.mjs';
import { analyzeFile } from '../../_ast.mjs';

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

async function symbolBodies(rel, text) {
  const map = new Map();
  if (!text) return map;
  const lines = text.split(/\r?\n/);
  const { symbols } = await analyzeFile(rel, text);
  for (const sym of symbols) {
    const key = `${sym.kind}\0${sym.qualname}`;
    const snippet = lines.slice(sym.line - 1, sym.end_line).join('\n');
    map.set(key, map.has(key) ? `${map.get(key)}\n${snippet}` : snippet);
  }
  return map;
}

export async function cmdChanged(root, cfg, baseRef) {
  const files = gitChangedFiles(root, cfg, baseRef);
  if (!files.length) {
    console.log(`No changed code files since ${baseRef}.`);
    return;
  }

  const added = [];
  const edited = [];
  const removed = [];

  for (const [status, rel] of files) {
    let beforeText = null;
    if (status !== 'A') {
      const res = runGit(root, ['show', `${baseRef}:${rel}`], { maxBuffer: 16 * 1024 * 1024 });
      if (!res.error && res.status === 0) beforeText = res.stdout;
    }
    const afterText = status === 'D' ? null : readText(root, rel);
    const oldMap = await symbolBodies(rel, beforeText);
    const newMap = await symbolBodies(rel, afterText);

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

  console.log(`# changed (vs ${baseRef}): ${files.length} files, +${added.length} added, ~${edited.length} edited, -${removed.length} removed`);
  const sections = [
    ['Added symbols', added],
    ['Edited symbols (check callers: mousepeek refs <name>)', edited],
    ['Removed symbols (must verify remaining refs: mousepeek refs <name>)', removed]
  ];
  for (const [title, rows] of sections) {
    if (!rows.length) continue;
    console.log(`\n## ${title}`);
    for (const { kind, qual, rel } of rows) {
      console.log(`  ${kind.padEnd(8)} ${qual.padEnd(56)} ${rel}`);
    }
  }
}
