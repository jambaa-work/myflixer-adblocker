import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import { chromium } from 'playwright';
import ffmpeg from 'ffmpeg-static';
import { downloadMedia, mediaType } from '../media-download.js';
import { installDownloader } from '../downloader.js';
import { MediaCatalog } from '../media-catalog.js';
import { unwrapMedia } from '../media-unwrapper.js';
import { extractCaptionTracks } from '../subtitle-tracks.js';
import { probeMp4 } from '../media-probe.js';
import { createMediaSession } from '../media-session.js';

const run = promisify(execFile);
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489000000017352474200aece1ce90000000467414d410000b18f0bfc61050000000970485973000012740000127401de661f780000000d49444154185763606060600000000500018a33e3000000000049454e44ae426082', 'hex');
let assets;
let payload;
const encode = args => run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const english = 'WEBVTT\n\n00:00:00.100 --> 00:00:02.500\nHello from the English captions.\n';

before(async () => {
  assets = await mkdtemp(path.join(os.tmpdir(), 'adfree-media-'));
  const video = path.join(assets, 'video.mp4');
  await encode(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=12', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '12', '-c:a', 'aac', video]);
  payload = await readFile(video);
  await writeFile(path.join(assets, 'English.vtt'), english);
  await writeFile(path.join(assets, 'French.vtt'), english.replace('Hello from the English captions.', 'Bonjour.'));
  await writeFile(path.join(assets, 'LongEnglish.vtt'), english + '\n00:00:29.000 --> 00:00:30.000\nA full-length subtitle tail.\n');
  await encode(['-i', video, '-i', path.join(assets, 'English.vtt'), '-i', path.join(assets, 'French.vtt'), '-map', '0:v', '-map', '0:a', '-map', '1:s', '-map', '2:s', '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fra', path.join(assets, 'multilingual.mp4')]);
  for (const mode of ['normal', 'video', 'audio', 'encrypted', 'ranges', 'fragmented']) {
    const folder = path.join(assets, mode);
    await mkdir(folder);
    const args = ['-i', video, '-c', 'copy'];
    if (mode === 'video') args.push('-an');
    if (mode === 'audio') args.push('-vn');
    if (mode === 'encrypted') {
      await writeFile(path.join(folder, 'key.bin'), randomBytes(16));
      await writeFile(path.join(folder, 'key-info'), `key.bin\n${path.join(folder, 'key.bin')}\n`);
      args.push('-hls_key_info_file', path.join(folder, 'key-info'));
    }
    if (mode === 'ranges') args.push('-hls_flags', 'single_file');
    if (mode === 'fragmented') args.push('-hls_segment_type', 'fmp4');
    args.push('-hls_time', '1', '-hls_list_size', '0', path.join(folder, 'index.m3u8'));
    await encode(args);
  }
  await mkdir(path.join(assets, 'damaged'));
  for (const name of await readdir(path.join(assets, 'normal'))) {
    let bytes = await readFile(path.join(assets, 'normal', name));
    if (name === 'index1.ts') {
      const starts = [];
      for (let offset = 0; offset + 376 <= bytes.length; offset += 188) {
        if (!(bytes[offset + 1] & 0x40)) continue;
        const control = bytes[offset + 3] >> 4 & 3;
        if (!(control & 1)) continue;
        const start = offset + 4 + (control & 2 ? 1 + bytes[offset + 4] : 0);
        if (bytes[start] !== 0 || bytes[start + 1] !== 0 || bytes[start + 2] !== 1 || bytes[start + 3] < 0xc0 || bytes[start + 3] > 0xdf) continue;
        const pid = (bytes[offset + 1] & 0x1f) << 8 | bytes[offset + 2];
        const nextPid = (bytes[offset + 189] & 0x1f) << 8 | bytes[offset + 190];
        if (pid === nextPid) starts.push(offset);
      }
      assert.ok(starts.length, 'A real AAC PES packet is required for the corruption fixture');
      const offset = starts.at(-1);
      bytes = Buffer.concat([bytes.subarray(0, offset + 188), bytes.subarray(offset + 376)]);
    }
    await writeFile(path.join(assets, 'damaged', name), bytes);
  }
});
after(async () => { if (assets) await rm(assets, { recursive: true, force: true }); });

async function decoded(file) {
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-']);
  assert.match(stderr, /Video: h264/);
  assert.match(stderr, /Audio: aac/);
  assert.match(stderr, /320x180/);
  assert.match(stderr, /video:\d+kB audio:\d+kB/);
  return stderr;
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'adfree-test-'));
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    const url = new URL(request.url, 'http://localhost');
    const text = body => { response.setHeader('Content-Type', 'application/vnd.apple.mpegurl'); response.end(body); };
    if (url.pathname === '/master.m3u8') {
      text('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=160x90\n/low.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180\n/opaque\n');
    } else if (url.pathname === '/separate.m3u8') {
      text('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="/audio/index.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180,AUDIO="audio"\n/video/index.m3u8\n');
    } else if (url.pathname === '/second.m3u8') {
      text((await readFile(path.join(assets, 'normal/index.m3u8'), 'utf8')).replace(/index\d+\.ts/g, name => `/normal/${name}`));
    } else if (url.pathname === '/caption-api') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify([{ label: 'French', language: 'french', url: '/French.vtt' }, { label: 'English', language: 'english', url: '/English.vtt' }]));
    } else if (url.pathname === '/damaged.m3u8' || url.pathname === '/flaky.m3u8') {
      const mode = path.basename(url.pathname, '.m3u8');
      text((await readFile(path.join(assets, 'normal/index.m3u8'), 'utf8')).replace(/index\d+\.ts/g, name => `/${mode}/${name}`));
    } else if (['/opaque', '/low.m3u8', '/broken.m3u8', '/drm.m3u8', '/live.m3u8'].includes(url.pathname)) {
      let playlist = await readFile(path.join(assets, 'normal/index.m3u8'), 'utf8');
      playlist = playlist.replace(/index\d+\.ts/g, name => `/wrapped/${name}`);
      if (url.pathname === '/broken.m3u8') playlist = playlist.replace('/wrapped/index1.ts', '/missing.ts');
      if (url.pathname === '/drm.m3u8') playlist = playlist.replace('#EXTM3U', '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://asset"');
      if (url.pathname === '/live.m3u8') playlist = playlist.replace('#EXT-X-ENDLIST', '');
      response.setHeader('Content-Type', 'text/plain'); response.end(playlist);
    } else if (url.pathname === '/expired.mp4') {
      response.setHeader('Content-Type', 'text/html'); response.end('<html>Sign in</html>');
    } else if (url.pathname === '/disconnect.mp4') {
      response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length * 2 });
      response.write(payload);
      setImmediate(() => response.destroy());
    } else if (url.pathname === '/redirect') {
      response.writeHead(302, { location: '/video.mp4' }); response.end();
    } else if (url.pathname === '/player') {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<video controls></video><script>var suburl=location.origin+'/caption-api';(async()=>{
        await (await fetch('${url.searchParams.has('second') ? '/second.m3u8' : '/master.m3u8'}')).text();
        ${url.searchParams.has('second') ? '' : "await (await fetch('/opaque')).text();"}
        const bytes = await (await fetch('/video.mp4')).arrayBuffer();
        document.querySelector('video').src=URL.createObjectURL(new Blob([bytes],{type:'video/mp4'}));
      })()</script>`);
    } else if (url.pathname === '/empty') {
      response.setHeader('Content-Type', 'text/html'); response.end('<title>No videos</title>');
    } else if (url.pathname === '/' || url.pathname === '/batch') {
      response.setHeader('Content-Type', 'text/html');
      response.end('<title>Test movie</title><style>button{display:none}div{color:red}</style><iframe src="/player"></iframe>' + (url.pathname === '/batch' ? '<iframe src="/player?second=1"></iframe>' : ''));
    } else {
      try {
        const wrapped = url.pathname.startsWith('/wrapped/');
        const relative = wrapped || url.pathname.startsWith('/flaky/') ? 'normal/' + path.basename(url.pathname) : url.pathname.slice(1);
        const location = path.join(assets, relative);
        if (!location.startsWith(assets + path.sep)) throw new Error('Invalid path');
        let bytes = await readFile(location);
        if (url.pathname === '/flaky/index1.ts' && requests.filter(request => request.url === url.pathname).length === 1) bytes = bytes.subarray(0, bytes.length - 1);
        const mime = location.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : location.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';
        if (wrapped) bytes = Buffer.concat([png, bytes]);
        response.setHeader('Content-Type', wrapped ? 'image/png' : mime);
        response.setHeader('Accept-Ranges', 'bytes');
        const range = request.headers.range?.match(/bytes=(\d+)-(\d*)/);
        if (range) {
          const start = Number(range[1]);
          const end = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
          response.statusCode = 206;
          response.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
          bytes = bytes.subarray(start, end + 1);
        }
        response.setHeader('Content-Length', bytes.length);
        response.end(bytes);
      } catch {
        response.writeHead(404); response.end();
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const context = { cookies: async () => [{ name: 'session', value: 'fixture' }] };
  const download = (uri, options = {}) => downloadMedia({
    source: { url: `${base}${uri}`, type: uri.endsWith('.mp4') || uri === '/redirect' ? 'video' : 'hls', headers: { referer: `${base}/player`, origin: base, range: 'bytes=0-1' } },
    title: '../Test: movie?', directory, context, signal: AbortSignal.timeout(20000), ...options,
  });
  return { base, directory, requests, download };
}

test('classifies manifests and whole video files, excluding TS segments and blobs', () => {
  assert.equal(mediaType('https://cdn.test/watch.M3U8?token=1'), 'hls');
  assert.equal(mediaType('https://cdn.test/stream', 'application/vnd.apple.mpegurl'), 'hls');
  assert.equal(mediaType('https://cdn.test/watch', 'video/mp4; codecs=avc1'), 'video');
  assert.equal(mediaType('https://cdn.test/segment.ts', 'video/mp2t'), null);
  assert.equal(mediaType('blob:https://test/video', 'video/mp4'), null);
  assert.equal(mediaType('https://cdn.test/video.mpd'), 'dash');
});

test('groups master, quality playlists and initialization files into one video in either response order', () => {
  const frame = { isDetached: () => false, url: () => 'https://player.test/' };
  const master = { url: 'https://cdn.test/master.m3u8', text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=320x180\nchild.m3u8\n', frame };
  const child = { url: 'https://cdn.test/child.m3u8', text: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\none.ts\n#EXT-X-ENDLIST', frame };
  for (const order of [[master, child], [child, master]]) {
    const catalog = new MediaCatalog();
    for (const item of order) catalog.playlist(item);
    catalog.direct({ url: 'https://cdn.test/init.mp4', frame });
    assert.equal(catalog.list().length, 1);
    assert.equal(catalog.list()[0].duration, 4);
    assert.equal(catalog.list()[0].variants.length, 1);
  }
});

test('unwraps the provider PNG prefix only when followed by actual media', () => {
  const segment = Buffer.alloc(188 * 4, 0);
  for (let offset = 0; offset < segment.length; offset += 188) segment[offset] = 0x47;
  assert.deepEqual(unwrapMedia(Buffer.concat([png, segment])), segment);
  assert.deepEqual(unwrapMedia(png), png);
  assert.deepEqual(unwrapMedia(Buffer.from('not a media segment')), Buffer.from('not a media segment'));
});

test('finds only English captions and ignores other languages and thumbnails', () => {
  const tracks = extractCaptionTracks({ tracks: [
    { file: '/en.vtt', label: 'English (CC)', kind: 'captions' },
    { url: '/fr.vtt', label: 'French', language: 'french' },
    { file: '/thumbnail.vtt', label: 'English', kind: 'thumbnails' },
    { file: '/en-us.vtt', srclang: 'en-US', kind: 'subtitles' },
  ] }, 'https://player.test/config');
  assert.equal(tracks.length, 2);
  assert.ok(tracks.every(track => track.language === 'eng'));
});

async function verifyEnglish(file) {
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-i', file, '-map', '0:s:0', '-f', 'srt', 'pipe:1']);
  assert.equal((stderr.match(/Subtitle: mov_text/g) || []).length, 1);
  assert.match(stderr, /\(eng\): Subtitle/);
  const { stdout } = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', 'pipe:1']);
  assert.match(stdout, /Hello from the English captions/);
  assert.doesNotMatch(stdout, /Bonjour/);
}

test('embeds the player English captions as selectable MP4 timed text with session cookies', async t => {
  const { download, base, requests } = await fixture(t);
  const file = await download('/master.m3u8', { source: {
    url: `${base}/master.m3u8`, type: 'hls', duration: 3,
    captions: [{ url: `${base}/English.vtt`, language: 'eng', type: 'text' }, { url: `${base}/French.vtt`, language: 'fra', type: 'text' }],
  } });
  await decoded(file);
  await verifyEnglish(file);
  assert.equal(requests.find(request => request.url === '/English.vtt').headers.cookie, 'session=fixture');
  assert.ok(!requests.some(request => request.url === '/French.vtt'));
});

test('keeps only English when the original video already has several subtitle languages', async t => {
  const { download } = await fixture(t);
  const file = await download('/multilingual.mp4');
  await verifyEnglish(file);
});

test('remuxes a direct video with its browser session and safe unique filenames', async t => {
  const { download, requests, directory } = await fixture(t);
  const first = await download('/redirect');
  await decoded(first);
  const second = await download('/video.mp4', { title: 'Кино 🎥'.repeat(100) });
  assert.notEqual(first, second);
  assert.ok(Buffer.byteLength(path.basename(second)) < 255);
  assert.equal(path.dirname(first), directory);
  const request = requests.find(request => request.url === '/video.mp4');
  assert.equal(request.headers.cookie, 'session=fixture');
  assert.ok(request.headers.referer.endsWith('/player'));
});

test('checks the video track rather than trusting a longer subtitle/container duration', async t => {
  const { download, base, directory } = await fixture(t);
  const source = { url: `${base}/video.mp4`, type: 'video', duration: 30,
    captions: [{ url: `${base}/LongEnglish.vtt`, language: 'eng', type: 'text' }] };
  await assert.rejects(download('/video.mp4', { source }), /Incomplete video: saved 0m 3s, expected 0m 30s/);
  assert.deepEqual(await readdir(directory), [], 'An incomplete movie must not become a completed MP4');
  source.duration = 3;
  const file = await download('/video.mp4', { source });
  const probe = await probeMp4(file);
  assert.equal(probe.duration, 3);
  assert.ok(probe.tracks.some(track => track.type === 'sbtl' && track.duration >= 30));
});

test('an upstream disconnect is retained as a failure even when it closes the client response', async t => {
  const { base } = await fixture(t);
  const session = await createMediaSession({ source: { url: `${base}/disconnect.mp4`, type: 'video' }, context: { cookies: async () => [] } });
  try {
    const response = await fetch(session.url);
    await assert.rejects(response.arrayBuffer());
    assert.equal(session.failures.size, 1, 'The upstream error must not be misclassified as a user cancellation');
  } finally { await session.close(); }
});

test('downloads PNG-wrapped HLS, keeps audio, and chooses only the requested quality', async t => {
  const { download, requests, base } = await fixture(t);
  const file = await download('/master.m3u8');
  await decoded(file);
  assert.ok(requests.some(request => request.url === '/opaque'));
  assert.ok(!requests.some(request => request.url === '/low.m3u8'));
  requests.length = 0;
  await decoded(await download('/master.m3u8', { quality: `${base}/low.m3u8` }));
  assert.ok(requests.some(request => request.url === '/low.m3u8'));
  assert.ok(!requests.some(request => request.url === '/opaque'));
});

test('combines separately streamed video and audio into one playable MP4', async t => {
  const { download } = await fixture(t);
  await decoded(await download('/separate.m3u8'));
});

test('handles ordinary AES-128 HLS encryption with the session headers on key requests', async t => {
  const { download, requests } = await fixture(t);
  await decoded(await download('/encrypted/index.m3u8'));
  assert.equal(requests.find(request => request.url === '/encrypted/key.bin').headers.cookie, 'session=fixture');
});

test('handles HLS byte ranges and fragmented MP4 initialization segments', async t => {
  const { download, requests } = await fixture(t);
  await decoded(await download('/ranges/index.m3u8'));
  assert.ok(requests.some(request => request.url.endsWith('.ts') && request.headers.range));
  await decoded(await download('/fragmented/index.m3u8'));
});

test('retries an incomplete TS segment before giving any bytes to the muxer', async t => {
  const { download, requests } = await fixture(t);
  const statuses = [];
  const file = await download('/flaky.m3u8', { onStatus: message => statuses.push(message) });
  await decoded(file);
  assert.equal(requests.filter(request => request.url === '/flaky/index1.ts').length, 2);
  assert.deepEqual(statuses, []);
});

test('recovers the AAC packet failure, reuses cached segments, and retains English CC', async t => {
  const { download, requests, base, directory } = await fixture(t);
  const statuses = [];
  const warnings = [];
  const file = await download('/damaged.m3u8', {
    source: { url: `${base}/damaged.m3u8`, type: 'hls', duration: 3, captions: [{ url: `${base}/English.vtt`, language: 'eng', type: 'text' }] },
    onStatus: message => statuses.push(message), onWarning: message => warnings.push(message),
  });
  await decoded(file);
  await verifyEnglish(file);
  assert.equal(statuses.length, 1, 'The first stream-copy attempt must reproduce the AAC mux failure');
  assert.match(statuses[0], /Reusing downloaded segments/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /audio gaps/);
  for (const segment of ['index0.ts', 'index1.ts', 'index2.ts']) {
    assert.equal(requests.filter(request => request.url === `/damaged/${segment}`).length, 1, 'Recovery must not redownload a media segment');
  }
  assert.deepEqual(await readdir(directory), [path.basename(file)]);
});

test('canceling during audio recovery removes the partial movie and stops the retry', async t => {
  const { download, directory } = await fixture(t);
  const controller = new AbortController();
  let recoveryStarted = false;
  await assert.rejects(download('/damaged.m3u8', {
    signal: controller.signal,
    onStatus: () => { recoveryStarted = true; controller.abort(); },
  }), { name: 'AbortError' });
  assert.equal(recoveryStarted, true);
  assert.deepEqual(await readdir(directory), []);
});

test('rejects broken/DRM/live/error-page streams and removes incomplete files', async t => {
  const { download, directory } = await fixture(t);
  for (const [uri, message] of [
    ['/drm.m3u8', /DRM/], ['/live.m3u8', /Live/],
    ['/expired.mp4', /error page/], ['/broken.m3u8', /HTTP 404/],
  ]) {
    await assert.rejects(download(uri), message);
    assert.deepEqual(await readdir(directory), []);
  }
});

test('cancellation kills the assembly process and removes its partial file', async t => {
  const { download, directory } = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(download('/master.m3u8', { signal: controller.signal, onProgress: () => controller.abort() }), { name: 'AbortError' });
  assert.deepEqual(await readdir(directory), []);
});

test('browser checklist groups a playing blob video, lets users select quality, and downloads playable media', async t => {
  const { base, directory } = await fixture(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await installDownloader(page, { directory });
  await page.goto(base);
  await page.getByRole('button', { name: /↓ Videos/ }).click();
  await page.waitForFunction(() => document.querySelector('#adfree-downloader').shadowRoot.querySelectorAll('input[type=checkbox]').length === 1);
  await page.waitForFunction(() => document.querySelector('#adfree-downloader').shadowRoot.querySelector('select').options.length === 3);
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.getByText('English CC available', { exact: false }).first().waitFor();
  const check = page.getByRole('checkbox', { name: 'Test movie' });
  assert.equal(await check.count(), 1);
  assert.equal(await check.evaluate(element => getComputedStyle(element.parentElement).fontFamily.includes('system-ui')), true);
  assert.equal(await page.getByRole('heading', { name: 'Download videos' }).evaluate(element => getComputedStyle(element).color), 'rgb(248, 250, 252)');
  await check.uncheck();
  assert.equal(await page.getByRole('button', { name: /Download selected/ }).isDisabled(), true);
  await check.check();
  await page.getByRole('combobox', { name: 'Video quality' }).selectOption({ label: '180p (320×180)' });
  await page.getByRole('button', { name: /Download selected/ }).click();
  await page.getByRole('status').filter({ hasText: 'Saved:' }).waitFor();
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  await decoded(path.join(directory, files[0]));
  await verifyEnglish(path.join(directory, files[0]));
  const child = page.frames().find(frame => frame.url().endsWith('/player'));
  await assert.rejects(child.evaluate(() => window.__adfreeDownloader('download', [])), /main window/);
  await page.goto(`${base}/empty`);
  await page.getByRole('button', { name: /↓ Videos/ }).click();
  assert.equal(await page.getByRole('checkbox').count(), 0);
  assert.equal(await page.getByRole('button', { name: /Download selected/ }).isDisabled(), true);
});

test('browser checklist queues multiple selected presentations into separate playable files', async t => {
  const { base, directory } = await fixture(t);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await installDownloader(page, { directory });
  await page.goto(`${base}/batch`);
  await page.getByRole('button', { name: /↓ Videos/ }).click();
  await page.waitForFunction(() => document.querySelector('#adfree-downloader').shadowRoot.querySelectorAll('input[type=checkbox]').length === 2);
  await page.getByRole('button', { name: 'Download selected (2)', exact: true }).click();
  await page.waitForFunction(() => {
    const root = document.querySelector('#adfree-downloader').shadowRoot;
    return (root.querySelector('#status').textContent.match(/Saved:/g) || []).length === 2 && root.querySelector('#cancel').hidden;
  });
  const files = await readdir(directory);
  assert.equal(files.length, 2);
  for (const file of files) await decoded(path.join(directory, file));
});
