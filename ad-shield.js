// Ad shield: filter-list blocking plus popup, redirect and click-hijack protection.
//
// Layers, in the order they act:
//  1. In-page script (every frame, before site scripts): neutralizes window.open,
//     off-site target=_blank links, synthetic link clicks, form popups,
//     notification prompts and invisible full-screen click-catcher overlays.
//  2. One context-wide route: main-frame navigations to sites that aren't allowed
//     are cancelled (HTTP 204, so the page stays put) or, for popup tabs, aborted
//     and the tab closed. Everything else goes through the filter lists.
//  3. Backstop: if an off-site page still commits in a tab (e.g. a same-site
//     redirect URL that 302s to an ad), the tab goes back.

import { PlaywrightBlocker } from '@ghostery/adblocker-playwright';
import { parse } from 'tldts-experimental';
import fetch from 'cross-fetch';
import { readFile, stat, writeFile } from 'node:fs/promises';

const LIST_MAX_AGE = 3 * 24 * 60 * 60 * 1000;
const EXTRA_FILTERS = ['||choragypurged.cfd^'];

export function siteOf(hostOrUrl) {
  const parsed = parse(String(hostOrUrl || ''));
  if (parsed.isIp) return parsed.hostname;
  return (parsed.domain || parsed.hostname || '').toLowerCase();
}

// Filter lists (EasyList, EasyPrivacy, uBlock Origin incl. badware/annoyances),
// cached on disk and refreshed every few days. A stale cache is used if the
// refresh fails, so the browser still starts offline.
export async function loadBlocker({ cachePath, customFiltersPath, log = () => {} }) {
  const age = await stat(cachePath).then(s => Date.now() - s.mtimeMs, () => Infinity);
  const cached = () => readFile(cachePath).then(buffer => PlaywrightBlocker.deserialize(buffer));
  let blocker = age < LIST_MAX_AGE ? await cached().catch(() => undefined) : undefined;
  if (!blocker) {
    try {
      blocker = await PlaywrightBlocker.fromPrebuiltFull(fetch);
      await writeFile(cachePath, blocker.serialize());
      log('filter lists updated');
    } catch (error) {
      blocker = await cached().catch(() => undefined);
      if (!blocker) throw new Error(`Could not download ad filter lists: ${error.message}`);
      log('filter list update failed, using cached lists');
    }
  }
  // Network filters for ad hosts seen on streaming sites but missing from the lists.
  blocker.updateFromDiff({ added: EXTRA_FILTERS });
  if (customFiltersPath) {
    const text = await readFile(customFiltersPath, 'utf8').catch(() => '');
    const added = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('!'));
    if (added.length) {
      blocker.updateFromDiff({ added });
      log(`${added.length} custom filters loaded`);
    }
  }
  return blocker;
}

// Runs in every frame before the site's own scripts. Must be self-contained.
export function shieldFrame() {
  if (window.__adfreeShield) return;
  Object.defineProperty(window, '__adfreeShield', { value: true });

  const siteOf = host => {
    host = String(host || '').toLowerCase().replace(/\.$/, '');
    if (!host || /^[\d.]+$/.test(host) || host.includes(':')) return host;
    const parts = host.split('.');
    if (parts.length <= 2) return host;
    const tld = parts[parts.length - 1];
    const sld = parts[parts.length - 2];
    const size = tld.length === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(sld) ? 3 : 2;
    return parts.slice(-size).join('.');
  };
  const topHost = (() => {
    try { return top.location.hostname; } catch {}
    const ancestors = location.ancestorOrigins;
    try { if (ancestors && ancestors.length) return new URL(ancestors[ancestors.length - 1]).hostname; } catch {}
    return location.hostname;
  })();
  const topSite = siteOf(topHost);
  const isTop = window === window.top;
  let blocked = 0;
  const note = () => { blocked++; };
  const offsite = href => {
    try {
      const url = new URL(href, location.href);
      return /^https?:$/.test(url.protocol) && siteOf(url.hostname) !== topSite;
    } catch { return false; }
  };
  // A navigation "leaves the frame" when it opens a window or retargets another frame.
  // Same-frame navigations are left to the filter lists and the route guard.
  const leaves = target => {
    const name = String(target || '').toLowerCase();
    if (!name || name === '_self') return false;
    if (isTop && (name === '_top' || name === '_parent')) return false;
    return true;
  };
  const blocks = (href, target) => !!href && leaves(target) && offsite(href);
  const isLink = node => node && (node.localName === 'a' || node.localName === 'area') && typeof node.href === 'string';
  const linkTarget = (link, event) => {
    if (event && (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1)) return '_blank';
    return link.target || document.querySelector('base[target]')?.target || '';
  };

  // window.open: off-site and blank popups get an inert stand-in window, because
  // popunder scripts that receive null often fall back to redirecting this page.
  const nativeOpen = window.open;
  const stub = () => {
    const fake = {
      closed: true, opener: null, name: '', length: 0,
      close() {}, focus() {}, blur() {}, postMessage() {}, print() {}, stop() {},
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
      location: { href: 'about:blank', assign() {}, replace() {}, reload() {} },
      document: document.implementation.createHTMLDocument(''),
    };
    fake.window = fake.self = fake.top = fake.parent = fake;
    return fake;
  };
  function open(url, target, features) {
    const href = url == null ? '' : String(url);
    const name = String(target || '').toLowerCase();
    const sameWindow = name === '_self' || name === '_top' || name === '_parent';
    if (sameWindow || (href && href !== 'about:blank' && !offsite(href))) {
      return nativeOpen.call(window, url, target, features);
    }
    note();
    return stub();
  }
  const lockOpen = win => {
    try {
      if (win && win.open !== open) Object.defineProperty(win, 'open', { value: open, writable: false, configurable: false });
    } catch {}
  };
  lockOpen(window);
  // Fresh about:blank iframes are the classic way to grab an unpatched window.open.
  for (const key of ['contentWindow', 'contentDocument']) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, key);
    if (!descriptor || !descriptor.get) continue;
    Object.defineProperty(HTMLIFrameElement.prototype, key, {
      ...descriptor,
      get() {
        const value = descriptor.get.call(this);
        try { lockOpen(key === 'contentWindow' ? value : value && value.defaultView); } catch {}
        return value;
      },
    });
  }

  // Link and form popups, including clicks with modifier keys.
  const guardClick = event => {
    const path = event.composedPath ? event.composedPath() : [event.target];
    const link = path.find(isLink);
    if (link && blocks(link.href, linkTarget(link, event))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      note();
    }
  };
  addEventListener('click', guardClick, true);
  addEventListener('auxclick', guardClick, true);
  addEventListener('submit', event => {
    const form = event.target;
    const target = (event.submitter && event.submitter.formTarget) || (form && form.target);
    if (form && blocks(form.action, target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      note();
    }
  }, true);
  // Detached links never reach the window listener, so guard the dispatchers too.
  const nativeClick = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function click() {
    if (isLink(this) && blocks(this.href, this.target)) return note();
    return nativeClick.call(this);
  };
  const nativeDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function dispatchEvent(event) {
    if (event && event.type === 'click' && isLink(this) && !this.isConnected && blocks(this.href, this.target)) {
      note();
      return false;
    }
    return nativeDispatch.call(this, event);
  };
  const nativeSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function submit() {
    if (blocks(this.action, this.target)) return note();
    return nativeSubmit.call(this);
  };

  // Push-notification spam.
  try {
    if (window.Notification) {
      Object.defineProperty(Notification, 'permission', { get: () => 'denied' });
      Notification.requestPermission = () => Promise.resolve('denied');
    }
  } catch {}

  // Invisible full-screen click-catchers and full-screen off-site link overlays.
  const covers = element => {
    const box = element.getBoundingClientRect();
    const width = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0));
    const height = Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
    return width * height >= innerWidth * innerHeight * 0.3;
  };
  const sweep = element => {
    if (!element || element.nodeType !== 1 || element.id === 'adfree-downloader') return;
    const style = getComputedStyle(element);
    if (style.position !== 'fixed' && style.position !== 'absolute') return;
    if (style.display === 'none' || !covers(element)) return;
    const only = element.children.length === 1 ? element.firstElementChild : null;
    const link = isLink(element) ? element : isLink(only) ? only : null;
    const offsiteLink = link && offsite(link.href);
    const invisible = parseFloat(style.opacity) < 0.1 || (
      style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none' &&
      !element.textContent.trim() && !element.querySelector('img,video,canvas,svg,iframe,button,input'));
    const topmost = (parseInt(style.zIndex, 10) || 0) >= 2147483000;
    if (offsiteLink || (topmost && invisible)) {
      element.style.setProperty('display', 'none', 'important');
      element.style.setProperty('pointer-events', 'none', 'important');
      note();
    }
  };
  let queued = new Set();
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    const batch = queued;
    queued = new Set();
    for (const element of batch) {
      if (!element.isConnected) continue;
      sweep(element);
      for (const child of element.children) sweep(child);
    }
  };
  const queue = element => {
    queued.add(element);
    if (!scheduled) { scheduled = true; setTimeout(flush, 50); }
  };
  // In-page ad widgets drawn inside <iframe srcdoc> (no network request to filter).
  // Class names are random, so match the creative's template and messaging protocol.
  const AD_SRCDOC = /\[\[OUT_URL\]\]|\$G\$|data-onOpen|data-onClose|sbxH/;
  const content = element => [...element.children].filter(child => !/^(style|script|link)$/.test(child.localName));
  const killAdFrame = iframe => {
    if (!iframe || iframe.localName !== 'iframe' || !AD_SRCDOC.test(iframe.getAttribute('srcdoc') || '')) return;
    // Hide the widget's wrapper chain, up to its shadow host if the shadow root holds nothing else.
    let widget = iframe;
    for (let parent = widget.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
      if (content(parent).length !== 1) break;
      widget = parent;
    }
    const root = widget.getRootNode();
    if (root !== document && root.host && widget.parentNode === root && content(root).length === 1) widget = root.host;
    if (widget !== iframe && widget.id !== 'adfree-downloader') widget.style.setProperty('display', 'none', 'important');
    iframe.remove();
    note();
  };
  const scanAdFrames = node => {
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.localName === 'iframe') return killAdFrame(node);
    if (node.querySelectorAll) for (const iframe of node.querySelectorAll('iframe[srcdoc]')) killAdFrame(iframe);
  };
  // The widget talks to its host script with { $G$: 1, event: 'open' | 'close' } messages.
  addEventListener('message', event => {
    try {
      const data = event.data;
      if (data && typeof data === 'object' && ('$G$' in data || ('sbxH' in data && 'sbxW' in data))) {
        event.stopImmediatePropagation();
      }
    } catch {}
  }, true);

  const options = { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'srcdoc'] };
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.attributeName === 'srcdoc') { killAdFrame(record.target); continue; }
        // Only top-level elements for style changes: player progress bars restyle constantly.
        const parent = record.target.parentElement;
        if (!parent || parent === document.body || parent === document.documentElement) queue(record.target);
      } else {
        for (const node of record.addedNodes) {
          scanAdFrames(node);
          if (node.nodeType === 1 && node.isConnected) queue(node);
        }
      }
    }
  });
  observer.observe(document, options);
  // Ad widgets hide in (often closed) shadow roots, which the document observer can't see.
  const nativeAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function attachShadow(init) {
    const root = nativeAttachShadow.call(this, init);
    try { observer.observe(root, options); } catch {}
    return root;
  };
  addEventListener('DOMContentLoaded', () => {
    scanAdFrames(document);
    if (document.body) for (const child of document.body.children) queue(child);
  });

  Object.defineProperty(window, '__adfreeShieldStats', { get: () => ({ blocked }) });
}

// Installs every layer on a browser context. Call before opening pages.
export async function installAdShield(context, blocker, { allow = [], log = () => {} } = {}) {
  const allowed = new Set(allow.map(siteOf).filter(Boolean));
  const kept = new WeakSet();
  const trustedUrls = new Set();
  const trusted = new WeakSet();
  const guarded = new WeakSet();
  let blocked = 0;
  const count = message => {
    blocked++;
    if (message) log(message);
  };
  const isWeb = url => /^https?:/i.test(url);

  await context.addInitScript(shieldFrame);

  const guardPage = page => {
    if (guarded.has(page)) return;
    guarded.add(page);
    // Cosmetic filters (element hiding + scriptlets); network filtering is the context route below.
    if (blocker.config.loadCosmeticFilters) {
      page.on('framenavigated', blocker.onFrameNavigated);
      page.once('domcontentloaded', () => blocker.onFrameNavigated(page.mainFrame()));
    }
    page.on('framenavigated', async frame => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url();
      if (!isWeb(url)) return;
      if (allowed.has(siteOf(url))) { kept.add(page); return; }
      if (!kept.has(page)) return;
      count(`went back from off-site page ${new URL(url).hostname}`);
      await page.goBack().catch(() => page.close().catch(() => {}));
    });
  };

  await context.route('**/*', async route => {
    const request = route.request();
    let frame;
    try { frame = request.frame(); } catch {
      // A new tab's first navigation arrives before its frame exists (or it's a worker request).
      if (!request.isNavigationRequest() || allowed.has(siteOf(request.url()))) return route.continue().catch(() => {});
      count(`closed popup to ${new URL(request.url()).hostname}`);
      return route.abort('blockedbyclient').catch(() => {});
    }
    if (!request.isNavigationRequest() || frame.parentFrame() || !isWeb(request.url())) {
      return blocker.onRequest(route);
    }
    const page = frame.page();
    const url = request.url();
    if (trustedUrls.delete(url)) {
      trusted.add(request);
      allowed.add(siteOf(url));
    }
    if (allowed.has(siteOf(url))) {
      kept.add(page);
      return route.continue();
    }
    const host = new URL(url).hostname;
    if (kept.has(page)) {
      count(`blocked redirect to ${host}`);
      // 204 cancels the navigation without replacing the page with an error page.
      return route.fulfill({ status: 204, body: '' }).catch(() => {});
    }
    count(`closed popup to ${host}`);
    await route.abort('blockedbyclient').catch(() => {});
    await page.close().catch(() => {});
  });

  // Server redirects aren't routed; learn the landing site of trusted navigations
  // (e.g. the start URL redirecting to a mirror domain).
  context.on('request', request => {
    const previous = request.redirectedFrom();
    if (previous && trusted.has(previous)) {
      trusted.add(request);
      allowed.add(siteOf(request.url()));
    }
  });

  context.on('page', async page => {
    guardPage(page);
    // Close tabs that never reach an allowed site: blocked popups (error page) and
    // about:blank ad shells. Blank tabs without an opener are the user's own new tabs.
    const opener = await page.opener().catch(() => null);
    setTimeout(() => {
      if (kept.has(page) || page.isClosed()) return;
      const url = page.url();
      const blank = url === 'about:blank' || url === '';
      if (url.startsWith('chrome-error:') || (blank && opener) || (isWeb(url) && !allowed.has(siteOf(url)))) {
        count(`closed popup ${url}`);
        page.close().catch(() => {});
      }
    }, 1000);
  });
  for (const page of context.pages()) guardPage(page);

  blocker.on('request-blocked', () => { blocked++; });

  return {
    get blocked() { return blocked; },
    allowed,
    // Opens a URL in a tab as a trusted, user-intended navigation.
    async goto(page, url, options) {
      guardPage(page);
      kept.add(page);
      allowed.add(siteOf(url));
      trustedUrls.add(new URL(url).href);
      return page.goto(url, options);
    },
  };
}
