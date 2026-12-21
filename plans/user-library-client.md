# Web accounts and document imports

The web app forwards production Pages aliases to the fixed canonical origin
before the first API call. This preserves shared book links and keeps Google
login, cookie checks and media requests on the same host.

The import form explains that visibility is fixed at submission. It shows
the upload, storage and generation limits before the user commits.

The catalog stays available to guests. On the web, Sign in opens the Google sign-in dialog. An authenticated account can open My books, start an import, or sign out from the account dialog. An administrator also has access to the existing catalog job and book management controls and legacy owner upload history.

Web uses `/api/v1` on the page’s origin. Explicit API bases remain available, and account access requires a same-origin API. The app loads the current session from `/auth/session`, obtains a current challenge before rendering Google sign-in, and exchanges the Google credential once using `/auth/google`. It keeps account information and the CSRF token in memory. The session cookie authenticates subsequent requests. Signed-in mutations include `X-CSRF-Token`. The app checks the session on page restore, focus, visibility, cross-tab account changes, and the reported session expiration time. It immediately discards account data during sign-out, revokes the session through `/auth/logout`, and shows a retryable error if revocation could not be confirmed.

An import accepts a selectable-text PDF, DOCX, UTF-8 TXT, or pasted text up to 16 MiB. The user can review the file, edit title and author, and select English or Mandarin narration. The title initially follows the filename while it remains unedited. New imports default to private. The account confirms permission to process a private document, or distribution rights and agreement to share a completed public book. Changing the source file, input mode, or visibility clears the acknowledgment. Metadata, consent, and original bytes are sent in multipart form data.

After the upload is saved, My books shows it immediately and requests standard audio generation. If the queue rejects the request, the saved upload remains available for another attempt. My books pages through the account’s imports and refreshes active jobs and EPUB readiness. Queued/running jobs can be canceled. Eligible failed or canceled jobs can be retried with their original visibility and build. Invalid documents show advice for preparing a corrected file. The original stays restricted to the processing workflow.

Read now opens the validated reading EPUB as soon as the upload is ready for reading, including while narration is queued or running. Completed imports offer synced listening and an EPUB download. Completed public imports appear in the existing public catalog. Private import routes use only opaque upload IDs and depend on the session for each asset request. Account UI and request state are scoped to the current account. Native apps continue to browse the public catalog without account or import controls.
