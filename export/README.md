# mousepeek Export (Skill & Plugin Packaging)

`mousepeek` maintains `AGENTS.md`, `rules/`, `tools/`, `queries/`, `templates/`, and `checklists/` at the repository root as the Single Source of Truth (SSOT).  
The scripts in this directory package those sources into platform-standard **Skill** or **Plugin** bundles and run automated integrity checks.

> Generated outputs under `dist/` are listed in `.gitignore` and never committed.

## 1. Export as an Agent Skill (Antigravity / Claude Code / Codex)

Generates a standard `SKILL.md` + `references/` + `scripts/` bundle (including both `scripts/mousepeek.mjs` CLI and `scripts/mcp-server.mjs` stdio MCP server) that loads on demand only for code navigation and verification tasks.

```bash
# Default output: dist/skill/mousepeek/
node export/export-skill.mjs
# or: npm run export:skill

# Export directly to a target directory
node export/export-skill.mjs --out /path/to/skills

# Optional: include node_modules (web-tree-sitter, tree-sitter-wasms) in the bundle
node export/export-skill.mjs --self-contained
```

### Platform Install Paths
- **Antigravity (global)**: `~/.gemini/config/skills/` (`--out ~/.gemini/config/skills`)
- **Antigravity / Codex (project)**: `<project>/.agents/skills/`
- **Claude Code (global / project)**: `~/.claude/skills/` or `<project>/.claude/skills/`

## 2. Export as a Plugin (Antigravity / Claude Code)

Packages a toggleable plugin bundle. By default, only the on-demand Skill is included; pass `--with-rule` only if you want an always-on router rule active in every conversation.

```bash
# Antigravity native plugin (default output: dist/plugin-antigravity/mousepeek/)
node export/export-plugin.mjs --target antigravity
# or: npm run export:antigravity

# Antigravity plugin + always-on router rule (rules/AGENTS.md)
node export/export-plugin.mjs --target antigravity --with-rule

# Claude Code plugin (default output: dist/plugin-claude/mousepeek/)
node export/export-plugin.mjs --target claude
# or: npm run export:claude

# Export directly to Antigravity global plugins directory
node export/export-plugin.mjs --target antigravity --out ~/.gemini/config/plugins

# Optional: include node_modules (web-tree-sitter, tree-sitter-wasms) in the bundle
node export/export-plugin.mjs --target antigravity --self-contained
```

### Platform Install Paths
- **Antigravity (global)**: `~/.gemini/config/plugins/mousepeek/`
- **Antigravity (project)**: `<project>/.agents/plugins/mousepeek/`
- **Claude Code**: Register the `mousepeek/` directory containing `.claude-plugin/plugin.json`

## 3. Automated Integrity Checks

Immediately after export, [`_lib.mjs`](./_lib.mjs) verifies the bundle and exits with code 1 on any failure:

1. **`SKILL.md` frontmatter**: Valid YAML frontmatter with lowercase kebab-case `name` and non-empty `description`.
2. **Relative link integrity**: Every relative Markdown link resolves to an existing file inside the bundle (no broken or escaping links).
3. **SSOT sync check**: Every rule under `rules/workflows/` and `rules/backends/` is exported and routed in `AGENTS.md` / `SKILL.md`.
4. **Script & query checks**: Runs `node --check` on every `.js`/`.mjs` module under `scripts/` and verifies all `queries/*.scm` files exist and are non-empty.
5. **Plugin manifest checks**: Validates `plugin.json` JSON syntax, Antigravity top-level field whitelist (`suggestedPrompts` <= 3), and ensures `rules/AGENTS.md` (when `--with-rule` is set) has no YAML frontmatter.
