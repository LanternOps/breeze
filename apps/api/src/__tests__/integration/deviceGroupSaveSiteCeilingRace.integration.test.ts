/**
 * A site-restricted group save and a concurrent move of a referencing group to
 * another site (#13824 A3a, C7), against real Postgres as `breeze_app`.
 *
 * A save settles a review change only on referencing groups inside the
 * caller's sites. It plans from a read of the organization's rules before it
 * takes its row locks; a referencing group moved to another site in between
 * must be judged by the site it has under the lock, so the save is refused
 * with 403 GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS and the moved group keeps its
 * admissions.
 *
 * The interleaving is scripted, not timed: the move commits inside this save's
 * first row-lock call, before the lock is taken.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceGroups } from '../../db/schema';
import { requestLikeFromSnapshot } from '../../services/auditEvents';
import { updateOrgDeviceGroup, type OrgDeviceGroupRow } from '../../services/deviceGroupSave';
import type { ReviewChangeOptions } from '../../services/deviceGroupReviewChange';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

/** Runs `beforeLock` once, inside the next save's first row-lock call, before the lock is taken. */
const script = vi.hoisted(() => ({ beforeLock: null as null | (() => Promise<void>) }));

vi.mock('../../services/deviceGroupRowLocks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceGroupRowLocks')>();
  return {
    ...actual,
    lockGroupRows: async (...args: Parameters<typeof actual.lockGroupRows>) => {
      const hook = script.beforeLock;
      script.beforeLock = null;
      if (hook) await runOutsideDbContext(hook);
      return actual.lockGroupRows(...args);
    },
  };
});

const all = (...conditions: unknown[]) => ({ operator: 'AND' as const, conditions }) as unknown as FilterConditionGroup;
const osLinux = { field: 'osType', operator: 'equals', value: 'linux' };
const hostKiosk = { field: 'hostname', operator: 'contains', value: 'kiosk' };
const memberOf = (groupId: string) => all({ field: 'groupId', operator: 'in', value: [groupId] });

async function device(orgId: string, siteId: string, hostname: string): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${`agent-${randomUUID()}`}, ${hostname}, 'linux', '22.04', 'x86_64', '0.0.0-test', 'online')
    RETURNING id
  `);
  return row!.id;
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = (await createSite({ orgId: org.id }))!;
  const user = await createUser({ partnerId: partner.id, orgId: org.id, name: 'Saver' });
  const otherSite = (await createSite({ orgId: org.id }))!;
  const kiosk = await device(org.id, site.id, 'kiosk-1');
  await device(org.id, site.id, 'office-1');
  const ctx: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: user.id };
  return { orgId: org.id, siteId: site.id, otherSiteId: otherSite.id, user, kiosk, ctx };
}

let f: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  script.beforeLock = null;
  f = await seed();
});

type Confirm = NonNullable<ReviewChangeOptions['confirm']>;
const person = (confirm: Confirm = []): ReviewChangeOptions => ({
  confirm, interactive: true, actor: { userId: f.user.id, email: f.user.email, request: requestLikeFromSnapshot({}), requestId: 'req-race-1' },
});

async function groupRow(id: string): Promise<OrgDeviceGroupRow> {
  const [row] = await withSystemDbAccessContext(() => db.select().from(deviceGroups).where(eq(deviceGroups.id, id)));
  return row as OrgDeviceGroupRow;
}

/** A save by a caller who may write only groups in the fixture's first site. */
async function save(groupId: string, patch: Record<string, unknown>, confirm: Confirm = []) {
  return withDbAccessContext(f.ctx, async () => updateOrgDeviceGroup(await groupRow(groupId), patch as never, {
    review: person(confirm),
    groupVisible: (group) => group.siteId === f.siteId,
  }));
}

/** A save that confirms whatever review change its first answer lists. */
async function saveConfirmed(groupId: string, patch: Record<string, unknown>) {
  const first = await save(groupId, patch);
  if (first.ok || first.refusal.body.code !== 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED') return first;
  return save(groupId, patch, listedChanges(first.refusal.body));
}

function listedChanges(body: Record<string, unknown>): Confirm {
  return (body.changes as Array<{ groupId: string; direction: 'enter' | 'exit'; revision: number }>)
    .map(({ groupId, direction, revision }) => ({ groupId, direction, revision }));
}

async function orgGroup(filter: FilterConditionGroup): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${f.orgId}::uuid, ${f.siteId}::uuid, ${`g-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, '{}'::text[])
    RETURNING id
  `);
  expect((await saveConfirmed(row!.id, { filterConditions: filter })).ok).toBe(true);
  return row!.id;
}

async function admissionCount(groupId: string): Promise<number> {
  const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE group_id = ${groupId}::uuid`);
  return row!.n;
}

describe('a referencing group moved to another site during the save', () => {
  it('is judged by its site under the lock: 403 GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS, its admissions kept', async () => {
    const inner = await orgGroup(all(hostKiosk));
    const outer = await orgGroup(memberOf(inner));
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${outer}::uuid, ${f.kiosk}::uuid, ${f.orgId}::uuid, 'admitted', 1)
    `);
    const innerBefore = await groupRow(inner);
    const confirm: Confirm = [
      { groupId: inner, direction: 'exit', revision: innerBefore.filterRevision },
      { groupId: outer, direction: 'exit', revision: (await groupRow(outer)).filterRevision },
    ];

    // Between the save's plan and its row lock, the outer group moves to a site the caller cannot write.
    script.beforeLock = async () => {
      await getTestDb().execute(sql`UPDATE device_groups SET site_id = ${f.otherSiteId}::uuid WHERE id = ${outer}::uuid`);
    };
    const raced = await save(inner, { filterConditions: all(osLinux) }, confirm);
    expect(script.beforeLock).toBeNull(); // the scripted move ran

    expect(raced).toMatchObject({ ok: false, refusal: { status: 403, body: { code: 'GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS' } } });
    expect(JSON.stringify(raced)).not.toContain(outer);
    expect(await admissionCount(outer)).toBe(1);
    const unchanged = await groupRow(inner);
    expect(unchanged.filterConditions).toEqual(innerBefore.filterConditions);
    expect(unchanged.filterRevision).toBe(innerBefore.filterRevision);
  }, 60_000);

  it('a referencing group that stays in the caller\'s site is settled as before', async () => {
    const inner = await orgGroup(all(hostKiosk));
    const outer = await orgGroup(memberOf(inner));
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
      VALUES (${outer}::uuid, ${f.kiosk}::uuid, ${f.orgId}::uuid, 'admitted', 1)
    `);
    const result = await saveConfirmed(inner, { filterConditions: all(osLinux) });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(await admissionCount(outer)).toBe(0);
  }, 60_000);
});
