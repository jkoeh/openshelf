# PDF reading and review

Run the PC setup from the project root with
`uv venv .venv-pdf --python 3.13`, then
`uv pip install --python .venv-pdf/Scripts/python.exe -r pipeline/requirements-pdf.txt`.
Use `.venv-pdf/bin/python` on Unix. Run
`.venv-pdf/Scripts/python.exe pipeline/scripts/prefetch_pdf_models.py`
once to verify and cache the pinned layout and table weights. Install
`qwen3:8b` in the local Ollama app for ambiguous headings. No new inbound
service or remote model subscription is required.

1. Verify the lease, original hash and rights. A bounded child checks the
   original with pypdf before layout inference. Keep the existing size,
   page, language, text, encryption and decompression limits. Text PDFs only.
2. Use [Docling and font evidence](pdf-layout.md) on CPU, in the isolated
   environment, without OCR or model downloads. If unavailable, retain a
   local text fallback. Show the actual engine. Apply [local Qwen](pdf-qwen.md)
   to ambiguous roles. The model cannot supply text or decide what to delete.
3. Studio defaults to manual preview of the operator's PDFs.
   `OPENSHELF_PDF_REVIEW=auto` skips review only when there are no uncertain
   blocks. `off` is the default for an unattended command-line consumer.
   Account uploads without a server-authorized review flag always run
   unattended and expose no preview, even for a public book. The queue
   remains redacted. Only the authenticated local Studio can see the page
   images, headings and text during a review.
4. The operator can correct roles and heading text. Accept up to 512 edits,
   one per known block ID. Headings must be nonempty plain text of at most
   300 characters. Tables cannot be relabeled. A fresh random ID binds each
   approval to one review. Render only requested pages as bounded PNGs in
   a short-lived process. Never serve the PDF itself. Remove the active
   preview on completion, pause, lost lease or failure. Hide stale previews.
5. Save the reviewed structure under the private upload directory. Render
   semantic chapters, headings, lists, inline formatting and table notes.
   Upload the reader EPUB only after approval. Keep validated EPUBs and
   completed checkpoints on retry. Existing PDFs already converted to page
   chapters require a new import to get the new structure.

The consumer reports parse progress, checks for pause every second and
renews the lease every 30 seconds. The PDF child allows 60 seconds for
preflight, 30 minutes for layout, two minutes for Qwen, one hour for owner
review and 60 seconds for packaging. On review timeout, release the lease
and pause the consumer. An explicit resume starts a fresh review. Other
timeouts fail closed. A pending review occupies the PC's single job slot.

## Verification

Set `PYTHONPATH=pipeline/src`. Run
`python -m unittest pipeline.tests.integration.test_pdf_books -v` in the PDF
environment with `RUN_PDF_INTEGRATION=1`. The synthetic books check English
and Chinese chapter boundaries, page joins, table cells, nested navigation
and inline formatting. Run `python -m unittest pipeline.tests.pipeline.test_pdf_qwen -v`
with `OPENSHELF_PDF_QWEN_SMOKE=1` for real local role classification and
cache replay. These two suites do not upload a document or start narration.
