# Pipeline AGENTS.md

## Scope

These instructions apply to the Python pipeline under `pipeline/`.

OpenShelf's pipeline converts semantic EPUB sections into directed TTS audio, aligns the
final audio with WhisperX word timestamps, encodes AAC `.m4a` files, and writes
the immutable per-build artifacts uploaded to R2.

## Specs To Read First

Documentation is the spec. Before changing pipeline behavior, update and read
the relevant docs first:

- `pipeline/docs/step1-epub-parser.md`
- `pipeline/docs/step0-run-context.md`
- `pipeline/docs/step2-text-chunker.md`
- `pipeline/docs/step2b-voice-director.md`
- `pipeline/docs/step3-tts.md`
- `pipeline/docs/engine-knowledge-base.md`
- `pipeline/docs/step4-encoder.md`
- `pipeline/docs/step5a-manifest.md`
- `pipeline/docs/step5c-rendition-manifest.md`
- `pipeline/docs/step6-r2.md`
- `pipeline/docs/dag-cli.md`
- `pipeline/docs/ops-tools.md`
- `pipeline/docs/source-access.md`

Source access and language rules follow `docs/source-access.md`. All providers
validate/cache reading EPUBs before audio. Chinese standard jobs use Mandarin
Qwen3 CustomVoice Serena, shared text units and WhisperX `zh`; expressive jobs remain English-only.
Owner documents use `pipeline/owner_documents.py` for bounded PDF/DOCX/TXT
extraction and deterministic EPUB construction. The consumer authenticates raw
downloads, verifies SHA-256 and the explicit rights/publication acknowledgement,
then runs the normal local EPUB pipeline. Uploaded originals never become public
source reading copies. PDF conversion uses bounded `pypdf` preflight, a
separate local Docling runtime and optional loopback Qwen role checks as
specified in [PDF processing](docs/pdf-processing.md).
DOCX uses standard-library ZIP/XML parsing, rejects DTD/entities in supported XML
encodings, and executes no macros or external resources. Non-PDF extraction
runs in a 60-second subprocess. PDF stages have separate time limits and
renew their lease throughout processing and owner review.

Web articles use a separate bounded plain-text JSON capture. `article.py`
validates the closed block contract, removes clear boilerplate and pins
preprocessing decisions privately by upload. `article_table.py` preserves
each grid and produces verified English or Mandarin narration. Adaptation is
offline under the document conversion deadline. The attribution URL stays inert.
Only the private reading EPUB enters the normal account narration DAG.

Signed-in account uploads reuse document extraction. The PC claims them only
with `user_documents` capability, uses its lease to access the original and
upload the validated reading EPUB, and synthesizes with a fixed local Kokoro
or Qwen voice and WhisperX. Narration creates no LLM client. PDF structure
review is local and occurs before EPUB creation. New account
uploads use UUID-scoped local and R2 storage in both visibility modes. Their
titles, authors and text stay out of consumer and Studio logs, and their builds
do not participate in the legacy catalog upload or sync.

For any TTS engine work, start with
`pipeline/docs/engine-knowledge-base.md`, then open only the relevant adapter
under `pipeline/src/openshelf/pipeline/engines/`.

## Engine Rules

- `TTSEngine` in `pipeline/src/openshelf/pipeline/tts_engine.py` is the shared adapter contract.
- Kokoro, Qwen3, F5-TTS, and Chatterbox adapters must preserve the same version-2
  public output: `.m4a` audio plus `section_data.json` with separate heading
  metadata, original body text, and WhisperX word timestamps.
- `voice_direction.json` is audit metadata. It may include synthesis-only text, emotion labels, pace, pauses, and engine-specific control decisions. It must not replace reader text.
- `run.json` is the per-build resume contract. Any resumability change must keep it aligned with `pipeline/docs/step0-run-context.md`.
- WhisperX is the canonical final sync source for every current engine.
- Engine-native timestamps, prompt markers, and paralinguistic tags must not be
  serialized to `section_data.json`.
- Headings and generated credits are deterministic narrator regions. They
  bypass character attribution and performance-direction LLM calls and must
  not be merged into body chunks.

## CLI Rules

- `openshelf-pipeline` is the canonical command surface.
- `openshelf-pipeline books consume-jobs` polls outward to the Worker, downloads
  an exact cached Gutenberg, Standard Ebooks or Wikisource EPUB after hash and identity validation, renews its lease, and
  invokes the existing exact-EPUB DAG runner with a fixed build ID. Before any
  LLM or synthesis work, it rejects archives above 2 MiB central-directory
  metadata, 256 MiB expanded size, or 5,000 entries. Standard and expressive
  jobs have no word-count ceiling or `--max-words` option. Parsed spoken text
  (body plus spoken headings) must still be nonempty.
  Empty books are still rejected. It never opens a
  listener or stores the owner credential.
  Historical word-budget failures can be retried with the updated consumer.
- The PC consumer accepts only Worker-issued `standard` and `expressive` job
  modes. Standard runs fixed Kokoro `af_heart` (English) or Qwen3 `qwen3-serena`
  (Chinese) without an OpenAI call. Mandarin jobs run with
  `OPENSHELF_MANDARIN_PYTHON`, an isolated Python 3.12 runtime installed from
  `pipeline/requirements-mandarin.txt`; `OPENSHELF_QWEN_CACHE` optionally locates
  its Hugging Face cache. A consumer advertises Mandarin capability only after
  a bounded startup probe verifies Qwen, WhisperX >=3.8.4, pipeline dependencies
  and CUDA availability (unless CPU was explicitly requested). English-only expressive
  runs fixed Chatterbox `af_heart` with `--performance-direction batched` and
  `LLM_PROVIDER=openai` for that child process only. It advertises expressive
  claim capability only when a local `OPENAI_API_KEY` is configured. The key is
  never sent to the Worker, logged, or stored in a job. Both modes use the same
  source-specific rights, EPUB, spoken-text validation, lease, and publication checks.
  `OPENSHELF_ENGLISH_PYTHON` optionally selects an isolated Python >=3.12 for
  standard English Kokoro jobs. A bounded probe checks Kokoro, WhisperX >=3.8.4
  and pipeline dependencies. Invalid configured runtimes do not claim standard
  English jobs; unconfigured operators retain the current interpreter. Mandarin
  and expressive routing are independent and their artistic identities stay.
  Automatic source and owner-document jobs set `OPENSHELF_REQUIRE_COMPLETE_AUDIO=1`:
  any skipped body chunk fails before publication/completion. Manual DAG runs
  retain their documented diagnostic partial-output behavior unless opted in.
  The child receives its exact API base and PC credential in environment variables
  for the final authenticated D1 catalog sync; it never receives the owner token.
  Credentials are not printed or written to artifacts.
- The repository-root `OpenShelf Studio.exe` is the double-click Windows launcher.
  It runs `pipeline/scripts/job-monitor.pyw` with the root `.venv`'s `pythonw.exe`,
  without a console, and resolves paths from the executable's own directory.
  Missing checkout/runtime files show a native setup message.
  `scripts/build-job-monitor.ps1` builds it from `scripts/job-monitor-launcher.cs`
  using the installed Windows .NET Framework compiler; the binary is ignored.
  It is a local checkout launcher, not a bundled Python/TTS distribution.
  `scripts/open-job-monitor.cmd` remains an alternative launcher.
- `pipeline/scripts/job-monitor.pyw` launches Windows OpenShelf Studio, a pywebview
  WebView2 window hosting the local dashboard. It reads the
  ignored production owner token for owner-only queue/priority/cancel calls and
  can start the existing outbound consumer with the separate local PC token.
  It shows the local consumer PID and log through a server bound only to
  127.0.0.1 on an ephemeral port. job_monitor_web.py serves only allowlisted
  assets from monitor/ and authenticated, bounded data/control endpoints.
  Studio uses the Worker's target rendition for both active and recent
  catalog jobs. Account imports omit the rendition. Missing rendition data
  from older Workers must never imply an English voice.
  Studio refreshes open job details with the queue. Local progress is
  best-effort for working catalog jobs only. Match the latest consumer run
  by source and job ID, confine lookups to its catalog build under audio/,
  and return only counts, step and save age. Ignore incomplete checkpoint
  pairs, expired leases, ambiguous runs and missing files. Never read book
  text or expose build paths in the progress data.
  The native host supplies the random authentication header only to requests
  for this server's local API. Embedded mode does not put tokens in URLs or
  browser storage; refresh and navigation continue to work. The isolated WebView
  profile is temporary and deleted on exit. No custom Python/JavaScript bridge
  or remote debugging is exposed. The request hook is explicitly synchronous
  using pywebview's Event so header injection completes before dispatch.
  Browser-only fixtures retain fragment/tab
  session authentication for offline HTTP/UI testing.
  Exact Host, Origin and Fetch Metadata checks reject foreign browser requests;
  POST requires same-origin JSON, and there is no CORS. CSP disallows framing
  and external scripts. Dashboard assets are included as Python package data.
  Secrets are redacted from log tails before transmission.
  Failed/canceled jobs can be retried. Idle stop requires no active synthesis.
  Pause and Quit request a graceful stop with a local PID-specific
  `audio/consumer-stop-{pid}.request` marker. The consumer checks for its
  own marker and the Windows virtualenv launcher's marker during polls and
  synthesis. Stop and wait for the child before returning the live lease to
  the Worker. A released job resumes on the same attempt and build, ahead of
  newly queued work. A rejected release never finishes or cancels the job.
  job_monitor_desktop.py owns the
  window, server, and exact production consumer tree via a Windows Job Object
  with kill-on-close (separate Job Objects cover pre-existing child groups when
  Windows cannot merge their job hierarchies). Launch starts or adopts the consumer; repeated launches
  focus the existing window using a per-checkout named mutex. Closing the window
  minimizes Studio to the tray. Quit stops both services and owned descendants
  after a bounded wait. Unexpected termination still uses lease expiry and
  the three-attempt cap. In both cases,
  partial output is retained for the existing fixed-build resume contract.
  The outbound consumer also terminates and waits for the complete synthesis
  descendant tree on cancellation, lease failure or exceptions, including the
  Windows virtualenv launcher/base-Python layers. It uses psutil and escalates
  unresponsive owned descendants to kill after a bounded grace period.
  A startup failure closes all resources already acquired and shows a native
  error message. pywebview>=6,<7 and WebView2 Runtime are required on Windows.
  Its owner API client uses a fixed HTTPS origin and rejects redirects. It never
  embeds or prints credentials. Canceling a selected task uses the Worker lease-revocation
  route; the consumer terminates its child at its next heartbeat.
- Before launching TTS for uncached Gutenberg, the PC consumer reads official per-book Gutenberg RDF from the approved mirror
  for the exact source ID and requires `Public domain in the USA.`. Missing or
  ambiguous rights fail closed, including for already indexed jobs. It also
  requires the downloaded EPUB's OPF identifier to match and `dc:rights` to say the same and rejects
  the explicit copyrighted Project Gutenberg notice in readable front matter.
- `openshelf-pipeline books sync-catalog` imports locally downloaded official
  Gutenberg CSV or CSV.gz and RDF archive through the PC-authenticated source-sync API.
  It considers English and Chinese `Text` records and validates RDF rights/language and EPUB URL against the numeric
  Gutenberg ID, sends at most 50 records per request, and caps each run at
  1,000 candidates (500 by default). It only syncs candidates whose exact RDF
  record says `Public domain in the USA.` and names a valid EPUB.
  Real imports validate/cache exact reading EPUBs; `--language` filters candidates.
  `--after-id` resumes a later numeric range. Import never
  claims or starts an audio job.
- `books sync-catalog --source standard-ebooks` imports the bounded public HTML
  catalog with two-second delays and exact canonical edition metadata. The
  official edition page must state U.S. public-domain status and link its exact
  compatible EPUB. Before synthesis the consumer rechecks that page and requires
  matching OPF edition identity plus the Standard Ebooks CC0 rights statement.
  See the root Standard Ebooks source contract for IDs and publication slugs.
  `pipeline/standard_ebooks_source.py` owns bounded page fetching, canonical
  metadata parsing, exact URL validation and source-specific publication slugs.
  Real imports validate each downloaded EPUB and its OPF rights/identity before
  indexing and uploading a bounded 32 MiB reading copy to the Worker/R2 cache.
  Dry runs validate metadata only. Failed downloads are not added to the index.
- `openshelf-pipeline books ...` owns user-facing book workflows: search,
  download, process local EPUBs, upload, and catalog refresh. Manual uploads
  do not run the PC job consumer's Gutenberg rights check; the operator checks
  distribution rights for local EPUBs.
- `openshelf-pipeline dag ...` owns repairable artifact stages and full DAG
  runs for explicit EPUB/build paths.
- `openshelf-pipeline ops ...`, `voices ...`, `qa ...`, and `profile ...` own
  local diagnostics, reference-voice prep, quality checks, and profiling.
- `qa tts-benchmark` is an opt-in local comparison of Qwen3-TTS 1.7B
  CustomVoice and existing adapters. `qa/tts_benchmark.py` writes short WAVs,
  original text, measured synthesis time/RTF/peak CUDA memory, runtime/model
  identity and optional WhisperX alignment under an ignored output directory.
  Qwen runs in an isolated environment; `--align-only` runs the existing
  aligner separately. It does not publish, consume jobs, or change defaults.
  See `docs/ops-tools.md` for setup and interpretation.
- `engines/qwen3.py` owns the Mandarin CustomVoice adapter, fixed checkpoint,
  narration instruction and synthesis settings. `requirements-mandarin.txt`
  owns the isolated runtime dependencies. Settings are part of resume identity.
- `synthesis_checkpoints.py` stores validated, local-only per-region WAV/JSON
  checkpoints beside a build for interrupted long-section synthesis; it does
  not publish incomplete sections or change the R2/client contract.
- `build_recovery.py` adopts validated local completed sections/checkpoints into
  a fresh ordinary owner job build with equal immutable settings, records a
  recovery audit, and never changes job attempts or publication pointers.
- `ops/recover_source_job.py` supervises one ordinary standard Mandarin job,
  waits for a verified legacy process boundary when requested, adopts validated
  local work and resumes through the existing capped claim/lease/finish path.
  Ordinary consumer polling waits when that exact same-workspace recovery
  command owns a live PID/start-time state lock, so opening Studio cannot start
  another GPU producer. The supervisor's targeted job processing is independent.
- Deleted legacy script filenames are not preserved.

## Tests

Pipeline tests are Python `unittest` tests under `pipeline/tests/` and should
be mocked/offline. Engine tests should not require real model downloads, GPU,
network, R2, or ffmpeg.
`requirements-test.txt` lists the dependencies needed for the full offline suite;
CI installs CPU PyTorch and runs discovery from the repository root with `-t .`
so the test package cannot shadow the real `openshelf.pipeline` package.
The monitor's API, process helpers, and local HTTP security boundary are tested
offline without contacting the production Worker.
`pipeline/tests/pipeline/desktop_smoke.py` is an opt-in Windows integration
check using an inert consumer tree and real WebView2: authentication survives
refresh, native window close stops the listener/tree, and owner-process exit
kills adopted children. It never touches production jobs.

Useful focused commands from the repo root:

```bash
python -m unittest pipeline.tests.pipeline.test_tts
python -m unittest pipeline.tests.pipeline.test_engines_kokoro
python -m unittest pipeline.tests.pipeline.test_engines_f5tts
python -m unittest pipeline.tests.pipeline.test_audio_director
python -m unittest pipeline.tests.pipeline.test_word_aligner_protocol
```
