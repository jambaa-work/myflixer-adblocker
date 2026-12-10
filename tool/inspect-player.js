// Inspect the same embedded players used by the interactive browser.
// Usage: node tool/inspect-player.js <page-url>
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { installDownloader } from '../downloader.js';
import { installAdShield, loadBlocker } from '../ad-shield.js';

const target = process.argv[2] || (await readFile('.diagnostics/target.txt', 'utf8')).trim();
const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const context = await browser.newContext({ serviceWorkers: 'block' });
const blocker = await loadBlocker({ cachePath: '.adblock-cache.bin', customFiltersPath: 'filters.txt' });
const shield = await installAdShield(context, blocker, { allow: [target], log: message => console.log('SHIELD', message) });
const page = await context.newPage();
const records = [];
const jobs = [];
page.on('requestfailed', request => {
  if (request.isNavigationRequest()) console.log('NAVIGATION FAILED', new URL(request.url()).hostname, request.failure()?.errorText);
});
const getDownloads = await installDownloader(page, { directory: 'downloads' });
page.on('response', response => {
  const type = response.headers()['content-type'] || '';
  const request = response.request();
  if (/mpegurl|video|dash\+xml|octet-stream/.test(type) || /m3u8|\.mpd(?:\?|$)/.test(response.url())) {
    const job = (async () => {
      const record = { url: response.url(), status: response.status(), type, frame: request.frame().url(), headers: await request.allHeaders() };
      if (/mpegurl/.test(type) || /m3u8/.test(response.url())) record.playlist = await response.text().catch(() => '');
      records.push(record);
      const safe = new URL(response.url());
      console.log('MEDIA', response.status(), type, safe.origin + safe.pathname.slice(0, 110));
    })();
    jobs.push(job.catch(() => {}));
  }
});
try {
  await shield.goto(page, target, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const alternatives = await page.getByRole('button', { name: /^Server \d+$/ }).evaluateAll(buttons => buttons
    .filter(button => !button.classList.contains('active'))
    .map(button => button.textContent.trim()));
  for (const server of [null, ...alternatives]) {
    if (server) await page.getByRole('button', { name: server, exact: true }).click();
    console.log('SERVER', server || 'Current player');
    for (let round = 0; round < 3; round++) {
      await page.waitForTimeout(2500);
      for (const frame of page.frames()) {
        await frame.evaluate(() => {
          for (const video of document.querySelectorAll('video')) { video.muted = true; video.play().catch(() => {}); }
        }).catch(() => {});
        for (const selector of ['.jw-display-icon-container', '.vjs-big-play-button', '[aria-label="Play"]', '#play-button', '.play-button']) {
          await frame.locator(selector).first().click({ timeout: 300 }).catch(() => {});
        }
      }
    }
    if (records.some(record => record.playlist)) break;
  }
  console.log('TITLE', await page.title());
  await page.getByRole('button', { name: /↓ Videos/ }).click();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  console.log('DOWNLOAD LIST', JSON.stringify(getDownloads().sources.map(({ title, format, duration, segments, variants }) => ({ title, format, duration, segments, qualities: variants.map(variant => variant.label) }))));
  const frames = [];
  for (const frame of page.frames()) {
    const entry = await frame.evaluate(() => ({ url: location.href, text: document.body?.innerText.slice(0, 1800), videos: [...document.querySelectorAll('video')].map(video => ({ src: video.currentSrc, duration: video.duration, ready: video.readyState, width: video.videoWidth, height: video.videoHeight, error: video.error?.message })) })).catch(() => null);
    if (entry) frames.push(entry);
  }
  console.log('FRAMES', JSON.stringify(frames, null, 2));
  await Promise.allSettled(jobs);
  await mkdir('.diagnostics', { recursive: true });
  await writeFile('.diagnostics/player.json', JSON.stringify({ target, frames, records }, null, 2), { mode: 0o600 });
  await page.screenshot({ path: '.diagnostics/player.png' });
} finally {
  await browser.close();
}
