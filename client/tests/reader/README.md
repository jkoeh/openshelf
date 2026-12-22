# Reader playback regression tests

Run `npm run test:reader` from `client/` after installing its npm dependencies.
The suite starts an offline Expo web server from the current checkout and runs
the actual reader in headless Chromium. Install the browser with
`npx playwright install chromium` or set `PLAYWRIGHT_CHANNEL=chrome` or
`PLAYWRIGHT_CHANNEL=msedge` to use an installed browser.

Each test uses an isolated browser context and a three-chapter book with fixed
rendition/build IDs. The browser intercepts Worker requests and reads the
checked-in AAC fixture. Playback, seeking, and the end-of-media event run on
the browser's audio element. The assertions check both visible chapter and
playback controls and the audio's observed source and advancing time.

- A cold reader fetches the book and chapter, then plays the next chapter
  after a delayed response and a transient section failure.
- An unrecoverable chapter request leaves the target chapter available for
  manual retry. Retrying loads and plays that chapter without requesting the
  following one.
- The initial media URL returns a simulated stale failure. A fresh request
  plays chapter two on the selected build even with browser progress for a
  retired build at chapter three.
- A media load failure shows retry feedback. Once media is available,
  retrying starts the still-selected chapter.
- Two isolated browser profiles share only a simulated session account and
  revisioned progress service. The second can continue silently or listen at
  the first profile's paused position without putting that position in the URL.
- A direct reader link restores a signed-in text position. A retired build's
  timestamp and chapter must never be applied to the current build.

No Worker, account credentials, generated `dist` directory, or deployed API is
needed. Network requests outside the loopback Expo origin are blocked.
