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

## CI/CD host

GitHub Actions, on GitHub-hosted Linux runners.

## Secrets

- **Local:** `.env`, gitignored. `.env.example` is committed with dummy values.
- **CI:** OIDC federation to Azure. No long-lived cloud keys in CI secrets.
- **Runtime:** none, so there is no Key Vault. The app reaches storage through its managed identity, and the sign-in has no client secret. If a secret is ever needed, it goes in Azure Key Vault (Standard), read through a managed identity.

## Infrastructure as code

Bicep in `infra/`, with one parameter file per environment. Each takes `CONTAINER_IMAGE` (by digest), `SIGN_IN_CLIENT_ID`, `OWNER_OBJECT_ID` and `OWNER_TENANT_ID` from the environment.

Scan it with `python scripts/scan-infra.py`, never a bare `checkov`, which exits 0 when it can't parse a file. `--self-test` proves the gate fails when the built-in sign-in is weakened (AC6). Checkov's parser rejects `fail()` and calls split over several lines, so keep both out of `.bicep` files.

`scripts/setup-azure.sh` creates what the deploy identities cannot, so Bicep refers to these as existing and never creates them. `<env>` is `staging` or `production`:

- `rg-shortlink-<env>`: the resource group. A policy allows only `southafricanorth`; production has a delete lock.
- `id-shortlink-app-<env>`: the identity the app and the backup job run as. A deploy may give data roles to this identity only: Storage Table Data Contributor, Storage Table Data Reader and Storage Blob Data Contributor.
- `id-shortlink-deploy-<env>`: the identity GitHub Actions deploys as. Its custom role, "Shortlink deployer", lists every action it may take; a new resource type needs a new action there and a re-run.
- The sign-in registration's client ID is the `SIGN_IN_CLIENT_ID` environment variable.

Name the container app `ca-shortlink-<env>`: the script looks it up to set the sign-in redirect URI, so re-run the script after an environment's first deploy.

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
