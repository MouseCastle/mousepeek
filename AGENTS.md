# mousepeek — Bounded Code Navigation & Verification Protocol

This file is the Single Source of Truth (SSOT) entrypoint for AI coding agents (Codex, Claude Code, Antigravity, Gemini CLI) to **locate edit targets within minimal turns and predictable token budgets, and verify post-edit impact deterministically**.

> Do not open entire files sequentially. Peek the `skeleton` first, then read only the symbol bodies you need.

## 1. Execution Protocol

Before exploring, editing, or refactoring a codebase, follow this order:

1. **Classify task & backend**:
   - Classify the request using the routing table below (`locate` / `edit-verify` / `refactor-scope`; multiple may apply).
   - Check whether `tools/mousepeek.mjs` (or installed `mousepeek` / `mpeek` CLI) is available and choose **CLI-accelerated** or **Native Tools** accordingly.
2. **Load core principles first**: Read [`rules/00-core.md`](./rules/00-core.md) first.
3. **Load only matching workflow & backend rules**: Read only the workflow rules (`rules/workflows/`) and backend mapping (`rules/backends/`) needed for the current task (Progressive Disclosure).
4. **Execute bounded discovery and edits**:
   - **Small-task fast-path**: If a single target file and symbol are already explicit, skip the 3 steps and jump straight to `peek <file::symbol>` (or a bounded line range).
   - For general discovery, follow the 3 steps `start -> skeleton -> peek/body` (or 2-step `start -> peek` when symbols are clear) within the chosen mode budget (`base` default / `wide` for cross-module changes), then finalize the edit scope in [`templates/scope-plan.md`](./templates/scope-plan.md) format.
   - Do not pause mid-search to ask clarifying questions (protect the prompt cache); record any unresolved design fork as a single line under the scope plan.
5. **Post-edit verification gate**: After code changes, verify symbol diffs (`changed`), caller impact, and residual references (`refs`) for edited or removed symbols using [`rules/workflows/edit-verify.md`](./rules/workflows/edit-verify.md) and [`checklists/edit-gate.md`](./checklists/edit-gate.md).

### First-Run Smoke Check
- If `mousepeek` rules, skill, or plugin were loaded without a concrete task target yet, offer a quick 1-shot smoke check on the current repository:
  - Example prompt: *"Would you like to run a quick 3-step smoke check (`start -> skeleton -> peek/body`) on this repository to locate its main entrypoint symbols?"*
- If the user already gave a concrete task, skip this prompt and proceed directly to steps 1–5.

## 2. Task Routing Table

| Category | Topic | When to read | Rule File | Template / Checklist |
| :--- | :--- | :--- | :--- | :--- |
| **Core** | **Core Principles** | Before every task (required) | [`rules/00-core.md`](./rules/00-core.md) | — |
| **Workflow** | **Bounded 3-Step Locate (`locate`)** | Bug localization, feature insertion points, edit scoping | [`rules/workflows/locate.md`](./rules/workflows/locate.md) | [`templates/scope-plan.md`](./templates/scope-plan.md) |
| **Workflow** | **Edit & Post-Edit Verify (`edit-verify`)** | In-edit impact checks, post-edit `changed` & `refs` verification | [`rules/workflows/edit-verify.md`](./rules/workflows/edit-verify.md) | [`checklists/edit-gate.md`](./checklists/edit-gate.md) |
| **Workflow** | **Refactor Boundary Audit (`refactor-scope`)** | Splitting large classes/modules, shared-state boundary redesign | [`rules/workflows/refactor-scope.md`](./rules/workflows/refactor-scope.md) | [`templates/mousepeek.toml`](./templates/mousepeek.toml) |
| **Backend** | **Native Tool Batching (`native-tools`)** | When running with built-in `grep`/`find`/`read` without `mousepeek` CLI | [`rules/backends/native-tools.md`](./rules/backends/native-tools.md) | — |
| **Backend** | **CLI-Accelerated (`cli-accelerated`)** | When `tools/mousepeek.mjs` or `mousepeek`/`mpeek` CLI is available | [`rules/backends/cli-accelerated.md`](./rules/backends/cli-accelerated.md) | [`templates/mousepeek.toml`](./templates/mousepeek.toml) |

### Precedence & Compatibility
- **Zero-config first**: Works immediately using `.gitignore` and built-in exclude defaults even without `.mousepeek.toml`. Never leave temporary state files in the target repository working tree.
- **Honest uncertainty**: Syntax parsers can miss dynamic dispatch, macros, or string-based routing. **Never conclude "no references" without cross-checking via lexical search (`refs` or `grep`).**
- **Precedence**: Workflow specifics > [`rules/00-core.md`](./rules/00-core.md) (turn budgets, prompt cache protection, and honest uncertainty always hold without exception).

## 3. Repository Hygiene

- Version-control only navigation/verification rules, the targeted AST CLI (`tools/`), declarative queries (`queries/`), templates/checklists, tests/eval utilities, and export scripts (`export/`).
- Never commit external target repo caches, transient state files, personal paths, or `dist/` build artifacts.
