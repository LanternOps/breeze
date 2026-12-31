import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectQueue, inserted, updated, openedTransaction } = vi.hoisted(() => ({
  openedTransaction: vi.fn(),
  selectQueue: [] as unknown[][],
  inserted: { current: undefined as Record<string, unknown> | undefined },
  updated: { current: undefined as Record<string, unknown> | undefined },
}));
vi.mock('../../db', () => {
  const chain: any = {
    from: () => chain, where: () => chain, orderBy: () => chain, limit: () => chain,
    values: (v: Record<string, unknown>) => { inserted.current = v; return chain; },
    set: (v: Record<string, unknown>) => { updated.current = v; return chain; },
    returning: () => Promise.resolve([{ id: 'row-1', ...(inserted.current ?? updated.current ?? {}) }]),
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(selectQueue.shift() ?? []).then(resolve, reject),
  };
  return {
    db: { select: () => chain, insert: () => chain, update: () => chain, transaction: openedTransaction },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});
vi.mock('../partnerWideAccess', () => ({
  canManagePartnerWidePolicies: (auth: { scope?: string }) => auth.scope === 'partner',
  canReadPartnerWideRows: (auth: { scope?: string; partnerId?: string | null }, owner: string | null) =>
    auth.scope === 'system' || (auth.scope === 'partner' && !!auth.partnerId && auth.partnerId === owner),
  PARTNER_WIDE_WRITE_DENIED_MESSAGE: 'denied',
}));

import {
  DEFAULT_ROW_NAME, DEFAULT_ROW_PRIORITY, DeliveryWriteError,
  assertChannelsWritable, assertDefaultRowPatch, deleteNotificationChannel, escalationPolicyCompatible, upsertDefaultRow,
} from './routingRuleWrites';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTNER = '99999999-9999-4999-8999-999999999999';

beforeEach(() => { selectQueue.length = 0; inserted.current = undefined; updated.current = undefined; });

describe('assertDefaultRowPatch', () => {
  it('allows channelIds and escalationPolicyId only', () => {
    expect(() => assertDefaultRowPatch({ channelIds: [], escalationPolicyId: null })).not.toThrow();
    expect(() => assertDefaultRowPatch({ name: 'x' })).toThrow(DeliveryWriteError);
    expect(() => assertDefaultRowPatch({ enabled: false })).toThrow(/Everything else/);
    expect(() => assertDefaultRowPatch({ priority: 1 })).toThrow(DeliveryWriteError);
    expect(() => assertDefaultRowPatch({ conditions: {} })).toThrow(DeliveryWriteError);
  });
});

describe('escalationPolicyCompatible', () => {
  it('org-owned rule: accepts the org policy and the org partner\'s partner-wide policy, rejects a foreign one', async () => {
    selectQueue.push([{ id: 'e', orgId: ORG, partnerId: null }]);
    await expect(escalationPolicyCompatible('e', { orgId: ORG, partnerId: null })).resolves.toBe(true);
    selectQueue.push([{ id: 'e', orgId: null, partnerId: PARTNER }], [{ partnerId: PARTNER }]);
    await expect(escalationPolicyCompatible('e', { orgId: ORG, partnerId: null })).resolves.toBe(true);
    selectQueue.push([{ id: 'e', orgId: null, partnerId: OTHER_PARTNER }], [{ partnerId: PARTNER }]);
    await expect(escalationPolicyCompatible('e', { orgId: ORG, partnerId: null })).resolves.toBe(false);
  });
  it('partner-wide rule: accepts only a partner-wide policy of the same partner', async () => {
    selectQueue.push([{ id: 'e', orgId: null, partnerId: PARTNER }]);
    await expect(escalationPolicyCompatible('e', { orgId: null, partnerId: PARTNER })).resolves.toBe(true);
    selectQueue.push([{ id: 'e', orgId: ORG, partnerId: null }]);
    await expect(escalationPolicyCompatible('e', { orgId: null, partnerId: PARTNER })).resolves.toBe(false);
  });
  it('missing policy → false', async () => {
    selectQueue.push([]);
    await expect(escalationPolicyCompatible('e', { orgId: ORG, partnerId: null })).resolves.toBe(false);
  });
});

const orgAuth = { scope: 'organization' as const, canAccessOrg: (id: string) => id === ORG };

describe('upsertDefaultRow', () => {
  it('inserts the org row with the fixed name/priority when none exists', async () => {
    // existing default row, the channel lookup, the org lookup
    selectQueue.push([], [{ id: 'aaaaaaaa-0000-4000-8000-000000000012', orgId: ORG, partnerId: null }], [{ id: ORG, partnerId: PARTNER }]);
    const row = await upsertDefaultRow({ orgId: ORG, partnerId: null }, { channelIds: ['aaaaaaaa-0000-4000-8000-000000000012'], escalationPolicyId: null }, orgAuth);
    expect(inserted.current).toMatchObject({ orgId: ORG, partnerId: null, name: DEFAULT_ROW_NAME, priority: DEFAULT_ROW_PRIORITY, conditions: {}, channelIds: ['aaaaaaaa-0000-4000-8000-000000000012'], enabled: true, isDefault: true });
    expect(row.id).toBe('row-1');
  });
  it('updates channels/escalation in place when the row exists', async () => {
    selectQueue.push([{ id: 'existing', orgId: ORG, partnerId: null, isDefault: true }]);
    await upsertDefaultRow({ orgId: ORG, partnerId: null }, { channelIds: [], escalationPolicyId: 'e1' }, orgAuth);
    expect(inserted.current).toBeUndefined();
    expect(updated.current).toMatchObject({ channelIds: [], escalationPolicyId: 'e1' });
  });
  it.each([[[]], [['33333333-3333-4333-8333-333333333333']]])('shared writer rejects site ceiling %j', async allowedSiteIds => {
    await expect(upsertDefaultRow({ orgId: ORG, partnerId: null }, { channelIds: [], escalationPolicyId: null },
      { ...orgAuth, allowedSiteIds })).rejects.toMatchObject({ status: 403 });
    expect(inserted.current).toBeUndefined(); expect(updated.current).toBeUndefined();
  });
  it('partner row requires canManagePartnerWidePolicies', async () => {
    await expect(upsertDefaultRow({ orgId: null, partnerId: PARTNER }, { channelIds: [], escalationPolicyId: null }, orgAuth))
      .rejects.toMatchObject({ status: 403 });
  });
  it('refuses a channel the writer cannot see, writing nothing', async () => {
    selectQueue.push([], [{ id: 'partner-channel', orgId: null, partnerId: PARTNER }], [{ id: ORG, partnerId: PARTNER }]);
    await expect(upsertDefaultRow({ orgId: ORG, partnerId: null }, { channelIds: ['partner-channel'], escalationPolicyId: null }, orgAuth))
      .rejects.toMatchObject({ status: 400 });
    expect(inserted.current).toBeUndefined(); expect(updated.current).toBeUndefined();
  });
});

describe('deleteNotificationChannel', () => {
  it('refuses a partner\'s channel to everyone but that partner\'s own scope, and changes nothing', async () => {
    const channel = { id: 'c', orgId: null, partnerId: PARTNER };
    for (const auth of [{ scope: 'organization', partnerId: PARTNER }, { scope: 'partner', partnerId: OTHER_PARTNER }, { scope: 'partner', partnerId: null }]) {
      await expect(deleteNotificationChannel(channel, auth as never), JSON.stringify(auth)).rejects.toMatchObject({ status: 403 });
    }
    expect(openedTransaction).not.toHaveBeenCalled();
  });
});

describe('assertChannelsWritable', () => {
  const partnerAuth = { scope: 'partner' as const, partnerId: PARTNER, canAccessOrg: (id: string) => id === ORG };
  const OTHER_ORG = '33333333-3333-4333-8333-333333333333';

  it('a partner-wide rule takes its own partner-wide channels and its orgs\' channels', async () => {
    selectQueue.push([{ id: 'pw', orgId: null, partnerId: PARTNER }, { id: 'oc', orgId: ORG, partnerId: null }], [{ id: ORG, partnerId: PARTNER }]);
    await expect(assertChannelsWritable(['pw', 'oc'], { orgId: null, partnerId: PARTNER }, partnerAuth)).resolves.toBeUndefined();
  });
  it('a partner-wide rule refuses another partner\'s partner-wide channel', async () => {
    selectQueue.push([{ id: 'pw', orgId: null, partnerId: OTHER_PARTNER }]);
    await expect(assertChannelsWritable(['pw'], { orgId: null, partnerId: PARTNER }, { ...partnerAuth, scope: 'system' as const }))
      .rejects.toMatchObject({ status: 400 });
  });
  it('a partner-wide rule refuses a channel of an org outside the partner', async () => {
    selectQueue.push([{ id: 'oc', orgId: OTHER_ORG, partnerId: null }], [{ id: OTHER_ORG, partnerId: OTHER_PARTNER }]);
    await expect(assertChannelsWritable(['oc'], { orgId: null, partnerId: PARTNER }, { ...partnerAuth, canAccessOrg: () => true }))
      .rejects.toMatchObject({ status: 400 });
  });
  it('kept ids are not looked up at all', async () => {
    await expect(assertChannelsWritable(['kept'], { orgId: ORG, partnerId: null }, orgAuth, { keep: ['kept'] })).resolves.toBeUndefined();
    expect(selectQueue).toHaveLength(0);
  });
});
