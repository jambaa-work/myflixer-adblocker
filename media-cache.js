import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mediaUnwrapper } from './media-unwrapper.js';

// Commit a segment only after its entire response has arrived. Keeping the
// completed bytes on disk lets a remux retry reuse them without downloading the
// beginning of a long movie a second time. No browser secrets are stored here.
export async function createSegmentCache({ get, signal, onBytes = () => {} }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'adfree-segments-'));
  const entries = new Map();
  const pending = new Set();
  let retries = 0;

  async function load(url, range) {
    const file = path.join(directory, randomUUID());
    const partial = `${file}.part`;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      let response;
      try {
        response = await get(url, range);
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(`The video server returned HTTP ${response.status}. Reload the player to refresh its session.`);
          error.retryable = false; // HTTP retries already happen in get().
          throw error;
        }
        if (/text\/html|application\/json/i.test(response.headers.get('content-type') || '')) {
          await response.body?.cancel();
          throw new Error('The video server returned an error page instead of a media segment.');
        }
        let received = 0;
        const meter = new Transform({ transform(chunk, encoding, callback) { received += chunk.length; onBytes(chunk.length); callback(null, chunk); } });
        await pipeline(Readable.fromWeb(response.body), meter, mediaUnwrapper(), createWriteStream(partial, { flags: 'w' }), { signal });
        const expected = Number(response.headers.get('content-length'));
        if (expected && !response.headers.has('content-encoding') && received !== expected) {
          throw new Error('The server sent an incomplete media segment.');
        }
        const { size } = await stat(partial);
        if (!size) throw new Error('The server sent an empty media segment.');
        const handle = await open(partial, 'r');
        let prefix;
        try {
          const bytes = Buffer.alloc(188 * 3);
          const result = await handle.read(bytes, 0, bytes.length, 0);
          prefix = bytes.subarray(0, result.bytesRead);
        } finally { await handle.close(); }
        const isTS = [0, 1, 2].every(packet => prefix[packet * 188] === 0x47);
        if (isTS && size % 188 !== 0) throw new Error('The server sent a truncated MPEG-TS packet.');
        const headers = { 'content-type': 'application/octet-stream', 'content-length': size };
        let status = response.status;
        if (size === received && response.headers.has('content-range')) headers['content-range'] = response.headers.get('content-range');
        else if (status === 206) status = 200; // A removed PNG prefix changes byte offsets.
        await rename(partial, file);
        return { file, headers, status };
      } catch (error) {
        await response?.body?.cancel().catch(() => {});
        await rm(partial, { force: true });
        signal.throwIfAborted();
        if (error.retryable === false || attempt === 2) throw error;
        retries++;
      }
    }
  }

  return {
    get retries() { return retries; },
    async get(url, range) {
      const key = `${url}\n${range || ''}`;
      if (!entries.has(key)) {
        const job = load(url, range);
        entries.set(key, job);
        pending.add(job);
        job.then(() => pending.delete(job), () => { entries.delete(key); pending.delete(job); });
      }
      return entries.get(key);
    },
    async send(cached, request, response) {
      response.writeHead(cached.status, cached.headers);
      if (request.method === 'HEAD') response.end();
      else await pipeline(createReadStream(cached.file), response);
    },
    async close() {
      await Promise.allSettled([...pending]);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
