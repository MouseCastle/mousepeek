# Pre-Report Verification Gate (`edit-gate`)

Check these items when finishing discovery and right before reporting completed code edits.

## 1. End of Discovery (`locate`)

- [ ] Followed the 3-step protocol (`start -> skeleton -> peek/body`) and chosen mode budget (`base` / `wide`) without bypassing limits?
- [ ] Avoided mid-search clarifying questions that cool the prompt cache? (Record forks as a 1-line note under the list.)
- [ ] Read the actual body of every symbol marked `Edit` rather than guessing from declarations alone?
- [ ] Included symbol `qualname` (or doc section title) in the scope plan, not bare line numbers?

## 2. Post-Edit Verification (`edit-verify`)

- [ ] Ran `mousepeek changed` (or `git diff` hunk check) to verify no unintended symbol edits or deletions?
- [ ] Checked callers of every symbol with changed signature, behavior, or preconditions via `refs` (and LSP if available)?
- [ ] Cross-checked every deleted or renamed symbol with **lexical search (`refs` / `grep`)** across code, tests, and docs?
- [ ] Accounted for dynamic dispatch, macros, or string routing before concluding "no remaining references"?
- [ ] Confirmed zero temporary state files or unwanted config files were left in the target repository working tree?
