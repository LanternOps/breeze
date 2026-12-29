/**
 * A random RFC 4122 version-4 UUID that works on any origin (#12802).
 *
 * `crypto.randomUUID` exists only in a secure context, so on a plain-HTTP origin
 * that is not localhost (a self-hosted server reached by LAN address) a direct
 * call throws and the action needing the id silently does nothing.
 * `crypto.getRandomValues` is available in every context, so it backs the
 * fallback. The result is always a v4 UUID string, so ids the API validates as
 * UUIDs (message ids, idempotency keys) stay valid.
 *
 * Use this instead of `crypto.randomUUID` anywhere in apps/web/src; the guard in
 * `lib/__tests__/no-direct-random-uuid.test.ts` enforces it.
 */
export function randomUuid(): string {
  const c: Crypto | undefined = typeof globalThis.crypto === 'undefined' ? undefined : globalThis.crypto;

  if (typeof c?.randomUUID === 'function') return c.randomUUID();

  if (typeof c?.getRandomValues !== 'function') {
    throw new Error('randomUuid: this browser exposes no Web Crypto random source (crypto.getRandomValues)');
  }

  const bytes = c.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant 10xx
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
