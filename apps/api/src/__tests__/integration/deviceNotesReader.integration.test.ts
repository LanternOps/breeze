/**
 * Real-PostgreSQL proof for the device-note readers (brainDeviceContext.ts) as
 * breeze_app (#11986): they return the newest notes and the number of notes
 * that matched the same filters but were not returned, counted in the same
 * statement as the list.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { withDbAccessContext } from '../../db';
import { brainDeviceContext } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import {
  DEVICE_CONTEXT_READ_LIMIT,
  getActiveDeviceContext,
  getAllDeviceContext,
} from '../../services/brainDeviceContext';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

function orgAuth(orgId: string): AuthContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    orgCondition: (col: unknown) => sql`${col} = ${orgId}` as SQL,
    canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
}

const inOrgs = <T>(orgIds: string[], fn: () => Promise<T>) =>
  withDbAccessContext({ scope: 'organization', orgId: orgIds[0]!, accessibleOrgIds: orgIds }, fn);

const BASE = Date.UTC(2026, 0, 1);
const at = (minute: number) => new Date(BASE + minute * 60_000);

/** `n` notes on one device, note i written at minute i (so a higher i is newer). */
function notes(orgId: string, deviceId: string, n: number, over: Partial<typeof brainDeviceContext.$inferInsert> = {}) {
  return Array.from({ length: n }, (_, i) => ({
    orgId,
    deviceId,
    contextType: 'quirk' as const,
    summary: `note ${i}`,
    createdAt: at(i),
    ...over,
  }));
}

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const otherSite = await createSite({ orgId: otherOrg.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const sibling = await createDevice({ orgId: org.id, siteId: site.id });
  const otherOrgDevice = await createDevice({ orgId: otherOrg.id, siteId: otherSite.id });
  return { org, otherOrg, device, sibling, otherOrgDevice };
}

describe('device-note readers on a real Postgres (breeze_app)', () => {
  it('130 active notes: the newest 100 and a count of 30; other devices, other orgs, resolved and expired notes are not counted', async () => {
    const { org, otherOrg, device, sibling, otherOrgDevice } = await fixture();
    await getTestDb().insert(brainDeviceContext).values([
      ...notes(org.id, device.id, 130),
      // Same org, another device.
      ...notes(org.id, sibling.id, 40),
      // Another org, its own device.
      ...notes(otherOrg.id, otherOrgDevice.id, 40),
      // Another org's rows carrying this device's id (no composite FK stops it).
      ...notes(otherOrg.id, device.id, 25, { summary: 'other-org row' }),
      // This device, but resolved or expired.
      ...notes(org.id, device.id, 15, { summary: 'resolved', resolvedAt: at(500) }),
      ...notes(org.id, device.id, 12, { summary: 'expired', expiresAt: new Date(Date.now() - 86_400_000) }),
    ]);

    const page = await inOrgs([org.id], () => getActiveDeviceContext(device.id, orgAuth(org.id)));

    expect(page.entries).toHaveLength(DEVICE_CONTEXT_READ_LIMIT);
    expect(DEVICE_CONTEXT_READ_LIMIT).toBe(100);
    expect(page.entries.map((e) => e.summary)).toEqual(
      Array.from({ length: 100 }, (_, i) => `note ${129 - i}`),
    );
    expect(page.olderCount).toBe(30);
  });

  it('the org filter holds where row security would let another org through', async () => {
    const { org, otherOrg, device } = await fixture();
    await getTestDb().insert(brainDeviceContext).values([
      ...notes(org.id, device.id, 130),
      ...notes(otherOrg.id, device.id, 25, { summary: 'other-org row' }),
    ]);

    // The DB context can read both orgs; the caller's org condition names one.
    const page = await inOrgs([org.id, otherOrg.id], () => getActiveDeviceContext(device.id, orgAuth(org.id)));

    expect(page.entries.every((e) => e.summary !== 'other-org row')).toBe(true);
    expect(page.olderCount).toBe(30);
  });

  it('5 active notes: all 5 and a count of 0', async () => {
    const { org, device } = await fixture();
    await getTestDb().insert(brainDeviceContext).values([
      ...notes(org.id, device.id, 5),
      ...notes(org.id, device.id, 3, { summary: 'resolved', resolvedAt: at(500) }),
    ]);

    const page = await inOrgs([org.id], () => getActiveDeviceContext(device.id, orgAuth(org.id)));

    expect(page.entries).toHaveLength(5);
    expect(page.olderCount).toBe(0);
  });

  it('no notes: no entries and a count of 0', async () => {
    const { org, device } = await fixture();

    const page = await inOrgs([org.id], () => getActiveDeviceContext(device.id, orgAuth(org.id)));

    expect(page).toEqual({ entries: [], olderCount: 0 });
  });

  it('the all-notes reader counts resolved and expired notes too, still only this device in this org', async () => {
    const { org, otherOrg, device, sibling } = await fixture();
    await getTestDb().insert(brainDeviceContext).values([
      ...notes(org.id, device.id, 100),
      ...notes(org.id, device.id, 20, { summary: 'resolved', resolvedAt: at(500) }),
      ...notes(org.id, device.id, 10, { summary: 'expired', expiresAt: new Date(Date.now() - 86_400_000) }),
      ...notes(org.id, sibling.id, 40),
      ...notes(otherOrg.id, device.id, 25, { summary: 'other-org row' }),
    ]);

    const page = await inOrgs([org.id, otherOrg.id], () => getAllDeviceContext(device.id, orgAuth(org.id)));

    expect(page.entries).toHaveLength(100);
    expect(page.olderCount).toBe(30);
  });
});
