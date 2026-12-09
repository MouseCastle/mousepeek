# GEMINI.md — Antigravity / Gemini CLI Entrypoint

This file is the thin entrypoint adapter for **Antigravity** and **Gemini CLI**.  
The Single Source of Truth (SSOT) for code navigation and verification rules is defined in [`AGENTS.md`](./AGENTS.md).

> Antigravity auto-discovers both `AGENTS.md` and `GEMINI.md`; this file stays minimal to avoid duplicate context loading.

## Execution Notes

1. If [`AGENTS.md`](./AGENTS.md) is not already loaded in context (e.g., standalone Gemini CLI), read it first.
2. Following `AGENTS.md`, load [`rules/00-core.md`](./rules/00-core.md), the matching workflow rules (`rules/workflows/`), and the applicable backend mapping (`rules/backends/`) on demand (Progressive Disclosure).
3. Before final reporting, verify symbol changes and impact with [`checklists/edit-gate.md`](./checklists/edit-gate.md).
