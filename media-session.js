import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { rewritePlaylist } from './media-playlist.js';
import { mediaUnwrapper } from './media-unwrapper.js';
import { createSegmentCache } from './media-cache.js';
import { fetchMedia } from './media-fetch.js';

// The short-lived loopback proxy rewrites playlist URIs and applies the correct
// browser cookies to each upstream host. FFmpeg never receives browser secrets.
export async function createMediaSession({ source, context, quality, signal, caption }) {
  const entries = new Map();
  const ids = new Map();
  const token = randomUUID();
  const controller = new AbortController();
  const jobSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const session = { bytes: 0, failures: new Map() };
  let origin;
  function register(url, kind = 'media') {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported media address in playlist.');
    const key = `${kind}:${url}`;
    if (!ids.has(key)) {
      const id = String(entries.size);
      ids.set(key, id);
      entries.set(id, { url, kind });
    }
    return `${origin}/${token}/${ids.get(key)}/${kind === 'hls' ? 'playlist.m3u8' : 'media.bin'}`;
  }
  const originals = source.manifests || new Map();
  const sourceUrl = new URL(source.url);
  if (!['http:', 'https:'].includes(sourceUrl.protocol)) throw new Error('Unsupported video address.');
  const sourceOrigin = sourceUrl.origin;
  const baseHeaders = Object.fromEntries(Object.entries(source.headers || {})
    .map(([key, value]) => [key.toLowerCase(), value])
    .filter(([key]) => !['host', 'cookie', 'range', 'connection', 'content-length', 'accept-encoding'].includes(key) && !key.startsWith(':')));

  async function upstream(url, range, clientSignal, extraHeaders) {
    const requestSignal = AbortSignal.any([jobSignal, clientSignal]);
    for (let redirects = 0; redirects < 10; redirects++) {
      const overrides = Object.fromEntries(Object.entries(extraHeaders || {}).filter(([key]) => ['referer', 'user-agent', 'origin', 'accept'].includes(key)));
      const headers = { ...baseHeaders, ...overrides };
      if (new URL(url).origin !== sourceOrigin) delete headers.authorization;
      const cookies = await context.cookies(url);
      if (cookies.length) headers.cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
      if (range) headers.range = range;
      let response;
      for (let attempt = 0; attempt < 3; attempt++) {
        response = await fetchMedia(url, { headers, signal: requestSignal, redirect: 'manual' });
        if (response.status !== 429 && response.status < 500) break;
        if (attempt < 2) {
          await response.body?.cancel();
          await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location) throw new Error('The video server returned an invalid redirect.');
        url = new URL(location, url).href;
        if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Unsupported video redirect.');
        continue;
      }
      return response;
    }
    throw new Error('Too many video redirects.');
  }

  const cache = source.type === 'hls' ? await createSegmentCache({
    get: (url, range) => upstream(url, range, jobSignal), signal: jobSignal,
    onBytes: bytes => { session.bytes += bytes; },
  }) : null;

  const server = createServer(async (request, response) => {
    const [, suppliedToken, id] = (request.url || '').split('/');
    const entry = entries.get(id);
    if (suppliedToken !== token || !entry || !['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(404).end();
      return;
    }
    const client = new AbortController();
    response.once('close', () => { if (!response.writableEnded) client.abort(); });
    const range = /^bytes=\d*-\d*$/.test(request.headers.range || '') ? request.headers.range : undefined;
    try {
      jobSignal.throwIfAborted();
      if (cache && entry.kind === 'media' && !originals.has(entry.url)) {
        const cached = await cache.get(entry.url, range);
        await cache.send(cached, request, response);
        session.failures.delete(entry.url);
        return;
      }
      let text = originals.get(entry.url);
      let remote;
      if (text === undefined) {
        remote = await upstream(entry.url, range, client.signal, entry.captionHeaders);
        if (!remote.ok) {
          await remote.body?.cancel();
          throw new Error(`The video server returned HTTP ${remote.status}. Reload the player to refresh its session.`);
        }
        const mime = remote.headers.get('content-type') || '';
        if (entry.kind === 'hls' || /mpegurl/i.test(mime)) text = await remote.text();
        else if (/text\/html|application\/json/i.test(mime)) {
          await remote.body?.cancel();
          throw new Error('The video server returned an error page instead of a media segment.');
        }
      }
      if (text !== undefined) {
        originals.set(entry.url, text);
        const playlist = rewritePlaylist(text, remote?.url || entry.url, register, entry.url === source.url ? quality : undefined);
        response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(playlist) });
        response.end(request.method === 'HEAD' ? undefined : playlist);
      } else {
        const headers = {};
        for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
          if (remote.headers.has(key)) headers[key] = remote.headers.get(key);
        }
        if (remote.headers.has('content-encoding')) delete headers['content-length'];
        if (source.type === 'hls') {
          delete headers['content-length'];
          headers['content-type'] = 'application/octet-stream';
        }
        response.writeHead(remote.status, headers);
        if (request.method === 'HEAD') {
          await remote.body?.cancel();
          response.end();
        } else {
          const meter = new Transform({ transform(chunk, encoding, callback) { session.bytes += chunk.length; callback(null, chunk); } });
          const transforms = source.type === 'hls' ? [mediaUnwrapper()] : [];
          const input = Readable.fromWeb(remote.body);
          input.once('error', error => {
            if (!jobSignal.aborted && !client.signal.aborted) {
              error.fromUpstream = true;
              session.failures.set(entry.url, error.message);
            }
          });
          await pipeline(input, meter, ...transforms, response);
        }
      }
      session.failures.delete(entry.url);
    } catch (error) {
      if (!jobSignal.aborted && (!client.signal.aborted || error.fromUpstream)) session.failures.set(entry.url, error.message);
      if (!response.headersSent) response.writeHead(502).end('Media request failed.');
      else response.destroy();
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    controller.abort();
    await cache?.close();
    throw error;
  }
  origin = `http://127.0.0.1:${server.address().port}`;
  session.url = register(source.url, source.type === 'hls' ? 'hls' : 'media');
  if (caption) {
    session.captionUrl = register(caption.url, caption.type === 'hls' ? 'hls' : 'caption');
    const id = ids.get(`${caption.type === 'hls' ? 'hls' : 'caption'}:${caption.url}`);
    entries.get(id).captionHeaders = caption.headers;
  }
  session.close = async () => {
    controller.abort();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await cache?.close();
  };
  return session;
}
