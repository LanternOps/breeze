import type { AvatarMime } from './avatarStorage';
import { pngDimensions } from './pngDimensions';

interface Dimensions {
  width: number;
  height: number;
}

/** SOF0–SOF15 occupy this range along with DHT, JPG and DAC. */
function isSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegDimensions(header: Buffer): Dimensions | null {
  if (header.length < 4 || header.readUInt16BE(0) !== 0xffd8) return null;
  let offset = 2;
  while (offset + 4 <= header.length) {
    if (header[offset] !== 0xff) return null;
    while (header[offset] === 0xff) offset++;
    if (offset >= header.length) return null;
    const marker = header[offset++]!;
    // TEM and restart markers carry only their marker code.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda || offset + 2 > header.length) return null;
    const length = header.readUInt16BE(offset);
    if (length < 2 || offset + length > header.length) return null;
    if (isSofMarker(marker)) {
      // A frame header has eight fixed bytes and three bytes per component.
      if (length < 11 || length !== 8 + 3 * header[offset + 7]!) return null;
      return { height: header.readUInt16BE(offset + 3), width: header.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  return null;
}

function webpDimensions(header: Buffer): Dimensions | null {
  if (header.length < 20 || header.toString('latin1', 0, 4) !== 'RIFF'
    || header.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunkSize = header.readUInt32LE(16);
  // RIFF counts bytes after its length field, including 'WEBP' and the chunk header.
  if (header.readUInt32LE(4) < 12 + chunkSize) return null;
  switch (header.toString('latin1', 12, 16)) {
    case 'VP8 ':
      // Key frame, sync code, then two 14-bit dimensions.
      if (chunkSize < 10 || header.length < 30 || (header[20]! & 1) !== 0
        || header.readUIntBE(23, 3) !== 0x9d012a) return null;
      return { width: header.readUInt16LE(26) & 0x3fff, height: header.readUInt16LE(28) & 0x3fff };
    case 'VP8L': {
      // The lossless header packs width minus one and height minus one into its size word.
      if (chunkSize < 5 || header.length < 25 || header[20] !== 0x2f || (header[24]! >>> 5) !== 0) return null;
      const bits = header.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case 'VP8X':
      // Four flag/reserved bytes followed by two 24-bit canvas dimensions minus one.
      if (chunkSize !== 10 || header.length < 30) return null;
      return { width: header.readUIntLE(24, 3) + 1, height: header.readUIntLE(27, 3) + 1 };
    default:
      return null;
  }
}

/** Read the dimensions declared in the image header, before compressed pixel data. */
export function imageDimensions(mime: AvatarMime, bytes: Uint8Array): Dimensions | null {
  // A Buffer view supplies endian-aware reads for the same bytes.
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (mime) {
    // Signature, chunk length/type, 13 IHDR bytes, and CRC.
    case 'image/png': return header.length >= 33 ? pngDimensions(header) : null;
    case 'image/jpeg': return jpegDimensions(header);
    case 'image/webp': return webpDimensions(header);
  }
}
