# Local PDF structure review

`pdf_qwen.review_pdf(document, language, cache_dir)` accepts the ordered
layout document from `pdf_layout.analyze_pdf` and an `en` or `zh` language
code. It returns an independent copy with a `reviewer` string. A role change
sets `reviewed: true` on the affected block and preserves its `uncertain`
flag. IDs, source pages, order, text, inline spans and table data are retained.

Only short, uncertain chapter, heading, subheading and paragraph blocks are
eligible. Heading and chapter promotions require a title-shaped source line.
A chapter promotion also requires an explicit English or Chinese chapter,
part or volume label, or an existing heading at the start of a new page
with body prose immediately below it. Such a page-opening heading stays a
heading or becomes a chapter. The reviewer favors chapters for prominent
titles, and recurring labels or explicitly numbered subsections can stay
headings. An unnumbered heading on the first page stays a heading. Nearby
text, layout roles and full-title bold styling provide classification context.
Tables, lists, quotes, captions, footnotes, sidebars and artifacts keep their
layout roles. PDF text is untrusted input. Request JSON escapes angle brackets
so quoted document text cannot supply Qwen's chat delimiter tokens directly.
The classifier receives no tools and produces a JSON map from the exact
requested block IDs to allowed roles.
Missing IDs, duplicates, extra IDs and invalid roles discard the batch.

## Local model and fallback

The reviewer uses the installed `qwen3:8b` Ollama model at the fixed loopback
address `127.0.0.1:11434`. The pin defaults to the local Qwen3 8B Q4_K_M digest
`500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41`.
To use a different installed local Qwen3 8B build with the same `qwen3:8b`
tag, set `OPENSHELF_PDF_QWEN_DIGEST` to its full 64-character digest from the
local Ollama `/api/tags` inventory. A cache miss checks that inventory before
classification. Inference runs with `num_gpu: 0`, `think: false` and a
4,096-token context. The client uses direct HTTP with no redirects, proxies,
model pulls, cloud endpoints, or credentials.

Review attempts up to four batches of eight candidates and 1,600 UTF-8 bytes
of candidate text each. It has a 90-second total network budget, a 30-second
limit per inference request and a two-second limit for the model inventory.
Unavailable models or invalid responses leave layout decisions in place.
`reviewer` is `qwen3:8b` when all eligible blocks were classified, `qwen3:8b-partial`
when some were classified and others fell back, and `layout-only` when there
were no successful classifications. A valid decision may retain the original
role and still count as a classification.

The caller supplies a private cache directory. Successful batches are written
atomically as ID-to-role maps, keyed by the pinned digest and exact model
request. The files contain no source prose. Cache hits are validated against
the current request and can be reused while Ollama is unavailable. Failed or
invalid decisions are never cached. Unwritable caches allow uncached review.

## Verification

The focused offline suite is `python -m unittest pipeline.tests.pipeline.test_pdf_qwen`
with `pipeline/src` on `PYTHONPATH`. Set `OPENSHELF_PDF_QWEN_SMOKE=1` to include
loopback smoke tests that check numbered and unnumbered English and Chinese
chapter titles and replay decisions from cache.
