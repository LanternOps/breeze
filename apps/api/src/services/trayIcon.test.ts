import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { jpeg, png } from '../__tests__/helpers/syntheticLogos';
import { validateTrayIconDataUrl } from './trayIcon';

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
