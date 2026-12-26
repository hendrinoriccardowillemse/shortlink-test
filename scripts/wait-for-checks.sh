#!/usr/bin/env bash
#
# Waits until every check on a pushed commit has finished, then prints one line each.
#
#   wait-for-checks.sh [commit]    a branch, tag or SHA; default HEAD
#
# Exits 0 when all passed, 1 when any failed, 2 when they didn't finish in 4 minutes.

set -euo pipefail

SHA=$(git rev-parse --verify --quiet "${1:-HEAD}^{commit}") || SHA="${1:-}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "not a commit: ${1:-HEAD}" >&2; exit 2; }
REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null)

# The gates main requires. Checks register one by one, so "all finished" means
# nothing until each of these has appeared.
REQUIRED=$(gh api "repos/$REPO/branches/main" --jq '.protection.required_status_checks.contexts[]' 2>/dev/null)
[[ -n "$REQUIRED" ]] || { echo "main has no required checks: run scripts/setup-github.sh" >&2; exit 2; }

DEADLINE=$((SECONDS + 240))
while :; do
  RUNS=$(gh api "repos/$REPO/commits/$SHA/check-runs?per_page=100" \
    --jq '.check_runs[] | "\(.conclusion // "pending") \(.name)"' 2>/dev/null || true)
  MISSING=$(comm -23 <(sort <<<"$REQUIRED") <(cut -d' ' -f2- <<<"$RUNS" | sort -u))
  if [[ -z "$MISSING" ]] && ! grep -q '^pending ' <<<"$RUNS"; then break; fi
  if (( SECONDS >= DEADLINE )); then
    sort <<<"$RUNS"
    echo "still waiting after 4 minutes${MISSING:+; not started: ${MISSING//$'\n'/, }}" >&2
    exit 2
  fi
  sleep 5
done

sort <<<"$RUNS"
if grep -qvE '^(success|skipped|neutral) ' <<<"$RUNS"; then exit 1; fi
