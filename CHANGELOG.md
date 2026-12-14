# Changelog

All notable changes to this project are documented here.

## [1.5.1] — 2026-12-14

### Fixed
- **A video inside a quote-tweet (or a tweet that embeds another) was not
  detected** — the button said «گیفی پیدا نشد». On X's current DOM a quoted
  tweet is rendered as a **nested `<article>`**, so asking the outer article for
  its first `video`/`/status/` link picked the *quoted* tweet's media and paired
  it with the *outer* tweet's id — and the outer tweet has no media, so
  extraction came back empty. Media is now attributed to the article that
  actually **owns** it (`video.closest('article')`), so the button targets the
  tweet that really has the video. The same fix stops a quoted tweet's thumbnail
  from being mistaken for the outer tweet's media.

## [1.5.0] — 2026-12-14

### Changed
- **The project is now named _Jay_** (it was the unwieldy "X → Telegram GIF
  Bridge"). Like its sibling [_Magpie_](https://github.com/Nerdy-Prince/nerdy-prince-magpie),
  a jay is a small, quick corvid that collects things. The display name, side
  panel, locale strings and repository all use it now.
- **The on-video control no longer lags the picture on a fast scroll.** It was a
  `position:fixed` layer whose box was rewritten every animation frame, which
  composites apart from the page and fell a frame behind while scrolling. It is
  now anchored with `position:absolute` *inside the page content* (as a child of
  the video's nearest positioned ancestor), so the browser scrolls the video and
  the control together natively — zero per-frame JS, zero lag. Geometry is
  expressed relative to the anchor and only recomputed when the layout changes.
- **The control now only appears when it is wanted.** It fades out unless the
  video is basically filling the view (≥85% coverage), so it never lingers over
  a half-scrolled-away video. A cheap `IntersectionObserver` trigger plus a
  safety interval drive the check; the geometry write is skipped unless a value
  actually changed.
- The control is re-attached if a re-render tears its host out (self-healing),
  and re-homed into the fullscreen element while fullscreen.

## [1.4.0] — 2026-12-13

### Changed
- **The on-page control is now tiny, minimal, and ON the video** (its top-left
  corner) instead of a full-width «افزودن به تلگرام» row under the tweet. It is
  a compact orange pill that shows just the paper-plane until you hover it, then
  it unfolds its label. The old inline chip remains only as a fallback for the
  rare tweet that has an animated thumbnail but no `<video>` yet.
- **It can be made to disappear.** A little eye next to the pill folds the whole
  control into a faint dot, and the choice is remembered per browser (like the
  sibling Magpie extension): every tab follows it live.
- **Deliberately styled to never be confused with Magpie.** Magpie's buttons are
  dark-glass, purple-accented and sit at the video's BOTTOM corners; this control
  is orange (the Nerdy Prince brand), pill-shaped, and rides the TOP-LEFT corner.

### Fixed
- **The chip was unclickable before the video had a box.** A `<video>` that
  reports `0×0` (before its first frame, or if X gives it no size) left the
  control `pointer-events:none`. Placement now falls back to the nearest sized
  ancestor, so the control is always clickable.
- **A click could hang for seconds before queueing.** Even when the page already
  handed us real `video.twimg.com` URLs, the extractor still awaited a network
  syndication round-trip first. DOM candidates are now returned immediately and
  the network fallbacks are bounded to 6s each — they only run when the DOM
  found nothing.
- **The control could vanish on X's SPA re-renders or in fullscreen.** The host
  is now re-homed every animation frame into whichever element is actually
  painted (the fullscreen element while fullscreen), so it is never orphaned.

## [1.3.3] — 2026-12-11

### Fixed
- **The one-click button lied about success.** The service worker threw away the
  offscreen `queued`/`skipped` counts and always reported `items.length`, so
  clicking the same tweet twice (deduped to zero) still showed a green
  «به صف اضافه شد ✓». It now reports what actually happened, and the button
  distinguishes «قبلاً در صف بود», «N افزوده · M تکراری» and the not-signed-in
  case.
- **"Add to Telegram" before logging in was a silent dead end.** The clip was
  parked as "waiting for login" but the panel opened on the welcome screen with
  no hint anywhere. A persistent banner now appears on every view when there is
  queued work but no signed-in account, with a one-click «ورود».
- **The injected button could vanish permanently on X's SPA re-renders.** A
  `WeakSet` of seen articles meant an `<article>` that React reconciled in place
  (button removed, element object unchanged) was skipped forever. The scan is
  now idempotent and self-healing: an article is "done" only while its button is
  still attached; otherwise it is re-injected. The observer is debounced too.
- **Stall/ceiling download aborts were misreported as "Failed to fetch".** The
  abort reason lived in `.message` but the catch read `.__why`, which was always
  undefined, so «دانلود طول کشید — شبکه کند است» never appeared. The reason is
  now carried onto the error explicitly.
- **A wrong tweet id could be captured on quote/reply tweets.** The first
  `/status/` link in an article is often the quoted tweet's; the extractor now
  prefers the tweet's own permalink (its `User-Name` time link).
- **The «بستن خودکار پنل» toggle did nothing.** Its value was persisted but
  never read back or acted on. It now restores its state and actually closes the
  panel once the queue finishes.
- **«بازنشانی» did not really reset.** Clearing `chrome.storage.local` alone was
  undone by the offscreen worker (the single writer of the queue) re-persisting
  its in-memory queue on the next heartbeat. A new `RESET` command logs out and
  clears the worker's memory first.

### Improved — accessibility, honesty \u0026 hygiene
- The settings switches are keyboard-reachable again (`display:none` had removed
  them from the tab order), with a visible focus ring.
- Queue rows are built with DOM nodes + `textContent` instead of interpolated
  `innerHTML` (a crafted poster/URL could break out of an attribute).
- The injected X button honors the light theme, carries `dir="rtl"`/`lang="fa"`,
  and `prefers-reduced-motion`.
- Real i18n: the manifest now uses `__MSG_extName__`/`__MSG_extDesc__`/
  `__MSG_actionTitle__` from `_locales`, so the declared locales are no longer
  dead weight.
- `npm test` now runs the **full** suite (13 scripts) instead of two.

### Notes
- No P0 was found; the MTProto GIF recipe, dedupe, storage proxy, dialog
  silencing and single-writer discipline are sound and were left untouched.
- A new `scripts/abort-reset-test.mjs` locks the abort-reason and reset fixes.

## [1.3.2] — 2026-12-10

### Fixed — the real cause of the hangs and the un-dismissable popup
- **A bundled library was calling `alert()` — and that froze everything.** The
  GramJS error constructors ship a debug leftover:
  `alert("Missing MTProto Entity: ...")`. In the offscreen worker (our only
  download/upload place) `alert` is a real, **synchronous, blocking** modal, so
  every time it fired the whole worker locked up until you dismissed the dialog —
  and Chrome kept re-showing it. That is exactly the report: downloads hanging,
  and "a message from the extension" that would not close unless you ticked
  "prevent this page from creating additional dialogs". The worker now silences
  `alert`/`prompt` (and `confirm`) at startup, so a library can never block it
  again. Verified in a real browser: `alert()` returns instantly and the worker
  stays responsive (`quiet-verify`).
- **A stalled Telegram connect could freeze the whole queue.** `isAuthorized()`
  (which opens the MTProto socket) had no time limit; on a bad network it could
  hang forever with nothing to interrupt it. It is now bounded (20s), so the
  queue moves on and the item stays retryable instead of spinning.

### Notes
- The download/upload engine itself was already sound; the "hang" was the blocking
  dialog + the unbounded connect, not the transfer logic.
- Added `scripts/quiet-test.mjs` (unit) and `scripts/quiet-verify.mjs` (real
  browser) so a future re-introduced dialog fails the suite.

## [1.3.1] — 2026-12-08

### Fixed (the extension was effectively broken after v1.3.0)
- **The offscreen worker had no storage API.** Per Chrome's docs, an offscreen
  document can only use `browser.runtime` — `chrome.storage` does not exist there.
  The v1.3.0 queue runner read `chrome.storage` directly, so every queue/session
  operation threw instantly and the message port closed (looked like "broken").
  Storage now goes through a transparent proxy to the service worker when the API
  is missing. Verified in a real browser: `STATE`/`ENQUEUE` now work end-to-end.
- **"Reload the extension" was a dead end.** That message came from an orphaned
  content script in an already-open X tab; reloading the extension can never fix
  it (only the tab can be re-scripted). The service worker now **re-injects the
  content script into open X tabs** on install/update, and the script is
  idempotent so no duplicate buttons appear. The error text is now the honest
  "صفحه را رفرش کن (Ctrl+R)" for the rare case re-injection can't reach the tab.

### Improved — download system rebuild
- **No more total-download cap.** A healthy slow download used to be killed at a
  fixed wall-clock limit and retried forever. It now uses a **stall timeout** (fail
  only when no bytes arrive for 25s) plus a 10-minute absolute ceiling.
- **Integrity check.** If the server's `content-length` and the bytes received
  disagree (dropped connection), the clip is retried instead of uploading a
  truncated, broken GIF.
- **Smarter retries.** Hard 4xx/5xx responses (e.g. a deleted clip) fail once
  instead of looping; transient/network errors retry with backoff.

### Improved — one-click
- A multi-clip tweet is sent in **one message** (`BRIDGE_GIFS`) instead of one
  round-trip per clip, so it can't half-add and it's faster.
- **Dedupe**: the same clip (by real video id) is never queued twice — not when it
  appears from both the page DOM and the API, not at two resolutions, and not when
  you click the button again. An *errored* clip can still be retried.

### Tests
- New suites: `storage-proxy-test`, `dedupe-test`, `download-test`, plus real
  browser runs `e2e-verify` and `reinject-verify` (all green).

## [1.3.0] — 2026-12-08

### Fixed
- **Downloads no longer freeze or get stuck when the panel is closed.** All of the
  work (the Telegram session, downloading from X, uploading, and the queue) used
  to live in the side panel itself, so closing the panel killed everything
  mid-flight and items sat in the queue until you re-opened it. That work now
  runs in a persistent **offscreen worker**, which keeps running regardless of
  the panel. The side panel is now just a view.
- **The queue drains on its own.** A `chrome.alarms` heartbeat wakes the service
  worker every minute, recreates the offscreen worker if needed, and pushes the
  queue forward — so a queued GIF finishes even if you never open the panel.
- **Hung steps time out and become retryable** instead of spinning forever:
  downloads have a hard timeout with retries, uploads have an upload timeout,
  and any item left "working" by a killed session is auto-repaired to retryable.
- **Clearer errors — including network ones.** The user asked to know whether
  the problem is their connection, so network failures are labeled distinctly
  ("خطای شبکه — اتصال اینترنت را بررسی کن") instead of a generic failure.

## [1.2.0] — 2026-12-08

### Added
- **Inline preview**: each queue item shows a small thumbnail that plays the clip
  on hover (or on tap), so you can tell what you're sending at a glance.

### Changed
- **Tidier queue**: active items (sending/queued/errored) stay on top and finished
  items drop to a separate, visually quieter "انجام‌شده‌ها" section.
- Added a queue toolbar showing the counts and a **"پاک کردن انجام‌شده‌ها"**
  button to clear finished items in one click.
- Finished items now **auto-prune**: only the newest few are kept, so the list
  never piles up.

## [1.1.0] — 2026-12-08

### Fixed
- **Saved GIFs now work end-to-end.** The root cause of `GIF_ID_INVALID` was the
  `nosound_video` flag on `inputMediaUploadedDocument`: per the official Telegram
  schema, when set, the `documentAttributeAnimated` attribute is **not** added
  even for videos without audio — so the file became a plain video and
  `messages.saveGif` rejected it. The flag is now omitted, and the correct
  attribute set (`Animated` + `Video` + `Filename`) is sent.
- **Audio is stripped from the clip itself** (lossless MP4 `trak` removal), the
  same effect as Telegram's own "remove sound" toggle, so clips play as GIFs.
- **Robust tweet extraction** across three sources: the page DOM (most reliable),
  the syndication API (with the correct react-tweet token), and the public
  fxtwitter API as a fallback.
- **"Add to Telegram" button now detects more GIFs** (including posts that only
  show a `tweet_video_thumb` before playback) and is re-usable: retry after an
  error, and re-send after success.
- **No more login flash on open** when a saved session already exists.
- **Queue recovery**: items stuck mid-flight are retryable, with per-item
  retry/remove controls and a resilient download (timeout + one retry).
- **Service worker** rebuilt without Node polyfills (crashed MV3 on boot) and
  hardened so message handlers always reply — fixing "خطا در ارتباط".

### Added
- Side-panel wizard with step-by-step guidance on `my.telegram.org` (in-page
  spotlight), Persian UI, and an offline Vazirmatn font.
- Automatic deletion of the temporary "me" message after saving.

## [1.0.0] — 2026-12-07

### Added
- Initial release: Manifest V3 extension, one-click add from X to Telegram
  saved GIFs via MTProto (GramJS), side panel, and API-credential wizard.
