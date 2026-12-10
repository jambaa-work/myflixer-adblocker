import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { createMediaSession } from './media-session.js';
import { probeMp4, assertComplete } from './media-probe.js';

export function mediaType(url, contentType = '') {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    const mime = contentType.split(';')[0].trim().toLowerCase();
    if (/\.m3u8$/i.test(parsed.pathname) || /mpegurl/.test(mime)) return 'hls';
    if (/\.mpd$/i.test(parsed.pathname) || mime === 'application/dash+xml') return 'dash';
    if (/\.(mp4|webm|mov|m4v|mkv|ogv)$/i.test(parsed.pathname) || /^video\/(mp4|webm|quicktime|x-matroska|ogg)$/.test(mime)) return 'video';
  } catch {}
  return null;
}

function filename(title) {
  const safe = (title || 'video').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').trim();
  let name = '';
  for (const character of safe) {
    if (Buffer.byteLength(name + character) > 160) break;
    name += character;
  }
  return name.replace(/[. ]+$/g, '') || 'video';
}

export async function downloadMedia({ source, title, directory, context, quality, onProgress = () => {}, onStatus = () => {}, onWarning = () => {}, signal, maxDuration }) {
  signal?.throwIfAborted();
  await mkdir(directory, { recursive: true });
  // FFmpeg demuxes adaptive streams, byte ranges, keys and separate audio.
  // Every HTTP request goes through the current browser session's cookies.
  const caption = source.captions?.find(track => track.language === 'eng');
  const session = await createMediaSession({ source, context, quality, signal, caption });
  const output = path.join(directory, `${filename(title)}-${randomUUID()}.mp4`);
  const partial = `${output}.part`;
  let inputDuration = 0;
  try {
    async function assemble(recoverAudio = false) {
      const args = ['-hide_banner', '-loglevel', 'info', '-nostdin', '-y',
        '-protocol_whitelist', 'http,tcp,crypto', '-rw_timeout', '30000000'];
      if (source.type === 'hls') args.push('-allowed_extensions', 'ALL', '-seg_max_retry', '3', '-http_seekable', '0');
      if (recoverAudio) args.push('-fflags', '+discardcorrupt', '-max_error_rate', '0.05');
      args.push('-i', session.url);
      if (session.captionUrl) {
        if (caption.type === 'hls') args.push('-allowed_extensions', 'ALL');
        args.push('-i', session.captionUrl);
      }
      if (maxDuration) args.push('-t', String(maxDuration));
      args.push('-map', '0:v:0', '-map', '0:a:0?');
      if (session.captionUrl) args.push('-map', '1:s:0');
      else args.push('-map', '0:s:m:language:eng?', '-map', '0:s:m:language:en?');
      args.push('-c:v', 'copy', '-c:a', recoverAudio ? 'aac' : 'copy');
      if (recoverAudio) args.push('-b:a', '192k', '-af', 'aresample=async=1');
      args.push('-c:s', 'mov_text',
        '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'handler_name=English CC',
        '-disposition:s:0', 'default', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', '-f', 'mp4', partial);
      let stderr = '';
      let probeLog = '';
      let audioCorruption = false;
      let progress = '';
      await new Promise((resolve, reject) => {
        const child = spawn(process.env.FFMPEG_PATH || ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const cancel = () => child.kill('SIGTERM');
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
        child.stderr.on('data', chunk => {
          stderr = (stderr + chunk).slice(-6000);
          audioCorruption ||= /aac_adtstoasc|Error parsing ADTS frame header/i.test(stderr);
          if (!inputDuration) {
            probeLog = (probeLog + chunk).slice(-64000);
            const duration = probeLog.match(/Input #0,[\s\S]*?Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
            if (duration) inputDuration = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
          }
        });
        child.stdout.on('data', chunk => {
          progress += chunk;
          const lines = progress.split('\n');
          progress = lines.pop();
          for (const line of lines) {
            if (!line.startsWith('out_time_us=')) continue;
            const seconds = Number(line.slice('out_time_us='.length)) / 1e6;
            const duration = maxDuration || source.duration;
            onProgress({ bytes: session.bytes, seconds, percent: duration ? Math.min(99, Math.round(seconds / duration * 100)) : null });
          }
        });
        child.once('error', error => {
          signal?.removeEventListener('abort', cancel);
          reject(new Error(`Could not start FFmpeg: ${error.message}. Run npm install.`));
        });
        child.once('close', code => {
          signal?.removeEventListener('abort', cancel);
          if (signal?.aborted) return reject(signal.reason);
          if (session.failures.size) return reject(new Error([...session.failures.values()][0]));
          if (code !== 0) {
            const detail = stderr.replace(/https?:\/\/[^\s\]]+/g, '[media URL]').trim().slice(-1000);
            const error = new Error(`FFmpeg could not assemble the video. ${detail || `Exit code ${code}.`}`);
            error.audioCorruption = audioCorruption;
            return reject(error);
          }
          resolve();
        });
      });
    }
    try {
      await assemble();
    } catch (error) {
      signal?.throwIfAborted();
      if (source.type !== 'hls' || !error.audioCorruption || session.failures.size) throw error;
      onStatus('Damaged AAC audio detected. Reusing downloaded segments and rebuilding audio…');
      await assemble(true);
      onWarning('Recovered damaged audio. Brief audio gaps or source video glitches may remain.');
    }
    signal?.throwIfAborted();
    if (!(await stat(partial)).size) throw new Error('The stream did not contain any downloadable media.');
    const probe = await probeMp4(partial);
    const expected = Math.max(inputDuration, source.duration || 0, source.playbackDuration || 0);
    assertComplete(probe.duration, maxDuration ? Math.min(expected || maxDuration, maxDuration) : expected);
    await rename(partial, output);
    onProgress({ bytes: session.bytes, percent: 100 });
    return output;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  } finally {
    await session.close();
  }
}
