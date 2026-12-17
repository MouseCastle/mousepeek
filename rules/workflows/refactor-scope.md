# Workflow: Refactor Boundary Audit (`refactor-scope`)

Apply when splitting large classes or modules across files, decomposing responsibilities, or redesigning shared interfaces.

## 1. Core Principle — "Splitting Files Without Splitting Shared State Does Not Decouple"

- Moving methods into separate files leaves coupling intact if multiple files still mutate the same member fields, globals, or mutexes.
- Before refactoring, map **(1) which state (fields, globals, locks) is shared across which files/functions** and **(2) which cohesive clusters touch only local state and can be extracted cleanly with their state**.

## 2. Boundary Audit Steps

1. **Collect target skeletons**: Run `skeleton` across the target module/class files in one batch to capture members, types, and inheritance.
2. **Cross-check state access**: Run `refs <field>` on key state fields (locks, caches, session state, config structs) to see **which methods and files touch each field**:
   - Touched by most methods -> core central state (lock/context)
   - Touched only by one cohesive group -> **top candidate to extract together with its state**
   - Scattered across multiple files -> shared state requiring an explicit interface boundary first
3. **Separate public entrypoints from internals**: Check external callers of public symbols with `refs` first, then migrate internals incrementally.
4. **Guard indirect & dynamic dispatch before deleting or changing signatures**: Never treat `direct 0` as dead code without checking `indirect` registrations (`[table-ref]`, `[macro-reg]`, `[ffi-bind]`), `# dynamic-callees`, and `##`/X-macro `# uncertainty:` warnings in `peek` / `changed`.
5. **Report structural smells out-of-scope**: If you spot circular dependencies, overly wide shared state, or oversized files outside the requested task, do not silently rename or touch unrelated files—report them separately as out-of-scope signals.

## 3. Optional Project Excludes

If generated code (`build/`, `*.pb.*`) or vendored code pollutes refactoring lookups (and is not already in `.gitignore`), see [`templates/mousepeek.toml`](../../templates/mousepeek.toml) for optional `.mousepeek.toml` overrides.
