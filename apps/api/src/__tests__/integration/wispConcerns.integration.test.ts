/**
 * Wisp W05a Task 3 (#9911, feature #9906) — services/wisp/concerns.ts against
 * real Postgres: ceiling-filtered reads, the live-row upsert (subject and
 * signature arbiters, NULLS NOT DISTINCT partner-level subjects, cross-index
 * 23505), snooze survival on re-raise (Review Focus 5), per-grant recipient
 * state, and the concern_outcome memory block written on resolve.
 *
 * Read-side ceilings are plain GrantCeiling literals; grant rows are seeded
 * where FKs need them. The resolve-with-memory case builds a resolvable live
 * grant (active partner user with ai_sessions:use, Wisp switched on).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { and, eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentFixWatches,
  approvalRequests,
  aiAgentRuns,
  aiAgents,
  aiMemoryBlocks,
  wispConcernRecipients,
  wispConcerns,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import type { GrantCeiling } from '../../services/wisp/grantAuthority';
import {
  ConcernSubjectHeldError,
  dismissConcern,
  getConcernForCeiling,
  listConcernsForCeiling,
  recipientState,
  recordFeedback,
  recordNudge,
  resolveConcern,
  snoozeConcern,
  stampConcernsAssessed,
  updateConcern,
  upsertConcern,
} from '../../services/wisp/concerns';
import { buildActionLabel } from '../../services/actionIntents/actionLabel';
import { buildBrief } from '../../services/wisp/brief';
import { needsYouOrder } from '../../services/wisp/home';
import {
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { captureWispTrustFixture } from '../helpers/wispTrustFixtures';
import { getTestDb } from './setup';
import { insertAgentIntent, runValues } from './agentRunLineageFixtures';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null,
};
const asSystem = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

afterEach(() => {
  vi.unstubAllEnvs();
});

async function seedGrant(partnerId: string, grantorUserId: string, orgIds: string[], scopeOrgId: string | null = null) {
  return asSystem(async () => {
    const [grant] = await db.insert(wispGrants).values({
      partnerId, orgId: scopeOrgId, grantorUserId, status: 'active',
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    const [revision] = await db.insert(wispGrantRevisions).values({
      grantId: grant!.id, partnerId, revision: 1,
      ceilingSnapshot: { version: 1, permissionKeys: ['ai_sessions:use'], orgIds, siteIds: null, toolAllowlist: null, deniedTools: [] },
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: revision!.id }).where(eq(wispGrants.id, grant!.id));
    return grant!.id;
  });
}

interface Fixture { partner: string; orgA: string; orgB: string; user: string; grant: string }

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, email: `wisp-concerns-${randomUUID()}@wisp.test` });
  return {
    partner: partner.id, orgA: orgA.id, orgB: orgB.id, user: user.id,
    grant: await seedGrant(partner.id, user.id, [orgA.id, orgB.id]),
  };
}

/** A second live grant in the same partner (one live grant per grantor + scope, so a second grantor). */
async function secondGrant(f: Fixture, orgIds: string[]): Promise<string> {
  const other = await createUser({ partnerId: f.partner, email: `wisp-concerns-2-${randomUUID()}@wisp.test` });
  return seedGrant(f.partner, other.id, orgIds);
}

const ceilingFor = (f: Fixture, over: Partial<GrantCeiling> = {}): GrantCeiling => ({
  assessmentAutonomy: { pinned: null, live: 'ask' },
  grantId: f.grant, revisionId: randomUUID(), partnerId: f.partner, grantorUserId: f.user,
  scopeOrgId: null, partnerWide: false, orgIds: new Set([f.orgA]), siteIds: null,
  permissionKeys: new Set(['ai_sessions:use']), toolAllowlist: null, deniedTools: new Set(),
  orgTerms: new Map(), status: 'active', ...over,
});

const input = (f: Fixture, orgId: string | null, over: Partial<Parameters<typeof upsertConcern>[0]> = {}) => ({
  partnerId: f.partner, orgId, subject: { kind: 'ticket' as const, id: randomUUID() },
  summary: 'Ticket waiting on the customer for 3 days', severity: 'medium' as const, evidence: { days: 3 }, ...over,
});

const concernRows = (partnerId: string) =>
  asSystem(() => db.select().from(wispConcerns).where(eq(wispConcerns.partnerId, partnerId)));

const concernById = async (id: string) => {
  const [row] = await asSystem(() => db.select().from(wispConcerns).where(eq(wispConcerns.id, id)));
  return row!;
};

const recipientRow = async (concernId: string, grantId: string) => {
  const [row] = await asSystem(() => db.select().from(wispConcernRecipients)
    .where(and(eq(wispConcernRecipients.concernId, concernId), eq(wispConcernRecipients.grantId, grantId))));
  return row;
};

describe('listConcernsForCeiling / getConcernForCeiling', () => {
  it('an org-A-only ceiling lists A\'s concern and never B\'s (one partner, two orgs)', async () => {
    const f = await seed();
    const a = await upsertConcern(input(f, f.orgA));
    const b = await upsertConcern(input(f, f.orgB));
    const c = ceilingFor(f);

    const ids = (await listConcernsForCeiling(c)).map((x) => x.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
    expect(await listConcernsForCeiling(c, { orgId: f.orgB })).toEqual([]);
    expect((await listConcernsForCeiling(c, { orgId: f.orgA })).map((x) => x.id)).toEqual([a.id]);

    expect((await getConcernForCeiling(c, a.id))?.id).toBe(a.id);
    expect(await getConcernForCeiling(c, b.id)).toBeNull();
    expect(await getConcernForCeiling(c, randomUUID())).toBeNull();
  });

  it('a site-restricted ceiling reads no concerns of the restricted org (fail closed: subjects carry no site)', async () => {
    const f = await seed();
    const a = await upsertConcern(input(f, f.orgA));
    const siteId = randomUUID();
    const ceilingWide = ceilingFor(f, { siteIds: new Set([siteId]) });
    expect(await listConcernsForCeiling(ceilingWide)).toEqual([]);
    expect(await listConcernsForCeiling(ceilingWide, { orgId: f.orgA })).toEqual([]);
    expect(await getConcernForCeiling(ceilingWide, a.id)).toBeNull();
    const ceilingOrgTerm = ceilingFor(f, {
      orgIds: new Set([f.orgA, f.orgB]),
      orgTerms: new Map([[f.orgA, { permissionKeys: new Set(['*:*']), siteIds: new Set([siteId]) }]]),
    });
    const b = await upsertConcern(input(f, f.orgB));
    const ids = (await listConcernsForCeiling(ceilingOrgTerm)).map((x) => x.id);
    expect(ids).toEqual([b.id]);
    expect(await getConcernForCeiling(ceilingOrgTerm, a.id)).toBeNull();
  });

  it('a site-restricted partner-wide ceiling never reads a partner-level concern', async () => {
    const f = await seed();
    const p = await upsertConcern(input(f, null, { subject: { kind: 'incident', id: randomUUID() } }));
    const c = ceilingFor(f, { scopeOrgId: null, partnerWide: true, siteIds: new Set([randomUUID()]) });
    expect(await listConcernsForCeiling(c)).toEqual([]);
    expect(await getConcernForCeiling(c, p.id)).toBeNull();
    // Control: the same ceiling without the site restriction sees it.
    expect((await getConcernForCeiling(ceilingFor(f, { scopeOrgId: null, partnerWide: true }), p.id))?.id).toBe(p.id);
  });

  it('an org-scoped ceiling never sees a partner-level concern; a partner-wide one does', async () => {
    const f = await seed();
    const partnerLevel = await upsertConcern(input(f, null, { subject: { kind: 'incident', id: randomUUID() }, severity: 'high' }));
    const orgLevel = await upsertConcern(input(f, f.orgA));

    const scoped = ceilingFor(f, { scopeOrgId: f.orgA, partnerWide: false });
    expect((await listConcernsForCeiling(scoped)).map((x) => x.id)).toEqual([orgLevel.id]);
    expect(await getConcernForCeiling(scoped, partnerLevel.id)).toBeNull();

    // Partner-wide grant whose grantor no longer reaches the whole partner: still closed.
    const narrowed = ceilingFor(f, { scopeOrgId: null, partnerWide: false });
    expect((await listConcernsForCeiling(narrowed)).map((x) => x.id)).not.toContain(partnerLevel.id);

    const wide = ceilingFor(f, { scopeOrgId: null, partnerWide: true, orgIds: new Set([f.orgA, f.orgB]) });
    const listed = await listConcernsForCeiling(wide);
    // high before medium
    expect(listed.map((x) => x.id)).toEqual([partnerLevel.id, orgLevel.id]);
    expect(listed[0]!.orgId).toBeNull();
    expect((await getConcernForCeiling(wide, partnerLevel.id))?.id).toBe(partnerLevel.id);
  });

  it('joins the caller grant\'s recipient row only', async () => {
    const f = await seed();
    const a = await upsertConcern(input(f, f.orgA));
    const at = new Date('2026-10-24T10:00:00Z');
    await recordNudge(a.id, f.grant, at);
    await recordNudge(a.id, f.grant, new Date(at.getTime() + 31 * 60_000));
    const [mine] = await listConcernsForCeiling(ceilingFor(f));
    expect(mine!.recipient).toMatchObject({ nudgeCount: 2, digestOnly: true });

    const otherGrant = await secondGrant(f, [f.orgA]);
    const [theirs] = await listConcernsForCeiling(ceilingFor(f, { grantId: otherGrant }));
    expect(theirs!.recipient).toBeUndefined();
  });
});

describe('upsertConcern', () => {
  it('twice on one subject → one row; the second is created:false with the same id', async () => {
    const f = await seed();
    const i = input(f, f.orgA);
    const first = await upsertConcern(i);
    const second = await upsertConcern({ ...i, summary: 'different words', severity: 'high' });
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });
    const rows = await concernRows(f.partner);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toBe('Ticket waiting on the customer for 3 days');
  });

  it('a partner-level (org_id null) subject dedupes too (NULLS NOT DISTINCT)', async () => {
    const f = await seed();
    const i = input(f, null, { subject: { kind: 'incident', id: randomUUID() } });
    const first = await upsertConcern(i);
    const second = await upsertConcern(i);
    expect(second).toEqual({ id: first.id, created: false });
    expect(await concernRows(f.partner)).toHaveLength(1);
  });

  it('twice on one signature → one row, across different subjects', async () => {
    const f = await seed();
    const first = await upsertConcern(input(f, f.orgA, { subject: { kind: 'incident', id: randomUUID() }, signature: 'sig-1' }));
    const second = await upsertConcern(input(f, f.orgA, { subject: { kind: 'incident', id: randomUUID() }, signature: 'sig-1' }));
    expect(second).toEqual({ id: first.id, created: false });
    expect(await concernRows(f.partner)).toHaveLength(1);
  });

  // #10386: a signed insert blocked on the SUBJECT index by a different
  // concern is not that concern — its id is never handed back.
  it('a signature upsert whose SUBJECT is held by a different live concern throws ConcernSubjectHeldError', async () => {
    const f = await seed();
    const chatRaised = await upsertConcern(input(f, f.orgA, { subject: { kind: 'org', id: f.orgA }, severity: 'high' }));
    const thrown = await upsertConcern(input(f, f.orgA, {
      subject: { kind: 'org', id: f.orgA }, signature: `readiness:${f.orgA}`, severity: 'info',
    })).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(ConcernSubjectHeldError);
    expect(thrown).toMatchObject({ heldByConcernId: chatRaised.id });
    const rows = await concernRows(f.partner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: chatRaised.id, severity: 'high' });
  });

  it('a readiness note and an org-level concern on the same org coexist, in either order (#10386)', async () => {
    const f = await seed();
    const readinessNote = (orgId: string) => input(f, orgId, {
      subject: { kind: 'readiness', id: orgId }, signature: `readiness:${orgId}`, severity: 'info',
    });
    const orgConcern = (orgId: string) => input(f, orgId, { subject: { kind: 'org', id: orgId }, severity: 'high' });

    const a1 = await upsertConcern(orgConcern(f.orgA));
    const a2 = await upsertConcern(readinessNote(f.orgA));
    const b1 = await upsertConcern(readinessNote(f.orgB));
    const b2 = await upsertConcern(orgConcern(f.orgB));
    for (const r of [a1, a2, b1, b2]) expect(r.created).toBe(true);
    // A re-raise of either lands on its own row.
    expect(await upsertConcern(readinessNote(f.orgA))).toEqual({ id: a2.id, created: false });
    expect(await upsertConcern(orgConcern(f.orgB))).toEqual({ id: b2.id, created: false });
    expect(await concernRows(f.partner)).toHaveLength(4);
  });

  it('updateConcern replaces evidence (no merge) and leaves status alone; unknown id is a no-op', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA, { evidence: { a: 1, b: 2 } }));
    await updateConcern(c.id, { evidence: { c: 3 }, severity: 'high', summary: '  updated  ' });
    const row = await concernById(c.id);
    expect(row).toMatchObject({ evidence: { c: 3 }, severity: 'high', summary: 'updated', status: 'open' });
    await expect(updateConcern(randomUUID(), { severity: 'low' })).resolves.toBeUndefined();
  });

  it('updateConcern never touches a concern closed mid-run (resolved / dismissed): no field, no updated_at (W06 carry-over)', async () => {
    const f = await seed();
    const resolved = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: randomUUID() } }));
    await resolveConcern(resolved.id, { userId: f.user }, 'fixed');
    const dismissed = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: randomUUID() } }));
    await dismissConcern(dismissed.id, { grantId: f.grant, userId: f.user });
    for (const id of [resolved.id, dismissed.id]) {
      const before = await concernById(id);
      await updateConcern(id, { severity: 'high', summary: 'touched by a late run', lastAssessedRunId: null });
      const after = await concernById(id);
      expect(after).toMatchObject({ severity: before.severity, summary: before.summary, status: before.status });
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    }
  });

  it('updateConcern still patches a snoozed (live) concern', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: randomUUID() } }));
    await snoozeConcern(c.id, { grantId: f.grant, userId: f.user }, new Date(Date.now() + 86_400_000));
    await updateConcern(c.id, { severity: 'high' });
    expect(await concernById(c.id)).toMatchObject({ status: 'snoozed', severity: 'high' });
  });

  it('stampConcernsAssessed stamps live concerns without moving updated_at, and skips closed ones (#12948)', async () => {
    const f = await seed();
    const open = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: randomUUID() } }));
    const snoozed = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: randomUUID() } }));
    await snoozeConcern(snoozed.id, { grantId: f.grant, userId: f.user }, new Date(Date.now() + 86_400_000));
    const resolved = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: randomUUID() } }));
    await resolveConcern(resolved.id, { userId: f.user }, 'fixed');
    const ids = [open.id, snoozed.id, resolved.id];
    const before = await Promise.all(ids.map(concernById));
    const runId = randomUUID();
    await stampConcernsAssessed(ids, runId);
    const after = await Promise.all(ids.map(concernById));
    expect(after.map((r) => r.lastAssessedRunId)).toEqual([runId, runId, before[2]!.lastAssessedRunId]);
    expect(after.map((r) => r.updatedAt.getTime())).toEqual(before.map((r) => r.updatedAt.getTime()));
    await expect(stampConcernsAssessed([], runId)).resolves.toBeUndefined();
  });

  it('resolve then upsert → a new row', async () => {
    const f = await seed();
    const i = input(f, f.orgA);
    const first = await upsertConcern(i);
    await resolveConcern(first.id, { userId: f.user }, 'customer replied');
    const second = await upsertConcern(i);
    expect(second.created).toBe(true);
    expect(second.id).not.toBe(first.id);
    const resolved = await concernById(first.id);
    expect(resolved).toMatchObject({ status: 'resolved', outcome: 'customer replied', resolvedByUserId: f.user });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
  });

  it('snooze then upsert → created:false and snoozed_until unchanged (Review Focus 5)', async () => {
    const f = await seed();
    const i = input(f, f.orgA);
    const first = await upsertConcern(i);
    const until = new Date(Date.now() + 2 * 86_400_000);
    await snoozeConcern(first.id, { grantId: f.grant, userId: f.user }, until);
    expect((await concernById(first.id)).status).toBe('snoozed');

    const again = await upsertConcern({ ...i, severity: 'high' });
    expect(again).toEqual({ id: first.id, created: false });
    const after = await concernById(first.id);
    expect(after.status).toBe('snoozed');
    expect(after.severity).toBe('medium');
    expect((await recipientState(first.id, f.grant)).snoozedUntil?.getTime()).toBe(until.getTime());
  });
});

describe('recipients', () => {
  it('recordNudge twice → counts 1 then 2, next eligible +30 then +60 minutes', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA));
    const t1 = new Date('2026-10-24T10:00:00Z');
    const n1 = await recordNudge(c.id, f.grant, t1);
    expect(n1).toEqual({ nudgeCount: 1, nextEligibleNudgeAt: new Date(t1.getTime() + 30 * 60_000) });
    const t2 = new Date('2026-10-24T10:45:00Z');
    const n2 = await recordNudge(c.id, f.grant, t2);
    expect(n2).toEqual({ nudgeCount: 2, nextEligibleNudgeAt: new Date(t2.getTime() + 60 * 60_000) });

    const row = await recipientRow(c.id, f.grant);
    expect(row).toMatchObject({ partnerId: f.partner, orgId: f.orgA, nudgeCount: 2 });
    expect(row!.lastNudgedAt?.getTime()).toBe(t2.getTime());
    expect(await recipientState(c.id, f.grant)).toEqual({
      nudgeCount: 2, nextEligibleNudgeAt: n2.nextEligibleNudgeAt, snoozedUntil: null, dismissedAt: null,
    });
  });

  it('recipientState is zeros/nulls when no row exists', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA));
    expect(await recipientState(c.id, f.grant)).toEqual({
      nudgeCount: 0, nextEligibleNudgeAt: null, snoozedUntil: null, dismissedAt: null,
    });
  });

  it('dismiss by the only recipient → status dismissed; with a second open recipient → stays open', async () => {
    const f = await seed();
    const solo = await upsertConcern(input(f, f.orgA));
    await dismissConcern(solo.id, { grantId: f.grant, userId: f.user });
    expect((await concernById(solo.id)).status).toBe('dismissed');
    expect((await recipientRow(solo.id, f.grant))!.dismissedAt).toBeInstanceOf(Date);

    const shared = await upsertConcern(input(f, f.orgA));
    const otherGrant = await secondGrant(f, [f.orgA]);
    await recordNudge(shared.id, otherGrant, new Date());
    await dismissConcern(shared.id, { grantId: f.grant, userId: f.user });
    expect((await concernById(shared.id)).status).toBe('open');
  });

  it('snooze with a second OPEN recipient keeps the concern open; an expired snooze does not count as snoozed', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA));
    const otherGrant = await secondGrant(f, [f.orgA]);
    await recordNudge(c.id, otherGrant, new Date());
    await snoozeConcern(c.id, { grantId: f.grant, userId: f.user }, new Date(Date.now() + 86_400_000));
    expect((await concernById(c.id)).status).toBe('open');

    // The other recipient's snooze is already over → it is open again → still 'open'.
    await asSystem(() => db.update(wispConcernRecipients).set({ snoozedUntil: new Date(Date.now() - 60_000) })
      .where(and(eq(wispConcernRecipients.concernId, c.id), eq(wispConcernRecipients.grantId, otherGrant))));
    await snoozeConcern(c.id, { grantId: f.grant, userId: f.user }, new Date(Date.now() + 86_400_000));
    expect((await concernById(c.id)).status).toBe('open');

    // Once the other recipient also snoozes, nobody is open → 'snoozed'.
    await snoozeConcern(c.id, { grantId: otherGrant, userId: f.user }, new Date(Date.now() + 3_600_000));
    expect((await concernById(c.id)).status).toBe('snoozed');
  });

  it('two recipients dismissing concurrently still close the concern (row lock serialises the aggregate)', async () => {
    const f = await seed();
    for (let i = 0; i < 5; i++) {
      const c = await upsertConcern(input(f, f.orgA));
      const otherGrant = await secondGrant(f, [f.orgA]);
      await recordNudge(c.id, otherGrant, new Date());
      await recordNudge(c.id, f.grant, new Date());
      await Promise.all([
        dismissConcern(c.id, { grantId: f.grant, userId: f.user }),
        dismissConcern(c.id, { grantId: otherGrant, userId: f.user }),
      ]);
      expect((await concernById(c.id)).status).toBe('dismissed');
    }
  });

  it('dismissing a resolved concern leaves its status alone', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA));
    await resolveConcern(c.id, {}, 'fixed');
    await dismissConcern(c.id, { grantId: f.grant, userId: f.user });
    await snoozeConcern(c.id, { grantId: f.grant, userId: f.user }, new Date(Date.now() + 86_400_000));
    expect((await concernById(c.id)).status).toBe('resolved');
  });

  it('feedback not_useful pushes next eligible +24 h and resets the nudge count', async () => {
    const f = await seed();
    const c = await upsertConcern(input(f, f.orgA));
    await recordNudge(c.id, f.grant, new Date('2026-10-24T09:00:00Z'));
    const at = new Date('2026-10-24T10:00:00Z');
    await recordFeedback(c.id, f.grant, { useful: false, note: '  not mine  ' }, at);
    const row = await recipientRow(c.id, f.grant);
    expect(row).toMatchObject({ feedback: 'not_useful', feedbackNote: 'not mine', nudgeCount: 0 });
    expect(row!.nextEligibleNudgeAt?.getTime()).toBe(at.getTime() + 24 * 3_600_000);
    expect(row!.answeredAt?.getTime()).toBe(at.getTime());
  });
});

describe('resolveConcern with a live grant', () => {
  it('writes one ai_memory_blocks row of type concern_outcome; a second resolve writes nothing', async () => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
    vi.stubEnv('BREEZE_WISP_ENABLED', 'true');

    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const grantor = await createUser({ partnerId: partner.id, email: `wisp-concern-live-${randomUUID()}@wisp.test` });
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    await grantRolePermissions(role.id, [{ resource: 'ai_sessions', action: 'use' }]);
    await assignUserToPartner(grantor.id, partner.id, role.id, 'all');
    const snapshot: WispCeilingSnapshot = {
      version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [org.id], siteIds: null,
      toolAllowlist: null, deniedTools: [], partnerWide: true,
    };
    const grantId = await asSystem(async () => {
      const [g] = await db.insert(wispGrants).values({
        partnerId: partner.id, grantorUserId: grantor.id, expiresAt: new Date(Date.now() + 30 * 86_400_000),
      }).returning({ id: wispGrants.id });
      const [r] = await db.insert(wispGrantRevisions).values({
        grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot,
        factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
      }).returning({ id: wispGrantRevisions.id });
      await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
      return g!.id;
    });

    const subjectId = randomUUID();
    const c = await upsertConcern({
      partnerId: partner.id, orgId: org.id, subject: { kind: 'ticket', id: subjectId },
      summary: 'Backup failing 3 nights', severity: 'high', evidence: {}, raisedByGrantId: grantId,
    });
    await resolveConcern(c.id, { grantId }, 'job re-pointed to the new NAS');
    await resolveConcern(c.id, { grantId }, 'again');

    const blocks = await asSystem(() => db.select().from(aiMemoryBlocks)
      .where(eq(aiMemoryBlocks.subjectKey, `concern:ticket:${subjectId}`)));
    try {
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toMatchObject({
        blockType: 'concern_outcome', ownerKind: 'org', ownerOrgId: org.id, tenantPartnerId: partner.id,
        authoredByGrantId: grantId, status: 'unconfirmed', confidence: 'medium',
        content: { summary: 'Backup failing 3 nights', outcome: 'job re-pointed to the new NAS', severity: 'high', resolvedBy: 'wisp' },
      });
      expect((await concernById(c.id)).outcome).toBe('job re-pointed to the new NAS');
    } finally {
      await asSystem(() => db.delete(aiMemoryBlocks).where(eq(aiMemoryBlocks.subjectKey, `concern:ticket:${subjectId}`)));
    }
  });

  it('a paused grant resolves the concern without a memory block', async () => {
    const f = await seed();
    await asSystem(() => db.update(wispGrants).set({ status: 'paused', pausedReason: 'user_paused' }).where(eq(wispGrants.id, f.grant)));
    const subjectId = randomUUID();
    const c = await upsertConcern(input(f, f.orgA, { subject: { kind: 'ticket', id: subjectId } }));
    await resolveConcern(c.id, { grantId: f.grant }, 'fixed');
    expect((await concernById(c.id)).status).toBe('resolved');
    const blocks = await asSystem(() => db.select().from(aiMemoryBlocks)
      .where(eq(aiMemoryBlocks.subjectKey, `concern:ticket:${subjectId}`)));
    expect(blocks).toHaveLength(0);
  });
});

// #12945 (wave map C8): a concern reads its linked proposal's state from the
// real action_intents row; the approval link is set only while it is pending.
describe('a concern reads its proposal state (#12945)', () => {
  /**
   * An agent-originated intent in `orgId`, moved to `status` when not pending.
   * `request`: a pending one also gets `userId`'s live approval request (W03b,
   * D11: review is offered only while a person's request is live).
   */
  async function intentIn(partnerId: string, orgId: string, userId: string, status: 'pending_approval' | 'rejected', o: { request?: boolean } = {}) {
    // One agent per (org, kind): reuse the org's triage agent when it exists.
    const agentId = await asSystem(async () => {
      const [existing] = await db.select({ id: aiAgents.id }).from(aiAgents)
        .where(and(eq(aiAgents.orgId, orgId), eq(aiAgents.kind, 'triage')));
      if (existing) return existing.id;
      const [agent] = await db.insert(aiAgents).values({ orgId, partnerId: null, kind: 'triage', name: 'Triage', createdBy: userId })
        .returning({ id: aiAgents.id });
      return agent!.id;
    });
    const runId = await asSystem(async () => {
      const [run] = await db.insert(aiAgentRuns).values(runValues(agentId, orgId, `wisp-concern-proposal-${randomUUID()}`))
        .returning({ id: aiAgentRuns.id });
      return run!.id;
    });
    const id = await insertAgentIntent(orgId, partnerId, agentId, runId);
    if (o.request && status === 'pending_approval') {
      await asSystem(() => db.insert(approvalRequests).values({
        userId, intentId: id, requestingClientLabel: 'Triage', actionLabel: 'Disable the mailbox of user@example.com',
        actionToolName: 'm365.mailbox.disable', riskTier: 'high', riskSummary: 'User loses mailbox access immediately',
        expiresAt: new Date(Date.now() + 3_600_000),
      }));
    }
    if (status !== 'pending_approval') {
      await asSystem(() => db.update(actionIntents)
        .set({ status, decidedAt: new Date(), decidedByUserId: userId })
        .where(eq(actionIntents.id, id)));
    }
    return id;
  }

  it('a rejected intent reports no approval link and a declined proposal; a pending one keeps its link; another org\'s is never shown', async () => {
    const f = await seed();
    const pending = await intentIn(f.partner, f.orgA, f.user, 'pending_approval', { request: true });
    const rejected = await intentIn(f.partner, f.orgA, f.user, 'rejected');
    const foreign = await intentIn(f.partner, f.orgB, f.user, 'pending_approval', { request: true });
    const cP = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: pending } }));
    const cR = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: rejected } }));
    const cF = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: foreign } }));

    const byId = new Map((await listConcernsForCeiling(ceilingFor(f))).map((c) => [c.id, c]));

    expect(byId.get(cP.id)).toMatchObject({
      approvalIntentId: pending,
      proposal: { intentId: pending, state: 'awaiting_approval', decidedBy: null, refusal: null, actionName: 'm365.mailbox.disable' },
    });
    expect(byId.get(cR.id)).toMatchObject({
      approvalIntentId: null,
      proposal: { intentId: rejected, state: 'declined', decidedBy: 'person' },
      // The stored evidence keeps the raw link.
      evidence: { approvalIntentId: rejected },
    });
    expect(byId.get(cF.id)).toMatchObject({ approvalIntentId: null, proposal: null });
    expect((await getConcernForCeiling(ceilingFor(f), cR.id))?.approvalIntentId).toBeNull();
  });

  // #12978: the card shows the label the approvals page shows: the intent's
  // approval request label when it has one, else buildActionLabel over the
  // stored intent. Never another org's label.
  it('a proposal reads its approval request\'s label; one without a request reads buildActionLabel; another org\'s label never appears', async () => {
    const f = await seed();
    const withCard = await intentIn(f.partner, f.orgA, f.user, 'pending_approval');
    const noCard = await intentIn(f.partner, f.orgA, f.user, 'rejected');
    const foreign = await intentIn(f.partner, f.orgB, f.user, 'pending_approval');
    const card = (intentId: string, actionLabel: string) => asSystem(() => db.insert(approvalRequests).values({
      userId: f.user, intentId, requestingClientLabel: 'Triage', actionLabel, actionToolName: 'm365.mailbox.disable',
      riskTier: 'high', riskSummary: 'User loses mailbox access immediately', expiresAt: new Date(Date.now() + 3_600_000),
    }));
    await card(withCard, 'Disable the mailbox of user@example.com');
    const FOREIGN_LABEL = `Org B only ${randomUUID()}`;
    await card(foreign, FOREIGN_LABEL);
    const cCard = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: withCard } }));
    const cNone = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: noCard } }));
    const cForeign = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: foreign } }));

    const listed = await listConcernsForCeiling(ceilingFor(f));
    const byId = new Map(listed.map((c) => [c.id, c]));
    expect(byId.get(cCard.id)?.proposal).toMatchObject({
      intentId: withCard, actionLabel: 'Disable the mailbox of user@example.com', targetSummary: 'Disable mailbox user@example.com',
    });
    expect(byId.get(cNone.id)?.proposal?.actionLabel)
      .toBe(buildActionLabel({ toolName: 'm365.mailbox.disable', input: { mailbox: 'user@example.com' } }));
    expect(byId.get(cForeign.id)?.proposal).toBeNull();
    expect(JSON.stringify(listed)).not.toContain(FOREIGN_LABEL);
    expect((await getConcernForCeiling(ceilingFor(f), cCard.id))?.proposal?.actionLabel).toBe('Disable the mailbox of user@example.com');
  });

  it('a decided proposal keeps its approval request\'s label (a denied row), and the earliest row\'s label is the one read', async () => {
    const f = await seed();
    const denied = await intentIn(f.partner, f.orgA, f.user, 'rejected');
    const pending = await intentIn(f.partner, f.orgA, f.user, 'pending_approval');
    const other = await createUser({ partnerId: f.partner, email: `wisp-concern-label-${randomUUID()}@wisp.test` });
    const row = (userId: string, intentId: string, actionLabel: string, extra: Record<string, unknown> = {}) => asSystem(() =>
      db.insert(approvalRequests).values({
        userId, intentId, requestingClientLabel: 'Triage', actionLabel, actionToolName: 'm365.mailbox.disable',
        riskTier: 'high', riskSummary: 'User loses mailbox access immediately', expiresAt: new Date(Date.now() + 3_600_000),
        ...extra,
      }));
    // A decided card keeps the label the approvals page showed, not the fallback.
    await row(f.user, denied, 'Disable the mailbox of user@example.com', { status: 'denied', decidedAt: new Date() });
    // Two approver rows: the earliest one's label is read.
    await row(other.id, pending, 'Earliest label', { createdAt: new Date(Date.now() - 60_000) });
    await row(f.user, pending, 'Later label', { createdAt: new Date() });
    const cDenied = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: denied } }));
    const cPending = await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: pending } }));

    const byId = new Map((await listConcernsForCeiling(ceilingFor(f))).map((c) => [c.id, c]));
    expect(byId.get(cDenied.id)?.proposal).toMatchObject({ state: 'declined', actionLabel: 'Disable the mailbox of user@example.com' });
    expect(byId.get(cPending.id)?.proposal?.actionLabel).toBe('Earliest label');
  });

  it('the brief and the home no longer count a concern behind a rejected intent as an approval waiting', async () => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
    vi.stubEnv('BREEZE_WISP_ENABLED', 'true');

    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const grantor = await createUser({ partnerId: partner.id, email: `wisp-concern-proposal-${randomUUID()}@wisp.test` });
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    await grantRolePermissions(role.id, [{ resource: 'ai_sessions', action: 'use' }]);
    await assignUserToPartner(grantor.id, partner.id, role.id, 'all');
    const snapshot: WispCeilingSnapshot = {
      version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [org.id], siteIds: null,
      toolAllowlist: null, deniedTools: [], partnerWide: true,
    };
    const grantId = await asSystem(async () => {
      const [g] = await db.insert(wispGrants).values({
        partnerId: partner.id, grantorUserId: grantor.id, expiresAt: new Date(Date.now() + 30 * 86_400_000),
      }).returning({ id: wispGrants.id });
      const [r] = await db.insert(wispGrantRevisions).values({
        grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot,
        factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
      }).returning({ id: wispGrantRevisions.id });
      await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
      return g!.id;
    });

    const pending = await intentIn(partner.id, org.id, grantor.id, 'pending_approval', { request: true });
    const rejected = await intentIn(partner.id, org.id, grantor.id, 'rejected');
    // MEDIUM and LOW: neither needs you by severity alone, only by a waiting approval.
    const waiting = await upsertConcern({
      partnerId: partner.id, orgId: org.id, subject: { kind: 'ticket', id: randomUUID() },
      summary: 'Restart the print spooler?', severity: 'low', evidence: { approvalIntentId: pending }, raisedByGrantId: grantId,
    });
    const declined = await upsertConcern({
      partnerId: partner.id, orgId: org.id, subject: { kind: 'ticket', id: randomUUID() },
      summary: 'Rebuild the mail profile?', severity: 'medium', evidence: { approvalIntentId: rejected }, raisedByGrantId: grantId,
    });

    const brief = await buildBrief(grantId, new Date());
    expect(brief.title).toMatch(/ — 1 need you, 2 open$/);
    expect(brief.sections.find((s) => s.heading === 'Needs you')?.lines).toEqual(['Restart the print spooler?']);

    const ceiling: GrantCeiling = {
      assessmentAutonomy: { pinned: null, live: 'ask' },
      grantId, revisionId: randomUUID(), partnerId: partner.id, grantorUserId: grantor.id,
      scopeOrgId: null, partnerWide: true, orgIds: new Set([org.id]), siteIds: null,
      permissionKeys: new Set(['ai_sessions:use']), toolAllowlist: null, deniedTools: new Set(),
      orgTerms: new Map(), status: 'active',
    };
    // home.ts: the concern an approval waits on sorts first, ahead of a higher-severity declined one.
    expect(needsYouOrder(await listConcernsForCeiling(ceiling)).map((c) => c.id)).toEqual([waiting.id, declined.id]);
  });
});

// W02 (wave map C8): a done card says whether the fix held, from the intent's
// written verdict or its fix watch; a card whose approved restart was refused
// at release says why it was not run. Real rows, real triggers.
describe('a proposal carries its verification and its not-run reason (W02)', () => {
  it('reads the verdict, the watch, the operation (keyed or legacy) and the not-run code from the real rows', async () => {
    const f = await seed();
    const site = await createSite({ orgId: f.orgA });
    const device = await createDevice({ orgId: f.orgA, siteId: site.id });
    const agentId = await asSystem(async () => {
      const [agent] = await db.insert(aiAgents).values({ orgId: f.orgA, partnerId: null, kind: 'triage', name: 'Triage', createdBy: f.user })
        .returning({ id: aiAgents.id });
      return agent!.id;
    });
    /** A Wisp restart proposal on the device, inserted with `over` (status, keys, error code). */
    const wispIntent = (over: Partial<NewActionIntent>) => asSystem(async () => {
      const [run] = await db.insert(aiAgentRuns).values(runValues(agentId, f.orgA, `wisp-concern-verification-${randomUUID()}`))
        .returning({ id: aiAgentRuns.id });
      const [row] = await db.insert(actionIntents).values({
        orgId: f.orgA, partnerId: f.partner, requestedByUserId: null, requestingApiKeyId: null,
        requestingAgentRunId: run!.id, source: 'ai_agent', originPrincipalKind: 'ai_agent', originPrincipalId: agentId,
        actionName: 'manage_services', actionVersion: 1,
        arguments: { deviceId: device.id, action: 'restart', serviceName: 'Spooler' }, argumentDigest: 'a'.repeat(64),
        targetSummary: 'Restart Spooler', impactSummary: 'The service restarts', reason: 'Wisp concern fixture', riskTier: 3,
        idempotencyKey: `wisp-proposal:${run!.id}:0`, correlationId: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000), scopeKind: 'device', scopeDeviceId: device.id,
        decidedByUserId: f.user, triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
        wispOpKey: 'manage_services:restart', wispEffectKey: `sha256:${'b'.repeat(64)}`,
        ...over,
      }).returning({ id: actionIntents.id });
      return { id: row!.id, runId: run!.id };
    });
    const watchFor = (s: { id: string; runId: string }, state: AiAgentFixWatchState) => asSystem(() =>
      db.insert(aiAgentFixWatches).values({
        orgId: f.orgA, partnerId: f.partner, agentId, runId: s.runId, deviceId: device.id, state,
        sourceKind: 'intent', intentId: s.id, opKeys: ['manage_services:restart'],
      }));

    const held = await wispIntent({ status: 'completed' });
    await watchFor(held, 'held_qualified');
    await asSystem(() => db.update(actionIntents).set({ wispVerification: 'held' }).where(eq(actionIntents.id, held.id)));
    const checking = await wispIntent({ status: 'completed' });
    await watchFor(checking, 'watching');
    const unwatched = await wispIntent({ status: 'completed' });
    // A row written before the keys: the operation comes from its stored arguments.
    const legacy = await wispIntent({ status: 'completed', wispOpKey: null, wispEffectKey: null });
    // An operation Wisp does not watch.
    const mailbox = await intentFor(f, agentId);
    await asSystem(() => db.update(actionIntents).set({ status: 'completed' }).where(eq(actionIntents.id, mailbox)));
    const running = await wispIntent({ status: 'failed', errorCode: 'wisp_service_running' });
    const unconfirmed = await wispIntent({ status: 'failed', errorCode: 'wisp_service_unconfirmed' });
    const broken = await wispIntent({ status: 'failed', errorCode: 'tool_returned_error' });

    const link = async (intentId: string) => (await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: intentId } }))).id;
    const ids = {
      held: await link(held.id), checking: await link(checking.id), unwatched: await link(unwatched.id),
      legacy: await link(legacy.id), mailbox: await link(mailbox), running: await link(running.id),
      unconfirmed: await link(unconfirmed.id), broken: await link(broken.id),
    };
    const byId = new Map((await listConcernsForCeiling(ceilingFor(f))).map((c) => [c.id, c.proposal]));
    const shown = (k: keyof typeof ids) => {
      const p = byId.get(ids[k]);
      return { state: p?.state, verification: p?.verification, notRun: p?.notRun };
    };
    expect(shown('held')).toEqual({ state: 'done', verification: 'held', notRun: null });
    expect(shown('checking')).toEqual({ state: 'done', verification: 'checking', notRun: null });
    expect(shown('unwatched')).toEqual({ state: 'done', verification: 'unknown', notRun: null });
    expect(shown('legacy')).toEqual({ state: 'done', verification: 'unknown', notRun: null });
    expect(shown('mailbox')).toEqual({ state: 'done', verification: 'not_checked', notRun: null });
    expect(shown('running')).toEqual({ state: 'not_run', verification: null, notRun: 'service_running' });
    expect(shown('unconfirmed')).toEqual({ state: 'not_run', verification: null, notRun: 'unconfirmed' });
    expect(shown('broken')).toEqual({ state: 'failed', verification: null, notRun: null });
    // The route answers `{ concerns }` with exactly these objects (routes/wispConcerns.ts):
    // their JSON is the wire body the web parser reads
    // (apps/web/src/lib/wispConcernProposal.test.ts reads the committed file).
    // Written when WISP_TRUST_FIXTURE_DIR names the web app's fixture
    // directory; otherwise its shape is compared with the committed file.
    const proposals = Object.fromEntries((['held', 'checking', 'running', 'unconfirmed', 'broken'] as const)
      .map((k) => [k, JSON.parse(JSON.stringify(byId.get(ids[k]) ?? null))]));
    captureWispTrustFixture('concern-proposals', proposals, 'src/__tests__/integration/wispConcerns.integration.test.ts');
    // The single-concern read carries the same fields.
    expect((await getConcernForCeiling(ceilingFor(f), ids.held))?.proposal?.verification).toBe('held');
  });
});

describe('a card reads the verdict and the watch at one instant (W02)', () => {
  it('a verdict committed while the card is being read never reads as unknown', async () => {
    const f = await seed();
    const site = await createSite({ orgId: f.orgA });
    const device = await createDevice({ orgId: f.orgA, siteId: site.id });
    const s = await asSystem(async () => {
      const [agent] = await db.insert(aiAgents).values({ orgId: f.orgA, partnerId: null, kind: 'triage', name: 'Triage', createdBy: f.user })
        .returning({ id: aiAgents.id });
      const [run] = await db.insert(aiAgentRuns).values(runValues(agent!.id, f.orgA, `wisp-concern-instant-${randomUUID()}`))
        .returning({ id: aiAgentRuns.id });
      const [intent] = await db.insert(actionIntents).values({
        orgId: f.orgA, partnerId: f.partner, requestedByUserId: null, requestingApiKeyId: null,
        requestingAgentRunId: run!.id, source: 'ai_agent', originPrincipalKind: 'ai_agent', originPrincipalId: agent!.id,
        actionName: 'manage_services', actionVersion: 1,
        arguments: { deviceId: device.id, action: 'restart', serviceName: 'Spooler' }, argumentDigest: 'a'.repeat(64),
        targetSummary: 'Restart Spooler', impactSummary: 'The service restarts', reason: 'Wisp concern fixture', riskTier: 3,
        idempotencyKey: `wisp-proposal:${run!.id}:0`, correlationId: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000), scopeKind: 'device', scopeDeviceId: device.id,
        decidedByUserId: f.user, triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
        wispOpKey: 'manage_services:restart', wispEffectKey: `sha256:${'c'.repeat(64)}`, status: 'completed',
      }).returning({ id: actionIntents.id });
      const [watch] = await db.insert(aiAgentFixWatches).values({
        orgId: f.orgA, partnerId: f.partner, agentId: agent!.id, runId: run!.id, deviceId: device.id, state: 'watching',
        sourceKind: 'intent', intentId: intent!.id, opKeys: ['manage_services:restart'],
      }).returning({ id: aiAgentFixWatches.id });
      return { intentId: intent!.id, watchId: watch!.id };
    });
    const concernId = (await upsertConcern(input(f, f.orgA, { evidence: { approvalIntentId: s.intentId } }))).id;

    // A second session writes the verdict the way the watch worker does (the
    // watch's terminal state and the intent's verdict in one transaction) and
    // holds approval_requests, which the card reads for its label after the
    // proposal, so the verdict commits while the card is mid-read.
    const holder = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
    try {
      const conn = await holder.reserve();
      await conn.unsafe('BEGIN');
      const [backend] = await conn<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      const pid = backend!.pid;
      await conn`SELECT set_config('breeze.scope', 'system', true)`;
      await conn`UPDATE ai_agent_fix_watches SET state = 'recurred' WHERE id = ${s.watchId}`;
      await conn`UPDATE action_intents SET wisp_verification = 'did_not_hold' WHERE id = ${s.intentId}`;
      await conn`LOCK TABLE approval_requests IN ACCESS EXCLUSIVE MODE`;

      const reading = listConcernsForCeiling(ceilingFor(f));
      const deadline = Date.now() + 10_000;
      for (;;) {
        const rows = (await getTestDb().execute(sql`
          SELECT query FROM pg_catalog.pg_stat_activity
           WHERE datname = current_database() AND ${pid}::int = ANY(pg_catalog.pg_blocking_pids(pid))`)) as unknown as Array<{ query: string }>;
        if (rows.length > 0) {
          // The card is waiting on the label read, after it read the proposal.
          expect(rows[0]!.query).toMatch(/approval_requests/);
          break;
        }
        if (Date.now() > deadline) throw new Error('the card read never reached the label read');
        await new Promise((r) => setTimeout(r, 20));
      }
      await conn.unsafe('COMMIT');
      conn.release();

      const mid = (await reading).find((c) => c.id === concernId)?.proposal;
      // The read began before the verdict committed: it shows that moment
      // (still checking), never a terminal watch without its verdict.
      expect(mid?.verification).toBe('checking');
    } finally {
      await holder.end();
    }
    const after = (await listConcernsForCeiling(ceilingFor(f))).find((c) => c.id === concernId)?.proposal;
    expect(after?.verification).toBe('did_not_hold');
  });
});

/** A non-Wisp agent intent (a mailbox disable) in the fixture's org A, under its own run. */
async function intentFor(f: Fixture, agentId: string): Promise<string> {
  const runId = await asSystem(async () => {
    const [run] = await db.insert(aiAgentRuns).values(runValues(agentId, f.orgA, `wisp-concern-mailbox-${randomUUID()}`))
      .returning({ id: aiAgentRuns.id });
    return run!.id;
  });
  return insertAgentIntent(f.orgA, f.partner, agentId, runId);
}
