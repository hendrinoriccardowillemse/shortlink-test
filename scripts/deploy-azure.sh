#!/usr/bin/env bash
#
# Applies infra/ to one environment, waits until the new version is the one serving, then
# smoke-tests it. Run by .github/workflows/deploy.yml, signed in as that environment's
# deploy identity.
#
#   deploy-azure.sh staging|production
#
# Needs AZURE_RESOURCE_GROUP, and the settings infra/env/<environment>.bicepparam and
# smoke-test.sh read. A failed smoke test fails the deploy, but the new version stays live,
# unless the test finds the Owner page open to anyone: then this takes the app offline.
# IDs are cut from Azure's messages, because this repo's logs are public.

set -euo pipefail

ENVIRONMENT="${1:-}"
case "$ENVIRONMENT" in
  staging | production) ;;
  *) echo "usage: $0 staging|production" >&2; exit 2 ;;
esac
for name in AZURE_RESOURCE_GROUP CONTAINER_IMAGE SIGN_IN_CLIENT_ID OWNER_OBJECT_ID OWNER_TENANT_ID OWNER_EMAIL; do
  [[ -n "${!name:-}" ]] || { echo "$name is not set on the '$ENVIRONMENT' GitHub environment" >&2; exit 2; }
done

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
GUID='[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'

# azure ARGS... runs the Azure CLI with every ID cut from its error messages.
azure() { az "$@" --only-show-errors 2> >(sed -E "s/$GUID/<id>/g" >&2); }

echo "Applying infra/ to $ENVIRONMENT"
HOST=$(azure deployment group create --name shortlink --resource-group "$AZURE_RESOURCE_GROUP" \
  --parameters "$HERE/../infra/env/$ENVIRONMENT.bicepparam" \
  --query properties.outputs.publicHost.value --output tsv)
[[ -n "$HOST" ]] || { echo "The deployment gave no public host" >&2; exit 1; }

# A version that never becomes ready leaves the old one serving, and that would pass the
# smoke test. On a first deploy the app also waits for its storage role to take effect.
echo "Waiting for the new version to be ready"
DEADLINE=$((SECONDS + 600))
while :; do
  read -r LATEST READY < <(azure resource show --resource-group "$AZURE_RESOURCE_GROUP" \
    --resource-type Microsoft.App/containerApps --name "ca-shortlink-$ENVIRONMENT" \
    --query "[properties.latestRevisionName, properties.latestReadyRevisionName]" --output tsv | paste -sd' ') || true
  [[ -n "${LATEST:-}" && "$LATEST" == "${READY:-}" ]] && break
  (( SECONDS < DEADLINE )) || { echo "The new version wasn't ready after 10 minutes" >&2; exit 1; }
  sleep 10
done

SMOKE_TEST=0
bash "$HERE/smoke-test.sh" "https://$HOST" || SMOKE_TEST=$?
(( SMOKE_TEST == 3 )) || exit "$SMOKE_TEST"

# Without ingress nothing reaches the app. The next deploy turns it on again (README.md, "Smoke tests").
for _ in 1 2 3; do
  if azure containerapp ingress disable --name "ca-shortlink-$ENVIRONMENT" --resource-group "$AZURE_RESOURCE_GROUP" --output none; then
    echo "The app is offline: see \"Smoke tests\" in README.md" >&2
    exit 3
  fi
  sleep "${OFFLINE_RETRY_SECONDS:-10}"
done
echo "Take the app offline by hand now: see \"Smoke tests\" in README.md" >&2
exit 3
