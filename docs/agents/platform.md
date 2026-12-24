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
- **Runtime:** Azure Key Vault (Standard), read through a managed identity.

## Infrastructure as code

Bicep in `infra/`.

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
