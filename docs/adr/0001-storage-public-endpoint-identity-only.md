# Storage keeps a public endpoint, reachable by identity only

The Table Storage account that holds Confidential **Destinations** stays reachable over the internet instead of sitting behind a private endpoint, because a private endpoint carries a fixed monthly fee that the R100 budget does not allow. We accept that risk and compensate for it: shared-key access is turned off, so only Entra ID identities can authenticate; the app's managed identity can reach its own table and nothing else; anonymous access is off; TLS 1.2 is the minimum; and soft delete is on.

## Consequences

Anyone can reach the endpoint and try to authenticate, so a leaked or over-privileged identity is the main way in. Keep role assignments narrow, and review them in `/posture-check`. Move to a private endpoint if the budget grows or the data class rises above Confidential.
