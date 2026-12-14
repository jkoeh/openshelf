# Plan: voice remix and a new default voice

**Status:** handoff, nothing built. Written 7 Dec 2026 from a session in the
Astra repository, where the voice below was made by hand with OpenShelf's
engines. File and line references are to OpenShelf at commit `b527707`.
Check them against the working tree before relying on them.

## Outcome

1. **Remix.** The owner can make a new narrator voice by blending Kokoro
   presets, hear it, name it and save it. A saved remix is a normal voice:
   Kokoro can speak with it and Chatterbox can clone it. This works from the
   API and from the client.
2. **Default voice.** The remix called `matron-c` is the voice OpenShelf uses
   when nothing else is chosen, in place of `af_heart`.

## The voice: matron-c

An older woman, soft, slow and grave. The owner picked it by ear from
fourteen candidates.

| Part | Value |
| --- | --- |
| Blend | `0.5 * af_nicole + 0.5 * bf_isabella` (Kokoro v1.0 style vectors) |
| Language | British English (`en-gb`; Kokoro `lang_code="b"`) |
| Speed | `0.76` |
| Reference text | "Long ago, before the walls were raised, the night belonged to other things. We do not speak their names. We keep the fire, and we wait for morning." |
| Reference clip | `plans/voice-remix/ref-matron-c.wav` (24 kHz mono, 12.8 s), made from the four rows above |
| Expressive use | Chatterbox clones the clip through `ChatterboxAdapter`, `VoiceSpec(id="matron-c", ref_audio_path=...)` |

How the clip was made (with `kokoro-onnx`, because that was at hand; the
pipeline uses the `kokoro` package):

```python
from kokoro_onnx import Kokoro
import soundfile as sf

k = Kokoro("kokoro-v1.0.onnx", "voices-v1.0.bin")
style = 0.5 * k.get_voice_style("af_nicole") + 0.5 * k.get_voice_style("bf_isabella")
audio, sr = k.create(REFERENCE_TEXT, voice=style, speed=0.76, lang="en-gb")
sf.write("ref-matron-c.wav", audio, sr)
```

Two things learned while auditioning, worth keeping in the design:

- The reference text and speed shape the clone as much as the blend does. A
  slow, solemn reference gives a slow, solemn Chatterbox voice. The stock
  `DEFAULT_REF_TEXT` gives a brisk neutral one.
- This voice sounds best with calm direction. In the Astra narration every
  line used intensity 0.25 to 0.6 (`sad`, `surprised`, `angry`, `happy` at low
  intensity). High `exaggeration` made it shrill.

## What "remix" means here

A **remix** is a recipe plus the clip it renders:

```json
{
  "id": "matron-c",
  "display": "Matron",
  "components": [
    {"preset": "af_nicole", "weight": 0.5},
    {"preset": "bf_isabella", "weight": 0.5}
  ],
  "lang": "en-gb",
  "speed": 0.76,
  "ref_text": "Long ago, before the walls were raised, ...",
  "description": "Older woman, soft, slow, grave."
}
```

Rules proposed for the first version: 2 to 4 components from
`KOKORO_VOICES`; weights positive and normalised to sum to 1; speed 0.5 to
1.5; English presets only (the Mandarin path uses Qwen3 and is out of scope);
id is a slug, unique, and never starts with a Kokoro prefix such as `af_`.

## Where things are today

**Pipeline (`pipeline/src/openshelf/`)**

- `config.py:32` `TTS_VOICE = "af_heart"`. `pipeline/tts.py:803` falls back
  to `VoiceSpec(id=TTS_VOICE, preset_name=TTS_VOICE)`.
- `pipeline/engines/kokoro.py`: `KOKORO_VOICES` is a list of
  `VoiceSpec(id, preset_name)`. `synthesize` passes a preset **name** to the
  Kokoro pipeline (`voice = segment.voice.preset_name or segment.voice.id`).
  There is no blending.
- `pipeline/engines/chatterbox.py`: voices are reference clips in
  `pipeline/voices/chatterbox/`. `bootstrap_kokoro_reference_voices` renders
  one clip per Kokoro preset with `DEFAULT_REF_TEXT`; those become
  `chatterbox-<preset>`. Curated voices come from `profiles.json` in the same
  folder (`{"voices": [{id, ref_audio_path, ref_text, description, source}]}`,
  read by `_load_curated_voice_profiles`). It is currently empty.
  `_voice_pool_description` is what the casting LLM reads.
- `pipeline/voices.py`: the CLI `openshelf-pipeline voices bootstrap
  --engine f5tts|chatterbox --voices ... --voices-dir ... --overwrite
  --dry-run`.
- `pipeline/dag/cli.py:722` `_voice_spec_for_override` resolves `--voice`
  against `engine.available_voices()`. With no override,
  `voice_director.build_registry` lets the LLM pick `narrator_voice_id` from
  the pool.
- `pipeline/job_consumer.py:450-458` hardcodes what a queued job runs:
  standard English is `kokoro` / `af_heart` / rendition `kokoro-af-heart`;
  expressive is `chatterbox` / `chatterbox-af_heart` / rendition
  `chatterbox-af-heart`; Mandarin is `qwen3-serena`.
- `.gitignore:7` ignores `pipeline/voices/` (only `profiles.json` is
  tracked), so reference clips are local to each machine.

**Worker (`worker/src/routes/generation-jobs.ts`)**

- `Create` takes `{source_id, mode: "standard" | "expressive", regenerate}`.
  The route summary says "capped fixed-voice generation job". A job carries
  no voice. The PC worker claims jobs and reports progress; the Worker never
  runs a model.
- `builds.ts`, `book.ts` and `catalog.json` carry rendition names and their
  display labels.

**Client (`client/`)**

- `app/book/[author]/[title].tsx` groups renditions by engine and shows each
  voice's id and display label. `lib/generation-jobs.ts` and
  `lib/audio-creation.ts` request and follow jobs. There is no screen for
  choosing or making a voice.

`af_heart` also appears in about twenty test files across `pipeline/tests`,
`worker/tests` and `client/tests`.

## Work packages

Each one ends in something that can be checked on its own.

### 1. Remix in the pipeline

- Add a remix store, for example `pipeline/voices/remixes.json`, tracked in
  Git, seeded with the `matron-c` recipe above. Decide where clips live:
  either force-track the default voice's clip or keep clips local and render
  them from recipes on first use. Rendering from the recipe keeps one source
  of truth; a tracked clip guarantees the exact voice the owner approved.
- Kokoro: let a `VoiceSpec` carry a blend and have `KokoroAdapter.synthesize`
  build the style tensor from the components. The `kokoro` package may
  already accept a tensor, or a comma-separated list of names for an equal
  mix; check the installed version before writing a loader. Apply the
  recipe's speed and language.
- Chatterbox: a remix appears in `available_voices()` with its clip as
  `ref_audio_path` and its description in the pool text. Generalise
  `bootstrap_kokoro_reference_voices` so it renders a clip from a recipe
  (blend, speed, language, reference text), not only from a preset name.
- CLI: `openshelf-pipeline voices remix --id ... --mix af_nicole:0.5,bf_isabella:0.5
  --lang en-gb --speed 0.76 --ref-text ... [--preview-text ...]` writes the
  recipe and clip; `voices list` shows presets and remixes.
- Check: a test that the blend is the weighted sum of the presets, that
  weights normalise, that bad ids and presets are refused, and that
  `--voice matron-c` resolves for both engines. Render `matron-c` and compare
  by ear with `plans/voice-remix/ref-matron-c.wav`.

### 2. Default voice

- `TTS_VOICE` becomes `matron-c`. In `job_consumer.py`, standard English
  becomes `kokoro` / `matron-c` and expressive becomes `chatterbox` /
  `matron-c`, with new rendition names (`kokoro-matron-c`,
  `chatterbox-matron-c`). Existing `af-heart` renditions in R2 stay as they
  are and stay playable; a new default must not rename or hide them.
- Decide what the casting LLM does. Today, without `--voice`, it picks the
  narrator from the pool. If "default" means "always, unless overridden",
  pass `matron-c` as the narrator override in the default path. If it means
  "the fallback", only `TTS_VOICE` changes. See open questions.
- Update display labels (`catalog.json`, `builds.ts`) and the tests that
  name `af_heart` as the default. Tests that use `af_heart` only as an
  example preset can stay.
- Check: a queued standard job and a queued expressive job each produce a
  `matron-c` rendition end to end on the PC worker; old renditions still
  play in the client.

### 3. Remix API

The Worker cannot synthesise, so previews are jobs for the PC worker, like
books.

- D1: a `voices` table (id, recipe JSON, display, description, state, clip
  key, created_at). Clips and previews go to R2.
- Routes (Hono + zod-openapi, owner-only like the other owner routes):
  `GET /voices` (presets and saved remixes), `POST /voices/previews`
  (recipe + short text; returns a preview job), `GET /voices/previews/:id`
  (state and audio URL), `POST /voices` (save a recipe as a named voice),
  `DELETE /voices/:id`.
- `Create` on generation jobs gains an optional `voice` id, validated
  against presets and saved remixes; the claimed job carries the recipe so
  the PC does not need a second lookup. Rendition name is derived from
  engine and voice id.
- PC worker: a small preview claim (a sentence or two, Kokoro only, seconds
  on the GPU) that takes priority over book jobs, or an honest "your PC is
  busy" state.
- Check: route tests for validation, auth, caps and the job states; one
  staged run where a preview comes back and plays.

### 4. Remix UI

- A voice screen in the Expo client: pick 2 to 4 presets, a weight slider
  for each, a speed slider, a British/American switch, a preview text box
  and a Preview button; play the result; name and save it.
- The generation request gets a voice picker (default `matron-c`, then
  saved remixes, then presets).
- Show plainly when the PC is offline, since previews cannot run then.
- Check: the browser flow test (`client/tests/browser/generation-flow.pw.ts`
  is the model) makes a remix against the harness, saves it and requests a
  book with it. Check phone width.

Packages 1 and 2 are useful without 3 and 4 and should land first.

## Open questions for the owner

1. Does "default" replace the casting LLM's narrator choice for every book,
   or only the fallback when nothing is chosen?
2. One voice for both engines? `matron-c` was chosen as a Chatterbox clone.
   Kokoro speaking the raw blend at 0.76 sounds related but is not the same
   voice.
3. Should the slow pace (0.76) apply to whole audiobooks, or only shape the
   reference clip? It suits a film narration; a novel at that speed runs
   about a third longer.
4. Is a preview that waits for the PC acceptable, or should remix be
   CLI-only until there is somewhere always-on to render it?
5. Is the reference text part of the recipe the owner edits in the UI, or
   fixed per voice by the pipeline?
6. Should existing `af_heart` books be regenerated in the new default, or
   only new requests?

## Not verified

- No OpenShelf code was changed or run for this plan beyond calling
  `ChatterboxAdapter` on CPU from a scratch script.
- That the `kokoro` package accepts a blended tensor or a comma-separated
  voice list was not checked against the pinned version.
- The blend was made with `kokoro-onnx`; the `kokoro` package should give
  the same voice from the same weights, but that has not been compared.
- The Worker's D1 schema, auth middleware and the client's navigation were
  only skimmed.
