# Account document generation

An account upload is a saved document with a creator and fixed visibility. The
creator uses an OpenShelf session to queue, view, cancel and retry its job. The
job stays scoped to the creator even when the completed book is public. The
platform owner's browser identity, owner token and PC token grant no access to
the creator's job routes. Missing and inaccessible account jobs have the same
response. Creator job responses use `private, no-store`.

Creating a job for a saved account upload is idempotent. If it already has a
job, the creator gets that job, including terminal state. Retry reuses its build
and existing attempt limit. Account uploads support local standard generation
only. Choosing visibility requires a new upload. Regeneration for an existing
account upload is outside this release.

Each account can reserve three generation starts per UTC day, shared by all of
its uploads. Creation, retry and expired lease reclaim reserve starts atomically
alongside the existing 300 daily global starts. Queued work shares the global
three-job limit. Cancellation does not refund either allowance. Legacy jobs
consume only global starts.

Only PCs advertising `user_documents` can claim an account upload, including
expired work. Legacy owner documents still require `documents`. The language
capabilities apply to both. The Studio queue can show account-job state,
attempts and lease timing with redacted book information. Studio receives
neither the language nor the target rendition for account uploads. The platform owner
cannot reprioritize, cancel or retry account jobs through Studio.

The processor writes account output under `user-books/{uploadId}/`. Completion
checks the leased build's book manifest, selected rendition manifest, annotated
EPUB, section data and audio. Paginated R2 listings verify the exact nonempty
section data and audio objects for the build, including multi-page documents.
The finished book uses the `user-book` author slug and upload UUID title slug.
The Worker commits the job completion and source
pointer together while the lease still matches. A stale finish cannot publish a
book. Only completed uploads with public visibility qualify for catalog sync.
Catalog reconciliation can recover a completed public upload after a transient
index write failure. Private uploads never enter that queue.
