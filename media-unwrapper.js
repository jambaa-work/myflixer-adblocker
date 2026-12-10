import { Transform } from 'node:stream';

const png = Buffer.from('89504e470d0a1a0a', 'hex');

// Some players receive valid tiny PNGs followed by the actual transport stream.
// Remove only a complete PNG prefix followed by a recognizable media payload.
export function unwrapMedia(buffer) {
  if (!buffer.subarray(0, 8).equals(png)) return buffer;
  let offset = 8;
  while (offset + 12 <= buffer.length && offset < 65536) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > buffer.length) break;
    if (buffer.toString('ascii', offset + 4, offset + 8) === 'IEND') {
      const ts = [0, 1, 2].every(packet => buffer[end + packet * 188] === 0x47);
      const mp4 = ['ftyp', 'styp', 'moof'].includes(buffer.toString('ascii', end + 4, end + 8));
      return ts || mp4 ? buffer.subarray(end) : buffer;
    }
    offset = end;
  }
  return buffer;
}

export function mediaUnwrapper() {
  let chunks = [];
  let size = 0;
  let decided = false;
  return new Transform({
    transform(chunk, encoding, callback) {
      if (decided) return callback(null, chunk);
      chunks.push(chunk); size += chunk.length;
      if (size < 8) return callback();
      const prefix = Buffer.concat(chunks, size);
      if (!prefix.subarray(0, 8).equals(png) || size >= 65536) {
        decided = true; chunks = [];
        return callback(null, unwrapMedia(prefix));
      }
      callback();
    },
    flush(callback) {
      if (!decided && size) this.push(unwrapMedia(Buffer.concat(chunks, size)));
      callback();
    },
  });
}
