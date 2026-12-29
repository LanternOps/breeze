/**
 * CONTRACT TEST — a queued command is re-checked at claim on the permission its
 * own route asked for (#5137).
 *
 * `dispatchDeviceCommand` records who queued a command and which permission it
 * needs; the claim cancels it when that person no longer holds that permission.
 * The permission comes from the command TYPE
 * (services/commandAuthorizationCapture.ts): `devices:execute` unless the type
 * is listed there. So a new caller that queues a type on another permission
 * would have VALID commands cancelled, and a caller that passes a user id that
 * is only recorded (a schedule's owner, a key's creator) would have them
 * cancelled when that person changes role.
 *
 * "Grep, don't judge": every file that calls the seam is listed with the
 * permission it queues on. A new file fails here until someone has answered:
 *  1. Does its route or tool ask for `devices:execute`? If not, is the type in
 *     PERMISSION_BY_TYPE, or not captured at all?
 *  2. Is `userId` a person acting now? If not, does it pass
 *     `requesterSession: false`?
 *
 * Plain unit test: reads the source tree.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '..');
const EE = resolve(SRC, '../../../ee');
const SEAM = /\b(?:dispatchDeviceCommand(?:WithSystemPrecheck)?|queueCommandForExecution(?:WithSystemPrecheck)?|aiQueueCommandForExecution|aiDispatchDeviceCommand)\(/;

/** Passes a person acting now (or nobody), on `devices:execute`. */
const DEVICES_EXECUTE: readonly string[] = [
  'jobs/securityScanClaim.ts', // Scan now: the person who clicked; an AI start carries its AI origin
  'routes/backup/dbRestoreJob.ts',
  'routes/backup/restore.ts',
  'routes/backup/vmrestore.ts',
  'routes/devices/brokenInstalls.ts',
  'routes/devices/cancelRestart.ts',
  'routes/devices/commands.ts',
  'routes/devices/filesystem.ts',
  'routes/devices/forceReboot.ts',
  'routes/devices/homebrewBootstrap.ts',
  'routes/devices/patches.ts',
  'routes/devices/softwareActions.ts',
  'routes/patches/operations.ts',
  'services/aiToolsBackup.ts',
  'services/aiToolsBackupVm.ts',
  'services/aiToolsFleet.ts',
  'services/aiToolsHyperv.ts',
  'services/aiToolsIncident.ts',
  'services/aiToolsMssql.ts',
  'services/aiToolsSoftwareInventory.ts',
  'services/bareMetalRebuildCommand.ts',
  'services/drExecutionService.ts',
  'services/fixMemory/builtinActions.ts', // and scripts:execute
  'services/fleetFindings/dispatch.ts',
  'services/networkIsolation/service.ts',
  'services/oemUpdates/dispatch.ts',
  'services/oemUpdates/observe.ts',
  'services/systemCleanup.ts',
  'services/vulnerabilityRemediation.ts',
];

/** Every other file, and why its commands are safe with the capture rule. */
const OTHER: Readonly<Record<string, string>> = {
  'jobs/auditBaselineJobs.ts': 'no requester',
  'jobs/endpointMessageRetention.ts': 'no requester',
  'jobs/maintenanceRebootWorker.ts': 'no requester',
  'jobs/patchJobExecutor.ts': 'no requester on the row; install_patches re-checks the job creator itself',
  'jobs/sensitiveDataJobs.ts': 'devices:execute for a manual scan; a scheduled one passes requesterSession: false',
  'routes/agents/helpers.ts': 'scan continuation: requesterSession follows the scan it continues',
  'routes/auditBaselines.ts': 'devices:write, in PERMISSION_BY_TYPE',
  'routes/backup/vault.ts': 'vault_configure on organizations:write, in PERMISSION_BY_TYPE; vault_sync on devices:execute',
  'routes/endpointMessages/send.ts': 'endpoint_messages:send, in PERMISSION_BY_TYPE',
  'services/aiDispatch.ts': 'the AI lane: requesterSession only for the person\'s own chat session',
  'services/aiToolsVault.ts': 'vault_configure on organizations:write, in PERMISSION_BY_TYPE; vault_sync on devices:execute',
  'services/commandQueue.ts': 'defines the queueCommandForExecution pair; its own caller sends backup_stop, a teardown type',
  'services/commandResultHandlers.ts': 'no requester',
  'services/endpointMessaging/chat.ts': 'chat types never wait for an offline device, so nothing is captured',
  'services/endpointMessaging/retract.ts': 'retract_message is never captured',
  'services/patchOutcomes/queueVerify.ts': 'no requester',
  'services/patchOutcomes/resultHandlers.ts': 'no requester',
  'services/patchRebootHandler.ts': 'no requester',
  'services/softwareDeployment.ts': 'software_install re-checks its requester itself',
};

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', '__tests__', 'dist'].includes(entry.name)) return [];
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

/** Code only: a mention in a comment, or the seam's own definition, is not a call. */
function callsSeam(text: string): boolean {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .some((line) => !line.trim().startsWith('//') && !/\bfunction\s/.test(line) && SEAM.test(line));
}

const callers = [...walk(SRC), ...(existsSync(EE) ? walk(EE) : [])]
  .filter((file) => callsSeam(readFileSync(file, 'utf8')))
  .map((file) => relative(SRC, file).replaceAll('\\', '/'))
  .sort();

describe('contract: every caller of the command seam is reviewed for the claim-time requester check', () => {
  it('lists every file that queues a command through the seam', () => {
    const listed = [...DEVICES_EXECUTE, ...Object.keys(OTHER)];
    expect(callers.length).toBeGreaterThan(30);
    expect(
      callers.filter((file) => !listed.includes(file)),
      'a new caller of dispatchDeviceCommand / queueCommandForExecution: answer the two questions at the top of this file, then list it',
    ).toEqual([]);
  });

  it('has no stale or doubled entry', () => {
    const listed = [...DEVICES_EXECUTE, ...Object.keys(OTHER)];
    expect(listed.filter((file) => !callers.includes(file))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });
});
