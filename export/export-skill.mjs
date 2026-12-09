#!/usr/bin/env node
/**
 * Export `mousepeek` as a standalone Agent Skill (Antigravity · Claude Code · Codex).
 *
 * Usage:
 *   node export/export-skill.mjs [--out <dir>] [--self-contained]
 *
 * Default output:
 *   dist/skill/mousepeek/
 */
import path from 'path';
import {
  REPO_ROOT,
  SKILL_META,
  parseArgs,
  buildSkillBundle,
  verifySkillBundle
} from './_lib.mjs';

const args = parseArgs(process.argv.slice(2));
const outBase = args.out
  ? path.resolve(args.out)
  : path.join(REPO_ROOT, 'dist', 'skill');

const selfContained = Boolean(args['self-contained']);
const skillDir = path.join(outBase, SKILL_META.name);
const { fileCount } = buildSkillBundle(skillDir, REPO_ROOT, { selfContained });
const result = verifySkillBundle(skillDir, REPO_ROOT);

console.log(`Exported skill -> ${skillDir} (${fileCount} files, selfContained=${selfContained})`);
console.log(
  `Verified: ${result.stats.mdFiles} markdown files, ${result.stats.links} internal links, ${result.stats.scripts} script modules, ${result.stats.queries} .scm queries`
);

if (!result.ok) {
  console.error('\nSkill export integrity check FAILED:');
  result.errors.forEach(e => console.error(`  - ${e}`));
  process.exit(1);
}

console.log('Integrity check: PASS (0 errors)');
