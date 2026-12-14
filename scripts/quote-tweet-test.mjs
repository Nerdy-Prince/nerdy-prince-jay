// Regression tests for video extraction on tweets that QUOTE (or link) another
// tweet with media.
//
// The bug: on X's current DOM a quoted tweet is rendered as a NESTED <article>
// inside the outer one, and the outer tweet's own media is a <video> whose src
// is a `blob:`. The old code asked the outer article for `querySelector('video')`
// and its first `/status/` link — so a quote-tweet's video was attributed to the
// OUTER tweet id, which has no media, and extraction came back empty
// («گیفی پیدا نشد»). These tests pin the corrected selection logic.
import assert from 'node:assert';
import { JSDOM } from 'jsdom';

// The exact selection logic the content script now uses. Kept in one place so a
// change to x.js must be mirrored here on purpose.
function helpers(win) {
  const tweetUrlOf = (article) => {
    if (!article) return null;
    const links = [...article.querySelectorAll('a[href*="/status/"]')].filter(
      (a) => a.closest('article') === article,
    );
    const link = links.find((a) => a.querySelector('time')) || links[0];
    if (!link) return null;
    const m = link.getAttribute('href').match(/^\/[^/]+\/status\/(\d+)/);
    return m ? `https://x.com/i/status/${m[1]}` : null;
  };
  const ownVideosOf = (article) =>
    [...article.querySelectorAll('video')].filter((v) => v.closest('article') === article);
  const ownAnimatedThumb = (article) =>
    [...article.querySelectorAll('img[src*="tweet_video_thumb"], img[src*="amplify_video_thumb"]')].some(
      (img) => img.closest('article') === article,
    );
  return { tweetUrlOf, ownVideosOf, ownAnimatedThumb };
}

/* ---------- 1. Outer tweet quotes a tweet that HAS the video ---------- */
{
  const html = `<!doctype html><html><body>
  <article id="outer">
    <a href="/Lancer/status/111"><time>2h</time></a>
    <p>look at this</p>
    <article id="inner">
      <a href="/Lilith/status/222"><time>5h</time></a>
      <video src="blob:https://x.com/xyz" poster="https://pbs.twimg.com/amplify_video_thumb/999/img/x.jpg">
        <source src="https://video.twimg.com/amplify_video/999/vid/avc1/570x344/m.mp4">
      </video>
    </article>
  </article>
  </body></html>`;
  const { document } = new JSDOM(html).window;
  const outer = document.getElementById('outer');
  const inner = document.getElementById('inner');
  const { tweetUrlOf, ownVideosOf } = helpers();

  // The outer tweet owns NO video; the inner (quoted) one owns it.
  assert.equal(ownVideosOf(outer).length, 0, 'outer tweet owns no video');
  assert.equal(ownVideosOf(inner).length, 1, 'quoted tweet owns the video');

  // The video's owner is the quoted tweet, so the button must use ITS id.
  const video = document.querySelector('video');
  const owner = video.closest('article');
  assert.equal(owner, inner, 'the video belongs to the nested (quoted) article');
  assert.equal(tweetUrlOf(owner), 'https://x.com/i/status/222', 'quoted tweet id is extracted');

  // And crucially the OUTER id must never be paired with the quoted media.
  assert.equal(tweetUrlOf(outer), 'https://x.com/i/status/111', 'outer own id still correct');
  console.log('  ✓ quote tweet: video is attributed to the quoted tweet, not the outer one');
}

/* ---------- 2. Outer tweet has its own video (the common case) ---------- */
{
  const html = `<!doctype html><html><body>
  <article id="a">
    <a href="/u/status/333"><time>1h</time></a>
    <video src="blob:https://x.com/y" poster="https://pbs.twimg.com/amplify_video_thumb/1/img/x.jpg">
      <source src="https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/v.mp4">
    </video>
  </article>
  </body></html>`;
  const { document } = new JSDOM(html).window;
  const a = document.getElementById('a');
  const { tweetUrlOf, ownVideosOf } = helpers();
  assert.equal(ownVideosOf(a).length, 1, 'the tweet owns its video');
  assert.equal(tweetUrlOf(a), 'https://x.com/i/status/333');
  console.log('  ✓ a tweet with its own video is unchanged');
}

/* ---------- 3. A reply that links another tweet (no nested article) ---------- */
{
  const html = `<!doctype html><html><body>
  <article id="a">
    <a href="/u/status/444"><time>1h</time></a>
    <img src="https://pbs.twimg.com/tweet_video_thumb/abc.jpg">
  </article>
  </body></html>`;
  const { document } = new JSDOM(html).window;
  const a = document.getElementById('a');
  const { tweetUrlOf, ownVideosOf, ownAnimatedThumb } = helpers();
  assert.equal(ownVideosOf(a).length, 0, 'no <video> yet');
  assert.equal(ownAnimatedThumb(a), true, 'own animated thumb detected for the inline fallback');
  assert.equal(tweetUrlOf(a), 'https://x.com/i/status/444');
  console.log('  ✓ animated-thumb oilback still works without a <video>');
}

/* ---------- 4. The quoted tweet's thumb must NOT trigger the outer fallback ---------- */
{
  const html = `<!doctype html><html><body>
  <article id="outer">
    <a href="/u/status/555"><time>1h</time></a>
    <p>quote below</p>
    <article id="inner">
      <a href="/v/status/666"><time>2h</time></a>
      <img src="https://pbs.twimg.com/tweet_video_thumb/inner.jpg">
    </article>
  </article>
  </body></html>`;
  const { document } = new JSDOM(html).window;
  const outer = document.getElementById('outer');
  const { ownAnimatedThumb } = helpers();
  assert.equal(ownAnimatedThumb(outer), false, 'outer does not claim the quoted thumb');
  console.log('  ✓ a quoted tweet’s thumbnail is not mistaken for the outer tweet’s media');
}

console.log('\nQUOTE-TWEET EXTRACTION TESTS PASSED');
