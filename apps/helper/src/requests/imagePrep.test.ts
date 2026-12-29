import { describe, expect, it, vi } from 'vitest';

import {
  ENCODE_JPEG_ABOVE,
  ImagePrepFailure,
  MAX_INPUT_BYTES,
  imageHeader,
  JPEG_MAX_SEGMENTS,
  prepareImage,
  type ImageCodec,
} from './imagePrep';

/** A PNG signature and IHDR naming `width` x `height`, then `extra` bytes. */
function pngHeader(width: number, height: number, extra: number[] = []): Uint8Array {
  const b = new Uint8Array(33 + extra.length);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  b.set(extra, 33);
  return b;
}

function jpegHeader(width: number, height: number): Uint8Array {
  // SOI, an APP1 (EXIF-like) segment, then SOF0.
  const app1 = [0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03];
  return new Uint8Array([0xff, 0xd8, ...app1, ...sof, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
}

function webpVp8x(width: number, height: number): Uint8Array {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
  const w = width - 1;
  const h = height - 1;
  b.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff, h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 24);
  return b;
}

const blobOf = (bytes: Uint8Array, type = 'image/png') => new Blob([bytes as BlobPart], { type });

/** A codec double: decodes to the size it is given, encodes to blobs of chosen sizes. */
function codec(
  size: { width: number; height: number } | Error,
  encoded: Partial<Record<'image/png' | 'image/jpeg', number>> = {},
) {
  const close = vi.fn();
  const c = {
    decode: vi.fn(async () => {
      if (size instanceof Error) throw size;
      return { width: size.width, height: size.height, source: 'decoded' as unknown, close };
    }),
    encode: vi.fn(async (_src: unknown, _width: number, _height: number, type: 'image/png' | 'image/jpeg') =>
      new Blob([new Uint8Array(encoded[type] ?? 1000)], { type }),
    ),
  } satisfies ImageCodec;
  return { ...c, close };
}

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ImagePrepFailure);
    return (err as ImagePrepFailure).kind;
  }
  throw new Error('expected a refusal');
}

/** A JPEG: SOI, then the given segments (marker, payload length), then SOF0 naming width x height. */
function jpegWith(segments: Array<[number, number]>, width: number, height: number, sof = true): Uint8Array {
  const parts: number[] = [0xff, 0xd8];
  for (const [marker, len] of segments) {
    parts.push(0xff, marker, (len + 2) >> 8, (len + 2) & 0xff);
    for (let k = 0; k < len; k++) parts.push(0);
  }
  if (sof) parts.push(0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  else parts.push(0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0);
  return new Uint8Array(parts);
}

describe('imageHeader', () => {
  it('reads PNG, JPEG and WebP sizes from the header', async () => {
    expect(await imageHeader(blobOf(pngHeader(6000, 4000)))).toEqual({ width: 6000, height: 4000 });
    expect(await imageHeader(blobOf(jpegHeader(1920, 1080)))).toEqual({ width: 1920, height: 1080 });
    expect(await imageHeader(blobOf(webpVp8x(3000, 2000)))).toEqual({ width: 3000, height: 2000 });
  });

  it('walks a JPEG segment chain to the frame header, past two APP1 segments', async () => {
    const jpeg = jpegWith([[0xe0, 14], [0xe1, 30_000], [0xe1, 50_000], [0xdb, 67]], 4032, 3024);
    expect(await imageHeader(blobOf(jpeg, 'image/jpeg'))).toEqual({ width: 4032, height: 3024 });
  });

  it('finds a frame header further in than any fixed window', async () => {
    const jpeg = jpegWith([[0xe1, 65_000], [0xe2, 65_000], [0xed, 65_000]], 20_000, 100);
    expect(await imageHeader(blobOf(jpeg, 'image/jpeg'))).toEqual({ width: 20_000, height: 100 });
  });

  it('refuses a JPEG whose header cannot be read', async () => {
    // No frame header before the scan.
    expect(await imageHeader(blobOf(jpegWith([[0xe0, 14]], 0, 0, false), 'image/jpeg'))).toEqual({ unreadable: true });
    // The chain is cut short.
    expect(await imageHeader(blobOf(jpegWith([[0xe1, 100]], 10, 10).subarray(0, 50), 'image/jpeg'))).toEqual({ unreadable: true });
    // Not a marker where one must be.
    expect(await imageHeader(blobOf(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0, 0x00, 0x00]), 'image/jpeg'))).toEqual({ unreadable: true });
    // More segments than the bound.
    const many = Array.from({ length: JPEG_MAX_SEGMENTS + 1 }, () => [0xe5, 1] as [number, number]);
    expect(await imageHeader(blobOf(jpegWith(many, 10, 10), 'image/jpeg'))).toEqual({ unreadable: true });
  });

  it('refuses a PNG or WebP whose fixed-offset header is missing', async () => {
    expect(await imageHeader(blobOf(pngHeader(10, 10).subarray(0, 20)))).toEqual({ unreadable: true });
    const noIhdr = pngHeader(10, 10);
    noIhdr.set([0x58, 0x58, 0x58, 0x58], 12);
    expect(await imageHeader(blobOf(noIhdr))).toEqual({ unreadable: true });
    const unknownChunk = webpVp8x(10, 10);
    unknownChunk.set([0x41, 0x4c, 0x50, 0x48], 12); // ALPH
    expect(await imageHeader(blobOf(unknownChunk, 'image/webp'))).toEqual({ unreadable: true });
    expect(await imageHeader(blobOf(webpVp8x(10, 10).subarray(0, 26), 'image/webp'))).toEqual({ unreadable: true });
  });

  it('says what is not an image', async () => {
    expect(await imageHeader(blobOf(new TextEncoder().encode('%PDF-1.7 hello')))).toEqual({ notImage: true });
    expect(await imageHeader(blobOf(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toEqual({ notImage: true });
    expect(await imageHeader(blobOf(new Uint8Array([])))).toEqual({ notImage: true });
  });
});

describe('prepareImage', () => {
  it('prepareImage downsizes a 6000x4000 image to 2560 on the long side', async () => {
    const c = codec({ width: 6000, height: 4000 });
    const out = await prepareImage(blobOf(pngHeader(6000, 4000)), c);
    expect(out).toMatchObject({ width: 2560, height: 1707, contentType: 'image/png' });
    expect(c.encode).toHaveBeenCalledWith('decoded', 2560, 1707, 'image/png', undefined);
    expect(c.close).toHaveBeenCalled();
  });

  it('keeps the size of an image that already fits, and always re-encodes it', async () => {
    const c = codec({ width: 1280, height: 720 }, { 'image/png': 5000 });
    const original = blobOf(pngHeader(1280, 720, [1, 2, 3, 4, 5]));
    const out = await prepareImage(original, c);
    expect(out).toMatchObject({ width: 1280, height: 720, contentType: 'image/png' });
    // The bytes uploaded are the encoder's, never the original file (no metadata carried over).
    expect(out.blob).not.toBe(original);
    expect(out.blob.size).toBe(5000);
  });

  it('re-encodes as JPEG at 0.85 when the PNG would exceed 4 MiB', async () => {
    const c = codec({ width: 2000, height: 2000 }, { 'image/png': ENCODE_JPEG_ABOVE + 1, 'image/jpeg': 900_000 });
    const out = await prepareImage(blobOf(jpegHeader(2000, 2000), 'image/jpeg'), c);
    expect(out.contentType).toBe('image/jpeg');
    expect(c.encode).toHaveBeenLastCalledWith('decoded', 2000, 2000, 'image/jpeg', 0.85);
  });

  it('keeps PNG at exactly 4 MiB', async () => {
    const c = codec({ width: 2000, height: 2000 }, { 'image/png': ENCODE_JPEG_ABOVE });
    expect((await prepareImage(blobOf(pngHeader(2000, 2000)), c)).contentType).toBe('image/png');
  });

  it('refuses a result over 10 MiB', async () => {
    const c = codec({ width: 2000, height: 2000 }, { 'image/png': 11 << 20, 'image/jpeg': 11 << 20 });
    expect(await failure(prepareImage(blobOf(pngHeader(2000, 2000)), c))).toBe('too_large');
  });

  it('refuses a non-image without decoding it', async () => {
    const c = codec({ width: 10, height: 10 });
    const pdf = new Blob([new TextEncoder().encode('%PDF-1.7')], { type: 'image/png' });
    expect(await failure(prepareImage(pdf, c))).toBe('not_image');
    expect(c.decode).not.toHaveBeenCalled();
  });

  it('refuses an image the decoder rejects', async () => {
    const c = codec(new Error('decode failed'));
    expect(await failure(prepareImage(blobOf(pngHeader(100, 100)), c))).toBe('unreadable');
  });

  it.each([
    ['wider than 16,384 px', 16_385, 100],
    ['taller than 16,384 px', 100, 16_385],
    ['above 100 megapixels', 12_000, 9_000],
  ])('refuses an image %s from its header, before decoding', async (_name, width, height) => {
    const c = codec({ width, height });
    expect(await failure(prepareImage(blobOf(pngHeader(width, height)), c))).toBe('dimensions_too_large');
    expect(c.decode).not.toHaveBeenCalled();
  });

  it('never decodes an image whose size the header does not give', async () => {
    const c = codec({ width: 100, height: 100 });
    const jpeg = blobOf(jpegWith([[0xe0, 14]], 0, 0, false), 'image/jpeg');
    expect(await failure(prepareImage(jpeg, c))).toBe('unreadable');
    expect(c.decode).not.toHaveBeenCalled();
  });

  it('refuses a JPEG over the limits whose frame header sits behind two APP1 segments, before decoding', async () => {
    const c = codec({ width: 100, height: 100 });
    const jpeg = blobOf(jpegWith([[0xe1, 60_000], [0xe1, 60_000]], 20_000, 100), 'image/jpeg');
    expect(await failure(prepareImage(jpeg, c))).toBe('dimensions_too_large');
    expect(c.decode).not.toHaveBeenCalled();
  });

  it('still checks the decoded size', async () => {
    const c = codec({ width: 20_000, height: 100 });
    expect(await failure(prepareImage(blobOf(pngHeader(100, 100)), c))).toBe('dimensions_too_large');
    expect(c.close).toHaveBeenCalled();
    expect(c.encode).not.toHaveBeenCalled();
  });

  it('refuses a file above the input limit before reading it', async () => {
    const c = codec({ width: 10, height: 10 });
    const big = { size: MAX_INPUT_BYTES + 1, type: 'image/png', slice: vi.fn() } as unknown as Blob;
    expect(await failure(prepareImage(big, c))).toBe('too_large');
    expect(big.slice).not.toHaveBeenCalled();
  });
});
