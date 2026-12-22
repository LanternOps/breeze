/**
 * A save of a device group racing a queued evaluation of the same group,
 * against real Postgres as `breeze_app` (#13184 W1a).
 *
 * Both take the group's row lock first (FOR NO KEY UPDATE: the save through
 * its UPDATE or `lockGroupRows`, the queued evaluation through
 * `lockGroupRows`), then the organization's membership export lock, then
 * membership rows, and the evaluation stamps the row it already holds. So
 * whichever holds the row first finishes and the other waits for it; neither
 * takes the row after the export lock the other holds.
 *
 * Both schedules are scripted: the first party is held at the export lock
 * (holding the row) until the second is seen waiting on a lock in Postgres.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import { devices } from '../../db/schema';
import { processOrgGroupEvaluation, shutdownOrgGroupEvaluationJobs } from '../../jobs/orgGroupEvaluationJobs';
import { closeRedis } from '../../services/redis';
import {
  HAS_DB, WEB_RULE, WINDOWS_RULE, call, groupRow, members, setup, sorted, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

afterAll(async () => {
  await shutdownOrgGroupEvaluationJobs();
  await closeRedis();
});

/** Holds the first caller of the export lock (after it has the lock) until released. */
const script = vi.hoisted(() => ({
  armed: false,
  holds: () => {},
  release: () => {},
}));

vi.mock('../../services/deviceGroupOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceGroupOwnership')>();
  return {
    ...actual,
    acquireMembershipExportOrgLock: async (...args: Parameters<typeof actual.acquireMembershipExportOrgLock>) => {
      if (!script.armed) return actual.acquireMembershipExportOrgLock(...args);
      script.armed = false;
      await actual.acquireMembershipExportOrgLock(...args);
      const released = new Promise<void>((resolve) => { script.release = resolve; });
      script.holds();
      await released;
    },
  };
});

/**
 * Resolves once a backend of this database waits on a lock in a statement on
 * device_groups: the second party is queued on the group's row, not on the
 * export lock (where a row lock taken after it would deadlock).
 */
async function someoneWaitsOnTheGroupRow(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = await withSystemDbAccessContext(() => db.execute(sql`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query ilike '%device_groups%'`));
    const waiting = Number((rows as unknown as Array<{ waiting: number }>)[0]?.waiting ?? 0);
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the second party never waited on the group row');
}

async function first<T>(run: () => Promise<T>): Promise<{ result: Promise<T> }> {
  const holding = new Promise<void>((resolve) => { script.holds = resolve; });
  script.armed = true;
  const result = run();
  await holding;
  return { result };
}

async function dynamicGroup(f: Fixture, rule: unknown): Promise<string> {
  const res = await call(f, 'POST', '/groups', { name: unique('g'), type: 'dynamic', filterConditions: rule });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

/**
 * The body of a save that confirms the review change it makes. The save is
 * scripted to hold the group row, so it cannot answer a 409 first: an
 * unscripted preflight of the same save (refused, nothing written) lists the
 * changes, and the scripted save is sent with that confirmation.
 */
async function bodyConfirmingReview(f: Fixture, id: string, path: string, body: Record<string, unknown>) {
  const preflight = await call(f, 'PATCH', path, body);
  expect(preflight.status, JSON.stringify(preflight.body)).toBe(409);
  expect(preflight.body.code).toBe('GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED');
  const changes = preflight.body.changes as Array<{ groupId: string; direction: 'enter' | 'exit'; revision: number }>;
  expect(changes.length).toBeGreaterThan(0);
  return { ...body, confirmReviewChange: changes.map(({ groupId, direction, revision }) => ({ groupId, direction, revision })) };
}

/** The db host starts to match the web rule, so a queued evaluation has members to add. */
async function dbHostMatchesWeb(f: Fixture) {
  await withSystemDbAccessContext(() => db.update(devices)
    .set({ hostname: `web-${randomUUID().slice(0, 6)}` }).where(eq(devices.id, f.db1)));
}

describe('a save and a queued evaluation of the same group', () => {
  runDb('the evaluation holds the row first: the save waits, then both finish', async () => {
    const f = await setup();
    for (let round = 0; round < 2; round++) {
      const id = await dynamicGroup(f, WEB_RULE);
      await dbHostMatchesWeb(f);

      const confirmed = await bodyConfirmingReview(f, id, `/groups/${id}`, { filterConditions: WINDOWS_RULE });
      const evaluation = await first(() => processOrgGroupEvaluation({ groupId: id, reason: 'refresh' }));
      const saving = call(f, 'PATCH', `/groups/${id}`, confirmed);
      await someoneWaitsOnTheGroupRow();
      script.release();

      const [evaluated, saved] = await Promise.all([evaluation.result, saving]);
      expect(evaluated.status).toBe('evaluated');
      // The save waited on the row, not in a deadlock: it is not refused.
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      // The save committed last: its rule, its members, its revision stamped.
      const row = await groupRow(id);
      expect(row!.filterConditions).toEqual(WINDOWS_RULE);
      expect(row!.evaluatedRevision).toBe(row!.filterRevision);
      expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
      // Reset the db host for the next round.
      await withSystemDbAccessContext(() => db.update(devices)
        .set({ hostname: `db-${randomUUID().slice(0, 6)}` }).where(eq(devices.id, f.db1)));
    }
  }, 120_000);

  runDb('the save holds the row first: the evaluation waits, then both finish', async () => {
    const f = await setup();
    for (let round = 0; round < 2; round++) {
      const id = await dynamicGroup(f, WEB_RULE);

      const confirmed = await bodyConfirmingReview(f, id, `/groups/${id}`, { filterConditions: WINDOWS_RULE });
      const saving = await first(() => call(f, 'PATCH', `/groups/${id}`, confirmed));
      const evaluation = processOrgGroupEvaluation({ groupId: id, reason: 'refresh' });
      await someoneWaitsOnTheGroupRow();
      script.release();

      const [saved, evaluated] = await Promise.all([saving.result, evaluation]);
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(evaluated.status).toBe('evaluated');
      // The evaluation ran after the save committed: it read the saved rule.
      const row = await groupRow(id);
      expect(row!.filterConditions).toEqual(WINDOWS_RULE);
      expect(row!.evaluatedRevision).toBe(row!.filterRevision);
      expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
    }
  }, 120_000);
});
