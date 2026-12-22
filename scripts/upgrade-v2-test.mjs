// Upgrade regression tests (v1.7.0):
//   1. Quote tweets whose media lives inside a nested <article> are found via
//      targetTweetUrlOf() and domCandidatesDeep(), and an outer/inner article
//      whose video sits outside the inner article still gets a target id.
//   2. The extractor merges syndication + fxtwitter in parallel (a 403 on
//      syndication never blocks fxtwitter), reads the 2026 fxtwitter shape
//      (formats/variants/content_type/thumbnail_url), and follows `quote` /
//      `quoted_tweet` for pure quote tweets.
//   3. BRIDGE_GIFS in the service worker does NOT call sidePanel.open(), so
//      one-click works with the panel closed and never pops it open.
//   4. The offscreen startup resumes leftover `working` items from a killed
//      worker (not just `pending`).
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { extractMediaFromTweet } from '../src/lib/x-extract.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 1. quote-tweet DOM helpers (mirrored from content/x.js) ---------- */
{
  // Extract the real pure helper functions from src/content/x.js to make sure
  // the test cannot drift from production. We strip the IIFE wrapper and
  // evaluate the discovery helpers in a JSDOM window.
  const src = readFileSync('src/content/x.js', 'utf8');
  const html = `<!doctype html><html><body>
    <article id="outer">
      <a href="/Lancer/status/111"><time>2h</time></a>
      <p>look at this</p>
      <article id="inner">
        <a href="/Lilith/status/222"><time>5h</time></a>
        <div data-testid="videoComponent">
          <video poster="https://pbs.twimg.com/amplify_video_thumb/222/img/x.jpg">
            <source src="https://video.twimg.com/amplify_video/999/vid/avc1/640x360/m.mp4">
          </video>
        </div>
      </article>
    </article>
    <article id="outer2">
      <a href="/Lancer/status/333"><time>2h</time></a>
      <article id="inner2">
        <a href="/Lilith/status/444"><time>5h</time></a>
      </article>
      <video poster="https://pbs.twimg.com/amplify_video_thumb/444/img/x.jpg">
        <source src="https://video.twimg.com/amplify_video/444/vid/avc1/640x360/q.mp4">
      </video>
    </article>
  </body></html>`;
  const dom = new JSDOM(html, { url: 'https://x.com/Lancer/status/111' });
  const { window } = dom;
  // Evaluate only the discovery block from x.js (before the icons/styles).
  const start = src.indexOf('function outermostArticleOf');
  const end = src.indexOf('/* --------------------------------- icons');
  assert.ok(start > 0 && end > start, 'discovery helper block present in x.js');
  const helpersCode = src.slice(start, end);
  const run = new Function('document', 'location', helpersCode + `
    function ownVideosOf(article) {
      return [...article.querySelectorAll('video')].filter((v) => v.closest('article') === article);
    }
    return { tweetUrlOf, targetTweetUrlOf, domCandidatesOf, domCandidatesDeep };
  `);
  const H = run(window.document, window.location);
  const outer = window.document.getElementById('outer');
  const inner = window.document.getElementById('inner');
  const outer2 = window.document.getElementById('outer2');

  assert.equal(H.tweetUrlOf(outer), 'https://x.com/i/status/111', 'outer own tweet id');
  assert.equal(H.tweetUrlOf(inner), 'https://x.com/i/status/222', 'quoted tweet id');
  assert.equal(H.targetTweetUrlOf(outer), 'https://x.com/i/status/222', 'pure quote targets the inner tweet');
  assert.equal(H.targetTweetUrlOf(inner), 'https://x.com/i/status/222', 'inner article targets itself');
  assert.equal(H.targetTweetUrlOf(outer2), 'https://x.com/i/status/333', 'outer tweet that owns its own video still targets itself even with a nested quote id');
  assert.equal(H.domCandidatesOf(outer).length, 0, 'outer owns no candidate');
  assert.equal(H.domCandidatesDeep(outer).length, 1, 'deep harvest finds quoted video');
  assert.equal(
    H.domCandidatesDeep(outer2)[0].url,
    'https://video.twimg.com/amplify_video/444/vid/avc1/640x360/q.mp4',
    'deep harvest finds video even when it sits outside the nested article',
  );
  console.log('  ✓ pure quote tweets target the inner tweet and find its video in the DOM');
}

/* ---------- 2. extractor: parallel endpoints + 2026 fxtwitter shape + quote ---------- */
{
  // (a) syndication 403 must NOT block fxtwitter, and the 2026 shape parses.
  globalThis.fetch = async (url) => {
    if (String(url).includes('syndication')) {
      return { ok: false, status: 403, async json() { return { error: 'Forbidden' }; } };
    }
    return {
      ok: true,
      async json() {
        return {
          code: 200,
          message: 'OK',
          tweet: {
            id: '42',
            media: {
              all: [
                {
                  url: 'https://video.twimg.com/amplify_video/77/vid/avc1/720x1280/b.mp4?tag=29',
                  thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
                  width: 720,
                  height: 1280,
                  format: 'video/mp4',
                  type: 'video',
                  formats: [
                    { url: 'https://video.twimg.com/amplify_video/77/pl/x.m3u8', container: 'm3u8' },
                    { url: 'https://video.twimg.com/amplify_video/77/vid/avc1/320x568/s.mp4', bitrate: 632000, container: 'mp4' },
                    { url: 'https://video.twimg.com/amplify_video/77/vid/avc1/720x1280/b.mp4?tag=29', bitrate: 2176000, container: 'mp4' },
                  ],
                  variants: [
                    { url: 'https://video.twimg.com/amplify_video/77/pl/x.m3u8', content_type: 'application/x-mpegURL', bitrate: 0 },
                    { url: 'https://video.twimg.com/amplify_video/77/vid/avc1/720x1280/b.mp4?tag=29', content_type: 'video/mp4', bitrate: 2176000 },
                  ],
                },
              ],
            },
          },
        };
      },
    };
  };
  const r = await extractMediaFromTweet('https://x.com/i/status/42');
  assert.equal(r.length, 1, 'fxtwitter works even when syndication returns 403');
  assert.ok(r[0].url.includes('720x1280/b.mp4'), 'highest bitrate mp4 chosen');
  assert.equal(r[0].width, 720, 'width from fxtwitter payload');
  assert.equal(r[0].height, 1280, 'height from fxtwitter payload');
  console.log('  ✓ syndication 403 does not block extraction; 2026 fxtwitter shape parsed');

  // (b) pure quote tweet: outer has no media, fxtwitter nests it under `quote`.
  globalThis.fetch = async (url) => {
    if (String(url).includes('syndication')) {
      return { ok: true, async json() { return {}; } };
    }
    return {
      ok: true,
      async json() {
        return {
          tweet: {
            id: '900',
            quote: {
              id: '901',
              media: {
                videos: [
                  { url: 'https://video.twimg.com/amplify_video/901/vid/avc1/640x360/q.mp4', type: 'video', width: 640, height: 360 },
                ],
              },
            },
          },
        };
      },
    };
  };
  const rq = await extractMediaFromTweet('https://x.com/i/status/900');
  assert.equal(rq.length, 1, 'quoted tweet media extracted from tweet.quote');
  assert.ok(rq[0].url.includes('amplify_video/901'), 'quoted media url');
  console.log('  ✓ pure quote tweet media is extracted from fxtwitter `tweet.quote`');

  // (c) syndication quoted_tweet shape.
  globalThis.fetch = async (url) => {
    if (String(url).includes('syndication')) {
      return {
        ok: true,
        async json() {
          return {
            id_str: '1000',
            quoted_tweet: {
              id_str: '1001',
              mediaDetails: [
                {
                  type: 'animated_gif',
                  original_info: { width: 480, height: 270 },
                  media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/q.jpg',
                  video_info: {
                    variants: [
                      { type: 'video/mp4', bitrate: '832000', src: 'https://video.twimg.com/tweet_video/q.mp4' },
                    ],
                  },
                },
              ],
            },
          };
        },
      };
    }
    return { ok: false, status: 404 };
  };
  const rs = await extractMediaFromTweet('https://x.com/i/status/1000');
  assert.equal(rs.length, 1, 'syndication quoted_tweet media extracted');
  assert.equal(rs[0].type, 'gif', 'type gif preserved');
  console.log('  ✓ syndication `quoted_tweet` media is extracted');
}

/* ---------- 3. service worker never opens the side panel on BRIDGE_GIFS ---------- */
{
  const swSrc = readFileSync('src/background/service-worker.js', 'utf8');
  assert.ok(
    !/handleBridgeGif[\s\S]{0,1500}sidePanel\.open/.test(swSrc),
    'handleBridgeGif must not call sidePanel.open (no panel auto-open on one-click)',
  );
  const openCalls = [...swSrc.matchAll(/sidePanel\.open/g)].length;
  assert.equal(openCalls, 1, 'sidePanel.open only remains in the toolbar-icon click handler');
  console.log('  ✓ one-click never force-opens the side panel (works with it closed)');
}

/* ---------- 4. offscreen startup resumes leftover working items ---------- */
{
  const offSrc = readFileSync('src/offscreen/offscreen.js', 'utf8');
  assert.ok(
    /it\.state === 'pending' \|\| it\.state === 'working'/.test(offSrc),
    'offscreen startup triggers a run for leftover working items too',
  );
  console.log('  ✓ offscreen startup resumes leftover working items after a worker restart');
}

/* ---------- 5. parallel extractor returns in ~one round-trip ---------- */
{
  globalThis.fetch = async (url) => {
    await sleep(80);
    if (String(url).includes('syndication')) return { ok: false, status: 403 };
    return { ok: false, status: 404 };
  };
  const t0 = Date.now();
  await extractMediaFromTweet('https://x.com/i/status/1234567890123456789');
  const dt = Date.now() - t0;
  assert.ok(dt < 160, `parallel endpoints should finish in ~80ms, took ${dt}ms`);
  console.log(`  ✓ syndication + fxtwitter run in parallel (${dt}ms, not ~160ms)`);
}

console.log('\nUPGRADE-V2 TESTS PASSED');
