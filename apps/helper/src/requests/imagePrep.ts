/*
 * Prepare a screenshot for a request (#13240 W06, plan Task 29).
 *
 * The image is decoded with the browser's own decoder and drawn into a
 * fresh canvas, so the bytes uploaded are a new PNG or JPEG: nothing from
 * the original file (EXIF, location, comments) goes with it.
 *
 * - Refused before decoding: a file above 64 MiB; not a PNG, JPEG, WebP, GIF
 *   or BMP by its first bytes; a header whose size cannot be read (a JPEG's
 *   segment chain is walked to its frame header); a declared size above
 *   16,384 px on a side or 100 megapixels. The decoded size is checked too.
 * - The long side is scaled down to 2,560 px.
 * - PNG unless that is above 4 MiB, then JPEG at quality 0.85. A result
 *   above 10 MiB (the API's limit) is refused.
 */

export type PreparedType = 'image/png' | 'image/jpeg';

export interface PreparedImage {
  blob: Blob;
  contentType: PreparedType;
  width: number;
  height: number;
}

export type ImagePrepError = 'not_image' | 'unreadable' | 'dimensions_too_large' | 'too_large';

export class ImagePrepFailure extends Error {
  constructor(readonly kind: ImagePrepError) {
    super(kind);
    this.name = 'ImagePrepFailure';
  }
}

export interface DecodedImage {
  width: number;
  height: number;
  /** What `encode` draws (an ImageBitmap in the browser). */
  source: unknown;
  close?: () => void;
}

export interface ImageCodec {
  decode(blob: Blob): Promise<DecodedImage>;
  encode(source: unknown, width: number, height: number, type: PreparedType, quality?: number): Promise<Blob>;
}

export const MAX_LONG_SIDE = 2560;
export const ENCODE_JPEG_ABOVE = 4 * 1024 * 1024;
export const JPEG_QUALITY = 0.85;
/** The API's limit for one screenshot. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_SIDE = 16_384;
export const MAX_PIXELS = 100_000_000;
/** Above this the file is not read at all. */
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Uint8Array, at: number, text: string) => startsWith(b, [...text].map((c) => c.charCodeAt(0)), at);

/** A JPEG's frame header is looked for over at most this many segments, and this many bytes. */
export const JPEG_MAX_SEGMENTS = 512;
export const JPEG_MAX_SCAN = 16 * 1024 * 1024;

export type ImageHeader = { width: number; height: number } | { notImage: true } | { unreadable: true };
const UNREADABLE = { unreadable: true } as const;

async function readRange(file: Blob, start: number, end: number): Promise<Uint8Array> {
  const part = file.slice(start, end);
  if (typeof part.arrayBuffer === 'function') return new Uint8Array(await part.arrayBuffer());
  return new Uint8Array(
    await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(part);
    }),
  );
}

const sized = (width: number, height: number): ImageHeader => (width > 0 && height > 0 ? { width, height } : UNREADABLE);

/**
 * Walk a JPEG's segment chain from after SOI to the first frame header
 * (SOF), reading four bytes per segment. Any break in the chain, a scan or
 * end marker first, or more than the segment or byte bound, is unreadable.
 */
async function jpegFrameSize(file: Blob): Promise<ImageHeader> {
  const end = Math.min(file.size, JPEG_MAX_SCAN);
  let pos = 2;
  for (let hop = 0; hop < JPEG_MAX_SEGMENTS; hop++) {
    if (pos + 2 > end) return UNREADABLE;
    const m = await readRange(file, pos, pos + 4);
    if (m.length < 2 || m[0] !== 0xff) return UNREADABLE;
    const marker = m[1]!;
    if (marker === 0xff) {
      pos += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos += 2; // a marker with no length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda || m.length < 4) return UNREADABLE;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const f = await readRange(file, pos + 5, pos + 9);
      if (f.length < 4) return UNREADABLE;
      return sized((f[2]! << 8) | f[3]!, (f[0]! << 8) | f[1]!);
    }
    const len = (m[2]! << 8) | m[3]!;
    if (len < 2) return UNREADABLE;
    pos += 2 + len;
  }
  return UNREADABLE;
}

/**
 * Is this a PNG, JPEG, WebP, GIF or BMP, and what size does its header
 * declare? PNG, WebP, GIF and BMP are read at their fixed offsets; a JPEG's
 * segment chain is walked to its frame header. A header that cannot be read
 * is `unreadable`, and such an image is never decoded.
 */
export async function imageHeader(file: Blob): Promise<ImageHeader> {
  const b = await readRange(file, 0, 32);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const has = (n: number) => b.length >= n;
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return has(24) && ascii(b, 12, 'IHDR') ? sized(view.getUint32(16), view.getUint32(20)) : UNREADABLE;
  }
  if (startsWith(b, [0xff, 0xd8, 0xff])) return jpegFrameSize(file);
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) {
    if (ascii(b, 12, 'VP8X') && has(30)) {
      const u24 = (at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
      return sized(u24(24) + 1, u24(27) + 1);
    }
    if (ascii(b, 12, 'VP8L') && has(25)) {
      const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!];
      return sized(1 + (b0 | ((b1 & 0x3f) << 8)), 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)));
    }
    if (ascii(b, 12, 'VP8 ') && has(30)) {
      return sized(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    }
    return UNREADABLE;
  }
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) {
    return has(10) ? sized(view.getUint16(6, true), view.getUint16(8, true)) : UNREADABLE;
  }
  if (ascii(b, 0, 'BM')) {
    return has(26) ? sized(Math.abs(view.getInt32(18, true)), Math.abs(view.getInt32(22, true))) : UNREADABLE;
  }
  return { notImage: true };
}

const tooBig = (width: number, height: number) => width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS;

/** The browser codec: `createImageBitmap` to decode, a canvas to re-encode. */
export const browserCodec: ImageCodec = {
  async decode(blob) {
    const bitmap = await createImageBitmap(blob);
    return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
  },
  encode(source, width, height, type, quality) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return Promise.reject(new Error('no 2d context'));
    if (type === 'image/jpeg') {
      // JPEG has no transparency: a white page instead of black.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source as CanvasImageSource, 0, 0, width, height);
    return new Promise((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode failed'))), type, quality),
    );
  },
};

export async function prepareImage(file: Blob, codec: ImageCodec = browserCodec): Promise<PreparedImage> {
  if (file.size > MAX_INPUT_BYTES) throw new ImagePrepFailure('too_large');
  let header: ImageHeader;
  try {
    header = await imageHeader(file);
  } catch {
    throw new ImagePrepFailure('unreadable');
  }
  if ('notImage' in header) throw new ImagePrepFailure('not_image');
  // The decoder only sees an image whose declared size is known and within the limits.
  if ('unreadable' in header) throw new ImagePrepFailure('unreadable');
  if (tooBig(header.width, header.height)) throw new ImagePrepFailure('dimensions_too_large');

  let decoded: DecodedImage;
  try {
    decoded = await codec.decode(file);
  } catch {
    throw new ImagePrepFailure('unreadable');
  }
  try {
    const { width: w, height: h } = decoded;
    if (!(w > 0 && h > 0)) throw new ImagePrepFailure('unreadable');
    if (tooBig(w, h)) throw new ImagePrepFailure('dimensions_too_large');
    const scale = Math.min(1, MAX_LONG_SIDE / Math.max(w, h));
    const width = Math.max(1, Math.round(w * scale));
    const height = Math.max(1, Math.round(h * scale));

    let contentType: PreparedType = 'image/png';
    let blob: Blob;
    try {
      blob = await codec.encode(decoded.source, width, height, 'image/png', undefined);
      if (blob.size > ENCODE_JPEG_ABOVE) {
        contentType = 'image/jpeg';
        blob = await codec.encode(decoded.source, width, height, 'image/jpeg', JPEG_QUALITY);
      }
    } catch {
      throw new ImagePrepFailure('unreadable');
    }
    if (blob.size > MAX_UPLOAD_BYTES) throw new ImagePrepFailure('too_large');
    // The encoder's type, whatever the Blob claims.
    return { blob: new Blob([blob], { type: contentType }), contentType, width, height };
  } finally {
    decoded.close?.();
  }
}
