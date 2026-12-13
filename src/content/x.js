// Content script for x.com / twitter.com.
//
// - Puts a tiny, minimal "add to Telegram" control ON the video itself (its
//   top-left corner), not in a full-width row under the tweet.
// - It can be made to disappear: one tap on the little eye folds it into a faint
//   dot, and that choice is remembered for every tab (chrome.storage.local).
// - Harvests real video.twimg.com URLs straight from the DOM (most reliable).
// - Resilient messaging with timeout + lastError handling.
// - The control is re-usable and never becomes a dead end.
//
// LOOK: deliberately ORANGE (the Nerdy Prince brand) and pinned to the video's
// TOP-LEFT corner, so it can never be mistaken for Magpie's dark-glass buttons
// which sit at the video's bottom corners. Different colour, different corner,
// different shape (a pill that folds into a dot).
//
// POSITIONING: each video gets a zero-size, `position:fixed` host welded to the
// video's `getBoundingClientRect()` and refreshed on requestAnimationFrame — so
// it rides the picture through scroll, re-render, resize and fullscreen instead
// of drifting away. Rendering happens inside an OPEN SHADOW ROOT, so X's
// stylesheet can never restyle our button (and we never leak styles onto X).
//
// NOTE on reloads: when the extension is reloaded, the copy of THIS script still
// running in an already-open X tab is orphaned ("Extension context invalidated")
// and cannot talk to the new extension — no amount of reloading the extension
// fixes that. Only refreshing the X tab injects the fresh script. So when we see
// that error we say exactly that.

const BTN_CLASS = 'np-bridge-btn';
const HOLDER_CLASS = 'np-bridge-holder';
const HOST_ATTR = 'data-np-bridge-host';
const HIDE_KEY = 'npBridgeOverlayHidden';

// Guard against double injection (the service worker re-injects into open tabs
// after a reload). Without this, each re-inject would add a second button.
if (globalThis.__npBridgeLoaded) {
  // already running in this tab's isolated world — do nothing.
} else {
  globalThis.__npBridgeLoaded = true;
  startBridge();
}

function startBridge() {

/* ------------------------------ messaging ------------------------------ */
function sendMsg(message, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('TIMEOUT'));
    }, timeoutMs);
    try {
      chrome.runtime.sendMessage(message, (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'runtime error'));
        else resolve(resp);
      });
    } catch (e) {
      // chrome.runtime.sendMessage throws synchronously once the context dies.
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(e);
      }
    }
  });
}

const CONTEXT_DEAD = /context invalidated|Extension context|message port closed|Receiving end does not exist/i;

async function sendMsgRetry(message, tries = 2, timeoutMs = 30000) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await sendMsg(message, timeoutMs);
    } catch (e) {
      lastErr = e;
      // A dead context will never recover by retrying — surface it immediately.
      if (CONTEXT_DEAD.test(String(e?.message || e))) throw e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastErr;
}

/* ------------------------------ discovery ------------------------------ */
function tweetUrlOf(article) {
  // Prefer the tweet's OWN permalink (the timestamp inside its header). On a
  // quote/reply tweet, the first `a[href*="/status/"]` in the article is often
  // the QUOTED tweet's link, which would attribute the outer media to the wrong
  // tweet. `[data-testid="User-Name"]` time link is the outer tweet's own.
  const own =
    article.querySelector('a[href*="/status/"] time')?.closest('a[href*="/status/"]') ||
    article.querySelector('[data-testid="User-Name"] a[href*="/status/"]');
  const link = own || article.querySelector('a[href*="/status/"]');
  if (!link) return null;
  try {
    const u = new URL(link.href, location.origin);
    const m = u.pathname.match(/^\/[^/]+\/status\/(\d+)/);
    return m ? u.origin + '/i/status/' + m[1] : null;
  } catch {
    return null;
  }
}

function hasAnimatedThumb(article) {
  return !!article.querySelector(
    'img[src*="tweet_video_thumb"], img[src*="amplify_video_thumb"]',
  );
}

function domCandidatesOf(article) {
  const out = [];
  const seenUrls = new Set();
  article.querySelectorAll('video').forEach((v) => {
    const cands = new Set();
    const add = (u) => {
      if (u && !u.startsWith('blob:') && !u.startsWith('data:')) cands.add(u);
    };
    add(v.getAttribute('src'));
    add(v.src);
    add(v.currentSrc);
    v.querySelectorAll('source').forEach((s) => add(s.getAttribute('src')));
    for (const u of cands) {
      if (!/video\.twimg\.com/.test(u) || seenUrls.has(u)) continue;
      seenUrls.add(u);
      out.push({
        url: u,
        type: /tweet_video/.test(u) ? 'gif' : 'video',
        width: v.videoWidth || null,
        height: v.videoHeight || null,
        poster: v.poster || v.getAttribute('poster') || null,
      });
    }
  });
  return out;
}

/* --------------------------------- icons -------------------------------- */
const PLANE_ICON =
  '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M21.9 4.6 18.6 19c-.2 1.1-.9 1.4-1.9.9l-5.1-3.8-2.5 2.4c-.3.3-.5.5-1 .5l.3-5.1L18 3.9c.4-.3-.1-.5-.6-.2L6.7 11l-5-1.6c-1.1-.3-1.1-1 .2-1.5L20.4 1c.9-.3 1.7.2 1.5 3.6z"/></svg>';
const EYE_OFF =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.9 4.24A9.1 9.1 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19M6.6 6.6A18.5 18.5 0 0 0 2 12s3 8 10 8a9.1 9.1 0 0 0 4.4-1.1"/><path d="M2 2l20 20"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/></svg>';
const EYE_ON =
  '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-8 10-8 10 8 10 8-3 8-10 8-10-8-10-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5 9.5 18 20 6.5"/></svg>';
const X_ICON =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

/* -------------------------------- styles -------------------------------- */
// Everything below lives inside the shadow root, so X cannot touch it.
const SHADOW_CSS = `
  :host { all: initial; }
  .wrap {
    position: absolute; inset: 0;
    pointer-events: none;
    font: 600 11.5px/1 'Vazirmatn', system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .cluster {
    position: absolute; top: 8px; left: 8px;
    display: flex; align-items: center; gap: 6px;
    direction: rtl;
    transition: opacity .2s ease;
  }
  .wrap[data-visible="0"] .cluster { opacity: 0; pointer-events: none; }

  /* The main chip: a compact orange pill that shows only the paper-plane until
     it is hovered or reporting a result. */
  .np-bridge-btn {
    -webkit-appearance: none; appearance: none;
    display: inline-flex; align-items: center; gap: 0;
    height: 27px; min-width: 27px; padding: 0 7px;
    border: 1px solid rgba(255, 176, 92, .55);
    border-radius: 999px;
    background: linear-gradient(135deg, #ff8a3d, #ffb254);
    color: #2b1400;
    box-shadow: 0 3px 10px -4px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.35);
    cursor: pointer; outline: none;
    pointer-events: auto;
    transition: transform .12s ease, filter .16s ease, box-shadow .16s ease;
    white-space: nowrap;
  }
  .np-bridge-btn:hover { filter: brightness(1.06); transform: translateY(-1px); }
  .np-bridge-btn:active { transform: scale(.95); }
  .np-bridge-btn:focus-visible { box-shadow: 0 0 0 2px rgba(255,255,255,.85), 0 0 0 4px #ff8a3d; }
  .np-bridge-btn .ico { display: inline-grid; place-items: center; width: 13px; height: 13px; }
  .np-bridge-btn .txt {
    max-width: 0; overflow: hidden; opacity: 0;
    font-size: 11px; font-weight: 700;
    transition: max-width .22s ease, opacity .16s ease, margin .22s ease;
    unicode-bidi: plaintext;
  }
  .cluster:hover .np-bridge-btn .txt,
  .np-bridge-btn[data-open="1"] .txt { max-width: 170px; opacity: 1; margin-right: 5px; }

  .np-bridge-btn[data-state="busy"] { cursor: progress; }
  .np-bridge-btn[data-state="busy"] .ico { animation: np-spin .8s linear infinite; }
  .np-bridge-btn[data-state="done"] {
    background: linear-gradient(135deg, #34d399, #6ee7b7);
    border-color: rgba(110, 231, 183, .7); color: #04281c;
  }
  .np-bridge-btn[data-state="err"] {
    background: linear-gradient(135deg, #fb7185, #fda4af);
    border-color: rgba(253, 164, 175, .8); color: #3a0410;
  }
  .np-bridge-btn[data-state="done"] .ico,
  .np-bridge-btn[data-state="err"] .ico { animation: none; }
  @keyframes np-spin { to { transform: rotate(360deg); } }

  /* The eye: how the whole control disappears. Tiny and faint until wanted. */
  .np-eye {
    -webkit-appearance: none; appearance: none;
    display: inline-grid; place-items: center;
    width: 22px; height: 22px; padding: 0;
    border-radius: 999px;
    border: 1px solid rgba(255,255,255,.22);
    background: rgba(14,12,18,.55);
    color: #ffe6cf;
    cursor: pointer; outline: none;
    pointer-events: auto;
    opacity: .55;
    backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
    transition: opacity .18s ease, transform .12s ease, background .18s ease;
  }
  .np-eye:hover { opacity: 1; background: rgba(28,24,34,.8); }
  .np-eye:active { transform: scale(.9); }
  .np-eye:focus-visible { box-shadow: 0 0 0 2px #ff8a3d; }

  /* Folded away: the pill is gone and only a small, faint dot remains — the
     user's "make it disappear" state, remembered across tabs. */
  .wrap[data-hidden="1"] .np-bridge-btn { display: none; }
  .wrap[data-hidden="1"] .np-eye {
    width: 18px; height: 18px; opacity: .32; background: rgba(14,12,18,.42);
  }
  .wrap[data-hidden="1"] .cluster:hover .np-eye { opacity: .85; }

  @media (prefers-reduced-motion: reduce) {
    .np-bridge-btn, .np-eye, .np-bridge-btn .txt { transition: none; }
    .np-bridge-btn[data-state="busy"] .ico { animation: none; }
  }
`;

/* ------------------------------ hide state ------------------------------ */
// A user who hides the control means it everywhere. Kept per browser.
let hidden = false;
try {
  chrome.storage.local.get(HIDE_KEY, (v) => {
    hidden = !!(v && v[HIDE_KEY]);
    for (const e of overlays.values()) paintHidden(e);
    paintInline();
  });
  // Another tab toggled it → follow along live.
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes[HIDE_KEY]) return;
    hidden = !!changes[HIDE_KEY].newValue;
    for (const e of overlays.values()) paintHidden(e);
    paintInline();
  });
} catch {
  /* extension reloaded — keep the default (shown) */
}

function persistHidden(value) {
  hidden = value;
  for (const e of overlays.values()) paintHidden(e);
  paintInline();
  try {
    chrome.storage.local.set({ [HIDE_KEY]: value });
  } catch {
    /* extension reloaded — the in-memory state still applies for this page */
  }
}

/* ------------------------------- overlay -------------------------------- */
const MIN_W = 150; // a video smaller than this is a thumbnail, not worth a chip
const MIN_H = 96;
const MAX_VIDEOS = 24;

const overlays = new Map(); // <video> -> { host, root, wrap, btn, eye, txt, article }
let rafId = 0;

function makeOverlay(video, article) {
  const host = document.createElement('div');
  host.setAttribute(HOST_ATTR, '');
  // Zero-size, fixed frame pinned to the video's viewport box; `all:initial`
  // shields it from every page rule. place() sets its rect each frame.
  host.style.cssText =
    'all:initial;position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483001;';

  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = SHADOW_CSS;
  root.appendChild(style);

  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  wrap.setAttribute('data-visible', '0');
  wrap.setAttribute('data-hidden', hidden ? '1' : '0');

  const cluster = document.createElement('div');
  cluster.className = 'cluster';

  const btn = document.createElement('button');
  btn.className = BTN_CLASS;
  btn.type = 'button';
  btn.dir = 'rtl';
  btn.lang = 'fa';
  btn.title = 'افزودن به GIFهای تلگرام';
  btn.setAttribute('aria-label', 'افزودن به تلگرام');
  btn.innerHTML =
    `<span class="ico">${PLANE_ICON}</span><span class="txt">به تلگرام</span>`;

  const eye = document.createElement('button');
  eye.className = 'np-eye';
  eye.type = 'button';
  eye.innerHTML = hidden ? EYE_ON : EYE_OFF;
  eye.title = hidden ? 'نمایش دکمهٔ افزودن' : 'پنهان کردن دکمه';
  eye.setAttribute('aria-label', eye.title);
  eye.setAttribute('aria-pressed', hidden ? 'true' : 'false');

  cluster.append(btn, eye);
  wrap.appendChild(cluster);
  root.appendChild(wrap);

  const entry = {
    video,
    article,
    host,
    root,
    wrap,
    btn,
    eye,
    txt: btn.querySelector('.txt'),
    ico: btn.querySelector('.ico'),
    resets: 0,
  };

  // The controls live in their own shadow host, so a press never reaches X's
  // video element; each button's own click handler additionally swallows the
  // event so it can never open the tweet or toggle play/pause underneath.
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!btn.classList.contains('np-busy')) addToTelegram(entry);
  });

  eye.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    persistHidden(!hidden);
  });

  overlays.set(video, entry);

  // Fullscreen renders only the fullscreen element's own subtree, so a fixed
  // host parked on <body> would vanish there. Follow it in/out.
  const parent =
    document.fullscreenElement && document.fullscreenElement.contains(video)
      ? document.fullscreenElement
      : document.body;
  parent.appendChild(host);

  place(entry);
  schedule();
  return entry;
}

function paintHidden(entry) {
  entry.wrap.setAttribute('data-hidden', hidden ? '1' : '0');
  entry.eye.innerHTML = hidden ? EYE_ON : EYE_OFF;
  entry.eye.title = hidden ? 'نمایش دکمهٔ افزودن' : 'پنهان کردن دکمه';
  entry.eye.setAttribute('aria-label', entry.eye.title);
  entry.eye.setAttribute('aria-pressed', hidden ? 'true' : 'false');
}

function place(entry) {
  const v = entry.video;
  if (!v.isConnected) {
    destroy(entry);
    return;
  }
  // Re-home every frame if needed: this recovers BOTH when a React re-render
  // rips our host out while the video survives, AND when the page enters/leaves
  // fullscreen (fullscreen paints only the fullscreen element's own subtree).
  const want =
    document.fullscreenElement && document.fullscreenElement.contains(v)
      ? document.fullscreenElement
      : document.body;
  if (entry.host.parentNode !== want) want.appendChild(entry.host);

  // A <video> can report 0×0 before its first frame (or if X gives it no size).
  // Fall back to the nearest ancestor that DOES have a box so the control is
  // still placed and clickable instead of silently hidden.
  let r = v.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) {
    let p = v.parentElement;
    while (p && p !== document.body && (p.getBoundingClientRect().width < 1 || p.getBoundingClientRect().height < 1)) {
      p = p.parentElement;
    }
    if (p) r = p.getBoundingClientRect();
  }
  const viewportH = window.innerHeight || 0;
  const viewportW = window.innerWidth || 0;
  const visible =
    r.width >= MIN_W &&
    r.height >= MIN_H &&
    r.bottom > 0 &&
    r.top < viewportH &&
    r.right > 0 &&
    r.left < viewportW &&
    getComputedStyle(v).visibility !== 'hidden';

  entry.wrap.setAttribute('data-visible', visible ? '1' : '0');
  if (!visible) return;

  entry.host.style.top = `${Math.round(r.top)}px`;
  entry.host.style.left = `${Math.round(r.left)}px`;
  entry.host.style.width = `${Math.round(r.width)}px`;
  entry.host.style.height = `${Math.round(r.height)}px`;
}

function destroy(entry) {
  clearTimeout(entry.resets);
  entry.host.remove();
  overlays.delete(entry.video);
}

function schedule() {
  if (rafId || document.hidden) return;
  rafId = requestAnimationFrame(tick);
}

function tick() {
  rafId = 0;
  for (const entry of [...overlays.values()]) place(entry);
  if (overlays.size) schedule();
}

// A video can be moved to a new parent or the page can enter fullscreen; re-home
// every host so it is always inside the element that is actually painted.
function rehomeAll() {
  for (const entry of overlays.values()) {
    const want =
      document.fullscreenElement && document.fullscreenElement.contains(entry.video)
        ? document.fullscreenElement
        : document.body;
    if (entry.host.parentNode !== want) want.appendChild(entry.host);
    place(entry);
  }
  schedule();
}

document.addEventListener('fullscreenchange', rehomeAll, true);
window.addEventListener('resize', schedule, { passive: true });
window.addEventListener('scroll', schedule, { passive: true, capture: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });

/* -------------------------------- states -------------------------------- */
function setState(entry, state, text, ico) {
  const { btn, txt, ico: icoEl } = entry;
  btn.setAttribute('data-state', state);
  btn.classList.toggle('np-busy', state === 'busy');
  btn.disabled = state === 'busy';
  icoEl.innerHTML =
    ico || (state === 'done' ? CHECK_ICON : state === 'err' ? X_ICON : PLANE_ICON);
  // Keep the pill open while it has something to say, then fold it back.
  btn.setAttribute('data-open', state === 'busy' ? '0' : '1');
  txt.textContent = text || '';
  clearTimeout(entry.resets);
  if (state === 'done' || state === 'err') {
    entry.resets = setTimeout(() => resetState(entry), state === 'err' ? 6000 : 4000);
  }
}

function resetState(entry) {
  const { btn, txt, ico } = entry;
  btn.removeAttribute('data-state');
  btn.classList.remove('np-busy');
  btn.disabled = false;
  btn.setAttribute('data-open', '0');
  ico.innerHTML = PLANE_ICON;
  txt.textContent = 'به تلگرام';
}

/* -------------------------------- action -------------------------------- */
async function addToTelegram(entry) {
  const { article } = entry;
  const tweetUrl = article ? tweetUrlOf(article) : null;
  if (!tweetUrl) {
    setState(entry, 'err', 'توییت پیدا نشد');
    return;
  }
  const tweetId = (tweetUrl.match(/status\/(\d+)/) || [])[1];

  setState(entry, 'busy', 'در حال خواندن…');
  const domCandidates = article ? domCandidatesOf(article) : [];

  let media;
  try {
    media = await sendMsgRetry({
      type: 'EXTRACT_TWEET',
      tweetUrl,
      domCandidates,
      tweetId,
    });
  } catch (err) {
    handleErr(entry, err);
    return;
  }

  if (!Array.isArray(media) || !media.length) {
    setState(entry, 'err', 'گیفی پیدا نشد');
    return;
  }

  setState(entry, 'busy', 'در حال افزودن…');
  // Send the whole batch in ONE message so the queue add is atomic and we don't
  // pay a round-trip per clip (and can't half-add a multi-clip tweet).
  try {
    const resp = await sendMsgRetry({
      type: 'BRIDGE_GIFS',
      payloads: media.map((m) => ({
        ...m,
        tweetId: m.tweetId || tweetId || null,
        filename: `nerdy-${m.tweetId || tweetId || Date.now()}-${m.type}.mp4`,
      })),
    });
    if (resp && resp.ok === false) {
      setState(entry, 'err', 'افزودن نشد — دوباره بزن');
      return;
    }
    const added = typeof resp?.queued === 'number' ? resp.queued : media.length;
    const skipped = resp?.skipped || 0;
    if (resp && resp.authorized === false) {
      // Enqueued but not signed in: tell the truth instead of a false ✓.
      setState(entry, 'err', 'اول در پنل وارد تلگرام شو');
      return;
    }
    if (added === 0 && skipped > 0) {
      setState(entry, 'done', 'قبلاً در صف بود');
      return;
    }
    if (skipped > 0) {
      setState(entry, 'done', `${added} افزوده · ${skipped} تکراری`);
      return;
    }
    setState(entry, 'done', added > 1 ? `${added} گیف به صف اضافه شد` : 'به صف اضافه شد');
  } catch (err) {
    handleErr(entry, err);
  }
}

function handleErr(entry, err) {
  const msg = String(err?.message || err);
  if (/context invalidated|Extension context/i.test(msg)) {
    // Reloading the extension can't fix an orphaned tab script; only a refresh can.
    setState(entry, 'err', 'صفحه را رفرش کن (Ctrl+R)');
  } else if (/TIMEOUT|message port closed|Receiving end/i.test(msg)) {
    setState(entry, 'err', 'ارتباط برقرار نشد — دوباره بزن');
  } else {
    setState(entry, 'err', 'خطا — دوباره بزن');
  }
}

/* -------------------------- inline fallback chip -------------------------- */
// A GIF is normally a <video> element, which the overlay above covers. If X
// ever renders only the animated thumbnail (no <video> yet), keep a small
// inline chip under the media so the feature is never silently missing.
const inlineFor = new WeakMap(); // article -> holder

function ensureInlineFallback(article) {
  if (overlaysForArticle(article).length) return; // a real overlay already covers it
  if (inlineFor.has(article) && article.contains(inlineFor.get(article))) return;
  const anchor =
    article.querySelector('[data-testid="videoPlayer"]') ||
    article.querySelector('[data-testid="videoComponent"]') ||
    article.querySelector('img[src*="tweet_video_thumb"]')?.closest('div');
  if (!anchor) return;

  const holder = document.createElement('div');
  holder.className = HOLDER_CLASS;
  holder.setAttribute('data-hidden', hidden ? '1' : '0');

  const btn = document.createElement('button');
  btn.className = BTN_CLASS + ' np-inline';
  btn.type = 'button';
  btn.dir = 'rtl';
  btn.lang = 'fa';
  btn.title = 'افزودن به GIFهای تلگرام';
  btn.setAttribute('aria-label', 'افزودن به تلگرام');
  btn.innerHTML = `<span class="np-ico">${PLANE_ICON}</span><span class="np-text">به تلگرام</span>`;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!btn.classList.contains('np-busy')) runInline(article, btn);
  });

  holder.appendChild(btn);
  anchor.parentElement?.insertBefore(holder, anchor.nextSibling);
  inlineFor.set(article, holder);
}

function overlaysForArticle(article) {
  const out = [];
  for (const e of overlays.values()) if (e.article === article) out.push(e);
  return out;
}

async function runInline(article, btn) {
  const txt = btn.querySelector('.np-text');
  const ico = btn.querySelector('.np-ico');
  let doneTimer = 0;
  const state = (s, text) => {
    btn.classList.remove('np-busy', 'np-done', 'np-err');
    if (s) btn.classList.add(`np-${s}`);
    btn.disabled = s === 'busy';
    txt.textContent = text || 'به تلگرام';
    ico.innerHTML = s === 'done' ? CHECK_ICON : s === 'err' ? X_ICON : PLANE_ICON;
    clearTimeout(doneTimer);
    if (s === 'done' || s === 'err') {
      doneTimer = setTimeout(() => state('', 'به تلگرام'), s === 'err' ? 6000 : 4000);
    }
  };

  const tweetUrl = tweetUrlOf(article);
  if (!tweetUrl) { state('err', 'توییت پیدا نشد'); return; }
  const tweetId = (tweetUrl.match(/status\/(\d+)/) || [])[1];

  state('busy', 'در حال خواندن…');
  let media;
  try {
    media = await sendMsgRetry({
      type: 'EXTRACT_TWEET',
      tweetUrl,
      domCandidates: domCandidatesOf(article),
      tweetId,
    });
  } catch (err) {
    state('err', /context invalidated|Extension context/i.test(String(err?.message || err))
      ? 'صفحه را رفرش کن (Ctrl+R)' : 'خطا — دوباره بزن');
    return;
  }
  if (!Array.isArray(media) || !media.length) { state('err', 'گیفی پیدا نشد'); return; }

  state('busy', 'در حال افزودن…');
  try {
    const resp = await sendMsgRetry({
      type: 'BRIDGE_GIFS',
      payloads: media.map((m) => ({
        ...m,
        tweetId: m.tweetId || tweetId || null,
        filename: `nerdy-${m.tweetId || tweetId || Date.now()}-${m.type}.mp4`,
      })),
    });
    if (resp && resp.authorized === false) { state('err', 'اول در پنل وارد تلگرام شو'); return; }
    if (resp && resp.ok === false) { state('err', 'افزودن نشد — دوباره بزن'); return; }
    const added = typeof resp?.queued === 'number' ? resp.queued : media.length;
    state('done', added > 1 ? `${added} گیف به صف اضافه شد` : 'به صف اضافه شد');
  } catch (err) {
    state('err', /context invalidated|Extension context/i.test(String(err?.message || err))
      ? 'صفحه را رفرش کن (Ctrl+R)' : 'خطا — دوباره بزن');
  }
}

// Keep inline chips in step with the hide preference.
function paintInline() {
  document.querySelectorAll(`.${HOLDER_CLASS}`).forEach((h) => {
    h.setAttribute('data-hidden', hidden ? '1' : '0');
  });
}

/* -------------------------------- scan --------------------------------- */
// X is a React SPA: it reconciles the DOM in place, so an <article> element can
// survive a re-render while our injected node is removed. A "seen" set would
// therefore lose the button forever. We instead RE-ASSERT on every sweep: a
// video is done only while its overlay still exists; otherwise we (re)attach.
// Idempotent (never twice) and self-healing.
function ensureArticle(article) {
  const video = article.querySelector('video');
  if (video) {
    if (!overlays.has(video) && overlays.size < MAX_VIDEOS) makeOverlay(video, article);
    return;
  }
  if (hasAnimatedThumb(article)) ensureInlineFallback(article);
}

function scan() {
  if (!document.body) return;
  document.querySelectorAll('article').forEach(ensureArticle);
}

// Debounce: this observer fires on every DOM mutation in a busy timeline, and
// scan() runs a querySelectorAll('article') sweep. Coalescing bursts keeps the
// page responsive without missing renders (the sweep is idempotent).
let scanScheduled = false;
function scheduleScan() {
  if (scanScheduled) return;
  scanScheduled = true;
  setTimeout(() => {
    scanScheduled = false;
    scan();
  }, 180);
}

const obs = new MutationObserver(() => scheduleScan());
obs.observe(document.documentElement, { childList: true, subtree: true });
scan();
schedule();

// Re-scan when the page becomes visible again (SPA navigations, tab switches).
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleScan(); });

// The side panel can ask us to harvest video URLs for a specific tweet.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'HARVEST_DOM') {
    const wantId = (String(msg.tweetUrl || '').match(/status\/(\d+)/) || [])[1];
    const out = [];
    const seenUrls = new Set();
    document.querySelectorAll('article').forEach((article) => {
      const url = tweetUrlOf(article);
      if (!url) return;
      const id = (url.match(/status\/(\d+)/) || [])[1];
      if (wantId && id !== wantId) return;
      domCandidatesOf(article).forEach((c) => {
        if (seenUrls.has(c.url)) return;
        seenUrls.add(c.url);
        out.push(c);
      });
    });
    sendResponse(out);
    return true;
  }
  return false;
});

// A tiny liveness ping so the panel/SW can tell whether the tab script is live.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'NP_PING') {
    sendResponse({ ok: true, overlay: true });
    return false;
  }
  return false;
});

} // end startBridge()