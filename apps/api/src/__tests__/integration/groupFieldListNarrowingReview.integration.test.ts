/**
 * A write that rewrites an organization group's stored field list outside
 * that group's own save never moves the group out of review (#13824 C7),
 * against real Postgres as `breeze_app`.
 *
 * The judge reads a dynamic group's stored list together with its rule's
 * fields, so a stale list that still names a device-reported field keeps the
 * group reviewed. Two writers bring a stale list up to date: a queued
 * evaluation of the group (`ensureFilterFieldsUsed`) and a save of a group it
 * references (`lockSavedAndReferencingGroups`). Neither narrows a list in a
 * way that changes review state; only the group's own save does, through its
 * confirmation.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { processOrgGroupEvaluation } from '../../jobs/orgGroupEvaluationJobs';
import { updateOrgDeviceGroup, type OrgDeviceGroupRow } from '../../services/deviceGroupSave';
import { groupExecutionKinds, __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const osLinux = { field: 'osType', operator: 'equals', value: 'linux' };
const archAmd = { field: 'architecture', operator: 'equals', value: 'x86_64' };
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

beforeEach(() => __setReviewedGroupsExecuteForTest(true));
afterEach(() => {
  __setReviewedGroupsExecuteForTest(null);
  vi.restoreAllMocks();
});

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  await getTestDb().execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${org.id}::uuid, ${site.id}::uuid, ${`agent-${randomUUID()}`}, 'kiosk-1', 'linux', '22.04', 'x86_64', '0.0.0-test', 'online')
  `);
  const ctx: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: null };
  return { orgId: org.id, ctx };
}

/** A dynamic org group whose stored list names `stored`, whatever its rule uses. */
async function group(orgId: string, filter: unknown, stored: string[]): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, ${`g-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb, ${`{${stored.join(',')}}`}::text[])
    RETURNING id
  `);
  return row!.id;
}

async function row(id: string) {
  const [found] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return found!;
}
const fields = async (id: string) => [...((await row(id)).filterFieldsUsed ?? [])].sort();
const kind = async (id: string) => (await withSystemDbAccessContext(() => groupExecutionKinds([id]))).get(id.toLowerCase());

describe('a stale stored field list is never narrowed out of review outside the group\'s save', () => {
  it('a queued evaluation keeps a stale device-reported field, and the group stays reviewed', async () => {
    const f = await seed();
    const g = await group(f.orgId, all(osLinux), ['hostname', 'osType']);
    expect(await kind(g)).toBe('admissions');
    await processOrgGroupEvaluation({ groupId: g, reason: 'refresh' }, { enqueue: vi.fn().mockResolvedValue(undefined) });
    expect(await fields(g)).toEqual(['hostname', 'osType']);
    expect(await kind(g)).toBe('admissions');
  });

  it('a queued evaluation still brings a list up to date when review state does not change', async () => {
    const f = await seed();
    const g = await group(f.orgId, all(osLinux), ['architecture', 'osType']);
    await processOrgGroupEvaluation({ groupId: g, reason: 'refresh' }, { enqueue: vi.fn().mockResolvedValue(undefined) });
    expect(await fields(g)).toEqual(['osType']);
    expect(await kind(g)).toBe('members');
  });

  it('a save of a referenced group keeps a referencing group\'s stale device-reported field', async () => {
    const f = await seed();
    const saved = await group(f.orgId, all(osLinux), ['osType']);
    const referencing = await group(f.orgId, all(osLinux, { field: 'groupId', operator: 'in', value: [saved] }), ['groupId', 'hostname', 'osType']);
    expect(await kind(referencing)).toBe('admissions');
    const result = await withDbAccessContext(f.ctx, async () =>
      updateOrgDeviceGroup(await row(saved) as OrgDeviceGroupRow, { filterConditions: all(archAmd) } as never, { review: { interactive: false } }));
    expect(result.ok).toBe(true);
    expect(await fields(referencing)).toEqual(['groupId', 'hostname', 'osType']);
    expect(await kind(referencing)).toBe('admissions');
  });

  it('the group\'s own save narrows it, through the exit confirmation', async () => {
    const f = await seed();
    const g = await group(f.orgId, all(osLinux), ['hostname', 'osType']);
    const result = await withDbAccessContext(f.ctx, async () =>
      updateOrgDeviceGroup(await row(g) as OrgDeviceGroupRow, { filterConditions: all(archAmd) } as never, { review: { interactive: false } }));
    expect(result).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    expect(await fields(g)).toEqual(['hostname', 'osType']);
    const revision = (await row(g)).filterRevision;
    const confirmed = await withDbAccessContext(f.ctx, async () =>
      updateOrgDeviceGroup(await row(g) as OrgDeviceGroupRow, { filterConditions: all(archAmd) } as never, {
        review: { interactive: true, confirm: [{ groupId: g, direction: 'exit', revision }] },
      }));
    expect(confirmed.ok).toBe(true);
    expect(await fields(g)).toEqual(['architecture']);
    expect(await kind(g)).toBe('members');
  });
});
