import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mailAddressDigest,
  mailAddressDigests,
  MAX_MAIL_LINK_PAYLOAD_LENGTH,
  openMailLinkPayload,
  sealMailLinkPayload,
  type MailLinkPayload,
} from './payload';

const payload: MailLinkPayload = {
  claims: { userId: 'u' },
  mail: { email: 'person@example.com' },
  link: { tokenHash: 'a'.repeat(64), expiresAt: new Date(1_800_000_000_000) },
};

/** The keys as an operator sets them while rotating from `old` to `active`. */
function useKeys(active: string, keys: Record<string, string>): void {
  vi.stubEnv('APP_ENCRYPTION_KEY', keys[active]!);
  vi.stubEnv('APP_ENCRYPTION_KEY_ID', active);
  vi.stubEnv('APP_ENCRYPTION_KEYRING', JSON.stringify(keys));
}
afterEach(() => { vi.unstubAllEnvs(); });

describe('a stored payload', () => {
  it('opens for its own row and purpose only, with everything it was stored with', () => {
    const sealed = sealMailLinkPayload('password_reset', 'row-1', payload);
    expect(openMailLinkPayload('password_reset', 'row-1', sealed)).toEqual(payload);
    expect(openMailLinkPayload('signup', 'row-1', sealed)).toBeNull();
    expect(openMailLinkPayload('password_reset', 'row-2', sealed)).toBeNull();
    expect(openMailLinkPayload('password_reset', 'row-1', JSON.stringify(payload))).toBeNull();
    expect(openMailLinkPayload('password_reset', 'row-1', null)).toBeNull();
  });

  it('has no link before a token exists', () => {
    const sealed = sealMailLinkPayload('signup', 'row-1', { claims: null, mail: {}, link: null });
    expect(openMailLinkPayload('signup', 'row-1', sealed)).toEqual({ claims: null, mail: {}, link: null });
  });

  it('is bounded: a visitor decides what is in it', () => {
    const withName = (length: number) => () => sealMailLinkPayload('signup', 'row-1', { claims: null, mail: { name: 'x'.repeat(length) }, link: null });
    expect(withName(40_000)().length).toBeLessThanOrEqual(MAX_MAIL_LINK_PAYLOAD_LENGTH);
    expect(withName(MAX_MAIL_LINK_PAYLOAD_LENGTH)).toThrow('larger than allowed');
  });
});

describe('address digests', () => {
  it('ignore case and spaces, and are not a plain hash', async () => {
    const { createHash } = await import('node:crypto');
    expect(mailAddressDigest(' Person@Example.com ')).toBe(mailAddressDigest('person@example.com'));
    expect(mailAddressDigest('person@example.com')).not.toBe(createHash('sha256').update('person@example.com').digest('hex'));
  });

  it('find rows written before the key was changed, while the old key is kept', () => {
    const keys = { old: 'old-key-material-old-key-material', next: 'next-key-material-next-key-material' };
    useKeys('old', { old: keys.old });
    const [digest, sealed] = [mailAddressDigest('person@example.com'), sealMailLinkPayload('signup', 'row-1', payload)];

    useKeys('next', keys);
    expect(mailAddressDigest('person@example.com')).not.toBe(digest);
    expect(mailAddressDigests('person@example.com')).toEqual(expect.arrayContaining([digest, mailAddressDigest('person@example.com')]));
    expect(openMailLinkPayload('signup', 'row-1', sealed)).toEqual(payload);

    useKeys('next', { next: keys.next });
    expect(mailAddressDigests('person@example.com')).not.toContain(digest);
    expect(openMailLinkPayload('signup', 'row-1', sealed)).toBeNull();
  });
});
