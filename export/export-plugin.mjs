#!/usr/bin/env node
/**
 * Export `mousepeek` as a Plugin bundle for Antigravity or Claude Code.
 *
 * Usage:
 *   node export/export-plugin.mjs [--target antigravity|claude] [--with-rule] [--self-contained] [--out <dir>]
 *
 * Defaults:
 *   --target antigravity
 *   --with-rule false (skill-only on-demand activation; avoids always-on prompt overhead)
 *   --out dist/plugin-<target>/
 */
import fs from 'fs';
import path from 'path';
import {
  REPO_ROOT,
  SKILL_META,
  PLUGIN_META,
  parseArgs,
  buildSkillBundle,
  verifyPluginBundle
} from './_lib.mjs';

const args = parseArgs(process.argv.slice(2));
const target = String(args.target || 'antigravity').toLowerCase();
const withRule = Boolean(args['with-rule']);
const selfContained = Boolean(args['self-contained']);

if (target !== 'antigravity' && target !== 'claude') {
  console.error(`Unsupported --target "${target}". Use "antigravity" or "claude".`);
  process.exit(1);
}

const outBase = args.out
  ? path.resolve(args.out)
  : path.join(REPO_ROOT, 'dist', `plugin-${target}`);

const pluginDir = path.join(outBase, PLUGIN_META.name);
fs.rmSync(pluginDir, { recursive: true, force: true });
fs.mkdirSync(pluginDir, { recursive: true });

// 1. Write platform-specific manifest
if (target === 'antigravity') {
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify(PLUGIN_META, null, 2) + '\n',
    'utf8'
  );
} else {
  const claudeManifestDir = path.join(pluginDir, '.claude-plugin');
  fs.mkdirSync(claudeManifestDir, { recursive: true });
  const claudeManifest = {
    name: PLUGIN_META.name,
    version: PLUGIN_META.version,
    description: PLUGIN_META.description,
    author: PLUGIN_META.author,
    repository: PLUGIN_META.repository
  };
  fs.writeFileSync(
    path.join(claudeManifestDir, 'plugin.json'),
    JSON.stringify(claudeManifest, null, 2) + '\n',
    'utf8'
  );
}

// 2. Embed the self-contained skill under skills/mousepeek/
const embeddedSkillDir = path.join(pluginDir, 'skills', SKILL_META.name);
const { fileCount } = buildSkillBundle(embeddedSkillDir, REPO_ROOT, { selfContained });

// 3. Optional always-on router rule (Antigravity plain markdown, no frontmatter)
if (withRule) {
  const rulesDir = path.join(pluginDir, 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const alwaysOnRule = [
    '# mousepeek Code Navigation Rule',
    '',
    'When locating edit targets across a codebase, refactoring multi-file boundaries, or verifying',
    'edited and removed symbols after changes, activate and follow the bundled `mousepeek` skill',
    'to enforce 3-step bounded discovery (start -> skeleton -> peek/body) and symbol-level verification.',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), alwaysOnRule, 'utf8');
}

// 4. User-facing plugin README
const pluginReadme = [
  `# ${PLUGIN_META.displayName} (${target} plugin)`,
  '',
  PLUGIN_META.description,
  '',
  '## Bundled Components',
  `- Skill: \`skills/${SKILL_META.name}/SKILL.md\` (on-demand activation for bounded code navigation and edit verification)`,
  withRule
    ? '- Always-on Rule: `rules/AGENTS.md` (enabled via `--with-rule`)'
    : '- Always-on Rule: disabled by default (keeps non-coding sessions lightweight)',
  '',
  `Source: ${PLUGIN_META.repository}`,
  ''
].join('\n');
fs.writeFileSync(path.join(pluginDir, 'README.md'), pluginReadme, 'utf8');

// 5. Verify exported plugin integrity
const result = verifyPluginBundle(pluginDir, target, { withRule }, REPO_ROOT);

console.log(`Exported ${target} plugin -> ${pluginDir} (${fileCount} skill files, withRule=${withRule}, selfContained=${selfContained})`);
console.log(
  `Verified: ${result.stats.mdFiles} markdown files, ${result.stats.links} internal links, ${result.stats.scripts} script modules, ${result.stats.queries} .scm queries`
);

if (!result.ok) {
  console.error('\nPlugin export integrity check FAILED:');
  result.errors.forEach(e => console.error(`  - ${e}`));
  process.exit(1);
}

console.log('Integrity check: PASS (0 errors)');
