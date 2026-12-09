/**
 * mousepeek · Shared SSOT Exporter & Integrity Verifier
 *
 * Keeps AGENTS.md / rules / templates / checklists / tools as the Single Source of Truth,
 * exports self-contained Agent Skill or Plugin bundles, rewrites relative links mathematically,
 * and runs strict post-export integrity checks so exports never drift from the source repo.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');

export const SKILL_META = {
  name: 'mousepeek',
  description:
    'Bounded 3-step code navigation, skeleton-first symbol reading, symbol-aware lexical reference search, ' +
    'and post-edit symbol diff verification. Use when locating bug fixes or feature edit points in a codebase, ' +
    'reducing exploration turn count and token cost, or verifying edited and removed symbols after changes.'
};

export const PLUGIN_META = {
  name: 'mousepeek',
  displayName: 'mousepeek',
  version: '0.2.0',
  description:
    'Bounded 3-step code navigation and symbol-diff toolset for AI coding agents: rules-first navigation ' +
    'protocol plus a Tree-sitter AST + declarative .scm CLI (find start/skeleton/body, peek, refs, changed).',
  author: {
    name: 'MouseCastle',
    url: 'https://github.com/MouseCastle'
  },
  repository: 'https://github.com/MouseCastle/mousepeek',
  suggestedPrompts: [
    'Locate the edit points for this task in 3 bounded steps (start -> skeleton -> peek/body) and output a scope plan',
    'Inspect changed symbols against HEAD and verify callers and remaining lexical refs for edited or removed symbols',
    'Audit shared state and file boundaries before splitting this large class or module'
  ]
};

const ANTIGRAVITY_PLUGIN_KEYS = new Set([
  'name',
  'displayName',
  'description',
  'version',
  'author',
  'homepage',
  'repository',
  'logo',
  'suggestedPrompts',
  'disabled'
]);

const SKIP_EXPORT_DIRS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache']);

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_EXPORT_DIRS.has(entry.name)) continue;
    if (!entry.isDirectory() && entry.name.endsWith('.pyc')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results.sort();
}

function toPosixRel(fromDir, toPath) {
  let rel = path.relative(fromDir, toPath).replace(/\\/g, '/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function rewriteMarkdownLinks(content, srcFile, destFile, sourceToDest) {
  const srcDir = path.dirname(srcFile);
  const destDir = path.dirname(destFile);

  return content.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (full, label, rawTarget) => {
    if (/^(https?:|mailto:|#)/i.test(rawTarget)) return full;
    const [targetPath, hash = ''] = rawTarget.split('#');
    if (!targetPath) return full;

    const absSrc = path.resolve(srcDir, targetPath);
    const mappedDest = sourceToDest.get(absSrc);
    if (!mappedDest) return full;

    const newRel = toPosixRel(destDir, mappedDest);
    const suffix = hash ? `#${hash}` : '';
    return `[${label}](${newRel}${suffix})`;
  });
}

function buildSkillBodyFromAgents(repoRoot, skillMdDest, sourceToDest) {
  const agentsPath = path.join(repoRoot, 'AGENTS.md');
  const raw = fs.readFileSync(agentsPath, 'utf8').replace(/\r\n/g, '\n');

  // Drop top title and Section 3 (Repository Hygiene applies only to editing the mousepeek repo itself)
  let body = raw.replace(/^# .*\n+/, '');
  body = body.replace(/\n## 3\. (?:Repository Hygiene|저장소 청결 원칙)[\s\S]*$/m, '').trim();

  // Rewrite relative links from AGENTS.md to exported skill paths
  body = rewriteMarkdownLinks(body, agentsPath, skillMdDest, sourceToDest);

  // Normalize plain backtick path mentions in prose for exported layout clarity
  body = body
    .replace(/`rules\//g, '`references/rules/')
    .replace(/`templates\//g, '`references/templates/')
    .replace(/`checklists\//g, '`references/checklists/')
    .replace(/`tools\//g, '`scripts/');

  return [
    '---',
    `name: ${SKILL_META.name}`,
    'description: >-',
    `  ${SKILL_META.description}`,
    '---',
    '',
    '# mousepeek — Bounded Code Navigation & Verification Skill',
    '',
    body,
    ''
  ].join('\n');
}

/**
 * Export a self-contained Agent Skill directory at `skillDir` (e.g., `<out>/mousepeek`).
 * Compatible with Antigravity, Claude Code, and Codex.
 */
export function buildSkillBundle(skillDir, repoRoot = REPO_ROOT, { selfContained = false } = {}) {
  fs.rmSync(skillDir, { recursive: true, force: true });
  fs.mkdirSync(skillDir, { recursive: true });

  const mappings = [
    { srcRoot: path.join(repoRoot, 'rules'), destRoot: path.join(skillDir, 'references', 'rules') },
    { srcRoot: path.join(repoRoot, 'templates'), destRoot: path.join(skillDir, 'references', 'templates') },
    { srcRoot: path.join(repoRoot, 'checklists'), destRoot: path.join(skillDir, 'references', 'checklists') },
    { srcRoot: path.join(repoRoot, 'tools'), destRoot: path.join(skillDir, 'scripts') },
    { srcRoot: path.join(repoRoot, 'queries'), destRoot: path.join(skillDir, 'scripts', 'queries') }
  ];

  const sourceToDest = new Map();
  const filePairs = [];

  for (const { srcRoot, destRoot } of mappings) {
    if (!fs.existsSync(srcRoot)) continue;
    sourceToDest.set(path.resolve(srcRoot), path.resolve(destRoot));
    for (const srcFile of walkFiles(srcRoot)) {
      const rel = path.relative(srcRoot, srcFile);
      const destFile = path.join(destRoot, rel);
      sourceToDest.set(path.resolve(srcFile), path.resolve(destFile));
      sourceToDest.set(path.resolve(path.dirname(srcFile)), path.resolve(path.dirname(destFile)));
      filePairs.push({ srcFile, destFile });
    }
  }

  for (const { srcFile, destFile } of filePairs) {
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    if (srcFile.endsWith('.md')) {
      const text = fs.readFileSync(srcFile, 'utf8').replace(/\r\n/g, '\n');
      const rewritten = rewriteMarkdownLinks(text, srcFile, destFile, sourceToDest);
      fs.writeFileSync(destFile, rewritten, 'utf8');
    } else {
      fs.copyFileSync(srcFile, destFile);
    }
  }

  const skillMdDest = path.join(skillDir, 'SKILL.md');
  const skillMd = buildSkillBodyFromAgents(repoRoot, skillMdDest, sourceToDest);
  fs.writeFileSync(skillMdDest, skillMd, 'utf8');

  let bundledDeps = 0;
  if (selfContained) {
    for (const pkg of ['web-tree-sitter', 'tree-sitter-wasms']) {
      const srcPkg = path.join(repoRoot, 'node_modules', pkg);
      if (!fs.existsSync(srcPkg)) {
        throw new Error(`--self-contained requires \`npm install\` first (missing: ${srcPkg})`);
      }
      const destPkg = path.join(skillDir, 'scripts', 'node_modules', pkg);
      fs.cpSync(srcPkg, destPkg, { recursive: true });
      bundledDeps++;
    }
  }

  return {
    skillDir,
    fileCount: filePairs.length + 1,
    bundledDeps
  };
}

/**
 * Verify exported Skill directory integrity:
 * - Valid SKILL.md frontmatter (lowercase kebab-case name + non-empty description)
 * - Zero broken or escaping relative Markdown links across all exported .md files
 * - Syntax check on exported JS/MJS (`node --check`)
 * - Every workflow/backend rule in source is exported and routed in AGENTS.md / SKILL.md
 */
export function verifySkillBundle(skillDir, repoRoot = REPO_ROOT) {
  const errors = [];
  const skillMdPath = path.join(skillDir, 'SKILL.md');

  if (!fs.existsSync(skillMdPath)) {
    errors.push('Missing SKILL.md');
    return { ok: false, errors, stats: { mdFiles: 0, links: 0, scripts: 0 } };
  }

  const skillMd = fs.readFileSync(skillMdPath, 'utf8');
  const fmMatch = skillMd.match(/^---\n([\s\S]*?)\n---\n/);
  if (!fmMatch) {
    errors.push('SKILL.md is missing valid YAML frontmatter');
  } else {
    const fm = fmMatch[1];
    const nameMatch = fm.match(/^name:\s*([a-z0-9-]+)\s*$/m);
    if (!nameMatch) errors.push('SKILL.md frontmatter `name` must be lowercase kebab-case');
    if (!/^description:/m.test(fm)) errors.push('SKILL.md frontmatter is missing `description`');
  }

  const allFiles = walkFiles(skillDir);
  const mdFiles = allFiles.filter(f => f.endsWith('.md'));
  let linkCount = 0;

  for (const mdFile of mdFiles) {
    const text = fs.readFileSync(mdFile, 'utf8');
    const re = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const target = m[1];
      if (/^(https?:|mailto:)/i.test(target)) continue;
      linkCount++;
      const resolved = path.resolve(path.dirname(mdFile), target);
      if (!fs.existsSync(resolved)) {
        errors.push(`Broken link in ${path.relative(skillDir, mdFile)} -> ${target}`);
      }
      const relFromBundle = path.relative(skillDir, resolved);
      if (relFromBundle.startsWith('..') || path.isAbsolute(relFromBundle)) {
        errors.push(`Link escapes skill bundle in ${path.relative(skillDir, mdFile)} -> ${target}`);
      }
    }
  }

  // Syntax-check exported JS / MJS scripts (skip bundled node_modules)
  const jsFiles = allFiles.filter(f =>
    (f.endsWith('.js') || f.endsWith('.mjs')) &&
    !f.split(path.sep).includes('node_modules')
  );
  for (const sf of jsFiles) {
    try {
      execFileSync(process.execPath, ['--check', sf], { stdio: 'pipe' });
    } catch (err) {
      errors.push(`JS syntax check failed for ${path.relative(skillDir, sf)}: ${err.message}`);
    }
  }

  // Verify every .scm query in repo was exported and is non-empty
  const srcQueriesDir = path.join(repoRoot, 'queries');
  const scmFiles = walkFiles(srcQueriesDir).filter(f => f.endsWith('.scm'));
  for (const qf of scmFiles) {
    const relQ = path.relative(srcQueriesDir, qf);
    const destQ = path.join(skillDir, 'scripts', 'queries', relQ);
    if (!fs.existsSync(destQ) || fs.statSync(destQ).size === 0) {
      errors.push(`Missing or empty exported query: scripts/queries/${relQ}`);
    }
  }

  // SSOT sync check: ensure every workflow/backend rule in repo was exported and routed in SKILL.md
  for (const sub of ['rules/workflows', 'rules/backends']) {
    const srcSub = path.join(repoRoot, sub);
    for (const srcFile of walkFiles(srcSub).filter(f => f.endsWith('.md'))) {
      const relFromRepo = path.relative(repoRoot, srcFile).replace(/\\/g, '/');
      const expectedRef = `references/${relFromRepo}`;
      if (!fs.existsSync(path.join(skillDir, expectedRef))) {
        errors.push(`SSOT file missing in export: ${expectedRef}`);
      } else if (!skillMd.includes(expectedRef)) {
        errors.push(`SSOT file not routed in AGENTS.md / SKILL.md: ${expectedRef}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: { mdFiles: mdFiles.length, links: linkCount, scripts: jsFiles.length, queries: scmFiles.length }
  };
}

/**
 * Verify exported Plugin bundle integrity for target `antigravity` or `claude`.
 */
export function verifyPluginBundle(pluginDir, target, { withRule = false } = {}, repoRoot = REPO_ROOT) {
  const errors = [];
  const manifestPath =
    target === 'claude'
      ? path.join(pluginDir, '.claude-plugin', 'plugin.json')
      : path.join(pluginDir, 'plugin.json');

  if (!fs.existsSync(manifestPath)) {
    errors.push(`Missing manifest: ${path.relative(pluginDir, manifestPath)}`);
  } else {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!manifest.name || !/^[a-z0-9-]+$/.test(manifest.name)) {
        errors.push('plugin.json `name` must be lowercase kebab-case');
      }
      if (!manifest.description) {
        errors.push('plugin.json is missing `description`');
      }
      if (target === 'antigravity') {
        for (const key of Object.keys(manifest)) {
          if (!ANTIGRAVITY_PLUGIN_KEYS.has(key)) {
            errors.push(`Unsupported top-level field in Antigravity plugin.json: "${key}"`);
          }
        }
        if (Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 3) {
          errors.push('Antigravity plugin.json `suggestedPrompts` must have at most 3 items');
        }
      }
    } catch (err) {
      errors.push(`Invalid JSON in ${path.relative(pluginDir, manifestPath)}: ${err.message}`);
    }
  }

  const embeddedSkillDir = path.join(pluginDir, 'skills', SKILL_META.name);
  const skillCheck = verifySkillBundle(embeddedSkillDir, repoRoot);
  errors.push(...skillCheck.errors.map(e => `[skill] ${e}`));

  if (withRule) {
    const rulePath = path.join(pluginDir, 'rules', 'AGENTS.md');
    if (!fs.existsSync(rulePath)) {
      errors.push('Missing rules/AGENTS.md despite --with-rule');
    } else {
      const ruleText = fs.readFileSync(rulePath, 'utf8');
      if (ruleText.trimStart().startsWith('---')) {
        errors.push('Plugin rules/AGENTS.md must be plain markdown without YAML frontmatter');
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: skillCheck.stats
  };
}
