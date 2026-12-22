/**
 * Staff invite grants against an in-memory cache: where an issued invite is
 * stored, and what a release before sealing (which reads and deletes
 * `invite:<sha256>` and `invite:<index value>`) can see of it.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const inviteSealing = vi.hoisted(() => ({ refused: false }));
vi.mock('./cachedInviteSealingState', () => ({
  unsealedInvitesRefused: vi.fn(async () => inviteSealing.refused),
  readUnsealedInvitesRefused: vi.fn(async () => inviteSealing.refused),
}));

import {
  hashInviteToken,
  inviteRedisKey,
  inviteUserRedisKey,
  issueStaffInviteGrant,
  readStaffInviteGrant,
  sealStaffInviteGrant,
  sealedInviteRedisKey,
} from './staffInviteGrant';

class FakeRedis {
  store = new Map<string, string>();
  async get(key: string) { return this.store.get(key) ?? null; }
  async setex(key: string, _ttl: number, value: string) { this.store.set(key, value); return 'OK'; }
  async del(...keys: string[]) {
    let n = 0;
    for (const k of keys) if (this.store.delete(k)) n += 1;
    return n;
  }
}

let redis: FakeRedis;
beforeEach(() => {
  redis = new FakeRedis();
  inviteSealing.refused = false;
});

describe('staff invite grants', () => {
  it('an issued invite is not stored where a release before sealing reads invites', async () => {
    const userId = randomUUID();
    const token = await issueStaffInviteGrant(redis, userId);
    const hash = hashInviteToken(token);

    // The earlier release reads `invite:<sha256>` and passes the value to a uuid comparison.
    expect(await redis.get(inviteRedisKey(hash))).toBeNull();
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'ok', userId, legacy: false });
  });

  it('a resend by a release before sealing removes the invite this release issued', async () => {
    const userId = randomUUID();
    const token = await issueStaffInviteGrant(redis, userId);
    const hash = hashInviteToken(token);

    // The earlier release revokes the previous invite with DEL invite:<index value>.
    const indexValue = await redis.get(inviteUserRedisKey(userId));
    await redis.del(`invite:${indexValue}`);

    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'missing' });
  });

  it('re-issuing removes the previous invite, whichever release stored it', async () => {
    const userId = randomUUID();
    const first = hashInviteToken(await issueStaffInviteGrant(redis, userId));
    const second = hashInviteToken(await issueStaffInviteGrant(redis, userId));
    expect(await readStaffInviteGrant(redis, first)).toEqual({ status: 'missing' });
    expect(await readStaffInviteGrant(redis, second)).toMatchObject({ status: 'ok', userId });

    // An index written by the earlier release holds the bare hash.
    const other = randomUUID();
    const earlierHash = hashInviteToken('earlier-token');
    await redis.setex(inviteRedisKey(earlierHash), 60, other);
    await redis.setex(inviteUserRedisKey(other), 60, earlierHash);
    await issueStaffInviteGrant(redis, other);
    expect(await readStaffInviteGrant(redis, earlierHash)).toEqual({ status: 'missing' });
  });

  it('still honours an invite stored by a release before sealing while unsealed invites are honoured', async () => {
    const userId = randomUUID();
    const hash = hashInviteToken('earlier-token');
    await redis.setex(inviteRedisKey(hash), 60, userId);
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'ok', userId, legacy: true });
    inviteSealing.refused = true;
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'refused', reason: 'unsealed', raw: userId, key: inviteRedisKey(hash) });
  });

  it('a sealed invite whose user index has since moved to another invite is not honoured (resend racing the sealing move)', async () => {
    const userId = randomUUID();
    const hash = hashInviteToken('earlier-token');
    // Stored by a release before sealing: bare user id, index holds the bare hash.
    await redis.setex(inviteRedisKey(hash), 60, userId);
    await redis.setex(inviteUserRedisKey(userId), 60, hash);

    // That release's resend reads the index first ...
    const indexValue = await redis.get(inviteUserRedisKey(userId));
    // ... then the sealing step moves the invite to its sealed key and rewrites the index ...
    const sealedKey = `invite:sealed:${hash}`;
    await redis.setex(sealedKey, 60, sealStaffInviteGrant(sealedKey, userId, 60));
    await redis.del(inviteRedisKey(hash));
    await redis.setex(inviteUserRedisKey(userId), 60, `sealed:${hash}`);
    // ... and the resend deletes the key it read (already gone) and writes its replacement.
    await redis.del(`invite:${indexValue}`);
    const replacement = hashInviteToken('replacement-token');
    await redis.setex(inviteRedisKey(replacement), 60, userId);
    await redis.setex(inviteUserRedisKey(userId), 60, replacement);

    // Refused as superseded (the route answers 404 either way and audits a refusal).
    expect(await readStaffInviteGrant(redis, hash)).toMatchObject({ status: 'refused', reason: 'superseded' });
    expect(await readStaffInviteGrant(redis, replacement)).toEqual({ status: 'ok', userId, legacy: true });
  });

  it('honours a value sealed for the token key of the release before sealing', async () => {
    const userId = randomUUID();
    const hash = hashInviteToken('sealed-in-place');
    const key = inviteRedisKey(hash);
    await redis.setex(key, 60, sealStaffInviteGrant(key, userId, 60));
    // The index that release wrote holds the bare hash.
    await redis.setex(inviteUserRedisKey(userId), 60, hash);
    inviteSealing.refused = true;
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'ok', userId, legacy: false });
  });

  it('refuses a sealed invite that a resend by a release before sealing replaced while it was being sealed', async () => {
    const userId = randomUUID();
    const first = hashInviteToken('first-token');
    // The earlier release's resend read the index (`first`), then the sealing
    // step moved the invite to its sealed key and rewrote the index, then the
    // resend deleted `invite:first` (already gone) and stored a new invite.
    const sealedKey = sealedInviteRedisKey(first);
    await redis.setex(sealedKey, 60, sealStaffInviteGrant(sealedKey, userId, 60));
    const second = hashInviteToken('second-token');
    await redis.setex(inviteRedisKey(second), 60, userId);
    await redis.setex(inviteUserRedisKey(userId), 60, second);

    expect(await readStaffInviteGrant(redis, first)).toEqual({
      status: 'refused',
      reason: 'superseded',
      raw: await redis.get(sealedKey),
      key: sealedKey,
    });
    expect(await readStaffInviteGrant(redis, second)).toEqual({ status: 'ok', userId, legacy: true });
  });

  it('refuses a sealed invite whose user has no invite index entry', async () => {
    const userId = randomUUID();
    const hash = hashInviteToken(await issueStaffInviteGrant(redis, userId));
    await redis.del(inviteUserRedisKey(userId));
    expect(await readStaffInviteGrant(redis, hash)).toMatchObject({ status: 'refused', reason: 'superseded' });
  });

  it('honours a sealed invite whose index the sealing step rewrote, and one whose index still holds the bare hash', async () => {
    const userId = randomUUID();
    const hash = hashInviteToken('moved-token');
    const sealedKey = sealedInviteRedisKey(hash);
    await redis.setex(sealedKey, 60, sealStaffInviteGrant(sealedKey, userId, 60));
    await redis.setex(inviteUserRedisKey(userId), 60, `sealed:${hash}`);
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'ok', userId, legacy: false });
    await redis.setex(inviteUserRedisKey(userId), 60, hash);
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'ok', userId, legacy: false });
  });
});
