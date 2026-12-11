# Backend: CLI-Accelerated (`cli-accelerated`)

Command mapping when `tools/mousepeek.mjs` (or installed `mousepeek` / `mpeek`) is available.  
The CLI runs on a **lazy-loaded Tree-sitter (WASM) AST engine + declarative `.scm` queries** (zero native build), enforces step budgets mechanically, and leaves no temporary files in the target repository.

> Replace `mousepeek` below with `node <path>/mousepeek.mjs` when running directly. Pass `--root <target-dir>` if the target repo is not the current working directory.

## 1. Bounded Discovery & 1-Shot Context (`locate`)

```bash
# Step 1: Reset budget + repo tree (auto depth-2 compression over budget) + keyword hits
mousepeek find start [--base|--wide] [--session ID] <word1> <word2> ...

# Step 2: Declarations with inheritance / Markdown headings / Protobuf (<= 80-line files auto-inlined)
mousepeek find skeleton [--session ID] [--no-inline] <file1> <file2> ...

# Step 3 (recommended — 1-shot): Body (member outline for large classes) + AST callees/imports + callers + uncertainty
# Supports `Class::method`, `Class.method`, C++ templates (`Class<T>::method`), auto-budgeted on batches
mousepeek peek [--callers N|--no-callers] [--callees N|--no-callees] [--body-lines N] <symbol|file::symbol> ...

# Step 3 (doc sections / line spans): Read doc sections or line ranges (160-line & output budget cap; batch 4-8)
mousepeek find body [--session ID] <symbol|file::symbol|file#Heading|file:start-end> ...

# Inspect current mode and remaining rounds
mousepeek find limits [--session ID]
```

- `peek` and `refs` use a 2-stage pipeline: fast lexical prefilter (`git grep -l -I --untracked`, JS fallback for non-git dirs) -> targeted AST parsing only on matched files, backed by an incremental `(mtime, size)` + `.scm`-hash cache in the OS temp directory (lock-free atomic merge for concurrent agents).
- `peek`, `refs`, `find skeleton`, and `find body` all enforce an ~8.5 KB stdout budget to prevent host tool truncation. Check `# summary:`, `# uncertainty: AST ERROR/macros`, and `# callers distribution:` to expand specific modules or symbols with `refs` only when needed.
- Batch `find body` in chunks of 4–8 targets so the 8.5 KB budget does not truncate individual bodies prematurely.
- Exceeding per-call item caps (`base`: skeleton 10/2, body 15/3 | `wide`: skeleton 20/4, body 30/5) or round limits causes the CLI to reject the request. Use `--session <ID>` to isolate parallel sessions on the same repo.
- On rejection, narrow candidates and retry—or if rounds are exhausted, finalize the scope plan from evidence already read.

## 2. In-Edit Lookup & Post-Edit Verification (`edit-verify`)

```bash
# Lexical / regex reference search with path scoping, exclusions, OR/AND, regex, AST code-only, no-tests, enclosing symbol
mousepeek refs [--path|-p <dir|file>] [--exclude|-x <path|substr>] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [--limit 80] [--substring] [-i] <word|pattern>...

# Added / edited / removed symbols + 1-hop callers impact vs HEAD (or --base-ref)
mousepeek changed [--base-ref HEAD] [--callers N|--no-impact] [--product-only] [--path|-p <dir|file>] [--exclude|-x <substr>]
```

- `refs` reads live files and prints matches ordered **product -> test -> generated -> docs** with enclosing symbol `qualname`.
- On large repos, combine `--path <dir|file>` (repeatable or comma-separated), `--code-only` (AST comment/string stripping), and `--no-tests` to cut noise immediately.
- For high-frequency virtual methods (`read`/`write`) or multi-token signatures, filter in one call with `--and` (all tokens on the same line) or `-E`/`--regex`. If one file hogs the matches, follow the `# top matching file:` hint and re-run with `--exclude` / `-x <file>`.
- Query multiple keywords together (`refs --path <dir> word1 word2`) instead of splitting calls. If exact matches return 0, `refs` hints partial-match counts for `--substring`.
- `changed` computes leaf symbol-level diffs across `git diff` and `git ls-files --others`, and prints a compact diff preview + bounded 1-hop callers impact in one call (pass `--no-impact` for symbol list only).

## 3. Optional Repo Config & LSP Boundary

- **Zero-config defaults**: Respects `git ls-files` (`.gitignore`) plus built-in excludes (`node_modules`, `build`, `dist`, `__pycache__`, etc. globally; `vendor`, `third_party`, `ThirdParty`, `external` at repo root only).
- **Optional `.mousepeek.toml`**: Only needed when custom `exclude`, `test`, or `mode` overrides are required ([`templates/mousepeek.toml`](../../templates/mousepeek.toml)).
- **Role split with LSP**: Use LSP (`clangd`, `tsserver`, `rust-analyzer`, `pyright`) or builds for compiler-grade type/overload resolution; use `mousepeek` for fast bounded 3-step scoping, lexical residual checks (`refs`), and symbol diffs (`changed`).
