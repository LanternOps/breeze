import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUuid } from './randomUuid';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('randomUuid (#12802)', () => {
  it('uses crypto.randomUUID when the context provides it', () => {
    const native = vi.fn(() => '11111111-2222-4333-8444-555555555555');
    vi.stubGlobal('crypto', { randomUUID: native, getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });

    expect(randomUuid()).toBe('11111111-2222-4333-8444-555555555555');
    expect(native).toHaveBeenCalledTimes(1);
  });

  it('builds a v4 UUID from getRandomValues on a non-secure origin (no randomUUID)', () => {
    const real = globalThis.crypto;
    // A plain-HTTP, non-localhost origin: getRandomValues exists, randomUUID does not.
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    expect((globalThis.crypto as Partial<Crypto>).randomUUID).toBeUndefined();

    const ids = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const id = randomUuid();
      expect(id).toMatch(V4);
      ids.add(id);
    }
    expect(ids.size).toBe(200);
  });

  it('sets the version and variant bits regardless of the random bytes', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: <T extends ArrayBufferView>(buf: T): T => {
        new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).fill(0xff);
        return buf;
      },
    });
    expect(randomUuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');

    vi.stubGlobal('crypto', {
      getRandomValues: <T extends ArrayBufferView>(buf: T): T => {
        new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).fill(0x00);
        return buf;
      },
    });
    expect(randomUuid()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('throws a clear error when no Web Crypto source exists at all', () => {
    vi.stubGlobal('crypto', undefined);
    expect(() => randomUuid()).toThrow(/Web Crypto/);
  });
});
