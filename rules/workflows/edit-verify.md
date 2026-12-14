# Workflow: In-Edit Lookup & Post-Edit Verification (`edit-verify`)

Apply while editing code after scoping and immediately after completing edits to verify impact.

## 1. In-Edit Lookup (Discovery Round Cap Lifted)

Once editing begins, the 3-step round cap no longer blocks reads, but **keep reading at symbol or line-range granularity instead of dumping whole files**.

- **Check references with enclosing symbols**: Run `mousepeek refs <name>` (or `grep`) to see matching lines alongside their enclosing symbol `qualname`.
- **Read only affected bodies**: Open only potentially affected symbols via `peek`/`body` or `file:start-end`.
- **When an LSP or typechecker is available**: Delegate compiler-grade type/overload tracking to `clangd`, `tsc`, `rust-analyzer`, or `pyright`, while using `mousepeek` for fast bounded lookup and lexical residual checks.

## 2. Three-Step Post-Edit Verification

Right after finishing edits in the same task, verify in order:

1. **Symbol-level diff (`changed`)**
   - Extract **added / edited / removed symbols** against `HEAD` (or `--base-ref`).
   - Confirm no unintended symbols were modified or broken.
2. **Caller & hierarchy impact for modified symbols**
   - For any symbol whose behavior, return value, parameters, or preconditions changed, run `refs <symbol>` (with `-C 2` for multiline calls/signatures), `refs --subclasses <Base>` for modified base classes/traits, and LSP Find References if available.
   - Inspect caller bodies to verify contract compatibility.
3. **Residual references for deleted or renamed symbols**
   - Run **lexical search (`refs` / `grep`)** for every deleted or renamed symbol.
   - Check code, docs (`.md`), schemas (`.proto`, `.sql`), configs, and tests for stale names.

## 3. Pre-Report Gate

Check every item in [`checklists/edit-gate.md`](../../checklists/edit-gate.md) before writing your final response.
