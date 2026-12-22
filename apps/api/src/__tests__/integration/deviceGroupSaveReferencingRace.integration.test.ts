/**
 * A group save and a concurrent save that makes another group reference the
 * saved one (#13824 A3a, C7), against real Postgres as `breeze_app`.
 *
 * The save plans from one read of the organization's rules, then locks the
 * saved group and the groups that reference it. A group whose rule starts to
 * reference the saved group after that read is not in the plan, so the save
 * would neither re-evaluate it nor settle its review change. The save reads
 * the referencing groups again under its locks and, when they differ from the
 * plan's, answers 409 GROUP_SAVE_RETRY with nothing written. Sent again, the
 * save plans with the new group and settles its change.
 *
 * The interleaving is scripted, not timed: the other save runs to commit
 * inside this save's first row-lock call, before the lock is taken.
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
  const kiosk = await device(org.id, site.id, 'kiosk-1');
  await device(org.id, site.id, 'office-1');
  const ctx: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], userId: user.id };
  return { orgId: org.id, user, kiosk, ctx };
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

async function save(groupId: string, patch: Record<string, unknown>, confirm: Confirm = []) {
  return withDbAccessContext(f.ctx, async () => updateOrgDeviceGroup(await groupRow(groupId), patch as never, { review: person(confirm) }));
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
    INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${f.orgId}::uuid, ${`g-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, '{}'::text[])
    RETURNING id
  `);
  expect((await saveConfirmed(row!.id, { filterConditions: filter })).ok).toBe(true);
  return row!.id;
}

async function admissionCount(groupId: string): Promise<number> {
  const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM device_group_admissions WHERE group_id = ${groupId}::uuid`);
  return row!.n;
}

describe('a group that starts to reference the saved group during the save', () => {
  it('answers 409 GROUP_SAVE_RETRY with nothing written; sent again, it settles that group too', async () => {
    // The saved group is reviewed (a hostname rule); the other group is not yet.
    const saved = await orgGroup(all(hostKiosk));
    const other = await orgGroup(all(osLinux));
    const before = await groupRow(saved);

    // Between the save's plan and its row lock, the other group's save commits:
    // it now references the saved group, enters review with it, and admits a device.
    script.beforeLock = async () => {
      const referenced = await saveConfirmed(other, { filterConditions: memberOf(saved) });
      expect(referenced.ok).toBe(true);
      await getTestDb().execute(sql`
        INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
        VALUES (${other}::uuid, ${f.kiosk}::uuid, ${f.orgId}::uuid, 'admitted', 1)
      `);
    };

    // The save moves the saved group off hostname, so it leaves review, and so
    // would the other group, which the plan did not see.
    const exit = [{ groupId: saved, direction: 'exit' as const, revision: before.filterRevision }];
    const raced = await save(saved, { filterConditions: all(osLinux) }, exit);
    expect(script.beforeLock).toBeNull(); // the scripted save ran

    expect(raced).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_SAVE_RETRY' } } });
    const unchanged = await groupRow(saved);
    expect(unchanged.filterConditions).toEqual(before.filterConditions);
    expect(unchanged.filterRevision).toBe(before.filterRevision);
    expect(await admissionCount(other)).toBe(1);

    // Sent again with the same confirmation, the save now lists the other group's exit too.
    const again = await save(saved, { filterConditions: all(osLinux) }, exit);
    expect(again).toMatchObject({ ok: false, refusal: { status: 409, body: { code: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED' } } });
    const listed = listedChanges((again as { refusal: { body: Record<string, unknown> } }).refusal.body);
    expect(listed.map((c) => `${c.groupId}:${c.direction}`).sort()).toEqual([`${other}:exit`, `${saved}:exit`].sort());

    const confirmed = await save(saved, { filterConditions: all(osLinux) }, listed);
    expect(confirmed.ok).toBe(true);
    expect(await admissionCount(other)).toBe(0);
  }, 60_000);
});
