#!/usr/bin/env bash
#
# Checks a deployed Shortlink from outside, after every deploy:
#   - it is healthy and sends its security headers
#   - a forged Owner, with no session, is redirected to sign in (AC5)
#   - the environment's smoke-test Short link still redirects
#
#   smoke-test.sh https://<host>       http only for 127.0.0.1, in the tests
#
# Needs OWNER_OBJECT_ID, OWNER_TENANT_ID and SMOKE_TEST_SHORT_CODE. Without the last one it
# still runs every other check, then fails: README.md, "The smoke-test Short link".
#
# Exit codes: 0, every check passed; 1, a check failed; 2, a setting is missing or malformed; 3, the
# Owner page is open to anyone, so the caller must take the app offline.
#
# These logs are public. GitHub hides only the exact object ID, not the encoded header that
# holds it, so nothing here prints the forged headers, or any answer to them but its status.

# A caller's `bash -x` would print them too.
{ set +x; } 2>/dev/null
set -uo pipefail

URL="${1:-}"
URL="${URL%/}"
[[ "$URL" == https://?* || "$URL" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || { echo "usage: $0 https://<host>" >&2; exit 2; }
for name in OWNER_OBJECT_ID OWNER_TENANT_ID; do
  [[ "${!name:-}" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || { echo "$name is not set to a GUID" >&2; exit 2; }
done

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

# answer PATH asks once, follows nothing, and prints the status, then the full URL it redirects
# to. Extra request headers come on stdin, so they never show in the process list. An answer
# is final: a 429 or a cold-start error must fail the deploy, not be tried again until it passes.
answer() {
  curl --silent --max-time 20 --output /dev/null --header @- --write-out '%{http_code} %{redirect_url}' "$URL$1"
}

# forged_headers is what the platform's sign-in puts on a request from the Owner: every header
# src/ownerGate.ts reads, and the others that come with it.
forged_headers() {
  local claims=http://schemas.microsoft.com/identity/claims principal
  principal=$(printf '{"auth_typ":"aad","name_typ":"name","role_typ":"roles","claims":[{"typ":"%s/objectidentifier","val":"%s"},{"typ":"%s/tenantid","val":"%s"}]}' \
    "$claims" "$OWNER_OBJECT_ID" "$claims" "$OWNER_TENANT_ID" | base64 | tr -d '\r\n')
  printf '%s\n' \
    "X-MS-CLIENT-PRINCIPAL: $principal" \
    "X-MS-CLIENT-PRINCIPAL-ID: $OWNER_OBJECT_ID" \
    "X-MS-CLIENT-PRINCIPAL-NAME: smoke-test" \
    "X-MS-CLIENT-PRINCIPAL-IDP: aad"
}

# Without the platform in front, these headers do get in as the Owner (test/smoke-test.test.ts).
read -r STATUS LOCATION < <(forged_headers | answer /owner; echo)
if [[ "$STATUS" == 302 && "$LOCATION" == "$URL/.auth/login/aad?post_login_redirect_uri=%2Fowner" ]]; then
  pass "a forged Owner is redirected to sign in"
elif [[ "$STATUS" == 200 ]]; then
  # The Owner page itself. Nothing else answers 200 there: not the platform, a busy app or a cold
  # start. So stop at once, and say no more than this while it is still open.
  fail "the sign-in check: see \"Smoke tests\" in README.md"
  exit 3
else
  [[ "$STATUS" == 000 ]] && STATUS="no answer"
  fail "a forged Owner gets $STATUS from the Owner page, not a redirect to sign in"
fi

# The Owner makes this Short link by hand, always to this Destination: a harmless page kept for
# examples. It isn't visited. Each run counts as a Click.
DESTINATION=https://example.com/
CODE="${SMOKE_TEST_SHORT_CODE:-}"
if [[ -z "$CODE" ]]; then
  fail "SMOKE_TEST_SHORT_CODE is not set on this GitHub environment: see \"The smoke-test Short link\" in README.md"
elif [[ ! "$CODE" =~ ^[A-Za-z0-9]{8}$ ]]; then
  fail "SMOKE_TEST_SHORT_CODE is not a Short code: 8 letters and digits, without the host"
else
  read -r STATUS LOCATION < <(answer "/$CODE" </dev/null; echo)
  if [[ "$STATUS" != 302 ]]; then
    [[ "$STATUS" == 000 ]] && STATUS=nothing
    fail "the smoke-test Short link answers $STATUS, not 302"
  elif [[ "${LOCATION%/}" != "${DESTINATION%/}" ]]; then
    fail "the smoke-test Short link redirects, but not to $DESTINATION"
  else
    pass "the smoke-test Short link redirects with 302"
  fi
fi

if (( FAILED )); then echo "$FAILED check(s) failed"; exit 1; fi
echo "Every check passed"
