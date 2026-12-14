# Workflow: Bounded 3-Step Locate (`locate`)

Apply when locating bugs, finding feature insertion points, or scoping edits before changing code.  
Goal: shorten **"understand entire codebase -> locate edit area -> edit"** into **"locate edit area within budget -> edit"**.

## 1. Four-Step Procedure (and Fast-Paths)

- **Known-path fast-path**: When target file paths are already known (even without a prior `find start`), call `skeleton`, `peek <file::symbol>`, or `body` directly (`base` session auto-initializes lazily; files `<= 80` lines auto-inline). For single-file edits, jump straight to `peek <file::symbol>` or a line-range read.
- **2-step shortcut for clear symbols**: If core symbol names are clear right after Step 1 (`start`), skip Step 2 (`skeleton`) and run `peek <symbol...>` (body + 1-hop calls/imports + uncertainty count) to lock down the scope directly.

1. **Step 1 — `start` (Repo layout + keyword candidate files)**
   - Pass 3–8 core domain words, identifiers, or error phrases in one call.
   - Get the directory structure (auto depth-2 summary + matched directories when over budget) and top matching files per keyword in one turn.
2. **Step 2 — `skeleton` (Declarations, inheritance & doc headings)**
   - Pass only likely candidate files from Step 1 to inspect declarations (functions, classes with `: Base` inheritance, methods, types; `#` headings for Markdown; `message`/`service`/`rpc` for `.proto`) in one batch.
   - **Short files (<= 80 lines)** auto-inline their body to save an extra `body` round-trip.
3. **Step 3 — `peek` or `body` (Symbol body + 1-hop graph / doc sections / line spans)**
   - For key symbols where callers or callees matter, run **`peek <symbol|file::symbol>...`** to get the body (160-line cap) + 1-hop callees/imports/callers + uncertainty summary in one shot.
   - Use `body` for Markdown sections (`file#Heading`) or explicit line ranges (`file:start-end`).
4. **Step 4 — Emit Scope Plan**
   - Output the final scope list following [`templates/scope-plan.md`](../../templates/scope-plan.md).

## 2. Mode Budget

Steps 2 (`skeleton`) and 3 (`body`) may be called additional rounds within limits when needed. Once a limit is reached, stop digging and **finalize the scope list from evidence already read**, marking unread spots as `Verify Caller`.

| Mode | `skeleton` per call | `body` per call | Max rounds (`skeleton` / `body`) | When to use |
| :--- | :--- | :--- | :--- | :--- |
| **`base`** *(default)* | 10 files | 15 targets | 2 / 3 | Normal bug fixes, single-module or focused changes (lowest tokens) |
| **`wide`** | 20 files | 30 targets | 4 / 5 | Cross-layer, cross-module, or high-miss-cost contract changes |

- Do not escalate mode mid-search once chosen at the start.
- Do not switch to `wide` merely because Step 1 returned many keyword hits.
- **Scope with structural & precision filters (`refs`)**: Use `refs --subclasses <Base>` (transitive + import/cross-file type aliases) or `refs --defs --kind <k>` for 1-shot structural audits. On large repos, narrow with `--path <dir|file>`, `--code-only` (warm `skipSpans` cache), `--no-tests`, `-c`/`-l` distribution summaries, `-C 2` context lines, and `--and` / `-E` + `--exclude`.
- **Batch independent lookups cleanly**: Do not run 1 independent `peek`/`refs` per turn; group them into `peek <s1> <s2> ...` or parallel `refs` calls to minimize turn count (cache-read compounding). Batch `find body` in groups of 4–8 targets to avoid 8.5 KB budget slicing.
- **Stop condition**: Once the root symbol chain, direct callers/overrides, and key tests are verified with evidence, stop digging into peripheral utilities and emit Step 4 immediately.

## 3. Output Format

See [`templates/scope-plan.md`](../../templates/scope-plan.md) for the full template.

```text
Edit | <repo-relative path> | <symbol qualname or section title>
Verify Caller | <path> | <symbol qualname> (note reason if unread)
Create | <path> | <symbol or file name>
```

## 4. Anti-Patterns to Avoid

- **Bypassing the budget**: Dropping out to shell `grep`/`find` or raw whole-file reads around the step limits.
- **1-call-per-turn serial browsing / over-exploration**: Splitting independent `peek`/`refs` across turns or continuing to inspect unrelated helpers after root + callers are confirmed.
- **Mid-search clarifying questions**: Pausing to ask the user before completing the scope plan (cools the prompt cache).
- **Verbose option matrices**: Long comparison tables waste output tokens (record forks as a 1-line note under the list).
- **Upfront full-repo map injection**: Stuffing unrelated symbol dumps into the starting context.
