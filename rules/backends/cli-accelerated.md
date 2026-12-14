# Backend: CLI-Accelerated (`cli-accelerated`)

Command mapping when `tools/mousepeek.mjs` (or installed `mousepeek` / `mpeek`) is available.  
The CLI runs on a **lazy-loaded Tree-sitter (WASM) AST engine + declarative `.scm` queries** (zero native build), enforces step budgets mechanically, and leaves no temporary files in the target repository.

> Replace `mousepeek` below with `node <path>/mousepeek.mjs` when running directly. Pass `--root <target-dir>` if the target repo is not the current working directory.

## 1. Bounded Discovery & 1-Shot Context (`locate`)

```bash
# Step 1 (optional when paths are already known): Reset budget + repo tree + keyword hits
mousepeek find start [--base|--wide] [--session ID] <word1> <word2> ...

# Step 2: Declarations with inheritance / Markdown headings / Protobuf (<= 80-line files auto-inlined; auto-inits base session)
mousepeek find skeleton [--session ID] [--no-inline] <file1> <file2> ...

# Step 3 (recommended — 1-shot): Body (member outline for large classes) + AST callees/imports + callers + uncertainty
# Supports `Class::method`, `Class.method`, C++ templates (`Class<T>::method`), auto-budgeted on batches
mousepeek peek [--callers N|--no-callers] [--callees N|--no-callees] [--body-lines N] <symbol|file::symbol> ...

# Step 3 (doc sections / line spans): Read doc sections or line ranges (160-line & output budget cap; auto-inits base session)
mousepeek find body [--session ID] <symbol|file::symbol|file#Heading|file:start-end> ...

# Inspect current mode and remaining rounds
mousepeek find limits [--session ID]
```

- `peek`, `refs`, and `find start` use a 2-stage pipeline: fast Stage-1 lexical prefilter (`rg` if available -> `git grep` -> JS fallback) -> targeted Tree-sitter AST parsing only on matched files, backed by an incremental `(mtime, size)` + `.scm`-hash cache (including packed `skipSpans` so `--code-only` hits disk cache) in the OS temp directory using lock-free atomic merges.
- When file paths are already known, call `find skeleton`, `peek`, or `find body` directly without a prior `find start` (a `base` session is lazily initialized automatically).
- `peek`, `refs`, `find skeleton`, and `find body` all enforce an ~8.5 KB stdout budget to prevent host tool truncation. Check `# summary:`, `# uncertainty: AST ERROR/macros`, and `# callers distribution:` to expand specific modules or symbols with `refs` only when needed.
- Batch `find body` in chunks of 4–8 targets so the 8.5 KB budget does not truncate individual bodies prematurely.
- Exceeding per-call item caps (`base`: skeleton 10/2, body 15/3 | `wide`: skeleton 20/4, body 30/5) or round limits causes the CLI to reject the request. Use `--session <ID>` to isolate parallel sessions on the same repo.
- On rejection, narrow candidates and retry—or if rounds are exhausted, finalize the scope plan from evidence already read.

## 2. In-Edit Lookup, Structural AST Search & Post-Edit Verification (`edit-verify`)

```bash
# Lexical / regex search across all non-binary text files (+ context lines -C/-A/-B, -l/--files, -c/--count)
mousepeek refs [--path|-p <dir|file>] [--exclude|-x <path|substr>] [--code-only] [--no-tests|--product-only] [--and] [--regex|-E] [-C|-A|-B N] [-l|--files] [-c|--count] [--limit 80] [--substring] [-i] <word|pattern>...

# Structural AST queries (1-shot definitions, kinds, direct + transitive + import-alias subclasses / trait impls)
mousepeek refs --defs [--kind class,struct,interface,trait,impl,enum,type,fn,method] [--path <dir>] [pattern...]
mousepeek refs --subclasses <Base> [--product-only] [--path <dir>]

# Added / edited / removed symbols + 1-hop callers impact vs HEAD (or --base-ref)
mousepeek changed [--base-ref HEAD] [--callers N|--no-impact] [--product-only] [--path|-p <dir|file>] [--exclude|-x <substr>]

# Optional persistent stdio MCP server (warm WASM + AST cache; keeps 8.5KB budgets without CLI 3/5-round refusal)
mousepeek mcp [--root <target-dir>]
```

- `refs` searches all non-binary text files (no silent extension drops) and prints matches ordered **product -> test -> generated -> docs** (lockfiles deprioritized to `generated`) with enclosing symbol `qualname`.
- Use `-c`/`--count` or `-l`/`--files` to map match distribution before narrowing; use `-C 2` (or `-A`/`-B`) for multiline calls, decorators, or templates without extra `body` reads.
- Use `--subclasses <Base>` for hierarchy/override audits (resolves multi-hop inheritance, scoped import aliases like `import Foo as BaseFoo`, and cross-file type aliases like C++ `using`/`typedef` or TS/Rust `export type`/`pub use`) and `--defs --kind <k>` for definition-only lookup.
- On large repos, combine `--path <dir|file>` (repeatable or comma-separated), `--code-only` (AST comment/string stripping with warm `skipSpans` cache), and `--no-tests` to cut noise immediately.
- For high-frequency virtual methods (`read`/`write`) or multi-token signatures, filter in one call with `--and` (all tokens on the same line) or `-E`/`--regex`. If one file hogs the matches, follow the `# top matching file:` hint and re-run with `--exclude` / `-x <file>`.
- Query multiple keywords together (`refs --path <dir> word1 word2`) instead of splitting calls. If exact matches return 0, `refs` hints `--substring` / `-i`.
- `changed` computes leaf symbol-level diffs across `git diff` and `git ls-files --others`, and prints a compact diff preview + bounded 1-hop callers impact in one call (pass `--no-impact` for symbol list only).

## 3. Optional Repo Config & LSP Boundary

- **Zero-config defaults**: Respects `git ls-files` (`.gitignore`) plus built-in excludes (`node_modules`, `build`, `dist`, `__pycache__`, etc. globally; `vendor`, `third_party`, `ThirdParty`, `external` at repo root only).
- **Optional `.mousepeek.toml`**: Only needed when custom `exclude`, `test`, or `mode` overrides are required ([`templates/mousepeek.toml`](../../templates/mousepeek.toml)).
- **Role split with LSP**: Use LSP (`clangd`, `tsserver`, `rust-analyzer`, `pyright`) or builds for compiler-grade type/overload resolution; use `mousepeek` for fast bounded 3-step scoping, lexical residual checks (`refs`), and symbol diffs (`changed`).
