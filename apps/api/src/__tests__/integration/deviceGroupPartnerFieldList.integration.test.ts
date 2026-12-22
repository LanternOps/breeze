/**
 * A partner-owned device group's stored field list (`filter_fields_used`)
 * covers every rule its members may still come from, against real Postgres.
 *
 * A rule change stores the new rule at once, but the members of each
 * organization keep coming from the old rule until the queued evaluation
 * reaches it. So a rule change stores the union of the stored list, the old
 * rule's fields and the new rule's fields, and only a finalize of the current
 * rule's revision with no failed organization narrows the list to that rule.
 */
import './setup';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { buildDbAccessContext, type AuthContext } from '../../middleware/auth';
import * as evaluation from '../../services/partnerGroupEvaluation';
import { updatePartnerDeviceGroup } from '../../services/deviceGroupSave';
import { processPartnerGroupEvaluation } from '../../jobs/partnerGroupEvaluationJobs';
import { closeRedis } from '../../services/redis';
import type { ReviewChangeOptions } from '../../services/deviceGroupReviewChange';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { fixture } from './partnerDeviceGroupEvaluation.helpers';

const runDb = it.runIf(!!process.env.DATABASE_URL);
afterEach(() => vi.restoreAllMocks());
afterAll(() => closeRedis());

const OS_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] };
const NAME_RULE: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'displayName', operator: 'startsWith', value: 'srv' }] };

type Fixture = Awaited<ReturnType<typeof fixture>>;

function partnerAuth(f: Fixture): AuthContext {
  return {
    scope: 'partner', partnerId: f.partnerId, partnerOrgAccess: 'all', orgId: null,
    accessibleOrgIds: [f.a.orgId, f.b.orgId],
    user: { id: '00000000-0000-4000-8000-000000000001', email: 'p@example.test', name: 'P', isPlatformAdmin: false },
  } as unknown as AuthContext;
}

async function row(groupId: string) {
  const [found] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, groupId)));
  return found!;
}

/** A save; a refusal asking to confirm a review change is answered once with that confirmation. */
async function saveConfirmingReview<T extends { ok: boolean }>(run: (review?: ReviewChangeOptions) => Promise<T>): Promise<T> {
  const first = await run();
  const refusal = (first as { refusal?: { status: number; body: { code?: string; changes?: Array<{ groupId: string; direction: 'enter' | 'exit'; revision: number }> } } }).refusal;
  if (first.ok || refusal?.body.code !== 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED') return first;
  const changes = refusal.body.changes ?? [];
  expect(changes.length).toBeGreaterThan(0);
  return run({ interactive: true, confirm: changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision })) });
}

async function changeRule(f: Fixture, filterConditions: FilterConditionGroup) {
  const auth = partnerAuth(f);
  const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: auth.accessibleOrgIds, partnerId: f.partnerId, userId: null });
  const run = (review?: ReviewChangeOptions) => withDbAccessContext(ctx, async () => updatePartnerDeviceGroup(auth, await row(f.group.id), { filterConditions }, {}, undefined, review));
  const saved = await saveConfirmingReview(run);
  expect(saved.ok).toBe(true);
}

async function evaluate(groupId: string) {
  return processPartnerGroupEvaluation({
    type: 'partner-group-evaluation', groupId, revision: null, afterOrgId: null,
    failedOrgs: 0, evaluatedOrgs: 0, reason: 'field_list_test', queuedAt: new Date().toISOString(),
  }, { enqueue: vi.fn().mockResolvedValue(undefined), pageSize: 50 });
}

const fields = async (groupId: string) => [...((await row(groupId)).filterFieldsUsed ?? [])].sort();

describe('partner-owned group stored field list', () => {
  runDb('a rule change keeps the old rule\'s fields, even when the stored list was empty', async () => {
    const f = await fixture();
    expect(f.group.filterFieldsUsed ?? []).toEqual([]);

    await changeRule(f, OS_RULE);
    expect(await fields(f.group.id)).toEqual(['hostname', 'osType']);
    expect((await row(f.group.id)).filterRevision).toBe(f.group.filterRevision + 1);
  });

  runDb('a complete evaluation of the current revision narrows the list to the current rule', async () => {
    const f = await fixture();
    await changeRule(f, OS_RULE);
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['osType']);
  });

  runDb('an evaluation with a failed organization keeps the union', async () => {
    const f = await fixture();
    await changeRule(f, OS_RULE);
    const evaluateOrg = evaluation.evaluatePartnerGroupForOrg;
    vi.spyOn(evaluation, 'evaluatePartnerGroupForOrg').mockImplementation(async (groupId, orgId, options) => (
      orgId === f.b.orgId
        ? { orgId, ok: false, status: 'failed', added: 0, removed: 0, matched: 0, filterMs: 0, error: 'evaluation failed' }
        : evaluateOrg(groupId, orgId, options)
    ));
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 1 });
    expect(await fields(f.group.id)).toEqual(['hostname', 'osType']);
  });

  runDb('a finalize for a superseded revision keeps the union', async () => {
    const f = await fixture();
    await changeRule(f, OS_RULE);
    const evaluateOrg = evaluation.evaluatePartnerGroupForOrg;
    let evaluated = 0;
    vi.spyOn(evaluation, 'evaluatePartnerGroupForOrg').mockImplementation(async (...args) => {
      const result = await evaluateOrg(...args);
      evaluated += 1;
      // A second rule change lands after the last organization, before finalize.
      if (evaluated === 2) await changeRule(f, NAME_RULE);
      return result;
    });
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'superseded' });
    expect(await fields(f.group.id)).toEqual(['displayName', 'hostname', 'osType']);

    vi.restoreAllMocks();
    expect(await evaluate(f.group.id)).toMatchObject({ status: 'finalized', failedOrgs: 0 });
    expect(await fields(f.group.id)).toEqual(['displayName']);
  });

  runDb('two rule changes in quick succession keep the fields of all three rules', async () => {
    const f = await fixture();
    await changeRule(f, OS_RULE);
    await changeRule(f, NAME_RULE);
    expect(await fields(f.group.id)).toEqual(['displayName', 'hostname', 'osType']);
  });

  runDb('a stored rule that cannot be read keeps the stored list and adds the new rule\'s fields', async () => {
    const f = await fixture();
    await withSystemDbAccessContext(() => db.update(deviceGroups)
      .set({ filterConditions: { not: 'a rule' }, filterFieldsUsed: ['software.installed'] })
      .where(eq(deviceGroups.id, f.group.id)));
    await changeRule(f, OS_RULE);
    expect(await fields(f.group.id)).toEqual(['osType', 'software.installed']);
  });
});
