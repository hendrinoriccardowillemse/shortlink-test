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

`.github/workflows/ci.yml` runs the gates on every push and pull request: quality, secrets, SAST, dependencies, infrastructure and the container image, plus an SBOM. The dependency gate blocks on moderate and above in production packages, and on high and above in all packages. On `main`, `.github/workflows/deploy.yml` runs the gates again, pushes the image they scanned to GitHub Container Registry, then deploys it to staging and smoke-tests it. Once staging passes and the Owner approves, it does the same with that image in production.

`bash scripts/setup-github.sh` walks the repo owner through the GitHub settings the pipeline relies on. `bash scripts/setup-azure.sh` does the same for Azure and the Entra sign-in. Both are safe to re-run. After an Azure change, start the "Azure access check" workflow: it tries to break the limits on the deploy identities, checks that the backup job holds no extra role, and must pass.

### Smoke tests

After each deploy, `scripts/smoke-test.sh` checks that:

- `/health` answers 200, with the security headers
- a request with forged principal headers for the Owner, and no session, is redirected to sign in
- the environment's smoke-test Short link redirects with 302

Anything else fails the deploy. What to do depends on the line that says `FAIL`:

- **The sign-in check.** The Owner page opened without a sign-in, so the deploy took the app offline: no Short link works until it is back. If the log says to do it by hand, do so at once: `az containerapp ingress disable --name ca-shortlink-<env> --resource-group rg-shortlink-<env>`. Then find out why the built-in sign-in isn't in front of the app (`infra/modules/app.bicep`, `signIn`, and the app's Authentication page in the portal) and look for Short links you didn't make or delete. **To bring the service back**, deploy the fix: a deploy turns the app on again and repeats the check. Re-running the failed job does the same, so don't until the cause is gone: the app is open until the check has run.
- **A forged Owner gets some other answer.** The new version stays live. A 429 or 503 may only be a busy or starting app: re-run the job. For any other answer, take the app offline with the command above until you know why.
- **Anything else.** The new version stays live. Fix it and deploy again.

### The smoke-test Short link

The pipeline can't create a Short link, because its identity has no access to the data. So the Owner creates one by hand, once for each environment. Until then every deploy to that environment fails.

1. Sign in to the Owner page and create a Short link to exactly `https://example.com/`.
2. Store its Short code, the last 8 characters: `gh variable set SMOKE_TEST_SHORT_CODE --env <env> --body <Short code>`.

Don't delete it. Each deploy adds one to its Click total. If the links table is ever emptied without a restore, do these steps again.

### Deploying to production

A deploy to production waits for the Owner: open the run on GitHub, choose **Review deployments**, then approve or reject. Reject the older runs, because approving one puts its older version live. An approval nobody gives in 30 days fails the run. Waiting approvals don't hold up staging.

**The first deploy always fails**, at the smoke-test Short link, because production has no Short link yet. Once it has:

1. Check that every other line in its log says `PASS`.
2. Run `bash scripts/setup-azure.sh`, which gives the sign-in production's address.
3. Create production's smoke-test Short link, as above.
4. Choose **Re-run failed jobs** on the same run and approve it again. It deploys the same image, and must pass.

GitHub tells the person whose push or merge started a run when it fails. For that, the Owner needs **Actions** turned on, by email or on GitHub, under [notification settings](https://github.com/settings/notifications).

## Configuration

Configuration comes from the environment; see `.env.example`. None of it is secret: the app reaches Table Storage through its managed identity and holds no keys.

`CLICKS_PER_MINUTE`, `OWNER_PAGE_REQUESTS_PER_MINUTE` and `CSP_REPORTS_PER_MINUTE` set how many requests one client may make in a minute before it gets a 429. A client is the address the ingress adds to `X-Forwarded-For`, or its /64 network for IPv6. Requests without a usable address share one budget, which includes all requests to a local run. `CLICKS_PER_MINUTE` also covers every request that isn't for the Owner page, a CSP report or `/health`. All clients together can have 30 CSP reports a minute recorded; past that, reports get a 429 too. `/health` has no limit: requests within 3 seconds share one storage check.

`/robots.txt` asks every bot to open nothing, and every response asks search engines not to list it. Neither stops a bot that ignores them: its Clicks work, and count. A site that respects them may show no preview of a Short link.

`APPLICATIONINSIGHTS_CONNECTION_STRING` turns on telemetry. Without it the app writes its logs to stdout and traces nothing. `docs/agents/platform.md` says what is sent and which table it lands in.

## Backup job

The same image runs the backup job. It exits 0 only if everything went well, and it never logs a Destination.

```sh
node dist/backup.js export                             # every row of the links table, to links-<UTC date>.jsonl
node dist/backup.js restore links-2026-12-27.jsonl --deleted=none                 # that backup, into an empty links table
node dist/backup.js restore links-2026-12-27.jsonl --deleted=aB3x9Kq2,Zz81mPq0   # leaving out what was deleted since
```

**Export** never overwrites a backup, so a second one on the same UTC day fails and changes nothing. If a row is malformed, the rest is still backed up, its Short code stays used up, and the job logs `backup_incomplete` and exits 1 every night until the row is fixed. A backup can be at most 64 MiB, which is hundreds of thousands of Short links: past that the export fails and writes nothing, because a restore could not load it.

**Restore** checks the whole backup before it writes anything, and refuses a links table that isn't empty or doesn't exist.

- Don't create Short links until it has finished.
- It must be told which Short links were deleted since the backup, or their Destinations would come back. `--deleted=` takes their Short codes, or `none`. They are written as deleted, so they stay gone and their Short codes stay used up.
- If it stops part-way (`restore_stopped`), the table holds part of the backup. Empty the table, then restore again.

In Azure, each environment's backup job runs at 01:00 UTC. Backups are deleted after 14 days, and can be recovered for 7 more.

**Nothing emails you when a backup fails, is empty or never ran**, because Azure charges for an alert that could. Look once a week, well inside those 14 days. In the portal, open `log-shortlink-production`, Logs, and run:

```kusto
AppEvents
| where TimeGenerated > ago(14d) and Name == "backup_exported"
| project TimeGenerated, Outcome = Properties.outcome, Backup = Properties.backup, Rows = Properties.rows
| order by TimeGenerated desc
```

There must be a line for every night, saying `succeeded`, with about as many rows as you have ever made Short links. If a night is missing, see whether the job ran at all:

```sh
az containerapp job execution list --name caj-shortlink-backup-production --resource-group rg-shortlink-production --output table
```

### Restoring a backup

For the subscription's owner, in [Azure Cloud Shell](https://shell.azure.com) (Bash). The backup job can't normally write to the links table, so you let it do so for this one run. Expect two alert emails for each role you grant or remove. These steps haven't been run in Azure yet: try them on staging first.

1. Set these, and list the backups in the portal (storage account, Containers, `backups`; this needs a data role for your own account) or take the date from the job's executions.

   ```sh
   ENVIRONMENT=staging
   BACKUP=links-2026-12-27.jsonl
   GROUP=rg-shortlink-$ENVIRONMENT
   JOB=caj-shortlink-backup-$ENVIRONMENT
   ACCOUNT=$(az storage account list --resource-group $GROUP --query '[0].name' --output tsv)
   TABLE=$(az storage account show --name $ACCOUNT --resource-group $GROUP --query id --output tsv)/tableServices/default/tables/links
   PRINCIPAL=$(az identity show --name id-shortlink-backup-$ENVIRONMENT --resource-group $GROUP --query principalId --output tsv)
   ```

2. If the links table is gone, deploy the environment again to make an empty one. That deploy fails at its smoke-test Short link, which is expected until the restore is done. If it holds rows, empty it first (below).
3. List the Short links deleted since the backup. In the portal, open `log-shortlink-<environment>`, Logs, and run this with the date in the backup's name:

   ```kusto
   AppEvents
   | where TimeGenerated >= datetime(2026-12-27) and Name == "short_link_deleted"
   | where tostring(Properties.outcome) == "succeeded"
   | summarize Deleted = strcat_array(make_set(tostring(Properties.shortCode)), ",")
   ```

   Then set `DELETED` to the text it gives, or to `none` if it is empty. Run it again with `"failed"` for `"succeeded"`: such a delete may have worked, so add its Short code too if you meant it to go.

   ```sh
   DELETED=none
   ```

4. Let the job write to the links table, then wait 10 minutes for that to take effect.

   ```sh
   az role assignment create --assignee-object-id $PRINCIPAL --assignee-principal-type ServicePrincipal \
     --role "Storage Table Data Contributor" --scope $TABLE
   ```

5. Start the job with the restore's arguments. This changes that one run, not the nightly schedule. Check that `restore.yaml` has `restore`, the backup's name and `--deleted=` with every Short code under `args`.

   ```sh
   az containerapp job show --name $JOB --resource-group $GROUP --query properties.template --output yaml \
     | sed -E "s/^( *)- export\$/\1- restore\n\1- $BACKUP\n\1- --deleted=$DELETED/" > restore.yaml
   az containerapp job start --name $JOB --resource-group $GROUP --yaml restore.yaml
   az containerapp job execution list --name $JOB --resource-group $GROUP --output table
   ```

6. Read what it logged, a few minutes later, in the portal: `log-shortlink-<environment>`, Logs, `ContainerAppConsoleLogs | where Log has_any ("backup_restored", "restore_stopped", "backup_job_failed")`. `deletedSince` must be the number of Short codes you gave. If it stopped part-way, empty the table and go back to step 5.
7. Take the right away again. Production's delete lock refuses this, so lift it and put it straight back.

   ```sh
   [ $ENVIRONMENT = production ] && az lock delete --name no-delete --resource-group $GROUP
   az role assignment delete --assignee $PRINCIPAL --role "Storage Table Data Contributor" --scope $TABLE
   [ $ENVIRONMENT = production ] && az lock create --name no-delete --lock-type CanNotDelete --resource-group $GROUP \
     --notes "Production holds data that can't be rebuilt."
   az role assignment list --scope $TABLE --query '[].roleDefinitionName' --output tsv
   az lock list --resource-group $GROUP --output table
   ```

   The list must show one Storage Table Data Contributor (the app) and one Storage Table Data Reader (the job). Then start the "Azure access check" workflow, which fails if the job still holds the role.

**Emptying the links table** means deleting it and making it again, because the Azure CLI can't delete these rows (their row key is empty). This destroys every Short link in it, so be sure you have the backup you want. Azure keeps the name for a minute or so after the delete, so the `az rest` command may need a few tries.

```sh
[ $ENVIRONMENT = production ] && az lock delete --name no-delete --resource-group $GROUP
az resource delete --ids $TABLE
sleep 60
az rest --method put --url "https://management.azure.com$TABLE?api-version=2025-06-01" --body '{}'
[ $ENVIRONMENT = production ] && az lock create --name no-delete --lock-type CanNotDelete --resource-group $GROUP \
  --notes "Production holds data that can't be rebuilt."
az role assignment list --scope $TABLE --query '[].roleDefinitionName' --output tsv
```

If a role is missing from that list, deploy the environment again for the app's and the job's own, and repeat step 4 for the restore's.
