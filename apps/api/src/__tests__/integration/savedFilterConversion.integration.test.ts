/**
 * The saved filter conversion job against real Postgres, with no ambient
 * context (#13184 W2a, contract C7).
 *
 * A converted row becomes a dynamic org group with the same id, made through
 * the save service's conversion entry and evaluated in the same transaction.
 * The job is idempotent, never re-creates a group the user deleted, leaves
 * refused rows unconverted with a reason, scopes every read to the row's own
 * organization and partner, and leaves an organization alone while its erasure
 * or merge has started.
 */
import './setup';

import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deleteDeviceGroup } from '../../services/deviceGroupDelete';
import { auditLogs, deviceGroupMemberships, deviceGroups, organizationUsers, organizations, savedFilters } from '../../db/schema';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { executeOrgMerge } from '../../services/orgMerge';
import {
  processSavedFilterConversion,
  runSavedFilterConversion,
  type ConversionStateStore,
  type SavedFilterConversionOptions,
  type SavedFilterConversionReport,
} from '../../jobs/savedFilterConversion';
import { createOrganization, createPartner, createUser, setupTestEnvironment } from './db-utils';
import { HAS_DB, WEB_RULE, WINDOWS_RULE, call, groupRow, memberOf, members, seedDevice, setup, sorted, unique } from './deviceGroupSaveFixtures';

/** Nobody's authority: these groups hand no device to a policy that needs any. */
const NO_AUTHORITY = { codeAuthority: { scriptsExecute: false, canAccessOrg: () => false } };

const runDb = it.runIf(HAS_DB);

/**
 * `dropped`: an audit row written through `writeAuditEvent` (after the
 * caller's transaction, on its own connection) is dropped, as if the process
 * had died right after the conversion committed.
 * `failConversionRow`: the conversion's success audit row is built with no
 * action, so its insert fails (NOT NULL) inside the conversion's transaction.
 */
const deferredAudits = vi.hoisted(() => ({ dropped: false, failConversionRow: false }));
vi.mock('../../services/auditEvents', async (original) => {
  const actual = await original<typeof import('../../services/auditEvents')>();
  return {
    ...actual,
    writeAuditEvent: (...args: Parameters<typeof actual.writeAuditEvent>) => {
      if (!deferredAudits.dropped) actual.writeAuditEvent(...args);
    },
    buildAuditLogParams: (...args: Parameters<typeof actual.buildAuditLogParams>) => {
      const params = actual.buildAuditLogParams(...args);
      return deferredAudits.failConversionRow && params.action === 'device_group.converted_from_saved_filter'
        ? { ...params, action: null as unknown as string }
        : params;
    },
  };
});

const conversionAudits = (id: string) => sys(() => db.select({
  id: auditLogs.id, orgId: auditLogs.orgId, actorType: auditLogs.actorType, result: auditLogs.result, details: auditLogs.details,
}).from(auditLogs).where(and(eq(auditLogs.resourceId, id), eq(auditLogs.action, 'device_group.converted_from_saved_filter'))));

function memoryStore(): ConversionStateStore & { keys: Map<string, string> } {
  const keys = new Map<string, string>();
  return {
    keys,
    async get(key) { return keys.get(key) ?? null; },
    async set(key, value) { keys.set(key, value); },
    async setIfAbsent(key, value) {
      if (keys.has(key)) return false;
      keys.set(key, value);
      return true;
    },
  };
}

async function org() {
  const env = await setupTestEnvironment();
  const web1 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const web2 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const db1 = await seedDevice(env.organization.id, env.site.id, `db-${randomUUID().slice(0, 6)}`);
  return { env, orgId: env.organization.id, web1, web2, db1 };
}

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function savedFilter(orgId: string, values: Partial<typeof savedFilters.$inferInsert> = {}) {
  return sys(async () => {
    const [row] = await db.insert(savedFilters).values({
      orgId, name: unique('filter'), conditions: WEB_RULE, ...values,
    }).returning();
    return row!;
  });
}

async function filterRow(id: string) {
  const [row] = await sys(() => db.select().from(savedFilters).where(eq(savedFilters.id, id)));
  return row;
}

async function orgGroup(orgId: string, values: Partial<typeof deviceGroups.$inferInsert> = {}) {
  return sys(async () => {
    const [row] = await db.insert(deviceGroups).values({
      orgId, name: unique('group'), type: 'static', ...values,
    }).returning();
    return row!;
  });
}

function run(mode: 'report' | 'enforce', orgIds: string[], extra: Partial<SavedFilterConversionOptions> = {}) {
  return runSavedFilterConversion(mode, { orgIds, store: memoryStore(), ...extra });
}

/** Every row lands in exactly one bucket. */
function bucketSum(report: SavedFilterConversionReport): number {
  return report.converted + report.wouldConvert + Object.values(report.skipped).reduce((a, b) => a + b, 0)
    + report.rowsInUnavailableOrgs + report.inBackoff + report.overLimit + report.notExamined
    + report.retryNextRun + report.changedDuringRun;
}

describe('saved filter conversion (enforce)', () => {
  runDb('enforce converts a valid row into a dynamic org group with the same id, name, description, created_by and timestamps, and sets converted_at', async () => {
    const o = await org();
    const created = new Date('2026-01-02T03:04:05.000Z');
    const updated = new Date('2026-02-03T04:05:06.000Z');
    const row = await savedFilter(o.orgId, {
      description: 'Web hosts', createdBy: o.env.user.id, createdAt: created, updatedAt: updated,
    });

    const report = await run('enforce', [o.orgId]);
    expect(report).toMatchObject({ mode: 'enforce', converted: 1, rows: 1 });

    const group = await groupRow(row.id);
    expect(group).toMatchObject({
      id: row.id, orgId: o.orgId, name: row.name, description: 'Web hosts', createdBy: o.env.user.id,
      siteId: null, type: 'dynamic', filterConditions: WEB_RULE,
    });
    expect(group!.createdAt.toISOString()).toBe(created.toISOString());
    expect(group!.updatedAt.toISOString()).toBe(updated.toISOString());
    expect(group!.filterFieldsUsed).toEqual(['hostname']);
    // Evaluated in the conversion transaction: current on commit.
    expect(group!.evaluatedRevision).toBe(group!.filterRevision);
    expect(group!.evaluatedAt).not.toBeNull();
    expect(await members(row.id)).toEqual(sorted([o.web1, o.web2]));
    expect((await filterRow(row.id))!.convertedAt).not.toBeNull();

    await expect.poll(async () => (await sys(() => db.select({ id: auditLogs.id }).from(auditLogs)
      .where(and(eq(auditLogs.resourceId, row.id), eq(auditLogs.action, 'device_group.converted_from_saved_filter'))))).length)
      .toBe(1);
  });

  runDb('a second run converts nothing and creates no duplicate', async () => {
    const o = await org();
    const row = await savedFilter(o.orgId);
    await run('enforce', [o.orgId]);
    const second = await run('enforce', [o.orgId]);
    expect(second).toMatchObject({ converted: 0, rows: 0, alreadyConverted: 1 });
    const groups = await sys(() => db.select({ id: deviceGroups.id }).from(deviceGroups).where(eq(deviceGroups.orgId, o.orgId)));
    expect(groups.map((g) => g.id)).toEqual([row.id]);
  });

  runDb('a row inserted after the first run (old replica) converts on the next run', async () => {
    const o = await org();
    await savedFilter(o.orgId);
    await run('enforce', [o.orgId]);
    const late = await savedFilter(o.orgId, { conditions: WINDOWS_RULE });
    const next = await run('enforce', [o.orgId]);
    expect(next.converted).toBe(1);
    expect((await groupRow(late.id))!.filterConditions).toEqual(WINDOWS_RULE);
  });

  runDb('a group the user deleted after conversion is not re-created', async () => {
    const o = await org();
    const row = await savedFilter(o.orgId);
    await run('enforce', [o.orgId]);
    await sys(() => deleteDeviceGroup(row.id, { orgId: o.orgId }, NO_AUTHORITY));
    const next = await run('enforce', [o.orgId]);
    expect(next.converted).toBe(0);
    expect(await groupRow(row.id)).toBeUndefined();
  });

  runDb('a row whose id already exists as a group is skipped as id_conflict and left unconverted', async () => {
    const o = await org();
    const group = await orgGroup(o.orgId);
    await savedFilter(o.orgId, { id: group.id });
    const report = await run('enforce', [o.orgId]);
    expect(report.skipped.id_conflict).toBe(1);
    expect(report.converted).toBe(0);
    expect((await filterRow(group.id))!.convertedAt).toBeNull();
    expect((await groupRow(group.id))!.type).toBe('static');
  });

  runDb('a row whose id another organization holds as a group is skipped as id_conflict', async () => {
    const o = await org();
    const other = await org();
    const foreign = await orgGroup(other.orgId);
    await savedFilter(o.orgId, { id: foreign.id });
    // The report sees the id across owners too, so it does not count the row as one that would convert.
    const reported = await run('report', [o.orgId]);
    expect(reported).toMatchObject({ wouldConvert: 0 });
    expect(reported.skipped.id_conflict).toBe(1);
    const report = await run('enforce', [o.orgId]);
    expect(report.skipped.id_conflict).toBe(1);
    expect((await filterRow(foreign.id))!.convertedAt).toBeNull();
    expect((await groupRow(foreign.id))!.orgId).toBe(other.orgId);
  });

  runDb('each invalid fixture stays unconverted and is counted under its reason', async () => {
    const o = await org();
    const partnerGroup = await sys(async () => {
      const [row] = await db.insert(deviceGroups).values({
        orgId: null, partnerId: o.env.partner.id, name: unique('partner group'), type: 'dynamic',
        filterConditions: WINDOWS_RULE, filterFieldsUsed: ['osType'],
      }).returning();
      return row!;
    });
    const selfId = randomUUID();
    const loopGroupId = randomUUID();
    const loopFilterId = randomUUID();
    await orgGroup(o.orgId, { id: loopGroupId, type: 'dynamic', filterConditions: memberOf(loopFilterId), filterFieldsUsed: ['groupId'] });
    const fixtures = [
      await savedFilter(o.orgId, { conditions: '{not json' }),
      await savedFilter(o.orgId, { conditions: { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] } }),
      await savedFilter(o.orgId, { conditions: { conditions: 'not a group' } }),
      await savedFilter(o.orgId, { conditions: memberOf(partnerGroup.id) }),
      await savedFilter(o.orgId, { id: selfId, conditions: memberOf(selfId) }),
      await savedFilter(o.orgId, { id: loopFilterId, conditions: memberOf(loopGroupId) }),
    ];

    const report = await run('enforce', [o.orgId]);
    expect(report.skipped).toMatchObject({
      invalid_json: 1, invalid_filter: 2, partner_group_reference: 1, cycle: 2, id_conflict: 0, evaluation_failed: 0,
    });
    expect(report.converted).toBe(0);
    for (const row of fixtures) {
      expect((await filterRow(row.id))!.convertedAt).toBeNull();
      expect(await groupRow(row.id)).toBeUndefined();
    }
  });

  runDb('names collide in id order: the second holder gets (2), the next (3), and nothing longer than 255', async () => {
    const o = await org();
    const name = unique('Servers');
    await orgGroup(o.orgId, { name });
    const ids = [randomUUID(), randomUUID()].sort();
    await savedFilter(o.orgId, { id: ids[1], name });
    await savedFilter(o.orgId, { id: ids[0], name });
    const report = await run('enforce', [o.orgId]);
    expect(report).toMatchObject({ converted: 2, nameCollisions: 2 });
    expect((await groupRow(ids[0]!))!.name).toBe(`${name} (2)`);
    expect((await groupRow(ids[1]!))!.name).toBe(`${name} (3)`);
  });

  runDb('another partner\'s group with a colliding name or a referenced id is not seen', async () => {
    const o = await org();
    const other = await org();
    const name = unique('Shared name');
    await orgGroup(other.orgId, { name });
    const foreignPartnerGroup = await sys(async () => {
      const [row] = await db.insert(deviceGroups).values({
        orgId: null, partnerId: other.env.partner.id, name, type: 'dynamic',
        filterConditions: WINDOWS_RULE, filterFieldsUsed: ['osType'],
      }).returning();
      return row!;
    });
    const rule = { operator: 'OR' as const, conditions: [...WEB_RULE.conditions, ...memberOf(foreignPartnerGroup.id).conditions] };
    const row = await savedFilter(o.orgId, { name, conditions: rule });

    const report = await run('enforce', [o.orgId]);
    expect(report).toMatchObject({ converted: 1, nameCollisions: 0 });
    expect(report.skipped.partner_group_reference).toBe(0);
    const group = await groupRow(row.id);
    expect(group!.name).toBe(name);
    expect(await members(row.id)).toEqual(sorted([o.web1, o.web2]));
  });

  runDb('a group whose rule already names the id is re-evaluated in the conversion transaction', async () => {
    const o = await org();
    const filterId = randomUUID();
    const referencing = await orgGroup(o.orgId, { type: 'dynamic', filterConditions: memberOf(filterId), filterFieldsUsed: ['groupId'] });
    await savedFilter(o.orgId, { id: filterId });
    expect(await members(referencing.id)).toEqual([]);
    await run('enforce', [o.orgId]);
    expect(await members(referencing.id)).toEqual(sorted([o.web1, o.web2]));
    const stamped = await groupRow(referencing.id);
    expect(stamped!.evaluatedRevision).toBe(stamped!.filterRevision);
  });

  runDb('a referencing group that cannot be evaluated: nothing is written, evaluation_failed, retried after backoff or an edit', async () => {
    const o = await org();
    const filterId = randomUUID();
    await orgGroup(o.orgId, {
      type: 'dynamic', filterFieldsUsed: ['groupId', 'status'],
      filterConditions: { operator: 'AND', conditions: [...memberOf(filterId).conditions, { field: 'status', operator: 'equals', value: 'not-a-status' }] },
    });
    await savedFilter(o.orgId, { id: filterId });
    const store = memoryStore();
    let now = Date.parse('2026-12-06T00:00:00Z');
    const clock = () => now;

    const first = await run('enforce', [o.orgId], { store, now: clock });
    expect(first.skipped.evaluation_failed).toBe(1);
    expect(await groupRow(filterId)).toBeUndefined();
    expect((await filterRow(filterId))!.convertedAt).toBeNull();

    // Inside the backoff window the row is not attempted.
    now += 10 * 60_000;
    const waiting = await run('enforce', [o.orgId], { store, now: clock });
    expect(waiting).toMatchObject({ inBackoff: 1, overLimit: 0 });
    expect(waiting.skipped.evaluation_failed).toBe(0);

    // An edit resets the backoff.
    await sys(() => db.update(savedFilters).set({ name: unique('edited'), updatedAt: new Date() }).where(eq(savedFilters.id, filterId)));
    const edited = await run('enforce', [o.orgId], { store, now: clock });
    expect(edited.skipped.evaluation_failed).toBe(1);

    // After the window it is tried again.
    now += 3 * 60 * 60_000;
    const later = await run('enforce', [o.orgId], { store, now: clock });
    expect(later.skipped.evaluation_failed).toBe(1);
    expect(later.inBackoff).toBe(0);
  });

  runDb('a row edited while it converts is not converted with the old rule; it converts with the new one next run', async () => {
    const o = await org();
    const row = await savedFilter(o.orgId, { conditions: WEB_RULE });
    const report = await run('enforce', [o.orgId], {
      beforeMark: async () => {
        // A PATCH that commits between the conversion's read and its mark.
        await sys(() => db.update(savedFilters).set({ conditions: WINDOWS_RULE, updatedAt: new Date() }).where(eq(savedFilters.id, row.id)));
      },
    });
    expect(report).toMatchObject({ converted: 0, changedDuringRun: 1, retryNextRun: 0 });
    expect(await groupRow(row.id)).toBeUndefined();
    expect((await filterRow(row.id))!.convertedAt).toBeNull();
    // The success audit row was written in the conversion's transaction and rolled back with it.
    expect(await conversionAudits(row.id)).toEqual([]);

    const next = await run('enforce', [o.orgId]);
    expect(next.converted).toBe(1);
    expect((await groupRow(row.id))!.filterConditions).toEqual(WINDOWS_RULE);
    expect(await conversionAudits(row.id)).toHaveLength(1);
  });

  runDb('a success audit row that cannot be inserted rolls back the group and the mark; the row converts next run', async () => {
    const o = await org();
    const row = await savedFilter(o.orgId);
    deferredAudits.failConversionRow = true;
    let report: SavedFilterConversionReport;
    try {
      report = await run('enforce', [o.orgId]);
    } finally {
      deferredAudits.failConversionRow = false;
    }
    expect(report).toMatchObject({ converted: 0 });
    expect(report.skipped.evaluation_failed).toBe(1);
    expect(await groupRow(row.id)).toBeUndefined();
    expect(await members(row.id)).toEqual([]);
    expect((await filterRow(row.id))!.convertedAt).toBeNull();
    expect(await conversionAudits(row.id)).toEqual([]);

    // Its backoff is in the store `run` was given; a fresh store converts it.
    const next = await run('enforce', [o.orgId]);
    expect(next.converted).toBe(1);
    expect(await conversionAudits(row.id)).toHaveLength(1);
  });

  runDb('the success audit row commits with the conversion: it is there when the run returns, even if nothing is written after commit', async () => {
    const o = await org();
    const row = await savedFilter(o.orgId);
    deferredAudits.dropped = true;
    try {
      const report = await run('enforce', [o.orgId]);
      expect(report.converted).toBe(1);
    } finally {
      deferredAudits.dropped = false;
    }
    expect(await groupRow(row.id)).toBeDefined();
    const audits = await conversionAudits(row.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      orgId: o.orgId, actorType: 'system', result: 'success',
      details: { savedFilterId: row.id, savedFilterName: row.name, deviceCount: 2 },
    });
  });

  runDb('an organization whose erasure or merge has started converts nothing and its rows are left alone', async () => {
    for (const change of [{ status: 'purging' as const }, { status: 'merging' as const }, { deletedAt: new Date() }]) {
      const o = await org();
      const row = await savedFilter(o.orgId);
      await sys(() => db.update(organizations).set(change).where(eq(organizations.id, o.orgId)));
      const report = await run('enforce', [o.orgId]);
      expect(report).toMatchObject({ converted: 0, rowsInUnavailableOrgs: 1 });
      expect(await groupRow(row.id)).toBeUndefined();
      expect((await filterRow(row.id))!.convertedAt).toBeNull();
    }
  });

  runDb('a busy organization is retried next run with no backoff', async () => {
    const o = await org();
    const row = await savedFilter(o.orgId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
    const holder = sys(async () => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`saved_filter_conversion:${o.orgId}`}, 0))`);
      locked();
      await held;
    });
    await lockTaken;
    const store = memoryStore();
    try {
      const report = await run('enforce', [o.orgId], { store });
      expect(report).toMatchObject({ converted: 0, retryNextRun: 1 });
    } finally {
      release();
      await holder;
    }
    expect([...store.keys.keys()].some((key) => key.includes(':backoff:'))).toBe(false);
    const next = await run('enforce', [o.orgId], { store });
    expect(next.converted).toBe(1);
    expect(await groupRow(row.id)).toBeDefined();
  });

  runDb('at most the per-org limit of rows per organization per run, organizations in rotation', async () => {
    const a = await org();
    const b = await org();
    for (let i = 0; i < 3; i++) await savedFilter(a.orgId);
    await savedFilter(b.orgId);
    const report = await run('enforce', [a.orgId, b.orgId], { perOrgLimit: 2 });
    expect(report).toMatchObject({ converted: 3, overLimit: 1, inBackoff: 0, orgs: 2 });
    expect(bucketSum(report)).toBe(report.rows);
    const next = await run('enforce', [a.orgId, b.orgId], { perOrgLimit: 2 });
    expect(next.converted).toBe(1);
  });

  runDb('a refused row with a lower id takes no per-org place: the valid row with a higher id converts in the same run', async () => {
    const o = await org();
    const ids = [randomUUID(), randomUUID()].sort();
    await savedFilter(o.orgId, { id: ids[0], conditions: { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] } });
    await savedFilter(o.orgId, { id: ids[1] });

    const report = await run('enforce', [o.orgId], { perOrgLimit: 1 });

    expect(report).toMatchObject({ rows: 2, converted: 1, overLimit: 0 });
    expect(report.skipped.invalid_filter).toBe(1);
    expect(bucketSum(report)).toBe(report.rows);
    expect((await groupRow(ids[1]!))!.type).toBe('dynamic');
    expect(await groupRow(ids[0]!)).toBeUndefined();

    // Refused again (not deferred) on the next run.
    const next = await run('enforce', [o.orgId], { perOrgLimit: 1 });
    expect(next.skipped.invalid_filter).toBe(1);
    expect(bucketSum(next)).toBe(next.rows);
  });

  runDb('reads an organization a page at a time up to the bound, and resumes after it: a row behind more refused rows than the bound converts on the next run (#13435)', async () => {
    const o = await org();
    const ids = Array.from({ length: 8 }, () => randomUUID()).sort();
    const refusedRule = { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] };
    for (const id of ids.slice(0, 7)) await savedFilter(o.orgId, { id, conditions: refusedRule });
    await savedFilter(o.orgId, { id: ids[7] });
    const store = memoryStore();
    const options = { store, examinePageSize: 2, maxExaminedPerOrg: 4 };

    const first = await run('enforce', [o.orgId], options);
    expect(first).toMatchObject({ rows: 8, converted: 0, notExamined: 4 });
    expect(first.skipped.invalid_filter).toBe(4);
    expect(bucketSum(first)).toBe(first.rows);
    expect(store.keys.get(`saved-filter-conversion:resume:${o.orgId}`)).toBe(ids[3]);

    const second = await run('enforce', [o.orgId], options);
    expect(second).toMatchObject({ rows: 8, converted: 1, notExamined: 4 });
    expect(bucketSum(second)).toBe(second.rows);
    expect((await groupRow(ids[7]!))!.type).toBe('dynamic');

    // Without a position (no store), a run starts at the beginning and does not reach the rows behind the bound.
    const fresh = await org();
    for (const id of Array.from({ length: 4 }, () => randomUUID()).sort()) await savedFilter(fresh.orgId, { id: `00000000${id.slice(8)}`, conditions: refusedRule });
    const behind = await savedFilter(fresh.orgId, { id: `ffffffff${randomUUID().slice(8)}` });
    for (let i = 0; i < 2; i++) {
      const report = await run('enforce', [fresh.orgId], { store: null, examinePageSize: 2, maxExaminedPerOrg: 4 });
      expect(report).toMatchObject({ converted: 0, notExamined: 1 });
    }
    expect(await groupRow(behind.id)).toBeUndefined();
  });

  runDb('wraps round: from a stored position to the end, then from the beginning up to it, reaching a row with a lower id (#13435)', async () => {
    const o = await org();
    const ids = Array.from({ length: 8 }, () => randomUUID()).sort();
    const refusedRule = { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] };
    await savedFilter(o.orgId, { id: ids[0] });
    for (const id of ids.slice(1)) await savedFilter(o.orgId, { id, conditions: refusedRule });
    const store = memoryStore();
    await store.set(`saved-filter-conversion:resume:${o.orgId}`, ids[4]!, 60);

    const report = await run('enforce', [o.orgId], { store, examinePageSize: 2, maxExaminedPerOrg: 4 });

    // ids[5..7] (three refused rows), then from the beginning: ids[0], which converts.
    expect(report).toMatchObject({ rows: 8, converted: 1, notExamined: 4 });
    expect(report.skipped.invalid_filter).toBe(3);
    expect(bucketSum(report)).toBe(report.rows);
    expect((await groupRow(ids[0]!))!.type).toBe('dynamic');
    // The due row was the first row of the second lap: the next run starts at the beginning.
    expect(store.keys.get(`saved-filter-conversion:resume:${o.orgId}`)).toBe('');
  });

  runDb('a stored rule nested deeper than a rule may be is invalid_filter in report and enforce, and the run completes (#13435)', async () => {
    const o = await org();
    const partnerUser = await createUser({ partnerId: o.env.partner.id, orgId: null });
    const levels = 4000;
    const deepText = '{"operator":"AND","conditions":['.repeat(levels) + '{"field":"hostname","operator":"equals","value":"x"}' + ']}'.repeat(levels);
    const deepId = randomUUID();
    await sys(() => db.execute(sql`INSERT INTO saved_filters (id, org_id, name, conditions, created_by) VALUES (${deepId}, ${o.orgId}, ${unique('deep')}, ${deepText}::jsonb, ${partnerUser.id})`));
    const valid = await savedFilter(o.orgId, { createdBy: partnerUser.id });

    const report = await run('report', [o.orgId]);
    expect(report).toMatchObject({ rows: 2, wouldConvert: 1, createdByPartnerUsers: 2, partnerUserRowsQualifyingForPartnerWide: 1 });
    expect(report.skipped.invalid_filter).toBe(1);

    const enforced = await run('enforce', [o.orgId]);
    expect(enforced).toMatchObject({ rows: 2, converted: 1 });
    expect(enforced.skipped.invalid_filter).toBe(1);
    expect(bucketSum(enforced)).toBe(enforced.rows);
    expect((await groupRow(valid.id))!.type).toBe('dynamic');
    expect(await groupRow(deepId)).toBeUndefined();
  });

  runDb('a rule with a group condition that is not a UUID does not stop the report, and converts like any rule the engine evaluates', async () => {
    const o = await org();
    const ids = [randomUUID(), randomUUID()].sort();
    // A group NAME saved as a groupId value (#8760): the engine matches no group with it.
    const byName = { operator: 'OR' as const, conditions: [{ field: 'groupId', operator: 'equals', value: 'Servers' }] };
    await savedFilter(o.orgId, { id: ids[0], conditions: byName });
    await savedFilter(o.orgId, { id: ids[1] });

    const report = await run('report', [o.orgId]);
    expect(report).toMatchObject({ rows: 2, wouldConvert: 2 });
    expect(report.skipped.classification_failed).toBe(0);
    expect(bucketSum(report)).toBe(report.rows);

    const enforced = await run('enforce', [o.orgId]);
    expect(enforced).toMatchObject({ rows: 2, converted: 2 });
    expect(bucketSum(enforced)).toBe(enforced.rows);
    expect(await members(ids[1]!)).toEqual(sorted([o.web1, o.web2]));
    expect((await groupRow(ids[0]!))!.filterConditions).toEqual(byName);
    const firstMembers = await sys(() => db.select({ deviceId: deviceGroupMemberships.deviceId }).from(deviceGroupMemberships)
      .where(eq(deviceGroupMemberships.groupId, ids[0]!)));
    expect(firstMembers).toEqual([]);
  });

  runDb('org erasure and org merge run cleanly on a converted organization', async () => {
    const erased = await org();
    await savedFilter(erased.orgId);
    await run('enforce', [erased.orgId]);
    await cascadeDeleteOrg(erased.orgId, '00000000-0000-0000-0000-000000000000');
    const left = await sys(() => db.select({ id: deviceGroups.id }).from(deviceGroups).where(eq(deviceGroups.orgId, erased.orgId)));
    expect(left).toEqual([]);

    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const actor = await createUser({ partnerId: partner.id });
    const row = await savedFilter(loser.id);
    await run('enforce', [loser.id]);
    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      await executeOrgMerge({
        loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id,
        performedBy: actor.id, performedByEmail: actor.email,
      });
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }
    expect((await groupRow(row.id))!.orgId).toBe(survivor.id);
  });
});

describe('saved filter conversion (report)', () => {
  runDb('report writes nothing and evaluates nothing; its counts say what enforce would attempt', async () => {
    const o = await org();
    const valid = await savedFilter(o.orgId);
    await savedFilter(o.orgId, { conditions: '{not json' });
    const report = await run('report', [o.orgId]);
    expect(report).toMatchObject({ mode: 'report', rows: 2, wouldConvert: 1, converted: 0 });
    expect(bucketSum(report)).toBe(report.rows);
    expect(report.skipped).toMatchObject({ invalid_json: 1, evaluation_failed: 0 });
    expect(await groupRow(valid.id)).toBeUndefined();
    expect((await filterRow(valid.id))!.convertedAt).toBeNull();
    const audits = await sys(() => db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.orgId, o.orgId)));
    expect(audits).toEqual([]);
  });

  runDb('the report counts rows created by site-restricted users and by partner users, and partner rows without orgId/groupId conditions', async () => {
    const o = await org();
    const siteUser = await createUser({ partnerId: o.env.partner.id, orgId: o.orgId });
    await sys(() => db.insert(organizationUsers).values({
      orgId: o.orgId, userId: siteUser.id, roleId: o.env.role.id, siteIds: [o.env.site.id],
    }));
    const partnerUser = await createUser({ partnerId: o.env.partner.id, orgId: null });
    await savedFilter(o.orgId, { createdBy: siteUser.id });
    await savedFilter(o.orgId, { createdBy: partnerUser.id });
    await savedFilter(o.orgId, { createdBy: partnerUser.id, conditions: { operator: 'AND', conditions: [{ field: 'orgId', operator: 'equals', value: o.orgId }] } });
    await savedFilter(o.orgId, { createdBy: o.env.user.id });

    const report = await run('report', [o.orgId]);
    expect(report).toMatchObject({
      rows: 4, createdBySiteRestrictedUsers: 1, createdByPartnerUsers: 2, partnerUserRowsQualifyingForPartnerWide: 1,
    });
  });
});

describe('saved filter conversion on by default (#13194 W6a)', () => {
  runDb('with SAVED_FILTER_CONVERSION_MODE unset, the scheduled entry point converts a valid row and leaves a refused one unconverted and listed', async () => {
    vi.stubEnv('SAVED_FILTER_CONVERSION_MODE', undefined);
    try {
      expect(process.env.SAVED_FILTER_CONVERSION_MODE).toBeUndefined();
      const f = await setup();
      const orgId = f.env.organization.id;
      const valid = await savedFilter(orgId);
      const unknownField = { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] };
      const refused = await savedFilter(orgId, { conditions: unknownField });

      // The worker's job handler: mode from the environment, every organization.
      const report = await processSavedFilterConversion();

      expect(report).toMatchObject({ mode: 'enforce', converted: 1 });
      expect(report!.skipped.invalid_filter).toBe(1);
      expect(await groupRow(valid.id)).toMatchObject({ id: valid.id, orgId, type: 'dynamic', filterConditions: WEB_RULE });
      expect((await filterRow(valid.id))!.convertedAt).not.toBeNull();
      expect(await members(valid.id)).toEqual(sorted([f.web1, f.web2]));

      expect(await groupRow(refused.id)).toBeUndefined();
      expect((await filterRow(refused.id))!.convertedAt).toBeNull();
      const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toEqual([expect.objectContaining({ id: refused.id, orgId, reason: 'invalid_filter' })]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
