// Real-browser verification of the new ON-VIDEO control:
//   * a compact chip is injected INSIDE the video's shadow host, top-left
//   * it is NOT a full-width row (holder) when a <video> exists
//   * clicking the eye hides it and persists the choice (chrome.storage)
//   * a fresh tab honours the persisted "hidden" state
//   * it cannot be confused with Magpie (own colour, own corner, own aria)
import { chromium } from 'playwright-core';
import { join, dirname } from 'node:path'; import { existsSync, rmSync, mkdirSync } from 'node:fs'; import os from 'node:os';
import { fileURLToPath } from 'node:url';
const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PROFILE = '/tmp/np-overlay-verify';
const chromePath = join(os.homedir(), '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome');
rmSync(PROFILE, { recursive: true, force: true }); mkdirSync(PROFILE, { recursive: true });
const ctx = await chromium.launchPersistentContext(PROFILE, {
  executablePath: chromePath, headless: false,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--no-default-browser-check'],
});
let pass = 0, fail = 0;
const chk = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗ FAIL:', m); } };

const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 20000 });
const extId = new URL(sw.url()).host;

const html = `<!doctype html><html><body><article>
  <a href="/u/status/555"><time>t</time></a>
  <div data-testid="videoComponent" style="width:640px;height:360px">
    <video style="width:640px;height:360px" poster="https://pbs.twimg.com/tweet_video_thumb/A.jpg">
      <source src="https://video.twimg.com/tweet_video/555.mp4" type="video/mp4">
    </video>
  </div>
</article></body></html>`;

async function openX() {
  const p = await ctx.newPage();
  await p.route('https://x.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: html }));
  await p.route('https://cdn.syndication.twimg.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id_str: '555', mediaDetails: [] }) }));
  await p.route('https://api.fxtwitter.com/**', (r) => r.fulfill({ status: 404, body: 'no' }));
  await p.goto('https://x.com/u/status/555', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1500);
  return p;
}

// 1) below a <video> the control is an on-video shadow chip, not an inline row.
const xp = await openX();
chk(await xp.locator('.np-bridge-holder').count() === 0, 'no inline full-width row when a <video> exists');
const hostCount = await xp.locator('[data-np-bridge-host]').count();
chk(hostCount === 1, 'exactly one on-video shadow host injected');
chk(await xp.locator('.np-bridge-btn').count() === 1, 'the chip button exists (inside the shadow root)');
chk(await xp.locator('.np-eye').count() === 1, 'the hide/eye control exists');

// It sits on the video: the host rect overlaps the <video> rect.
const geo = await xp.evaluate(() => {
  const v = document.querySelector('article video');
  const h = document.querySelector('[data-np-bridge-host]');
  const vr = v.getBoundingClientRect(), hr = h.getBoundingClientRect();
  return { vw: vr.width, vh: vr.height, overlap: hr.top >= vr.top - 2 && hr.left >= vr.left - 2 && hr.width <= vr.width + 2 };
});
chk(geo.vw >= 150 && geo.overlap, 'the control is welded to the video box (not below it)');

// It is anchored IN the content (position:absolute), not a lagging fixed layer.
const pos = await xp.evaluate(() => {
  const h = document.querySelector('[data-np-bridge-host]');
  return getComputedStyle(h).position;
});
chk(pos === 'absolute', 'the control is content-anchored (absolute), not a lagging fixed layer');

// The host is inside the same scroll flow as the video (an ancestor subtree),
// so the browser scrolls them together with no per-frame JS.
const sameFlow = await xp.evaluate(() => {
  const v = document.querySelector('article video');
  const h = document.querySelector('[data-np-bridge-host]');
  return h.parentElement.contains(v) || v.parentElement.contains(h) || h.parentElement === v.parentElement;
});
chk(sameFlow, 'the host lives in the video\'s own subtree (native scroll, no lag)');

// Colour is orange (brand), NOT Magpie's dark glass.
const bg = await xp.evaluate(() => {
  const btn = document.querySelector('[data-np-bridge-host]').shadowRoot.querySelector('.np-bridge-btn');
  return getComputedStyle(btn).backgroundImage + '|' + getComputedStyle(btn).color;
});
chk(/255,\s*138,\s*61|#ff8a3d|rgb\(255, 138, 61\)/.test(bg) || /rgb\(255, 178, 84\)/.test(bg), 'chip uses the orange brand colour, unlike Magpie');

// 2) the eye hides the chip and persists it.
await xp.locator('.np-eye').first().click({ force: true });
await xp.waitForTimeout(400);
const hiddenNow = await xp.evaluate(() => {
  const host = document.querySelector('[data-np-bridge-host]');
  return host.shadowRoot.querySelector('.wrap').getAttribute('data-hidden');
});
chk(hiddenNow === '1', 'clicking the eye folds the chip away');
const stored = await sw.evaluate(async () => (await chrome.storage.local.get('npBridgeOverlayHidden')).npBridgeOverlayHidden);
chk(stored === true, 'the hidden choice is persisted to chrome.storage.local');

// 3) a brand-new tab opens with the chip already hidden.
const xp2 = await openX();
const hidden2 = await xp2.evaluate(() => {
  const host = document.querySelector('[data-np-bridge-host]');
  return host && host.shadowRoot.querySelector('.wrap').getAttribute('data-hidden');
});
chk(hidden2 === '1', 'the persisted hidden state is honoured in a fresh tab');

// 4) un-hiding restores it everywhere.
await xp2.locator('.np-eye').first().click({ force: true });
await xp2.waitForTimeout(400);
const restored = await sw.evaluate(async () => (await chrome.storage.local.get('npBridgeOverlayHidden')).npBridgeOverlayHidden);
chk(restored === false, 'clicking the eye again restores and persists "shown"');

// 5) one overlay per video; several videos → several hosts, never two on one.
{
  const multi = `<!doctype html><html><body>
    <article><a href="/u/status/601"><time>t</time></a>
      <div data-testid="videoComponent"><video style="width:640px;height:360px">
      <source src="https://video.twimg.com/tweet_video/601.mp4"></video></div></article>
    <article><a href="/u/status/602"><time>t</time></a>
      <div data-testid="videoComponent"><video style="width:640px;height:360px">
      <source src="https://video.twimg.com/tweet_video/602.mp4"></video></div></article>
    <article><a href="/u/status/603"><time>t</time></a>
      <div data-testid="videoComponent"><video style="width:640px;height:360px">
      <source src="https://video.twimg.com/tweet_video/603.mp4"></video></div></article>
  </body></html>`;
  const mp = await ctx.newPage();
  await mp.route('https://x.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: multi }));
  await mp.goto('https://x.com/u/status/601', { waitUntil: 'domcontentloaded' });
  await mp.waitForTimeout(1500);
  chk(await mp.locator('[data-np-bridge-host]').count() === 3, 'three videos → exactly three on-video hosts');
  // No host is duplicated inside one article.
  const dup = await mp.evaluate(() => [...document.querySelectorAll('article')]
    .some((a) => a.querySelectorAll('[data-np-bridge-host]').length > 1));
  chk(!dup, 'no article ever gets more than one host');
  // Remove a video → its host is torn down (self-healing on re-render).
  const before = await mp.locator('[data-np-bridge-host]').count();
  await mp.evaluate(() => document.querySelector('article video')?.remove());
  await mp.waitForTimeout(500);
  const after = await mp.locator('[data-np-bridge-host]').count();
  chk(after === before - 1, 'removing a video tears its control down (no orphan)');
  // Re-assert: wipe every host and a fresh scan re-injects them.
  await mp.evaluate(() => document.querySelectorAll('[data-np-bridge-host]').forEach((h) => h.remove()));
  await mp.evaluate(() => document.querySelectorAll('article').forEach((a) => {
    a.dispatchEvent(new CustomEvent('noop')); // touch DOM like a re-render would
    a.appendChild(document.createElement('span'));
  }));
  await mp.waitForTimeout(600);
  chk(await mp.locator('[data-np-bridge-host]').count() >= 2, 're-render re-injects the controls (self-healing)');
  await mp.close();
}

// 6) fullscreen re-homes the host into the fullscreen element so it survives.
// NB: content scripts see their OWN DOM wrappers (isolated world), so faking
// document.fullscreenElement from the page cannot reach them — we must trigger
// the REAL Fullscreen API.
{
  // requestFullscreen only succeeds for the focused/active document, so close
  // the earlier tabs and bring this one to the front first.
  await xp.close().catch(() => {});
  await xp2.close().catch(() => {});
  const fp = await openX();
  await fp.bringToFront();
  await fp.waitForTimeout(300);
  const ok = await fp.evaluate(async () => {
    const v = document.querySelector('article video');
    const host = document.querySelector('[data-np-bridge-host]');
    const box = document.createElement('div');
    box.style.cssText = 'width:640px;height:360px;background:#000';
    v.parentElement.appendChild(box);
    box.appendChild(v);
    let req = 'ok';
    try {
      await box.requestFullscreen();
    } catch (e) {
      req = String((e && e.name) || e);
    }
    await new Promise((r) => setTimeout(r, 400));
    const res = {
      req,
      fe: document.fullscreenElement && (document.fullscreenElement.getAttribute('data-t') || document.fullscreenElement.tagName),
      feIsBox: document.fullscreenElement === box,
      hostParent: host.parentNode && host.parentNode.tagName,
      inBox: box.contains(host),
      tag: (box.setAttribute('data-t', 'BOX'), true),
    };
    return res;
  });
  if (ok && ok.req !== 'ok') console.log('    (fullscreen rejected:', ok.req, ')');
  chk(ok && typeof ok === 'object' ? ok.inBox : ok, 'the control re-homes inside the fullscreen element');
  await fp.close();
}

// 7) visibility gate: the control fades out unless the video is basically
// filling the view (so it never lingers over a half-scrolled video).
{
  const tall = `<!doctype html><html><body style="margin:0">
    <div style="height:200px"></div>
    <article><a href="/u/status/700"><time>t</time></a>
      <div data-testid="videoComponent" style="width:640px;height:360px">
        <video style="width:640px;height:360px">
        <source src="https://video.twimg.com/tweet_video/700.mp4"></video></div></article>
    <div style="height:2000px"></div></body></html>`;
  const vp = await ctx.newPage();
  await vp.setViewportSize({ width: 800, height: 700 });
  await vp.route('https://x.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: tall }));
  await vp.goto('https://x.com/u/status/700', { waitUntil: 'domcontentloaded' });
  await vp.waitForTimeout(1200);
  const showOf = () => vp.evaluate(() => {
    const h = document.querySelector('[data-np-bridge-host]');
    return h && h.shadowRoot.querySelector('.wrap').getAttribute('data-visible');
  });
  // Video is 360 tall in a 700 viewport → 100% visible → shown.
  await vp.evaluate(() => window.scrollTo(0, 200));
  await vp.waitForTimeout(600);
  chk((await showOf()) === '1', 'the control is shown while the video fits the view');
  // Scroll so only ~half the video is on screen → hidden.
  await vp.evaluate(() => window.scrollTo(0, 560));
  await vp.waitForTimeout(700);
  chk((await showOf()) === '0', 'the control is hidden once the video is half scrolled away');
  // Scroll back → shown again.
  await vp.evaluate(() => window.scrollTo(0, 200));
  await vp.waitForTimeout(700);
  chk((await showOf()) === '1', 'the control returns when the video is back in view');
  await vp.close();
}

// 8) a tweet that QUOTES another tweet: the button must target the INNER tweet
// (which owns the video), and enqueue it with the inner id — not the outer one.
{
  const quote = `<!doctype html><html><body style="margin:0">
    <article id="outer" style="width:680px">
      <a href="/Lancer/status/111"><time>2h</time></a>
      <p style="margin:6px 0">look at this</p>
      <article id="inner">
        <a href="/Lilith/status/222"><time>5h</time></a>
        <div data-testid="videoComponent" style="width:640px;height:360px">
          <video style="width:640px;height:360px" poster="https://pbs.twimg.com/amplify_video_thumb/222/img/x.jpg">
            <source src="https://video.twimg.com/amplify_video/222/vid/avc1/640x360/m.mp4" type="video/mp4">
          </video>
        </div>
      </article>
    </article></body></html>`;
  const qp = await ctx.newPage();
  // Record which tweet id the content script asks us to extract.
  let askedTweetUrl = null;
  await qp.route('https://x.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: quote }));
  await qp.route('https://cdn.syndication.twimg.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id_str: '222', mediaDetails: [] }) }));
  await qp.route('https://api.fxtwitter.com/**', (r) => r.fulfill({ status: 404, body: 'no' }));
  await qp.goto('https://x.com/Lancer/status/111', { waitUntil: 'domcontentloaded' });
  await qp.waitForTimeout(1500);

  // Exactly ONE button (on the inner quoted video), not one per article.
  chk(await qp.locator('[data-np-bridge-host]').count() === 1, 'quote tweet: exactly one control, on the video');
  chk(await qp.locator('.np-bridge-btn').count() === 1, 'quote tweet: exactly one button');

  // Intercept the outbound EXTRACT_TWEET to read the tweetUrl it chose.
  await sw.evaluate(() => {
    globalThis.__npSeenExtract = [];
    chrome.runtime.onMessage.addListener((m) => {
      if (m && m.type === 'EXTRACT_TWEET') globalThis.__npSeenExtract.push(m.tweetUrl || null);
      return false;
    });
  });
  await qp.locator('.np-bridge-btn').first().click({ force: true });
  await qp.waitForTimeout(2500);
  askedTweetUrl = (await sw.evaluate(() => globalThis.__npSeenExtract || []))[0] || null;
  chk(/\/222(\b|\/|$)/.test(String(askedTweetUrl)), `quote tweet: extraction targets the INNER tweet (got ${askedTweetUrl})`);
  chk(!/\/111(\b|\/|$)/.test(String(askedTweetUrl)), 'quote tweet: never targets the outer (media-less) tweet');

  // And a clip really lands in the queue.
  const q = await sw.evaluate(async () => (await chrome.storage.local.get('queue')).queue || []);
  chk(q.length >= 1, 'quote tweet: the quoted video was queued');
  await qp.close();
}

console.log(`\n${fail === 0 ? 'ALL OVERLAY CHECKS PASSED' : 'OVERLAY FAILURES: ' + fail} (${pass} passed)`);
await ctx.close();
process.exit(fail === 0 ? 0 : 1);
