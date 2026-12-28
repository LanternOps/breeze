/**
 * Password-reset grants against an in-memory cache: where an issued grant is
 * stored, and what a release before sealing (which consumes `reset:<sha256>`
 * with GETDEL and then parses JSON) can see of it.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  consumePasswordResetGrant,
  hashPasswordResetToken,
  issuePasswordResetGrant,
  passwordResetGrantKey,
} from './passwordResetGrant';

class FakeRedis {
  store = new Map<string, string>();
  async setex(key: string, _ttl: number, value: string) { this.store.set(key, value); return 'OK'; }
  async getdel(key: string) {
    const v = this.store.get(key) ?? null;
    this.store.delete(key);
    return v;
  }
}

let redis: FakeRedis;
beforeEach(() => { redis = new FakeRedis(); });

const grant = () => ({ userId: randomUUID(), passwordResetEpoch: 2, email: 'Pat@Example.test ' });

describe('password-reset grants', () => {
  it('a release before sealing finds no grant for a token this release issued, and does not consume it', async () => {
    const g = grant();
    const token = await issuePasswordResetGrant(redis, g);

    // The earlier release's GETDEL on reset:<sha256>.
    expect(await redis.getdel(passwordResetGrantKey(hashPasswordResetToken(token)))).toBeNull();

    expect(await consumePasswordResetGrant(redis, token)).toEqual({
      status: 'ok',
      grant: { userId: g.userId, passwordResetEpoch: 2, email: 'pat@example.test' },
    });
    expect(await consumePasswordResetGrant(redis, token)).toEqual({ status: 'missing' });
  });

  it('still refuses an unsealed grant stored by a release before sealing, and consumes it', async () => {
    const key = passwordResetGrantKey(hashPasswordResetToken('earlier-token'));
    await redis.setex(key, 60, JSON.stringify({ userId: randomUUID(), passwordResetEpoch: 1, email: 'a@example.test' }));
    expect(await consumePasswordResetGrant(redis, 'earlier-token')).toEqual({ status: 'refused', reason: 'unsealed' });
    expect(redis.store.has(key)).toBe(false);
  });
});
