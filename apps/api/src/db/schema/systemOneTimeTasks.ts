import { pgTable, timestamp, varchar } from 'drizzle-orm/pg-core';

/**
 * One row per one-time maintenance step, keyed by the step's name
 * (`services/cachedInviteSealing.ts` is the first): when the release that
 * needs it first started, and when the step finished (null until then). Kept
 * in the database rather than the cache a step works on, so clearing the cache
 * cannot reopen a finished step. No tenant column; forced RLS with a single
 * system-only policy (`2027-02-15-090000-system-one-time-tasks.sql`).
 */
export const systemOneTimeTasks = pgTable('system_one_time_tasks', {
  taskKey: varchar('task_key', { length: 128 }).primaryKey(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});
