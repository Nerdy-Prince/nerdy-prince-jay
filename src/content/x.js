// Content script for x.com / twitter.com.
//
// - Injects an "add to Telegram" button under every tweet with a video / GIF.
// - Harvests real video.twimg.com URLs straight from the DOM (most reliable).
// - Resilient messaging with timeout + lastError handling.
// - The button is re-usable and never becomes a dead end.
//
// NOTE on reloads: when the extension is reloaded, the copy of THIS script still
// running in an already-open X tab is orphaned ("Extension context invalidated")
// and cannot talk to the new extension — no amount of reloading the extension
// fixes that. Only refreshing the X tab injects the fresh script. So when we see
// that error we say exactly that, and we try to re-inject ourselves if we can.

const BTN_CLASS = 'np-bridge-btn';
const HOLDER_CLASS = 'np-bridge-holder';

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

function mediaAnchorOf(article) {
  return (
    article.querySelector('[data-testid="videoPlayer"]') ||
    article.querySelector('[data-testid="videoComponent"]') ||
    article.querySelector('video')?.closest('div') ||
    article.querySelector('img[src*="tweet_video_thumb"]')?.closest('div') ||
    null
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

/* ------------------------------- button -------------------------------- */
function makeButton() {
  const btn = document.createElement('button');
  btn.className = BTN_CLASS;
  btn.type = 'button';
  btn.dir = 'rtl';
  btn.lang = 'fa';
  btn.setAttribute('aria-label', 'افزودن به تلگرام');
  btn.innerHTML = `
    <span class="np-ico">
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
        <path fill="currentColor" d="M21.9 4.6 18.6 19c-.2 1.1-.9 1.4-1.9.9l-5.1-3.8-2.5 2.4c-.3.3-.5.5-1 .5l.3-5.1L18 3.9c.4-.3-.1-.5-.6-.2L6.7 11l-5-1.6c-1.1-.3-1.1-1 .2-1.5L20.4 1c.9-.3 1.7.2 1.5 3.6z"/>
      </svg>
    </span>
    <span class="np-text">افزودن به تلگرام</span>`;
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!btn.classList.contains('np-busy')) addToTelegram(btn);
  });
  return btn;
}

function resetButton(btn) {
  btn.classList.remove('np-busy', 'np-done', 'np-err');
  btn.disabled = false;
  btn.querySelector('.np-text').textContent = 'افزودن به تلگرام';
}

function setBusy(btn, text) {
  btn.classList.remove('np-done', 'np-err');
  btn.classList.add('np-busy');
  btn.disabled = true;
  btn.querySelector('.np-text').textContent = text;
}

function setDone(btn, text) {
  btn.classList.remove('np-busy', 'np-err');
  btn.classList.add('np-done');
  btn.disabled = false;
  btn.querySelector('.np-text').textContent = text;
  setTimeout(() => resetButton(btn), 4000);
}

function setError(btn, text) {
  btn.classList.remove('np-busy', 'np-done');
  btn.classList.add('np-err');
  btn.disabled = false; // always actionable again
  btn.querySelector('.np-text').textContent = text;
  setTimeout(() => {
    // Don't leave a scary error forever; let it breathe back to normal.
    if (btn.classList.contains('np-err')) resetButton(btn);
  }, 6000);
}

async function addToTelegram(btn) {
  const article = btn.closest('article');
  const tweetUrl = article ? tweetUrlOf(article) : null;
  if (!tweetUrl) {
    setError(btn, 'توییت پیدا نشد');
    return;
  }
  const tweetId = (tweetUrl.match(/status\/(\d+)/) || [])[1];

  setBusy(btn, 'در حال خواندن…');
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
    handleErr(btn, err);
    return;
  }

  if (!Array.isArray(media) || !media.length) {
    setError(btn, 'گیفی پیدا نشد');
    return;
  }

  setBusy(btn, 'در حال افزودن…');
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
      setError(btn, 'افزودن نشد — دوباره بزن');
      return;
    }
    const added = typeof resp?.queued === 'number' ? resp.queued : media.length;
    const skipped = resp?.skipped || 0;
    if (resp && resp.authorized === false) {
      // Enqueued but not signed in: tell the truth instead of a false ✓.
      setError(btn, 'اول در پنل وارد تلگرام شو');
      return;
    }
    if (added === 0 && skipped > 0) {
      setDone(btn, 'قبلاً در صف بود ✓');
      return;
    }
    if (skipped > 0) {
      setDone(btn, `${added} افزوده · ${skipped} تکراری ✓`);
      return;
    }
    setDone(btn, added > 1 ? `${added} گیف به صف اضافه شد ✓` : 'به صف اضافه شد ✓');
  } catch (err) {
    handleErr(btn, err);
  }
}

function handleErr(btn, err) {
  const msg = String(err?.message || err);
  if (/context invalidated|Extension context/i.test(msg)) {
    // Reloading the extension can't fix an orphaned tab script; only a refresh can.
    setError(btn, 'صفحه را رفرش کن (Ctrl+R)');
  } else if (/TIMEOUT|message port closed|Receiving end/i.test(msg)) {
    setError(btn, 'ارتباط برقرار نشد — دوباره بزن');
  } else {
    setError(btn, 'خطا — دوباره بزن');
  }
}

/* -------------------------------- scan --------------------------------- */
// X is a React SPA: it reconciles the DOM in place, so an <article> element can
// survive a re-render while the button we injected into it is removed. A
// WeakSet of "seen" articles therefore lost the button permanently on the next
// re-render (the element object is unchanged, so it is skipped forever). We
// instead RE-ASSERT: an article is done only while its holder is still in the
// DOM; if the holder is gone, we re-inject. This is idempotent (never two
// buttons) and self-healing.
function ensureButton(article) {
  const hasMedia =
    article.querySelector('video, [data-testid="videoPlayer"], [data-testid="videoComponent"]') ||
    hasAnimatedThumb(article);
  if (!hasMedia) return;
  // Already injected and still attached → nothing to do.
  if (article.querySelector(`.${HOLDER_CLASS}`)) return;
  // Clean up an orphaned holder that somehow stayed without the button.
  article.querySelectorAll(`.${HOLDER_CLASS}`).forEach((h) => h.remove());

  const anchor = mediaAnchorOf(article);
  if (!anchor) return;

  const holder = document.createElement('div');
  holder.className = HOLDER_CLASS;
  holder.appendChild(makeButton());
  anchor.parentElement?.insertBefore(holder, anchor.nextSibling);
}

function scan() {
  document.querySelectorAll('article').forEach(ensureButton);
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
  }, 200);
}

const obs = new MutationObserver(() => scheduleScan());
obs.observe(document.body, { childList: true, subtree: true });
scan();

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
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

} // end startBridge()