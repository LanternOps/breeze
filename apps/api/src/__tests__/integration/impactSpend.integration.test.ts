/**
 * #16113 — live-Postgres proof for `loadImpactSpend`: the split by kind of
 * work, runs that recorded nothing, Wisp's results, agreement with the spend
 * figure of the roll-up, tenant isolation under RLS, and the day bounds.
 *
 * Reads run inside `withDbAccessContext`, so as `breeze_app` under forced RLS.
 * Seeding uses the privileged handle; tenants are unique per case.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { withDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents } from '../../db/schema';
import { wispGrants } from '../../db/schema/wisp';
import { wispConcerns } from '../../db/schema/wispConcerns';
import { wispThreadPosts } from '../../db/schema/wispThreadPosts';
import { wispThreads } from '../../db/schema/wispThreads';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { loadImpactSummary } from '../../services/aiAgents/impactQuery';
import { lastCompleteUtcDay, rebuildOrgImpactRange, shiftUtcDay, type UtcDay } from '../../services/aiAgents/impactRollup';
import { loadImpactSpend } from '../../services/aiAgents/impactSpend';
import { createOrganization, createPartner, createUser } from './db-utils';

const THROUGH: UtcDay = lastCompleteUtcDay();
const FROM: UtcDay = shiftUtcDay(THROUGH, -6);
const DAY: UtcDay = shiftUtcDay(THROUGH, -3);
const at = (day: UtcDay, time = '12:00:00'): Date => new Date(`${day}T${time}Z`);
const T = 120_000;

const admin = () => getTestDb() as any;

interface Tenant { partnerId: string; orgId: string; userId: string; agentId: string }

async function createTenant(): Promise<Tenant> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `spend-${randomUUID().slice(0, 8)}@example.test` });
  const [agent] = await admin().insert(aiAgents).values({
    orgId: org.id, partnerId: null, kind: 'triage', name: 'Spend fixture agent', createdBy: user.id,
  }).returning();
  return { partnerId: partner.id, orgId: org.id, userId: user.id, agentId: agent.id };
}

/** `over.accessibleOrgIds` narrows RLS and the auth closures together, as the middleware does. */
function asPartner<R>(t: Tenant, fn: (auth: AuthContext) => Promise<R>, orgIds: string[] = [t.orgId]): Promise<R> {
  const auth = {
    principal: { kind: 'user_session' },
    user: { id: t.userId, email: 'spend@example.test', name: 'Spend Reader', isPlatformAdmin: false },
    token: null, partnerId: t.partnerId, orgId: null, scope: 'partner', accessibleOrgIds: orgIds,
    ...buildOrgAccessClosures(orgIds),
  } as unknown as AuthContext;
  return withDbAccessContext({
    scope: 'partner', orgId: null, currentUserId: t.userId, currentPartnerId: t.partnerId,
    accessibleOrgIds: orgIds, accessiblePartnerIds: [t.partnerId],
  }, () => fn(auth));
}

async function seedRun(t: Tenant, over: Record<string, unknown> = {}): Promise<void> {
  const queuedAt = (over.queuedAt as Date | undefined) ?? at(DAY);
  await admin().insert(aiAgentRuns).values({
    orgId: t.orgId, agentId: t.agentId, profile: 'assessment', triggerKind: 'schedule',
    dedupeKey: `spend-${randomUUID()}`, modeAtStart: 'shadow', policySnapshot: { schemaVersion: 1 } as never,
    status: 'completed', costCents: 0, queuedAt, startedAt: queuedAt, finishedAt: queuedAt, ...over,
  });
}

const RESULT = { assessment: { concernsRaised: [{}], concernsUpdated: [], nudges: [], proposedActions: [], specialistRequests: [] } };

async function seedWisp(t: Tenant): Promise<void> {
  const concern = (over: Record<string, unknown> = {}) => ({
    partnerId: t.partnerId, orgId: t.orgId, subjectKind: 'org', subjectId: randomUUID(),
    summary: 'Spend fixture concern', severity: 'low', createdAt: at(DAY), ...over,
  });
  await admin().insert(wispConcerns).values([
    concern(),
    concern({ status: 'resolved', resolvedAt: at(THROUGH) }), // still raised
    concern({ subjectKind: 'readiness' }), // a setup note, not a finding
    concern({ createdAt: at(shiftUtcDay(FROM, -1)) }), // before the window
  ]);
  const [grant] = await admin().insert(wispGrants).values({
    partnerId: t.partnerId, orgId: null, grantorUserId: t.userId, status: 'active',
    expiresAt: new Date(Date.now() + 30 * 86_400_000),
  }).returning({ id: wispGrants.id });
  const [thread] = await admin().insert(wispThreads).values({ grantId: grant.id, partnerId: t.partnerId }).returning({ id: wispThreads.id });
  const post = (kind: string) => ({
    threadId: thread.id, partnerId: t.partnerId, grantId: grant.id, orgId: t.orgId, kind,
    title: 'Spend fixture post', dedupeKey: randomUUID(), createdAt: at(DAY),
  });
  await admin().insert(wispThreadPosts).values([post('nudge'), post('check_in')]);
}

describe('loadImpactSpend', () => {
  it('splits spend by kind of work and says what recorded nothing', async () => {
    const t = await createTenant();
    await seedRun(t, { costCents: 70, outcome: RESULT });
    await seedRun(t, { costCents: 40, outcome: { deniedActions: [] } }); // recorded nothing
    await seedRun(t, { costCents: 5, status: 'failed', outcome: {} }); // failed is not "recorded nothing"
    await seedRun(t, { status: 'skipped', errorCode: 'no_changes' });
    await seedRun(t, { status: 'skipped', errorCode: 'budget_exceeded' });
    await seedRun(t, { profile: 'full', triggerKind: 'alert', costCents: 33 });
    await seedRun(t, { profile: 'full', triggerKind: 'manual', costCents: 21 });
    await seedRun(t, { profile: 'verdict', triggerKind: 'alert', costCents: 2 });
    await seedWisp(t);

    const dto = await asPartner(t, (auth) => loadImpactSpend(auth, { window: 7 }));

    expect(dto).toEqual({
      schemaVersion: 1, window: 7, from: FROM, through: THROUGH, omitted: null,
      rows: [
        { work: 'assessment', runs: 3, costCents: 115, noResultRuns: 1, noResultCostCents: 40 },
        { work: 'alert_investigation', runs: 1, costCents: 33, noResultRuns: null, noResultCostCents: null },
        { work: 'full', runs: 1, costCents: 21, noResultRuns: null, noResultCostCents: null },
        { work: 'verdict', runs: 1, costCents: 2, noResultRuns: null, noResultCostCents: null },
      ],
      wisp: { concernsRaised: 2, nudgesSent: 1, unchangedSkips: 1 },
    });
  }, T);

  it('adds up to the spend figure of the page, before and after the newest day is built', async () => {
    const t = await createTenant();
    await seedRun(t, { costCents: 11, queuedAt: at(FROM, '00:00:00') });
    await seedRun(t, { costCents: 22, queuedAt: at(shiftUtcDay(THROUGH, -1), '23:59:59') });
    await seedRun(t, { costCents: 44, queuedAt: at(THROUGH, '00:00:00') });
    await seedRun(t, { costCents: 88, queuedAt: at(shiftUtcDay(FROM, -1), '23:59:59') });
    const both = () => asPartner(t, async (auth) => ({
      page: (await loadImpactSummary(auth, { window: 7 })).totals.llmCents,
      rows: (await loadImpactSpend(auth, { window: 7 })).rows.reduce((sum, r) => sum + r.costCents, 0),
    }));

    await rebuildOrgImpactRange(t.orgId, FROM, shiftUtcDay(THROUGH, -1));
    expect(await both()).toEqual({ page: 33, rows: 33 });

    await rebuildOrgImpactRange(t.orgId, FROM, THROUGH);
    expect(await both()).toEqual({ page: 77, rows: 77 });
  }, T);

  it('never reads another tenant, nor an organization outside the caller\'s access', async () => {
    const [a, b] = [await createTenant(), await createTenant()];
    const second = await createOrganization({ partnerId: a.partnerId });
    await seedRun(a, { costCents: 10 });
    await seedRun({ ...a, orgId: second.id }, { costCents: 300 });
    await seedRun(b, { costCents: 5000 });
    await seedWisp(b);

    const one = await asPartner(a, (auth) => loadImpactSpend(auth, { window: 7 }));
    expect(one.rows).toMatchObject([{ work: 'assessment', costCents: 10 }]);
    expect(one.wisp).toEqual({ concernsRaised: 0, nudgesSent: 0, unchangedSkips: 0 });

    const all = await asPartner(a, (auth) => loadImpactSpend(auth, { window: 7 }), [a.orgId, second.id]);
    expect(all.rows).toMatchObject([{ work: 'assessment', runs: 2, costCents: 310 }]);
    const narrowed = await asPartner(a, (auth) => loadImpactSpend(auth, { window: 7, orgId: second.id }), [a.orgId, second.id]);
    expect(narrowed.rows).toMatchObject([{ costCents: 300 }]);
  }, T);
});
