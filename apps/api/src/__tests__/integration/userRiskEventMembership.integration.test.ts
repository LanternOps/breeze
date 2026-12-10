/**
 * A user-risk signal event, and a training assignment, name a user who is an
 * active member of the org: the same users the risk score is computed for.
 * Any other user is refused before anything is written. The event list, read in a caller's own DB context,
 * never returns the name of a user the caller cannot see.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { userRiskEvents } from '../../db/schema';
import { appendUserRiskSignalEvent, assignSecurityTraining, listUserRiskEvents } from '../../services/userRiskScoring';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
} from './db-utils';
import { getTestDb } from './setup';

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const foreignPartner = await createPartner();
  const foreignOrg = await createOrganization({ partnerId: foreignPartner.id });
  const email = () => `risk-${randomUUID()}@example.com`;
  const member = await createUser({ partnerId: partner.id, orgId: orgA.id, email: email(), withMembership: true });
  const disabledMember = await createUser({ partnerId: partner.id, orgId: orgA.id, email: email(), status: 'disabled' });
  const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
  await assignUserToOrganization(disabledMember.id, orgA.id, orgRole.id);
  const partnerStaff = await createUser({ partnerId: partner.id, email: email() });
  const partnerRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await assignUserToPartner(partnerStaff.id, partner.id, partnerRole.id, 'all');
  const partnerStaffNoAccess = await createUser({ partnerId: partner.id, email: email() });
  await assignUserToPartner(partnerStaffNoAccess.id, partner.id, partnerRole.id, 'none');
  const otherOrgUser = await createUser({ partnerId: partner.id, orgId: orgB.id, email: email(), withMembership: true });
  const foreignUser = await createUser({ partnerId: foreignPartner.id, orgId: foreignOrg.id, email: email(), withMembership: true });
  return { partner, orgA, member, disabledMember, partnerStaff, partnerStaffNoAccess, otherOrgUser, foreignUser };
}

const event = (orgId: string, userId: string) => ({
  orgId, userId, eventType: 'suspicious_login', severity: 'high' as const, scoreImpact: 10, description: 'Suspicious login',
});

async function eventCount(orgId: string, userId: string): Promise<number> {
  const rows = await getTestDb().select({ id: userRiskEvents.id }).from(userRiskEvents)
    .where(and(eq(userRiskEvents.orgId, orgId), eq(userRiskEvents.userId, userId)));
  return rows.length;
}

describe('user-risk signal event insert requires membership of the org (real DB)', () => {
  it('refuses a user of another partner — no row', async () => {
    const f = await seed();
    const id = await sys(() => appendUserRiskSignalEvent(event(f.orgA.id, f.foreignUser.id)));
    expect(id).toBeNull();
    expect(await eventCount(f.orgA.id, f.foreignUser.id)).toBe(0);
  });

  it('refuses a user of another org of the same partner who is not a member — no row', async () => {
    const f = await seed();
    const id = await sys(() => appendUserRiskSignalEvent(event(f.orgA.id, f.otherOrgUser.id)));
    expect(id).toBeNull();
    expect(await eventCount(f.orgA.id, f.otherOrgUser.id)).toBe(0);
  });

  it('refuses a member whose account is not active — no row', async () => {
    const f = await seed();
    const id = await sys(() => appendUserRiskSignalEvent(event(f.orgA.id, f.disabledMember.id)));
    expect(id).toBeNull();
    expect(await eventCount(f.orgA.id, f.disabledMember.id)).toBe(0);
  });

  it('honest path: records an event for an active org member', async () => {
    const f = await seed();
    const id = await sys(() => appendUserRiskSignalEvent(event(f.orgA.id, f.member.id)));
    expect(id).toEqual(expect.any(String));
    expect(await eventCount(f.orgA.id, f.member.id)).toBe(1);
  });

  it('refuses partner staff who are not members of the org, the users scoring leaves out — no row', async () => {
    const f = await seed();
    for (const staff of [f.partnerStaff, f.partnerStaffNoAccess]) {
      const id = await sys(() => appendUserRiskSignalEvent(event(f.orgA.id, staff.id)));
      expect(id).toBeNull();
      expect(await eventCount(f.orgA.id, staff.id)).toBe(0);
    }
  });

  it('honest path: records an event for partner staff who are also active members of the org', async () => {
    const f = await seed();
    const memberRole = await createRole({ scope: 'organization', orgId: f.orgA.id, partnerId: f.partner.id });
    await assignUserToOrganization(f.partnerStaff.id, f.orgA.id, memberRole.id);
    const id = await sys(() => appendUserRiskSignalEvent(event(f.orgA.id, f.partnerStaff.id)));
    expect(id).toEqual(expect.any(String));
    expect(await eventCount(f.orgA.id, f.partnerStaff.id)).toBe(1);
  });

  it('stores the occurrence time as given, whatever the session time zone', async () => {
    const f = await seed();
    const occurredAt = new Date('2026-01-15T12:00:00.000Z');
    const id = await sys(async () => {
      await db.execute(sql`SET LOCAL TIME ZONE 'America/New_York'`);
      return appendUserRiskSignalEvent({ ...event(f.orgA.id, f.member.id), occurredAt });
    });
    const [row] = await getTestDb().select({ occurredAt: userRiskEvents.occurredAt })
      .from(userRiskEvents).where(eq(userRiskEvents.id, id!));
    expect(row?.occurredAt.toISOString()).toBe(occurredAt.toISOString());
  });
});

describe('security training assignment requires active membership of the org (real DB)', () => {
  const assign = (orgId: string, userId: string, assignedBy: string) =>
    sys(() => assignSecurityTraining({ orgId, userId, assignedBy, moduleId: 'phishing-basics' }));

  async function trainingCount(orgId: string, userId: string): Promise<number> {
    const rows = await getTestDb().select({ id: userRiskEvents.id }).from(userRiskEvents)
      .where(and(eq(userRiskEvents.orgId, orgId), eq(userRiskEvents.userId, userId),
        eq(userRiskEvents.eventType, 'training_assigned')));
    return rows.length;
  }

  it('refuses a member whose account is not active — nothing recorded', async () => {
    const f = await seed();
    await expect(assign(f.orgA.id, f.disabledMember.id, f.member.id)).rejects.toThrow('User is not part of this organization');
    expect(await trainingCount(f.orgA.id, f.disabledMember.id)).toBe(0);
  });

  it('refuses a user who is not a member of the org — nothing recorded', async () => {
    const f = await seed();
    await expect(assign(f.orgA.id, f.otherOrgUser.id, f.member.id)).rejects.toThrow('User is not part of this organization');
    expect(await trainingCount(f.orgA.id, f.otherOrgUser.id)).toBe(0);
  });

  it('honest path: assigns training to an active member', async () => {
    const f = await seed();
    const result = await assign(f.orgA.id, f.member.id, f.member.id);
    expect(result.moduleId).toBe('phishing-basics');
    expect(await trainingCount(f.orgA.id, f.member.id)).toBe(1);
  });
});

describe('user-risk event list in the reader\'s own context (real DB)', () => {
  it('an org reader never receives the name of a user outside the org, even from a stored row', async () => {
    const f = await seed();
    // A row that predates the insert check (written directly).
    await getTestDb().insert(userRiskEvents).values({ ...event(f.orgA.id, f.foreignUser.id), occurredAt: new Date() });
    await getTestDb().insert(userRiskEvents).values({ ...event(f.orgA.id, f.member.id), occurredAt: new Date() });

    const result = await runOutsideDbContext(() => withDbAccessContext(
      { scope: 'organization', orgId: f.orgA.id, accessibleOrgIds: [f.orgA.id], userId: f.member.id },
      () => listUserRiskEvents({ orgIds: [f.orgA.id] }),
    ));

    expect(result.rows.map((r) => r.userId)).toEqual([f.member.id]);
    expect(JSON.stringify(result.rows)).not.toContain(f.foreignUser.email);
  });

  it('a partner reader never receives the name of a user of another partner', async () => {
    const f = await seed();
    await getTestDb().insert(userRiskEvents).values({ ...event(f.orgA.id, f.foreignUser.id), occurredAt: new Date() });

    const result = await runOutsideDbContext(() => withDbAccessContext(
      { scope: 'partner', orgId: null, accessibleOrgIds: [f.orgA.id], accessiblePartnerIds: [f.partner.id] },
      () => listUserRiskEvents({ orgIds: [f.orgA.id] }),
    ));

    expect(result.rows.map((r) => r.userId)).not.toContain(f.foreignUser.id);
  });
});
