#!/usr/bin/env node
// adfree — open any URL in Chromium with ads, trackers, popups and redirects blocked.
// Usage: node adfree.js <url>     (or `npx adfree <url>` after `npm link`)
// ADFREE_ALLOW=site1.com,site2.com lets the main tab navigate to extra sites.

import { chromium } from 'playwright';
import path from 'path';
import { fileURLToPath } from 'url';
import { installDownloader } from './downloader.js';
import { installAdShield, loadBlocker } from './ad-shield.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2];
if (!url) {
  console.error('Usage: node adfree.js <url>');
  process.exit(1);
}
const log = message => console.log(`[adfree] ${message}`);

const blocker = await loadBlocker({
  cachePath: path.join(here, '.adblock-cache.bin'),
  customFiltersPath: path.join(here, 'filters.txt'),
  log,
});

const context = await chromium.launchPersistentContext(path.join(here, '.profile'), {
  headless: false,
  viewport: null,
  // Keep Chromium's own popup blocker on (Playwright disables it by default).
  ignoreDefaultArgs: ['--disable-popup-blocking'],
  args: ['--start-maximized', '--autoplay-policy=no-user-gesture-required'],
  // Ad networks register service workers for push spam; their requests also bypass routing.
  serviceWorkers: 'block',
});

const extra = (process.env.ADFREE_ALLOW || '').split(',').map(site => site.trim()).filter(Boolean);
const shield = await installAdShield(context, blocker, { allow: [url, ...extra], log });

const mainPage = context.pages()[0] ?? (await context.newPage());
await installDownloader(mainPage, { directory: path.join(here, 'downloads') });

await shield.goto(mainPage, url, { waitUntil: 'domcontentloaded' });
log(`opened ${url} — use the Videos button at the top right to select downloads.`);
log(`allowed sites: ${[...shield.allowed].join(', ')} (add more with ADFREE_ALLOW)`);
log(`downloads: ${path.join(here, 'downloads')} — close the browser window to exit.`);

const report = setInterval(() => { if (shield.blocked) log(`${shield.blocked} ads/trackers/popups blocked so far`); }, 60_000);
report.unref();

context.on('close', () => {
  log(`done. ${shield.blocked} requests blocked.`);
  // Let active downloads cancel and remove partial files before Node exits.
});
