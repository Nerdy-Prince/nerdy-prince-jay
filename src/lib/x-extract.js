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

export function extractIdFromUrl(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// react-tweet's public token derivation.
function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

// Pick the largest mp4 among variants, ignoring HLS (.m3u8).
function bestMp4(variants = []) {
  const mp4s = (variants || []).filter(
    (v) => v && /video\/mp4/.test(v.type || '') && (v.src || v.url),
  );
  if (!mp4s.length) return null;
  const bitrate = (v) => parseInt(v.bitrate || '0', 10) || 0;
  const dims = (v) => {
    const m = String(v.src || v.url || '').match(/\/(\d+)x(\d+)\//);
    return m ? parseInt(m[1], 10) * parseInt(m[2], 10) : 0;
  };
  mp4s.sort((a, b) => bitrate(b) - bitrate(a) || dims(b) - dims(a));
  return mp4s[0].src || mp4s[0].url;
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
async function fromSyndication(tweetId) {
  const url = `${SYNDICATION}?id=${tweetId}&token=${syndicationToken(tweetId)}&lang=en&omit_script=1`;
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) throw new Error(`syndication ${res.status}`);
  const data = await res.json();
  if (!data || !data.id_str) return [];

  const out = [];
  const collect = (m) => {
    if (!m) return;
    const variants = m.video_info?.variants || [];
    const src = bestMp4(variants);
    if (src && (m.type === 'animated_gif' || m.type === 'video')) {
      out.push({
        url: src,
        type: m.type === 'animated_gif' ? 'gif' : 'video',
        width: m.original_info?.width || null,
        height: m.original_info?.height || null,
        poster: m.media_url_https || m.media_url || null,
      });
    }
    if (Array.isArray(m.variants)) {
      const s = bestMp4(m.variants);
      if (s) {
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
  return out;
}

// ---------- source 3: fxtwitter ----------
async function fromFxTwitter(tweetId) {
  const res = await fetch(`${FXTWITTER}/status/${tweetId}`, { credentials: 'omit' });
  if (!res.ok) throw new Error(`fxtwitter ${res.status}`);
  const data = await res.json();
  const t = data?.tweet;
  if (!t?.media) return [];

  const out = [];
  const push = (m, fallbackType) => {
    if (!m) return;
    const src = m.url || bestMp4(m.variants);
    if (!src) return;
    out.push({
      url: src,
      type: m.type === 'gif' || isGifUrl(src) ? 'gif' : fallbackType || 'video',
      width: m.width || null,
      height: m.height || null,
      poster: m.thumbnail_url || null,
    });
  };
  (t.media.videos || []).forEach((m) => push(m, 'video'));
  (t.media.animated_gifs || []).forEach((m) => push(m, 'gif'));
  (t.media.all || []).forEach((m) => {
    if (m && (m.url || m.variants)) push(m, /gif/i.test(m.type || '') ? 'gif' : 'video');
  });
  return out;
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
    try {
      results.push(
        ...(await withTimeout(fromSyndication(tweetId), 6000)).map((m) => ({ ...m, source: 'syndication' })),
      );
    } catch (e) {
      /* ignore */
    }
    if (!results.some((m) => m.url)) {
      try {
        results.push(
          ...(await withTimeout(fromFxTwitter(tweetId), 6000)).map((m) => ({ ...m, source: 'fxtwitter' })),
        );
      } catch (e) {
        /* ignore */
      }
    }
  }

  return finish(results, tweetId);
}

// A network fallback must never be able to hang the click; bound every attempt.
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('extract timeout')), ms)),
  ]);
}

// De-dup by the actual video id, so the same clip from the DOM (a different
// resolution/variant) and syndication collapses into ONE entry. Without this
// one click queued the same GIF two or three times. Among copies of the same
// video we keep the best: prefer a real gif, then the DOM source, then the
// highest resolution.
function finish(results, tweetId) {
  const videoIdOf = (u) => {
    const m = String(u).match(/(?:amplify_video|tweet_video|ext_tw_video)\/(\d+)/);
    return m ? m[1] : null;
  };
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
