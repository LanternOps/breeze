import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRINT_LOGO_MIN_LONG_SIDE, TRAY_ICON_MAX_BYTES, checkTrayIconBytes, isTrayIconErrorCode, logoPixelSize } from './logoDataUrl';

function stubImage(mode: 'load' | 'error', w = 0, h = 0) {
  class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = w;
    naturalHeight = h;
    set src(_: string) {
      setTimeout(() => (mode === 'load' ? this.onload?.() : this.onerror?.()), 0);
    }
  }
  vi.stubGlobal('Image', FakeImage);
}

afterEach(() => vi.unstubAllGlobals());

describe('logoPixelSize', () => {
  it('exposes the print minimum', () => {
    expect(PRINT_LOGO_MIN_LONG_SIDE).toBe(600);
  });
  it('resolves natural dimensions', async () => {
    stubImage('load', 140, 35);
    expect(await logoPixelSize('data:image/png;base64,AAAA')).toEqual({ width: 140, height: 35 });
  });
  it('resolves null on error', async () => {
    stubImage('error');
    expect(await logoPixelSize('x')).toBeNull();
  });
  it('resolves null on zero size', async () => {
    stubImage('load', 0, 0);
    expect(await logoPixelSize('x')).toBeNull();
  });
});

// #13240 W03: the browser refuses a tray icon with the API's code, in the
// API's order (apps/api/src/services/trayIcon.ts).
describe('checkTrayIconBytes', () => {
  function png(width: number, height: number, opts: { size?: number; chunk?: string; length?: number } = {}): Uint8Array {
    const bytes = new Uint8Array(opts.size ?? 64);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(bytes.buffer);
    view.setUint32(8, opts.length ?? 13);
    bytes.set([...(opts.chunk ?? 'IHDR')].map(c => c.charCodeAt(0)), 12);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return bytes;
  }

  it('accepts 64 and 1,024 px squares', () => {
    expect(checkTrayIconBytes(png(64, 64))).toBeNull();
    expect(checkTrayIconBytes(png(1024, 1024, { size: TRAY_ICON_MAX_BYTES }))).toBeNull();
  });

  it('refuses a header that is not a PNG IHDR', () => {
    expect(checkTrayIconBytes(png(64, 64, { size: 32 }))).toBe('not_png');
    expect(checkTrayIconBytes(png(64, 64, { chunk: 'IDAT' }))).toBe('not_png');
    expect(checkTrayIconBytes(png(64, 64, { length: 12 }))).toBe('not_png');
    expect(checkTrayIconBytes(png(0, 0))).toBe('not_png');
    expect(checkTrayIconBytes(png(0x80000000, 0x80000000))).toBe('not_png');
  });

  it('checks the size first, then the sides', () => {
    expect(checkTrayIconBytes(new Uint8Array(TRAY_ICON_MAX_BYTES + 1))).toBe('too_large');
    expect(checkTrayIconBytes(png(2048, 64))).toBe('too_large');
    expect(checkTrayIconBytes(png(64, 32))).toBe('not_square');
    expect(checkTrayIconBytes(png(63, 63))).toBe('too_small');
  });

  it('knows the four API codes and nothing else', () => {
    expect(['not_png', 'not_square', 'too_small', 'too_large'].every(isTrayIconErrorCode)).toBe(true);
    expect(isTrayIconErrorCode('VALIDATION_FAILED')).toBe(false);
    expect(isTrayIconErrorCode(undefined)).toBe(false);
  });
});
