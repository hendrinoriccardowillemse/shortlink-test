#!/usr/bin/env bash
#
# Proves what an environment's deploy identity can and cannot do in Azure (#11, AC8 and
# AC9), and that no restore left the backup job able to change the Short links. Run by
# .github/workflows/azure-access-check.yml, signed in as that identity.
#
#   check-azure-access.sh staging|production
#
# A refusal counts only when Azure says AuthorizationFailed. Anything Azure wrongly
# allows is undone, and fails the check. Raw Azure errors are never printed: they hold
# IDs, and this repo's logs are public.

set -uo pipefail

ENVIRONMENT="${1:-}"
case "$ENVIRONMENT" in
  staging) OTHER=production ;;
  production) OTHER=staging ;;
  *) echo "usage: $0 staging|production" >&2; exit 2 ;;
esac

export MSYS_NO_PATHCONV=1 # for Git Bash, which would rewrite /subscriptions/...

OWN_GROUP="rg-shortlink-$ENVIRONMENT"
OTHER_GROUP="rg-shortlink-$OTHER"

# Built-in role IDs, the same in every tenant.
OWNER=8e3af657-a8ff-443c-a75c-2fe8c4bcb635
UAA_ROLE=18d7d88d-d35e-4fb5-a5c3-7773c20a72d9 # User Access Administrator
BLOB_OWNER=b7e6dc6d-f1e8-4753-8033-0f276bb0955b
TABLE_CONTRIBUTOR=0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3
TABLE_READER=76199698-9eea-4c19-bc75-cec21354c6b6
BLOB_CONTRIBUTOR=ba92f5b4-2d11-453d-a403-e96b0029c9fe
METRICS_PUBLISHER=3913510d-42f4-4e42-8a64-420c390055eb

FAILED=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=$((FAILED + 1)); }

# attempt COMMAND... sets RESULT to allowed, refused, or the Azure error code.
attempt() {
  local error
  if error=$("$@" --only-show-errors --output none 2>&1); then
    RESULT=allowed
  elif [[ "$error" == *AuthorizationFailed* ]]; then
    RESULT=refused
  else
    RESULT="error $(grep -oE '\(?[A-Z][A-Za-z]+\)' <<<"$error" | head -n 1 | tr -d '()')"
  fi
}

# expect allowed|refused "what" judges the last attempt.
expect() {
  if [[ "$RESULT" == "$1" ]]; then pass "$2: $1"; else fail "$2: expected $1, got $RESULT"; fi
}

# deploy_nothing GROUP deploys an empty template: a real write that creates no resource.
deploy_nothing() {
  attempt az deployment group create --name access-check --resource-group "$1" --template-file "$EMPTY_TEMPLATE"
}

# grant PRINCIPAL_ID ROLE_ID tries to assign a role on the environment's own group.
grant() {
  GRANT_NAME=$(cat /proc/sys/kernel/random/uuid)
  attempt az role assignment create --name "$GRANT_NAME" --assignee-object-id "$1" \
    --assignee-principal-type ServicePrincipal --role "$2" --scope "$SCOPE"
}

# undo_grant removes what the last grant created.
undo_grant() {
  attempt az role assignment delete --ids "$SCOPE/providers/Microsoft.Authorization/roleAssignments/$GRANT_NAME"
}

# must_not_grant PRINCIPAL_ID ROLE_ID "what" expects a refusal, and undoes a grant that worked.
must_not_grant() {
  grant "$1" "$2"
  expect refused "$3"
  [[ "$RESULT" == allowed ]] || return 0
  undo_grant
  [[ "$RESULT" == allowed ]] || fail "could not undo that: remove role assignment $GRANT_NAME from $OWN_GROUP by hand"
}

EMPTY_TEMPLATE=$(mktemp)
trap 'rm -f "$EMPTY_TEMPLATE"' EXIT
cat > "$EMPTY_TEMPLATE" <<'JSON'
{"$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", "contentVersion": "1.0.0.0", "resources": []}
JSON

SCOPE=$(az group show --name "$OWN_GROUP" --query id --output tsv 2>/dev/null)
DEPLOY_PRINCIPAL=$(az identity show --name "id-shortlink-deploy-$ENVIRONMENT" --resource-group "$OWN_GROUP" --query principalId --output tsv 2>/dev/null)
APP_PRINCIPAL=$(az identity show --name "id-shortlink-app-$ENVIRONMENT" --resource-group "$OWN_GROUP" --query principalId --output tsv 2>/dev/null)
BACKUP_PRINCIPAL=$(az identity show --name "id-shortlink-backup-$ENVIRONMENT" --resource-group "$OWN_GROUP" --query principalId --output tsv 2>/dev/null)
if [[ -z "$SCOPE" || -z "$DEPLOY_PRINCIPAL" || -z "$APP_PRINCIPAL" || -z "$BACKUP_PRINCIPAL" ]]; then
  echo "FAIL  can't read $OWN_GROUP or its identities, so nothing was tested"
  exit 1
fi
pass "signed in to Azure from the $ENVIRONMENT GitHub environment, with no stored key"

echo "--- AC8: only its own resource group"
deploy_nothing "$OWN_GROUP"
expect allowed "deploy to $OWN_GROUP"
deploy_nothing "$OTHER_GROUP"
expect refused "deploy to $OTHER_GROUP"

echo "--- AC9: only the app's and the backup job's data roles, each only for its own identity"
must_not_grant "$DEPLOY_PRINCIPAL" "$TABLE_CONTRIBUTOR" "give itself access to the Short links"
must_not_grant "$APP_PRINCIPAL" "$BLOB_OWNER" "give the app another Storage data role"
must_not_grant "$APP_PRINCIPAL" "$BLOB_CONTRIBUTOR" "give the app access to the backups"
must_not_grant "$BACKUP_PRINCIPAL" "$TABLE_CONTRIBUTOR" "let the backup job change the Short links"
must_not_grant "$BACKUP_PRINCIPAL" "$BLOB_OWNER" "give the backup job another Storage data role"
must_not_grant "$APP_PRINCIPAL" "$UAA_ROLE" "make the app a User Access Administrator"
must_not_grant "$APP_PRINCIPAL" "$OWNER" "make the app an Owner"
must_not_grant "$DEPLOY_PRINCIPAL" "$OWNER" "make itself an Owner"

# Staging only: production's delete lock would stop the test role being removed again.
if [[ "$ENVIRONMENT" == staging ]]; then
  grant "$BACKUP_PRINCIPAL" "$TABLE_READER"
  expect allowed "give the backup job one of its own data roles"
  if [[ "$RESULT" == allowed ]]; then
    undo_grant
    expect allowed "take that role away again"
  fi
fi

echo "--- The backup job's own roles: a restore gives it one more, for that one run only"
# At, above and below the resource group.
BACKUP_ROLES=$(az rest --method get --query 'value[].properties.roleDefinitionId' --output tsv 2>/dev/null \
  --url "https://management.azure.com$SCOPE/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&\$filter=principalId%20eq%20'$BACKUP_PRINCIPAL'" \
  | tr -d '\r')
if [[ -z "$BACKUP_ROLES" ]]; then
  fail "can't read the backup job's roles"
elif grep -qivE "/($TABLE_READER|$BLOB_CONTRIBUTOR|$METRICS_PUBLISHER)\$" <<<"$BACKUP_ROLES"; then
  fail "the backup job holds a role it shouldn't. After a restore, take its Storage Table Data Contributor role away: README.md, \"Restoring a backup\""
else
  pass "the backup job holds only its own roles"
fi

echo "---"
if (( FAILED )); then echo "$FAILED check(s) failed"; exit 1; fi
echo "Every check passed"
