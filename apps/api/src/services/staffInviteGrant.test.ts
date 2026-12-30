/**
 * Staff invite grants: where a new invitation is kept, and which invitations of
 * earlier versions, in Redis, are still honoured.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const inviteSealing = vi.hoisted(() => ({ refused: false }));
vi.mock('./cachedInviteSealingState', () => ({
  unsealedInvitesRefused: vi.fn(async () => inviteSealing.refused),
  readUnsealedInvitesRefused: vi.fn(async () => inviteSealing.refused),
}));

const redisClient = vi.hoisted(() => ({ get: null as null | (() => unknown) }));
vi.mock('./redis', () => ({ getRedis: () => redisClient.get?.() ?? null }));
vi.mock('./mailLinks/store', async () => (await import('../testUtils/fakeMailLinkStore')).fakeMailLinkStore);

import { fakeMailLinks, resetFakeMailLinks } from '../testUtils/fakeMailLinkStore';
import { previousStaffInvite } from '../testUtils/previousVersionLinks';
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
  /** Seconds left, for a key written some time ago. */
  left = new Map<string, number>();
  async ttl(key: string) { return this.store.has(key) ? this.left.get(key) ?? 604_800 : -2; }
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
  redisClient.get = () => redis;
  resetFakeMailLinks();
  inviteSealing.refused = false;
});

/** Stores an invitation as the previous version did. */
function previous(token: string, userId: string): string {
  for (const { key, value } of previousStaffInvite(token, userId)) redis.store.set(key, value);
  return hashInviteToken(token);
}
const mail = { scope: { scope: 'partner' as const, partnerId: randomUUID() }, inviterName: 'Ada' };

describe('a new invitation', () => {
  it('is kept out of Redis, by the hash of its token, with what its mail needs', async () => {
    const userId = randomUUID();
    const { token } = await issueStaffInviteGrant(userId, mail);
    expect(redis.store.size).toBe(0);
    expect(fakeMailLinks).toEqual([expect.objectContaining({ purpose: 'staff_invite', subject: userId, tokenHash: hashInviteToken(token), mail })]);
    expect(await readStaffInviteGrant(redis, hashInviteToken(token))).toEqual({
      status: 'ok', userId, linkId: fakeMailLinks[0]!.id, legacy: false,
    });
  });

  it('ends the earlier ones of the account, whichever version stored them', async () => {
    const userId = randomUUID();
    const sealed = previous('previous-token', userId);
    const first = await issueStaffInviteGrant(userId, mail);
    expect(await readStaffInviteGrant(redis, sealed)).toEqual({ status: 'missing' });
    await issueStaffInviteGrant(userId, mail);
    expect(await readStaffInviteGrant(redis, hashInviteToken(first.token))).toEqual({ status: 'missing' });

    // An index written before sealing holds the bare hash.
    const other = randomUUID();
    const unsealed = hashInviteToken('unsealed-token');
    redis.store.set(inviteRedisKey(unsealed), other);
    redis.store.set(inviteUserRedisKey(other), unsealed);
    await issueStaffInviteGrant(other, mail);
    expect(await readStaffInviteGrant(redis, unsealed)).toEqual({ status: 'missing' });
  });

  it('is refused once the previous version, which does not know it, has sent a newer one', async () => {
    const userId = randomUUID();
    const { token } = await issueStaffInviteGrant(userId, mail);
    const read = () => readStaffInviteGrant(redis, hashInviteToken(token));
    redis.store.set(inviteUserRedisKey(userId), `sealed:${'b'.repeat(64)}`);
    expect(await read()).toEqual({ status: 'refused', reason: 'superseded' });
    // One from before, that Redis kept because it was away when this one was stored.
    redis.left.set(inviteUserRedisKey(userId), 604_800 - 60);
    expect(await read()).toMatchObject({ status: 'ok', userId });
  });

  it('is refused when its content does not open or names no account', async () => {
    const { token } = await issueStaffInviteGrant(randomUUID(), mail);
    fakeMailLinks[0]!.claims = { userId: 'x' };
    expect(await readStaffInviteGrant(redis, hashInviteToken(token))).toEqual({ status: 'refused', reason: 'claims' });
    fakeMailLinks[0]!.claims = null;
    expect(await readStaffInviteGrant(redis, hashInviteToken(token))).toEqual({ status: 'refused', reason: 'signature' });
  });
});

describe('invitations of earlier versions', () => {
  it('a sealed one is honoured', async () => {
    const userId = randomUUID();
    expect(await readStaffInviteGrant(redis, previous('previous-token', userId))).toEqual({ status: 'ok', userId, legacy: false });
  });

  it('still honours an invite stored by a release before sealing while unsealed invites are honoured', async () => {
    const userId = randomUUID();
    const hash = hashInviteToken('earlier-token');
    await redis.setex(inviteRedisKey(hash), 60, userId);
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'ok', userId, legacy: true });
    inviteSealing.refused = true;
    expect(await readStaffInviteGrant(redis, hash)).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: userId, key: inviteRedisKey(hash) } });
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
      redis: { raw: await redis.get(sealedKey), key: sealedKey },
    });
    expect(await readStaffInviteGrant(redis, second)).toEqual({ status: 'ok', userId, legacy: true });
  });

  it('refuses a sealed invite whose user has no invite index entry', async () => {
    const userId = randomUUID();
    const hash = previous('previous-token', userId);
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
