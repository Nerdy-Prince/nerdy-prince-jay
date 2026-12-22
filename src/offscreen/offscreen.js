// Persistent background worker (offscreen document).
//
// Why this exists: the MTProto client (GramJS) and the queue used to live in the
// side panel, so closing the panel froze every download and upload mid-flight,
// and the MV3 service worker cannot hold a long-lived WebSocket. An offscreen
// document is a real, long-lived extension page with full API access, so it can
// own the Telegram connection and the queue independently of the panel.
//
// It is the single writer of the `queue` storage key and the single owner of the
// Telegram session. The side panel and service worker talk to it by message.

// Silence blocking dialogs FIRST, before anything else is evaluated. The GramJS
// bundle calls alert() from its error constructors, and a modal alert in this
// headless document freezes the whole worker (the hang the user reported).
import { silenceDialogs } from '../lib/quiet.js';
silenceDialogs({ confirm: true });

import * as Telegram from '../lib/telegram.js';
import { Store, getLocal, setLocal } from '../lib/store.js';
import { createQueueRunner } from '../lib/queue-runner.js';

// Self-check, run once at startup in THIS module's own world (the same world the
// bundled GramJS library runs in): an alert() must return immediately. If a
// future bundle ever restores a native alert, this records it so the problem is
// visible instead of silently freezing downloads again.
let alertBlocking = null;
(function measureAlert() {
  try {
    const t0 = Date.now();
    globalThis.alert('__np_selfcheck__');
    alertBlocking = Date.now() - t0 > 300;
  } catch {
    alertBlocking = false;
  }
})();

/* ------------------------------ queue runner ------------------------------ */

const runner = createQueueRunner({
  telegram: {
    isAuthorized: async () => {
      // authState distinguishes "logged out" from a transient network failure.
      // If the Telegram connect itself fails (offline), let the error propagate
      // so the queue shows a retryable connection error rather than parking
      // the item as «منتظر ورود به تلگرام».
      return Telegram.isAuthorized();
    },
    addGifToSaved: (bytes, filename, opts) => Telegram.addGifToSaved(bytes, filename, opts),
    resetConnection: () => Telegram.resetConnection(),
  },
  load: async () => {
    // getLocal transparently proxies through the SW (offscreen has no storage).
    const queue = await getLocal('queue', []);
    return Array.isArray(queue) ? queue : [];
  },
  persist: async (queue) => {
    await setLocal('queue', Array.isArray(queue) ? queue : []);
  },
  getSettings: () => Store.getSettings(),
  onUpdate: (queue) => broadcastState(queue),
});

// Push the full queue to any listening side panel so the UI stays live even when
// the change was made by a retry/alarm rather than the panel itself.
function broadcastState(queue) {
  try {
    const p = chrome.runtime.sendMessage({ to: 'panel', type: 'STATE', queue });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* no panel open — fine */
  }
}

/* ------------------------------ messaging -------------------------------- */

// Bound a promise so a stalled Telegram connect can never hold a reply.
function withTimeout(promise, ms, message) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function reply(sendResponse, fn) {
  Promise.resolve()
    .then(fn)
    .then((data) => sendResponse({ ok: true, ...(data || {}) }))
    .catch((e) => {
      const code = e?.code || e?.errorMessage || e?.message || String(e);
      sendResponse({ ok: false, error: code, message: String(e?.message || e) });
    });
}

const OTEL = {
  IS_AUTHORIZED: () =>
    withTimeout(Telegram.authState(), 15000, 'CONNECT_TIMEOUT').then((r) => ({
      authorized: !!r?.authorized,
    })),
  SEND_CODE: (m) =>
    Telegram.sendLoginCode(m.phone).then((r) => ({ isCodeViaApp: r.isCodeViaApp })),
  SUBMIT_CODE: (m) => Telegram.submitLoginCode(m.code).then((me) => ({ me })),
  SUBMIT_PASSWORD: (m) => Telegram.submitPassword(m.password).then((me) => ({ me })),
  GET_COUNT: () => Telegram.getSavedGifCount().then((count) => ({ count })),
  LOGOUT: () => Telegram.logout().then(() => ({ ok: true })),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== 'off') return false;
  const type = msg.type;

  if (type in OTEL) {
    reply(sendResponse, () => OTEL[type](msg));
    return true;
  }

  switch (type) {
    case 'PING':
      reply(sendResponse, () => ({
        alive: true,
        // Proves the dialog guard is active and non-blocking, so a stray alert()
        // in a bundled library can never freeze this worker (see lib/quiet.js).
        alertSilenced: !/native code/.test(String(globalThis.alert)),
        alertBlocking: alertBlocking === true,
        processing: runner.isProcessing(),
      }));
      return true;

    case 'STATE':
      reply(sendResponse, async () => ({ queue: await runner.getQueue() }));
      return true;

    case 'ENQUEUE':
      reply(sendResponse, async () => {
        // Report authorization alongside the enqueue so the one-click button can
        // tell the user "log in first" instead of a false ✓. Bounded so a stalled
        // connect cannot hold the reply. A network hiccup is NOT reported as
        // "not logged in": the item is queued either way.
        const r = await runner.enqueueAll(msg.items, msg.tweetUrl);
        runner.processQueue('enqueue').catch(() => {}); // fire and forget; updates stream back
        let authorized = true;
        let authUnknown = false;
        try {
          const st = await withTimeout(Telegram.authState(), 8000, 'auth timeout');
          authorized = !!st?.authorized;
        } catch {
          authUnknown = true;
        }
        if (authUnknown) {
          // Don't falsely tell the user to log in when we just couldn't reach
          // Telegram. The stored session still tells us if they are signed in.
          const me = await Store.getMe().catch(() => null);
          if (me) authorized = true;
        }
        return { ...r, authorized: !!authorized };
      });
      return true;

    case 'RUN':
      // Fire-and-forget: reply immediately so the caller's message channel never
      // times out while a long download/upload runs. Progress streams via STATE.
      reply(sendResponse, () => {
        runner.processQueue('cmd').catch(() => {});
        return { started: true };
      });
      return true;

    case 'RETRY':
      reply(sendResponse, async () => {
        const r = await runner.retryItem(msg.id);
        return { ...r, queue: await runner.getQueue() };
      });
      return true;

    case 'RETRY_ALL':
      reply(sendResponse, async () => {
        const r = await runner.retryAll();
        return { ...r, queue: await runner.getQueue() };
      });
      return true;

    case 'REMOVE':
      reply(sendResponse, async () => {
        await runner.removeItem(msg.id);
        return { queue: await runner.getQueue() };
      });
      return true;

    case 'CLEAR_DONE':
      reply(sendResponse, async () => {
        await runner.clearDone();
        return { queue: await runner.getQueue() };
      });
      return true;

    case 'RESET':
      // Drop the live Telegram client and the in-memory queue so a panel reset
      // really resets: otherwise this worker (the single writer of `queue`, and
      // holder of the live GramJS client) re-persists its queue on the next
      // heartbeat and the "cleared" session comes back.
      reply(sendResponse, async () => {
        await Telegram.logout().catch(() => {});
        await runner.clearAll();
        return { ok: true };
      });
      return true;

    default:
      return false;
  }
});

/* -------------------------------- startup -------------------------------- */

// If the extension/offscreen was just (re)created while items were queued, pick
// them up immediately. `working` items left over from a killed offscreen are
// repaired to pending by the runner on the first run, so they trigger a run too.
(async () => {
  try {
    const q = await runner.getQueue();
    if (q.some((it) => it.state === 'pending' || it.state === 'working')) {
      runner.processQueue('startup').catch(() => {});
    } else {
      broadcastState(q);
    }
  } catch {
    /* ignore */
  }
})();
