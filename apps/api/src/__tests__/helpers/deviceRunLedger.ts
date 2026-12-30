/**
 * The detector and the reviewed list behind the device run ledger guard:
 * deviceRunLedger.contract.test.ts (Drizzle schema, no database) and
 * integration/deviceRunLedger.integration.test.ts (the migrated database).
 * What the rule is, and what it cannot see, is in the header of the first.
 */
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';

/** What the detector needs to know about a table, wherever it was read from. */
export interface TableDescription {
  name: string;
  /** SQL names and SQL types (`uuid`, `character varying(20)`, ...). */
  columns: ReadonlyArray<{ name: string; type: string }>;
  /** Names of the tables its foreign keys reference. */
  references: readonly string[];
}

const DEVICE_SUFFIX = /device_(?:id|uuid)$/;
const STATE = /(?:^|_)(?:status|state|outcome)$/;
const COMMAND_LINK = /(?:^|_)(?:command|execution)_id$/;
const PARENT_LINK = /(?:^|_)(?:run|job|batch|sweep|deployment|request|operation|action|task|campaign|rollout|bulk)_id$/;
const PARENT_TABLE = /(?:^|_)(?:(?:run|job|sweep|deployment|request|operation|action|task|campaign|rollout|bulk)s?|batch(?:es)?)$/;

/** True when the table has a device, a state, and a link to a command or a parent operation. */
export function isDeviceRunLedger(table: TableDescription): boolean {
  const device = table.columns.some(
    ({ name, type }) => name === 'device_id' || (type === 'uuid' && DEVICE_SUFFIX.test(name)),
  );
  const state = table.columns.some(({ name }) => STATE.test(name));
  const link = table.columns.some(({ name }) => COMMAND_LINK.test(name) || PARENT_LINK.test(name))
    || table.references.some((name) => name !== table.name && PARENT_TABLE.test(name));
  return device && state && link;
}

export function findDeviceRunLedgers(tables: readonly TableDescription[]): string[] {
  return [...new Set(tables.filter(isDeviceRunLedger).map((table) => table.name))].sort();
}

export function describeDrizzleTable(table: PgTable): TableDescription {
  const config = getTableConfig(table);
  return {
    name: config.name,
    columns: config.columns.map((column) => ({ name: column.name, type: column.getSQLType() })),
    references: config.foreignKeys.map((key) => getTableConfig(key.reference().foreignTable).name),
  };
}

/** Every table among a schema module's exports. */
export function describeDrizzleSchema(schema: Record<string, unknown>): TableDescription[] {
  return Object.values(schema)
    .filter((value): value is PgTable => is(value, PgTable))
    .map(describeDrizzleTable);
}

export const LEDGER_CLASSES = ['may share later', 'one device', 'separate'] as const;

export interface ReviewedLedger {
  /**
   * - `may share later`: one request, many devices, and nothing special about it;
   * - `one device`: a record about a single device or a single command;
   * - `separate`: one request, many devices, with a real difference (the reason says which).
   */
  class: (typeof LEDGER_CLASSES)[number];
  /** One sentence, checked against the table and its writer. */
  reason: string;
  /** Only the database shows that the table matches: it, or its foreign key, exists only in a migration. */
  sqlOnly?: true;
}

export const REVIEWED_LEDGERS: Record<string, ReviewedLedger> = {
  action_intents: {
    class: 'one device',
    reason: 'One proposed action and its decision; its scope names at most one device, and an action on several names them in its arguments.',
  },
  agent_rollback_directives: {
    class: 'one device',
    reason: 'One signed agent rollback of one device with one command, and the writer refuses a second while one is active.',
  },
  ai_agent_fix_watches: {
    class: 'one device',
    reason: 'Watches whether one fix on one device held; it sends no work to a set of devices.',
  },
  ai_agent_runs: {
    class: 'one device',
    reason: 'One run of an AI agent; its row names at most one device, and an analysis run keeps the devices it may read in a JSON column.',
  },
  ai_operator_task_targets: {
    class: 'separate',
    reason: 'One target of an AI operator task, which can be a ticket or a contact as well as a device, and one task can hold targets of more than one kind.',
  },
  ai_operator_tasks: {
    class: 'one device',
    reason: 'One AI operator task; its row names at most one device, and the targets of a task are rows of ai_operator_task_targets.',
  },
  approval_requests: {
    class: 'one device',
    reason: "One approver's decision on one request; its device column is the authenticator that signed the decision, not a managed device.",
  },
  automation_action_results: {
    class: 'separate',
    reason: 'One row for each action on each device, because an automation runs an ordered list of actions and each settles on its own.',
  },
  automation_run_device_results: {
    class: 'separate',
    reason: 'One row for each device of an automation run, which sums up several actions whose own results are in automation_action_results.',
  },
  backup_snapshot_attestations: {
    class: 'one device',
    reason: 'One integrity statement about one snapshot, reported by the device that made it.',
  },
  backup_snapshot_id_reservations: {
    class: 'one device',
    reason: 'Reserves one snapshot id for one device and backup job; its state is the life of the id, not of an operation.',
  },
  backup_snapshots: {
    class: 'one device',
    reason: 'One stored snapshot from one backup job of one device; its status columns describe the file index and integrity.',
  },
  backup_verifications: {
    class: 'one device',
    reason: 'The result of one check of one backup job of one device.',
  },
  bare_metal_recoveries: {
    class: 'one device',
    reason: 'One recovery of one device with its own code, plan and phases, and a unique index allows one in flight for each device.',
  },
  cis_remediation_actions: {
    class: 'one device',
    reason: 'One remediation of one failed check on one device; both writers take a single device for each request.',
  },
  deployment_devices: {
    class: 'separate',
    reason: 'One row for each device of a rollout, with a batch number and a retry limit taken from the rollout configuration.',
  },
  deployment_results: {
    class: 'separate',
    reason: 'One row for each device of a software deployment, which can start later on a schedule or in a maintenance window and retries failed devices on the same row.',
  },
  device_commands: {
    class: 'one device',
    reason: 'One command for one device; this is the queue that the run features send their work through.',
  },
  device_filesystem_cleanup_runs: {
    class: 'one device',
    reason: 'One disk cleanup of one device, with its own plan, executed actions and bytes reclaimed.',
  },
  device_network_isolations: {
    class: 'one device',
    reason: 'One isolation episode of one device, and a unique index allows one unresolved episode for each device.',
  },
  device_oem_update_status: {
    class: 'one device',
    reason: 'One row for each device with its last vendor update run and whether Breeze has taken over vendor updates; past runs stay in device_commands.',
  },
  device_restore_point_attempts: {
    class: 'one device',
    reason: 'One restore point requested before one risky action on one device; the links name that action.',
  },
  device_wake_attempts: {
    class: 'separate',
    reason: 'One attempt to wake one device, alone or in a bulk request; the command goes to another device as relay, and after the send the attempt stays open until the target is online or a deadline passes.',
  },
  discovered_assets: {
    class: 'one device',
    reason: 'One network asset found by discovery, synced from UniFi or added by hand; the device link and the last job are facts about the asset.',
  },
  edr_actions: {
    class: 'separate',
    reason: "One action on one endpoint or detection, sent to the EDR vendor's API and not to the Breeze agent; a request for several endpoints sends each on its own, and no row names the request.",
  },
  elevation_requests: {
    class: 'one device',
    reason: 'One request to elevate on one device, with its own approval and expiry.',
  },
  endpoint_conversations: {
    class: 'one device',
    reason: 'One chat between a technician and the user of one device.',
  },
  endpoint_message_deliveries: {
    class: 'separate',
    reason: 'One row for each device of a message, whose states continue after the command: displayed, acknowledged, dismissed or retracted.',
  },
  fix_outcomes: {
    class: 'one device',
    reason: 'The outcome of one fix attempt on one device.',
  },
  fleet_remediation_run_targets: {
    class: 'may share later',
    reason: 'One request runs a script or a command on many devices, with one row for each device and one command for each device that is not skipped.',
  },
  monitor_episodes: {
    class: 'one device',
    reason: 'One period in which one monitor was in breach on one device; the run and outcome columns say how the automatic response to it went.',
  },
  pam_actuations: {
    class: 'one device',
    reason: 'One elevation of one program on one device and its cleanup, with at most one row for each revision of the elevation request.',
  },
  patch_install_outcomes: {
    class: 'one device',
    reason: 'History of what one command did to one package on one device, written when the result arrives; it starts and stops nothing.',
  },
  patch_job_results: {
    class: 'separate',
    reason: 'A result for each patch and not for each device: a device has a row for each patch, and can also have a summary row without a patch.',
  },
  patch_rollbacks: {
    class: 'may share later',
    reason: 'One request sends a rollback command for one patch to many devices and writes one row for each device whose command was queued.',
  },
  peripheral_policy_delivery_events: {
    class: 'one device',
    reason: 'Log of one policy command to one device, with one event when it is requested and one when its result is accepted.',
  },
  remediation_suggestions: {
    class: 'one device',
    reason: 'One suggested fix for one alert, anomaly, correlation group or root cause analysis; both writers name a single device.',
  },
  remote_sessions: {
    class: 'one device',
    reason: 'One remote session of one user on one device.',
  },
  restore_jobs: {
    class: 'one device',
    reason: 'One restore of one snapshot to one device.',
  },
  s1_actions: {
    class: 'separate',
    reason: "One row for each SentinelOne agent or threat in a request, which goes to the vendor's API in one call and not to the Breeze agent.",
  },
  script_executions: {
    class: 'separate',
    reason: 'One row for each device of a script run, but automations, monitors and approved proposals write the same rows, and no row names its batch.',
  },
  security_scans: {
    class: 'separate',
    reason: 'One scan of one device; a sweep queues many that wait for a claim with limits for each device, organization and partner, and scheduled and manual scans use the same rows.',
  },
  software_removal_run_targets: {
    class: 'may share later',
    reason: 'One request removes a title from many devices, with one row for each device and one command for each installed version.',
  },
};

const RULE = 'A table with a device, a state and a link to a command or a parent run usually tracks an operation on devices. '
  + 'Several features already have their own, and each has its own status words, timeout and stop.';
const REUSE = 'Reuse an existing run feature. Look first at fleet remediation (createRemediationRun in '
  + 'apps/api/src/services/fleetFindings/dispatch.ts), which runs a script, a service restart or a reboot on the devices of a '
  + 'fleet finding, and at software removal (createRemovalRuns in apps/api/src/services/softwareRemoval/run.ts), which '
  + 'uninstalls one title from many devices.';
const LIST = 'REVIEWED_LEDGERS in apps/api/src/__tests__/helpers/deviceRunLedger.ts';

/**
 * One message per difference between the tables found and the reviewed list;
 * empty when they agree. The Drizzle schema cannot show a `sqlOnly` table.
 */
export function ledgerProblems(
  found: readonly string[],
  reviewed: Record<string, ReviewedLedger>,
  source: 'drizzle' | 'database',
): string[] {
  const unreviewed = found.filter((name) => !Object.hasOwn(reviewed, name)).map((name) =>
    `${name}: not reviewed. ${RULE} ${REUSE} If none fits, add "${name}" to ${LIST} `
    + 'with a class and a one-sentence reason that a reviewer accepts '
    + '(and `sqlOnly: true` if only the database test finds the table).');
  const missing = Object.entries(reviewed).filter(([name]) => !found.includes(name));
  const stale = missing.filter(([, entry]) => source === 'database' || !entry.sqlOnly).map(([name]) =>
    `${name}: stale entry. No such table matches the rule in the ${source === 'drizzle' ? 'Drizzle schema' : 'database'}. `
    + `Remove "${name}" from ${LIST}. If the table still tracks an operation on devices under other column names, `
    + 'extend the detector; if only the database test finds it, set `sqlOnly: true`.');
  const notSqlOnly = source === 'database' ? [] : found.filter((name) => reviewed[name]?.sqlOnly).map((name) =>
    `${name}: marked \`sqlOnly\`, but the Drizzle schema shows it too. Remove \`sqlOnly\` from its entry in ${LIST}.`);
  return [...unreviewed, ...stale, ...notSqlOnly];
}
