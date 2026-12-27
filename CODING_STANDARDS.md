# Coding standards

Judgement calls for `code-check` and `security-check` to enforce in review. Anything a tool can check belongs in `npm run check`, not here.

## Stored data is untrusted input

Anything read back from storage (Table rows, and later backups and restores) crosses a trust boundary, as a request does: a restore or a write that bypassed the app can hold any shape. Validate it in the storage adapter, and treat a row of the wrong shape as absent, so it is never followed and never breaks a page for the rows beside it.

One exception: a backup is usable whole or not at all. `src/backupFormat.ts` validates it, and one malformed line refuses the whole backup before anything is written. Leaving that line out would restore a table that looks complete and isn't, and would free a Short code that may have been shared.

## A deferred finding names where it is covered

A review finding may be deferred to another issue only when that issue's acceptance criteria already cover it. Otherwise, fix it in the branch, or add it to the issue's acceptance criteria before deferring.

## Browser-sent values are tested as a browser would send them

A check on a header or cookie the browser sets (`Origin`, `Referer`, `Sec-Fetch-*`, cookies) is tested with the value a real browser would send given the page's own response headers (`Referrer-Policy`, cookie attributes), not a value the test picks. A browser on a `no-referrer` page sends `Origin: null` on a form post, so a test that writes `Origin` by hand can pass while every real request fails.

## Every new route has failure tests for its inputs and calls

Each external call a new route makes has a test where it fails (storage throwing, not only a conflict), and each request body it reads is tested sent without `Content-Length` (chunked) as well as with one.
