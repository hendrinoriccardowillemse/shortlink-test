# shortlink-test

A small link shortener: you paste a long URL, get a short code, and the short link redirects to the original while counting clicks. It is a throwaway test app, built to take one real system through the whole DevSecOps life cycle with hendrino-skills, from planning to production on Azure, and to find what the skills miss. Its users are anyone who opens a short link, plus whoever creates links. It holds long URLs, short codes and click counts. Whether it has accounts, and so any personal data, is decided in planning.

## Development

Needs Node.js 26 or later, and [gitleaks](https://github.com/gitleaks/gitleaks) for the pre-push hook (Windows: `winget install Gitleaks.Gitleaks`).

```sh
npm install
npm run typecheck
npm test        # starts an in-memory Azurite and runs the app in-process against it
npm run build   # compiles to dist/
npm run check   # all three; the pre-push hook runs this, after gitleaks
git config core.hooksPath .githooks   # once per clone, to turn the hook on
```

## Pipeline

`.github/workflows/ci.yml` runs the gates on every push and pull request: quality, secrets, SAST, dependencies, infrastructure and the container image, plus an SBOM. The dependency gate blocks on moderate and above in production packages, and on high and above in all packages. On `main`, `.github/workflows/deploy.yml` runs the gates again, pushes the image they scanned to GitHub Container Registry, then deploys it to staging and smoke-tests it.

`bash scripts/setup-github.sh` walks the repo owner through the GitHub settings the pipeline relies on. `bash scripts/setup-azure.sh` does the same for Azure and the Entra sign-in. Both are safe to re-run. After an Azure change, start the "Azure access check" workflow: it tries to break the limits on the deploy identities, and must pass.

## Configuration

Configuration comes from the environment; see `.env.example`. None of it is secret: the app reaches Table Storage through its managed identity and holds no keys.

`CLICKS_PER_MINUTE`, `OWNER_PAGE_REQUESTS_PER_MINUTE` and `CSP_REPORTS_PER_MINUTE` set how many requests one client may make in a minute before it gets a 429. A client is the address the ingress adds to `X-Forwarded-For`, or its /64 network for IPv6. Requests without a usable address share one budget, which includes all requests to a local run. `/health` has no limit: requests within 3 seconds share one storage check.

`APPLICATIONINSIGHTS_CONNECTION_STRING` turns on telemetry. Without it the app writes its logs to stdout and traces nothing. `docs/agents/platform.md` says what is sent and which table it lands in.

## Backup job

The same image runs the backup job. It exits 0 only if everything went well, and it never logs a Destination.

```sh
node dist/backup.js export                             # every row of the links table, to links-<UTC date>.jsonl
node dist/backup.js restore links-2026-12-27.jsonl     # that backup, into an empty links table
```

**Export** never overwrites a backup, so a second one on the same UTC day fails and changes nothing. If a row is malformed, the rest is still backed up, its Short code stays used up, and the job logs `backup_incomplete` and exits 1 every night until the row is fixed.

**Restore** checks the whole backup before it writes anything, and refuses a links table that isn't empty or doesn't exist.

- Don't create Short links until it has finished.
- A Short link deleted after the backup was made works again after a restore: delete it again.
- If it stops part-way (`restore_stopped`), the table holds part of the backup. Empty the table, then restore again.
