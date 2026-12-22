// Background service worker (MV3).
//
// Deliberately node-free and tiny. It is a *router*: it keeps the persistent
// offscreen worker (which owns the Telegram session + queue) alive, forwards
// panel/content-script commands to it, and uses chrome.alarms so the queue keeps
// draining even when neither the panel nor the worker is otherwise running.
//
// Why an offscreen document at all: MV3 service workers are killed after ~30s of
// inactivity and cannot hold a long-lived WebSocket, so the GramJS client can't
// live here. The offscreen document is a real extension page that stays alive.

import { extractMediaFromTweet } from '../lib/x-extract.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const KEEP_ALIVE_ALARM = 'np-heartbeat';

/* ----------------------------- offscreen mgmt ----------------------------- */

async function hasOffscreen() {
  try {
    if (chrome.runtime.getContexts) {
      const ctxs = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
      });
      return ctxs.length > 0;
    }
  } catch {
    /* fall through */
  }
  return false;
}

let creating = null; // de-dupe concurrent creates
async function ensureOffscreen() {
  if (await hasOffscreen()) return true;
  if (creating) {
    await creating;
    return true;
  }
  creating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['WORKERS'],
      justification:
        'Maintain a long-lived Telegram (MTProto) session and keep downloading/uploading queued GIFs while the side panel is closed.',
    })
    .catch((e) => {
      // "Only a single offscreen document may be created" → it already exists.
      if (!/single offscreen|already exists/i.test(String(e?.message || e))) throw e;
    })
    .finally(() => {
      creating = null;
    });
  await creating;
  return true;
}

// Talk to the offscreen worker. Wakes/creates it first if needed, waits until it
// has actually registered its listener (its 3 MB bundle takes a moment to boot),
// and retries transient cold-start errors.
const RETRYABLE_OFF = /Receiving end does not exist|Could not establish connection|message port closed/i;

function sendToOff(message, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('OFFSCREEN_TIMEOUT'));
    }, timeoutMs);
    try {
      chrome.runtime.sendMessage({ to: 'off', ...message }, (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'runtime error'));
        else resolve(resp);
      });
    } catch (e) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(e);
      }
    }
  });
}

let readyPromise = null;

// Wait until the offscreen worker answers PING, creating it if necessary.
// Fast path: if the offscreen already answers, return immediately.
async function waitOffscreenReady(budgetMs = 12000) {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    await ensureOffscreen();
    const start = Date.now();
    let delay = 60;
    while (Date.now() - start < budgetMs) {
      try {
        const r = await sendToOff({ type: 'PING' }, 2500);
        if (r && r.ok) return true;
      } catch (e) {
        if (!RETRYABLE_OFF.test(String(e?.message || e))) throw e;
      }
      await new Promise((res) => setTimeout(res, delay));
      delay = Math.min(delay * 1.6, 500);
    }
    throw new Error('OFFSCREEN_NOT_READY');
  })().finally(() => {
    readyPromise = null;
  });
  return readyPromise;
}

async function off(message, timeoutMs = 32000, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    await waitOffscreenReady();
    try {
      return await sendToOff(message, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (!RETRYABLE_OFF.test(String(e?.message || e))) throw e;
      await new Promise((r) => setTimeout(r, 200 * (i + 1)));
    }
  }
  throw lastErr;
}

/* -------------------------------- alarms --------------------------------- */

// A 1-minute period wakes the service worker and creates/checks the offscreen
// worker. It must NEVER unstick a stuck item: a legitimately long upload (or a
// download over a slow link) may take minutes, and an unconditional RUN here
// used to flip every in-flight item back to pending and re-download/re-upload
// it from scratch. Now the alarm only starts work when the offscreen is NOT
// already processing anything.
async function heartbeat() {
  try {
    await ensureOffscreen();
    const r = await off({ type: 'PING' }, 8000).catch(() => null);
    if (!r || r.processing) return; // busy (or not answering yet) — leave it alone
    await off({ type: 'RUN' }, 10000).catch(() => {});
  } catch {
    /* ignore */
  }
}

function installAlarm() {
  // 1 min (the minimum on Chrome 116). Keeps the offscreen worker alive and
  // nudges the queue forward without needing the panel to be open.
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  installAlarm();
  ensureOffscreen().catch(() => {});
  reinjectContentScripts();
});

chrome.runtime.onStartup.addListener(() => {
  installAlarm();
  ensureOffscreen().catch(() => {});
});

// When the extension is installed / reloaded / updated, any X tab that was
// ALREADY open keeps the old, now-orphaned content script (it can no longer talk
// to us, which is what caused "reload the extension" on every click — and
// reloading the extension never fixes it). Re-inject into those tabs so the
// button works again without the user having to refresh or reopen anything.
async function reinjectContentScripts() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://x.com/*', 'https://twitter.com/*'],
    });
    for (const tab of tabs) {
      if (tab.id == null) continue;
      try {
        await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['content/x.css'] });
      } catch {
        /* css may already be present — fine */
      }
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/x.js'] });
      } catch {
        /* tab may be discarded/loading — fine */
      }
    }
  } catch {
    /* no permission / no tabs — ignore */
  }
}

// The service worker can be killed after ~30s idle; the stale copy of an X tab
// that was opened AFTER it died would otherwise keep an orphaned content script
// until a manual refresh. Re-inject on every SW start (not only on install),
// and use the startup/install event as a chance to kick the queue.
chrome.runtime.onInstalled.addListener(() => {
  reinjectContentScripts();
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === KEEP_ALIVE_ALARM) heartbeat();
});

/* ------------------------------- action click ----------------------------- */

chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch {
    /* already open */
  }
});

/* ------------------------------ message router ---------------------------- */

// Commands the panel sends through us to the offscreen worker.
const PANEL_CMDS = new Set([
  'IS_AUTHORIZED',
  'SEND_CODE',
  'SUBMIT_CODE',
  'SUBMIT_PASSWORD',
  'GET_COUNT',
  'LOGOUT',
  'STATE',
  'ENQUEUE',
  'RUN',
  'RETRY',
  'RETRY_ALL',
  'REMOVE',
  'CLEAR_DONE',
  'RESET',
]);

// Every handler is wrapped so a thrown error still produces a response and the
// caller never hangs with "خطا در ارتباط".
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  try {
    if (!msg || typeof msg !== 'object') return false;

    // Storage proxy for the offscreen worker, which only has the runtime API.
    if (msg.to === 'sw' && msg.type === 'STORE') {
      handleStore(msg)
        .then((value) => sendResponse({ ok: true, value }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    }

    // Broadcasts to/from the offscreen worker are not ours to answer.
    if (msg.to === 'panel' || msg.to === 'off') return false;

    if (msg.type === 'BRIDGE_GIF') {
      handleBridgeGif(msg.payload ? [msg.payload] : [], sender)
        .then((r) => sendResponse(r))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    }

    if (msg.type === 'BRIDGE_GIFS') {
      handleBridgeGif(Array.isArray(msg.payloads) ? msg.payloads : [], sender)
        .then((r) => sendResponse(r))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    }

    if (msg.type === 'EXTRACT_TWEET') {
      extractMediaFromTweet(msg.tweetUrl, {
        domCandidates: msg.domCandidates || [],
        tweetId: msg.tweetId,
      })
        .then((media) => sendResponse(Array.isArray(media) ? media : []))
        .catch(() => sendResponse([]));
      return true;
    }

    if (PANEL_CMDS.has(msg.type)) {
      const { to, ...rest } = msg;
      off(rest)
        .then((resp) => sendResponse(resp || { ok: true }))
        .catch((e) =>
          sendResponse({
            ok: false,
            error: String(e?.message || e),
            message: String(e?.message || e),
          }),
        );
      return true;
    }

    if (msg.type === 'ENSURE_OFFSCREEN') {
      ensureOffscreen()
        .then(() => sendResponse({ ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
      return true;
    }
  } catch (e) {
    try {
      sendResponse({ ok: false, error: String(e?.message || e) });
    } catch {
      /* ignore */
    }
    return false;
  }
  return false;
});

async function handleStore({ op, key, value }) {
  const s = chrome.storage.local;
  if (op === 'get') {
    if (key == null) return await s.get(null);
    const obj = await s.get(key);
    return obj[key];
  }
  if (op === 'set') {
    await s.set({ [key]: value });
    return true;
  }
  if (op === 'remove') {
    await s.remove(key);
    return true;
  }
  if (op === 'clear') {
    await s.clear();
    return true;
  }
  throw new Error('BAD_STORE_OP');
}

async function handleBridgeGif(payloads, sender) {
  const list0 = (Array.isArray(payloads) ? payloads : []).filter((p) => p && p.url);
  if (!list0.length) return { ok: false, error: 'NO_URL' };

  const items = list0.map((p) => ({
    url: p.url,
    poster: p.poster || '',
    width: p.width || null,
    height: p.height || null,
    filename: p.filename || `nerdy-${Date.now()}.mp4`,
    tweetId: p.tweetId || null,
    type: p.type || 'video',
  }));

  // Do NOT force-open the side panel here. One-click is meant to be silent:
  // the offscreen worker owns the download/upload and keeps running with the
  // panel closed. The user can open the panel from the toolbar icon whenever
  // they want to watch the queue.
  const resp = await off({ type: 'ENQUEUE', items }, 20000).catch((e) => ({
    ok: false,
    error: String(e?.message || e),
  }));
  notifyPanel();
  if (resp?.ok === false) return resp;
  // Report what ACTUALLY happened: the offscreen dedupe may have skipped some
  // (or all) of these clips. Returning `items.length` made the button claim
  // "added ✓" even when nothing new was queued.
  return {
    ok: true,
    queued: typeof resp?.queued === 'number' ? resp.queued : items.length,
    skipped: resp?.skipped || 0,
    authorized: resp?.authorized !== false,
    id: items[0].filename,
  };
}

// Best-effort notification to an open side panel. Never rejects.
function notifyPanel() {
  try {
    const p = chrome.runtime.sendMessage({ to: 'panel', type: 'QUEUE_ADDED' });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* no receiver — fine */
  }
}
