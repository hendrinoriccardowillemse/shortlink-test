# The anti-CSRF token is tied to the browser, not to the sign-in session

SR4 asks for "an anti-CSRF token tied to the session". The app instead uses a random token in a `__Host-` cookie (`Secure`, `HttpOnly`, `SameSite=Strict`, 8 hours to match SR7's sign-in session) that the **Owner page** form must repeat, together with an exact `Origin` check against the service's own host. Binding the token to the platform's sign-in session would need an HMAC key held in Key Vault and a per-session claim that the built-in sign-in doesn't promise to send, or a server-side session store. That is a secret plus extra configuration for T4, a Medium threat these defences already stop: another site can neither read nor plant the cookie, the browser won't send it on a cross-site request, and the `Origin` check refuses the request before its body is read. This amends SR4's wording to match what is built.

## Consequences

- A token outlives a sign-out in the same browser, for at most 8 hours. Only the **Owner** gets past the Owner gate, so a token in someone else's hands is useless without the Owner's sign-in as well.
- Every state-changing Owner request, delete included, must use the same `Origin` and token checks as create.

Revisit if the platform starts sending a stable per-session claim, or if the app gets a key in Key Vault for another reason.
