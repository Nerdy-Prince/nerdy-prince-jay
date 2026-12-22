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
// POSITIONING: each video gets a host welded to the video's box as an
// `position:absolute` child of the video's nearest positioned ancestor — i.e.
// *inside the page content*. Both the video and the control are therefore part
// of the same scroll flow, so the browser scrolls them together natively with no
// per-frame JS: it cannot lag behind the picture on a fast scroll the way a
// `position:fixed` overlay did. Geometry is recomputed only when the layout can
// change (resize, mutation, fullscreen), expressed relative to the anchor so it
// is scroll-invariant. The control also fades out unless the video is basically
// filling the view (≥85% coverage), so it never lingers over a half-scrolled
// video. Rendering happens inside an OPEN SHADOW ROOT, so X's stylesheet can
// never restyle our button (and we never leak styles onto X).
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

// The outer <article> that owns a nested quoted tweet. X renders a quoted tweet
// as an <article> inside the outer one, so an article that contains another
// <article> is a quote wrapper — not a tweet that owns media.
function outermostArticleOf(article) {
  let cur = article;
  let p = cur.parentElement?.closest?.('article');
  while (p) {
    cur = p;
    p = cur.parentElement?.closest?.('article');
  }
  return cur;
}

// The tweet id a status link points at, or null.
function statusIdFromHref(href) {
  try {
    const u = new URL(href, location.origin);
    const m = (u.pathname + u.search).match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  } catch {
    const m = String(href || '').match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }
}

// Links that belong to THIS article (not to a nested quoted article).
function ownLinks(article) {
  return [...article.querySelectorAll('a[href*="/status/"]')].filter(
    (a) => a.closest('article') === article,
  );
}

// The tweetUrl of an article's OWN tweet.
function tweetUrlOf(article) {
  if (!article) return null;
  const links = ownLinks(article);
  const link = links.find((a) => a.querySelector('time')) || links[0];
  if (!link) return null;
  const id = statusIdFromHref(link.href);
  return id ? `https://x.com/i/status/${id}` : null;
}

// The tweet whose id the button should submit:
//  - If this article owns its own <video> / thumb -> its own tweet id.
//  - Otherwise (a pure quote tweet, outer article owns no media) -> the NESTED
//    quoted tweet's id, because extraction for a media-less outer tweet (or on
//    a quoted tweet) returns the quoted tweet's media.
//  - Nested quote article with no own link -> fall back to the first status
//    link inside it.
function targetTweetUrlOf(article) {
  if (!article) return null;
  const self = tweetUrlOf(article);
  const ownsMedia = ownVideosOf(article).length > 0 || hasAnimatedThumb(article);
  if (ownsMedia) return self || tweetUrlOfNested(article);
  // Outer article with a nested quoted article?
  // Exclude `article` itself: for a nested quoted article, `a.closest('article')`
  // is `a`, not the outer element, so filtering by closest(article) === article
  // would wrongly drop every nested article.
  const nested = [...article.querySelectorAll('article')].filter((a) => a !== article);
  const quotedWithMedia = nested.find((a) => ownVideosOf(a).length > 0 || hasAnimatedThumb(a));
  if (quotedWithMedia) {
    return tweetUrlOf(quotedWithMedia) || tweetUrlOfNested(quotedWithMedia) || self;
  }
  // Pure quote with the player rendered outside the inner <article> (nested
  // exists but no nested node holds the media): still target the quoted id.
  if (nested.length) {
    const q = nested[0];
    return tweetUrlOf(q) || tweetUrlOfNested(q) || self;
  }
  // A nested quoted article itself: its own link may be missing on some DOMs.
  return self || tweetUrlOfNested(article);
}

// Fallback for a nested quoted article whose own status link isn't inside it:
// the outer article's first own link is the outer id, which is wrong; look for
// any link that lives inside a deeper-quoted block.
function tweetUrlOfNested(article) {
  const anyLink = article.querySelector('a[href*="/status/"]');
  const id = anyLink && statusIdFromHref(anyLink.href);
  return id ? `https://x.com/i/status/${id}` : null;
}

function hasAnimatedThumb(article) {
  // Only the article's OWN animated thumbnail counts — a thumbnail inside a
  // quoted (nested) tweet belongs to that tweet, not this one.
  return [...article.querySelectorAll(
    'img[src*="tweet_video_thumb"], img[src*="amplify_video_thumb"]',
  )].some((img) => img.closest('article') === article);
}

// The nearest <article> that actually OWNS an element. For a <video> inside a
// quoted tweet this is the quoted tweet, so the media is attributed correctly.
function owningArticleOf(el) {
  return el.closest('article');
}

// Only the videos this article OWNS (not ones rendered inside a quoted tweet).
function ownVideosOf(article) {
  return [...article.querySelectorAll('video')].filter((v) => v.closest('article') === article);
}

function domCandidatesOf(article) {
  const out = [];
  const seenUrls = new Set();
  article.querySelectorAll('video').forEach((v) => {
    if (v.closest('article') !== article) return; // belongs to a quoted tweet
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

// Harvest DOM candidates for `article` and, if it has none, for any nested
// quoted article (a pure quote tweet renders the media inside the nested one).
function domCandidatesDeep(article) {
  const own = domCandidatesOf(article);
  if (own.length) return own;
  for (const nested of article.querySelectorAll('article')) {
    const c = domCandidatesOf(nested);
    if (c.length) return c;
  }
  return [];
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
// The video must cover at least this fraction of what could be on screen to earn
// the control: ≥85% of the video when it is smaller than the window, or ≥85% of
// the window when the video is bigger than it. Below this the control fades out —
// one lingering over a half-scrolled-away video looked cheap.
const MIN_COVERAGE = 0.85;
const THRESHOLDS = Array.from({ length: 21 }, (_, i) => i / 20);

const overlays = new Map(); // <video> -> { host, root, wrap, btn, eye, txt, article }

// The nearest ancestor that can serve as the containing block for an absolutely
// positioned child, plus whether we had to fall back to the document root (in
// which case the containing block is the initial containing block and offsets
// are simply document coordinates). Keeping the host inside this ancestor's flow
// means the browser scrolls the video and our control together natively — no
// per-frame JS, so it can never lag behind the picture on a fast scroll.
function findAnchor(video) {
  let el = video.parentElement;
  while (el && el !== document.documentElement) {
    try {
      if (getComputedStyle(el).position !== 'static') return { el, root: false };
    } catch {
      /* ignore */
    }
    el = el.parentElement;
  }
  return { el: document.body || document.documentElement, root: true };
}

function makeOverlay(video, article) {
  const found = findAnchor(video);
  const baseAnchor = found.el;
  const baseRoot = found.root;

  const host = document.createElement('div');
  host.setAttribute(HOST_ATTR, '');
  // An absolutely-positioned frame welded to the video's box *inside the page
  // content*; `all:initial` shields it from every page rule. measure() sets its
  // box from the video's rectangle relative to the anchor (scroll-invariant).
  host.style.cssText =
    'all:initial;position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483001;';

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
    baseAnchor,
    baseRoot,
    anchor: baseAnchor,
    host,
    root,
    wrap,
    btn,
    eye,
    txt: btn.querySelector('.txt'),
    ico: btn.querySelector('.ico'),
    resets: 0,
    io: null,
    ro: null,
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

  // Insert the host into the same content flow as the video.
  const parent =
    document.fullscreenElement && document.fullscreenElement.contains(video)
      ? document.fullscreenElement
      : baseAnchor;
  parent.appendChild(host);

  // IO is only a *trigger*; measure() computes the real coverage (IO's own ratio
  // is relative to the video, which is wrong for a video larger than the window).
  try {
    entry.io = new IntersectionObserver(() => measure(entry), { threshold: THRESHOLDS });
    entry.io.observe(video);
  } catch {
    /* older engine — the safety interval keeps it correct */
  }
  try {
    if (typeof ResizeObserver === 'function') {
      entry.ro = new ResizeObserver(() => measure(entry));
      entry.ro.observe(video);
      if (baseAnchor && baseAnchor.nodeType === 1) entry.ro.observe(baseAnchor);
    }
  } catch {
    /* ignore */
  }

  measure(entry);
  return entry;
}

function paintHidden(entry) {
  entry.wrap.setAttribute('data-hidden', hidden ? '1' : '0');
  entry.eye.innerHTML = hidden ? EYE_ON : EYE_OFF;
  entry.eye.title = hidden ? 'نمایش دکمهٔ افزودن' : 'پنهان کردن دکمه';
  entry.eye.setAttribute('aria-label', entry.eye.title);
  entry.eye.setAttribute('aria-pressed', hidden ? 'true' : 'false');
}

/** Move the host under whichever element is actually being painted. */
function ensureAnchor(entry) {
  const v = entry.video;
  const want =
    document.fullscreenElement && document.fullscreenElement.contains(v)
      ? document.fullscreenElement
      : (entry.anchor && entry.anchor.isConnected ? entry.anchor : entry.baseAnchor);
  if (!want || !want.isConnected) return;
  // Re-attach when the host was torn out (a React re-render that keeps the
  // <video> but drops our node) or when fullscreen re-homed us.
  if (entry.anchor !== want || !entry.host.isConnected) {
    entry.anchor = want;
    want.appendChild(entry.host);
  }
}

/**
 * Recompute the host's box and whether the control deserves to be on screen.
 * Geometry is relative to the anchor (not the viewport), so it stays valid
 * through scrolling and only needs updating when the layout genuinely changes.
 */
function measure(entry) {
  const v = entry.video;
  if (!v.isConnected) {
    destroy(entry);
    return;
  }
  ensureAnchor(entry);
  const anchor = entry.anchor;

  // A <video> can report 0×0 before its first frame (or if X gives it no size).
  // Fall back to the nearest ancestor that has a box so we never place a 0-size
  // host (which would make the control unclickable).
  let vr = v.getBoundingClientRect();
  if (vr.width < 1 || vr.height < 1) {
    let p = v.parentElement;
    while (p && p !== document.body && p.getBoundingClientRect().width < 1) p = p.parentElement;
    if (p) vr = p.getBoundingClientRect();
  }

  let visibleStyle = true;
  try {
    visibleStyle = getComputedStyle(v).visibility !== 'hidden';
  } catch {
    /* ignore */
  }
  const big = vr.width >= MIN_W && vr.height >= MIN_H && visibleStyle;
  const show = big && !document.hidden && coverageOf(vr) >= MIN_COVERAGE;

  if (anchor && anchor.isConnected) {
    let left, top;
    if (entry.baseRoot && anchor === entry.baseAnchor) {
      // Containing block is the initial containing block: offsets are document
      // coordinates (scroll + viewport), independent of the body's margin.
      left = Math.round(vr.left + (window.scrollX || 0));
      top = Math.round(vr.top + (window.scrollY || 0));
    } else {
      const ar = anchor.getBoundingClientRect();
      left = Math.round(vr.left - ar.left + anchor.scrollLeft - anchor.clientLeft);
      top = Math.round(vr.top - ar.top + anchor.scrollTop - anchor.clientTop);
    }
    const w = Math.round(vr.width);
    const h = Math.round(vr.height);
    const s = entry.host.style;
    if (entry._l !== left) s.left = left + 'px';
    if (entry._t !== top) s.top = top + 'px';
    if (entry._w !== w) s.width = w + 'px';
    if (entry._h !== h) s.height = h + 'px';
    entry._l = left;
    entry._t = top;
    entry._w = w;
    entry._h = h;
  }

  const want = show ? '1' : '0';
  if (entry.wrap.getAttribute('data-visible') !== want) entry.wrap.setAttribute('data-visible', want);
}

/** How much of what could be on screen is actually covered by the video. */
function coverageOf(vr) {
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  if (vw <= 0 || vh <= 0 || vr.width <= 0 || vr.height <= 0) return 0;
  const w = Math.max(0, Math.min(vr.right, vw) - Math.max(vr.left, 0));
  const h = Math.max(0, Math.min(vr.bottom, vh) - Math.max(vr.top, 0));
  const denom = Math.min(vr.width * vr.height, vw * vh);
  return denom > 0 ? (w * h) / denom : 0;
}

function measureAll() {
  for (const entry of [...overlays.values()]) measure(entry);
}

function destroy(entry) {
  clearTimeout(entry.resets);
  try {
    entry.io?.disconnect();
    entry.ro?.disconnect();
  } catch {
    /* ignore */
  }
  entry.host.remove();
  overlays.delete(entry.video);
}

// NOTE: no `scroll` listener repositions anything — anchoring inside the content
// means scrolling needs no JS at all. We only re-measure on layout/visibility
// changes, plus a slow safety net for exotic scrollers.
document.addEventListener('fullscreenchange', measureAll, true);
window.addEventListener('resize', measureAll, { passive: true });
window.addEventListener('load', measureAll);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { measureAll(); scheduleScan(); } });
["play", "playing", "loadedmetadata", "resize"].forEach((evt) =>
  document.addEventListener(evt, (e) => {
    const t = e.target;
    if (t && t.tagName === 'VIDEO' && overlays.has(t)) measure(overlays.get(t));
    measureAll();
  }, true));
setInterval(() => { if (!document.hidden) measureAll(); }, 250);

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
  const tweetUrl = article ? targetTweetUrlOf(article) : null;
  if (!tweetUrl) {
    setState(entry, 'err', 'توییت پیدا نشد');
    return;
  }
  const tweetId = (tweetUrl.match(/status\/(\d+)/) || [])[1];

  setState(entry, 'busy', 'در حال خواندن…');
  // Harvest DOM candidates from the article that actually owns this video, AND
  // from nested quoted articles (a pure quote renders the video inside them).
  const domCandidates = article ? domCandidatesDeep(article) : [];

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

  const tweetUrl = targetTweetUrlOf(article);
  if (!tweetUrl) { state('err', 'توییت پیدا نشد'); return; }
  const tweetId = (tweetUrl.match(/status\/(\d+)/) || [])[1];

  state('busy', 'در حال خواندن…');
  let media;
  const domCandidates = domCandidatesDeep(article);
  try {
    media = await sendMsgRetry({
      type: 'EXTRACT_TWEET',
      tweetUrl,
      domCandidates,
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
  // Build the overlay for every video THIS article owns, bound to the article
  // that actually contains the video (so a quoted tweet's video gets a button
  // attributed to the quoted tweet — not to the outer one, which owns no media).
  ownVideosOf(article).forEach((video) => {
    if (!overlays.has(video) && overlays.size < MAX_VIDEOS) makeOverlay(video, article);
  });
  // Inline fallback only when there is no owned video and this article has its
  // own animated thumbnail.
  if (!ownVideosOf(article).length && hasAnimatedThumb(article)) ensureInlineFallback(article);
  // Pure quote tweet: the outer article renders the quoted video inside a
  // nested <article>. If the nested article owns no video/thumb directly (X
  // sometimes puts the player outside the inner article), attach an inline
  // fallback here that targets the quoted tweet.
  const nested = [...article.querySelectorAll('article')].filter((a) => a !== article);
  if (
    nested.length &&
    !ownVideosOf(article).length &&
    !hasAnimatedThumb(article) &&
    !nested.some((a) => ownVideosOf(a).length > 0 || hasAnimatedThumb(a))
  ) {
    // Any <video> inside the article (even one whose closest() is unclear).
    const anyVideo = article.querySelector('video');
    const anyThumb = article.querySelector('img[src*="tweet_video_thumb"], img[src*="amplify_video_thumb"]');
    if (anyVideo || anyThumb) ensureQuoteFallback(article, nested);
  }
}

// Pure quote-tweet fallback: the outer article has a nested quoted <article>,
// but the video/thumb sits outside the inner article (or the inner article was
// reconciled). Attach a chip that targets the quoted tweet id, not the outer.
function ensureQuoteFallback(article, nested) {
  if (inlineFor.has(article) && article.contains(inlineFor.get(article))) return;
  const anchor =
    article.querySelector('[data-testid="videoPlayer"]') ||
    article.querySelector('[data-testid="videoComponent"]') ||
    article.querySelector('img[src*="tweet_video_thumb"]')?.closest('div') ||
    article.querySelector('img[src*="amplify_video_thumb"]')?.closest('div');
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
measureAll();

// Re-scan when the page becomes visible again (SPA navigations, tab switches).
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleScan(); });

// The side panel can ask us to harvest video URLs for a specific tweet.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'HARVEST_DOM') {
    const wantId = (String(msg.tweetUrl || '').match(/status\/(\d+)/) || [])[1];
    const out = [];
    const seenUrls = new Set();
    document.querySelectorAll('article').forEach((article) => {
      // Match either the article's own id OR the quoted-tweet target (for an
      // outer article that purely quotes the requested tweet).
      const candidates = [tweetUrlOf(article), targetTweetUrlOf(article)];
      let matched = false;
      if (wantId) {
        matched = candidates.some((u) => u && (u.match(/status\/(\d+)/) || [])[1] === wantId);
      } else {
        matched = candidates.some(Boolean);
      }
      if (!matched) return;
      const nested = wantId
        ? [...article.querySelectorAll('article')].find(
            (a) => (tweetUrlOf(a)?.match(/status\/(\d+)/) || [])[1] === wantId,
          )
        : null;
      const srcArticle = nested || article;
      domCandidatesDeep(srcArticle).forEach((c) => {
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