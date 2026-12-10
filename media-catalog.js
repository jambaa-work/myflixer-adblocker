import { randomUUID } from 'node:crypto';
import { parsePlaylist, attributes } from './media-playlist.js';
import { captionTrack } from './subtitle-tracks.js';

// A source is a presentation, not an individual HTTP response. Master playlists,
// their quality playlists, initialization files and segments belong to one row.
export class MediaCatalog {
  sources = new Map();
  manifests = new Map();
  parents = new Map();
  fragments = new Set();
  captionTracks = new Map();
  renditions = new Set();

  clear() {
    this.sources.clear(); this.manifests.clear(); this.parents.clear(); this.fragments.clear();
    this.captionTracks.clear();
    this.renditions.clear();
  }

  removeFrame(frame) {
    for (const [url, source] of this.sources) if (source.frame === frame) this.sources.delete(url);
    this.captionTracks.delete(frame);
  }

  captions(frame, tracks, headers = {}) {
    if (!this.captionTracks.has(frame)) this.captionTracks.set(frame, new Map());
    const existing = this.captionTracks.get(frame);
    for (const track of tracks) existing.set(track.url, { ...track, headers });
  }

  root(url) {
    for (let depth = 0; this.parents.has(url) && depth < 10; depth++) url = this.parents.get(url);
    return url;
  }

  playlist({ url, text, headers, frame, title }) {
    const info = parsePlaylist(text, url);
    if (!info) return false;
    if (this.manifests.size > 120) this.manifests.delete(this.manifests.keys().next().value);
    this.manifests.set(url, text);
    const children = info.variants.map(variant => variant.url);
    for (const line of info.lines) {
      if (!line.startsWith('#EXT-X-MEDIA:')) continue;
      const rendition = attributes(line);
      if (rendition.TYPE === 'SUBTITLES') {
        const caption = captionTrack({ url: rendition.URI, label: rendition.NAME, language: rendition.LANGUAGE, kind: 'subtitles' }, url);
        if (caption) this.captions(frame, [caption], headers);
      }
      if (rendition.URI) {
        const uri = new URL(rendition.URI, url).href;
        this.renditions.add(uri);
        children.push(uri);
      }
    }
    let existing;
    for (const child of children) {
      if (!this.renditions.has(child)) existing ||= this.sources.get(child);
      this.parents.set(child, url);
      this.sources.delete(child);
    }
    for (const fragment of info.resources) {
      this.fragments.add(fragment);
      this.sources.delete(fragment);
    }
    const root = this.root(url);
    let source = this.sources.get(root);
    if (root === url) {
      source ||= { ...existing, id: existing?.id || randomUUID(), url, type: 'hls', frame, title };
      Object.assign(source, { headers, variants: info.variants, reason: info.reason });
      this.sources.set(root, source);
    }
    if (source && info.segments && !this.renditions.has(url)) {
      source.duration = info.duration;
      source.segments = info.segments;
      if (!source.variants?.length) source.reason = info.reason;
    }
    this.limit();
    return true;
  }

  playback(frame, duration) {
    if (!Number.isFinite(duration) || duration <= 0) return;
    for (const source of this.sources.values()) if (source.frame === frame) source.playbackDuration = duration;
  }

  direct({ url, headers, frame, title, duration, width, height }) {
    if (this.fragments.has(url) || !/^https?:\/\//.test(url)) return;
    const existing = this.sources.get(url);
    if (existing?.type === 'hls') return;
    this.sources.set(url, {
      id: existing?.id || randomUUID(), url, type: 'video', frame, title,
      headers: { ...headers, ...existing?.headers }, duration: duration || existing?.duration,
      variants: [], reason: '', dimensions: width && height ? `${width}×${height}` : existing?.dimensions,
    });
    this.limit();
  }

  limit() {
    if (this.sources.size > 40) this.sources.delete(this.sources.keys().next().value);
  }

  get(id) {
    const source = [...this.sources.values()].find(source => source.id === id);
    return source ? { ...source, captions: [...(this.captionTracks.get(source.frame)?.values() || [])], headers: { ...source.headers }, manifests: new Map(this.manifests) } : null;
  }

  list(title) {
    return [...this.sources.values()].map(source => ({
      id: source.id, title: title || source.title || 'Video',
      format: source.type === 'hls' ? 'HLS stream' : 'Video file',
      provider: source.frame && !source.frame.isDetached() ? new URL(source.frame.url()).hostname : new URL(source.url).hostname,
      duration: source.duration || 0, segments: source.segments || 0,
      dimensions: source.dimensions,
      variants: (source.variants || []).map(variant => ({ id: variant.url, label: variant.label })),
      captions: [...(this.captionTracks.get(source.frame)?.values() || [])].map(track => ({ id: track.url, label: track.label, language: track.language, default: track.default })),
      status: source.reason ? 'unavailable' : 'ready', reason: source.reason || '',
    }));
  }
}
