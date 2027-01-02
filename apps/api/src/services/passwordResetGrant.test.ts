/**
 * Password-reset grants: where a new link is kept, and that a link of the
 * previous version (sealed, in Redis) still works.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./mailLinks/store', async () => (await import('../testUtils/fakeMailLinkStore')).fakeMailLinkStore);

import { fakeMailLinks, resetFakeMailLinks } from '../testUtils/fakeMailLinkStore';
import {
  consumePasswordResetGrant,
  hashPasswordResetToken,
  issuePasswordResetGrant,
  passwordResetGrantKey,
  sealedPasswordResetGrantKey,
} from './passwordResetGrant';
import { sealServerSealedGrant } from './serverSealedGrant';

class FakeRedis {
  store = new Map<string, string>();
  async getdel(key: string) {
    const v = this.store.get(key) ?? null;
    this.store.delete(key);
    return v;
  }
}

let redis: FakeRedis;
beforeEach(() => { redis = new FakeRedis(); resetFakeMailLinks(); });

const grant = () => ({ userId: randomUUID(), passwordResetEpoch: 2, email: 'Pat@Example.test ' });

describe('password-reset grants', () => {
  it('keeps a new link out of Redis, by the hash of its token, and honours it once', async () => {
    const g = grant();
    const token = await issuePasswordResetGrant(redis, g);
    expect(redis.store.size).toBe(0);
    expect(fakeMailLinks).toEqual([expect.objectContaining({ purpose: 'password_reset', tokenHash: hashPasswordResetToken(token) })]);

    expect(await consumePasswordResetGrant(redis, token)).toEqual({
      status: 'ok',
      grant: { userId: g.userId, passwordResetEpoch: 2, email: 'pat@example.test' },
    });
    expect(await consumePasswordResetGrant(redis, token)).toEqual({ status: 'missing' });
  });

  it('refuses a stored link whose content does not open', async () => {
    const token = await issuePasswordResetGrant(redis, grant());
    fakeMailLinks[0]!.claims = null;
    expect(await consumePasswordResetGrant(redis, token)).toEqual({ status: 'refused', reason: 'signature' });
  });

  it('honours a link the previous version mailed, once', async () => {
    const claims = { userId: randomUUID(), passwordResetEpoch: 4, email: 'pat@example.test' };
    const key = sealedPasswordResetGrantKey(hashPasswordResetToken('earlier-token'));
    expect(key).toMatch(/^reset:sealed:[0-9a-f]{64}$/);
    redis.store.set(key, sealServerSealedGrant('password-reset', key, claims, { ttlSeconds: 3600 }));

    expect(await consumePasswordResetGrant(redis, 'earlier-token')).toEqual({ status: 'ok', grant: claims });
    expect(await consumePasswordResetGrant(redis, 'earlier-token')).toEqual({ status: 'missing' });
  });

  it('still refuses an unsealed grant stored by a release before sealing, and consumes it', async () => {
    const key = passwordResetGrantKey(hashPasswordResetToken('earlier-token'));
    redis.store.set(key, JSON.stringify({ userId: randomUUID(), passwordResetEpoch: 1, email: 'a@example.test' }));
    expect(await consumePasswordResetGrant(redis, 'earlier-token')).toEqual({ status: 'refused', reason: 'unsealed' });
    expect(redis.store.has(key)).toBe(false);
  });
});
