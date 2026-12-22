# Client — CLAUDE.md

## What This Is

Expo (React Native) cross-platform app — web + iOS + Android. Audiobook reader with word-level text/audio sync.

## Structure

```
app/                        # Expo Router — file-based routes
  _layout.tsx               # Root layout (providers, status bar)
  index.tsx                 # Catalog page
  about.tsx                 # About page
  book/[author]/[title].tsx # Book detail page
  read/[author]/[title].tsx # Reader page
  source/[id].tsx           # Immediate source EPUB reader + audio creation status
  +not-found.tsx            # 404

components/                 # Reusable UI components
lib/                        # Business logic (API client, sync engine, storage)
hooks/                      # Custom React hooks
constants/                  # Theme colors, API config
types.ts                    # Shared TypeScript types
```

## Stack

- Expo SDK 55, React Native 0.83
- Expo Router v4 (file-based routing)
- expo-audio on native and a persistent HTML audio element on web (audio playback)
- NativeWind v4 (Tailwind for React Native)
- lucide-react-native + react-native-svg (cross-platform SVG icons)
- react-native-mmkv (persistent storage)
- react-native-nitro-modules (required by MMKV v4)
- react-native-worklets (required by Reanimated v4)
- Biome (linting/formatting)

## Commands

All commands run from the **client/** directory.

```bash
# Dev server
npm start                   # starts Expo dev server
npm run web                 # web only

# Type check
npm run typecheck

# Lint
npm run check

# Static web export for Cloudflare Pages
npm run build:web
```

## Conventions

- Biome enforced: tabs, 100 char line width
- Route files in `app/` are thin — delegate to components
- `tests/browser/studio-narration.pw.ts` serves the Studio dashboard assets
  with fixture jobs to check narrator labels, refreshable generation details,
  history and redaction without a live consumer.
- `tests/browser/standard-ebooks.pw.ts` checks Standard Ebooks source labels,
  encoded edition-path navigation, immediate EPUB reading and exact job identity.
- Business logic lives in `lib/` (pure TS, no React imports)
- `hooks/useOwner.tsx` shares the web session account and CSRF token across routes.
  New account sessions use the same-origin, HTTP-only Worker cookie. Sign-out,
  account changes, and expired sessions clear account-specific state. See
  `plans/user-library-client.md` for the My books and import flow.
  `plans/user-book-reader.md` specifies upload routing and account-scoped playback.
  Semantic PDF and DOCX EPUBs use the `data-openshelf-document` chapter marker.
  Native reader components retain the chapter structure, inline emphasis,
  notes and table layout. Finished account books can render this layout from
  their authorized EPUB when it matches the selected build's section text.
  The section response still supplies the timing, seeking and scroll targets.
- The web owner can import articles from My books. Capture is an explicit
  clipboard handoff from the bookmarklet or optional Chromium extension in
  `public/article-capture/`. Both use the same visible DOM walker. The React
  form reviews and edits typed blocks, including rectangular tables, and
  submits private JSON with explicit consent through the same-origin session.
  Standard jobs, retry, and account-state cleanup use the existing library.
  The native share target reads raw selected text only, then uses explicit
  copy and paste into the signed-in web form. Resolving an incoming share
  with Expo can fetch a URL, so do not use that API for article intake.
- `components/BookOwnerActions.tsx` provides published-book owner controls. It
  loads the exact indexed source through the authenticated book management API,
  offers standard regeneration and confirmed paid expressive regeneration, polls
  the returned job every 15 seconds, and allows canceling active generation.
  Existing listening stays available during regeneration. Manual/unindexed books
  explain that regeneration is unavailable but can still be deleted. Delete
  requires an explicit confirmation naming the book and all renditions/builds,
  then returns to a refreshed catalog. Errors remain visible and retryable.
  Deleting immediately after canceling running generation can return a brief
  wait message while the PC stops that work at its next heartbeat.
- Hooks in `hooks/` bridge lib logic to React components
- `useUploadedBookGate` also returns `identityReady` so public readers can
  resolve the initial account without interrupting playback on a focus recheck.
  `useReadingProgress(key, accountId, mode)` provides ready, progress, save
  and flush. See [reading progress](docs/reading-progress.md) and
  [source EPUB progress](docs/source-progress.md). Continue Listening restores
  the saved section and time for the exact retained rendition/build. Continue
  reading restores the section and relative scroll without starting playback.
  Explicit chapter selection and Start Listening bypass saved positions.
  Save on playback, pause, navigation and reading movement. Avoid recording
  initial loading positions and stale audio from a previous chapter.
- [Autoplay](docs/autoplay.md) covers source changes, failures and retries.
  Run `npm run test:reader` for [headless Vitest](tests/reader/README.md).
  [Storybook](docs/storybook.md) uses `.storybook/`, `tests/storybook/` and
  `npm run storybook`, `npm run build:storybook`, `npm run test:storybook`.
  CI runs both Vitest browser suites after installing Chromium.
- Web uses the same-origin `/api/v1` route in production and local development.
  Native defaults to localhost:8787. Builds may set `EXPO_PUBLIC_API_BASE`.
  Web account features require a same-origin API even when a base is configured.
  The production Pages alias opens the same path, search and fragment on
  openshelf.johannkoeh.io before mounting the session provider. Production
  deployment aliases with a relative API base do the same. Preview builds
  with an explicit staging API continue to use their own origin.
- Google sign-in uses the public `EXPO_PUBLIC_GOOGLE_CLIENT_ID` from Pages
  production/preview build variables or ignored `client/.env` in local development.
  It must match the Worker's `GOOGLE_CLIENT_ID`; README.md records the configured ID.
- Web deploys to Cloudflare Pages from `client/dist`. Keep `public/_redirects`
  present so Expo Router deep links fall back to `index.html`.
- Production web deploys are automated by the `openshelf` Cloudflare Pages
  project's Git integration after merges to the configured production branch.
- The catalog's established styling pattern is inline React Native style props;
  keep that pattern for its responsive redesign. NativeWind remains installed
  for components that already use it.
- Catalog discovery uses a mobile-first, text-first library treatment: warm
  light background, navy serif headings, blue accessible actions, comfortable
  touch targets, and bounded centered content on wide screens. Keep sepia and
  dark themes legible. Source edition cards can become two columns on tablet
  and desktop. When a source query has results, do not show the published
  catalog's empty message below them.
- Icons use `lucide-react-native` SVG components. Do not use icon-font packages
  for app UI; web export can render those as missing-glyph squares if the font
  fails to load.
- The book detail route loads `fetchBook` for the backend default rendition/build and
  separately calls the no-store `fetchBookBuilds` selector API. The rendition selector
  is collapsed by default, always shows the selected engine, expands into engine ->
  voice -> upload-time choices, and collapses again after selection. Raw build IDs stay
  internal to URLs, local storage, and progress keys. Book detail offers Read now and
  listening actions; standalone EPUB download buttons are removed from the UI.
- `useSyncEngine` computes active word/chunk inside a `requestAnimationFrame` loop and only setStates when the active word/chunk index changes. It reads `player.currentTime` and consumes inline `words` from the section response; there is no separate alignment fetch.
- The catalog page keeps published-book browsing and adds debounced source
  suggestions from indexed Gutenberg, Standard Ebooks and Wikisource, labeled
  by source. Source and published searches read current D1 data with `no-store`,
  without upstream discovery or result caches. A visible “Browse Chinese books / 中文”
  filter lists cached Chinese editions without a guessed title, with a current
  count and ten-item pages. Typing within that filter searches Chinese titles/authors.
  Empty results explain that only imported editions are searchable; text readiness
  and audio publication are labeled separately. Browsing never creates audio jobs.
  Chinese queries match simplified
  and traditional script while results and reading retain the original source.
  Requests are aborted when the query changes. `lib/standard-ebooks.ts` validates
  canonical IDs and constructs exact EPUB URLs for legacy reading links.
  `SourceBook.indexed` is optional client metadata retained for those links.
  An unindexed edition opens text with an explanation that audio needs
  a verified catalog entry, and hides owner generation actions. Every indexed edition offers one **Read now** action that immediately
  opens `source/[id]`. That reader fetches the exact EPUB through `?inline=1`
  first. A 404/502 for Standard Ebooks falls back to the exact canonical official
  compatible EPUB with `?source=download`, credentials omitted and redirects
  rejected. `fetchSourceEpub(id, signal)` bounds the streamed bytes at 32 MiB.
  Neither a missing index row nor failed audio blocks this direct text fetch.
  Upstream 403/429 is shown with retry feedback and no automatic download retry.
  Indexed reading independently creates a fixed English Kokoro or Mandarin Qwen
  Serena job, or resumes status for an existing
  job. Published editions open the existing reader. Failed/canceled jobs remain
  readable without public retries. Queue/start-limit failures cannot block text.
  EPUB parsing follows the OPF spine and renders text as native components, never
  executing source HTML. The source reader polls jobs every 15 seconds and shows
  an animated owl above text, honoring reduced motion: Nestling (queued, 0%),
  Gathering (download/parse/direction, 25%), Hooting (synthesis/alignment/encode/upload,
  50%), and Ready to soar (completed, 100%). These are stage milestones, not measured
  synthesis percentages. On completion, Start Listening opens the published reader;
  it does not interrupt text reading. Source search carries the latest
  public audio error code so reopening search retains the specific failure.
  `parseSourceEpub(bytes, languageHint?)` retains explicit line breaks and Chinese
  paragraph starts, including ideographic indentation inside legacy Gutenberg
  paragraphs. Chinese hard-wrapped prose joins without inserting spaces into
  words, while Latin word boundaries, punctuation, poetry lines and source order
  remain intact. Sections expose optional normalized `language` from OPF metadata
  or the hint, with Han-text inference for missing metadata. The reader uses a
  CJK-capable font stack and responsive spacing.
  Chinese chapter labels are emphasized as display headings without inventing
  new spine sections or changing text. A “Jump to first chapter / 跳至正文” link
  scrolls past source front matter when it precedes the first Chinese chapter;
  all original metadata remains available above it. Start Listening explicitly picks
  `qwen3-serena` for Mandarin standard jobs, preserving expressive English routing.
  a missing match is never presented as proof Gutenberg lacks the book. The
  current owner token remains local for cancellation via the PC script. On web,
  a verified administrator session enables cancel, retry, and regeneration for
  public source jobs. The Google credential is sent to the Worker once and
  discarded. Sign in opens a centered modal above the discovery page, with a dimmed
  backdrop, a visible close button, Escape/backdrop dismissal, trapped keyboard
  focus, and focus restored to the trigger on close. The modal fits narrow and
  short screens and scrolls when needed. It asks the visitor to sign in with
  Google, shows loading and verification progress, and offers retry if the
  Google script fails or times out. The modal closes after successful verification.
  Reopening Account shows the signed-in account and sign-out, plus management
  guidance for administrators. If the OAuth
  client ID is unconfigured, the modal clearly says sign-in is unavailable and
  offers Close; deployment setup details belong in README.md. Paid
  owner may request expressive narration as a separate, fixed Chatterbox
  `af_heart` job with batched OpenAI emotion direction on the PC. This action
  is visible only after owner sign-in and clearly identifies the paid OpenAI
  step and that each accepted start uses one of 300 daily starts;
  it sends no API key, arbitrary prompt, model, engine, or voice. Public
  English requests continue to use fixed Kokoro; Mandarin standard requests use
  Qwen3 Serena. Job status identifies the selected
  mode so progress remains understandable on mobile, tablet, and desktop. A
  newly completed polled job counts as published when the owner starts an
  expressive regeneration, even if an earlier result snapshot still says unbuilt.
  A published edition stays playable while its latest regeneration job is
  queued, running, or failed; latest job state drives progress and admin controls
  independently of publication availability.
  Neither mode has a word-count limit. Historical `BOOK_TOO_LONG` failures
  explain that the earlier limit was removed and the owner can retry the job.
  If official Gutenberg rights cannot be verified as public
  domain in the USA, the status explains the failure without offering public
  retry.
  The PC rechecks rights before synthesis on every attempt, so retry cannot
  override the gate. For the matching edition, the action follows the latest
  relevant job update time: a locally returned job wins over an older result snapshot,
  while a fresher suggestion replaces an older local job ID or state.
  Active public job status may be polled while the catalog remains open; show
  the job ID so the owner can cancel it with the local CLI. Public visitors do
  not see retry or credential entry.

## Do NOT

- Import from `expo-av` — it is deprecated. Use `expo-audio` instead.
- Use AsyncStorage — use `react-native-mmkv` instead.
- Disable React Native New Architecture for this app (it must remain enabled for MMKV v4/Nitro + Reanimated v4).
- Create webview wrappers — all UI must be native components.
