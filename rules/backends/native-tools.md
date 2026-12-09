# Backend: Native Tool Batching (`native-tools`)

Fallback execution mapping when the `mousepeek` CLI is unavailable, achieving the same bounded 3-step and token-saving discipline with built-in tools (`grep`/`ripgrep`, `find`/`glob`, `read_file`, `git diff`).

## 1. Three-Step Mapping (Without CLI)

| Step | Goal | Native Tool Execution (Batch in 1 Turn) |
| :--- | :--- | :--- |
| **1. `start`** | Repo layout + keyword candidate files | Run 1 directory listing (`find`/`glob`, depth 2–3) + parallel `grep --files-with-matches` for 3–6 core keywords in **one turn** |
| **2. `skeleton`** | Declarations & headings of candidates | On candidate files (max `base` 10 / `wide` 20), run **parallel declaration regex `grep`** (e.g. `^(def\|class\|func\|struct\|interface\|export\|##)`) or header reads |
| **3. `body`** | Read only needed symbol bodies | Using line numbers from Step 2, batch **parallel `read_file(StartLine, EndLine)`** capped at **160 lines per item** |

## 2. Post-Edit Verification (`edit-verify`)

- **`changed` fallback**: Run `git diff --stat` and `git diff -U0` hunk headers (`@@ ... @@ <signature>`) to identify edited or removed symbols.
- **`refs` fallback**: Run word-boundary `grep` (`\b<symbol>\b`) across code, tests, and docs for every edited, renamed, or deleted symbol.

## 3. Key Guardrails in Native Mode

- **No 1-file-per-turn serial reads**: Opening 5 files across 5 turns compounds cache-read tokens. Always **batch parallel tool calls** in a single turn.
- **No blind full-file dumps**: Never read files > 500 lines without a line range; locate line numbers in Step 2 first.
- **Self-enforce budgets**: Without the CLI guard, track and respect the round caps yourself: `base` (`skeleton` 2 / `body` 3 rounds) and `wide` (`skeleton` 4 / `body` 5 rounds).
