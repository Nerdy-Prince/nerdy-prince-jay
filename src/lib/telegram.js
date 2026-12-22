// All Telegram / MTProto logic. Runs inside the offscreen worker document.
//
// Flow to add a GIF to the user's saved-GIF collection with a real user account:
//   1. Send the clip to our own chat ("me") as a real animated document. This
//      yields a concrete Document with a valid access_hash + file_reference.
//   2. Read that Document off the sent message.
//   3. messages.SaveGif({ id: <InputDocument>, unsave:false }) -> the actual add.
//   4. Delete the temporary "me" message to keep chat clean.
//
// NOTE: calling messages.UploadMedia alone and then SaveGif fails with
// GIF_ID_INVALID, because UploadMedia's document reference cannot be reused.

import {
  TelegramClient,
  StringSession,
  Api,
  utils,
  computeCheck,
  CustomFile,
} from './gram-entry.js';
import { Store } from './store.js';
import { stripAudioFromMp4, mp4Info } from './mp4.js';

let client = null;
let creds = null; // { apiId, apiHash }
let pending = {}; // holds code hash etc. between wizard steps
let connecting = null; // single-flight connect promise

function withTimeout(promise, ms, message) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function newClient(sessionStr) {
  const session = new StringSession(sessionStr || '');
  const c = new TelegramClient(session, Number(creds.apiId), creds.apiHash, {
    connectionRetries: 3,
    retryDelay: 1000,
    requestRetries: 3,
    useWSS: true, // must be true: we are a browser (wss://…web.telegram.org)
    deviceModel: 'Nerdy Prince',
    systemVersion: 'Chrome Extension',
    appVersion: '1.0.0',
    langCode: 'fa',
    systemLangCode: 'fa',
    useIPV6: false,
    autoReconnect: true,
  });
  // Keep the offscreen console quiet: GramJS logs at INFO by default.
  try {
    c.setLogLevel('error');
  } catch {
    /* ignore */
  }
  return c;
}

// Drop the live client/socket. Used when a connection is wedged (hung upload,
// failed connect, timed-out authorization) so the next attempt starts fresh
// instead of queueing behind a dead sender forever.
export async function resetConnection() {
  const old = client;
  client = null;
  connecting = null;
  if (!old) return;
  // Best-effort: reject anything still waiting on the old sender so loops in
  // GramJS (upload retries, pending invokes) exit instead of leaking.
  try {
    const pending = old._sender?._pendingState?.values?.() || [];
    for (const st of pending) {
      try {
        st?.reject?.(new Error('CONNECT_RESET'));
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  try {
    await old.disconnect();
  } catch {
    /* ignore */
  }
  try {
    await old.destroy?.();
  } catch {
    /* ignore */
  }
}

// ---------- Connection / auth ----------

export function isConnected() {
  return !!client && !!client.connected;
}

export async function ensureConnected() {
  const c = await Store.getCredentials();
  if (!c?.apiId || !c?.apiHash) {
    throw new Error('NO_CREDENTIALS');
  }
  // Credentials changed → drop old client.
  if (client && (String(creds?.apiId) !== String(c.apiId) || creds?.apiHash !== c.apiHash)) {
    await resetConnection();
  }
  creds = c;
  if (connecting) return connecting;

  connecting = (async () => {
    const session = await Store.getSession();
    if (!client) {
      client = newClient(session);
    }
    const senderDead = client._sender && client._sender.userDisconnected;
    if (senderDead) {
      await resetConnection();
      client = newClient(session);
    }
    if (!client.connected) {
      const ok = await withTimeout(client.connect(), 15000, 'CONNECT_TIMEOUT');
      if (ok === false && !client.connected) {
        await resetConnection();
        throw new Error('CONNECT_FAILED');
      }
    }
    return client;
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

// Real authorization check that DISTINGUISHES "logged out" from "network
// blip". GramJS's built-in `checkAuthorization()` swallows every error and
// returns false — so a slow/offline socket looked like "not logged in" and
// parked the queue as «منتظر ورود به تلگرام» (and made the X button claim
// the user had to log in). Here:
//   - auth errors -> false
//   - transport/timeout errors -> thrown (caller retries later)
export async function authState() {
  let c;
  try {
    c = await ensureConnected();
  } catch (e) {
    const msg = String(e?.errorMessage || e?.message || e || '');
    // Missing API credentials → user must complete onboarding; NOT a network
    // problem, so do not trigger the auto-retry loop.
    if (/NO_CREDENTIALS/.test(msg)) return { authorized: false };
    throw e;
  }
  try {
    await withTimeout(c.invoke(new Api.updates.GetState()), 12000, 'CONNECT_TIMEOUT');
    return { authorized: true };
  } catch (e) {
    const msg = String(e?.errorMessage || e?.message || e || '');
    if (
      /AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_INVALID/i.test(
        msg,
      )
    ) {
      return { authorized: false };
    }
    // Anything else is a transport problem, not a logout.
    await resetConnection();
    throw e;
  }
}

export async function isAuthorized() {
  const r = await authState();
  return r.authorized;
}

// Step 1 of login: request an OTP for the phone number.
export async function sendLoginCode(phoneNumber) {
  await ensureConnected();
  const { phoneCodeHash, isCodeViaApp } = await withTimeout(
    client.sendCode({ apiId: Number(creds.apiId), apiHash: creds.apiHash }, phoneNumber),
    20000,
    'اتصال به تلگرام طول کشید',
  );
  pending.phoneNumber = phoneNumber;
  pending.phoneCodeHash = phoneCodeHash;
  return { isCodeViaApp };
}

// Step 2: submit the OTP. May throw NEED_PASSWORD (2FA).
export async function submitLoginCode(code) {
  await ensureConnected();
  try {
    await withTimeout(
      client.invoke(
        new Api.auth.SignIn({
          phoneNumber: pending.phoneNumber,
          phoneCodeHash: pending.phoneCodeHash,
          phoneCode: String(code).trim(),
        }),
      ),
      20000,
      'اتصال به تلگرام طول کشید',
    );
  } catch (err) {
    const msg = err?.errorMessage || err?.message || '';
    if (msg.includes('SESSION_PASSWORD_NEEDED')) {
      const e = new Error('NEED_PASSWORD');
      e.code = 'NEED_PASSWORD';
      throw e;
    }
    throw err;
  }
  return finalizeLogin();
}

// Step 3 (optional): 2FA password.
export async function submitPassword(password) {
  await ensureConnected();
  const pwd = await withTimeout(client.invoke(new Api.account.GetPassword()), 20000, 'اتصال به تلگرام طول کشید');
  const check = await computeCheck(pwd, password);
  await withTimeout(
    client.invoke(new Api.auth.CheckPassword({ password: check })),
    20000,
    'اتصال به تلگرام طول کشید',
  );
  return finalizeLogin();
}

async function finalizeLogin() {
  const me = await withTimeout(client.getMe(), 20000, 'اتصال به تلگرام طول کشید');
  const info = {
    id: String(me.id),
    firstName: me.firstName || '',
    lastName: me.lastName || '',
    username: me.username || '',
    phone: me.phone || '',
  };
  await Store.saveSession(client.session.save());
  await Store.saveMe(info);
  pending = {};
  return info;
}

export async function logout() {
  try {
    if (client?.connected) await withTimeout(client.invoke(new Api.auth.LogOut()), 8000, 'timeout');
  } catch {
    /* ignore */
  }
  await resetConnection();
  await Store.clearSession();
  await Store.clearMe();
}

// ---------- GIF upload + save ----------

/**
 * Add an mp4 "gif" to the user's Telegram saved-GIF collection.
 *
 * The thing that makes an upload a GIF (not a video) is DocumentAttributeAnimated.
 * IMPORTANT: do NOT set `nosoundVideo` on the media — per the official schema,
 * "if set, the documentAttributeAnimated attribute will not be set even for
 * videos without audio", which strips the GIF-ness and makes SaveGif fail with
 * GIF_ID_INVALID. We still strip the audio track from the file itself so the
 * clip plays like a GIF.
 *
 *   1. Strip the audio track (like Telegram's own "remove sound" toggle).
 *   2. Send to our own chat as an animated document (Send/sendMedia), which
 *      registers it server-side and returns a real Document carrying the
 *      Animated attribute.
 *   3. messages.SaveGif({ id, unsave:false })  -> the actual add.
 *   4. messages.DeleteMessages -> clean up the temp message.
 */
export async function addGifToSaved(bytes, filename, opts = {}) {
  await ensureConnected();
  const auth = await authState();
  if (!auth.authorized) throw new Error('NOT_AUTHORIZED');

  const { width = 0, height = 0, onProgress, keepMessage = false, signal } = opts;
  const throwIfAborted = () => {
    if (signal?.aborted) throw new Error('USER_CANCELED');
  };

  // Strip the audio track so Telegram treats the clip as an animation/GIF.
  let data = bytes;
  let hadAudio = false;
  let info = { duration: 0, width: 0, height: 0 };
  try {
    const res = stripAudioFromMp4(bytes);
    data = res.bytes;
    hadAudio = res.stripped;
    info = mp4Info(bytes) || info;
  } catch {
    /* if parsing fails, send the original bytes */
  }

  const w = Number(width) || Number(info.width) || 0;
  const h = Number(height) || Number(info.height) || 0;
  const duration = Number.isFinite(Number(info.duration)) ? Math.round(Number(info.duration)) : 0;

  const custom = new CustomFile(filename, data.length, '', data);

  // 1) Upload the raw bytes. A few parallel workers speed up larger clips;
  //    small GIFs stay on 1. Bounded so a stalled upload part cannot hang the
  //    item forever (the queue runner ALSO has a progress watchdog).
  const workers = data.length > 1024 * 1024 ? 4 : 1;
  throwIfAborted();
  const fileHandle = await withTimeout(
    client.uploadFile({
      file: custom,
      workers,
      onProgress: (p) => {
        if (signal?.aborted) throw new Error('USER_CANCELED');
        onProgress?.(Math.min(0.8, p * 0.8));
      },
    }),
    480000,
    'آپلود طول کشید',
  );
  throwIfAborted();

  // 2) Build the media as an ANIMATION. The attributes are what make it a GIF:
  //    Video (dimensions) + Filename + Animated. NO nosoundVideo flag.
  const attributes = [
    new Api.DocumentAttributeVideo({
      w,
      h,
      duration,
      roundMessage: false,
      supportsStreaming: true,
      nosound: true,
    }),
    new Api.DocumentAttributeFilename({ fileName: filename }),
    new Api.DocumentAttributeAnimated(), // <- this is what makes it a GIF
  ];

  const media = new Api.InputMediaUploadedDocument({
    file: fileHandle,
    mimeType: 'video/mp4',
    attributes,
    // NOTE: forceFile false, and crucially NO nosoundVideo (it strips Animated).
  });

  // 3) Send to self so the server registers it as an animation and returns a
  //    real Document with the Animated attribute.
  throwIfAborted();
  const message = await withTimeout(
    client.sendFile('me', {
      file: media,
      forceDocument: false,
      workers: 1,
    }),
    120000,
    'آپلود طول کشید',
  );
  onProgress?.(0.92);

  const doc = message?.media?.document;
  if (!doc) throw new Error('UPLOAD_FAILED');

  // 4) The actual "add to saved GIFs" call, using the real animated document.
  const inputDoc = utils.getInputDocument(doc);
  throwIfAborted();
  await withTimeout(
    client.invoke(new Api.messages.SaveGif({ id: inputDoc, unsave: false })),
    30000,
    'آپلود طول کشید',
  );
  onProgress?.(0.98);

  // 5) Clean up the temp message (best-effort).
  if (!keepMessage && message?.id) {
    try {
      await withTimeout(
        client.invoke(new Api.messages.DeleteMessages({ revoke: true, id: [message.id] })),
        15000,
        'timeout',
      );
    } catch {
      /* harmless if it stays */
    }
  }

  onProgress?.(1);
  return { added: true, strippedAudio: hadAudio };
}

export async function getSavedGifCount() {
  try {
    await ensureConnected();
    const res = await withTimeout(
      client.invoke(new Api.messages.GetSavedGifs({ hash: 0 })),
      12000,
      'CONNECT_TIMEOUT',
    );
    return res?.gifs?.length ?? 0;
  } catch {
    return null;
  }
}
