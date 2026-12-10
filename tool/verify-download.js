// A bounded smoke test against the most recently inspected real player.
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import { downloadMedia } from '../media-download.js';

const report = JSON.parse(await readFile('.diagnostics/player.json', 'utf8'));
const manifest = report.records.find(record => record.playlist?.includes('#EXT-X-STREAM-INF:'));
if (!manifest) throw new Error('Inspect a playing video first.');
const file = await downloadMedia({
  source: { url: manifest.url, type: 'hls', headers: manifest.headers, manifests: new Map([[manifest.url, manifest.playlist]]) },
  title: 'verified-sample', directory: '.diagnostics', context: { cookies: async () => [] },
  maxDuration: 8, signal: AbortSignal.timeout(90000),
  onProgress: ({ bytes, percent }) => console.log('DOWNLOAD', (bytes / 1024 / 1024).toFixed(1), 'MB', percent),
});
const { stderr } = await promisify(execFile)(ffmpeg, ['-hide_banner', '-i', file, '-t', '8', '-f', 'null', '-']);
console.log(stderr.split('\n').filter(line => /Duration:|Stream #|video:/.test(line)).join('\n'));
console.log('VERIFIED', file);
