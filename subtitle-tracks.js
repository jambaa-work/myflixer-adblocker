export function subtitleLanguage(value = '') {
  return /^(en|eng|english)(?:$|[-_\s(\[])/i.test(value) ? 'eng' : 'und';
}

export function captionTrack(track, base) {
  const kind = String(track.kind || '').toLowerCase();
  if (kind && !['captions', 'subtitles'].includes(kind)) return null;
  const address = track.file || track.url || track.src;
  if (typeof address !== 'string') return null;
  try {
    const url = new URL(address, base);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!kind && !/\.(vtt|srt)(?:$|\?)/i.test(url.href)) return null;
    const language = track.srclang || track.language || track.lang || '';
    const code = subtitleLanguage(language) === 'eng' || subtitleLanguage(track.label || '') === 'eng' ? 'eng' : 'und';
    if (code !== 'eng') return null;
    return { url: url.href, language: 'eng', label: 'English CC', default: true, type: /\.m3u8$/i.test(url.pathname) ? 'hls' : 'text' };
  } catch { return null; }
}

export function extractCaptionTracks(data, base) {
  const tracks = new Map();
  let visited = 0;
  function visit(value, depth) {
    if (!value || typeof value !== 'object' || depth > 6 || ++visited > 2000) return;
    if (!Array.isArray(value)) {
      const track = captionTrack(value, base);
      if (track) tracks.set(track.url, track);
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  }
  visit(data, 0);
  return [...tracks.values()];
}

// Serialized into each player frame. Read public player configurations and DOM
// tracks, including captions that have not been selected or fetched yet.
export function readPlayerCaptions() {
  const tracks = [...document.querySelectorAll('video track')].map(track => ({ src: track.src, label: track.label, srclang: track.srclang, kind: track.kind, default: track.default }));
  try { for (const item of window.jwplayer?.()?.getPlaylist?.() || []) tracks.push(...(item.tracks || [])); } catch {}
  try {
    for (const player of Object.values(window.videojs?.getPlayers?.() || {})) {
      for (const track of Array.from(player.remoteTextTracks?.() || [])) tracks.push({ src: track.src, label: track.label, language: track.language, kind: track.kind });
    }
  } catch {}
  try {
    for (const player of [...(window.Artplayer?.instances || []), window.art, window.player]) {
      const subtitle = player?.option?.subtitle;
      if (subtitle?.url) tracks.push({ ...subtitle, kind: 'subtitles' });
    }
  } catch {}
  const apis = typeof window.suburl === 'string' && /^https?:\/\//.test(window.suburl) ? [window.suburl] : [];
  return { tracks, apis, base: location.href, agent: navigator.userAgent };
}
