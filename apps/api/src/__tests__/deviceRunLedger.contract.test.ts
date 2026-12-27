/**
 * CONTRACT TEST: a table that tracks an operation on devices needs a stated reason.
 *
 * Many features run one operation on a set of devices, and each brought its own
 * parent table, device rows, status words, timeout and stop, so the same action
 * behaves differently from page to page. Until they can share one
 * implementation, a new table of this kind must be a decision and not a habit.
 *
 * A table is a candidate when it has all three:
 *   - a device: `device_id`, or a uuid column ending in `device_id` / `device_uuid`;
 *   - a state: `status`, `state`, or a column ending in `_status`;
 *   - a link: a column that is or ends in `command_id` / `execution_id`, or a
 *     link to a parent run, job, batch, sweep, deployment or request, by column
 *     name (`run_id`, `job_id`, ...) or by foreign key.
 * The candidates must equal REVIEWED_LEDGERS (helpers/deviceRunLedger.ts) in
 * both directions.
 *
 * What it cannot see:
 *   - results kept inside a JSON column: disaster recovery keeps the result of
 *     each device in `dr_executions.results`, so it is not found at all;
 *   - a table that lacks one of the three under these names, such as
 *     `backup_jobs`, which is itself the job and links to no command or parent;
 *   - tables of extensions (`ee/`), which are not in `db/schema`.
 *
 * Tables that exist only in SQL are covered by
 * integration/deviceRunLedger.integration.test.ts, with the same detector and list.
 */
import { describe, expect, it } from 'vitest';
import { foreignKey, pgTable, primaryKey, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema';
import {
  describeDrizzleSchema, describeDrizzleTable, findDeviceRunLedgers, isDeviceRunLedger,
  LEDGER_CLASSES, ledgerProblems, REVIEWED_LEDGERS, type TableDescription,
} from './helpers/deviceRunLedger';

const tables = describeDrizzleSchema(schema);
const found = findDeviceRunLedgers(tables);
/** SQL-only tables are the database test's to find. */
const reviewedInDrizzle = Object.fromEntries(Object.entries(REVIEWED_LEDGERS).filter(([, entry]) => !entry.sqlOnly));

const parents = pgTable('synthetic_campaign_runs', { id: uuid('id').primaryKey() });

describe('device run ledgers in the Drizzle schema', () => {
  it('are exactly the reviewed ones', () => {
    const problems = ledgerProblems(found, reviewedInDrizzle);
    if (problems.length > 0) expect.fail(problems.join('\n\n'));
  });

  it('include the two known ones, so a detector that finds nothing is red', () => {
    expect(found).toEqual(expect.arrayContaining(['fleet_remediation_run_targets', 'software_removal_run_targets']));
  });

  it('have a known class and a one-sentence reason', () => {
    for (const [name, entry] of Object.entries(REVIEWED_LEDGERS)) {
      expect(LEDGER_CLASSES, name).toContain(entry.class);
      expect(entry.reason, name).toMatch(/^[A-Z][^\n]{30,}[^.]\.$/);
      expect(entry.reason, `${name}: one sentence`).not.toMatch(/\. [A-Z]/);
    }
  });
});

describe('the detector finds', () => {
  it('the fleet remediation targets with every name changed that the rule does not depend on', () => {
    const real = tables.find((table) => table.name === 'fleet_remediation_run_targets')!;
    const kept = ['run_id', 'target_device_uuid', 'status', 'device_command_id'];
    const renamed: TableDescription = {
      name: 'synthetic_members',
      columns: real.columns.map((column, i) => (kept.includes(column.name) ? column : { ...column, name: `renamed_${i}` })),
      references: real.references.map((_, i) => `renamed_${i}`),
    };
    expect(renamed.columns.filter((column) => kept.includes(column.name))).toHaveLength(kept.length);
    expect(isDeviceRunLedger(renamed)).toBe(true);
  });

  it('a table with its own id as primary key, linked by foreign key alone', () => {
    const table = pgTable('synthetic_own_id', {
      id: uuid('id').primaryKey(),
      campaign: uuid('campaign').notNull().references(() => parents.id),
      deviceId: uuid('device_id').notNull(),
      state: text('state').notNull(),
    });
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(true);
  });

  it('a table linked by a composite foreign key, with a composite primary key', () => {
    const table = pgTable('synthetic_composite', {
      campaign: uuid('campaign').notNull(),
      endpointDeviceUuid: uuid('endpoint_device_uuid').notNull(),
      installStatus: varchar('install_status', { length: 20 }).notNull(),
    }, (t) => [
      primaryKey({ columns: [t.campaign, t.endpointDeviceUuid] }),
      foreignKey({ columns: [t.campaign], foreignColumns: [parents.id] }),
    ]);
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(true);
  });

  it.each([
    'command_id', 'device_command_id', 'execution_id', 'script_execution_id',
    'run_id', 'job_id', 'batch_id', 'sweep_id', 'deployment_id', 'request_id', 'patch_job_id',
  ])('a table without foreign keys, linked by %s', (link) => {
    const table = pgTable('synthetic_no_keys', {
      target: uuid('target_device_id').notNull(), link: uuid(link), status: text('status').notNull(),
    });
    expect(describeDrizzleTable(table).references).toEqual([]);
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(true);
  });
});

describe('the detector does not find', () => {
  it('group membership', () => {
    const groups = pgTable('synthetic_groups', { id: uuid('id').primaryKey() });
    const table = pgTable('synthetic_group_members', {
      groupId: uuid('group_id').notNull().references(() => groups.id),
      deviceId: uuid('device_id').notNull(),
      addedAt: timestamp('added_at').notNull(),
    });
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(false);
  });

  it('an inventory row, also when it has a status', () => {
    const table = pgTable('synthetic_installed_items', {
      id: uuid('id').primaryKey(),
      deviceId: uuid('device_id').notNull(),
      name: text('name').notNull(),
      status: text('status').notNull(),
      lastSeenAt: timestamp('last_seen_at').notNull(),
    });
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(false);
  });

  it('a table that has only two of the three', () => {
    const device = { name: 'device_id', type: 'uuid' };
    const state = { name: 'status', type: 'text' };
    const link = { name: 'run_id', type: 'uuid' };
    for (const columns of [[device, state], [device, link], [state, link]]) {
      expect(isDeviceRunLedger({ name: 'synthetic_pair', columns, references: [] })).toBe(false);
    }
  });
});

describe('the comparison names the table and what to do', () => {
  const entry = { class: 'one device', reason: 'A synthetic entry.' } as const;

  it('for a table nobody reviewed', () => {
    const [problem, ...rest] = ledgerProblems(['new_table', 'known'], { known: entry });
    expect(rest).toEqual([]);
    expect(problem).toMatch(/^new_table: not reviewed\..*Reuse an existing run feature, or add "new_table"/s);
  });

  it('for a stale entry', () => {
    const [problem, ...rest] = ledgerProblems(['known'], { known: entry, gone: entry });
    expect(rest).toEqual([]);
    expect(problem).toMatch(/^gone: stale entry\..*Remove "gone"/s);
  });

  it('and says nothing when both agree', () => {
    expect(ledgerProblems(['known'], { known: entry })).toEqual([]);
  });
});
