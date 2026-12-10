# mousepeek

**Peek the skeleton first. Bounded 3-step code navigation for AI coding agents — Tree-sitter AST + declarative `.scm` queries, zero native build.**

English | [한국어](./README.ko.md)

`mousepeek` is a practical rules-first navigation protocol and lightweight Tree-sitter (WASM) CLI for Codex, Claude Code, Antigravity, and Gemini CLI. It helps coding agents **reduce exploration turns and context bloat**, and **verify symbol-level impact after edits** without running background daemons or maintaining stale whole-repo databases.

Follows the same SSOT, progressive-disclosure, and Skill/Plugin packaging structure as [`mousepad`](https://github.com/MouseCastle/mousepad).

## Why `mousepeek`?

AI coding agents rarely burn tokens because they lack a search tool. Most exploration cost comes from **long sequential loops**—opening files one by one and re-reading an ever-growing context window every turn—or from heavy always-on tool schemas and stale local indexes.

`mousepeek` splits navigation into two lightweight layers—**① Rules / On-demand Skill** and **② Targeted 2-stage AST CLI (`tools/mousepeek.mjs`)**—built around a few grounded principles:

- **Bounded 3-step discovery (`start -> skeleton -> peek/body`)**: Map candidate files, inspect declaration skeletons (with inheritance/implements on one line, auto-inlining short files <= 80 lines), then read only the symbols or ranges needed.
- **No daemon, no stale whole-repo DB, no native build**: Uses fast lexical prefiltering (`git grep -l -I --untracked`, with JS fallback for non-git folders) and lazily loads only the Tree-sitter `.wasm` + `.scm` grammars needed for matched files. Session state and incremental caches live out-of-tree in the OS temp directory using lock-free atomic merges.
- **Respect prompt cache and stdout budgets**: Batches lookups per turn and caps verbose outputs at ~8.5 KB with directory distribution and exclude hints so tool outputs do not silently truncate.
- **Honest uncertainty**: Pure syntax parsers do not run a compiler or preprocessor. When AST `ERROR` nodes or macros are detected, `mousepeek` surfaces an explicit `# uncertainty:` line with a `refs` cross-check hint instead of guessing.
- **Good fit / Less needed**: Most useful when scoping multi-file or cross-module edits. If you already know the exact 1–2 files and line range, plain `read`/`grep` is often enough; when compiler-grade type resolution or overload inference is needed, pair `mousepeek` with an LSP (`clangd`, `pyright`, `rust-analyzer`, `tsserver`).

## Quick Start

```bash
git clone https://github.com/MouseCastle/mousepeek.git
cd mousepeek
npm install
```

### Usage Modes
- **Install as a Skill or Plugin (recommended)**: Run `npm run export:skill` or `npm run export:antigravity` / `npm run export:claude` so navigation rules load on demand only for coding tasks. See [`export/README.md`](./export/README.md) for paths and options (including `--self-contained`).
- **Run CLI directly (Zero-config, Node.js 18+)**: Runs directly against any target repo without copying files or leaving temporary artifacts behind.
- **Global alias (optional)**: Run `npm link` in the repo root to expose `mousepeek` and `mpeek` globally.
- **Run regression tests**: `npm test` compiles all 11 `.scm` queries and runs edge-case, concurrency, and CLI smoke tests.

### CLI Walkthrough

```bash
# Step 1: Repo tree (auto depth-2 compression on large repos) + keyword candidate files (0 WASM loaded)
node tools/mousepeek.mjs find start --root /path/to/repo auth token refresh

# Step 2: Declaration skeletons with inheritance (short files <= 80 lines auto-inlined)
node tools/mousepeek.mjs find skeleton --root /path/to/repo src/auth/session.py src/auth/tokens.py

# Step 3 (1-shot): Symbol body (160-line cap) + AST callees/imports + balanced callers + uncertainty
node tools/mousepeek.mjs peek --root /path/to/repo SessionManager::refresh

# Lexical / regex cross-check (path scoping, exclude, OR/AND, regex, AST --code-only, --no-tests)
node tools/mousepeek.mjs refs --root /path/to/repo --path src/auth --code-only --no-tests refresh_token revoke_token
node tools/mousepeek.mjs refs --root /path/to/repo --code-only --no-tests --and write Storage

# Post-edit verification: added / edited / removed symbols vs HEAD
node tools/mousepeek.mjs changed --root /path/to/repo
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

## Components

| Area | Files | Role |
| :--- | :--- | :--- |
| **Core Principles** | [`rules/00-core.md`](./rules/00-core.md) | Turn budget, prompt cache protection, honest uncertainty, `qualname` recording, zero pollution |
| **Workflows** | [`rules/workflows/`](./rules/workflows/) | 3-step locate ([`locate.md`](./rules/workflows/locate.md)), edit & verify ([`edit-verify.md`](./rules/workflows/edit-verify.md)), refactor boundaries ([`refactor-scope.md`](./rules/workflows/refactor-scope.md)) |
| **Backends** | [`rules/backends/`](./rules/backends/) | Parallel native tools ([`native-tools.md`](./rules/backends/native-tools.md)), CLI acceleration ([`cli-accelerated.md`](./rules/backends/cli-accelerated.md)) |
| **Targeted AST CLI & Queries** | [`tools/`](./tools/), [`queries/`](./queries/) | 2-stage AST CLI ([`mousepeek.mjs`](./tools/mousepeek.mjs)), lazy WASM AST engine ([`_ast.mjs`](./tools/_ast.mjs)), 11 declarative queries ([`queries/*.scm`](./queries/)) |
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
├── package.json                     # CLI bin (`mousepeek`, `mpeek`) & npm scripts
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
│   ├── _ast.mjs                     # Lazy Tree-sitter WASM runtime & public facade
│   └── lib/                         # Modular constants, config/fs, atomic cache, format, symbols, AST helpers & commands/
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

## License

This project is licensed under the [MIT License](./LICENSE).
