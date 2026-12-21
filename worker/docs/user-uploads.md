# Account document imports

Signed-in users can save text PDFs, DOCX and UTF-8 TXT in My books. Pasted text
uses the same UTF-8 TXT upload. New imports default to private. Each import
requires permission to process the content, and public imports also require
distribution rights and agreement to publish the finished EPUB and audiobook.
Visibility is set at import. The Worker derives ownership from the session and
accepts document metadata in the multipart body.

The Worker checks the 16 MiB file bound and the format before storing the
original. It allows 64 KiB of multipart framing and metadata above the file
bound. The extraction limits in [source-access.md](../../pipeline/docs/source-access.md)
apply when the PC processes the job. Each account can save ten documents
in a rolling 24-hour period and retain up to 256 MiB of originals. The source
and upload rows are inserted together with the quota check. Saving an upload
and requesting generation are separate, so a full queue leaves the original
available to use when a slot opens.

An account upload uses the existing `ownerupload:{uuid}` source identity and
`owner-uploads/{uuid}/original.{format}` original key. Its source stays hidden
from public discovery in both visibility modes. D1 links the upload to its
account and records the chosen visibility and the original hash. Both the API
and D1 default to private. Migration 0012 marks only the existing legacy rows
as public, and the legacy administrator endpoint explicitly records public
visibility for new legacy submissions. The source's
provenance includes the account-upload marker and permission confirmations
for the PC to verify. Existing administrator uploads retain legacy ownership
with a null account ID and public finished artifacts. The administrator upload
list continues to show those legacy entries.

The account upload list and individual import detail resolve under the current
session and use `private, no-store`. List pages sort by creation time and ID in
descending order. A missing or inaccessible import returns the same 404. The
list includes the latest generation job that has not been retired, when one
exists. The OpenAPI route schemas define the wire contract.

The existing internal original-download route also requires the account
upload's active job lease in `X-Lease-Token` for account originals. The PC
authenticates with its bearer credential as before. After validating conversion,
it uploads a reading EPUB to the internal upload route with the same active
lease. The Worker accepts up to 32 MiB of EPUB ZIP bytes and conditionally creates
`user-books/{uuid}/reading.epub` with a SHA-256 digest. Identical retries can
finish recording readiness. The lease must still be active when D1 marks the
reading copy ready. The owner can then retrieve it through their session
independently of audio generation. The legacy upload path and PC download
behavior remain available for legacy rows.
