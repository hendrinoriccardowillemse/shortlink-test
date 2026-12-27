# Security profile

How the DevSecOps skills treat this repo. Read by `threat-model`, `secure-design`, `security-check`, `setup-pipeline`, `infra-as-code`, `release`, `observability` and `incident`.

## Data classification

| Data | Example fields | Class | Why |
| --- | --- | --- | --- |
| Short link | short code | Public | Made to be shared |
| Destination | long URL | Confidential | A pasted URL can carry a name, an email or a secret token in its query string; a bulk leak exposes every creator's links |
| Click total | count per link | Internal | An aggregate; identifies no one |
| Creator account (only if accounts are added) | email, sign-in identifiers | Confidential | Personal information under POPIA |
| Request logs | client IP address, user agent | Confidential | An IP address is personal information under POPIA |
| Owner's address for alerts | email | Confidential | Personal information under POPIA. Azure's alerting is a global service, so it may be held outside South Africa |

Clicks are counted, not recorded: no per-click IP address, user agent or referrer is stored.

**Highest class held:** Confidential

**ASVS target:** Level 2

Accounts are undecided until `/ask-for-context`. The table already covers them, so the target does not move if they are added.

## Retention

| What | Kept for | Then |
| --- | --- | --- |
| Link (long URL, click total) | until its creator deletes it | erased at once, and gone from backups within 30 days |
| Short code of a deleted link, with its created and deleted times | for good, so it is never given out again | not removed: Public, and identifies no one |
| Creator account (if accounts are added) | until the account is closed, plus 30 days | deleted |
| Ordinary logs | 30 days | deleted |
| Audit log | 1 year | deleted |

Without accounts, no one can prove a link is theirs to delete it, so links would need an expiry instead. Decide this in `/ask-for-context`.

## Telemetry

- None third-party. Azure Monitor and Application Insights run in this subscription and region. Application Insights keeps its default of not storing client IP addresses.
- The app filters telemetry by allowlist before it is sent. A span never holds a Short code, because with a time it would be a record of a Click. See `docs/agents/platform.md`, Telemetry.
- The Azure Monitor exporter's reports about itself, which go to Microsoft in another region, are turned off. It still asks a Microsoft address outside the region for its settings about once an hour; that request holds nothing about the app or its users.

## Compliance regimes

- POPIA (South Africa)

This list is an engineering checklist, not legal advice. Confirm obligations with a qualified person before relying on it.

## Repository visibility

Public. The code and the whole Git history are readable by anyone, so a committed secret counts as leaked the moment it is pushed: rotate it; deleting the commit does not undo the leak. Issues, pull requests and commit messages are public too: no secrets, real personal data or details of an unfixed vulnerability in them; track a vulnerability in a draft GitHub security advisory instead.

## Security rules

`security-check` treats a breach of any rule below as a hard violation.

- Secrets never appear in code, commits, logs or error messages. They live in `.env` locally (gitignored) and in Azure Key Vault in deployed environments.
- Every input from outside a trust boundary is validated against a schema before use, with a size limit.
- Queries and commands are built with parameterised APIs, never by joining strings with input.
- Every request that reads or changes a person's data checks that the caller may act on that specific record.
- Collect only the fields the spec asks for. A new personal-data field needs a spec line that justifies it.
- No personal data in logs, traces, analytics events, URLs or error messages.

## Accepted risks

Risks accepted during `threat-model`, each with its ADR:

- T7: a distributed flood can take Short links offline, because there is no fixed-fee edge protection and the replica cap limits the bill, though not to R100. See `docs/adr/0002-accept-flood-downtime-over-unbounded-cost.md`.
- Storage keeps a public endpoint, reachable by identity only, instead of a private endpoint. See `docs/adr/0001-storage-public-endpoint-identity-only.md`.
- SR10: anyone can post CSP reports, so somebody who keeps posting them keeps the alert on CSP violations firing, and a real one then sends no email of its own. After such an email, read the audit events themselves (`docs/agents/platform.md`, Telemetry): each names the directives that were violated. At most 30 a minute are kept, and `unaudited` on the next one says how many violations were left out.
- SR10: nothing emails the Owner when a backup fails, is empty or never ran, because Azure charges for the alert that would. The Owner checks by hand (`README.md`, Backup job).
- SR4, amended: the anti-CSRF token is tied to the browser for at most 8 hours, not to the sign-in session, so it can outlive a sign-out in the same browser. See `docs/adr/0003-csrf-token-tied-to-browser-not-sign-in-session.md`.
