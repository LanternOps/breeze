import { releaseVerificationProgress } from './backupVerificationThrottle';
import { and, eq, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { type db, runAfterDbContextCommit } from '../db';
import {
  backupJobs, backupVerifications, deviceCommands, devices, restoreJobs, STALE_BACKUP_REAP_MARKER,
} from '../db/schema';
import { VERIFICATION_RESTART_REASON_CODE } from '../routes/backup/verificationTimeout';
import { clearBackupWriterPhase } from './backupWriterPhase';
import { nudgeConnectionHealth } from './connectionHealth/nudge';
import { commandIncarnationAcceptedForCallerCondition } from './commandIncarnation';
import { SERVER_TIMEOUT_RESULT_STATUS } from './commandResultAcceptance';
import { CommandTypes, QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES } from './commandTypes';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';

import { PG_UUID_REGEX } from '../utils/uuid';

const restoreError = 'The agent restarted during this restore. Check the restored files before starting another restore.';
const verifyError = 'The agent restarted during verification. Run verification again.';
const backupError = 'Backup stopped because the agent was updated or restarted.';

// Called in the authenticated device transaction before either transport can
// deliver commands. Only process startup sends an inventory. A missing or
// incomplete report leaves all decisions to the ordinary reaper.
export async function reconcileBackupStartup(
  tx: Pick<typeof db, 'update'>,
  caller: {deviceId: string; agentId: string; installIncarnation: number},
  value: string | undefined,
  received: Date,
) {
  if (!value) return;
  let ids: unknown;
  try { ids = JSON.parse(value); } catch { return; }
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && PG_UUID_REGEX.test(id))) return;
  const { deviceId } = caller;
  const current = sql`exists (select 1 from ${devices} where ${devices.id} = ${deviceId}
    and ${devices.agentId} = ${caller.agentId} and ${devices.installIncarnation} = ${caller.installIncarnation})`;
  const now = new Date();
  const commands = await tx.update(deviceCommands).set({
    status: 'failed', completedAt: now, ...terminalPayloadErasureSet(),
    result: sql`jsonb_build_object('status', ${SERVER_TIMEOUT_RESULT_STATUS}::text, 'timedOutBy', 'server',
      'error', case when ${deviceCommands.type} = 'backup_restore' then ${restoreError}::text
        when ${deviceCommands.type} in ('backup_verify', 'backup_test_restore') then ${verifyError}::text
        else ${backupError}::text end)`,
  }).where(and(
    current, eq(deviceCommands.deviceId, deviceId), commandIncarnationAcceptedForCallerCondition(caller),
    eq(deviceCommands.targetRole, 'agent'), eq(deviceCommands.status, 'sent'), lt(deviceCommands.executedAt, received),
    inArray(deviceCommands.type, [CommandTypes.BACKUP_RESTORE, CommandTypes.BACKUP_VERIFY,
      CommandTypes.BACKUP_TEST_RESTORE, CommandTypes.BACKUP_RUN, ...QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES]),
    ids.length ? notInArray(deviceCommands.id, ids) : undefined,
  )).returning({id: deviceCommands.id, type: deviceCommands.type, payload: deviceCommands.payload});

  const owners: string[] = [];
  for (const command of commands) {
    if (command.type === CommandTypes.BACKUP_RESTORE) {
      const patch = {error: restoreError, result: {status: 'failed', error: restoreError, timedOutBy: 'server'}};
      await tx.update(restoreJobs).set({
        status: 'failed', completedAt: now, updatedAt: now,
        targetConfig: sql`coalesce(${restoreJobs.targetConfig}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
      }).where(and(eq(restoreJobs.deviceId, deviceId), eq(restoreJobs.commandId, command.id),
        inArray(restoreJobs.status, ['pending', 'running'])));
    } else if (command.type === CommandTypes.BACKUP_VERIFY || command.type === CommandTypes.BACKUP_TEST_RESTORE) {
      const patch = {reason: verifyError, reasonCode: VERIFICATION_RESTART_REASON_CODE};
      await tx.update(backupVerifications).set({
        status: 'failed', completedAt: now, filesVerified: 0,
        details: sql`coalesce(${backupVerifications.details}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
      }).where(and(eq(backupVerifications.deviceId, deviceId),
        sql`${backupVerifications.details}->>'commandId' = ${command.id}`,
        inArray(backupVerifications.status, ['pending', 'running'])));
      releaseVerificationProgress(command.id);
    } else {
      const payload = command.payload as Record<string, unknown> | null;
      const owner = payload?.jobId ?? payload?.backupJobId;
      if (typeof owner === 'string' && PG_UUID_REGEX.test(owner)) owners.push(owner);
    }
  }

  // Direct relay uses the job id. Queued helper acknowledgements leave the
  // job pending with a keepalive. An old helper can still be draining, so
  // retain the publication lease and use the normal late-result fence.
  const message = `${STALE_BACKUP_REAP_MARKER} ${backupError}`;
  const changed = await tx.update(backupJobs).set({
    status: 'failed', completedAt: now, updatedAt: now,
    seedResult: sql`coalesce(${clearBackupWriterPhase()}, '{}'::jsonb)
      || jsonb_build_object('agentRestarted', true)`,
    errorLog: sql`concat_ws(chr(10), ${backupJobs.errorLog}, ${message}::text || case
      when ${backupJobs.seedOrdinal} is null or ${backupJobs.seedSeriesId} is null
      then ' Run the backup again or wait for the next scheduled run.'
      else ' The next eligible run resumes from the last available checkpoint.' end)`,
  }).where(and(current, eq(backupJobs.deviceId, deviceId), inArray(backupJobs.status, ['pending', 'running']),
    // It finished: its result is stored and waits to be recorded (services/backupReceivedResult.ts).
    isNull(backupJobs.receivedResult),
    ids.length ? notInArray(backupJobs.id, ids) : undefined,
    // A queued workload uses a separate command id. Preserve its owner
    // while that command remains pending or was included in the inventory.
    sql`not exists (select 1 from ${deviceCommands}
      where ${deviceCommands.deviceId} = ${deviceId}
        and ${inArray(deviceCommands.status, ['pending', 'sent'])}
        and ${inArray(deviceCommands.type, [CommandTypes.BACKUP_RUN, ...QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES])}
        and coalesce(${deviceCommands.payload}->>'jobId', ${deviceCommands.payload}->>'backupJobId') = ${backupJobs.id}::text)`,
    or(owners.length ? inArray(backupJobs.id, owners) : undefined,
      and(or(eq(backupJobs.status, 'running'), isNotNull(backupJobs.lastKeepaliveAt)),
        sql`coalesce(${backupJobs.lastKeepaliveAt}, ${backupJobs.startedAt}, ${backupJobs.createdAt}) < ${received.toISOString()}::timestamptz`)),
  )).returning({id: backupJobs.id});
  if (changed.length) {
    runAfterDbContextCommit('backupDestinationHealth.nudge', () => nudgeConnectionHealth('backup_destination'));
  }
}
