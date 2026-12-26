#!/usr/bin/env bash
#
# Checks a deployed Shortlink from outside: it is healthy and sends its security headers.
# #15 adds the forged-Owner test and a Short link that redirects.
#
#   smoke-test.sh https://<host>

set -uo pipefail

URL="${1:-}"
[[ "$URL" == http*://* ]] || { echo "usage: $0 https://<host>" >&2; exit 2; }

FAILED=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILED=$((FAILED + 1)); }

# The app scales to zero, so the first answer can take a while.
STATUS=000
for _ in $(seq "${SMOKE_ATTEMPTS:-12}"); do
  HEADERS=$(curl --silent --show-error --max-time 20 --output /dev/null --dump-header - "$URL/health" | tr -d '\r')
  STATUS=$(awk 'NR == 1 {print $2}' <<<"$HEADERS")
  [[ "$STATUS" == 200 ]] && break
  sleep 5
done
if [[ "$STATUS" == 200 ]]; then pass "/health answers 200, so the app reaches its storage"; else fail "/health answers ${STATUS:-nothing}, not 200"; fi

# has NAME TEXT expects the header to contain that text.
has() {
  local value
  value=$(awk -v name="$1:" 'tolower($1) == name {sub(/^[^:]*: */, ""); print; exit}' <<<"$HEADERS")
  if [[ "$value" == *"$2"* ]]; then pass "$1 has \"$2\""; else fail "$1 should have \"$2\", got \"$value\""; fi
}
has strict-transport-security max-age=31536000
has content-security-policy "default-src 'none'"
has content-security-policy "frame-ancestors 'none'"
has x-content-type-options nosniff
has referrer-policy no-referrer

if (( FAILED )); then echo "$FAILED check(s) failed"; exit 1; fi
echo "Every check passed"
