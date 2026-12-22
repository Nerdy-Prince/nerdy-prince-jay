// Extract the best-quality animated media URL from an X/Twitter post.
//
// X "GIFs" are silent mp4 loops on video.twimg.com. We try several sources, in
// order, and merge whatever each one finds:
//   1. DOM candidates harvested by the content script (runs on the real page).
//   2. The public syndication API (works without auth for most public tweets).
//   3. The public fxtwitter API as a resilient fallback.
// The highest-bitrate mp4 variant is always chosen.

const SYNDICATION = 'https://cdn.syndication.twimg.com/tweet-result';
const FXTWITTER = 'https://api.fxtwitter.com';

// Accept query-string status URLs too (e.g. ?status/123 or /i/web/status/123).
export function extractIdFromUrl(url) {
  try {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const m = path.match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  } catch {
    const s = String(url || '');
    const m = s.match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }
}

// react-tweet's public token derivation.
function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

// Pick the largest mp4 among variants, ignoring HLS (.m3u8).
function bestMp4(variants = []) {
  const mp4s = (variants || []).filter((v) => {
    if (!v || !(v.src || v.url)) return false;
    if (v.type && /video\/mp4/.test(v.type)) return true;
    if (v.content_type && /video\/mp4/.test(v.content_type)) return true;
    if (v.container && /mp4/i.test(v.container)) return true;
    return /\.mp4(?:[?#&]|$)/i.test(v.src || v.url) && !/m3u8/i.test(v.src || v.url);
  });
  if (!mp4s.length) return null;
  const bitrate = (v) => parseInt(v.bitrate || '0', 10) || 0;
  const dims = (v) => {
    const m = String(v.src || v.url || '').match(/\/(\d+)x(\d+)\//);
    return m ? parseInt(m[1], 10) * parseInt(m[2], 10) : 0;
  };
  mp4s.sort((a, b) => bitrate(b) - bitrate(a) || dims(b) - dims(a));
  return mp4s[0].src || mp4s[0].url;
}

// Normalize media from fxtwitter / syndication shapes into { url, type, w, h, poster, hasVideo }.
// Handles both the 2026 fxtwitter shape (url/format/thumbnail_url/formats/variants,
// `videos` + `animated_gifs` + `all`) and the older Twitter-style shape.
function mediaEntryFromFx(m, fallbackType) {
  if (!m) return null;
  const src =
    (m.url && (!m.format || /video|mp4/i.test(m.format)) && !/\.jpg|\.jpeg|\.png|\.webp/i.test(m.url) ? m.url : null) ||
    bestMp4(m.variants) ||
    bestMp4(m.formats) ||
    (m.url && /\.mp4/i.test(m.url) ? m.url : null);
  if (!src) return null;
  const isGif = m.type === 'gif' || m.type === 'animated_gif' || isGifUrl(src);
  return {
    url: src,
    type: isGif ? 'gif' : fallbackType || 'video',
    width: m.width || m.original_info?.width || null,
    height: m.height || m.original_info?.height || null,
    poster: m.thumbnail_url || m.poster || m.media_url_https || null,
  };
}

// New-style tweet_video ids are alphanumeric (e.g. HD57eE8bgAALju1), older ones
// numeric. Match both so dedupe works across every clip on X.
const VIDEO_ID_RE = /(?:amplify_video|tweet_video|ext_tw_video)\/([A-Za-z0-9_-]+)/;

export function videoIdOf(url) {
  const m = String(url || '').match(VIDEO_ID_RE);
  return m ? m[1] : null;
}

export function isGifUrl(url) {
  return /tweet_video/.test(url || '');
}

// ---------- source 1: DOM (from the content script) ----------
export function fromDom(scope) {
  const root = scope || (typeof document !== 'undefined' ? document : null);
  if (!root) return [];
  const out = [];
  root.querySelectorAll('video').forEach((v) => {
    const cands = new Set();
    const add = (u) => {
      if (u && !u.startsWith('blob:') && !u.startsWith('data:')) cands.add(u);
    };
    add(v.getAttribute('src'));
    add(v.src);
    add(v.currentSrc);
    v.querySelectorAll('source').forEach((s) => add(s.getAttribute('src')));
    for (const u of cands) {
      if (/video\.twimg\.com/.test(u)) {
        out.push({
          url: u,
          type: isGifUrl(u) ? 'gif' : 'video',
          width: v.videoWidth || null,
          height: v.videoHeight || null,
          poster: v.poster || v.getAttribute('poster') || null,
        });
      }
    }
  });
  return out;
}

// ---------- source 2: syndication ----------
function collectSyndicationMedia(data) {
  const out = [];
  const seen = new Set();
  const collect = (m) => {
    if (!m) return;
    const variants = m.video_info?.variants || [];
    if (variants.length && (m.type === 'animated_gif' || m.type === 'video' || !m.type)) {
      const src = bestMp4(variants);
      if (src && !seen.has(src)) {
        seen.add(src);
        out.push({
          url: src,
          type: m.type === 'animated_gif' ? 'gif' : isGifUrl(src) ? 'gif' : 'video',
          width: m.original_info?.width || null,
          height: m.original_info?.height || null,
          poster: m.media_url_https || m.media_url || null,
        });
      }
    }
    // Newer syndication shape puts variants directly on the media object.
    if (Array.isArray(m.variants) && m.variants.length) {
      const s = bestMp4(m.variants);
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push({
          url: s,
          type: isGifUrl(s) ? 'gif' : 'video',
          width: null,
          height: null,
          poster: m.thumbnail_url || null,
        });
      }
    }
  };

  collect(data.video);
  if (Array.isArray(data.mediaDetails)) data.mediaDetails.forEach(collect);
  const ee = data.entities?.media || data.extended_entities?.media;
  if (Array.isArray(ee)) ee.forEach(collect);
  // A quote tweet's inner media lives nested under quoted_tweet / quoted_status.
  const quoted = data.quoted_tweet || data.quoted_status;
  if (quoted) out.push(...collectSyndicationMedia(quoted));
  return out;
}

async function fromSyndication(tweetId) {
  const url = `${SYNDICATION}?id=${tweetId}&token=${syndicationToken(tweetId)}&lang=en&omit_script=1`;
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error(`syndication ${res.status}`);
  const data = await res.json();
  if (!data || (!data.id_str && !data.id)) return [];
  return collectSyndicationMedia(data);
}

// ---------- source 3: fxtwitter ----------
// fxtwitter exposes quote tweets under `tweet.quote`; when the outer tweet has
// no media of its own (a pure quote), its media is only reachable there.
function collectFxMedia(t) {
  const out = [];
  const seen = new Set();
  const push = (m, fallbackType) => {
    const e = mediaEntryFromFx(m, fallbackType);
    if (!e || seen.has(e.url)) return;
    seen.add(e.url);
    out.push(e);
  };
  if (!t) return out;
  const media = t.media;
  if (media) {
    (media.videos || []).forEach((m) => push(m, 'video'));
    (media.animated_gifs || []).forEach((m) => push(m, 'gif'));
    (media.gifs || []).forEach((m) => push(m, 'gif'));
    (media.all || []).forEach((m) => {
      if (m && (m.url || m.variants || m.formats)) push(m, /gif/i.test(m.type || m.format || '') ? 'gif' : 'video');
    });
  }
  if (t.quote) out.push(...collectFxMedia(t.quote));
  return out;
}

async function fromFxTwitter(tweetId) {
  const res = await fetch(`${FXTWITTER}/status/${tweetId}`, { credentials: 'omit' });
  if (!res.ok) throw new Error(`fxtwitter ${res.status}`);
  const data = await res.json();
  return collectFxMedia(data?.tweet);
}

/**
 * @param {string} tweetUrl
 * @param {{ domCandidates?: Array, tweetId?: string }} [opts] media already found by the content script
 * @returns {Promise<Array<{url,type,width,height,poster,tweetId,source}>>}
 */
export async function extractMediaFromTweet(tweetUrl, opts = {}) {
  const tweetId = extractIdFromUrl(tweetUrl) || opts.tweetId || null;
  const results = [];

  if (Array.isArray(opts.domCandidates) && opts.domCandidates.length) {
    results.push(...opts.domCandidates.map((m) => ({ ...m, source: 'dom' })));
  }
  // Fast path: the page already handed us real video.twimg.com URLs. Return
  // them at once instead of blocking the click on a network round-trip that can
  // be slow or throttled — this is the whole point of harvesting the DOM.
  if (results.some((m) => m.url)) {
    return finish(results, tweetId);
  }
  if (tweetId) {
    // Run both public endpoints in parallel so a 403/slow syndication (common
    // nowadays) never delays the fxtwitter path, and merge whatever each finds.
    const [syn, fx] = await Promise.allSettled([
      withTimeout(fromSyndication(tweetId), 6000),
      withTimeout(fromFxTwitter(tweetId), 6000),
    ]);
    if (syn.status === 'fulfilled') {
      results.push(...syn.value.map((m) => ({ ...m, source: 'syndication' })));
    }
    if (fx.status === 'fulfilled') {
      results.push(...fx.value.map((m) => ({ ...m, source: 'fxtwitter' })));
    }
  }

  return finish(results, tweetId);
}

// A network fallback must never be able to hang the click; bound every attempt.
// Clear the timer when the promise settles so no stray timer stays alive.
function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error('extract timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// De-dup by the actual video id, so the same clip from the DOM (a different
// resolution/variant) and syndication collapses into ONE entry. Without this
// one click queued the same GIF two or three times. Among copies of the same
// video we keep the best: prefer a real gif, then the DOM source, then the
// highest resolution.
function finish(results, tweetId) {
  const resOf = (u) => {
    const m = String(u).match(/\/(\d+)x(\d+)\//);
    return m ? parseInt(m[1], 10) * parseInt(m[2], 10) : 0;
  };
  const srcPriority = { dom: 3, syndication: 2, fxtwitter: 1 };
  const score = (m) =>
    (m.type === 'gif' ? 100 : 0) +
    (srcPriority[m.source] || 0) * 10 +
    Math.min(9, Math.log10(1 + resOf(m.url)));

  const byKey = new Map();
  for (const m of results) {
    if (!m || !m.url) continue;
    // group by video id when we can read one; otherwise by resolution-less URL
    const k = videoIdOf(m.url) || String(m.url).split('?')[0];
    const prev = byKey.get(k);
    if (!prev || score(m) > score(prev)) byKey.set(k, m);
  }
  const media = [...byKey.values()];
  media.sort((a, b) => (a.type === 'gif' ? -1 : 1) - (b.type === 'gif' ? -1 : 1));
  return media.map((m) => ({ ...m, tweetId }));
}
