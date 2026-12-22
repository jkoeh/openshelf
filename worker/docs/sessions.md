# Browser sessions

The web app and its Worker API use the same origin. Browser requests that use
an OpenShelf session must match the request URL's origin. Session writes require
the exact `Origin` and a matching `X-CSRF-Token`. Session reads reject foreign
origins and cross-origin fetch metadata. Public API access remains available
without browser credentials. The auth, upload and reading-progress routes
omit CORS headers. App and preview hosts have separate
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

## Reading progress

Apply `0015_reading_progress.sql` before deploying reading progress. The
Worker stores one private position per account and title. GET and PUT
`/api/v1/reading-progress?key=…` use the browser session, and PUT requires
the session's CSRF token. All responses use `private, no-store`.

The key is `book/<author>/<title>` for published books, including
`book/user-book/<uuid>`, `source/<sourceId>` for public-source EPUBs, or
`upload/<uuid>` for an account's upload reader. Percent-encode the key as a
query value. The endpoint validates the key format and keeps it as private
bookmark data. The routes serving book metadata, EPUBs and audio enforce
access. A client with a CSRF token can send it on GET to verify that the
session cookie still matches its active account.

GET returns `{progress: null}` until the user saves a position. PUT takes
`revision`, `section`, `audioTime`, `scroll`, `rendition` and `build`.
Sections are one-based, audio time is measured in seconds, and scroll is a
fraction from zero to one. Source and upload positions use null for both
rendition and build and zero audio time. Published positions pin a rendition
and build. Successful writes return the new position with its server-assigned
`updatedAt` timestamp and incremented revision. Submit revision zero to
create a position, or the last-read revision to update it. A competing write
returns `409 STALE_REVISION`. Re-read the position before writing again.
