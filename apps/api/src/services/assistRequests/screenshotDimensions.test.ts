import { describe, expect, it } from 'vitest';
import { jpeg, png, webpVp8, webpVp8l, webpVp8x } from '../../__tests__/helpers/syntheticLogos';
import { screenshotDimensionRefusal } from './attachments';

describe('request screenshot dimensions', () => {
  it.each([
    ['PNG IHDR', 'image/png', png(800, 600)],
    ['baseline JPEG with APP0 and DHT before SOF0', 'image/jpeg', jpeg(800, 600)],
    ['progressive JPEG with APP0 and DHT before SOF2', 'image/jpeg', jpeg(800, 600, 0xc2)],
    ['lossy WebP VP8', 'image/webp', webpVp8(800, 600)],
    ['lossless WebP VP8L', 'image/webp', webpVp8l(800, 600)],
    ['extended WebP VP8X', 'image/webp', webpVp8x(800, 600)],
    ['maximum width', 'image/webp', webpVp8l(16_384, 1)],
    ['maximum height', 'image/jpeg', jpeg(1, 16_384)],
    ['100 megapixels', 'image/png', png(10_000, 10_000)],
  ] as const)('accepts %s', (_label, mime, bytes) => {
    expect(screenshotDimensionRefusal(mime, bytes)).toBeNull();
  });

  it.each([
    ['wide PNG', 'image/png', png(16_385, 1)],
    ['tall JPEG', 'image/jpeg', jpeg(1, 16_385, 0xc2)],
    ['large VP8 frame', 'image/webp', webpVp8(10_000, 10_001)],
    ['large VP8L frame', 'image/webp', webpVp8l(10_001, 10_000)],
    ['wide VP8X canvas', 'image/webp', webpVp8x(16_385, 1)],
  ] as const)('returns dimensions_too_large for a %s', (_label, mime, bytes) => {
    expect(screenshotDimensionRefusal(mime, bytes)).toBe('dimensions_too_large');
  });

  const shortChunk = Buffer.from(webpVp8x(1, 1));
  shortChunk.writeUInt32LE(1, 16);
  it.each([
    ['zero width', 'image/png', png(0, 30)],
    ['truncated IHDR height', 'image/png', png(1, 1).slice(0, 23)],
    ['partial IHDR payload', 'image/png', png(1, 1).slice(0, 26)],
    ['JPEG scan before SOF', 'image/jpeg', Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2])],
    ['truncated JPEG frame header', 'image/jpeg', jpeg(64, 32).slice(0, -5)],
    ['partial lossy frame', 'image/webp', webpVp8(1, 2).slice(0, 29)],
    ['partial lossless frame', 'image/webp', webpVp8l(1, 2).slice(0, 24)],
    ['partial extended header', 'image/webp', webpVp8x(1, 2).slice(0, 29)],
    ['chunk shorter than its canvas fields', 'image/webp', shortChunk],
  ] as const)('requires a readable image header (%s)', (_label, mime, bytes) => {
    expect(screenshotDimensionRefusal(mime, bytes)).toBe('unsupported_type');
  });
});
