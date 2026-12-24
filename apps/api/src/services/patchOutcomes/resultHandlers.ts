import { eq } from 'drizzle-orm';
import { db, withDbTransaction, withDbTransactionIfHeld } from '../../db';
import { devices } from '../../db/schema';
import { captureException } from '../sentry';
import { handleInstallPatchesResult } from '../patchJobFinalizer';
import type { CommandResultAfterCommit, CommandResultHandler, CommandResultHandlerOutcome } from '../commandResultHandlers';
import { queueCommandForExecution } from '../commandQueue';
import { CommandTypes } from '../commandTypes';
import { followUpAfterCommit } from '../commandResultFollowUp';
import { isTenantInactiveRefusal } from '../tenantWorkEligibility';
import { afterOutcomesStored, type AfterOutcomesStoredInput } from './afterStored';
import { applyOutcomesToBrokenInstalls } from './brokenInstalls';
import { ingestPatchOutcomes } from './ingest';
import { MAX_VERIFY_PACKAGES } from './queueVerify';

/**
 * The result handlers for `install_patches`, `verify_packages` and `repair_package` (#14129, plan W2a
 * Task 4, spec §7.2). Registered in `commandResultHandlers` and dispatched by both transports, inside
 * the transaction that records the result.
 *
 * Each one stores the outcomes and applies them to the device's broken-install records in one
 * savepoint, so a failure there rolls back only the outcome rows: it is reported and the result still
 * records (and, for an install, still finalizes its patch job). Everything that leaves the transaction
 * (events, alerts, the push of a follow-up command) is returned as one `afterCommit` and runs after the
 * commit. A follow-up command's row is written with the result (`deferDelivery`), so it commits or
 * rolls back with it, and its push is handed to `followUpAfterCommit` (#14401).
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

type AfterCommit = CommandResultAfterCommit;

function report(err: unknown): void {
  captureException(err instanceof Error ? err : new Error(String(err)));
}

/**
 * One after-commit step, in order: the finalizer's own (a restart push), the push of the verify an
 * interrupted install owes, then the outcome follow-ups (events, alert). Each is isolated, so one
 * failing never costs the others; only the finalizer's own error is rethrown afterwards, so the
 * transport reports it as before.
 */
function afterCommit(
  recorded: AfterOutcomesStoredInput | null,
  owed: CommandResultHandlerOutcome,
  verifyDelivery?: AfterCommit,
): CommandResultHandlerOutcome {
  const pending = owed && owed.kind === 'afterCommit' ? owed : undefined;
  const hasOutcomeWork = recorded !== null && (recorded.outcomes.length > 0 || recorded.changes.length > 0);
  if (!hasOutcomeWork && !verifyDelivery) return owed;
  const labels = [pending?.label, verifyDelivery?.label, hasOutcomeWork ? 'patchOutcomes.afterStored' : undefined]
    .filter((l): l is string => Boolean(l));
  return {
    kind: 'afterCommit',
    label: labels.join('+'),
    run: async () => {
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
      if (verifyDelivery) {
        try {
          await verifyDelivery.run();
        } catch (err) {
          // followUpAfterCommit never rejects by contract; this is the backstop.
          report(err);
        }
      }
      if (recorded && hasOutcomeWork) {
        try {
          await afterOutcomesStored(recorded);
        } catch (err) {
          // afterOutcomesStored never throws by contract; this is the backstop.
          report(err);
        }
      }
      if (owedFailed) throw owedError;
    },
  };
}

/**
 * An install the agent restarted in the middle of (`interrupted`): ask it to verify those packages
 * now, so it settles the snapshot it still holds (spec §6.2). The row is written in this result's
 * transaction, in a savepoint, so a failure here rolls back only the row and is reported; the sweep
 * asks again later. Queued for no person (no requester to re-check at delivery), in the org the
 * result was recorded under.
 */
async function queueInterruptedVerify(params: HandlerParams, recorded: AfterOutcomesStoredInput | null): Promise<AfterCommit | undefined> {
  if (!recorded) return undefined;
  const packages = recorded.outcomes
    .filter((o) => o.kind === 'install' && o.bound && o.interrupted)
    .map((o) => ({ provider: o.key.provider, packageId: o.key.packageId }))
    .slice(0, MAX_VERIFY_PACKAGES);
  if (packages.length === 0) return undefined;
  try {
    const queued = await withDbTransaction(() => queueCommandForExecution(
      recorded.deviceId,
      CommandTypes.VERIFY_PACKAGES,
      { outcomeVerification: 1, packages },
      { preferHeartbeat: false, expectedOrgId: recorded.orgId, deferDelivery: true },
    ));
    if (queued.command) {
      return followUpAfterCommit({ label: 'patchOutcomes.interruptedVerify.deliver', agentId: params.agentId, deliver: queued.deliver });
    }
    if (isTenantInactiveRefusal(queued)) return undefined;
    throw new Error(queued.error ?? 'unknown error');
  } catch (err) {
    console.error('[patchOutcomes] queueing verify_packages for an interrupted install failed; the sweep will ask again', {
      commandId: params.commandId, deviceId: recorded.deviceId, error: String(err),
    });
    report(err);
    return undefined;
  }
}

/** `install_patches`: outcomes first, then the finalizer (which applies the §7.3 status rule). */
export const handleInstallPatchesWithOutcomes: CommandResultHandler = async (params) => {
  const recorded = await recordOutcomes(params);
  const owed = await handleInstallPatchesResult(params);
  const verifyDelivery = await queueInterruptedVerify(params, recorded);
  return afterCommit(recorded, owed, verifyDelivery);
};

export const handleVerifyPackagesResult: CommandResultHandler = async (params) =>
  afterCommit(await recordOutcomes(params), undefined);

export const handleRepairPackageResult: CommandResultHandler = async (params) =>
  afterCommit(await recordOutcomes(params), undefined);
