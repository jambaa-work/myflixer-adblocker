import { downloadMedia, mediaType } from './media-download.js';
import { MediaCatalog } from './media-catalog.js';
import { extractCaptionTracks, readPlayerCaptions } from './subtitle-tracks.js';

// Runs in the top-level page. Shadow DOM isolates controls from site styles.
function mountDownloader() {
  if (window !== window.top) return;
  const mount = () => {
    if (!document.body || document.getElementById('adfree-downloader')) return;
    const host = document.createElement('div');
    host.id = 'adfree-downloader';
    host.style.cssText = 'all:initial!important;position:fixed!important;top:16px!important;right:16px!important;z-index:2147483647!important;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host{color-scheme:dark;font:14px/1.5 system-ui,sans-serif;color:#f8fafc}
        #panel,#toggle{color-scheme:dark;font:14px/1.5 system-ui,sans-serif;color:#f8fafc;text-align:left}
        *{box-sizing:border-box}button,select,input{font:inherit}button{cursor:pointer}
        button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid #a5b4fc;outline-offset:3px}
        button{border:0;border-radius:9px;padding:10px 14px;background:#6366f1;color:white;font-weight:650}
        button:hover{background:#4f46e5}button:disabled{opacity:.5;cursor:default}
        #toggle{box-shadow:0 4px 24px #0008}#panel{margin-top:10px;width:min(420px,calc(100vw - 32px));max-height:calc(100vh - 90px);overflow:auto;padding:18px;background:#111827;border:1px solid #374151;border-radius:14px;box-shadow:0 12px 40px #0009}
        [hidden]{display:none!important}h2{font-size:17px;margin:0 0 8px}p{margin:8px 0;color:#cbd5e1;overflow-wrap:anywhere}
        #sources{display:grid;gap:10px;margin:14px 0}.source{padding:12px;border:1px solid #475569;border-radius:10px;background:#1e293b}
        label{display:flex;gap:10px;align-items:flex-start;cursor:pointer}input{margin-top:5px;accent-color:#818cf8;width:17px;height:17px;flex-shrink:0}
        .title{font-weight:650;overflow-wrap:anywhere}.details,.reason{display:block;font-size:12px;color:#aebcce;margin:5px 0 0 27px}.reason{color:#fbbf24}
        select{width:calc(100% - 27px);margin:10px 0 0 27px;padding:7px;border:1px solid #475569;border-radius:7px;background:#111827;color:#f8fafc}
        .actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}#refresh,#cancel{background:#334155}
        #status{font-size:13px;white-space:pre-wrap}progress{width:100%;accent-color:#818cf8}small{display:block;margin-top:12px;color:#94a3b8}
      </style>
      <button id="toggle" type="button" aria-expanded="false" aria-controls="panel">↓ Videos</button>
      <section id="panel" hidden aria-label="Video downloader">
        <h2>Download videos</h2>
        <p id="hint">Play a video to detect its stream.</p>
        <div id="sources" role="group" aria-label="Downloadable videos"></div>
        <div class="actions">
          <button id="save" type="button" disabled>Download selected</button>
          <button id="cancel" type="button" hidden>Cancel</button>
          <button id="refresh" type="button">Refresh</button>
        </div>
        <p id="status" role="status" aria-live="polite"></p>
        <progress id="progress" max="100" hidden aria-label="Download progress"></progress>
        <small>MP4 files include English CC when the player provides it. Other subtitle languages are skipped.</small>
      </section>`;
    document.body.append(host);
    const find = id => root.getElementById(id);
    const toggle = find('toggle');
    const rows = new Map();
    let busy = false;
    let active = true;
    let pending = false;
    function updateSelection() {
      const count = [...rows.values()].filter(row => row.check.checked && !row.check.disabled).length;
      find('save').disabled = busy || !count;
      find('save').textContent = count ? `Download selected (${count})` : 'Download selected';
    }
    function duration(seconds) {
      if (!seconds) return '';
      const minutes = Math.floor(seconds / 60);
      return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
    }
    function render(state) {
      busy = state.busy;
      const alive = new Set(state.sources.map(source => source.id));
      for (const [id, row] of rows) if (!alive.has(id)) { row.element.remove(); rows.delete(id); }
      for (const source of state.sources) {
        let row = rows.get(source.id);
        if (!row) {
          const element = document.createElement('div');
          element.className = 'source';
          element.innerHTML = '<label><input type="checkbox"><span class="title"></span></label><span class="details"></span><span class="reason"></span><select aria-label="Video quality"></select>';
          row = { element, check: element.querySelector('input'), quality: element.querySelector('select') };
          row.check.checked = source.status === 'ready';
          row.check.addEventListener('change', updateSelection);
          rows.set(source.id, row);
          find('sources').append(element);
        }
        row.check.disabled = busy || source.status !== 'ready';
        row.element.querySelector('.title').textContent = source.title;
        row.element.querySelector('.details').textContent = [source.format, source.provider, source.dimensions, duration(source.duration), source.segments ? `${source.segments.toLocaleString()} segments` : '', source.captions.length ? 'English CC available' : 'English CC not detected'].filter(Boolean).join(' · ');
        row.element.querySelector('.reason').textContent = source.reason;
        row.quality.hidden = !source.variants.length;
        row.quality.disabled = busy || source.status !== 'ready';
        const signature = JSON.stringify(source.variants);
        if (row.quality.dataset.signature !== signature) {
          const chosen = row.quality.value;
          const options = [{ id: '', label: 'Best quality (automatic)' }, ...source.variants];
          row.quality.replaceChildren(...options.map(variant => {
            const option = document.createElement('option');
            option.value = variant.id; option.textContent = variant.label; return option;
          }));
          if (options.some(option => option.id === chosen)) row.quality.value = chosen;
          row.quality.dataset.signature = signature;
        }
      }
      const ready = state.sources.filter(source => source.status === 'ready').length;
      find('hint').textContent = state.sources.length ? 'Select videos to download. Quality playlists and segments are grouped into one video.' : state.videoDetected ? 'A video is playing. Waiting for its download playlist. Refresh or reload the player if needed.' : 'Play a video to detect its stream, including inside embedded players.';
      find('cancel').hidden = !busy;
      find('status').textContent = state.message || '';
      find('progress').hidden = !busy;
      if (state.percent === null) find('progress').removeAttribute('value');
      else find('progress').value = state.percent;
      toggle.textContent = busy ? '↓ Downloading…' : `↓ Videos${ready ? ` (${ready})` : ''}`;
      updateSelection();
    }
    async function call(action, selection) {
      try { render(await window.__adfreeDownloader(action, selection)); }
      catch (error) { find('status').textContent = error.message; }
    }
    toggle.addEventListener('click', () => {
      const panel = find('panel'); panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
      if (!panel.hidden) call('scan');
    });
    find('save').addEventListener('click', () => {
      find('save').disabled = true;
      const selected = [...rows].filter(([, row]) => row.check.checked && !row.check.disabled)
        .map(([id, row]) => ({ id, quality: row.quality.value }));
      call('download', selected);
    });
    find('refresh').addEventListener('click', () => call('scan'));
    find('cancel').addEventListener('click', () => call('cancel'));
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape') { find('panel').hidden = true; toggle.setAttribute('aria-expanded', 'false'); toggle.focus(); }
    });
    window.addEventListener('pagehide', () => { active = false; });
    window.addEventListener('pageshow', () => { active = true; });
    let ticks = 0;
    setInterval(async () => {
      if (!active || !host.isConnected || pending) return;
      pending = true;
      try { await call(++ticks % 4 === 0 ? 'scan' : 'status'); }
      finally { pending = false; }
    }, 1000);
    call('scan');
  };
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
}

export async function installDownloader(page, { directory }) {
  const catalog = new MediaCatalog();
  const state = { busy: false, message: '', percent: null, videoDetected: false };
  let controller;
  let title = 'Video';
  let generation = 0;
  let playbackError = '';
  const captionLoads = new WeakMap();
  const snapshot = () => ({ ...state, message: state.message || playbackError, sources: catalog.list(title) });
  const requestHeaders = async response => {
    const headers = await response.request().allHeaders();
    if (!headers.referer) headers.referer = response.request().frame().url();
    return headers;
  };
  page.on('response', async response => {
    const current = generation;
    try {
      const request = response.request();
      const frame = request.frame();
      const mime = response.headers()['content-type'] || '';
      const type = mediaType(response.url(), mime);
      if (!response.ok()) {
        if (type === 'hls' || (request.isNavigationRequest() && frame !== page.mainFrame())) {
          playbackError = `The player server returned HTTP ${response.status()}. Try another video server on this page.`;
        }
        return;
      }
      const info = { url: response.url(), frame, title };
      if (catalog.fragments.has(info.url)) return;
      // Some hosts deliberately serve playlists as plain text or opaque URLs.
      const sniff = ['fetch', 'xhr'].includes(request.resourceType()) && !/image|font|audio|video/.test(mime) && Number(response.headers()['content-length'] || 0) < 5000000;
      if (type === 'hls' || sniff) {
        const text = await response.text();
        if (current !== generation || frame.isDetached()) return;
        if (text.trimStart().startsWith('#EXTM3U')) {
          const headers = await requestHeaders(response);
          if (current !== generation || frame.isDetached()) return;
          catalog.playlist({ ...info, text, headers });
          playbackError = '';
          return;
        }
        if (/^[\s]*[\[{]/.test(text)) {
          try {
            const tracks = extractCaptionTracks(JSON.parse(text), info.url);
            if (tracks.length) {
              const headers = await requestHeaders(response);
              if (current === generation && !frame.isDetached()) catalog.captions(frame, tracks, headers);
            }
          } catch {}
        }
      }
      // Fetch/XHR MP4 responses may be initialization files or MSE fragments.
      // Only native media requests or a real non-blob video element qualify.
      if (type === 'video' && request.resourceType() === 'media' && !/\b(init|segment|chunk)[-_.\d]/i.test(new URL(info.url).pathname)) {
        const headers = await requestHeaders(response);
        if (current === generation) catalog.direct({ ...info, headers });
      }
    } catch {}
  });
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) {
      generation++; catalog.clear(); state.videoDetected = false;
    } else catalog.removeFrame(frame);
    playbackError = '';
  });
  page.on('requestfailed', request => {
    if (request.isNavigationRequest()) playbackError = 'The embedded player could not load. Try another video server on this page.';
  });
  page.on('framedetached', frame => catalog.removeFrame(frame));
  page.on('close', () => controller?.abort());

  async function scanCaptions(frame, current) {
    const info = await frame.evaluate(readPlayerCaptions);
    if (current !== generation || frame.isDetached() || frame.url() !== info.base) return;
    const headers = { referer: info.base, 'user-agent': info.agent };
    catalog.captions(frame, extractCaptionTracks(info.tracks, info.base), headers);
    if (!captionLoads.has(frame)) captionLoads.set(frame, new Map());
    const loads = captionLoads.get(frame);
    await Promise.all(info.apis.map(api => {
      const key = `${info.base}|${api}`;
      const cached = loads.get(key);
      if (cached && Date.now() - cached.started < 60000) return cached.promise;
      const promise = (async () => {
        let response;
        try {
          response = await page.context().request.get(api, { headers, timeout: 10000 });
          if (!response.ok()) return;
          const tracks = extractCaptionTracks(await response.json(), response.url());
          if (current === generation && !frame.isDetached() && frame.url() === info.base) catalog.captions(frame, tracks, headers);
        } catch {} finally { await response?.dispose().catch(() => {}); }
      })();
      loads.set(key, { started: Date.now(), promise });
      return promise;
    }));
  }

  async function scan() {
    const current = generation;
    title = await page.evaluate(() => new URL(location.href).searchParams.get('title') || document.querySelector('h1')?.textContent.trim() || document.title || 'Video').catch(() => title);
    let videoDetected = false;
    await Promise.all(page.frames().map(async frame => {
      try {
        await scanCaptions(frame, current);
        const videos = await frame.evaluate(() => [...document.querySelectorAll('video')].map(video => ({ url: video.currentSrc || video.src, duration: Number.isFinite(video.duration) ? video.duration : 0, width: video.videoWidth, height: video.videoHeight, ready: video.readyState, referer: location.href, agent: navigator.userAgent })));
        if (current !== generation || frame.isDetached()) return;
        videoDetected ||= videos.length > 0;
        for (const video of videos) {
          catalog.playback(frame, video.duration);
          if (!/^https?:\/\//.test(video.url) || !video.ready || mediaType(video.url) === 'hls') continue;
          catalog.direct({ ...video, title, frame, headers: { referer: video.referer, 'user-agent': video.agent } });
        }
      } catch {}
    }));
    if (current === generation) state.videoDetected = videoDetected;
  }

  async function runQueue(jobs, signal) {
    const results = [];
    try {
      for (let index = 0; index < jobs.length; index++) {
        if (signal.aborted) break;
        const { source, quality } = jobs[index];
        state.percent = null;
        state.message = `Starting ${index + 1}/${jobs.length}: ${title}`;
        try {
          const warnings = [];
          let recovering = false;
          // A click may arrive while the first caption API request is in flight.
          if (source.frame && !source.frame.isDetached()) {
            await scanCaptions(source.frame, generation).catch(() => {});
            source.captions = catalog.get(source.id)?.captions || source.captions;
          }
          const file = await downloadMedia({
            source, quality, title: source.title || title, directory, context: page.context(), signal,
            onStatus: message => { recovering = true; state.percent = null; state.message = message; },
            onWarning: warning => warnings.push(warning),
            onProgress: ({ bytes, percent }) => {
              state.percent = percent;
              state.message = `${recovering ? 'Rebuilding audio' : 'Downloading'} ${index + 1}/${jobs.length} · ${(bytes / 1024 / 1024).toFixed(1)} MB${percent === null ? '' : ` · ${percent}%`}`;
            },
          });
          results.push(`Saved: ${file}`);
          for (const warning of warnings) results.push(`Warning: ${warning}`);
          console.log(`[adfree] downloaded: ${file}`);
        } catch (error) {
          if (signal.aborted) break;
          results.push(`Failed: ${error.message}`);
          console.error(`[adfree] download failed: ${error.message}`);
        }
      }
    } finally {
      state.message = [...results, ...(signal.aborted ? ['Download canceled.'] : [])].join('\n');
      state.busy = false;
      controller = undefined;
    }
  }
  await page.exposeBinding('__adfreeDownloader', async ({ frame }, action, selection) => {
    if (frame !== page.mainFrame()) throw new Error('Use the download control in the main window.');
    if (action === 'scan') await scan();
    else if (action === 'download' && !state.busy) {
      if (!Array.isArray(selection) || !selection.length || selection.length > 40) throw new Error('Select at least one video.');
      const seen = new Set();
      const jobs = selection.map(({ id, quality }) => {
        const source = catalog.get(id);
        if (!source || source.reason || seen.has(id)) throw new Error('A selected video is no longer available. Refresh the list.');
        if (quality && !source.variants.some(variant => variant.url === quality)) throw new Error('Select an available video quality.');
        seen.add(id);
        source.title = title;
        return { source, quality };
      });
      state.busy = true; state.percent = null; state.message = `Preparing ${jobs.length} video${jobs.length === 1 ? '' : 's'}…`;
      controller = new AbortController();
      runQueue(jobs, controller.signal).catch(error => { state.message = error.message; });
    } else if (action === 'cancel') controller?.abort();
    return snapshot();
  });
  await page.addInitScript(mountDownloader);
  await page.evaluate(mountDownloader);
  return snapshot;
}
