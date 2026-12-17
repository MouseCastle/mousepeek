# mousepeek

**Peek the skeleton first. Bounded 3-step code navigation for AI coding agents — Tree-sitter AST + declarative `.scm` queries, zero native build.**

English | [한국어](./README.ko.md)

`mousepeek` is a practical rules-first navigation protocol and lightweight Tree-sitter (WASM) CLI for Codex, Claude Code, Antigravity, and Gemini CLI. It helps coding agents **reduce exploration turns and context bloat**, and **verify symbol-level impact after edits** without running background daemons or maintaining stale whole-repo databases.

Follows the same SSOT, progressive-disclosure, and Skill/Plugin packaging structure as [`mousepad`](https://github.com/MouseCastle/mousepad).

## Why `mousepeek`?

AI coding agents rarely burn tokens because they lack a search tool. Most exploration cost comes from **long sequential loops**—opening files one by one and re-reading an ever-growing context window every turn—or from heavy always-on tool schemas and stale local indexes.

`mousepeek` splits navigation into two lightweight layers—**① Rules / On-demand Skill** and **② Targeted 2-stage AST CLI (`tools/mousepeek.mjs`)**—built around a few grounded principles:

- **Bounded 3-step discovery (`start -> skeleton -> peek/body`)**: Map candidate files, inspect declaration skeletons (with inheritance/implements on one line, auto-inlining short files <= 80 lines), then read only the symbols or ranges needed. When paths are already known, `skeleton`/`body` lazily initialize a `base` session without forcing a `find start` turn.
- **`rg`-accelerated Stage-1 + targeted WASM AST (no stale DB, no native build)**: Uses `rg` when installed (automatically falling back to `git grep` -> JS) across all non-binary text files—so `refs` never silently drops extensions—and lazily loads only the Tree-sitter `.wasm` + `.scm` grammars needed for matched code files. Incremental caches (including packed `skipSpans` for `--code-only`) live out-of-tree in the OS temp directory using lock-free atomic merges.
- **Structural AST queries & optional persistent MCP server**: Supports `-C`/`-A`/`-B` context lines, `-l`/`-c` summaries, `--defs`/`--kind`, and transitive + import/cross-file type-alias `--subclasses <Base>` in 1 shot, plus an optional zero-dependency stdio MCP server (`mousepeek mcp` / `mousepeek-mcp`) that keeps WASM grammars and AST caches warm in memory.
- **Respect prompt cache and stdout budgets**: Batches lookups per turn and caps verbose outputs at ~8.5 KB with directory distribution and exclude hints so tool outputs do not silently truncate.
- **Compute-Route 3-Tier Callees & Indirect Dispatch Visibility (`v0.4–v0.5`)**: `peek` classifies outbound 1-hop callees into `spine` (compute/dataflow route) -> `[state/cache]` (retention/ring branches) -> `[obs]` (assertions/logging/NVTX/debug guards), protects the 14-symbol cross-file lookup cap from logging starvation, lists callees in execution order, prints `# filtered-sinks:` by default (`--all-callees` / MCP `includeSinkCallees: true` to include `[obs]`), surfaces indirect callers (`[table-ref]`, `[macro-reg]`, `[ffi-bind]`) without counting prototypes/sibling definitions, and emits outbound `# dynamic-callees` hints.
- **Honest uncertainty**: Pure syntax parsers do not run a compiler or preprocessor. When AST `ERROR` nodes or macros are detected, `mousepeek` surfaces an explicit `# uncertainty:` line with a `refs` cross-check hint instead of guessing.
- **Good fit / Less needed**: Most useful when scoping multi-file or cross-module edits. If you already know the exact 1–2 files and line range, plain `read`/`grep` is often enough; when compiler-grade type resolution or overload inference is needed, pair `mousepeek` with an LSP (`clangd`, `pyright`, `rust-analyzer`, `tsserver`).

## Quick Start

```bash
git clone https://github.com/MouseCastle/mousepeek.git
cd mousepeek
npm install
```

### Usage Modes
- **Install as a Skill or Plugin (recommended for CLI agents)**: Run `npm run export:skill` or `npm run export:antigravity` / `npm run export:claude` so navigation rules load on demand only for coding tasks. See [`export/README.md`](./export/README.md) for paths and options (including `--self-contained`).
- **Run as a persistent stdio MCP Server (recommended for MCP hosts)**: Run `node tools/mcp-server.mjs --root /path/to/repo` (or `mousepeek mcp` / `mousepeek-mcp`) to expose 6 compact tools (`mousepeek_start`, `mousepeek_skeleton`, `mousepeek_peek`, `mousepeek_body`, `mousepeek_refs`, `mousepeek_changed`) with warm in-memory WASM grammars and AST cache. Supports both NDJSON and header-order-independent `Content-Length` framing, and keeps 8.5 KB per-call budgets without tripping CLI's 3/5-round refusal on parallel batches.
- **Run CLI directly (Zero-config, Node.js 18+)**: Runs directly against any target repo without copying files or leaving temporary artifacts behind. Automatically accelerates Stage-1 scans with `rg` when on `PATH` (or via `MOUSEPEEK_RG_BIN`), with `git grep` and JS fallback.
- **Global alias (optional)**: Run `npm link` in the repo root to expose `mousepeek`, `mpeek`, and `mousepeek-mcp` globally.
- **Run regression tests**: `npm test` compiles all 11 `.scm` queries and runs edge-case, concurrency, P0/P1 CLI, and MCP stdio tests.

### MCP Client Configuration (Claude Code / Antigravity / Cursor)

```json
{
  "mcpServers": {
    "mousepeek": {
      "command": "node",
      "args": ["/path/to/mousepeek/tools/mcp-server.mjs"]
    }
  }
}
```

> **Single server across multiple repositories**: Every MCP tool accepts an optional `root` parameter (defaulting to `--root <dir>` if passed at startup, otherwise `cwd`) and maintains an isolated warm `LazyAstCache` per repository. Pass `"--root", "/path/to/target-repo"` only if you want a fixed default root.  
> If `rg` is installed outside your default `PATH`, add `"env": { "MOUSEPEEK_RG_BIN": "/path/to/rg" }`. Without `rg`, Stage-1 falls back automatically to `git grep` -> JS.

### CLI Walkthrough

```bash
# Step 1 (optional when paths are known): Repo tree + keyword candidate files (0 WASM loaded)
node tools/mousepeek.mjs find start --root /path/to/repo auth token refresh

# Step 2: Declaration skeletons with inheritance (<= 80-line files auto-inlined; auto-inits base session)
node tools/mousepeek.mjs find skeleton --root /path/to/repo src/auth/session.py src/auth/tokens.py

# Step 3 (1-shot): Symbol body (160-line cap) + AST callees/imports + balanced callers + uncertainty
node tools/mousepeek.mjs peek --root /path/to/repo SessionManager::refresh

# Lexical / regex cross-check across all text files (-C context, -l/-c summaries, --and, -E, --code-only)
node tools/mousepeek.mjs refs --root /path/to/repo -c --code-only --no-tests refresh_token
node tools/mousepeek.mjs refs --root /path/to/repo -C 2 --path src/auth --code-only refresh_token

# Structural AST search (definitions, kinds, direct + transitive + import/cross-file type-alias subclasses / trait impls)
node tools/mousepeek.mjs refs --root /path/to/repo --subclasses SQLCompiler --product-only
node tools/mousepeek.mjs refs --root /path/to/repo --defs --kind class,interface --path src/

# Post-edit verification: leaf symbol diffs + compact diff preview + bounded 1-hop callers
node tools/mousepeek.mjs changed --root /path/to/repo --product-only

# Optional persistent stdio MCP server (NDJSON + Content-Length auto-detected)
node tools/mousepeek.mjs mcp --root /path/to/repo
```

### Example Output (`skeleton` & `peek`)

```text
## src/detectors.hpp  (140 lines)
     3-18  class     demo::BaseAlgo
    13-17  method    demo::BaseAlgo::load
    20-25  class     demo::FastDetector : BaseAlgo
    27-31  class     demo::ImplDetector : FastDetector
```

```text
## AuthService::refresh  src/auth.ts:8-11  [method]
    8    async refresh(token: string): Promise<string> {
    9      return fetchRecord<string>(token);
   10    }

### 1-hop callees (AST project calls)
  fetchRecord  (src/auth.ts:3)

# imports (1): ./client
# summary: callers product 0 / test 0 / docs 0 (lexical 0 lines) | callees exact 1 / ambig 0 | full lexical check: refs refresh
```

## Benchmarks

Measured against four pinned public repositories across C++, TypeScript, Python, and Rust (`opencv@32eb7ee` 10-module checkout, `vite@38cc8c9`, `django@27c5302`, `ripgrep@3e85c6c`) using Node.js and `rg 14.1.1` as a strong lexical baseline.

### 1. Deterministic CLI Compression & Persistent MCP Latency (`v0.3.0`)

Comparing reading three large core files directly vs `mousepeek find skeleton` (CLI cold / warm vs persistent `mousepeek mcp` warm in-memory), plus literal whole-word `rg -n -w` vs `mousepeek refs --product-only` (`rg` Stage-1 enabled):

| Repository (Commit / Lang) | 3 Core Files (Lines / Size) | `skeleton` Output | Reduction | `skeleton` Cold / Warm CLI / **Warm MCP** | `rg -n -w` vs `refs` (warm) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| **`opencv`** (`32eb7ee` / C++, 10 modules) | 9,942 L / 496.5 KB | 8.4 KB | **-98.3%** | 460ms / 97ms / **5ms** | 789ms vs **391ms** |
| **`django`** (`27c5302` / Python) | 8,471 L / 349.4 KB | 8.3 KB | **-97.6%** | 443ms / 262ms / **17ms** | 3,446ms vs 3,791ms |
| **`vite`** (`38cc8c9` / TypeScript) | 2,434 L / 72.9 KB | 4.6 KB | **-93.6%** | 244ms / 130ms / **5ms** | 558ms vs **507ms** |
| **`ripgrep`** (`3e85c6c` / Rust) | 2,304 L / 84.4 KB | 7.0 KB | **-91.7%** | 534ms / 96ms* / **13ms** | 566ms vs 1,135ms |

*Persistent `mousepeek mcp` keeps WASM grammars and per-repo `LazyAstCache` warm in memory (5–17ms per 3-file skeleton), eliminating per-call Node/WASM cold-start overhead. (`ripgrep` warm CLI is 96ms on hot OS cache; 732ms on cold Windows sandbox cache.)*

### 2. C++ Macro Masking Recovery (`opencv@32eb7ee`)

Raw `tree-sitter-cpp` often collapses on declaration attribute macros (`CV_EXPORTS_W`, `CV_WRAP`, `CV_FINAL`). Generic 1:1 offset-preserving macro masking recovers structure without a C++ preprocessor:

| Header | Lines | Raw `ERROR` Nodes | `mousepeek` `ERROR` Nodes | Reduction | Extracted Classes (Raw -> `mousepeek`) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `core.hpp` | 3,566 | 172 | 7 | **-95.9%** | 9 -> 23 |
| `persistence.hpp` | 1,289 | 78 | 3 | **-96.2%** | 11 -> 8 (false splits removed) |
| `imgproc.hpp` | 4,710 | 228 | 4 | **-98.2%** | 8 -> 8 (239 symbols) |
| `dnn.hpp` | 2,164 | 341 | 46 | **-86.5%** | 18 -> 20 |

### 3. End-to-End Agent Comparison vs Strong `rg` Baseline (CLI & MCP)

Both arms used the same `flash` model, identical pre-change analysis prompts, and cold caches. The baseline used `rg 14.1.1` with explicit instructions to use targeted line-range reads. `CLI` runs included Turn-1 rule-loading tokens and per-call shell/Node startup; `MCP` runs used the persistent `mousepeek mcp` server directly (0 workspace `read_file` bypasses; includes 1 host Turn-1 lazy MCP schema read of 5 JSON files). Every run listed below achieved 100% recall with 0 false positives.

| Scenario (Repo / Scope) | Arm | Turns | Tool Calls | Peak Context | Total Tokens | Wall Time |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| **Blind discovery** (`django`, `QuerySet.iterator()` streaming & backend audit, 3,889 files) | Strong `rg` | 19 | 48 | 62.3k | 674.7k | 114s |
| | `mousepeek` CLI | **11 (-42.1%)** | **23 (-52.1%)** | **56.8k (-8.9%)** | **378.7k (-43.9%)** | **111s (-2.6%)** |
| **Cross-module & macro discovery** (`opencv`, `cv::Algorithm` 10-module audit, 1,933 files) | Strong `rg` | 12 | 37 | 56.5k | 449.4k | **105s** |
| | `mousepeek` CLI | **9 (-25.0%)** | **24 (-35.1%)** | **51.6k (-8.7%)** | **303.3k (-32.5%)** | 107s (+1.9%) |
| **Known-path audit** (`django`, `SQLCompiler` subclasses, 3,889 files) | Strong `rg` | **8** | **28** | 51.2k | 246.0k | **59s** |
| | `mousepeek` v0.3 CLI | **8 (0.0%)** | 31 (+10.7%) | 56.3k (+9.8%) | 265.0k (+7.7%) | 124s* |
| | **`mousepeek` v0.3 MCP** | 9** (+12.5%) | 29** (+3.6%) | **38.5k (-24.8%)** | **212.1k (-13.8%)** | 60s (+1.7%) |
| **Small workspace trait audit** (`ripgrep`, `Matcher` / `Sink` crates, 149 files) | Strong `rg` | 16 | **26** | **70.9k** | 688.1k | **89s** |
| | `mousepeek` v0.3 CLI | **11 (-31.3%)** | 44 (+69.2%) | 79.5k (+12.1%) | **472.2k (-31.4%)** | 143s* |
| **Known-path pipeline** (`vite`, `PluginContainer` + `ModuleGraph`, 2,236 files) | Strong `rg` | 14 | 32 | 73.2k | 598.7k | 81s |
| | `mousepeek` v0.2 / v0.3 CLI | 12–13 (-7 to -14%) | 42–44 (+31 to +38%) | 71.7–88.2k | 472.5–637.7k*** | 114–148s* |
| | **`mousepeek` v0.3 MCP** | **11 (-21.4%)** | **28** (-12.5%) | **63.3k (-13.5%)** | **380.7k (-36.4%)** | **64s (-21.0%)** |

*\*v0.3 CLI runs executed 3 subagents concurrently (contending on disk/CPU) and paid per-call shell+Node cold start. \*\*MCP counts include 1 Turn-1 lazy schema-load turn (5 schema reads, ~2s) in the host; work calls were 23 (`django`) and 22 (`vite`). \*\*\*Single-run variance in `vite` v0.3 CLI reflected a 9.4k-token final report vs 3k in v0.2.*

**Takeaway — Practical Usage Guide:**

| Environment / Task | Recommended Setup | Why |
| :--- | :--- | :--- |
| **MCP-capable host** (Claude Code, Antigravity, Cursor) | **`mousepeek mcp`** as default navigator | Keeps WASM grammars + AST cache hot in memory (**5–17ms** warm 3-file `skeleton`), skips rule-doc loading, and in live E2E beats `rg` on `vite` across all 5 metrics (`-21%` turns, `-36%` tokens, `-21%` wall time) and on `django` in tokens (`-14%`) and peak context (`-25%`) at matching wall time (`60s` vs `59s`). |
| **CLI-only agent** (large repos, blind discovery, C++ macros, `--subclasses`, `changed`) | **Skill/Plugin + `mousepeek` CLI** | Strong turn/token reduction (`-25%` to `-42%` turns, `-31%` to `-44%` tokens) and 100% recall on multi-hop/alias inheritance (`django` `SQLCompiler` 7/7 vs `rg` 4/7). |
| **Known 1–2 file literal lookup** (`< 10` turns, CLI-only) | **Plain `rg` + line-range read** | Avoids CLI per-call shell/Node startup and Turn-1 rule-loading overhead when structural compression is not needed. |
| **Compiler-grade types, templates, or overload resolution** | **Pair with LSP** (`clangd`, `pyright`, `rust-analyzer`, `tsserver`) | `mousepeek` is a syntax/AST navigator without a compiler or preprocessor; pair it with LSP or builds when semantic type proof is required. |

## Components

| Area | Files | Role |
| :--- | :--- | :--- |
| **Core Principles** | [`rules/00-core.md`](./rules/00-core.md) | Turn budget, prompt cache protection, honest uncertainty, `qualname` recording, zero pollution |
| **Workflows** | [`rules/workflows/`](./rules/workflows/) | 3-step locate ([`locate.md`](./rules/workflows/locate.md)), edit & verify ([`edit-verify.md`](./rules/workflows/edit-verify.md)), refactor boundaries ([`refactor-scope.md`](./rules/workflows/refactor-scope.md)) |
| **Backends** | [`rules/backends/`](./rules/backends/) | Parallel native tools ([`native-tools.md`](./rules/backends/native-tools.md)), CLI acceleration ([`cli-accelerated.md`](./rules/backends/cli-accelerated.md)) |
| **Targeted AST CLI, MCP & Queries** | [`tools/`](./tools/), [`queries/`](./queries/) | 2-stage `rg`/AST CLI ([`mousepeek.mjs`](./tools/mousepeek.mjs)), persistent stdio MCP server ([`mcp-server.mjs`](./tools/mcp-server.mjs)), lazy WASM AST engine ([`_ast.mjs`](./tools/_ast.mjs)), 11 declarative queries ([`queries/*.scm`](./queries/)) |
| **Regression Tests & Offline Eval** | [`test/`](./test/), [`eval/`](./eval/) | Query/edge-case/concurrency suite ([`mousepeek.test.mjs`](./test/mousepeek.test.mjs)) and 4-way anti-overfit bypass analyzer ([`analyze-bypasses.mjs`](./eval/analyze-bypasses.mjs)) |
| **Templates & Checklists** | [`templates/`](./templates/), [`checklists/`](./checklists/) | Scope plan ([`scope-plan.md`](./templates/scope-plan.md)), optional repo config ([`mousepeek.toml`](./templates/mousepeek.toml)), pre-finish gate ([`edit-gate.md`](./checklists/edit-gate.md)) |
| **Packaging** | [`export/`](./export/README.md) | Export SSOT into Skill (`SKILL.md`) or Plugin (`plugin.json`) bundles with link, syntax, and query verification |

### Supported Languages (Lazy Tree-sitter WASM + `.scm` Queries)
- **C**, **C++**, **Python**, **JavaScript**, **TypeScript / TSX**, **Go**, **Rust**, **Java**, **C#**, **Kotlin** (lazy-loads only the `.wasm` and `.scm` grammars for extensions actually touched; includes generic C/C++ declaration attribute-macro masking)
- **Markdown** (`#` headings & `file#Section`), **Protobuf** (`message`/`service`/`rpc`/`enum`), **CMake** (`add_library`/`add_executable`/`function`/`macro`) — zero-WASM built-in extractors
- Unsupported extensions fall back cleanly to line spans (`file:start-end`) and lexical `refs`.

## Supported Agent Platforms

| Platform | Entrypoint | Role |
| :--- | :--- | :--- |
| **Codex / Standard Agents** | [`AGENTS.md`](./AGENTS.md) | Frozen Single Source of Truth (SSOT) execution contract & router |
| **Claude Code** | [`CLAUDE.md`](./CLAUDE.md) | Thin Claude Code adapter (`@AGENTS.md`) |
| **Antigravity / Gemini CLI** | [`GEMINI.md`](./GEMINI.md) | Thin Antigravity / Gemini CLI adapter |

## Repository Structure

```text
mousepeek/
├── AGENTS.md                        # Frozen runtime contract & router (SSOT)
├── CLAUDE.md                        # Claude Code entrypoint
├── GEMINI.md                        # Antigravity / Gemini CLI entrypoint
├── LICENSE                          # MIT License
├── package.json                     # CLI & MCP bins (`mousepeek`, `mpeek`, `mousepeek-mcp`) & npm scripts
├── rules/
│   ├── 00-core.md                   # Core invariants
│   ├── workflows/
│   │   ├── locate.md                # Bounded 3-step locate (start -> skeleton -> peek/body)
│   │   ├── edit-verify.md           # In-edit lookup & post-edit changed / refs check
│   │   └── refactor-scope.md        # Multi-file class/module boundary audit
│   └── backends/
│       ├── native-tools.md          # Parallel grep/read batching without CLI
│       └── cli-accelerated.md       # mousepeek CLI mapping & LSP boundary guide
├── tools/
│   ├── mousepeek.mjs                # Thin CLI entrypoint & command router
│   ├── mcp-server.mjs               # Zero-dependency persistent stdio MCP server (NDJSON + Content-Length)
│   ├── _ast.mjs                     # Lazy Tree-sitter WASM runtime & public facade
│   └── lib/                         # Modular constants, rg/git config/fs, atomic cache, structural query, format, symbols, AST helpers & commands/
├── queries/
│   └── *.scm                        # Declarative symbol, call, import, comment, and uncertainty queries
├── test/
│   ├── mousepeek.test.mjs           # `npm test` regression, concurrency, and smoke suite
│   └── fixtures/edge-cases/         # Minimal synthetic edge-case fixtures
├── eval/
│   └── analyze-bypasses.mjs         # `npm run eval:bypasses` offline 4-way anti-overfit analyzer
├── templates/
│   ├── scope-plan.md                # 3-category scope plan format
│   └── mousepeek.toml               # Optional per-repo exclude/test/mode overrides
├── checklists/
│   └── edit-gate.md                 # Pre-report verification checklist
└── export/
    ├── README.md                    # Skill & Plugin packaging guide
    ├── export-skill.mjs             # Standard Agent Skill packager + verifier
    ├── export-plugin.mjs            # Antigravity & Claude Code Plugin packager + verifier
    └── _lib.mjs                     # SSOT collector, link rewriter, and integrity verifier
```

## Offline Query Improvement Loop

Instead of bloating `AGENTS.md` whenever a language edge case appears, `mousepeek` keeps the runtime prompt contract frozen and improves extraction through data:

1. Run `npm run eval:bypasses -- <transcript.jsonl>` to separate real `PARSER_QUERY_MISS` findings from budget caps or agent habits.
2. Add a minimal anonymized snippet to `test/fixtures/edge-cases/` and an assertion in `test/mousepeek.test.mjs`.
3. Refine only the relevant `queries/<lang>.scm` (or generic masker) and run `npm test`.

Found a missed symbol or broken span? Open an issue using the **Parser / Query Miss** template with a 5–15 line snippet.

## Related Projects

- [`mousepad`](https://github.com/MouseCastle/mousepad) — SSOT document & diagram toolkit sharing the same progressive-disclosure Skill/Plugin architecture.
- [`mousetrap`](https://github.com/MouseCastle/mousetrap) — Zero-dependency mechanical bottleneck analysis engine (CLI + MCP) for C++/CUDA/PTX/Nsight and Python.

## License

This project is licensed under the [MIT License](./LICENSE).
