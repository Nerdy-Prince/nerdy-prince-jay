// Framework-free queue runner.
//
// It owns the GIF queue: download a clip from X, upload it to Telegram as a
// saved GIF, track per-item state/progress, and recover from slow or hung work.
//
// It touches no DOM and no chrome.* APIs, so it can run inside the offscreen
// document in production (where it survives the side panel being closed) and be
// unit-tested directly in node.

export const STATE = {
  PENDING: 'pending',
  WORKING: 'working',
  DONE: 'done',
  ERROR: 'error',
};

// A failed fetch/timeout is (almost always) the user's network, and we say so
// distinctly instead of a generic "download failed" — the user explicitly asked
// to know whether the problem is their connection.
export function isNetError(e) {
  const m = String(e?.message || e?.name || e || '');
  if (/Failed to fetch|NetworkError|net::|Load failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(m))
    return true;
  if (/AbortError|طول کشید|timed out|timeout/i.test(m)) return true;
  return false;
}

const ERR_MAP = {
  NO_CREDENTIALS: 'اول کلیدهای API را وارد کن.',
  NOT_AUTHORIZED: 'ابتدا وارد اکانت شو.',
  PHONE_NUMBER_INVALID: 'شمارهٔ موبایل نامعتبر است.',
  PHONE_CODE_INVALID: 'کد وارد‌شده درست نیست.',
  PHONE_CODE_EXPIRED: 'کد منقضی شده؛ دوباره درخواست کن.',
  PASSWORD_HASH_INVALID: 'رمز دو مرحله‌ای اشتباه است.',
  FLOOD_WAIT: 'تلگرام فعلاً محدودیت گذاشته؛ کمی بعد تلاش کن.',
  UPLOAD_FAILED: 'آپلود فایل ناموفق بود.',
  GIF_ID_INVALID: 'تلگرام این فایل را به‌عنوان گیف قبول نکرد.',
  FILE_PARTS_INVALID: 'فایل ناقص ارسال شد؛ دوباره تلاش کن.',
  VIDEO_FILE_INVALID: 'فرمت ویدیو برای تلگرام قابل خواندن نبود.',
  MEDIA_EMPTY: 'فایل خالی یا ناقص بود.',
  CONNECT_TIMEOUT: 'اتصال به تلگرام طول کشید — اتصال اینترنت را بررسی کن.',
  CONNECT_FAILED: 'اتصال به تلگرام برقرار نشد.',
  USER_CANCELED: 'لغو شد',
};

export function describeError(e) {
  const m = String(e?.errorMessage || e?.message || e || '');
  // Message-source first (network) so the user gets an actionable hint.
  if (/آپلود طول کشید/.test(m)) return 'آپلود طول کشید — دوباره تلاش کن';
  if (/دانلود طول کشید|AbortError|timed out/i.test(m)) return 'دانلود طول کشید — شبکه کند است';
  if (/^لغو شد$/.test(m)) return 'لغو شد';
  if (isNetError(e) && /fetch|Network|Load failed|net::/i.test(m))
    return 'خطای شبکه — اتصال اینترنت را بررسی کن';
  for (const k of Object.keys(ERR_MAP)) if (m.includes(k)) return ERR_MAP[k];
  if (/^دانلود ناموفق|^آپلود/.test(m)) return m.slice(0, 80);
  return m.replace(/^.*?: /, '').slice(0, 90) || 'خطای نامشخص';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// AbortSignal.reason lets us distinguish a stall / ceiling / user cancel.
// NOTE: `new DOMException(msg,'AbortError')` sets `.message`, not a custom
// property, so the reason must be copied onto the error explicitly (the fetch
// catch reads `.__why`). Getting this wrong made every stall/ceiling abort
// report as a generic "Failed to fetch".
function makeAbort(why) {
  try {
    const e = new DOMException(why, 'AbortError');
    e.__why = why;
    return e;
  } catch {
    const e = new Error(why);
    e.name = 'AbortError';
    e.__why = why;
    return e;
  }
}

// X video URLs carry a stable id. New-style tweet_video ids are alphanumeric
// (e.g. tweet_video/HD57eE8bgAALju1.mp4), older ones numeric — accept both so
// the same clip from different sources collapses to one queue entry.
const VIDEO_ID_RE = /(?:amplify_video|tweet_video|ext_tw_video)\/([A-Za-z0-9_-]+)/;

export function videoIdOf(url) {
  const m = String(url || '').match(VIDEO_ID_RE);
  return m ? m[1] : null;
}

function pickFilename(url, _type) {
  const m = String(url || '').match(/\/([^/?]+)\.(mp4|m3u8|jpg|jpeg|png|webp)/);
  const base = (m && m[1]) || `nerdy-${Date.now()}`;
  // X's "GIFs" are silent mp4 loops, so the saved extension is always .mp4.
  return `${base.slice(0, 40)}.mp4`;
}

function withTimeout(promise, ms, message) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export function createQueueRunner(options = {}) {
  const {
    telegram, // { isAuthorized(), addGifToSaved(bytes, filename, opts), resetConnection?() }
    load, // async () => queue[]
    persist, // async (queue) => void
    onUpdate = () => {}, // (queue) => void — UI broadcast
    getSettings = async () => ({ autoDelete: true }),
    fetchImpl = (...a) => fetch(...a),
    uploadTimeoutMs = 600000, // absolute ceiling for one upload (10 min)
    uploadStallMs = 45000, // abort only if upload makes NO progress for this long
    downloadTries = 2,
    keepDone = 3,
    publishThrottleMs = 80, // coalesce progress UI updates (was every chunk)
    autoRetry = true,
    retryBaseMs = 5000,
    retryMaxMs = 60000,
    maxCacheBytes = 64 * 1024 * 1024,
  } = options;

  let queue = [];
  let processing = false;
  let seq = 0;
  let loaded = false;
  let loadPromise = null;
  let saveChain = Promise.resolve();
  let publishTimer = null;
  let retryTimer = null;
  let retryAttempt = 0;
  let activeAbort = null;
  let activeId = null;

  // Successful downloads are kept briefly in memory keyed by item id, so a
  // retry after a failed upload does not re-download the whole clip from X.
  const dataCache = new Map();
  let cacheBytes = 0;

  function cacheDelete(id) {
    const e = dataCache.get(id);
    if (e) {
      cacheBytes -= e.bytes.length;
      dataCache.delete(id);
    }
  }
  function cacheSet(id, url, bytes) {
    cacheDelete(id);
    if (!bytes || bytes.length > maxCacheBytes) return;
    while (cacheBytes + bytes.length > maxCacheBytes && dataCache.size) {
      const oldest = dataCache.keys().next().value;
      cacheDelete(oldest);
    }
    dataCache.set(id, { url, bytes });
    cacheBytes += bytes.length;
  }
  function cacheClear() {
    dataCache.clear();
    cacheBytes = 0;
  }

  function publish() {
    try {
      onUpdate(queue);
    } catch {
      /* UI listener must never break the queue */
    }
  }

  function flushPublish() {
    if (publishTimer) {
      clearTimeout(publishTimer);
      publishTimer = null;
    }
    publish();
  }

  async function ensureLoaded() {
    if (loaded) return queue;
    if (!loadPromise) {
      loadPromise = (async () => {
        const q = await load();
        queue = Array.isArray(q) ? q : [];
        loaded = true;
        return queue;
      })().finally(() => {
        loadPromise = null;
      });
    }
    return loadPromise;
  }

  // Serialize writes so rapid state changes can never land out of order.
  function save() {
    const snapshot = queue.map((x) => ({ ...x }));
    saveChain = saveChain.catch(() => {}).then(() => persist(snapshot));
    return saveChain;
  }

  function find(id) {
    return queue.find((x) => x.id === id);
  }

  function patch(id, obj, opts = {}) {
    const it = find(id);
    if (!it) return;
    Object.assign(it, obj);
    if (opts.throttle) {
      if (!publishTimer) {
        publishTimer = setTimeout(() => {
          publishTimer = null;
          publish();
        }, publishThrottleMs);
        publishTimer.unref?.();
      }
    } else {
      flushPublish();
    }
  }

  function cancelRetry() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    if (!autoRetry || retryTimer) return;
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(retryAttempt, 4));
    retryAttempt++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      processQueue('auto-retry').catch(() => {});
    }, delay);
    retryTimer.unref?.();
  }

  /* ------------------------------ downloads ------------------------------ */

  // Download one clip. Key design points, learned from real slow-network use:
  //  - STALL timeout, not a total timeout. A big GIF on a slow link can take
  //    minutes; it is only a failure if NO bytes arrive for `stallMs`.
  //  - Always stream the body (even when content-length is missing) so the
  //    stall clock resets on progress; the old arrayBuffer branch had no
  //    progress signal and killed healthy unknown-length downloads at 25s.
  //  - Completeness check: if the server told us content-length, a short read
  //    (dropped connection) is an error to retry, not a silent truncated upload.
  //  - An outer AbortSignal lets the user remove/cancel an in-flight item.
  async function downloadOnce(url, onProgress, opts = {}) {
    const stallMs = opts.stallMs || 25000;
    const ceilingMs = opts.ceilingMs || 10 * 60 * 1000; // 10 min absolute max
    const outerSignal = opts.signal || null;
    const controller = new AbortController();
    let stallTimer;
    let ceilingTimer;
    let timedOut = false;
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(makeAbort('stall'));
      }, stallMs);
    };
    const clearTimers = () => {
      clearTimeout(stallTimer);
      clearTimeout(ceilingTimer);
    };
    const onOuterAbort = () => controller.abort(makeAbort('cancel'));
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const cleanup = () => {
      clearTimers();
      outerSignal?.removeEventListener?.('abort', onOuterAbort);
    };
    // Turn any thrown error into the app's two canonical abort messages.
    const mapAbort = (e) => {
      const why = e?.__why || controller.signal?.reason?.__why;
      if (why === 'cancel') return new Error('لغو شد');
      if (e?.name === 'AbortError' || why === 'stall' || why === 'ceiling' || timedOut)
        return new Error('دانلود طول کشید');
      return null;
    };

    armStall();
    ceilingTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(makeAbort('ceiling'));
    }, ceilingMs);

    let res;
    try {
      res = await fetchImpl(url, { signal: controller.signal, credentials: 'omit' });
    } catch (e) {
      cleanup();
      const mapped = mapAbort(e);
      if (mapped) throw mapped;
      throw new Error('Failed to fetch');
    }
    if (!res.ok) {
      cleanup();
      throw new Error(`دانلود ناموفق (${res.status})`);
    }

    const total = Number(res.headers?.get?.('content-length')) || 0;
    const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;

    if (!reader) {
      // No streaming body: read whole, still guarded by stall+ceiling.
      try {
        const buf = new Uint8Array(await res.arrayBuffer());
        onProgress?.(1, { received: buf.length, total: buf.length });
        return buf;
      } catch (e) {
        const mapped = mapAbort(e);
        if (mapped) throw mapped;
        throw e;
      } finally {
        cleanup();
      }
    }

    const chunks = [];
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        armStall(); // progress resets the stall clock
        chunks.push(value);
        received += value.length;
        if (received > MAX_DOWNLOAD_BYTES) {
          try {
            reader.cancel().catch?.(() => {});
          } catch {
            /* ignore */
          }
          throw new Error('فایل خیلی بزرگ بود');
        }
        if (total) onProgress?.(Math.min(1, received / total), { received, total });
        else onProgress?.(null, { received, total: 0 });
      }
    } catch (e) {
      try {
        reader.cancel().catch?.(() => {});
      } catch {
        /* ignore */
      }
      const mapped = mapAbort(e);
      if (mapped) throw mapped;
      throw e;
    } finally {
      cleanup();
    }

    if (total && received !== total) {
      // Connection dropped mid-body: retry instead of uploading a broken file.
      throw new Error(`دانلود ناقص (${received}/${total})`);
    }

    const out = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  async function downloadBytes(url, onProgress, signal) {
    let lastErr;
    for (let attempt = 0; attempt < downloadTries; attempt++) {
      try {
        // downloadOnce enforces its own stall + ceiling timeouts; no outer cap
        // (a total cap would wrongly kill a healthy slow download).
        return await downloadOnce(url, onProgress, { signal });
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message || e);
        if (/^لغو شد$/.test(msg)) break;
        if (/فایل خیلی بزرگ/.test(msg)) break;
        // A hard 4xx/5xx status (except 408/429) won't improve by retrying.
        if (/دانلود ناموفق \((?!408|429)\d{3}\)/.test(msg)) break;
        if (attempt < downloadTries - 1) await sleep(700 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  /* ------------------------------- queue ops ----------------------------- */

  async function enqueueAll(mediaList, tweetUrl) {
    await ensureLoaded();
    const list = Array.isArray(mediaList) ? mediaList : [mediaList];
    let added = 0;
    let skipped = 0;
    // De-dup against what's already queued (or already sent) so the same clip
    // from the same tweet can't pile up twice.
    const keyOf = (m) => videoIdOf(m.url) || String(m.url || '').split('?')[0];
    const existing = new Set(
      queue
        .filter((q) => q.state !== STATE.ERROR)
        .map((q) => keyOf({ url: q.url })),
    );
    for (const m of list) {
      if (!m || !m.url) continue;
      const k = keyOf(m);
      if (existing.has(k)) {
        skipped++;
        continue;
      }
      existing.add(k);
      const dims = m.width && m.height ? `${m.width}×${m.height}` : '';
      queue.push({
        id: `${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`,
        url: m.url,
        poster: m.poster || '',
        width: m.width || null,
        height: m.height || null,
        filename: m.filename || pickFilename(m.url, m.type),
        tweetId: m.tweetId || tweetUrl || null,
        label: m.type === 'gif' ? 'گیف X' : 'ویدیو X',
        detail: dims,
        state: STATE.PENDING,
        progress: 0,
        createdAt: Date.now(),
      });
      added++;
    }
    await save();
    flushPublish();
    return { queued: added, skipped };
  }

  async function retryItem(id) {
    await ensureLoaded();
    const it = find(id);
    if (!it) return { ok: false };
    if (it.state === STATE.WORKING) return { ok: false, reason: 'busy' };
    Object.assign(it, { state: STATE.PENDING, progress: 0, detail: 'آمادهٔ تلاش مجدد' });
    await save();
    flushPublish();
    processQueue('retry').catch(() => {});
    return { ok: true };
  }

  async function retryAll() {
    await ensureLoaded();
    let n = 0;
    for (const it of queue) {
      if (it.state === STATE.ERROR || it.state === STATE.PENDING) {
        Object.assign(it, { state: STATE.PENDING, progress: 0, detail: 'آمادهٔ تلاش مجدد' });
        n++;
      }
    }
    await save();
    flushPublish();
    if (n) processQueue('retry-all').catch(() => {});
    return { retried: n };
  }

  async function removeItem(id) {
    await ensureLoaded();
    // Removing an in-flight item must also cancel its download/upload instead
    // of letting it keep running and uploading something the user deleted.
    if (activeId === id && activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        /* ignore */
      }
    }
    cacheDelete(id);
    queue = queue.filter((x) => x.id !== id);
    await save();
    flushPublish();
    return { ok: true };
  }

  async function clearDone() {
    await ensureLoaded();
    queue = queue.filter((x) => x.state !== STATE.DONE);
    await save();
    flushPublish();
    return { ok: true };
  }

  /** Wipe every item (and its persistence). Used by a full reset. */
  async function clearAll() {
    await ensureLoaded();
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        /* ignore */
      }
    }
    cancelRetry();
    cacheClear();
    queue = [];
    await save();
    flushPublish();
    return { ok: true };
  }

  async function pruneDone() {
    const done = queue.filter((x) => x.state === STATE.DONE);
    if (done.length <= keepDone) return;
    const keepIds = new Set(
      done
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, keepDone)
        .map((x) => x.id),
    );
    for (const x of done) if (!keepIds.has(x.id)) cacheDelete(x.id);
    queue = queue.filter((x) => x.state !== STATE.DONE || keepIds.has(x.id));
    await save();
  }

  // Anything left "working" from a previous (killed) session is retryable, never
  // permanently stuck. This runs at the START of a run, when `processing` is
  // false — so by definition nothing from THIS run is working, and any "working"
  // item is a leftover from a session that died mid-flight.
  async function repairStuck() {
    let repaired = false;
    for (const it of queue) {
      if (it.state === STATE.WORKING) {
        Object.assign(it, {
          state: STATE.PENDING,
          progress: 0,
          detail: 'آمادهٔ تلاش مجدد',
        });
        repaired = true;
      }
    }
    if (repaired) await save();
    return repaired;
  }

  /* ------------------------------ upload step ----------------------------- */

  // Upload one clip with a progress-aware watchdog:
  //  - stall timer resets on every onProgress tick (a slow-but-moving upload
  //    is never killed; a wedged socket is dropped after uploadStallMs, not
  //    after the 10-minute ceiling).
  //  - tells GramJS to stop via `onProgress.isCanceled` and cancels the race
  //    via the item's AbortSignal so a removed item does not linger.
  async function uploadWithWatchdog(item, bytes, settings, ac) {
    const id = item.id;
    const stallMs = uploadStallMs;
    const ceilingMs = uploadTimeoutMs;
    let stallTimer = null;
    let ceilingTimer = null;
    let settled = false;
    let rejectWatchdog;
    const watchdog = new Promise((_, rej) => {
      rejectWatchdog = rej;
    });
    let progressFn;
    const failWatchdog = (msg) => {
      if (settled) return;
      settled = true;
      progressFn.isCanceled = true;
      rejectWatchdog(new Error(msg));
    };
    const armStall = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => failWatchdog('آپلود طول کشید'), stallMs);
      stallTimer.unref?.();
    };
    progressFn = (p) => {
      if (settled || ac.signal.aborted) return;
      armStall();
      const frac = Math.max(0, Math.min(1, Number(p) || 0));
      patch(
        id,
        { progress: 0.35 + frac * 0.65, detail: `آپلود ${Math.round(frac * 100)}%` },
        { throttle: true },
      );
    };
    progressFn.isCanceled = false;

    const onOuterAbort = () => {
      progressFn.isCanceled = true;
      if (settled) return;
      settled = true;
      rejectWatchdog(new Error('لغو شد'));
    };
    if (ac.signal.aborted) onOuterAbort();
    else ac.signal.addEventListener('abort', onOuterAbort, { once: true });

    ceilingTimer = setTimeout(() => failWatchdog('آپلود طول کشید'), ceilingMs);
    ceilingTimer.unref?.();
    armStall();

    let work;
    try {
      work = Promise.resolve(
        telegram.addGifToSaved(bytes, item.filename, {
          width: item.width,
          height: item.height,
          keepMessage: settings.autoDelete === false,
          onProgress: progressFn,
          signal: ac.signal,
        }),
      );
    } catch (e) {
      work = Promise.reject(e);
    }
    // Avoid an unhandled rejection if the watchdog wins the race.
    work.catch(() => {});

    try {
      return await Promise.race([work, watchdog]);
    } finally {
      settled = true;
      clearTimeout(stallTimer);
      clearTimeout(ceilingTimer);
      ac.signal.removeEventListener('abort', onOuterAbort);
    }
  }

  /* ------------------------------ the runner ----------------------------- */

  // The processing lock is taken SYNCHRONOUSLY before any await. Previously it
  // was set after `await ensureLoaded()` / `await repairStuck()`, so two
  // concurrent callers (e.g. heartbeat + enqueue, or panel boot + enqueue)
  // could both enter and download/upload the same item twice.
  async function processQueue(reason = 'manual') {
    if (processing) return { started: false, reason: 'busy' };
    processing = true;
    cancelRetry();
    let ranAtLeastOne = false;
    let transientBlocked = false;
    let shouldDrain = false;
    let authChecked = false;
    let authOk = false;
    let authErr = null;

    try {
      await ensureLoaded();
      await repairStuck();
      if (!queue.some((q) => q.state === STATE.PENDING)) {
        flushPublish();
        return { started: false, reason: 'empty' };
      }

      const settings = await getSettings();
      const workIds = queue.filter((q) => q.state === STATE.PENDING).map((q) => q.id);

      for (const id of workIds) {
        const item0 = find(id);
        if (!item0 || item0.state !== STATE.PENDING) continue;

        // Check authorization ONCE per run (not once per item) and keep
        // transient transport failures distinct from "logged out": a hiccup
        // used to park the whole queue as «منتظر ورود به تلگرام» until the
        // next 1-minute heartbeat.
        if (!authChecked) {
          authChecked = true;
          try {
            authOk = !!(await withTimeout(
              telegram.isAuthorized(),
              15000,
              'اتصال به تلگرام طول کشید',
            ));
            authErr = null;
          } catch (e) {
            authOk = false;
            authErr = String(e?.message || e);
            try {
              telegram.resetConnection?.();
            } catch {
              /* ignore */
            }
          }
        }
        if (!authOk) {
          if (authErr) {
            patch(id, {
              state: STATE.PENDING,
              progress: 0,
              detail: 'خطای اتصال به تلگرام — تلاش مجدد…',
            });
            transientBlocked = true;
          } else {
            patch(id, { state: STATE.PENDING, progress: 0, detail: 'منتظر ورود به تلگرام' });
          }
          break;
        }

        const item = find(id);
        if (!item) continue;
        ranAtLeastOne = true;
        const ac = new AbortController();
        activeAbort = ac;
        activeId = id;
        patch(id, { state: STATE.WORKING, progress: 0, detail: 'دریافت از X…' });
        try {
          let bytes;
          const cached = dataCache.get(id);
          if (cached && cached.url === item.url) {
            bytes = cached.bytes;
            patch(id, { progress: 0.35, detail: 'فایل قبلاً دانلود شده' });
          } else {
            bytes = await downloadBytes(
              item.url,
              (p, info) => {
                if (p == null) {
                  const kb = info?.received ? Math.round(info.received / 1024) : 0;
                  patch(id, { detail: `دریافت ${kb} کیلوبایت…` }, { throttle: true });
                } else {
                  patch(
                    id,
                    { progress: p * 0.35, detail: `دریافت ${Math.round(p * 100)}%` },
                    { throttle: true },
                  );
                }
              },
              ac.signal,
            );
            cacheSet(id, item.url, bytes);
          }
          if (!find(id) || ac.signal.aborted) throw new Error('لغو شد');
          patch(id, { detail: 'آپلود به تلگرام…' });
          const res = await uploadWithWatchdog(item, bytes, settings, ac);
          if (!find(id)) continue;
          cacheDelete(id);
          patch(id, {
            state: STATE.DONE,
            progress: 1,
            detail: res?.strippedAudio ? 'گیف شد (صدا حذف شد)' : 'به ذخیره‌شده‌ها اضافه شد',
          });
        } catch (e) {
          const msg = String(e?.message || e);
          if (/^لغو شد$/.test(msg) || e?.name === 'USER_CANCELED' || !find(id)) {
            // Cancelled / removed: no error card for a deleted item.
          } else if (/NOT_AUTHORIZED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED/i.test(msg)) {
            cacheDelete(id);
            patch(id, { state: STATE.PENDING, progress: 0, detail: 'منتظر ورود به تلگرام' });
            // Leave the rest of the queue pending and exit the loop.
            await save();
            flushPublish();
            break;
          } else {
            patch(id, {
              state: STATE.ERROR,
              progress: 0,
              netError: isNetError(e),
              detail: describeError(e),
            });
            if (/آپلود طول کشید/.test(msg)) {
              // Drop a possibly wedged GramJS socket so the next attempt
              // starts from a fresh connection instead of queueing behind it.
              try {
                await telegram.resetConnection?.();
              } catch {
                /* ignore */
              }
            }
          }
        } finally {
          if (activeId === id) {
            activeAbort = null;
            activeId = null;
          }
        }
        await save();
        flushPublish();
      }

      await pruneDone();
      await save();
      flushPublish();
      if (!transientBlocked) retryAttempt = 0;
      shouldDrain = ranAtLeastOne && queue.some((q) => q.state === STATE.PENDING);
      if (!shouldDrain && transientBlocked && queue.some((q) => q.state === STATE.PENDING)) {
        scheduleRetry();
      }
    } finally {
      processing = false;
    }
    if (shouldDrain) return processQueue('drain');
    return { started: true };
  }

  return {
    // state
    getQueue: async () => {
      await ensureLoaded();
      return queue;
    },
    hasPending: async () => {
      await ensureLoaded();
      return queue.some((q) => q.state === STATE.PENDING);
    },
    isProcessing: () => processing,
    // commands
    enqueueAll,
    processQueue,
    retryItem,
    retryAll,
    removeItem,
    clearDone,
    clearAll,
    repairStuck,
  };
}
