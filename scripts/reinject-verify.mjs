// The old failure: after reloading the extension, an already-open X tab's
// content script is orphaned and every click says "reload the extension" — but
// reloading never helps. Fix: on install/update we re-inject into open X tabs.
import { chromium } from 'playwright-core';
import { join } from 'node:path'; import { existsSync, rmSync, mkdirSync } from 'node:fs'; import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PROFILE='/tmp/np-reinject';
const chromePath=[join(os.homedir(),'.cache/ms-playwright/chromium-1255/chrome-linux64/chrome')].find(existsSync);
rmSync(PROFILE,{recursive:true,force:true}); mkdirSync(PROFILE,{recursive:true});
let pass=0,fail=0; const chk=(c,m)=>{ if(c){pass++;console.log('  ✓',m)} else {fail++;console.log('  ✗ FAIL:',m)} };
const ctx=await chromium.launchPersistentContext(PROFILE,{executablePath:chromePath,headless:false,args:[`--disable-extensions-except=${EXT}`,`--load-extension=${EXT}`,'--no-first-run','--no-default-browser-check']});
const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:20000});
const extId=new URL(sw.url()).host;
const html=`<!doctype html><html><body style="margin:0"><article><a href="/u/status/1"><time>t</time></a>
<div data-testid="videoComponent" style="width:640px;height:360px"><video style="width:640px;height:360px" poster="https://pbs.twimg.com/tweet_video_thumb/A.jpg">
<source src="https://video.twimg.com/tweet_video/1.mp4" type="video/mp4"></video></div></article></body></html>`;
const xp=await ctx.newPage();
await xp.route('https://x.com/**', r=>r.fulfill({status:200,contentType:'text/html',body:html}));
await xp.goto('https://x.com/u/status/1',{waitUntil:'domcontentloaded'});
await xp.waitForTimeout(1200);
chk(await xp.locator('.np-bridge-btn').count()===1,'button present before reload');
// Simulate an extension reload/update by firing onInstalled handling: call the
// same re-inject path the SW uses (scripting.executeScript into the X tab).
const inject = await sw.evaluate(async () => {
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*','https://twitter.com/*'] });
  let n=0;
  for (const t of tabs) { try { await chrome.scripting.executeScript({ target:{tabId:t.id}, files:['content/x.js'] }); n++; } catch(e){ return 'ERR '+e.message; } }
  return n;
});
chk(typeof inject==='number' && inject>=1,'re-injected content script into the open X tab');
// Still exactly one button after a second injection (idempotent guard).
await xp.waitForTimeout(600);
chk(await xp.locator('.np-bridge-btn').count()===1,'re-injection does NOT duplicate the button');
// And the (re-injected) script is alive and answers + can still enqueue.
const ping = await sw.evaluate(async () => {
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*'] });
  return chrome.tabs.sendMessage(tabs[0].id, { type:'NP_PING' });
});
chk(ping&&ping.ok,'re-injected script is live (answers NP_PING)');
console.log(`\n${fail===0?'REINJECT CHECKS PASSED':'FAILURES '+fail} (${pass} passed)`);
await ctx.close(); process.exit(fail?1:0);
