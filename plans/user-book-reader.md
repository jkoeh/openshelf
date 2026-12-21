# Reading and listening to imported books

[Document import design](document-import.html)

## Reader entry points

- **My books** opens extracted text at `/source/{uploadId}?upload=1`. The URL contains an upload UUID. The reader loads its title, author, language and associated job from the authenticated upload record, reads the verified EPUB from `GET /api/v1/uploads/:id/reading` and follows an existing job about every 15 seconds. It never queues work from this route. A failed, canceled or unavailable audio job leaves the extracted text readable. An EPUB that is still being prepared can be retried from the reader.
- Article reading EPUBs carry a plain-text table and an associated narration note in the same figure. The reader exposes column headers and ordered cells in a horizontally scrollable table. On web the scroll area accepts keyboard focus and the table references the adjacent note for assistive technology. The note appears once below the table and stays within the reading column on narrow screens. Source URL and capture date appear as plain text.
- When narration is ready, **Start Listening** opens `/read/user-book/{uploadId}`. Finished books use the ordinary book detail and synchronized reader with the `user-book` author slug, the upload UUID in the title slug and an explicit rendition/build for section data and audio. The Worker authorizes each asset. A ready public upload opens with or without an account, and a ready private upload opens for its creator. Signed-out or unauthorized visits get the same **Book not found** message as missing books.
- The synchronized reader displays and highlights the article's narration note through the same word alignment used for other prose. The original table is available in the article reading view.
- Book detail gives access to finished synchronized text, audio and the finished EPUB. The web app uses same-origin session cookies for manifests, builds, covers, sections, EPUB downloads and audio ranges. Upload text and media URLs contain no credentials or private titles. Native clients can open public outputs through the public API. Private playback and early reading use the web session.

## Session lifecycle and local preferences

- For uploaded books the route waits for the browser session check before loading. Signing out, switching accounts, expiring a session or leaving an uploaded-book screen unmounts its reader. Closing or restoring a browser page clears displayed book data and releases the current audio before the next authorized read. Resuming a suspended tab rechecks the session. Player state, cover images, text, chapter names and pending requests are tied to the currently authorized view. Uploaded books do not publish titles to the device's media controls.
- The saved position, rendition/build choice and playback rate for uploads belong to the signed-in account on that device. For a visitor without an account, the session can play ready public uploads without persisting their positions or build choices. The Continue Listening link resolves the current account's saved position after navigation, without putting that position in browser history. Existing public-domain and legacy book progress and preferences keep their current storage keys.
- Only **My books** provides creator-side actions for imports. The public library's administrator book actions do not appear on uploaded books.
