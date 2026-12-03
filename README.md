# InstaFollowIQ

A Chrome extension that shows each commenter's follower count next to their name when you view an Instagram post on desktop.

<p>
  <img src="docs/images/preview-light.png" alt="Comment panel with follower-count badges after each commenter's name" width="406" />
  <img src="docs/images/preview-popup.png" alt="Extension popup with display and cache settings" width="320" />
</p>

<sub>Screenshots come from the test fixture, which copies the structure of Instagram's comment panel.</sub>

## What it does

- Adds a small badge after every comment author's name, the caption author and reply authors on post, reel and TV pages. This includes the post window that opens from the feed or a profile grid.
- Shows compact (`12.3K`) or exact (`12,345`) numbers, and tints them by audience size: under 1K gray, 1K+ teal, 10K+ blue, 100K+ purple, 1M+ amber.
- Hovering a badge shows the exact count, the full name, and whether the account is verified or private.
- Follows Instagram's light or dark theme.
- The toolbar popup turns it on or off, switches the number format, adds the word "followers", turns the colors off, hides counts below 1K/10K/100K/1M, sets how long counts are cached, and clears the cache.

## Install

1. Clone this repository.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick the `extension/` folder.
3. Log in at instagram.com and open any post.

Requires Chrome 111 or newer (or another Chromium browser such as Edge or Brave).

## How it works

The content script runs on `www.instagram.com`. On post routes it finds comment authors by page structure rather than Instagram's generated class names: a link to `/<username>/` whose text is that username, followed by the comment's `<time>` stamp with no other author in between. Each badge looks its count up only once it scrolls into view, through Instagram's own web profile endpoint, using the session you're already logged in with. Results are cached in `chrome.storage.local` and shared by every tab.

[docs/DESIGN.md](docs/DESIGN.md) covers the architecture, heuristics, request budget and failure handling in detail.

## Privacy

- The only network requests go to `www.instagram.com`, from the tab you're viewing.
- Counts are cached on your machine in extension storage. There are no analytics and no third-party servers.
- The only permission requested is `storage`.

## Request budget

The extension is built to look like a person browsing, not a scraper:

- It looks up only commenters you actually scroll to, and each username at most once per cache period (default one day), across all tabs.
- At most two lookups run at once, started at least 0.6 s apart.
- If Instagram says to slow down, every tab pauses for 2 minutes, doubling on repeat up to 1 hour, then resumes with one test request before going back to normal speed. Badges read "paused" meanwhile, and the popup says when lookups resume.

Instagram's terms limit automated data collection, and an unusual volume of profile lookups can get an account temporarily rate-limited. Keep that in mind on very large comment threads.

## Development

```bash
npm test
```

```bash
npm run test:e2e
```

`npm test` runs the Node unit tests (Node 20+). `npm run test:e2e` loads the real extension into Chromium with Playwright, serves `test/fixtures/post.html` as an Instagram post URL and mocks the profile endpoint, so no Instagram traffic is made. Set `IFIQ_SCREENSHOTS=<dir>` to save preview images.

```bash
npm run package
```

Builds `dist/instafollowiq-<version>.zip` for the Chrome Web Store. `npm run icons` redraws the icons (needs Pillow).

```
extension/
  manifest.json      Manifest V3, content script on www.instagram.com, "storage" permission
  src/shared.js      Pure helpers: URL parsing, number formatting, settings
  src/service.js     Lookup queue, cache, rate-limit backoff (dependency-injected)
  src/dom.js         Comment-author detection heuristics
  src/content.js     Observers, badge lifecycle, rendering
  src/content.css    Badge styles and light/dark tier colors
  popup/             Toolbar popup (settings and cache)
  icons/
test/unit/           node:test suites for shared.js and service.js
test/e2e/            Playwright suite running the real extension
test/fixtures/       Instagram-like post markup used by the e2e suite
docs/DESIGN.md       Design document
```

## Known limitations

- Instagram changes its markup often. Detection avoids class names, but a structural redesign could still break it; the fix goes in `extension/src/dom.js`.
- If Instagram changes or retires the profile endpoint, the fix goes in `extension/src/service.js`.
- The name in "Liked by *name* and others" also gets a badge, because it has the same shape as a comment author (a profile name followed by a timestamp).
- Counts are cached, so they can be up to one cache period old.
