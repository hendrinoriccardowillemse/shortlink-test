# Coding standards

Judgement calls for `code-check` and `security-check` to enforce in review. Anything a tool can check belongs in `npm run check`, not here.

## Stored data is untrusted input

Anything read back from storage (Table rows, and later backups and restores) crosses a trust boundary, as a request does: a restore or a write that bypassed the app can hold any shape. Validate it in the storage adapter, and treat a row of the wrong shape as absent, so it is never followed and never breaks a page for the rows beside it.

## A deferred finding names where it is covered

A review finding may be deferred to another issue only when that issue's acceptance criteria already cover it. Otherwise, fix it in the branch, or add it to the issue's acceptance criteria before deferring.
