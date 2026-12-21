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

The platform owner can also submit a reviewed article to
`POST /api/v1/uploads/articles`. The endpoint requires a current Google-backed
owner browser session, the exact request origin, the session CSRF token, and
`X-Article-Consent: yes` for personal-use processing. It saves a private import
and returns the same upload shape with `format: article`. Request generation
separately through the account job route. The creator retains access if the
owner role is later removed.

The article body accepts only uncompressed UTF-8 JSON. The Worker checks both
declared and streamed request size against 1 MiB before parsing. A capture
requires a title (300 UTF-16 units), optional author (200), language `en` or
`zh`, an HTTP(S) attribution URL without credentials (2,048), an RFC 3339
capture timestamp with a timezone, and 1 to 1,000 ordered blocks. The timestamp
accepts up to three fractional digits and is stored in UTC with milliseconds.
Absent author metadata resolves to
`Unknown author` or `作者不详` in the upload response. Input text is preserved.

Each block has a unique ASCII ID of 1 to 48 letters, digits, hyphens or
underscores. Headings, paragraphs and captions have a nonblank `text` field.
Lists have 1 to 100 nonblank strings in `items`. Those four types may supply
`linked_chars`, a decimal string between zero and the UTF-16 length of their
visible text. Up to 10 tables can contain 1 to 12 nonblank `columns` of up to 80
units each and 1 to 100 equal-width `rows` of cells of up to 512 units each.
Empty cells are allowed. Each block is limited to 8,000 visible units, and all
string values together to 200,000 UTF-16 units. Duplicate keys, unexpected
fields, invalid UTF-8 or Unicode, controls, markup and unsupported shapes are
rejected before storage. Errors name a field or block without returning text.
Both runtimes check the same [synthetic capture fixtures](../../plans/fixtures/article-captures.json).

Canonical article JSON is stored in the existing `original.txt` key with its
SHA-256 digest and byte count. The D1 upload format is `txt` for schema
compatibility. Source provenance records `format: article`, `article_version: 1`,
private visibility, the upload ID, digest and account processing consent.
Publication consent is false. Creator upload reads take the logical format
from this provenance. The source index keeps its inert placeholder URL, and
the storage bytes count toward the same account quota as other originals.
The leased internal original download returns these bytes through the existing
endpoint. The Worker never fetches the attribution URL.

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
