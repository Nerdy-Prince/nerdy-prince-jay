# Engineering Notes — Jay (X → Telegram GIFs)

Hard-won lessons from building this extension (mostly v1.3.0 → v1.3.1). Kept for
future me so I don't re-debug the same traps. The golden rules up top, details
below.

## Golden rules (don't break these)

1. **Verify in a real browser, don't guess.** Every "mystery" bug here was found
   by loading the built `dist/` in Chrome-for-Testing via Playwright and reading
   the actual `chrome.*` surface / console — not by reasoning about the code.
2. **An offscreen document has ONLY `chrome.runtime`.** No `chrome.storage`, no
   `chrome.tabs`, no `chrome.alarms`. Design for that (proxy everything).
3. **MV3 service worker dies after ~30s idle and cannot hold a WebSocket.**
   Long-lived work (GramJS / MTProto) must live in an offscreen document, not the
   SW and not the side panel.
4. **Never make the user's fix ("reload the extension") a lie.** If a message
   says "reload", the reload must actually resolve the state.
5. **One writer per storage key.** The offscreen worker owns `queue`; the panel
   is a read-only view that sends commands.

---

## Chrome extension (MV3) traps

### Offscreen API is deliberately minimal
- `chrome.offscreen.Reason` values I use: `WORKERS` (long-lived work).
- **Only `runtime` is exposed** in the offscreen context. `chrome.storage`,
  `tabs`, `alarms`, `sidePanel` are all `undefined`. Confirmed live:
  `Object.keys(chrome) → ["loadTimes","csi","runtime"]`.
- Therefore: all storage in the worker goes through a **message proxy to the SW**
  (`{to:'sw', type:'STORE', op, key, value}`). `src/lib/store.js` transparently
  falls back to the proxy when `chrome.storage.local` is absent, so the same
  code runs in panel (direct) and offscreen (proxied).
- `createDocument` rejects with `"Only a single offscreen document may be
  created."` if one exists — treat that as success, don't crash. Check with
  `chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})` first
  (Chrome ≥ 116).
- **Cold-start race:** `createDocument` can resolve before the document's script
  has registered its `onMessage` listener. Sending immediately → *"Receiving end
  does not exist"* or *"message port closed"*. Fix: poll `PING` until it answers
  (bounded backoff, ~12s budget), then send. `waitOffscreenReady()` in the SW.
- The offscreen bundle is ~3 MB (GramJS). That's a real boot delay — hence the
  readiness poll, not a fixed `setTimeout`.

### Side panel / service worker messaging
- A message sent **from the SW** does NOT reach the SW's own `onMessage` — so
  testing "SW → offscreen" by calling `chrome.runtime.sendMessage` *from the SW*
  proves nothing (it self-targets). Drive tests from a **panel page** instead.
- Always respond on every path (`sendResponse` in `finally`/`catch`), or the
  sender sees the port close.
- Tag messages with a `to: 'panel' | 'off' | 'sw'` field and ignore the ones not
  addressed to you — prevents the SW and offscreen from answering each other's
  broadcasts and duplicating work.

### Content script invalidation ("reload the extension")
- On extension reload/update, content scripts in **already-open tabs are
  orphaned**. `chrome.runtime.sendMessage` then throws synchronously with
  *"Extension context invalidated."*
- **Reloading the extension cannot fix an orphaned tab** — only re-scripting the
  tab does. So I re-inject on `runtime.onInstalled`:
  `chrome.scripting.executeScript({target:{tabId}, files:['content/x.js']})` for
  every open x.com/twitter.com tab (+ `insertCSS`).
- Make the content script **idempotent** with a `globalThis.__npBridgeLoaded`
  guard, or re-injection adds a duplicate button each time.
- The honest message for the rare unreachable case is "refresh the page", not
  "reload the extension".

---

## Download system design (the part that was rushed)

The original downloader had a **fixed 60s total timeout**. On a slow but healthy
connection this killed legitimate large clips and retried forever. Rebuilt:

- **Stall timeout, not total timeout.** Abort only when no bytes arrive for
  ~25s (`armStall()` re-arms on every chunk). Plus a 10-minute absolute ceiling
  so a wedged socket can't hang forever.
- **Completeness check.** Compare bytes received vs `content-length`; a short
  read (dropped connection) is thrown as an error to **retry**, never uploaded as
  a truncated/broken GIF.
- **Retry policy.** Transient/network/stall/partial → retry with backoff. Hard
  `4xx/5xx` → fail once (a deleted clip will never succeed).
- Stream via `res.body.getReader()` and report progress `received/total`.
- Distinguish error origins for the user: network → "خطای شبکه — اتصال اینترنت
  را بررسی کن" vs Telegram → mapped error codes.

---

## One-click / extraction

- A tweet can expose the **same clip at several resolutions and from several
  sources** (page DOM, syndication API, fxtwitter). De-dup by the **real video
  id** (`/(?:amplify_video|tweet_video|ext_tw_video)\/(\d+)/`), NOT by URL or
  resolution — otherwise one click queues 2–3 copies.
- Keep the best copy among duplicates: prefer `gif`, then DOM > syndication >
  fxtwitter, then the higher resolution.
- Also de-dup **at enqueue time** against the live queue (excluding `error`
  items so a failed clip stays retryable). Prevents repeat-click duplicates.
- Send a multi-clip tweet as **one** `BRIDGE_GIFS` message (atomic, one
  round-trip) instead of N × `BRIDGE_GIF`.

---

## Telegram / MTProto (the reason a GIF is a GIF)

- **The thing that makes an upload a GIF is `DocumentAttributeAnimated`.**
  Attribute set: `DocumentAttributeVideo` + `DocumentAttributeFilename` +
  `DocumentAttributeAnimated`, mime `video/mp4`.
- **Do NOT set `nosoundVideo`** on `inputMediaUploadedDocument`: per the official
  schema, when set the `documentAttributeAnimated` attribute is *not* applied
  even to silent videos → `messages.saveGif` fails with `GIF_ID_INVALID`.
- Flow that works: upload bytes → build the animated `InputMedia` →
  `client.sendFile('me', {file: media, forceDocument:false})` →
  `utils.getInputDocument(message.media.document)` →
  `Api.messages.SaveGif({id, unsave:false})` → delete the temp "me" message.
- **Never hand-roll `messages.SendMedia`** with raw request bytes — it caused
  *"Missing MTProto Entity … ID 0"* deserialization errors. Use the library's
  `sendFile`.
- Strip the audio track losslessly by renaming the audio `trak` box to `free`
  (byte length preserved so chunk offsets stay valid) — same effect as Telegram's
  own "remove sound" toggle. No ffmpeg needed.
- MTProto can't be exercised from a sandbox (WebSocket endpoints 403); test the
  upload path structurally and rely on the user's real account for the live run.

---

## Testing strategy

- Pure logic lives in DOM-free, chrome-free modules (`queue-runner.js`,
  `mp4.js`, `x-extract.js`) so it's unit-testable in Node with fakes for
  `telegram` / `fetch` / `storage`.
- Structural tests read `src/lib/telegram.js` and assert the GIF recipe markers
  (`DocumentAttributeAnimated` present, `nosoundVideo` absent, `sendFile('me'`,
  no manual `SendMessage`).
- **Real-browser tests** (`e2e-verify`, `reinject-verify`) load `dist/` in
  Chrome-for-Testing via Playwright: assert panel has no console errors, offscreen
  answers `STATE`, one click queues exactly one clip, second click dedupes,
  survives panel close, and re-injection is idempotent.
- Chrome stable blocks `--load-extension`; use the Playwright Chromium build at
  `~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`.
- Suite: `node build.mjs` then run `scripts/*-test.mjs` (queue-tidy, mp4,
  mp4-real, gif-flow, sw, x-extract, bugfix, dom-check, persistence,
  storage-proxy, dedupe, download) + `smoke`.

---

## A blocking `alert()` in a bundled library can freeze an extension worker

- A real bug: GramJS's `TypeNotFoundError` constructor calls
  `alert("Missing MTProto Entity: ...")`. In the offscreen document `alert` is a
  real, **synchronous, blocking** modal — it froze the whole worker until the
  user dismissed it, and Chrome kept re-showing it. Symptom: downloads hang and
  a message "from the extension" that won't close.
- Fix: stub `alert`/`prompt` (and `confirm` in headless contexts) at the very top
  of the offscreen entry, before any other import is evaluated. See `src/lib/quiet.js`.
- General rule: **a modal dialog must never come out of a headless extension
  page.** Silence them and let the underlying error throw into the app's own
  error path.
- Also bound the MTProto connect (`isAuthorized`) with a timeout — an unbounded
  `await` on a stalled socket is indistinguishable from a freeze.

## Hygiene

- `dist/`, `node_modules/`, the zip are gitignored; only `src/` is source.
- Before publishing: `git grep` for `api_hash`, phone numbers, tokens — the
  Telegram creds must only ever be in `chrome.storage.local` on the device.
- Build without Node polyfills for anything that runs as a **service worker**
  (node-stdlib-browser shims crash MV3 on boot); only bundles that include GramJS
  (panel, offscreen) use the polyfills.