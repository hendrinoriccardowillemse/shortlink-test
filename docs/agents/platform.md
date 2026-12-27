# Platform profile

Where this repo's software runs and how it gets there. Read by `threat-model`, `setup-pipeline`, `infra-as-code`, `release`, `observability` and `incident`.

## Cloud and region

Azure, `southafricanorth` (Johannesburg). Data stays in South Africa. If a free tier or service the design needs is not offered there, ask the user before using another region: data stored outside South Africa falls under POPIA section 72.

## Environments

| Environment | Purpose | Data | Deployed by | Approval |
| --- | --- | --- | --- | --- |
| dev | Local development | Fake data only | Developer | None |
| staging | Pre-release checks | Test data only | CI on merge to `main`, through the `staging` GitHub environment | None |
| production | Real users | Real data | CI, only through the `production` GitHub environment | Required reviewer: the repo owner (hendrinoriccardowillemse) |

`staging` and `production` are GitHub environments. "Prevent self-review" stays off: the owner is the only reviewer, so turning it on would block every production deploy. Staging scales to zero when idle (see Cost).

Production gets the image digest that just passed staging's smoke tests. Each environment also needs `SMOKE_TEST_SHORT_CODE`, a variable the Owner sets by hand after its first deploy; without it the deploy fails. The steps, and why a first deploy always fails, are in `README.md` under Pipeline.

## CI/CD host

GitHub Actions, on GitHub-hosted Linux runners.

## Secrets

- **Local:** `.env`, gitignored. `.env.example` is committed with dummy values.
- **CI:** OIDC federation to Azure. No long-lived cloud keys in CI secrets.
- **Runtime:** none, so there is no Key Vault. The app reaches storage through its managed identity, and the sign-in has no client secret. If a secret is ever needed, it goes in Azure Key Vault (Standard), read through a managed identity.

## Infrastructure as code

Bicep in `infra/`, with one parameter file per environment. Each takes `CONTAINER_IMAGE` (by digest), `SIGN_IN_CLIENT_ID`, `OWNER_OBJECT_ID`, `OWNER_TENANT_ID` and `OWNER_EMAIL` from the environment.

Scan it with `python scripts/scan-infra.py`, never a bare `checkov`, which exits 0 when it can't parse a file. `--self-test` proves the gate fails when the built-in sign-in (AC6), the backup limits (AC24), log retention or an alert (AC15) is weakened. Checkov's parser rejects `fail()` and calls split over several lines, so keep both out of `.bicep` files.

`scripts/setup-azure.sh` creates what the deploy identities cannot, so Bicep refers to these as existing and never creates them. `<env>` is `staging` or `production`:

- `rg-shortlink-<env>`: the resource group. A policy allows only `southafricanorth`; production has a delete lock.
- `id-shortlink-app-<env>`: the identity the app runs as. The only data role a deploy may give it is Storage Table Data Contributor, on the links table. The script itself gives it Monitoring Metrics Publisher, so the app can send telemetry.
- `id-shortlink-backup-<env>`: the identity the backup job runs as, apart from the app's so that only the job can reach the backups (story 48). The only data roles a deploy may give it are Storage Table Data Reader, on the links table, and Storage Blob Data Contributor, on the backup container. A restore writes to the links table, so the Owner gives it Storage Table Data Contributor there for that one run and takes it back (README, Restoring a backup). It never holds that role otherwise.
- `id-shortlink-deploy-<env>`: the identity GitHub Actions deploys as. Its custom role, "Shortlink deployer", lists every action it may take; a new resource type needs a new action there and a re-run.
- The sign-in registration's client ID is the `SIGN_IN_CLIENT_ID` environment variable.

Name the container app `ca-shortlink-<env>`: the script looks it up to set the sign-in redirect URI, so re-run the script after an environment's first deploy.

## Telemetry

The app sends logs, traces and audit events to Application Insights as its managed identity (`src/telemetry.ts`, `src/azureMonitor.ts`). `src/telemetryFilter.ts` lists what may leave and drops everything else, so a new span attribute or log field reaches Azure only once it is added there or in `src/log.ts`.

| What | Table | Keep |
| --- | --- | --- |
| Audit events, and nothing else | `AppEvents` | 1 year |
| Ordinary logs | `AppTraces` | 30 days |
| Requests | `AppRequests` | 30 days |
| Calls to storage | `AppDependencies` | 30 days |
| Everything the app writes to stdout, audit events included | `ContainerAppConsoleLogs` | 30 days |

- The `App*` tables keep data for 90 days unless told otherwise, whatever the workspace's own setting, but each takes its own ([retention](https://learn.microsoft.com/azure/azure-monitor/logs/data-retention-configure)). `infra/modules/monitoring.bicep` sets `AppEvents` to 365 days and every other `App*` table to 30. All other tables follow the workspace's own 30 days.
- An `AppEvents` row's `Name` is the audit action, for example `csp_violation_reported`. Its `Properties` hold `action`, `actor`, `outcome`, `shortCode`, `time`, `directive` and `reports`, each only where it applies. `OperationId` is the trace ID of the request.
- The query for CSP violations: `AppEvents | where Name == "csp_violation_reported"`. Anyone can post a report, so one is a reason to look, not proof.
- Each audit event is in two tables: `AppEvents`, and for 30 days `ContainerAppConsoleLogs`. The second is the copy of last resort if Application Insights is down or refuses the app.
- `telemetry_export_failed` in `ContainerAppConsoleLogs` means Application Insights did not take a batch. A `statusCode` of 401 or 403 means the app identity lacks its role.
- At most about 1 request a second is traced, so a flood can't run up the bill. `ItemCount` in `AppRequests` says how many requests a row stands for: sum it, don't count rows. Logs and audit events are never sampled. `/health` is not traced.

## Alerts

`infra/modules/alerts.bicep` emails the address in the `OWNER_EMAIL` secret of each GitHub environment. All of these are free:

| Alert | Fires when | Kind |
| --- | --- | --- |
| `sign-in-changed` | the built-in sign-in's settings are written or deleted | Activity Log |
| `storage-changed` | the storage account, its blob settings or its lifecycle rule change, or the links table or backup container is deleted | Activity Log |
| `role-assignment-changed` | a role is granted or removed in the resource group | Activity Log |
| `csp-violation-reported` | the app answers 204, which it does only to a CSP report it has audited | Metric |

- A deploy writes the same settings again, so it sets off the first two, and may set off the third. Expect a few emails for each deploy; one at any other time needs a look.
- Keep 204 for `/csp-report`: another route that answers it would set off the CSP alert.
- A subscription's first 10 metric time series a month are free. Each environment uses 1.
- Nothing emails the Owner about a failed backup. The `trouble-logged` log alert would, and is off because it has a fixed fee: R8.76 a month for each environment, before VAT. It covers CSP reports, failed backups and restores and, in production, a backup with no rows, but not a job that never ran. To turn it on, record the approval below and add `param paidLogAlert = true` to the environment's `.bicepparam`.
- The free job metric `Executions` isn't used: its `state` values are undocumented, and others report that alerts on it never fire.

## Cost

- **Account:** Azure free account. Its credit lasts 30 days; then the subscription must be upgraded to pay-as-you-go or it is disabled. After the upgrade there is no spending cap; only the free grants stay free.
- **Budget:** R100 a month. This is a Cost Management budget on the subscription, with email alerts at 50%, 80% and 100% of actual spend and 100% of forecast spend. A budget only alerts; it never stops spending. If the billing currency is not ZAR, set the equivalent amount.
- **Prefer, in this order:** always-free grants and free tiers; consumption billing that scales to zero; anything else only with approval. A 12-month free service is allowed, but record its end date under "Free services with an end date" below.
- **Staging scales to zero when idle:** minimum replicas 0, serverless or auto-pausing databases, nothing always-on.
- **Needs the user's approval first:** any resource with a fixed monthly fee whatever the traffic. For example: Azure Container Registry, private endpoints, Azure Front Door, a paid App Service plan, a NAT gateway, Application Gateway, API Management outside its Consumption tier, Azure Firewall, a VPN gateway, Bastion, DDoS Protection, Container Apps dedicated workload profiles, Cosmos DB provisioned throughput beyond its free tier, an always-on database, Microsoft Defender for Cloud paid plans, a custom domain. Ask with the resource, its monthly fee in rand, and the free or consumption alternative. Record each approval below and raise the budget to match.
- **CI minutes:** standard GitHub-hosted runners are free for public repos. Prefer Linux runners.

Approved fixed-fee resources:

- none yet

Free services with an end date:

- none yet
