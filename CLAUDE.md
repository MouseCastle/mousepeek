# CLAUDE.md — Claude Code Entrypoint

This repository is the `mousepeek` bounded code navigation & verification toolset compatible with `AGENTS.md`, `CLAUDE.md`, and `GEMINI.md`.  
All core instructions and routing live in `AGENTS.md` as the Single Source of Truth (SSOT).

@AGENTS.md

## Claude Code Execution Notes

- Follow the execution protocol in `AGENTS.md` before exploring or modifying a codebase.
- Read `rules/00-core.md` and the matching workflow (`rules/workflows/`) and backend (`rules/backends/`) rules directly before proceeding.
- Never open whole files sequentially during discovery; use `mousepeek` CLI (`tools/mousepeek.mjs`) or parallel `Grep`/`Read` batching within the 3-step (`start -> skeleton -> peek/body`) budget.
- Before reporting completion, run through `checklists/edit-gate.md` to verify symbol diffs and residual references.
