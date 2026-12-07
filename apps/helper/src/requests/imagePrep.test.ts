import { describe, expect, it, vi } from 'vitest';

import {
  ENCODE_JPEG_ABOVE,
  ImagePrepFailure,
  MAX_INPUT_BYTES,
  headerInfo,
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

describe('headerInfo', () => {
  it('reads PNG, JPEG and WebP sizes from the header', () => {
    expect(headerInfo(pngHeader(6000, 4000))).toEqual({ width: 6000, height: 4000 });
    expect(headerInfo(jpegHeader(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(headerInfo(webpVp8x(3000, 2000))).toEqual({ width: 3000, height: 2000 });
  });

  it('knows an image whose size is further in, and refuses what is not an image', () => {
    expect(headerInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0]))).toEqual({});
    expect(headerInfo(new TextEncoder().encode('%PDF-1.7 hello'))).toBeNull();
    expect(headerInfo(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(headerInfo(new Uint8Array([]))).toBeNull();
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

  it('checks the decoded size when the header does not give it', async () => {
    const c = codec({ width: 20_000, height: 100 });
    const jpeg = blobOf(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0]), 'image/jpeg');
    expect(await failure(prepareImage(jpeg, c))).toBe('dimensions_too_large');
    expect(c.decode).toHaveBeenCalled();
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
