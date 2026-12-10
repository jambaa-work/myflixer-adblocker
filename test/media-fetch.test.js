import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { fetchMedia } from '../media-fetch.js';

async function serverFor(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/video`;
}

test('a healthy video transfer can run longer than its request inactivity timeout', async t => {
  const url = await serverFor(t, (request, response) => {
    response.writeHead(200, { 'Content-Type': 'video/mp4' });
    response.write('start');
    let chunks = 0;
    const timer = setInterval(() => {
      response.write('.');
      if (++chunks === 10) { clearInterval(timer); response.end('end'); }
    }, 40);
    response.on('close', () => clearInterval(timer));
  });
  const response = await fetchMedia(url, {}, 150);
  assert.equal(await response.text(), 'start..........end');
});

test('a stalled body still times out, so a dead server cannot hang a download', async t => {
  const url = await serverFor(t, (request, response) => { response.write('start'); });
  const response = await fetchMedia(url, {}, 75);
  await assert.rejects(response.text());
});

test('an interrupted HTTP body is reported as an error rather than normal EOF', async t => {
  const url = await serverFor(t, (request, response) => {
    response.writeHead(200, { 'Content-Length': 100 });
    response.write('short');
    setImmediate(() => response.destroy());
  });
  const response = await fetchMedia(url);
  await assert.rejects(response.text());
});
