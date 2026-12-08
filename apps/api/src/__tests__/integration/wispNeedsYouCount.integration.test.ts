/**
 * #12946 — the needs-you count against real Postgres.
 *
 * `needsYouCountForCeiling` counts in SQL what the rail used to count as the
 * length of a capped list. It must: fold a rollup parent's children (the real
 * rollup pass makes the parent here), ignore Wisp's info-level readiness note,
 * go past the list's 200 cap, and cover only what the ceiling may list. Each
 * case also checks the SQL against the shared TypeScript rule
 * (`foldedUnderRollup`, `isReadinessNote`) applied to the listed concerns, so
 * the two definitions cannot drift apart.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { foldedUnderRollup, isReadinessNote, type ConcernSeverity } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { wispConcerns, wispGrantRevisions, wispGrants } from '../../db/schema';
import type { GrantCeiling } from '../../services/wisp/grantAuthority';
import { listConcernsForCeiling, needsYouCountForCeiling, upsertConcern } from '../../services/wisp/concerns';
import { rollupDeviceConcerns } from '../../services/wisp/concernRollup';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null,
};
const asSystem = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

afterEach(() => {
  vi.unstubAllEnvs();
});

function enableWisp() {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
}

interface Fixture { partner: string; orgA: string; orgB: string; user: string; grant: string }

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, email: `wisp-needs-you-${randomUUID()}@wisp.test` });
  const grant = await asSystem(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: user.id, status: 'active',
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    const [revision] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: partner.id, revision: 1,
      ceilingSnapshot: { version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [orgA.id, orgB.id], siteIds: null, toolAllowlist: null, deniedTools: [] },
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: revision!.id }).where(eq(wispGrants.id, g!.id));
    return g!.id;
  });
  return { partner: partner.id, orgA: orgA.id, orgB: orgB.id, user: user.id, grant };
}

const ceilingFor = (f: Fixture, over: Partial<GrantCeiling> = {}): GrantCeiling => ({
  assessmentAutonomy: { pinned: null, live: 'ask' },
  grantId: f.grant, revisionId: randomUUID(), partnerId: f.partner, grantorUserId: f.user,
  scopeOrgId: null, partnerWide: false, orgIds: new Set([f.orgA, f.orgB]), siteIds: null,
  permissionKeys: new Set(['ai_sessions:use']), toolAllowlist: null, deniedTools: new Set(),
  orgTerms: new Map(), status: 'active', ...over,
});

const raise = (f: Fixture, orgId: string | null, severity: ConcernSeverity = 'medium', kind: 'ticket' | 'incident' = 'ticket') =>
  upsertConcern({ partnerId: f.partner, orgId, subject: { kind, id: randomUUID() }, summary: 'Ticket waiting on the customer', severity, evidence: {} });

/** The shared TypeScript rule over what the ceiling lists: the count must agree with it. */
async function countByTheSharedRule(ceiling: GrantCeiling): Promise<number> {
  const listed = await listConcernsForCeiling(ceiling, { status: ['open', 'snoozed'] });
  const folded = foldedUnderRollup(listed);
  return listed.filter((c) => !folded.has(c.id) && !isReadinessNote(c)).length;
}

/** Three device concerns of one org sharing a pattern, rolled up by the real pass. */
async function rolledUpTrio(f: Fixture): Promise<{ parentId: string; children: string[] }> {
  enableWisp();
  const site = await createSite({ orgId: f.orgA });
  const children: string[] = [];
  for (const hostname of ['ws-1', 'ws-2', 'ws-3']) {
    const device = await createDevice({ orgId: f.orgA, siteId: site.id, hostname: `${hostname}-${randomUUID().slice(0, 6)}` });
    const { id } = await upsertConcern({
      partnerId: f.partner, orgId: f.orgA, subject: { kind: 'device', id: device.id },
      summary: 'Defender signatures are out of date', severity: 'low', evidence: {}, pattern: 'defender_signatures_stale',
    });
    children.push(id);
  }
  await rollupDeviceConcerns(new Date());
  const [parent] = await asSystem(() => db.select().from(wispConcerns).where(eq(wispConcerns.subjectKind, 'incident')))
    .then((rows) => rows.filter((r) => r.orgId === f.orgA && r.partnerId === f.partner));
  expect(parent, 'the rollup pass made a parent').toBeDefined();
  expect([...parent!.childConcernIds].sort()).toEqual([...children].sort());
  return { parentId: parent!.id, children };
}

describe('needsYouCountForCeiling (#12946, real Postgres)', () => {
  it('a rollup parent with three children counts once', async () => {
    const f = await seed();
    await rolledUpTrio(f);
    await raise(f, f.orgB, 'high');
    const c = ceilingFor(f);

    const count = await needsYouCountForCeiling(c);
    // Parent (low, the max of its children) + the one HIGH ticket; never 5.
    expect(count).toEqual({ total: 2, bySeverity: { high: 1, medium: 0, low: 1, info: 0 } });
    expect(await listConcernsForCeiling(c, { status: ['open', 'snoozed'] })).toHaveLength(5);
    expect(count.total).toBe(await countByTheSharedRule(c));
  });

  it('a snoozed parent folds nothing, as in the brief: its children count on their own', async () => {
    const f = await seed();
    const { parentId } = await rolledUpTrio(f);
    await asSystem(() => db.update(wispConcerns).set({ status: 'snoozed' }).where(eq(wispConcerns.id, parentId)));
    const c = ceilingFor(f);
    const count = await needsYouCountForCeiling(c);
    expect(count.total).toBe(4);
    expect(count.total).toBe(await countByTheSharedRule(c));
  });

  it('folds only within the parent\'s own org: a cross-org child or a partner-level "parent" folds nothing', async () => {
    const f = await seed();
    const childB = await raise(f, f.orgB, 'medium');
    const childA = await raise(f, f.orgA, 'medium');
    // Rows the rollup pass never makes; written directly to pin the org check.
    await asSystem(() => db.insert(wispConcerns).values([
      { partnerId: f.partner, orgId: f.orgA, subjectKind: 'incident', subjectId: randomUUID(), summary: '2 devices: x', severity: 'low',
        evidence: { rollup: 'device_pattern' }, childConcernIds: [childB.id] },
      { partnerId: f.partner, orgId: null, subjectKind: 'incident', subjectId: randomUUID(), summary: 'cross-customer', severity: 'low',
        evidence: { rollup: 'device_pattern' }, childConcernIds: [childA.id] },
    ]));
    const wide = ceilingFor(f, { partnerWide: true });
    // Both "parents" and both children: nothing folded.
    expect((await needsYouCountForCeiling(wide)).total).toBe(4);
    expect((await needsYouCountForCeiling(wide)).total).toBe(await countByTheSharedRule(wide));
  });

  it('counts past the list cap: 250 waiting concerns count 250 while the list holds 200', async () => {
    const f = await seed();
    await asSystem(() => db.insert(wispConcerns).values(Array.from({ length: 250 }, (_, i) => ({
      partnerId: f.partner, orgId: f.orgA, subjectKind: 'ticket' as const, subjectId: randomUUID(),
      summary: `Ticket ${i} waiting`, severity: (i < 10 ? 'high' : 'low') as ConcernSeverity,
      status: (i % 5 === 0 ? 'snoozed' : 'open') as 'open' | 'snoozed',
    }))));
    // Closed concerns never count.
    await asSystem(() => db.insert(wispConcerns).values([
      { partnerId: f.partner, orgId: f.orgA, subjectKind: 'ticket', subjectId: randomUUID(), summary: 'done', severity: 'high', status: 'resolved' },
      { partnerId: f.partner, orgId: f.orgA, subjectKind: 'ticket', subjectId: randomUUID(), summary: 'gone', severity: 'high', status: 'dismissed' },
    ]));
    const c = ceilingFor(f);
    expect(await needsYouCountForCeiling(c)).toEqual({ total: 250, bySeverity: { high: 10, medium: 0, low: 240, info: 0 } });
    expect(await listConcernsForCeiling(c, { status: ['open', 'snoozed'] })).toHaveLength(200);
  });

  it('an info-level readiness note is listed but not counted', async () => {
    const f = await seed();
    await raise(f, f.orgA, 'medium');
    await upsertConcern({
      partnerId: f.partner, orgId: f.orgA, subject: { kind: 'readiness', id: f.orgA },
      summary: 'I cannot read backups in this org yet', severity: 'info', evidence: {},
    });
    const c = ceilingFor(f);
    expect(await listConcernsForCeiling(c, { status: ['open', 'snoozed'] })).toHaveLength(2);
    expect(await needsYouCountForCeiling(c)).toEqual({ total: 1, bySeverity: { high: 0, medium: 1, low: 0, info: 0 } });
    expect(await countByTheSharedRule(c)).toBe(1);
  });

  it('covers only what the reader may list: org scope, site restriction, org narrowing, partner level', async () => {
    const f = await seed();
    await raise(f, f.orgA, 'high');
    await raise(f, f.orgB, 'medium');
    await raise(f, null, 'high', 'incident');

    // An org-A-only ceiling counts A only; asking for B through it counts nothing.
    const onlyA = ceilingFor(f, { orgIds: new Set([f.orgA]) });
    expect((await needsYouCountForCeiling(onlyA)).total).toBe(1);
    expect((await needsYouCountForCeiling(onlyA, { orgId: f.orgB })).total).toBe(0);
    expect((await needsYouCountForCeiling(onlyA)).total).toBe(await countByTheSharedRule(onlyA));

    // A grant scoped to org A never counts the partner-level concern.
    const scoped = ceilingFor(f, { scopeOrgId: f.orgA, orgIds: new Set([f.orgA]) });
    expect((await needsYouCountForCeiling(scoped)).total).toBe(1);

    // Site-restricted: concerns carry no site, so the restricted org counts nothing (fail closed, as the list).
    const siteWide = ceilingFor(f, { siteIds: new Set([randomUUID()]) });
    expect((await needsYouCountForCeiling(siteWide)).total).toBe(0);
    expect(await listConcernsForCeiling(siteWide)).toEqual([]);
    const orgTerm = ceilingFor(f, {
      orgTerms: new Map([[f.orgA, { permissionKeys: new Set(['*:*']), siteIds: new Set([randomUUID()]) }]]),
    });
    expect(await needsYouCountForCeiling(orgTerm)).toEqual({ total: 1, bySeverity: { high: 0, medium: 1, low: 0, info: 0 } });
    expect((await needsYouCountForCeiling(orgTerm)).total).toBe(await countByTheSharedRule(orgTerm));

    // The org narrowing the list applies (the chat sidebar's ?orgId=).
    expect((await needsYouCountForCeiling(ceilingFor(f), { orgId: f.orgB })).total).toBe(1);

    // A partner-wide grant counts the partner-level concern too.
    const wide = ceilingFor(f, { partnerWide: true });
    expect((await needsYouCountForCeiling(wide)).total).toBe(3);
    expect((await needsYouCountForCeiling(wide)).total).toBe(await countByTheSharedRule(wide));
  });
});
