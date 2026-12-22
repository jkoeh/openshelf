# Signed-in reading progress

The browser saves a signed-in account’s latest position for each title. The
published reader uses `book/<author>/<title>`, including `book/user-book/<uuid>`.
The source reader uses `source/<sourceId>` for public editions and `upload/<uuid>`
for an account’s extracted text. The source and narrated copies keep independent
positions. Existing anonymous public-book preferences stay on the device. A guest
reading a published account upload does not persist that position.

The position contains the 1-based section, an audio offset in seconds, a scroll
fraction between zero and one, and the exact rendition and build for published
audio. Source positions have zero audio offset and null rendition and build.
`GET /api/v1/reading-progress?key=…` returns `{ progress }`, with null for a title
without a saved position. A saved record includes a server timestamp and revision.
`PUT` on the same URL sends the position and its base revision. The initial
revision is zero. Both calls use the same-origin session cookie. The client
sends the current session’s CSRF token on both calls to bind the request to the
account held by the app, including after a sign-in in a different tab.

`useReadingProgress(key, accountId, mode)` exposes `ready`, `progress`, `save`
and `flush`. It starts a signed-in reader from the server position or its
account-scoped local copy after a bounded 1.5-second read. Reader mode keeps that
snapshot fixed for the open title and session account. Detail mode reads again
on navigation focus. Routes validate section availability and apply audio
offsets only to the matching rendition and build.
Opening a published reader directly from search or My books also restores a
signed-in position silently when its build is still available. An explicit
chapter, time or Start Listening request takes precedence over implicit resume.
When reading silently, restoring the text position takes precedence over
automatic scrolling to the audio cursor until playback starts.
Account changes reset the bookmark scope without remounting the public book
detail page. Its session-expiry message must remain visible. Uploaded books
still unmount when authorization changes.

Each changed local position is journaled immediately in MMKV under the account
and title. Network writes coalesce on a ten-second interval during reading;
explicit checkpoints, leaving the reader and backgrounding attempt an immediate
flush. A web page lifecycle flush uses a keepalive request when possible. If
the network is unavailable, the journal stays local for the next checkpoint,
open, or reconnect. Within the app, a title has one write in flight. A successful
write advances the base revision of any edit queued during that write. On a
conflict the app fetches the current position and discards an edit based on an
older revision. The open reader stays in place and stops syncing until reopened.
The device keeps pending edits and acknowledged positions in separate storage
entries so an older tab cannot replace an acknowledged position with a new edit.
