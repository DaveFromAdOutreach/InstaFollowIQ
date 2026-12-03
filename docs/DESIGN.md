# InstaFollowIQ design

## Goal

When someone views an Instagram post on desktop Chrome, show each commenter's follower count beside their name, so it's easy to see which comments come from large accounts.

### Requirements

1. Works on the post page, the reel page and the post window opened from the feed or a profile grid, including replies and comments loaded later.
2. Costs nothing noticeable: no lag while scrolling, and no burst of requests that could get the viewer's account rate-limited.
3. Survives Instagram's frequent markup changes better than class-name selectors would.
4. Needs no server and no account other than the viewer's own Instagram login.

### Non-goals

- The home feed's inline comment previews, stories and direct messages.
- Sorting or filtering comments by follower count (see [Future work](#future-work)).
- Mobile browsers.

## Architecture

There is no background service worker. Everything runs in the content script, because the profile endpoint is same-origin with the page: a request from the content script carries the viewer's Instagram cookies with no extra host permissions, and Instagram sees an ordinary same-origin request. The popup talks to open tabs only through `chrome.storage` change events.

```mermaid
flowchart LR
  subgraph tab["instagram.com tab (content script)"]
    MO[MutationObserver] -->|throttled scan| DOM[dom.js<br/>find comment authors]
    DOM -->|attach badge| B[(badges)]
    B --> IO[IntersectionObserver]
    IO -->|visible| SVC[service.js<br/>cache + queue]
    SVC -->|same-origin fetch| API[/api/v1/users/web_profile_info/]
    SVC -->|result| R[render]
    R --> B
  end
  SVC <-->|profiles, pause state| LS[(chrome.storage.local)]
  POP[popup] -->|settings| SS[(chrome.storage.sync)]
  SS -->|onChanged| R
  POP <-->|cache size, clear| LS
```

The content script is split into four files that share an `IFIQ` namespace in the extension's isolated world:

| File | Role | Depends on |
| --- | --- | --- |
| `shared.js` | URL parsing, route matching, number formatting, response parsing, settings validation | nothing (also loads in Node) |
| `service.js` | Memory and storage cache, request queue, rate-limit backoff | `shared.js`, injected `fetch`, storage, clock and timers |
| `dom.js` | Comment-author detection | `shared.js`, the DOM |
| `content.js` | Observers, badge lifecycle, rendering, settings | all of the above, `chrome.*` |

`service.js` takes all of its side effects as arguments, so its queue, cache and backoff logic is tested in Node with a fake clock.

## Finding comment authors

Instagram's class names are generated and change between deploys, so detection uses only structure that the product depends on.

A link is a **comment author** when:

1. Its `href` is a profile path, `/<username>/`, where the username is 1 to 30 letters, digits, dots or underscores and isn't a reserved route (`/explore/`, `/reels/`, `/p/`, and others).
2. Its visible text, ignoring SVG titles such as the verified mark's "Verified", equals that username. This excludes avatar links (which hold an `<img>`), `@mentions` (whose text starts with `@`) and the navigation's "Profile" link.
3. Walking up from the link, the first ancestor that contains a `<time>` **after** the link has no other qualifying author link between the two.

Rule 3 is the important one. Every comment has a timestamp (`<time>` inside a link to `/p/<code>/c/<id>/`), and nothing else sits between the author's name and that timestamp except the comment itself. The post header (`author • Follow`) fails the rule, because the next timestamp after it is the caption's, and the caption author's link sits in between. The rule holds whether the timestamp shares a line with the name (the current layout) or sits in a footer below the text (an older layout, with replies nested inside the parent comment). Both layouts are in the test fixture.

Detection only runs on post routes (`/p/`, `/reel/`, `/reels/<code>/`, `/tv/`, optionally prefixed by a username). Instagram is a single-page app, so the route is rechecked on every scan rather than once at load.

**Known side effect:** "Liked by *name* and others" passes the same test (a name followed by the post's date), so that name also gets a badge.

## Getting a count

```
GET /api/v1/users/web_profile_info/?username=<username>
X-IG-App-ID: 936619743392459
X-Requested-With: XMLHttpRequest
credentials: include
```

This is the endpoint instagram.com's own web client uses for profile data, and the app id is the public one that client sends. The follower count is `data.user.edge_followed_by.count`, with `follower_count` as a fallback; `is_verified`, `is_private` and `full_name` feed the tooltip.

Responses are classified before anything else:

| Response | Meaning | Action |
| --- | --- | --- |
| `429`, or a body message like "Please wait a few minutes" (Instagram sometimes sends that with a `401`) | Rate limited | Pause every tab; retry this lookup first when the pause ends |
| `404`, or `data.user: null` | No such account | Cache as missing for 6 h; hide the badge |
| `401`/`403` with `require_login`, or a redirect to `/accounts/login` or `/challenge` | Logged out or checkpointed | Fail every pending lookup on this page; badges show "–" |
| Other non-2xx | Server error | Badge shows "↻"; click to retry, or it retries on its own after a minute when visible again |
| 2xx that isn't JSON or has no count | Unexpected | Same as a server error |
| 2xx with a count | Success | Cache and render |

## Request budget

Each layer cuts the number of requests reaching Instagram:

1. **Lazy loading.** A badge asks for its count only when an `IntersectionObserver` reports it on screen (200 px margin). A thread with 2,000 comments costs nothing for the ones never scrolled to.
2. **Cancellation.** Right before a queued lookup goes out, the queue asks whether any badge for that username is still visible. If the viewer has scrolled past, the lookup is dropped and requeued only if the badge comes back.
3. **De-duplication.** Concurrent lookups for one username share one promise, and every badge for that user updates from it.
4. **Cache.** Results go to memory and to `chrome.storage.local` (one key per profile, `p:<username>`), shared by every tab. The default lifetime is 24 h (6 h, 3 days or a week in the popup). Missing accounts are kept for 6 h. Expired entries are pruned at most every 12 h, and the cache is capped at 20,000 profiles.
5. **Throttle.** At most 2 requests in flight, starts at least 600 ms apart.
6. **Backoff.** On a rate limit, the pause starts at 2 min and doubles with each strike up to 1 h. Strikes are forgotten after 6 h without one. The pause is stored in `chrome.storage.local`, so every open tab honors it. Parallel requests that hit the same limit count as one strike.
7. **Probe.** After a pause, only one request runs until one succeeds. Success counts only for a request that started after the pause, so a slow response from before the pause can't reopen the floodgates early.

## Rendering

The badge is a `<span class="ifiq-badge">` inserted directly after the author link, which keeps it on the name's line in both layouts. It never wraps or moves Instagram's own nodes, which React would otherwise fight over.

| State | Shows | Notes |
| --- | --- | --- |
| idle, loading | Shimmering empty pill | No shimmer under `prefers-reduced-motion` |
| ready | `12.3K` or `12,345`, optional "followers" | Tooltip has exact count, name, verified, private; hidden if below "Hide counts below" |
| missing | Nothing | Account doesn't exist |
| paused | "paused" | Tooltip gives the time lookups resume |
| error | "↻" | Click to retry |
| auth | "–" | Tooltip asks the viewer to log in |

Compact numbers truncate rather than round, as Instagram does (12,399 is `12.3K`, 999,999 is `999K`), so the badge never claims more than the real count.

**Re-renders.** React may replace a comment's nodes, dropping the badge, or reuse a link with a new `href`. Each scan first checks every tracked badge (link still connected, badge still beside it, `href` unchanged) and rebuilds any that fail, using the cached state, so no new request goes out.

**Scanning cost.** A `MutationObserver` on the document triggers a scan at most every 120 ms. It ignores mutations that only add, remove or change badges, so the extension doesn't wake itself up. Badge DOM writes are skipped when nothing visible changed.

**Theme.** Instagram's dark mode can differ from the OS setting, so the theme comes from the computed text color of a comment author link: light text means a dark page. The result is set as `data-ifiq-theme` on `<html>`, and each audience tier has a color pair tuned for contrast on white and on black.

**Accessibility.** In compact mode without the "followers" label, the badge carries a visually hidden " followers" suffix so screen readers announce "12.3K followers".

**Orphaned scripts.** When the extension is reloaded or updated, the old content script loses its `chrome.runtime` connection. The next scan notices and disconnects every observer instead of throwing.

## Settings and storage

`chrome.storage.sync`, key `settings` (follows the viewer's Chrome profile across machines):

| Field | Values | Default |
| --- | --- | --- |
| `enabled` | boolean | `true` |
| `format` | `compact`, `full` | `compact` |
| `showLabel` | boolean | `false` |
| `colorTiers` | boolean | `true` |
| `minFollowers` | 0, 1K, 10K, 100K, 1M | 0 |
| `cacheHours` | 6, 24, 72, 168 | 24 |

`normalizeSettings` drops anything outside these values, so a corrupted or future-version entry falls back to defaults field by field.

`chrome.storage.local`:

| Key | Value |
| --- | --- |
| `p:<username>` | `{f: followers, v: verified, pr: private, n: full name, t: fetched-at}` or `{m: 1, t}` for a missing account |
| `meta` | `{cooldownUntil, strikes, lastStrikeAt}` |
| `lastPrune` | timestamp |

Settings changes reach open tabs through `chrome.storage.onChanged` and re-render every badge in place.

## Testing

- `test/unit/shared.test.js`: formatting edge cases, URL and route parsing, response parsing, settings validation.
- `test/unit/service.test.js`: caching, expiry, de-duplication, concurrency and spacing, 429 backoff and its cap, strike decay, probe behavior, "wait a few minutes" detection, missing accounts, logged-out handling, errors, cancellation, cross-tab pause, pruning.
- `test/e2e/extension.test.js`: loads the unpacked extension into Chromium with Playwright, serves `test/fixtures/post.html` at `https://www.instagram.com/p/FIXTURE1/`, and mocks the profile endpoint. It checks which links get badges (and which don't), counts and tiers, lazy loading, later-loaded comments, recovery from re-renders, the shared cache, every popup setting, on/off, cache clearing, client-side navigation, dark theme, and the rate-limit pause.

The fixture is a copy of the *structure* of Instagram's comment panel. It can't prove that live Instagram markup still matches, so after any Instagram redesign, check the extension against a real post.

## Future work

- **Sort or filter comments** by follower count from the popup or a control in the comment panel.
- **Fallback source.** If the endpoint stops working, a profile page's `og:description` meta tag ("12K Followers, …") gives a rounded count at the cost of a much larger response.
- **Feed previews.** Badge the one or two comments shown under feed posts, behind a setting, since it adds requests for posts the viewer may only scroll past.
- **Firefox.** The code uses only standard WebExtension APIs; it mainly needs a `browser_specific_settings` block and testing.
