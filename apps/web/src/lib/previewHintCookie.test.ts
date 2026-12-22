// The preview hint cookie (#13604): after the features store reads the signed-in partner's
// preview features, the web app writes the partner-granted keys to a plain session cookie so the
// Astro server can serve a preview page's shell. A hint, never an authority.
import { afterEach, describe, expect, it, vi } from 'vitest';

// The previewable list is pinned here so these cases do not depend on which keys ship as previewable.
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
  parsePreviewHint,
  writePreviewHintCookie,
} from './previewHintCookie';

function hintCookie(): string | undefined {
  return document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${PREVIEW_HINT_COOKIE}=`))
    ?.slice(PREVIEW_HINT_COOKIE.length + 1);
}

describe('parsePreviewHint', () => {
  it('keeps only partner-previewable hidden keys, dedupes, and ignores junk and server-wide-only keys', () => {
    expect(parsePreviewHint(undefined)).toEqual([]);
    expect(parsePreviewHint('')).toEqual([]);
    expect(parsePreviewHint('device_compare')).toEqual(['device_compare']);
    // Registry order, deduped, whatever the separator a hand edit used.
    expect(parsePreviewHint('asset_circuits.device_compare.asset_circuits')).toEqual(['device_compare', 'asset_circuits']);
    expect(parsePreviewHint('device_compare, asset_circuits')).toEqual(['device_compare', 'asset_circuits']);
    // c2c_backup is hidden but not partner-previewable; pam is beta; the rest are not keys.
    expect(parsePreviewHint('c2c_backup.pam.Device_Compare.*.all.<script>')).toEqual([]);
    expect(parsePreviewHint('c2c_backup.device_compare')).toEqual(['device_compare']);
  });

  it('ignores an oversized value', () => {
    expect(parsePreviewHint(`device_compare.${'x'.repeat(5000)}`)).toEqual([]);
  });
});

describe('writePreviewHintCookie / clearPreviewHintCookie', () => {
  afterEach(() => {
    clearPreviewHintCookie();
  });

  it('writes the partner-previewable keys on / with SameSite=Lax and a 30-day lifetime, without Secure on http', () => {
    const writes: string[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
    const spy = vi.spyOn(document, 'cookie', 'set').mockImplementation(function (this: Document, value: string) {
      writes.push(value);
      descriptor.set!.call(this, value);
    });
    try {
      writePreviewHintCookie(['asset_circuits', 'device_compare']);
    } finally {
      spy.mockRestore();
    }
    expect(writes).toHaveLength(1);
    const attrs = writes[0]!.split(';').map((part) => part.trim());
    expect(attrs[0]).toBe(`${PREVIEW_HINT_COOKIE}=device_compare.asset_circuits`);
    expect(attrs).toContain('Path=/');
    expect(attrs).toContain('SameSite=Lax');
    // Survives a browser restart while the sign-in lasts; every reset clears it.
    expect(attrs).toContain(`Max-Age=${PREVIEW_HINT_MAX_AGE_SECONDS}`);
    expect(PREVIEW_HINT_MAX_AGE_SECONDS).toBe(30 * 24 * 60 * 60);
    expect(attrs.some((a) => /^expires=/i.test(a))).toBe(false);
    // This document is http: a Secure cookie would never be stored.
    expect(window.location.protocol).toBe('http:');
    expect(attrs).not.toContain('Secure');
    expect(parsePreviewHint(hintCookie())).toEqual(['device_compare', 'asset_circuits']);
  });

  it('never writes a key that is not partner-previewable', () => {
    writePreviewHintCookie(['c2c_backup' as never, 'device_compare']);
    expect(hintCookie()).toBe('device_compare');
  });

  it('an empty list clears the cookie, and clear removes it', () => {
    writePreviewHintCookie(['device_compare']);
    expect(hintCookie()).toBe('device_compare');
    writePreviewHintCookie([]);
    expect(hintCookie()).toBeUndefined();
    writePreviewHintCookie(['device_compare']);
    clearPreviewHintCookie();
    expect(hintCookie()).toBeUndefined();
  });
});
