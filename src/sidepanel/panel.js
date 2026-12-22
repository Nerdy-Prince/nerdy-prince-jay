// Side panel controller — a thin VIEW.
//
// All the real work (Telegram session, downloading, uploading, the queue) lives
// in the persistent offscreen worker so it keeps running with the panel closed.
// This file only renders state and forwards user actions as messages.

const $ = (id) => document.getElementById(id);
const views = ['welcome', 'creds', 'login', 'hub'];

function show(view) {
  views.forEach((v) => ($(`view-${v}`).hidden = v !== view));
  window.scrollTo({ top: 0, behavior: 'auto' });
}

// A queued-but-not-signed-in state used to be invisible: the one-click button
// said ✓, the panel opened on the welcome screen, and nothing explained that the
// clip was parked. This banner fixes that on every view.
function updateLoginBanner() {
  const banner = $('login-banner');
  if (!banner) return;
  const waiting = queue.some((q) => q.state === 'pending' && /ورود|login/i.test(String(q.detail || '')));
  const active = queue.filter((q) => q.state === 'pending' || q.state === 'working').length;
  const showBanner = waiting || (active > 0 && meMissing);
  banner.hidden = !showBanner;
}
let meMissing = false;

/* ----------------------------- toasts ----------------------------- */
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 320);
  }, 3800);
}

/* ------------------------- messaging to worker ------------------------- */
// Send a command to the offscreen worker (routed through the service worker).
// Never hangs: callback + timeout, like the content script uses.
function call(type, extra = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('TIMEOUT'));
    }, timeoutMs);
    try {
      chrome.runtime.sendMessage({ type, ...extra }, (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'runtime error'));
        else if (resp && resp.ok === false) reject(new Error(resp.message || resp.error || 'error'));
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

/* --------------------------- queue render --------------------------- */
let queue = [];

const STATE_ORDER = { working: 0, pending: 1, error: 2, done: 3 };
function sortedQueue() {
  return [...queue].sort((a, b) => {
    const s = (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9);
    if (s !== 0) return s;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}

function renderQueue() {
  const list = $('queue-list');
  const doneCount = queue.filter((q) => q.state === 'done').length;
  const activeCount = queue.length - doneCount;

  const bar = $('queue-toolbar');
  if (bar) {
    bar.hidden = queue.length === 0;
    // Include errored items in the "in progress" count so a failed item is
    // never invisible in the toolbar (it used to read "0 انجام‌شده").
    $('queue-count').textContent = activeCount
      ? `${activeCount} در جریان${doneCount ? ` · ${doneCount} انجام‌شده` : ''}`
      : `${doneCount} انجام‌شده`;
    $('btn-clear-done').hidden = doneCount === 0;
    const retryBtn = $('btn-retry-all');
    if (retryBtn) retryBtn.hidden = !queue.some((q) => q.state === 'error');
  }

  list.innerHTML = '';
  $('queue-empty').hidden = queue.length > 0;
  updateLoginBanner();

  // Keep keyboard focus across live progress re-renders (the list rebuilds on
  // every STATE broadcast; without this, the focused button disappears while
  // you are tabbing/clicking on it).
  const focusId = document.activeElement?.closest?.('.q-item')?.dataset?.id || null;
  const focusClass = document.activeElement?.className || null;

  const items = sortedQueue();
  let lastGroup = null;
  items.forEach((item) => {
    const group = item.state === 'done' ? 'done' : 'active';
    if (group === 'done' && lastGroup !== 'done') {
      const sep = document.createElement('li');
      sep.className = 'q-sep';
      sep.textContent = 'انجام‌شده‌ها';
      list.appendChild(sep);
    }
    lastGroup = group;

    const li = document.createElement('li');
    li.dataset.id = item.id;
    li.className = `q-item q-${item.state}`;
    const canRetry = item.state === 'error' || item.state === 'pending';
    const showBar = item.state === 'working';
    // Build with nodes + textContent so a poster/url/label from X can never break
    // out of an attribute (innerHTML with interpolated URLs is an injection risk).
    const esc = (s) => String(s == null ? '' : s);
    const preview = document.createElement('div');
    preview.className = 'q-preview';
    preview.title = 'پیش‌نمایش';
    preview.tabIndex = 0;
    preview.setAttribute('role', 'button');
    preview.setAttribute('aria-label', 'پیش‌نمایش');
    if (item.poster) {
      const img = document.createElement('img');
      img.className = 'q-thumb';
      img.alt = '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.src = esc(item.poster);
      preview.appendChild(img);
    } else {
      const span = document.createElement('span');
      span.className = 'q-thumb q-thumb-empty';
      preview.appendChild(span);
    }
    if (item.url) {
      const vid = document.createElement('video');
      vid.className = 'q-hover';
      vid.muted = true;
      vid.loop = true;
      vid.playsInline = true;
      vid.preload = 'none';
      vid.src = esc(item.url);
      preview.appendChild(vid);
    }

    const body = document.createElement('div');
    body.className = 'q-body';
    const title = document.createElement('div');
    title.className = 'q-title';
    title.textContent = item.label || 'گیف X';
    if (item.tweetId) title.title = `توییت: ${item.tweetId}`;
    body.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'q-meta';
    meta.textContent = item.detail || '';
    body.appendChild(meta);
    if (showBar) {
      const bar = document.createElement('div');
      bar.className = 'q-bar';
      const fill = document.createElement('i');
      const pct = Math.max(0, Math.min(100, Math.round((item.progress || 0) * 100)));
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      body.appendChild(bar);
    }

    const actions = document.createElement('div');
    actions.className = 'q-actions';
    const stateEl = document.createElement('div');
    stateEl.className = `q-state ${item.state}`;
    stateEl.textContent = stateLabel(item.state);
    actions.appendChild(stateEl);
    if (canRetry) {
      const rbtn = document.createElement('button');
      rbtn.className = 'q-retry';
      rbtn.title = 'تلاش مجدد';
      rbtn.setAttribute('aria-label', 'تلاش مجدد');
      rbtn.textContent = '↻';
      rbtn.addEventListener('click', () => call('RETRY', { id: item.id }).catch(() => {}));
      actions.appendChild(rbtn);
    }
    const rm = document.createElement('button');
    rm.className = 'q-remove';
    rm.title = 'حذف';
    rm.setAttribute('aria-label', 'حذف');
    rm.textContent = '✕';
    rm.addEventListener('click', () => call('REMOVE', { id: item.id }).catch(() => {}));
    actions.appendChild(rm);

    li.append(preview, body, actions);
    wirePreview(li);
    list.appendChild(li);
  });

  // Restore focus to the same row's control after the rebuild.
  if (focusId && focusClass) {
    const row = [...list.children].find((el) => el.dataset?.id === focusId);
    row?.querySelector?.(`.${focusClass}`)?.focus?.();
  }
}

// Hover-to-play preview videos, lazily loaded so we don't fetch every clip.
function wirePreview(li) {
  const wrap = li.querySelector('.q-preview');
  const vid = li.querySelector('.q-hover');
  if (!wrap || !vid) return;
  let loaded = false;
  const load = () => {
    if (!loaded) {
      vid.load();
      loaded = true;
    }
    vid.play().catch(() => {});
  };
  const stop = () => {
    try {
      vid.pause();
      vid.currentTime = 0;
    } catch {
      /* ignore */
    }
  };
  wrap.addEventListener('mouseenter', load);
  wrap.addEventListener('mouseleave', stop);
  wrap.addEventListener('focusin', load);
  wrap.addEventListener('focusout', stop);
  wrap.addEventListener('click', () => {
    wrap.classList.toggle('playing');
    if (wrap.classList.contains('playing')) load();
    else stop();
  });
}

function stateLabel(s) {
  return { pending: 'در صف', working: 'در حال ارسال', done: '✓', error: 'خطا' }[s] || s;
}

async function refreshQueue() {
  try {
    const r = await call('STATE');
    if (Array.isArray(r?.queue)) {
      queue = r.queue;
      renderQueue();
      maybeAutoClose();
    }
  } catch {
    /* keep last known */
  }
}

/* ----------------------------- routing ----------------------------- */
// Called at boot: figures out where the user actually is in the flow.
async function route() {
  const creds = await getCreds();
  if (!creds?.apiId || !creds?.apiHash) return show('welcome');

  const me = await getMe();
  if (me) {
    renderAccount(me);
    show('hub');
    refreshCount();
    try {
      const r = await call('IS_AUTHORIZED');
      if (r && r.authorized === false) show('login');
    } catch {
      // Network hiccup — keep the hub, don't bounce the user to login.
    }
    return;
  }

  try {
    const r = await call('IS_AUTHORIZED');
    if (r?.authorized) {
      renderAccount(await getMe());
      show('hub');
      refreshCount();
    } else {
      show('login');
    }
  } catch {
    show('login');
  }
}

async function startWizard() {
  const creds = await getCreds();
  if (!creds?.apiId || !creds?.apiHash) {
    prefillCreds(creds);
    return show('creds');
  }
  await route();
}

/* ------------------- local reads (shared chrome.storage) ------------------ */
const KEYS = { CREDENTIALS: 'tg_credentials', ME: 'tg_me' };
async function getCreds() {
  return (await chrome.storage.local.get(KEYS.CREDENTIALS))[KEYS.CREDENTIALS] || null;
}
async function getMe() {
  const me = (await chrome.storage.local.get(KEYS.ME))[KEYS.ME] || null;
  meMissing = !me;
  return me;
}

function prefillCreds(creds) {
  if (!creds) return;
  if (creds.apiId && !$('inp-apiid').value) $('inp-apiid').value = creds.apiId;
  if (creds.apiHash && !$('inp-apihash').value) $('inp-apihash').value = creds.apiHash;
}

function renderAccount(me) {
  if (!me) return;
  const initials = (me.firstName?.[0] || '') + (me.lastName?.[0] || '') || 'NP';
  $('me-avatar').textContent = initials;
  $('me-name').textContent = [me.firstName, me.lastName].filter(Boolean).join(' ') || 'کاربر تلگرام';
  $('me-sub').textContent = me.username ? `@${me.username}` : me.phone || '';
}

async function refreshCount() {
  try {
    const r = await call('GET_COUNT');
    $('gif-count').textContent =
      r?.count == null ? '—' : Number(r.count).toLocaleString('fa');
  } catch {
    $('gif-count').textContent = '—';
  }
}

/* --------------------------- credentials --------------------------- */
$('btn-start').onclick = () => startWizard();

const loginBannerBtn = $('login-banner-btn');
if (loginBannerBtn) loginBannerBtn.onclick = () => startWizard();

document.querySelectorAll('[data-act="open-mytelegram"]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await chrome.tabs.create({ url: 'https://my.telegram.org/apps' });
    markGuide('apikeys');
  });
});

function markGuide(key) {
  document.querySelectorAll('#guide-creds > li').forEach((li) => {
    li.classList.toggle('active', li.dataset.key === key);
  });
}

document.querySelectorAll('[data-act="highlight"]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const target = btn.dataset.target;
    markGuide(target);
    const [tab] = await chrome.tabs.query({ url: 'https://my.telegram.org/*' });
    if (tab) {
      chrome.tabs.sendMessage(tab.id, { type: 'HIGHLIGHT', target }).catch(() => {});
      chrome.tabs.update(tab.id, { active: true });
    } else {
      toast('اول صفحهٔ my.telegram.org را باز کن', 'err');
    }
  });
});

$('btn-save-creds').onclick = async () => {
  const apiId = $('inp-apiid').value.trim();
  const apiHash = $('inp-apihash').value.trim();
  const st = $('creds-status');
  if (!/^\d{4,}$/.test(apiId)) {
    st.className = 'status err';
    st.textContent = 'api_id باید عدد باشد.';
    return;
  }
  if (apiHash.length < 30) {
    st.className = 'status err';
    st.textContent = 'api_hash درست به‌نظر نمی‌رسد.';
    return;
  }
  st.className = 'status ok';
  st.textContent = 'ذخیره شد ✓';
  await chrome.storage.local.set({ [KEYS.CREDENTIALS]: { apiId, apiHash } });
  setTimeout(() => show('login'), 450);
};

/* ------------------------------ login ------------------------------ */
$('btn-sendcode').onclick = async () => {
  const phone = $('inp-phone').value.trim();
  const st = $('phone-status');
  if (phone.replace(/\D/g, '').length < 8) {
    st.className = 'status err';
    st.textContent = 'شماره را با کد کشور وارد کن.';
    return;
  }
  st.className = 'status busy';
  st.textContent = 'در حال ارسال کد…';
  try {
    const { isCodeViaApp } = await call('SEND_CODE', { phone });
    $('ls-phone').hidden = true;
    $('ls-code').hidden = false;
    $('code-hint').textContent = isCodeViaApp
      ? 'کد به‌صورت پیام داخل خود تلگرام برایت آمد.'
      : 'کد از طریق پیام‌کوتاه برایت ارسال شد.';
  } catch (e) {
    st.className = 'status err';
    st.textContent = prettyError(e);
  }
};

$('btn-backphone').onclick = () => {
  $('ls-code').hidden = true;
  $('ls-phone').hidden = false;
  $('phone-status').textContent = '';
};

$('btn-submitcode').onclick = async () => {
  const code = $('inp-code').value.trim();
  const st = $('code-status');
  st.className = 'status busy';
  st.textContent = 'در حال بررسی…';
  try {
    const { me } = await call('SUBMIT_CODE', { code });
    await onLoggedIn(me);
  } catch (e) {
    if (/NEED_PASSWORD/.test(String(e.message || ''))) {
      $('ls-code').hidden = true;
      $('ls-password').hidden = false;
      st.textContent = '';
      return;
    }
    st.className = 'status err';
    st.textContent = prettyError(e);
  }
};

$('btn-submitpassword').onclick = async () => {
  const pwd = $('inp-password').value;
  const st = $('password-status');
  st.className = 'status busy';
  st.textContent = 'در حال ورود…';
  try {
    const { me } = await call('SUBMIT_PASSWORD', { password: pwd });
    await onLoggedIn(me);
  } catch (e) {
    st.className = 'status err';
    st.textContent = prettyError(e);
  }
};

async function onLoggedIn(me) {
  renderAccount(me);
  toast('به تلگرام وصل شدی ✅', 'ok');
  show('hub');
  refreshCount();
  await refreshQueue();
  call('RUN').catch(() => {});
}

/* ------------------------------- hub ------------------------------- */
$('btn-open-x').onclick = () => chrome.tabs.create({ url: 'https://x.com/home' });
$('btn-clear-done').onclick = () => call('CLEAR_DONE').catch(() => {});
const retryAllBtn = $('btn-retry-all');
if (retryAllBtn) retryAllBtn.onclick = () => call('RETRY_ALL').catch(() => {});

$('btn-add-url').onclick = () => addByUrl($('inp-tweeturl').value.trim());
$('inp-tweeturl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addByUrl($('inp-tweeturl').value.trim());
});

async function addByUrl(url) {
  if (!url) return;
  if (!/status\/\d+/.test(url)) {
    toast('لینک توییت معتبر نیست', 'err');
    return;
  }
  let domCandidates = [];
  try {
    // Prefer the active tab if it is X; otherwise the first X tab.
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    let tab =
      active && /^https:\/\/(x|twitter)\.com\//.test(active.url || '') ? active : null;
    if (!tab) {
      const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
      tab = tabs[0] || null;
    }
    if (tab?.id) {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'HARVEST_DOM', tweetUrl: url });
      if (Array.isArray(resp)) domCandidates = resp;
    }
  } catch {
    /* no X tab open — fine */
  }

  let media = [];
  try {
    media = await chrome.runtime.sendMessage({
      type: 'EXTRACT_TWEET',
      tweetUrl: url,
      domCandidates,
    });
  } catch {
    /* ignore */
  }
  if (!Array.isArray(media) || !media.length) {
    toast('گیفی در این توییت پیدا نشد', 'err');
    return;
  }
  await call('ENQUEUE', { items: media, tweetUrl: url }).catch((e) => toast(prettyError(e), 'err'));
  $('inp-tweeturl').value = '';
  await refreshQueue();
}

$('btn-logout').onclick = async () => {
  if (!confirm('از اکانت تلگرام خارج می‌شوی. مطمئنی؟')) return;
  await call('LOGOUT').catch(() => {});
  show('welcome');
  toast('خارج شدی');
};

$('btn-reset').onclick = async () => {
  if (!confirm('همهٔ تنظیمات و سشن پاک شود؟')) return;
  // Clearing storage alone is a lie: the offscreen worker holds the live GramJS
  // client and the in-memory queue, and it is the single writer of `queue`, so
  // it re-persists its queue on the next heartbeat. Ask it to drop everything
  // too, then clear storage and reload.
  await call('RESET').catch(() => {});
  await chrome.storage.local.clear();
  location.reload();
};

// settings
(async function initSettings() {
  const s = (await chrome.storage.local.get('settings')).settings || {};
  $('opt-autodelete').checked = s.autoDelete !== false;
  // The auto-close value must be READ back too, or the toggle always renders
  // off even when it is on (it was persisted but never restored).
  $('opt-autoclose').checked = s.autoClose === true;
})();
$('opt-autodelete').onchange = async () => {
  const s = (await chrome.storage.local.get('settings')).settings || {};
  s.autoDelete = $('opt-autodelete').checked;
  await chrome.storage.local.set({ settings: s });
};
$('opt-autoclose').onchange = async () => {
  const s = (await chrome.storage.local.get('settings')).settings || {};
  s.autoClose = $('opt-autoclose').checked;
  await chrome.storage.local.set({ settings: s });
};

/* --------------------------- live updates -------------------------- */
let autoCloseArmed = false; // true once the queue had work and then emptied
function maybeAutoClose() {
  const active = queue.filter((q) => q.state === 'pending' || q.state === 'working').length;
  if (active > 0) {
    autoCloseArmed = true;
    return;
  }
  // Queue just finished a run and the user asked the panel to close itself.
  if (autoCloseArmed) {
    autoCloseArmed = false;
    chrome.storage.local.get('settings').then(({ settings }) => {
      if (settings && settings.autoClose === true) {
        setTimeout(() => window.close(), 1500);
      }
    });
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.to && msg.to !== 'panel') return;
  if (msg.type === 'STATE' && Array.isArray(msg.queue)) {
    queue = msg.queue;
    renderQueue();
    maybeAutoClose();
    if (queue.some((q) => q.state === 'done')) refreshCount();
  } else if (msg.type === 'QUEUE_ADDED') {
    refreshQueue();
  }
});

/* ------------------------------ errors ----------------------------- */
function prettyError(e) {
  const m = String(e?.errorMessage || e?.message || e || '');
  const map = {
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
    OFFSCREEN_TIMEOUT: 'ورکر پس‌زمینه پاسخ نداد؛ دوباره تلاش کن.',
    TIMEOUT: 'ارتباط با ورکر قطع شد؛ دوباره تلاش کن.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m.replace(/^.*?: /, '').slice(0, 90);
}

/* ------------------------------ boot ------------------------------- */
(async function boot() {
  // Ask the service worker to spin up the offscreen worker right away.
  chrome.runtime.sendMessage({ type: 'ENSURE_OFFSCREEN' }).catch(() => {});
  await refreshQueue();
  await route();
  // Nudge the queue in case items are waiting (the offscreen worker also does
  // this on its own, so this is just a fast path when the panel is the opener).
  call('RUN').catch(() => {});
})();
