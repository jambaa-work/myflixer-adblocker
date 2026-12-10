import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { PlaywrightBlocker } from '@ghostery/adblocker-playwright';
import { installAdShield, siteOf } from '../ad-shield.js';

// 127.0.0.1 plays the streaming site, localhost plays the ad network.
async function fixture(t) {
  const adHits = [];
  const server = createServer((request, response) => {
    const { port } = server.address();
    const site = `http://127.0.0.1:${port}`;
    const ad = `http://localhost:${port}`;
    const url = new URL(request.url, site);
    if (url.pathname.startsWith('/ad')) adHits.push(request.headers.host + request.url);
    response.setHeader('content-type', 'text/html');
    if (url.pathname === '/') {
      return response.end(`<!doctype html><title>site</title>
        <button id=open onclick="window.__popup = window.open('${ad}/ad-open')">open</button>
        <button id=blank-open onclick="const w = window.open(); w && w.location && (w.location.href = '${ad}/ad-blank')">blank</button>
        <button id=iframe-open onclick="const f = document.createElement('iframe'); document.body.append(f); f.contentWindow.open('${ad}/ad-iframe')">iframe</button>
        <a id=link href="${ad}/ad-link" target=_blank>link</a>
        <button id=detached onclick="const a = document.createElement('a'); a.href = '${ad}/ad-detached'; a.target = '_blank'; a.click()">detached</button>
        <button id=redirect onclick="location.href = '${ad}/ad-redirect'">redirect</button>
        <button id=server-redirect onclick="location.href = '/go'">go</button>
        <button id=overlay onclick="const d = document.createElement('div'); d.id = 'catcher'; d.style.cssText = 'position:fixed;inset:0;z-index:2147483647'; document.body.append(d)">overlay</button>
        <button id=widget onclick="
          const host = document.createElement('div'); host.id = 'widget-host'; document.body.append(host);
          const root = host.attachShadow({ mode: 'closed' });
          root.innerHTML = '<style>div{position:fixed}</style><div class=D1BnW><div class=notranslate><iframe sandbox=allow-scripts srcdoc=&quot;<div data-onOpen=0 onclick=window.open(\\'[[OUT_URL]]\\')>ad</div>&quot;></iframe></div></div>';
          window.__widgetRoot = root;">widget</button>
        <button id=late-widget onclick="
          const f = document.createElement('iframe'); f.id = 'late'; document.body.append(f);
          setTimeout(() => f.setAttribute('srcdoc', '<script>top.postMessage({ $G$: 1, event: \\'open\\' }, \\'*\\')</script>'), 50);">late</button>
        <iframe id=normal srcdoc="<p>legit embed</p>"></iframe>
        <script>window.__messages = []; addEventListener('message', e => __messages.push(e.data));</script>
        <a id=same href="/next">next</a>
        <button id=same-open onclick="window.open('/next')">same open</button>
        <iframe id=player src="${ad}/player"></iframe>`);
    }
    if (url.pathname === '/player') {
      return response.end(`<button id=hijack onclick="top.location.href = '${ad}/ad-top'">play</button>
        <a id=frame-link href="${ad}/ad-frame-link" target=_blank>promo</a>`);
    }
    if (url.pathname === '/go') {
      response.writeHead(302, { location: `${ad}/ad-server-redirect` });
      return response.end();
    }
    response.end(`<!doctype html><title>${url.pathname}</title>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await chromium.launch();
  const context = await browser.newContext();
  const shield = await installAdShield(context, PlaywrightBlocker.empty(), {});
  const page = await context.newPage();
  const site = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await browser.close(); server.close(); });
  await shield.goto(page, `${site}/`);
  return { adHits, browser, context, page, shield, site };
}

const settle = page => page.waitForTimeout(400);

test('siteOf groups subdomains by registrable domain', () => {
  assert.equal(siteOf('www.example.co.uk'), 'example.co.uk');
  assert.equal(siteOf('https://cdn.example.com/x'), 'example.com');
  assert.equal(siteOf('127.0.0.1'), '127.0.0.1');
});

test('popups, popunders and redirects never leave the site', async t => {
  const { adHits, context, page, site } = await fixture(t);
  for (const id of ['open', 'blank-open', 'iframe-open', 'link', 'detached', 'redirect']) {
    await page.click(`#${id}`);
    await settle(page);
    assert.equal(context.pages().length, 1, `#${id} left a popup open`);
    assert.equal(page.url(), `${site}/`, `#${id} navigated the page`);
  }
  await page.click('#link', { modifiers: ['ControlOrMeta'] });
  await page.click('#link', { button: 'middle' });
  const player = page.frameLocator('#player');
  await player.locator('#hijack').click();
  await player.locator('#frame-link').click();
  await settle(page);
  assert.equal(context.pages().length, 1);
  assert.equal(page.url(), `${site}/`);
  assert.deepEqual(adHits, []);
  assert.ok(await page.evaluate(() => window.__adfreeShieldStats.blocked) >= 5);
});

test('a same-site URL that redirects to an ad is undone', async t => {
  const { page, site } = await fixture(t);
  await page.click('#server-redirect');
  await page.waitForURL(`${site}/`);
  await settle(page);
  assert.equal(page.url(), `${site}/`);
});

test('invisible full-screen click-catchers are removed', async t => {
  const { page } = await fixture(t);
  await page.click('#overlay');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#catcher')).display === 'none');
  await page.click('#same');
  await page.waitForURL(/\/next$/);
});

test('same-site navigation and tabs still work', async t => {
  const { context, page, site } = await fixture(t);
  const [tab] = await Promise.all([context.waitForEvent('page'), page.click('#same-open')]);
  await tab.waitForURL(`${site}/next`);
  await settle(page);
  assert.equal(tab.isClosed(), false);
  await page.click('#same');
  await page.waitForURL(`${site}/next`);
});

test('srcdoc ad widgets are removed, even in closed shadow roots', async t => {
  const { page } = await fixture(t);
  await page.click('#widget');
  await page.waitForFunction(() => !window.__widgetRoot.querySelector('iframe'));
  assert.equal(await page.$eval('#widget-host', el => getComputedStyle(el).display), 'none');
  await page.click('#late-widget');
  await page.waitForFunction(() => !document.querySelector('#late'));
  await settle(page);
  assert.deepEqual(await page.evaluate(() => window.__messages.filter(m => m && m.$G$)), []);
  assert.ok(await page.$('#normal'), 'ordinary srcdoc iframes are kept');
});
