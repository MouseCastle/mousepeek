# 00. Core Principles

Five invariant rules enforced across every `mousepeek` workflow and backend.

## 1. Turn Count Is Cost (Batch Over Sequential)

- Most exploration cost in AI coding agents comes not from search result size, but from **long turn chains repeatedly re-reading an ever-growing context window**.
- Never open one file, think, and open the next sequentially.
- **Batch independent lookups of the same step** (`start` keywords, `skeleton` candidate files, `peek`/`body` target symbols) into a single turn.

## 2. Protect the Prompt Cache

- Do not interrupt discovery with mid-search questions ("Should we do A or B?"). Waiting for user input cools the prompt cache and spikes downstream cost.
- If an unspecified design fork affects edit scope, **complete the scope plan using the most reasonable default and append the fork as a 1-line note at the end**.
- Never inject an unrelated full-repository map or verbose auto-summary into the starting context.

## 3. Skeleton First, Body to Decide

- Never dump whole files blindly. Increase depth progressively: **repo tree & keyword hits (`start`) -> declarations & inheritance (`skeleton`) -> needed symbol bodies (`peek`/`body`, 160-line cap per item)**.
- Conversely, never guess behavior and edit solely from `skeleton` or `refs` lines. **Select candidates from structure, but decide edits only after reading the actual body.**

## 4. Honest Uncertainty — Never Silently Conclude Absence

- Syntax parsers can miss dynamic dispatch, reflection, macro token pasting (`##`), string-based routing, or implicit operator overloads.
- Zero structural hits **never prove "no callers / safe to delete"**.
- Before deleting, renaming, or changing signatures, **always cross-check raw text with lexical search (`mousepeek refs` or `grep`)**, and explicitly list uninspected callers as `Verify Caller (unread)`.

## 5. Record `qualname` & Zero Repository Pollution

- In scope plans and handoff notes, record the **qualified symbol name (`qualname`, e.g., `SessionManager::refresh` or `file.py::parse_token`)** alongside paths, not bare line numbers that shift after a single edit.
- Never copy tool scripts or create transient state files inside the target repository. Respect `.gitignore` automatically and work zero-config out of the box.
