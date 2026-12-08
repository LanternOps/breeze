import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ordinaryPng } from './__fixtures__/pngImageData';
import { jpeg, png } from '../__tests__/helpers/syntheticLogos';
import { readPartnerTrayIcon, validateTrayIconDataUrl } from './trayIcon';

const dataUrl = (bytes: Uint8Array) => 'data:image/png;base64,' + Buffer.from(bytes).toString('base64');

describe('validateTrayIconDataUrl', () => {
  it.each([0, 65_536])('accepts a 64×64 PNG with padding to %i bytes', (padTo) => {
    const bytes = Buffer.from(png(64, 64, padTo));
    expect(validateTrayIconDataUrl(dataUrl(bytes))).toEqual({
      ok: true, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), side: 64,
    });
  });
  it('recognizes PNG bytes from a data URL with an unspecified media type', () => {
    const value = 'data:;base64,' + Buffer.from(png(64, 64)).toString('base64');
    expect(validateTrayIconDataUrl(value)).toMatchObject({ ok: true, side: 64 });
  });
  it.each([
    [dataUrl(jpeg(64, 64)), 'not_png'],
    [dataUrl(png(64, 32)), 'not_square'],
    [dataUrl(png(32, 32)), 'too_small'],
    [dataUrl(png(64, 64, 65_537)), 'too_large'],
    [dataUrl(png(64, 64, 70_000)), 'too_large'],
    [dataUrl(png(64, 64).slice(0, 24)), 'not_png'],
    ['https://example.test/icon.png', 'not_png'],
    [dataUrl(png(64, 64)) + '!', 'not_png'],
  ])('returns the validation code %#', (value, code) => {
    expect(validateTrayIconDataUrl(value!)).toEqual({ ok: false, code });
  });
});

describe('tray icon dimensions', () => {
  it.each([64, 1024])('accepts the inclusive side boundary %i', (side) => {
    expect(validateTrayIconDataUrl(dataUrl(png(side, side)))).toMatchObject({ ok: true, side });
  });

  it('refuses a compressed 4096-square PNG within the encoded byte budget', () => {
    const bytes = ordinaryPng({ width: 4096, height: 4096, bitDepth: 1, colorType: 0 });
    expect(bytes.length).toBeLessThan(65_536);
    expect(validateTrayIconDataUrl(dataUrl(bytes))).toEqual({ ok: false, code: 'too_large' });
  });

  it.each([
    [1025, 1025, 'too_large'],
    [0, 0, 'not_png'],
    [0, 64, 'not_png'],
    [64, 0, 'not_png'],
    [0x80000000, 64, 'not_png'],
    [64, 0x80000000, 'not_png'],
    [0xffffffff, 0xffffffff, 'not_png'],
  ] as const)('validates both IHDR dimensions %i × %i', (width, height, code) => {
    const bytes = ordinaryPng({ width: 64, height: 64 });
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    expect(validateTrayIconDataUrl(dataUrl(bytes))).toEqual({ ok: false, code });
  });
});

describe('readPartnerTrayIcon', () => {
  it.each([undefined, '', null])('treats %j as a cleared setting', (trayIconUrl) => {
    expect(readPartnerTrayIcon({ branding: { trayIconUrl } })).toBeNull();
  });
});
