# Web articles in My books

[Document import design](document-import.html) · [Reading and listening to imported books](user-book-reader.md) · [Account imports](../worker/docs/user-uploads.md)

The platform owner captures an article already open in the browser, reviews the text in OpenShelf and chooses **Save privately and narrate**. The result is a private EPUB with the original tables and an audio version that makes sense without looking at the page. There is no Public choice, URL importer, new server or change to the audio format.

## Approved audio architecture

Follow the [shared project guide](../AGENTS.md). Article conversion ends at the validated private EPUB. The existing account pipeline narrates English with Kokoro and Mandarin with Qwen3 Serena. WhisperX supplies word timestamps for both. The synchronized reader uses version 2 `section_data.json` for heading, body text and timing within the selected rendition and build.

## Capture and review

1. **Desktop first.** A bookmarklet runs on demand in the rendered page, including a JavaScript-rendered article. Walk the visible article or main region once in document order, with a selected region as a fallback. Emit a block once, treating lists and tables as units. Read visible strings and table cells, never markup, scripts, images, embedded documents, link destinations or page credentials. If there is no clear article, ask for a selection or paste. Do not assemble a partial table from ambiguous merged cells.
2. **Transfer explicitly.** The bookmarklet copies the block envelope as text after a user gesture. The owner pastes into **My books → Import article** on the trusted OpenShelf origin. Explain the clipboard exposure. Never put article data in a URL or pass an OpenShelf credential to the source page. No cross-origin request or credentialed CORS exception is needed. If the page blocks the bookmarklet or clipboard access, offer manual plain-text paste. The downloadable Chromium extension uses the same envelope with active-tab access.
3. **Review before saving.** Show title, optional byline, language, editable source attribution, capture time, ordered blocks and a table grid. Mark the import **Private · Only you**. Require permission to process for personal use. Web publication does not imply public-domain status or permission to redistribute. Let the owner correct misidentified headings or cells and remove sensitive URL parameters. The preview shows captured content before Python cleanup. Manual paste splits paragraphs and accepts explicitly separated table cells after review. It never interprets pasted HTML.
4. **Expo share sheet.** Receive selected text or a structured capture through the share sheet. A URL-only share needs a second step to supply text. A share sheet cannot assume access to a browser DOM. Until authenticated native imports exist, hand off through explicit paste into the signed-in web form. Never send a device file, silently upload clipboard contents or fetch the link.

## What the Worker accepts

The account route `POST /api/v1/uploads/articles` accepts JSON. Its strict discriminated union, validation errors and responses use `createRoute` and `@hono/zod-openapi`. The route schema generates OpenAPI. Existing multipart routes stay separate.

| Field | Accepted value |
|---|---|
| `title`, `author` | Nonblank title up to 300 characters. Optional nonblank author up to 200. Use a localized unknown-author value internally if absent. |
| `source_url`, `captured_at`, `language` | Up to 2,048 characters of HTTP(S) attribution text without user credentials, an RFC 3339 timestamp with zone normalized to UTC, and exactly `en` or `zh`. Keep server receipt time separate for quotas. |
| `blocks` | Ordered array of 1–1,000 blocks. Each has a unique 1–48 character ASCII alphanumeric, hyphen or underscore `id` and one fixed `type`. IDs are references only. |
| `heading`, `paragraph`, `caption` | One nonblank `text` string. Headings become article subheadings. A caption stays in source order. |
| `list` | An `items` array of 1–100 nonblank strings in reading order. Preserve meaningful numbering in the strings. |
| `table` | A `columns` array of 1–12 nonblank header strings and `rows` containing 1–100 equally wide arrays of strings. Allow an empty cell, spoken as “blank”. Limit each cell to 512 characters and each header to 80. At most 10 tables per article. |

**Link density needs a signal.** Anchor boundaries disappear in plain text. Use one optional `linked_chars` field on prose blocks and lists, a decimal string counting visible linked characters. The capture walker counts them without deciding what to remove. Validate against the visible character count. Treat it as an untrusted hint, never sufficient to drop text. When absent, use only visible URL-like text as a weak proxy or mark density unknown. No destinations or markup cross the boundary.

**Budgets.** Limit each block to 8,000 visible characters across its strings, including table headers and cells. Limit all submitted string values together to 200,000 characters including metadata and IDs. Count UTF-16 units in both runtimes to match the Worker's text check. Cap the UTF-8 request at 1 MiB including JSON overhead. Enforce both ceilings independently. This gives a long article about one tenth of `MAX_TEXT_LENGTH` (2,000,000) and one sixteenth of `MAX_DOCUMENT_BYTES` (16 MiB). The byte allowance accommodates ordinary Chinese text and structure. Block and cell counts bound processing even for nearly empty inputs. Table count bounds model work. Check expanded narration against the PC text limit and the finished reading EPUB against 32 MiB. Never silently truncate.

**Reject before storing.** Require an active Google-backed browser session, server-derived admin role, exact same origin and valid CSRF token before parsing. A CLI admin token, PC credential or claimed email cannot create an article. Accept only uncompressed `application/json` with UTF-8. Check declared size and count streamed bytes before the JSON parser, including when length is absent. Reject malformed UTF-8 or JSON, duplicate keys, extra fields at every level, mismatched block shapes, unsupported nesting, invalid Unicode, NUL and other control characters, including escaped controls after decoding. Represent breaks with separate blocks or items. Refuse markup such as tags, comments and declarations in any string. Do not strip or repair HTML. Preserve ordinary comparisons such as “3 < 5” as literal text. Reject files, multipart, HTML bodies, embedded resources and URL-only submissions. Show a field or block position in errors without echoing content.

Today `isValidDocument` in [owner-uploads.ts](../worker/src/routes/owner-uploads.ts) checks the PDF prefix or ZIP signature for DOCX. TXT checks cover bounded UTF-8, length, nonblank content and NUL. [owner_documents.py](../pipeline/src/openshelf/pipeline/owner_documents.py) applies deeper PDF stream, page, ZIP, XML and extraction limits. The article route validates the complete structure itself. Bounded JSON strings have the smallest input surface here because no uploaded archive, document parser, executable HTML or remote resource is involved. Neither the Worker nor the PC dereferences the attribution or any article link. There is no server-side URL fetch and no SSRF rule set is needed for this feature.

## Private storage and generation

- **Reuse account ownership.** Mint a UUID on the Worker. Keep `ownerupload:<uuid>`, a non-null session user ID and a hidden source record. Identify articles by versioned provenance and expose `article` in authenticated read responses. D1 retains its existing text format constraint. Restrict article rows to private account ownership. Do not widen the multipart input enum. Reject visibility and publish fields. Carry explicit processing consent in a required fixed-value request header and record it with the article schema version, upload ID, digest, account-upload marker, private visibility and publication consent set to false.
- **Save before queueing.** Store validated canonical UTF-8 JSON at `owner-uploads/{uuid}/original.txt` with its SHA-256 and byte count. Keep the real source URL inside the private capture and EPUB only. Use the existing inert upload placeholder for the source index. Reuse the conditional D1 insert and safe orphan cleanup in [user-uploads.ts](../worker/src/routes/user-uploads.ts). Count articles toward 10 uploads per rolling 24 hours and 256 MiB of stored originals. Then request the standard job through the creator's existing idempotent generation flow. A full queue leaves a saved import. Apply three starts per account per UTC day, the three-job queue and 300 global daily starts, including existing retry and reclaim accounting.
- **Gate the PC.** Require the existing account and language capabilities plus a new article capability, default off for older PCs. Check owner eligibility for submission and generation, including direct API calls. Only the authenticated PC with the current lease can retrieve the original or submit the reading copy. Verify digest, provenance, language, private rights and schema again before conversion. The converter receives a local file and no network access. Ordinary lease renewal, authenticated storage transfer and completion remain with the existing consumer. Keep conversion bounded by the current 60-second subprocess limit, falling back before the deadline.
- **Keep outputs isolated.** Reuse `user-books/{uuid}/reading.epub`, the annotated `book.epub` and normal rendition/build layout. Deliver early reading through the creator's upload route even if audio later fails. Require a matching completed job for finished assets under `user-book/{uuid}`. Check the creator before every object read, including HEAD and Range. Return the same 404 for absent and unauthorized assets and use `private, no-store`. Exclude articles from public search, catalog sync, sharing and legacy publication tools. Keep text, URLs, prompts and titles out of logs, Studio and analytics. Clear private views on sign-out or account change.

## One Python cleanup pass

Preserve source order and original wording. Keep substantive paragraphs, headings, lists, captions and tables. Drop obvious navigation, repeated short boilerplate, standalone subscribe prompts, related-post link clusters and isolated purchase cards. Combine position, length, repeated text and link density. A short heading, a linked citation or a product name in the article is insufficient evidence. Bound a related-post group at the next substantive heading. Mark mixed cases uncertain. Fail clearly if no readable content survives.

**Model use is optional and limited to two decisions.** Use [LLMClient.complete_json](../pipeline/src/openshelf/pipeline/llm.py) only in article conversion. Keep the account narration DAG free of model calls for editing or direction. No hosted provider, HTTP-backed local service, model download, tools, browsing or file access for the model. Use an injected offline client if available. The current production adapters use network transports, so the initial working path must also run with no model.

1. **Uncertain blocks.** Send one bounded batch containing only uncertain IDs and their visible text. Require exactly one keep or drop decision per submitted ID. Reject duplicate, missing or foreign IDs, rewritten content and extra keys. On invalid output, timeout, missing model or an oversized batch, keep uncertain blocks. Never split into more calls.
2. **Tables.** Use the supplied grid directly. Send one table per call, with one retry only if validation fails. Require only a shape announcement, ordered column observations and one spoken sentence per row. Do not send surrounding article text, byline, URL or account data. Skip calls that exceed the remaining time or input budget. At most 21 calls are possible with these caps.

Treat every supplied string as hostile data, including apparent instructions in cells. Separate fixed instructions from serialized data. The model cannot select a prompt, change permissions, queue work or return markup or actions. Apply strict output schemas and independent checks before using any result, including cache hits. As in [voice_director.py](../pipeline/src/openshelf/pipeline/voice_director.py), validate membership and order against the original input and fall back on failure. A plausible but wrong keep/drop decision remains possible. Retain the private original.

Cache each accepted answer privately by a full hash over canonical ordered block text, IDs and cell boundaries, prompt version, task, language, schema and model version. Isolate by upload UUID. Pin the selected decisions, including deterministic fallbacks, before writing the EPUB. Preserve them across retries so later model availability cannot change the reading hash or invalidate `run.json`. Never commit production answers. Use `RecordingLLM` around a synthetic stub and `ReplayLLM` for offline tests. Their short prompt fixture key is separate from the production cache.

## What a listener hears

1. Announce the data row count excluding the header, and the column count. Introduce the row label first. Describe useful columns down the grid, for example a repeated category, range or ordered sequence of values. Only compare compatible units. Omit unsupported trends and opinions.
2. Read one sentence per row in source order, with the same header and value order every time. A synthetic example is “Row three, task drying, time eight minutes, result ready.” Spell out numbers and symbols using language-specific rules. Distinguish a version from a quantity, a range from a negative sign, and an approximate value from an exact one. Preserve units, qualifiers, identifiers, repeated values and blank positions.
3. Validate against a deterministic spoken rendering of every header and cell. Compare normalized number words, symbols and literal labels by row and column, including multiplicity. Require the correct announced shape, exactly one ordered sentence per row and no invented values. Limit column descriptions to verifiable patterns with source values or computable aggregates. Reject a swapped row, missing qualifier or unsupported claim even if all digits occur somewhere. Retry once with a validation reminder while the time budget permits. On another failure or no model, generate the shape, column readings and labeled rows from templates. Spell ambiguous tokens character by character. Run the same coverage check and stop on an internal mismatch.

## EPUB and reader

Extend `create_epub` with a validated article branch before document extraction. Retain the current `ownerupload:<uuid>` identity pattern, `urn:openshelf:` identifier prefix and `en`/`zh` restriction. Require explicit private visibility here because omitted visibility currently selects public rights. Preserve the existing private rights statement, “Uploader authorized processing for personal use.” Make no public-domain or distribution assertion. Keep the single digest-valued Dublin Core source field required by `validate_owner_epub`. Use separate escaped attribution metadata for the URL and capture date and show both as inert text in the reading view. Extend validation to check them against the capture. Keep stable ZIP timestamps and source order.

Use the article title as the leading heading, then subheadings, paragraphs, list items and visible captions. Escape every string through the XHTML or metadata serializer. Generate only fixed tags and internal IDs. Put a real table with header and data cells containing direct text inside a `figure`, followed by visible narration paragraphs within the same figure. Avoid a table-only `div`, paragraphs in cells, a second copy of the caption or footnote semantics on the note. Give the table and note a stable association independent of IDs assigned by annotation. Check that the parsed body covers the intended note once before publishing the reading copy. Preserve existing section filtering, including the 50-unit threshold for unrecognized sections. Reject unusable short captures explicitly.

**First version.** EPUB readers show the grid with a spoken note underneath. OpenShelf's current [source reader](../client/lib/source-epub.ts) extracts plain blocks, so add a narrow, data-only table representation and accessible scrollable grid in the reading view. Consume the note once. Never render raw XHTML. During playback, the synchronized reader highlights the spoken words in the note using its ordinary text stream. The original table remains available in the reading view. No change to chunking, voice selection, word alignment, encoding or manifests.

**Later.** Resolve the annotated note's element range against the pinned build and highlight its whole table while that range plays. Fall back to normal word highlighting if the mapping is absent or ambiguous. Do not guess cell timestamps.

## Proof case and checks

The [StraySpark comparison](https://www.strayspark.studio/blog/ai-auto-rigging-showdown-2026-tripo-meshy-cascadeur-mixamo) has a five-column verdict table with five data rows. Keep the labels **Tool**, **Best for**, **Time**, **UE 5.7 retarget** and **Weakness** in that order. Introduce the tools, compare the approximate times and retarget results down their columns, then read five complete rows. Speak the version as “five point seven” and preserve approximation markers. Keep editorial analysis. Drop standalone product offers, subscription calls and related-guide cards near the bottom. Strip the unrelated link destination during capture. Keep meaningful inline wording or discard an isolated related-link block. No link resolution is required.

**Verified offline.** Ran the existing `parse_epub` and `annotate_epub` on five temporary synthetic English EPUBs. Each had one section, more than 50 words of surrounding prose and a trailing marker. The counts below are occurrences in parsed body paragraphs. The trailing marker appeared once and the annotated EPUB retained the table in every case.

| Input structure | Header | Cell | Spoken note |
|---|---:|---:|---:|
| Bare table, no note | 0 | 0 | 0 |
| Bare table followed by a paragraph | 0 | 0 | 1 |
| Table alone in a div, then a paragraph | 1 | 1 | 1 |
| Paragraph inside a cell, then a note outside the table | 0 | 1 | 1 |
| Figure containing a plain table and sibling paragraph | 0 | 0 | 1 |

**Implementation checks.** Chrome captured a rendered synthetic page and exercised review, queue recovery and session expiry. A local Worker test submitted a private capture, released and reclaimed the same build, ran the Python converter against the leased original, checked the grid and note, denied a second account access to text and audio, and played fixture audio. Python tests cover bilingual tables and offline recording and replay. Web, Android and iOS bundles exported. This uses the existing storage schema and requires no database migration.

**Not verified.** Inspected the proof page's published text and structure without saving its article text or following the unrelated link. The tests did not submit that page, evaluate a live model, synthesize its audio or use a physical phone share sheet.

## Delivery and acceptance

Use small synthetic fixtures exclusively. No third-party article, prompt capture or response belongs in the repository.

| Milestone | Work item | Size |
|---|---|---|
| M1 · Offline PC | Specify the closed block contract and shared positive and negative fixture cases. | Small |
| M1 | Read a local blocks JSON file, validate and scrub it with no API or network. Test boilerplate, sparse links and ambiguous text. | Medium |
| M1 | Add bilingual deterministic table narration and coverage checks for decimals, symbols, blanks, repeated values and swapped cells. | Medium |
| M1 | Exercise both optional model decisions, caching, injection resistance and retry limits with recording and replay. | Medium |
| M1 | Extend EPUB creation and validation. Assert escaping, heading/list order, table preservation, single narration, stable hashes and offline parsing in both languages. | Medium |
| M2 · Worker and queue | Reuse text storage with article provenance and add strict owner-session JSON intake. Test bounds, malformed input, forged roles, CSRF, quotas and unchanged legacy uploads. | Medium |
| M2 | Connect leased transfer, capability checks, early reading and standard generation. Test stale leases, full queues, retry identity, private range requests and catalog exclusion with local D1/R2. | Medium |
| M3 · Client | Ship the bookmarklet first with same-origin review, private consent, paste fallback and a synthetic JavaScript-rendered page. | Medium |
| M3 | Show the table and note in My books. Test sign-out, narrow screens and synchronized note playback. | Medium |
| M3 | Add the extension handoff if needed for blocked pages. | Small |
| M3 | Add Expo share-sheet text intake and explicit URL-only fallback after desktop acceptance. | Medium |

## Related specifications

- Update the article flow and access boundaries in [AGENTS.md](../AGENTS.md) and the conversion workflow in [pipeline/AGENTS.md](../pipeline/AGENTS.md).
- **M1** · Update [source access](../pipeline/docs/source-access.md), [operations](../pipeline/docs/ops-tools.md), [resume](../pipeline/docs/step0-run-context.md), [parser](../pipeline/docs/step1-epub-parser.md), [annotation](../pipeline/docs/step1b-epub-annotator.md) and [voice direction](../pipeline/docs/step2b-voice-director.md) for article input, private preprocessing and the unchanged narration boundary.
- **M2** · Update [Worker guidance](../worker/CLAUDE.md), [account uploads](../worker/docs/user-uploads.md), [account jobs](../worker/docs/user-jobs.md) and [R2 layout](../pipeline/docs/step6-r2.md). Follow [session rules](../worker/docs/sessions.md) and the [OpenAPI authoring pattern](../worker/docs/openapi.md). Put wire contracts in the route schemas.
- **M3** · Update [client guidance](../client/CLAUDE.md), [library behavior](user-library-client.md), [import design](document-import.html) and [reader behavior](user-book-reader.md). Revisit the parse and chunk mapping specs only if later table highlighting requires new data.

## Implementation decisions

1. Accept the optional decimal-string count as an untrusted hint. Missing counts mean unknown anchor density.
2. Use deterministic narration by default and offline replay for model tests. Hosted and HTTP clients stay out of article conversion.
3. Preserve creator access to saved articles after role loss. Block new imports, generation requests, retries and claims while the creator lacks the admin role.
