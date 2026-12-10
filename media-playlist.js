export function attributes(line) {
  return Object.fromEntries([...line.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,\s]*))/g)]
    .map(([, key, quoted, value]) => [key, quoted ?? value]));
}

export function parsePlaylist(text, url) {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim());
  if (lines[0] !== '#EXTM3U') return null;
  const variants = [];
  const resources = [];
  let pending;
  let duration = 0;
  let segments = 0;
  let reason = '';
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) pending = attributes(line);
    else if (line.startsWith('#EXTINF:')) { duration += Number.parseFloat(line.slice(8)) || 0; segments++; }
    else if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const key = attributes(line);
      if (!['NONE', 'AES-128'].includes(key.METHOD) || (key.KEYFORMAT && key.KEYFORMAT !== 'identity')) reason = 'This video uses DRM or unsupported encryption.';
    } else if (line.startsWith('#EXT-X-GAP')) reason = 'This stream contains missing segments.';
    if (line.startsWith('#EXT-X-MAP:')) {
      const map = attributes(line);
      if (map.URI) resources.push(new URL(map.URI, url).href);
    }
    if (line && !line.startsWith('#')) {
      const uri = new URL(line, url).href;
      if (pending) {
        const resolution = pending.RESOLUTION?.split('x').map(Number);
        const quality = resolution && ({ 3840: 2160, 2560: 1440, 1920: 1080, 1280: 720, 854: 480, 640: 360 }[resolution[0]] || resolution[1]);
        variants.push({ url: uri, bandwidth: Number(pending.BANDWIDTH) || 0, label: resolution ? `${quality}p (${resolution[0]}×${resolution[1]})` : `${Math.round(Number(pending.BANDWIDTH || 0) / 1000)} kb/s` });
        pending = undefined;
      } else resources.push(uri);
    }
  }
  if (!variants.length && !lines.includes('#EXT-X-ENDLIST')) reason ||= 'Live stream: a complete video is not available yet.';
  return { variants, resources, duration, segments, reason, lines };
}

export function rewritePlaylist(text, base, register, quality) {
  const info = parsePlaylist(text, base);
  if (!info) throw new Error('The server returned a page instead of a video playlist.');
  if (info.reason) throw new Error(info.reason);
  const chosen = info.variants.find(variant => variant.url === quality) || [...info.variants].sort((a, b) => b.bandwidth - a.bandwidth)[0];
  const lines = [];
  let variant;
  for (const line of info.lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) { variant = line; continue; }
    if (line && !line.startsWith('#')) {
      const uri = new URL(line, base).href;
      if (variant) {
        if (uri === chosen.url) lines.push(variant, register(uri, 'hls'));
        variant = undefined;
      } else lines.push(register(uri, 'media'));
    } else {
      const kind = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/.test(line) ? 'hls' : 'media';
      lines.push(line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${register(new URL(uri, base).href, kind)}"`));
    }
  }
  return lines.join('\n') + '\n';
}
