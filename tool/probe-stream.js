import { chromium } from 'playwright';
import { readFile, writeFile } from 'node:fs/promises';
const config = JSON.parse(await readFile('.diagnostics/reproduce.json', 'utf8'));
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
try {
 const context = await browser.newContext({ serviceWorkers: 'block' });
 const page = await context.newPage();
 context.on('page', child => { if (child !== page) child.close().catch(()=>{}); });
 const records = [];
 const jobs = [];
 page.on('pageerror', error => console.log('PLAYER ERROR', error.message.slice(0,200)));
 page.on('requestfailed', request => console.log('REQUEST FAILED', new URL(request.url()).hostname, request.failure()?.errorText));
 page.on('response', response => {
  const type = response.headers()['content-type'] || '';
  if (/mpegurl/.test(type) || /\.m3u8(?:\?|$)/.test(response.url()) || (['fetch','xhr'].includes(response.request().resourceType()) && !/image|video|audio/.test(type) && Number(response.headers()['content-length'] || 0) < 5000000)) {
   jobs.push((async()=>{
    const playlist=await response.text();
    if(!playlist.trimStart().startsWith('#EXTM3U'))return;
    records.push({ url: response.url(), playlist, headers: await response.request().allHeaders() });
    console.log('PLAYLIST', response.status(), new URL(response.url()).pathname.split('/').pop());
   })().catch(()=>{}));
  }
 });
 await page.goto(config.player, { waitUntil: 'domcontentloaded' });
 await page.evaluate(() => {
  if (typeof window.loadPlayerScript === 'function') window.loadPlayerScript();
 }).catch(()=>{});
 for(let i=0;i<20;i++) {
  if(records.some(r=>r.playlist.includes('#EXTINF:'))) break;
  await page.waitForTimeout(1000);
  await page.evaluate(()=>{for(const video of document.querySelectorAll('video')){video.muted=true;video.play().catch(()=>{});}}).catch(()=>{});
  await page.locator('.jw-display-icon-container').first().click({ timeout: 100 }).catch(()=>{});
 }
 await Promise.allSettled(jobs);
 const info = await page.evaluate(()=>({ text:document.body.innerText.slice(0,1000), videos:[...document.querySelectorAll('video')].map(v=>({src:v.currentSrc,duration:v.duration})),data:window.data, loader:window.loadPlayerScript?.toString(), globals:Object.keys(window).filter(k=>/decrypt|decode|SDB|sdb|loadPlayer/.test(k)),scripts:[...document.scripts].map(s=>s.src).filter(Boolean) }));
 await writeFile('.diagnostics/reproduced-source.json', JSON.stringify({ player:config.player,records,info },null,2), { mode:0o600 });
 console.log('RESULT', records.length, info.text.slice(0,100), info.globals);
} finally { await browser.close(); }
