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
 *   - a state: `status`, `state` or `outcome`, or a column ending in one of them;
 *   - a link: a column that is or ends in `command_id` / `execution_id`, or a
 *     link to a parent run, job, batch, sweep, deployment, request, operation,
 *     action, task, campaign, rollout or bulk, by column name (`run_id`,
 *     `bulk_id`, ...) or by foreign key.
 * The candidates must equal REVIEWED_LEDGERS (helpers/deviceRunLedger.ts) in
 * both directions.
 *
 * What it cannot see. The tables named here are the known ones that track an
 * operation on devices and are not found:
 *   - no link to a command or a parent: `backup_jobs`, `sensitive_data_scans`,
 *     `playbook_executions` (names only the playbook), `recovery_tokens`,
 *     `device_reattach_intents`, `tunnel_sessions`, `support_sessions`;
 *   - no link, because the row holds the latest state of something else:
 *     `software_compliance_status` (uninstall and install remediation),
 *     `local_vaults` (last sync), `peripheral_policy_device_states` (policy
 *     delivery; its log `peripheral_policy_delivery_events` is found);
 *   - no state: `device_filesystem_scan_state` (progress of a disk scan);
 *   - columns of `devices` itself: it has no link, and it holds when an agent
 *     edition migration was sent to the device;
 *   - the device under another name: `caller_verifications`
 *     (`workstation_device_ref`) and `discovery_jobs` (the text `agent_id` of
 *     the device that scans, and no link either);
 *   - devices or their results inside a JSON or array column: `dr_executions`
 *     keeps the result of each device in `results`;
 *   - tables of extensions (`ee/`), which are not in `db/schema`.
 * A new table with one of these shapes is not found either.
 *
 * Tables that exist only in SQL are covered by
 * integration/deviceRunLedger.integration.test.ts, with the same detector and list.
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { foreignKey, pgTable, primaryKey, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import * as schema from '../db/schema';
import {
  describeDrizzleSchema, describeDrizzleTable, findDeviceRunLedgers, isDeviceRunLedger,
  LEDGER_CLASSES, ledgerProblems, REVIEWED_LEDGERS, type TableDescription,
} from './helpers/deviceRunLedger';

const tables = describeDrizzleSchema(schema);
const found = findDeviceRunLedgers(tables);

const parents = pgTable('synthetic_campaign_runs', { id: uuid('id').primaryKey() });

describe('device run ledgers in the Drizzle schema', () => {
  it('are exactly the reviewed ones', () => {
    const problems = ledgerProblems(found, REVIEWED_LEDGERS, 'drizzle');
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
    'operation_id', 'action_id', 'task_id', 'campaign_id', 'rollout_id', 'bulk_id', 'vendor_action_id',
  ])('a table without foreign keys, linked by %s', (link) => {
    const table = pgTable('synthetic_no_keys', {
      target: uuid('target_device_id').notNull(), link: uuid(link), status: text('status').notNull(),
    });
    expect(describeDrizzleTable(table).references).toEqual([]);
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(true);
  });

  it.each([
    'status', 'state', 'outcome', 'install_status', 'takeover_state', 'last_outcome',
  ])('a table whose state is %s', (state) => {
    const table = pgTable('synthetic_state', {
      deviceId: uuid('device_id').notNull(), runId: uuid('run_id').notNull(), state: text(state),
    });
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(true);
  });

  it('the devices of a bulk operation, linked by operation_id', () => {
    const table = pgTable('bulk_operation_devices', {
      operationId: uuid('operation_id').notNull(), deviceId: uuid('device_id').notNull(), status: text('status').notNull(),
    });
    expect(findDeviceRunLedgers([describeDrizzleTable(table)])).toEqual(['bulk_operation_devices']);
  });

  it('a table with bulk_id and outcome', () => {
    const table = pgTable('synthetic_bulk_attempts', {
      bulkId: uuid('bulk_id'), deviceId: uuid('device_id').notNull(), outcome: text('outcome').notNull(),
    });
    expect(findDeviceRunLedgers([describeDrizzleTable(table)])).toEqual(['synthetic_bulk_attempts']);
  });
});

describe('the detector follows a foreign key', () => {
  const linkedTo = (name: string, parent: string): TableDescription => ({
    name,
    columns: [{ name: 'origin', type: 'uuid' }, { name: 'device_id', type: 'uuid' }, { name: 'state', type: 'text' }],
    references: [parent],
  });

  it.each([
    'x_runs', 'x_jobs', 'x_batches', 'x_sweeps', 'x_deployments', 'x_requests',
    'x_operations', 'x_actions', 'x_tasks', 'x_campaigns', 'x_rollouts', 'x_bulks', 'operations',
  ])('to %s', (parent) => {
    expect(isDeviceRunLedger(linkedTo('synthetic_child', parent))).toBe(true);
  });

  it('but not to a table of another kind, nor to itself', () => {
    expect(isDeviceRunLedger(linkedTo('synthetic_child', 'organizations'))).toBe(false);
    expect(isDeviceRunLedger(linkedTo('synthetic_jobs', 'synthetic_jobs'))).toBe(false);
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

  it('a text column that ends in device_id, which names something other than a device row', () => {
    const table = pgTable('synthetic_vendor_link', {
      vendorDeviceId: text('vendor_device_id').notNull(), jobId: uuid('job_id'), status: text('status').notNull(),
    });
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(false);
  });

  it('a table that has only two of the three', () => {
    const device = { name: 'device_id', type: 'uuid' };
    for (const state of [{ name: 'status', type: 'text' }, { name: 'outcome', type: 'text' }]) {
      for (const link of [{ name: 'run_id', type: 'uuid' }, { name: 'operation_id', type: 'uuid' }]) {
        for (const columns of [[device, state], [device, link], [state, link]]) {
          expect(isDeviceRunLedger({ name: 'synthetic_pair', columns, references: [] })).toBe(false);
        }
      }
    }
  });

  it('a column that only contains one of the words', () => {
    const table = pgTable('synthetic_near_miss', {
      deviceId: uuid('device_id').notNull(), status: text('status').notNull(), transactionId: uuid('transaction_id'),
    });
    expect(isDeviceRunLedger(describeDrizzleTable(table))).toBe(false);
  });
});

describe('the comparison names the table and what to do', () => {
  const entry = { class: 'one device', reason: 'A synthetic entry.' } as const;
  const sources = ['drizzle', 'database'] as const;

  it.each(sources)('for a table nobody reviewed (%s)', (source) => {
    const [problem, ...rest] = ledgerProblems(['new_table', 'known'], { known: entry }, source);
    expect(rest).toEqual([]);
    expect(problem).toMatch(/^new_table: not reviewed\..*Reuse an existing run feature\..*If none fits, add "new_table".*sqlOnly/s);
  });

  it('with run features to look at first, in files that exist', () => {
    const [problem] = ledgerProblems(['new_table'], {}, 'drizzle');
    const files = problem!.match(/apps\/api\/src\/services\/[\w/]+\.ts/g) ?? [];
    expect(files).toHaveLength(2);
    for (const file of files) expect(existsSync(new URL(`../../../../${file}`, import.meta.url)), file).toBe(true);
  });

  it.each(sources)('for a stale entry (%s)', (source) => {
    const [problem, ...rest] = ledgerProblems(['known'], { known: entry, gone: entry }, source);
    expect(rest).toEqual([]);
    expect(problem).toMatch(/^gone: stale entry\..*Remove "gone"/s);
  });

  it.each(sources)('and says nothing when both agree (%s)', (source) => {
    expect(ledgerProblems(['known'], { known: entry }, source)).toEqual([]);
  });

  it('for a table that exists only in SQL', () => {
    const reviewed = { sql_table: { ...entry, sqlOnly: true } } as const;
    expect(ledgerProblems([], reviewed, 'drizzle')).toEqual([]);
    expect(ledgerProblems(['sql_table'], reviewed, 'database')).toEqual([]);
    expect(ledgerProblems([], reviewed, 'database')).toEqual([expect.stringMatching(/^sql_table: stale entry\./)]);
    expect(ledgerProblems(['sql_table'], reviewed, 'drizzle')).toEqual([expect.stringMatching(/^sql_table: marked `sqlOnly`/)]);
  });
});
