// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://breeze.example.test/" }
// The preview hint cookie (#13604) on an https document carries Secure, on both the write and the clear.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits', 'device_compare'] as const),
  };
});

import {
  PREVIEW_HINT_COOKIE,
  PREVIEW_HINT_MAX_AGE_SECONDS,
  clearPreviewHintCookie,
  writePreviewHintCookie,
} from './previewHintCookie';

/** The attributes of every value assigned to document.cookie while `run` executes; the writes still land. */
function captureCookieWrites(run: () => void): string[][] {
  const writes: string[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
  const spy = vi.spyOn(document, 'cookie', 'set').mockImplementation(function (this: Document, value: string) {
    writes.push(value);
    descriptor.set!.call(this, value);
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return writes.map((write) => write.split(';').map((part) => part.trim()));
}

describe('preview hint cookie on an https document', () => {
  afterEach(() => {
    clearPreviewHintCookie();
  });

  it('writes with Secure, Path=/, SameSite=Lax and the 30-day lifetime', () => {
    expect(window.location.protocol).toBe('https:');
    const writes = captureCookieWrites(() => writePreviewHintCookie(['device_compare']));
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toBe(`${PREVIEW_HINT_COOKIE}=device_compare`);
    expect(writes[0]).toEqual(
      expect.arrayContaining(['Path=/', 'SameSite=Lax', 'Secure', `Max-Age=${PREVIEW_HINT_MAX_AGE_SECONDS}`]),
    );
    expect(document.cookie).toContain(`${PREVIEW_HINT_COOKIE}=device_compare`);
  });

  it('clears with Secure and Max-Age=0', () => {
    writePreviewHintCookie(['device_compare']);
    const writes = captureCookieWrites(() => clearPreviewHintCookie());
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toBe(`${PREVIEW_HINT_COOKIE}=`);
    expect(writes[0]).toEqual(expect.arrayContaining(['Path=/', 'SameSite=Lax', 'Secure', 'Max-Age=0']));
    expect(document.cookie).not.toContain(PREVIEW_HINT_COOKIE);
  });
});
