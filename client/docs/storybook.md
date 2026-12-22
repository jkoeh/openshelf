# Reader stories and browser tests

Run these commands from `client/` after installing npm dependencies. Install
Playwright's Chromium once with `npx playwright install chromium`. If Chromium
is unavailable and Google Chrome is already installed, set
`STORYBOOK_BROWSER_CHANNEL=chrome` before running tests or starting Storybook.

| Command | Purpose |
| --- | --- |
| `npm run storybook` | Open the component stories on localhost port 6006. |
| `npm run build:storybook` | Build a static story catalog in `storybook-static/`. |
| `npm run test:storybook` | Run the stories and their interactions in headless Chromium. |
| `npm run test:reader` | Run the reader playback regression tests in their separate Vitest configuration. |

The Storybook suite renders the production reader using React Native Web and
its existing theme and safe-area providers. Fixtures replace Expo navigation
and storage, emit controlled browser audio events, and return API responses for
a sample two-chapter book. The suite requires no Worker, Cloudflare storage,
sign-in, or generated audiobook files.

The playback stories exercise Play and Pause, a handoff to a cold second
chapter, retry after chapter data and audio failures, and manual playback after
autoplay is blocked. Use **Run tests** in Storybook to run the same scenarios
from the sidebar. Store story fixtures under `tests/storybook/` and keep
browser-only aliases in the Storybook build configuration. `npm test` runs
the Node unit suite without launching a browser.
