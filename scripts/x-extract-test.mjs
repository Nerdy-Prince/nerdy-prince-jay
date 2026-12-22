// Tests for the upgraded X extractor: DOM + syndication + fxtwitter fallbacks.
import assert from 'node:assert';

const { extractMediaFromTweet, fromDom, isGifUrl } = await import('../src/lib/x-extract.js');

// ---- 1) DOM candidates from content script are honoured first ----
const domCand = [
  { url: 'https://video.twimg.com/amplify_video/999/vid/avc1/640x360/clip.mp4', type: 'gif', width: 640, height: 360, poster: 'p.jpg' },
];
// syndication will fail, fxtwitter will fail → dom must still win
globalThis.fetch = async () => {
  throw new Error('no network');
};
const r1 = await extractMediaFromTweet('https://x.com/u/status/1888000000000000000', {
  domCandidates: domCand,
});
assert.equal(r1.length, 1, 'dom candidate used');
assert.equal(r1[0].source, 'dom');
assert.equal(r1[0].type, 'gif');
console.log('  ✓ DOM candidates are used and tagged');

// ---- 2) syndication with correct token derivation, gif + video merge ----
let capturedUrls = [];
globalThis.fetch = async (url) => {
  capturedUrls.push(String(url));
  if (String(url).includes('syndication')) {
    return {
      ok: true,
      async json() {
        return {
          id_str: '1888000000000000000',
          mediaDetails: [
            {
              type: 'animated_gif',
              original_info: { width: 498, height: 280 },
              media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/g.jpg',
              video_info: {
                variants: [
                  { type: 'application/x-mpegURL', src: 'https://video.twimg.com/x/playlist.m3u8' },
                  { type: 'video/mp4', bitrate: '256000', src: 'https://video.twimg.com/x/320x180/lo.mp4' },
                  { type: 'video/mp4', bitrate: '832000', src: 'https://video.twimg.com/x/498x280/hi.mp4' },
                ],
              },
            },
          ],
        };
      },
    };
  }
  throw new Error('unexpected ' + url);
};
const r2 = await extractMediaFromTweet('https://x.com/u/status/1888000000000000000');
const synUrl = capturedUrls.find((u) => u.includes('syndication')) || '';
assert.ok(/token=[a-z0-9]+/.test(synUrl), 'syndication uses a computed token, not "tweet": ' + synUrl);
assert.ok(!synUrl.includes('token=tweet'), 'must not use the broken token=tweet');
assert.equal(r2.length, 1);
assert.ok(r2[0].url.endsWith('498x280/hi.mp4'), 'highest bitrate chosen');
assert.equal(r2[0].type, 'gif');
console.log('  ✓ syndication: correct token + best mp4 + gif typing');

// ---- 3) fxtwitter fallback when syndication returns empty ----
globalThis.fetch = async (url) => {
  if (String(url).includes('syndication')) {
    return { ok: true, async json() { return {}; } };
  }
  if (String(url).includes('fxtwitter')) {
    return {
      ok: true,
      async json() {
        return {
          tweet: {
            id: '1888000000000000000',
            media: {
              videos: [
                { url: 'https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/v.mp4', type: 'video', width: 1280, height: 720 },
              ],
              animated_gifs: [
                { url: 'https://video.twimg.com/tweet_video/g.mp4', type: 'gif', width: 480, height: 270 },
              ],
            },
          },
        };
      },
    };
  }
  throw new Error('unexpected ' + url);
};
const r3 = await extractMediaFromTweet('https://x.com/u/status/1888000000000000000');
assert.equal(r3.length, 2, 'fxtwitter returns both media');
assert.equal(r3[0].type, 'gif', 'gif sorted first');
assert.equal(r3[0].source, 'fxtwitter');
console.log('  ✓ fxtwitter fallback + gif-first ordering');

// ---- 4) id extraction & gif url detection ----
const { extractIdFromUrl } = await import('../src/lib/x-extract.js');
assert.equal(extractIdFromUrl('https://x.com/a/status/123456789'), '123456789');
assert.equal(extractIdFromUrl('https://x.com/a'), null);
assert.ok(isGifUrl('https://video.twimg.com/tweet_video/x.mp4'));
assert.ok(!isGifUrl('https://video.twimg.com/amplify_video/x.mp4'));
console.log('  ✓ id extraction + gif url detection');

console.log('\nX EXTRACTOR TESTS PASSED');
