# Browser sessions

The web app and its Worker API use the same origin. Browser requests that use
an OpenShelf session must match the request URL's origin. Session writes require
the exact `Origin` and a matching `X-CSRF-Token`. Session reads reject foreign
origins and cross-origin fetch metadata. Public API access remains available
without browser credentials. The auth and upload routes do not provide CORS,
and no route enables credentialed CORS. App and preview hosts have separate
host-only cookies, and D1 binds each challenge and session to its issuing
origin. Deploy the browser API on the app host before enabling
session-based features and apply migration `0011_sessions.sql` first.

The auth session route issues a ten-minute anonymous login challenge. Its
`__Host-openshelf-login` cookie contains a random token. D1 stores the token
digest and challenge expiry. The response supplies a nonce and CSRF token
derived independently from that cookie. The browser passes the nonce to the
Google Identity Services button and exchanges the resulting credential through
the auth API. The Worker checks the challenge's browser binding and verifies the
Google signature, issuer, configured audience, issuance time, expiry and nonce.
D1 consumes a valid challenge atomically, so concurrent exchanges can create
at most one session. If an exchange fails after challenge consumption, the
browser can request a fresh challenge. The Google ID token is discarded.

`users` maps each unique Google subject to a stable internal UUID. Email is
display information. The exact verified platform-owner Gmail address grants
the existing platform admin role. Other Google accounts receive ordinary user
sessions. Email changes update the same UUID. A verified role change revokes
earlier sessions for that UUID before the replacement session is issued. The
existing owner and PC bearer tokens keep their operational roles, and legacy
Google bearer verification remains available for existing owner clients. A
Google credential issued with a browser challenge nonce is accepted only by the
session exchange, so it cannot bypass session revocation on an admin route.

Successful sign-in issues a fresh opaque token in `__Host-openshelf`, revokes
any previous session presented by the same browser, and clears the login
challenge cookie. Both cookies use `HttpOnly`, `Secure`, `SameSite=Lax`
and `Path=/`, with no `Domain` attribute. D1 `auth_sessions` stores only the
token digest, user ID, origin and timestamps. Sessions expire after 30 days or after
seven days since recorded activity. Successful access renews the inactivity
window when its timestamp is at least one hour old. Sign-out revokes the session in D1,
clears its cookie and returns an anonymous login challenge. Expired rows are
pruned in bounded batches during challenge issuance and sign-in.

The auth route responses use `Cache-Control: no-store`. A signed-in session
response supplies the account, its CSRF token, and the earlier of its idle and
absolute expiry times, in epoch milliseconds. Its nonce is empty. Clients retain
the CSRF token and Google credential only in memory and never place them in
media URLs. The worker's OpenAPI schema defines the wire contract.
