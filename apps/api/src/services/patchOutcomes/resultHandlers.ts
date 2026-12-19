import { eq } from 'drizzle-orm';
import { db, withDbTransactionIfHeld } from '../../db';
import { devices } from '../../db/schema';
import { captureException } from '../sentry';
import { handleInstallPatchesResult } from '../patchJobFinalizer';
import type { CommandResultHandler, CommandResultHandlerOutcome } from '../commandResultHandlers';
import { afterOutcomesStored, type AfterOutcomesStoredInput } from './afterStored';
import { applyOutcomesToBrokenInstalls } from './brokenInstalls';
import { ingestPatchOutcomes } from './ingest';

/**
 * The result handlers for `install_patches`, `verify_packages` and `repair_package` (#14129, plan W2a
 * Task 4, spec §7.2). Registered in `commandResultHandlers` and dispatched by both transports, inside
 * the transaction that records the result.
 *
 * Each one stores the outcomes and applies them to the device's broken-install records in one
 * savepoint, so a failure there rolls back only the outcome rows: it is reported and the result still
 * records (and, for an install, still finalizes its patch job). Everything that leaves the transaction
 * (events, alerts, follow-up commands) is returned as one `afterCommit` and runs after the commit.
 */

type HandlerParams = Parameters<CommandResultHandler>[0];

async function recordOutcomes(params: HandlerParams): Promise<AfterOutcomesStoredInput | null> {
  const deviceId = params.resolvedDeviceId;
  try {
    return await withDbTransactionIfHeld(async () => {
      const [device] = await db
        .select({ orgId: devices.orgId, siteId: devices.siteId })
        .from(devices)
        .where(eq(devices.id, deviceId))
        .limit(1);
      if (!device) {
        console.warn('[patchOutcomes] no device row for the result; outcomes not recorded', {
          commandId: params.commandId, commandType: params.command.type, deviceId,
        });
        return null;
      }
      const outcomes = await ingestPatchOutcomes({
        command: params.command,
        orgId: device.orgId,
        deviceId,
        stdout: params.stdout ?? params.result.stdout,
        executor: db,
      });
      const changes = outcomes.length > 0
        ? await applyOutcomesToBrokenInstalls(outcomes, { orgId: device.orgId, deviceId }, db)
        : [];
      return { orgId: device.orgId, siteId: device.siteId, deviceId, commandType: params.command.type, outcomes, changes };
    });
  } catch (err) {
    console.error('[patchOutcomes] recording install outcomes failed; the result is recorded without them', {
      commandId: params.commandId, commandType: params.command.type, deviceId, error: String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)));
    return null;
  }
}

/** One after-commit step: the finalizer's own (a restart push) first, then the outcome follow-ups. */
function afterCommit(
  recorded: AfterOutcomesStoredInput | null,
  owed: CommandResultHandlerOutcome,
): CommandResultHandlerOutcome {
  const pending = owed && owed.kind === 'afterCommit' ? owed : undefined;
  const hasOutcomeWork = recorded !== null && (recorded.outcomes.length > 0 || recorded.changes.length > 0);
  if (!hasOutcomeWork) return owed;
  return {
    kind: 'afterCommit',
    label: pending ? `${pending.label}+patchOutcomes.afterStored` : 'patchOutcomes.afterStored',
    run: async () => {
      // The finalizer's step failing must not cost the outcome follow-ups (the alert); its error is
      // rethrown afterwards so the caller reports it as before.
      let owedFailed = false;
      let owedError: unknown;
      if (pending) {
        try {
          await pending.run();
        } catch (err) {
          owedFailed = true;
          owedError = err;
        }
      }
      try {
        await afterOutcomesStored(recorded);
      } catch (err) {
        // afterOutcomesStored never throws by contract; this is the backstop.
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
      if (owedFailed) throw owedError;
    },
  };
}

/** `install_patches`: outcomes first, then the finalizer (which applies the §7.3 status rule). */
export const handleInstallPatchesWithOutcomes: CommandResultHandler = async (params) => {
  const recorded = await recordOutcomes(params);
  const owed = await handleInstallPatchesResult(params);
  return afterCommit(recorded, owed);
};

export const handleVerifyPackagesResult: CommandResultHandler = async (params) =>
  afterCommit(await recordOutcomes(params), undefined);

export const handleRepairPackageResult: CommandResultHandler = async (params) =>
  afterCommit(await recordOutcomes(params), undefined);
