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

Read now opens the validated reading EPUB as soon as the upload is ready for reading, including while narration is queued or running. Completed imports offer synced listening and an EPUB download. Completed public imports appear in the existing public catalog. Private import routes use only opaque upload IDs and depend on the session for each asset request. Account UI and request state are scoped to the current account. Native catalog and playback remain public.

## Web articles

My books offers **Import article** to the signed-in platform owner. The
bookmarklet reads the visible article after the page renders and copies an
ordered text-only capture. Select the article first if the page has no clear
article or main region. If a page blocks the bookmarklet, paste selected plain
text or install the optional Chromium extension. The extension runs the same
capture in the selected tab when invoked. It requires no site access outside
that gesture. Both tools hand off through the system clipboard, which other
apps and devices may be able to read. No source script sends data to OpenShelf.

Serve the extension popup as `popup.txt` to avoid Pages HTML redirects and
injected scripts. The download must contain the unchanged template under the
manifest's `popup.html` name. Reject redirects and HTML fallback pages when
loading any capture asset.

Paste the capture into the signed-in form and open the review. Plain-text paste
splits paragraphs at blank lines. Add a table with an explicit tab or pipe
delimiter, a header row, and an equal number of cells on each row. Empty data
cells stay empty. Ambiguous or merged source tables need this manual step.
The owner can edit the title, optional byline, attribution, language, prose
blocks, list items and cells, or remove blocks before submitting. The timestamp
uses UTC. Automatic capture removes URL credentials, query parameters and
fragments. Attribution is editable and displayed as text.

Articles are always private. The owner must check permission for personal use
before **Save privately and narrate**. The app sends a JSON article body to
`POST /api/v1/uploads/articles` with the account CSRF token and
`X-Article-Consent: yes`. After it saves, My books requests standard
generation through the existing account flow. An unsuccessful queue request
leaves the saved article available for retry. **Read now** opens the validated
reading EPUB with its grid, even after synced listening becomes available.

Android and iOS accept shared text in a native build. The share screen offers
an explicit copy and opens the canonical OpenShelf website for sign-in and
paste. A URL-only share directs the reader to select the article text in the
source app first. Files are ignored and URLs are never fetched during intake.
