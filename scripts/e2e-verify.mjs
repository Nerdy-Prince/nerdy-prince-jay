import { chromium } from 'playwright-core';
import { join } from 'node:path'; import { existsSync, rmSync, mkdirSync } from 'node:fs'; import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PROFILE='/tmp/np-e2e-final';
const chromePath=[join(os.homedir(),'.cache/ms-playwright/chromium-1255/chrome-linux64/chrome')].find(existsSync);
rmSync(PROFILE,{recursive:true,force:true}); mkdirSync(PROFILE,{recursive:true});
const ctx=await chromium.launchPersistentContext(PROFILE,{executablePath:chromePath,headless:false,args:[`--disable-extensions-except=${EXT}`,`--load-extension=${EXT}`,'--no-first-run','--no-default-browser-check']});
let pass=0, fail=0; const chk=(c,m)=>{ if(c){pass++;console.log('  ✓',m);} else {fail++;console.log('  ✗ FAIL:',m);} };

const sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:20000});
const extId=new URL(sw.url()).host;
console.log('extension loaded:', extId);

// 1) panel boots with no console errors, and can read queue via offscreen+proxy
const panel=await ctx.newPage(); const perr=[];
panel.on('pageerror',e=>perr.push(e.message)); panel.on('console',m=>{ if(m.type()==='error') perr.push(m.text()); });
await panel.goto(`chrome-extension://${extId}/sidepanel/panel.html`);
await panel.waitForTimeout(2000);
chk(perr.length===0, 'panel loads with no console errors');
const st = await panel.evaluate(()=>new Promise(res=>{chrome.runtime.sendMessage({type:'STATE'},r=>res(r))}));
chk(st&&st.ok===true&&Array.isArray(st.queue), 'STATE works (offscreen alive + storage proxy OK)');

// 2) one-click on a fixture X page enqueues exactly once and dedups a 2nd click
const html=`<!doctype html><html><body style="margin:0"><article>
  <a href="/u/status/100"><time>t</time></a>
  <div data-testid="videoComponent" style="width:640px;height:360px"><video style="width:640px;height:360px" poster="https://pbs.twimg.com/tweet_video_thumb/A.jpg">
  <source src="https://video.twimg.com/tweet_video/100.mp4" type="video/mp4"></video></div>
</article></body></html>`;
const xp=await ctx.newPage();
await xp.route('https://x.com/**', r=>r.fulfill({status:200,contentType:'text/html',body:html}));
// silence the real endpoints the extractor also tries
await xp.route('https://cdn.syndication.twimg.com/**', r=>r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({id_str:'100',mediaDetails:[]})}));
await xp.route('https://api.fxtwitter.com/**', r=>r.fulfill({status:404,body:'no'}));
await xp.goto('https://x.com/u/status/100',{waitUntil:'domcontentloaded'});
await xp.waitForTimeout(1500);
chk(await xp.locator('.np-bridge-btn').count()===1, 'button injected on X post');
await xp.locator('.np-bridge-btn').first().click({force:true});
await xp.waitForTimeout(2500);
const q1=await sw.evaluate(async()=>{const{queue}=await chrome.storage.local.get('queue');return queue||[]});
chk(q1.length===1, 'one click → exactly one queued clip');
await xp.locator('.np-bridge-btn').first().click({force:true});
await xp.waitForTimeout(2000);
const q2=await sw.evaluate(async()=>{const{queue}=await chrome.storage.local.get('queue');return (queue||[]).length});
chk(q2===1, 'second click does not duplicate (dedupe)');

// 3) works with the panel CLOSED: queue persists and offscreen keeps running
await panel.close();
await xp.waitForTimeout(1500);
const alive = await sw.evaluate(async()=>{ const c=await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']}); return c.length; });
chk(alive>=1, 'offscreen worker still alive after the panel is closed');
const q3=await sw.evaluate(async()=>{const{queue}=await chrome.storage.local.get('queue');return (queue||[]).length});
chk(q3===1, 'queue intact after panel closed');

console.log(`\n${fail===0?'ALL E2E CHECKS PASSED':'E2E FAILURES: '+fail} (${pass} passed)`);
await ctx.close();
process.exit(fail===0?0:1);
