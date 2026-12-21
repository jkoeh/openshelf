# Account document generation

Article submission, generation requests and retries require the platform
owner's authenticated creator session. Losing the role does not remove
creator access to saved material or cancel controls. Only consumers with
both `articles` and `user_documents` capability may claim article jobs.
Verify private status and the creator's active admin role at claim time.
Versioned article provenance identifies these JSON originals stored in the
existing text slot. Older consumers may still claim ordinary text.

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

## PC lease release and recovery

PDFs require an explicit `pdf_layout` capability in addition to the relevant
document capability. A leased PC receives `pdf_review` as a server-derived
boolean. It is true only for a PDF whose account holder is an active admin,
or a legacy operator PDF. User-supplied roles, metadata and public visibility
cannot enable preview. This flag never appears in queue or library results.
Studio reads the local preview using its loopback token. No cloud endpoint
returns preview text, corrections or page images.

After stopping local work for an intentional pause, the PC can call
`POST /api/v1/internal/generation-jobs/{id}/release` with its PC credential
and a JSON body containing `lease_token`. A successful release returns
`{ "ok": true }` and atomically changes the running job to `queued` with
stage `resuming`. It clears the lease while keeping the job, build, attempt
count and start reservation. An expired or replaced token or a job that has
left the running state returns `409 LEASE_LOST`.

Claim checks the processor's capabilities and optional target job ID. It
selects eligible released jobs first, then eligible expired running jobs,
then other queued jobs. Priority and FIFO apply within each group. A claim
after intentional release issues a fresh lease for the same attempt, including
attempt three, with the original start reservation. A claim after an expired
lease increments the attempt and reserves a new daily start. Global and
per-account quota checks skip expired jobs that cannot reserve a start so
eligible queued work can proceed. A running job that expires on attempt
three fails with `LEASE_EXHAUSTED`.

## Account upload processing and publication

Only PCs advertising `user_documents` can claim an account upload, including
released and expired work. Legacy owner documents still require `documents`. The language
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
