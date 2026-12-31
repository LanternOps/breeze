import { publishEvent, type EventType, type PublishOptions } from '../eventBus';
import { holdFromOwnFleetOutcomes } from '../patchHolds/ownFleet';
import { captureException } from '../sentry';
import { emitAppMissingAlert, resolveAppMissingAlert } from './alerts';
import type { BrokenInstallChange } from './brokenInstalls';
import type { StoredOutcome } from './ingest';
import { applyOutcomeToPatchStatus } from './statusRule';

/**
 * What a result owes once its transaction has committed (#14129, plan W2a Tasks 6 and 7, spec §7.5).
 * Called by the three outcome result handlers with the rows that call stored and the broken-install
 * records it changed; runs after the commit, so nothing here is published for a result that rolled
 * back. Each step is isolated: a publish failure is logged and never fails the result or the steps
 * after it. Never throws.
 *
 *  - per `install` row: `patch.installed` or `patch.failed`, by the §7.3 rule applied to what the
 *    agent said (a skipped install publishes nothing);
 *  - per opened record: `patch.install_broken` (high priority), then the "App missing after update"
 *    alert; a record opened already `restored` raises neither;
 *  - per record closed as recovered: its alert is resolved;
 *  - last, the automatic hold from the partner's own fleet (`patchHolds/ownFleet.ts`, plan W3a
 *    Task 2): bound `install` rows that are `missing` or failed by the version's fault may hold that
 *    version for every org under the partner. It runs in system scope and never fails the result.
 *
 * The verify an interrupted install owes is not sent from here: it is queued with the result and
 * delivered by `followUpAfterCommit` (`resultHandlers.ts`).
 */
export type AfterOutcomesStoredInput = {
  orgId: string;
  siteId: string | null;
  deviceId: string;
  /** The type of the command whose result stored these rows. */
  commandType: string;
  outcomes: StoredOutcome[];
  changes: BrokenInstallChange[];
};

const SOURCE = 'patchOutcomes';

async function publishSafely(type: EventType, orgId: string, payload: Record<string, unknown>, options: PublishOptions): Promise<void> {
  try {
    await publishEvent(type, orgId, payload, SOURCE, options);
  } catch (err) {
    console.error(`[patchOutcomes] publishing ${type} failed`, { orgId, error: String(err) });
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/** The event an install row publishes, or null (skipped, or nothing either side said). */
function installEventType(o: StoredOutcome): EventType | null {
  const status = o.reportedStatus === null
    ? (o.outcome === 'updated' ? 'installed' : o.outcome === 'missing' ? 'failed' : null)
    : applyOutcomeToPatchStatus(o.reportedStatus, o.outcome);
  if (status === 'installed') return 'patch.installed';
  if (status === 'failed') return 'patch.failed';
  return null;
}

export async function afterOutcomesStored(input: AfterOutcomesStoredInput): Promise<void> {
  const { orgId, siteId, deviceId } = input;
  for (const o of input.outcomes) {
    if (o.kind !== 'install') continue;
    const type = installEventType(o);
    if (!type) continue;
    await publishSafely(type, orgId, {
      deviceId,
      patchId: o.patchId,
      provider: o.key.provider,
      packageId: o.key.packageId,
      fromVersion: o.fromVersion,
      toVersion: o.toVersion,
      actedVersion: o.actedVersion,
      outcome: o.outcome,
      commandId: o.commandId,
    }, { siteId });
  }

  // A record this same result opened and closed again (a settled install `missing`, then the verify
  // finding the app) is already fine: no event, no alert.
  const closedNow = new Set(input.changes.filter((c) => c.change === 'recovered').map((c) => c.recordId));
  for (const c of input.changes) {
    if (c.change === 'opened' && closedNow.has(c.recordId)) continue;
    if (c.change === 'opened') {
      await publishSafely('patch.install_broken', orgId, {
        deviceId,
        brokenInstallId: c.recordId,
        provider: c.key.provider,
        packageId: c.key.packageId,
        fromVersion: c.fromVersion,
        failedVersion: c.failedVersion,
      }, { siteId, priority: 'high' });
      await emitAppMissingAlert({ recordId: c.recordId });
    } else if (c.change === 'recovered') {
      await resolveAppMissingAlert({ recordId: c.recordId, note: 'Auto-resolved: the app is installed again' });
    }
  }

  try {
    await holdFromOwnFleetOutcomes({ orgId, deviceId, outcomes: input.outcomes });
  } catch (err) {
    // holdFromOwnFleetOutcomes never throws by contract; this is the backstop.
    console.error('[patchOutcomes] the own-fleet hold evaluation failed', {
      orgId, deviceId, commandType: input.commandType, outcomes: input.outcomes.length, error: err,
    });
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      errorId: 'patch-own-fleet-hold-backstop', orgId, deviceId,
    });
  }
}
