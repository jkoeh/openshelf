# Pipeline DAG CLI

**Module:** `src/openshelf/pipeline/dag/cli.py`
**Test:** `tests/pipeline/test_dag_cli.py`

## Purpose

Expose file-to-file pipeline stages as local commands so expensive work can be
resumed, repaired, and parallelized. Commands read explicit artifacts, write
explicit artifacts, and avoid calling earlier stages implicitly.

This document starts with the assembly repair command because it is the safest
stage boundary: it needs no EPUB parsing, LLM, TTS, WhisperX, ffmpeg, network, or
R2 access.

## Commands

### `parse`

```bash
openshelf-pipeline dag parse \
  --epub download/books/kafka/metamorphosis.epub \
  --out audio/kafka/metamorphosis/book_parse.json \
  --source gutenberg
```

Input:

- an EPUB file

Output:

- `book_parse.json` (see `docs/step1b-book-parse.md`)

Behavior:

- Parses the EPUB with `parse_epub`, computes the EPUB content hash, reads
  title/author from EPUB metadata, and records `--source`.
- Deterministic for a given EPUB + parser version. Identical output skips;
  different output fails unless `--force`.
- Does not call the LLM, TTS, WhisperX, ffmpeg, or R2.

### `chunk`

```bash
openshelf-pipeline dag chunk \
  --book-parse audio/kafka/metamorphosis/book_parse.json \
  --build-dir audio/kafka/metamorphosis/audio/{rendition}/builds/{build} \
  --sections 2,4-5
```

Input:

- `book_parse.json`

Output:

- `section-NN.chunks.json` for each selected audiobook section

Behavior:

- Inserts generated opening and closing credit sections, shifts parsed source
  section sequences by one, reconstructs body paragraphs and element IDs from
  `book_parse.json`, and calls `text_chunker.chunk_text(...)` on body text only.
  Each artifact preserves the typed section and separate heading object.
- `--sections` accepts a sequence/range filter (e.g. `2` or `2,4-5`);
  `--chapters` remains a CLI alias. Omitted means all generated and source
  sections.
- Identical output skips; different output fails unless `--force`.
- Does not call the LLM, TTS, WhisperX, ffmpeg, or R2.

### `assemble`

```bash
openshelf-pipeline dag assemble \
  --build-dir audio/{rendition}/builds/{build} \
  --rendition kokoro-af-heart \
  --build-id 2a4f9c1b3d8e7f60
```

Input:

- `section-NN.chunks.json` for every section to assemble
- `section-NN.sync.json` for every section to assemble

Output:

- `section_data.json`

Behavior:

- Sections are ordered by stable sequence from the chunk artifact filenames.
- Every selected section must have both a chunk artifact and a sync artifact.
- The output is the version-2 public `section_data.json` contract: typed
  sections, ordinal, separate heading display/spoken text and heading words,
  body chunks, and body word timings.
- If `section_data.json` already exists with identical content, the command
  succeeds without rewriting it.
- If `section_data.json` exists with different content, the command fails unless
  `--force` is provided.
- The command does not call the LLM, TTS, WhisperX, ffmpeg, or R2.

### `coverage`

```bash
openshelf-pipeline dag coverage \
  --build-dir audio/{rendition}/builds/{build}
openshelf-pipeline dag coverage \
  --build-dir audio/{rendition}/builds/{build} --json
```

Input:

- `section-NN.sync.json` for every section in the build

Output:

- A human-readable coverage report on stdout (default), or a JSON report with
  `--json`.

Behavior:

- Reads the `coverage` block already recorded inside each `section-NN.sync.json`
  and aggregates it into book-level totals: reader word count, aligned word
  count, coverage ratio, and the first missing word offset when detectable.
- Sections are ordered by sequence from the sync artifact filenames.
- This command is **diagnostic only**. It never fails on low or missing
  coverage and never blocks upload. Per the Sync Coverage Policy, sync gaps are
  a pipeline bug to detect and fix, not a policy gate or a separate build health
  state. The command exits non-zero only on real I/O errors (e.g. no sync
  artifacts found).
- The command does not call the LLM, TTS, WhisperX, ffmpeg, or R2.

### `upload`

```bash
openshelf-pipeline dag upload \
  --book-dir audio/kafka/metamorphosis \
  --rendition kokoro-af-heart \
  --build-id 2a4f9c1b3d8e7f60
```

Input (all local, already produced by earlier stages):

- `audio/{rendition}/builds/{build}/section-NN.m4a`, `section_data.json`,
  `rendition-manifest.json` (and optional `character_registry.json`,
  `voice_direction.json`, `section-NN.synthesis_units.json`, `run.json`)
- book-level `cover.{jpg,png}` and `book-annotated.epub` when present
- book-level `manifest.json` carrying the rendition entry

Output:

- the immutable per-(rendition, build) objects on R2, plus the mutable book
  `manifest.json` updated so this build is `current_build` for the rendition.

Behavior:

- Wraps `r2.upload_cover` / `upload_epub` / `upload_rendition_build` and merges
  the local rendition entry into the prior R2 book manifest via
  `manifest.merge_book_manifest`, so other renditions survive.
- Lets a repaired build publish without rerunning parse/direct/synth/sync.
- The rendition-manifest is the single-gate idempotency signal: an already
  uploaded build is skipped unless `--force` (the existing
  `upload_rendition_build` rule).
- boto3/R2 access is imported lazily, so the offline commands above never
  require R2 credentials or boto3.

### `direct`

```bash
openshelf-pipeline dag registry \
  --book-parse book_parse.json \
  --build-dir audio/{rendition}/builds/{build} \
  --engine chatterbox --voice chatterbox-bf_emma

openshelf-pipeline dag direct \
  --build-dir audio/{rendition}/builds/{build} \
  --chapter 2 --engine chatterbox \
  --performance-direction batched
```

Input:

- `section-NN.chunks.json` (typed heading plus reader body text per chunk)
- `character_registry.json` (narrator voice + cast)

Output:

- `character_registry.json` from `registry`

- `section-NN.voice_direction.json` (the LLM↔audio boundary)

Behavior:

- `registry` builds only the narrator/character registry from `book_parse.json`
  and writes it to the build directory. `--voice` bypasses the registry LLM for
  the narrator by selecting an engine voice directly; omitted `--voice` lets the
  LLM choose from the engine's voice pool.
- Runs `AudioDirector.direct_chapter` for source prose sections to produce
  directed segments (speaker, voice, and engine-supported performance
  steering), then writes the per-section
  voice-direction artifact. `direct --performance-direction {batched,chunk,off}`
  selects the same engine-aware performance mode as `dag run`; `batched` is the
  default adaptive mode where the LLM decides per chunk whether one shared
  performance setting is enough or whether that chunk should be split into
  smaller performance units.
- `registry` and `direct` are the only repair stages that may call the LLM.
- **Solo cast mode only.** Multicast registry repair / converting an existing
  solo build to multicast is out of scope (see the resumable-repair plan); the
  command rejects `--cast-mode multicast`.
- `rendition` and `build` are derived from the `audio/{rendition}/builds/{build}`
  path. Identical output skips; different output fails unless `--force`.
- Does not call TTS, WhisperX, ffmpeg, or R2.

### `synth`

```bash
openshelf-pipeline dag synth \
  --build-dir audio/{rendition}/builds/{build} \
  --chapter 2 --engine kokoro --device cuda
```

Input:

- `section-NN.voice_direction.json` (directed body segments)
- `section-NN.chunks.json` (separate heading plus canonical body text)
- `character_registry.json` (complete narrator `VoiceSpec`; required for
  reference-voice engines and used for narrator fallback body segments)

Output:

- `section-NN.m4a`, `section-NN.sync.json`, and
  `section-NN.synthesis_units.json`

Behavior:

- Synthesizes the heading as an independent unit first, inserts the specified
  heading-to-body pause, then builds the per-chunk `ChunkInfo` list from the
  chunks artifact (paragraph boundaries) and the voice-direction artifact
  (segments), runs TTS + WhisperX
  alignment, encodes to AAC, and writes the sync and synthesis-unit artifacts.
  The complete narrator `VoiceSpec` is passed unchanged to both the heading
  segment and any undirected narrator body fallback, so this path is shared by
  Kokoro, F5-TTS, and Chatterbox without adapter-specific heading logic.
  Covers fresh synthesis and full audio regeneration from existing direction.
  Seam-only pause changes should use `repair-pauses` when a synthesis-unit
  artifact exists.
- `--device` is the selected runtime device for both the TTS engine adapter
  when that engine accepts a device (Kokoro, F5-TTS, Chatterbox) and the
  WhisperX aligner when forced alignment is required.
- When omitted, `--device` resolves accelerator-first: CUDA, then MPS, then
  CPU. Chatterbox treats an automatic CPU resolution as a configuration error
  because full-book CPU runs are usually impractical; pass `--device cpu`
  explicitly to force that slow path.
- Idempotency: if both the m4a and sync artifacts already exist, the stage
  **skips** unless `--force` (TTS is expensive and not deterministic, so the
  file-exists gate stands in for an input fingerprint).
- Does not call the LLM. After `synth`, run `assemble` then `upload`.

### `repair-pauses`

```bash
openshelf-pipeline dag repair-pauses \
  --build-dir audio/{rendition}/builds/{build} \
  --chapter 2 --force
```

Input:

- `section-NN.m4a`
- `section-NN.sync.json`
- `section-NN.synthesis_units.json`

Output:

- rewritten `section-NN.m4a`
- rewritten `section-NN.sync.json`
- rewritten `section-NN.synthesis_units.json`
- refreshed `section_data.json` when the build already has one
- updated repaired section duration in `rendition-manifest.json` when present

Behavior:

- Repairs seam cadence without calling the LLM, TTS, or WhisperX. The command
  decodes the existing AAC audio to PCM, reads exact pause regions from
  `section-NN.synthesis_units.json`, replaces each recorded pause with the
  current `PausePolicy` target for that seam's break type, shifts all later word
  timestamps and chunk starts by the cumulative delta, re-encodes the section,
  and rewrites the sync and synthesis-unit artifacts. It also refreshes local
  aggregate artifacts that already exist so a repaired build stays coherent.
- The repair is exact only for builds that have `section-NN.synthesis_units.json`.
  Older builds without the audit artifact must use `synth --force` for full TTS
  regeneration or a future best-effort inferred repair mode.
- The command requires `--force` because it intentionally rewrites immutable
  build-local artifacts. After `repair-pauses`, use `upload --force` if the
  repaired build has already been published.
- Does not call R2. Upload remains a separate explicit command.

### `sync`

```bash
openshelf-pipeline dag sync \
  --build-dir audio/{rendition}/builds/{build} \
  --chapter 2 --device cuda --force
```

Input:

- `section-NN.m4a` (section audio)
- `section-NN.chunks.json` (heading plus reader body text)
- `section-NN.sync.json` (the **prior** sync artifact — its
  `chunk_audio_starts` are the per-chunk audio offsets produced at synthesis
  time and are not recoverable from the m4a alone; `align_chapter` requires them)

Output:

- a rewritten `section-NN.sync.json` with improved word timings + coverage

Behavior:

- Re-runs WhisperX forced alignment and regroups words back into chunks. This is
  a **re-alignment repair**: it improves timings for an existing sync but cannot
  create one from scratch (no prior `chunk_audio_starts` ⇒ nothing to align
  against). For a section that has never been synthesized, run `synth`.
- Because the output differs from the prior artifact by design, the command
  **requires `--force`** to overwrite (the standard idempotency rule: identical
  output skips; different output fails unless forced).
- Does not call the LLM or TTS. After `sync`, run `assemble` to rebuild
  `section_data.json`.

## Full local pipeline

`run` is the canonical full-book DAG orchestrator for explicit EPUB paths. It
performs the same staged work as the manual commands below and writes the same
build artifacts. User-facing search/download/upload/catalog workflows use
`openshelf-pipeline books process`, which delegates conversion to this DAG path.

```bash
openshelf-pipeline dag run \
  --epub book.epub \
  --output audio \
  --source gutenberg \
  --engine chatterbox \
  --device cuda \
  --performance-direction batched \
  --upload
```

Direct `dag run --upload` accepts an explicit EPUB without the PC job
consumer's automatic Gutenberg rights check. The operator verifies rights
before publishing.

The account-document consumer runs the full DAG with a validated upload UUID,
fixed voice, solo cast, and performance direction off. Document inputs and
outputs live in `.user-books/{uuid}/` under the respective local roots. This run
bypasses LLM setup and direction caches, suppresses content-bearing diagnostics,
and uploads only under `user-books/{uuid}/`. Build upload recognizes the protected
local account directory and requires its matching isolated run context. The
WhisperX scratch audio also stays in the account's UUID-scoped local output.
The standalone `registry` and `direct` stages reject paths in that directory.
Use the account-document runner for local direction and resume.

By default, `run` reuses local per-section direction when possible. For each
selected source prose section, before calling the direction LLM, it searches
sibling local build directories for a `section-NN.voice_direction.json` from the same
author/title, engine, and cast mode with matching chunk text. The cached
build's voice/rendition do not need to match: the copied chapter artifact is
remapped to the current build/rendition and current narrator voice before
synthesis, so a reused Chatterbox direction plan can still render with a newly
selected Chatterbox reference voice. Pass `--new-voice-direction` to force
fresh chapter-direction LLM output for every chapter in the run.
The run log records an explicit per-section direction-cache status: hit, miss,
or disabled by `--new-voice-direction`.

The equivalent manual stage sequence is:

```bash
pipeline parse   --epub book.epub --out book_parse.json --source gutenberg
pipeline chunk   --book-parse book_parse.json --build-dir {build_dir}
pipeline registry --book-parse book_parse.json --build-dir {build_dir} --engine kokoro --voice af_heart
pipeline direct  --build-dir {build_dir} --chapter N --engine kokoro
pipeline synth   --build-dir {build_dir} --chapter N --engine kokoro --device cuda
pipeline repair-pauses --build-dir {build_dir} --chapter N --force
pipeline assemble --build-dir {build_dir} --rendition {r} --build-id {b}
pipeline upload  --book-dir {book_dir} --rendition {r} --build-id {b}
```

`direct`, `synth`, `repair-pauses`, and `sync` run per section and are safe to
parallelize across sections once `character_registry.json` exists. `assemble`,
`coverage`, and `upload` operate on the whole build. `registry` runs once per
book/build before section direction. `repair-pauses` is a no-TTS seam-cadence
repair for builds with synthesis-unit artifacts. `sync` is a later re-alignment
repair command; initial word sync is produced by `synth`.

`run` accepts `--epub`, `--output`, `--source`, `--engine`, `--voice`,
`--rendition`, `--cast-mode`, `--performance-direction`, `--device`,
`--chapters`, `--dry-run`, `--keep-wav`, `--upload`, `--log-dir`, `--build-id`,
`--resume`, `--force`, and `--new-voice-direction`.
For engines with a device-aware adapter, `run --device cuda` passes `cuda` into
the engine constructor before lazy model load; it also uses the same selected
device for WhisperX forced alignment. If `--device` is omitted, `run` resolves
CUDA, then MPS, then CPU. Chatterbox and Qwen3 may use CPU only when the caller passes
`--device cpu`; an automatic CPU fallback fails before registry, LLM, or TTS
work starts.

`--engine qwen3 --voice qwen3-serena` selects Mandarin CustomVoice from the
isolated runtime. It rejects non-Chinese EPUBs and unsupported devices. `run.json`
also pins Qwen synthesis settings as documented in `step0-run-context.md`.
