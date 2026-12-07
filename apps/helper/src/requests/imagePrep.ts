/*
 * Prepare a screenshot for a request (#13240 W06, plan Task 29).
 *
 * The image is decoded with the browser's own decoder and drawn into a
 * fresh canvas, so the bytes uploaded are a new PNG or JPEG: nothing from
 * the original file (EXIF, location, comments) goes with it.
 *
 * - Refused before decoding: not a PNG, JPEG, WebP, GIF or BMP by its first
 *   bytes; a file above 64 MiB; a header that names more than 16,384 px on a
 *   side or 100 megapixels. When the header does not give the size, the same
 *   limits are checked after decoding.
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
const HEADER_BYTES = 64 * 1024;

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Uint8Array, at: number, text: string) => startsWith(b, [...text].map((c) => c.charCodeAt(0)), at);

/**
 * Is this a raster image the decoder may take, and what size does its header
 * name? `null`: not one. `{}`: one, but the size is not in these bytes.
 */
export function headerInfo(b: Uint8Array): { width?: number; height?: number } | null {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const has = (n: number) => b.length >= n;
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return has(24) && ascii(b, 12, 'IHDR') ? { width: view.getUint32(16), height: view.getUint32(20) } : {};
  }
  if (startsWith(b, [0xff, 0xd8, 0xff])) {
    let i = 2;
    while (i + 4 <= b.length) {
      if (b[i] !== 0xff) return {};
      const marker = b[i + 1]!;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      const len = view.getUint16(i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        return has(i + 9) ? { height: view.getUint16(i + 5), width: view.getUint16(i + 7) } : {};
      }
      if (len < 2) return {};
      i += 2 + len;
    }
    return {};
  }
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) {
    if (ascii(b, 12, 'VP8X') && has(30)) {
      const u24 = (at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
      return { width: u24(24) + 1, height: u24(27) + 1 };
    }
    if (ascii(b, 12, 'VP8L') && has(25)) {
      const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!];
      return { width: 1 + (b0 | ((b1 & 0x3f) << 8)), height: 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) };
    }
    if (ascii(b, 12, 'VP8 ') && has(30)) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
    return {};
  }
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) {
    return has(10) ? { width: view.getUint16(6, true), height: view.getUint16(8, true) } : {};
  }
  if (ascii(b, 0, 'BM')) {
    return has(26) ? { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) } : {};
  }
  return null;
}

const tooBig = (width: number, height: number) => width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS;

async function readHead(file: Blob): Promise<Uint8Array> {
  const part = file.slice(0, HEADER_BYTES);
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
  let head: Uint8Array;
  try {
    head = await readHead(file);
  } catch {
    throw new ImagePrepFailure('unreadable');
  }
  const header = headerInfo(head);
  if (!header) throw new ImagePrepFailure('not_image');
  if (header.width !== undefined && header.height !== undefined && tooBig(header.width, header.height)) {
    throw new ImagePrepFailure('dimensions_too_large');
  }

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
