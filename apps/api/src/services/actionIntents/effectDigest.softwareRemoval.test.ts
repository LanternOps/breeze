/**
 * #8959 W7: the effect-digest pin of `manage_software_inventory:remove`. The
 * approval is for one organization, one title (name and vendor), the
 * `keepRemoving` choice and the exact device ids the AI proposed from the
 * preview, sorted. Mandatory per action (pinnedEffectPolicy.ts): creation
 * refuses an unresolved pin and release refuses a missing one, so a release
 * whose device set differs from the approved one never runs.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../db';
import {
  computeEffectDigestForRelease,
  computeEffectDigestOutcome,
  effectDigestResolverKey,
  requiresPinnedEffectDigest,
} from './effectDigest';

const ORG = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const D1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const D2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const D3 = 'aaaaaaaa-0000-4000-8000-000000000003';
const TOOL = 'manage_software_inventory';

const state = { orgExists: true };
const database = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.orgExists ? [{ id: ORG }] : []) }) }) }),
} as unknown as Database;

const args = (over: Record<string, unknown> = {}) => ({
  action: 'remove', orgId: ORG, softwareName: 'Zoom', vendor: 'Zoom Video', deviceIds: [D2, D1], ...over,
});

async function pinned(input: Record<string, unknown>, intentOrgId: string | undefined = ORG): Promise<string> {
  const outcome = await computeEffectDigestOutcome(TOOL, input, database, { intentOrgId });
  if (outcome.kind !== 'pinned') throw new Error(`not pinned: ${JSON.stringify(outcome)}`);
  return outcome.digest;
}

beforeEach(() => {
  state.orgExists = true;
});

describe('manage_software_inventory:remove pin (#8959 W7)', () => {
  it('is mandatory and resolvable for remove only', () => {
    expect(requiresPinnedEffectDigest(TOOL, { action: 'remove' })).toBe(true);
    expect(effectDigestResolverKey(TOOL, 'remove')).toBe(`${TOOL}:remove`);
    // Control: the other writes and the reads stay unpinned.
    for (const action of ['approve', 'clear', 'keep_removing_off', 'stop_removal', 'remove_preview', 'list']) {
      expect(requiresPinnedEffectDigest(TOOL, { action }), action).toBe(false);
      expect(effectDigestResolverKey(TOOL, action), action).toBeNull();
    }
  });

  it('the code is part of what the person approved, and another code needs another approval', async () => {
    const deny = (confirm?: unknown, over: Record<string, unknown> = {}) => ({ action: 'deny', orgId: ORG, softwareName: 'Zoom', ...(confirm ? { confirm } : {}), ...over });
    for (const input of [deny, (confirm?: unknown) => args({ keepRemoving: true, ...(confirm ? { confirm } : {}) })]) {
      const approved = await pinned(input({ takeover: 'a', otherVendors: 'b' }));
      const release = async (confirm?: unknown) => (await computeEffectDigestForRelease(TOOL, input(confirm), database, { intentOrgId: ORG })).digest;
      expect(await release({ otherVendors: 'b', takeover: 'a' })).toBe(approved);
      for (const other of [undefined, { takeover: 'a' }, { otherVendors: 'b' }, { takeover: 'x', otherVendors: 'b' }, { takeover: 'b', otherVendors: 'a' }]) {
        expect(await release(other), JSON.stringify(other)).not.toBe(approved);
      }
      expect(await pinned(input({}))).toBe(await pinned(input()));
    }
    // The title and the organization too; an organization other than the intent's pins nothing.
    expect(await pinned(deny(undefined, { softwareName: 'Other' }))).not.toBe(await pinned(deny()));
    expect(await pinned(deny(undefined, { vendor: 'V' }))).not.toBe(await pinned(deny()));
    expect(await pinned(deny(undefined, { orgId: undefined }))).toBe(await pinned(deny()));
    expect(await computeEffectDigestOutcome(TOOL, deny(undefined, { orgId: ORG_B }), database, { intentOrgId: ORG })).toEqual({ kind: 'unresolved', reason: 'target_absent' });
    expect(await computeEffectDigestOutcome(TOOL, deny(undefined, { softwareName: '' }), database, { intentOrgId: ORG })).toEqual({ kind: 'unresolved', reason: 'missing_arg' });
    // An approval filed before the field existed keeps its pin.
    expect(await pinned(args())).toBe(createHash('sha256').update(JSON.stringify({
      deviceIds: [D1, D2], keepRemoving: false, orgId: ORG, softwareName: 'Zoom', v: 1, vendor: 'Zoom Video',
    })).digest('hex'));
  });

  it('the device order and duplicates do not change the pin', async () => {
    expect(await pinned(args({ deviceIds: [D1, D2] }))).toBe(await pinned(args({ deviceIds: [D2, D1, D2] })));
  });

  it('a changed device set changes the pin, so the release fails closed', async () => {
    const approved = await pinned(args());
    const added = await computeEffectDigestForRelease(TOOL, args({ deviceIds: [D1, D2, D3] }), database, { intentOrgId: ORG });
    const dropped = await computeEffectDigestForRelease(TOOL, args({ deviceIds: [D1] }), database, { intentOrgId: ORG });
    expect(added.digest).not.toBe(approved);
    expect(dropped.digest).not.toBe(approved);
    // Control: the same set recomputes to the same digest.
    expect((await computeEffectDigestForRelease(TOOL, args(), database, { intentOrgId: ORG })).digest).toBe(approved);
  });

  it('pins the organization, the title, the vendor and keepRemoving', async () => {
    const base = await pinned(args());
    expect(await pinned(args({ softwareName: 'Zoom Workplace' }))).not.toBe(base);
    expect(await pinned(args({ vendor: 'Other' }))).not.toBe(base);
    expect(await pinned(args({ vendor: undefined }))).not.toBe(base);
    expect(await pinned(args({ keepRemoving: true }))).not.toBe(base);
    expect(await pinned(args({ keepRemoving: false }))).toBe(base);
    expect(await pinned(args({ orgId: ORG_B }), ORG_B)).not.toBe(base);
  });

  it('an id differing only in case pins the same device', async () => {
    expect(await pinned(args({ deviceIds: [D1.toUpperCase(), D2] }))).toBe(await pinned(args()));
  });

  it('refuses to pin without the organization, the title or a device', async () => {
    for (const over of [{ orgId: undefined }, { softwareName: undefined }, { softwareName: '' }, { deviceIds: undefined }, { deviceIds: [] }]) {
      expect(await computeEffectDigestOutcome(TOOL, args(over), database, { intentOrgId: ORG }), JSON.stringify(over))
        .toEqual({ kind: 'unresolved', reason: 'missing_arg' });
    }
  });

  it('pins nothing for an organization other than the intent\'s, a deleted one, or a malformed id', async () => {
    expect(await computeEffectDigestOutcome(TOOL, args(), database, { intentOrgId: ORG_B }))
      .toEqual({ kind: 'unresolved', reason: 'target_absent' });
    expect(await computeEffectDigestOutcome(TOOL, args(), database, {}))
      .toEqual({ kind: 'unresolved', reason: 'target_absent' });
    expect(await computeEffectDigestOutcome(TOOL, args({ deviceIds: [D1, 'not-a-uuid'] }), database, { intentOrgId: ORG }))
      .toEqual({ kind: 'unresolved', reason: 'target_absent' });
    state.orgExists = false;
    expect(await computeEffectDigestOutcome(TOOL, args(), database, { intentOrgId: ORG }))
      .toEqual({ kind: 'unresolved', reason: 'target_absent' });
  });
});
