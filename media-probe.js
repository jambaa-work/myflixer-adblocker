import { open } from 'node:fs/promises';

// Read the VIDEO track's duration. Container duration can be misleading when a
// full-length subtitle track is attached to a truncated video.
export async function probeMp4(file) {
  const handle = await open(file, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    async function bytes(position, count) {
      const buffer = Buffer.alloc(count);
      const { bytesRead } = await handle.read(buffer, 0, count, position);
      if (bytesRead !== count) throw new Error('The MP4 has an incomplete metadata box.');
      return buffer;
    }
    async function boxes(start, end) {
      const result = [];
      for (let offset = start; offset + 8 <= end;) {
        const header = await bytes(offset, 8);
        let size = header.readUInt32BE(0);
        const type = header.toString('ascii', 4, 8);
        let headerSize = 8;
        if (size === 1) { size = Number((await bytes(offset + 8, 8)).readBigUInt64BE()); headerSize = 16; }
        if (size === 0) size = end - offset;
        if (!Number.isSafeInteger(size) || size < headerSize || offset + size > end) throw new Error('The MP4 contains an invalid or truncated box.');
        result.push({ type, start: offset + headerSize, end: offset + size });
        offset += size;
      }
      return result;
    }
    const root = await boxes(0, fileSize);
    const moov = root.find(box => box.type === 'moov');
    if (!moov) throw new Error('The MP4 was not finalized: movie metadata is missing.');
    const tracks = [];
    for (const track of (await boxes(moov.start, moov.end)).filter(box => box.type === 'trak')) {
      const mdia = (await boxes(track.start, track.end)).find(box => box.type === 'mdia');
      if (!mdia) continue;
      const children = await boxes(mdia.start, mdia.end);
      const hdlr = children.find(box => box.type === 'hdlr');
      const mdhd = children.find(box => box.type === 'mdhd');
      if (!hdlr || !mdhd) continue;
      const type = (await bytes(hdlr.start + 8, 4)).toString('ascii');
      const version = (await bytes(mdhd.start, 1))[0];
      const timing = await bytes(mdhd.start + (version === 1 ? 20 : 12), version === 1 ? 12 : 8);
      const timescale = timing.readUInt32BE(0);
      const ticks = version === 1 ? Number(timing.readBigUInt64BE(4)) : timing.readUInt32BE(4);
      tracks.push({ type, duration: timescale ? ticks / timescale : 0 });
    }
    const duration = Math.max(0, ...tracks.filter(track => track.type === 'vide').map(track => track.duration));
    if (!duration) throw new Error('The MP4 does not contain a playable video track.');
    return { duration, tracks, bytes: fileSize };
  } finally { await handle.close(); }
}

export function assertComplete(actual, expected) {
  if (!Number.isFinite(expected) || expected <= 0) throw new Error('The source duration could not be verified. The video has not been marked complete.');
  const tolerance = Math.max(0.25, Math.min(5, expected * 0.01));
  if (actual + tolerance < expected) {
    const describe = seconds => `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
    throw new Error(`Incomplete video: saved ${describe(actual)}, expected ${describe(expected)}. The transfer ended early; try downloading again.`);
  }
}
