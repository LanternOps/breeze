import type { HoldReasonCode, PatchProvider } from '@breeze/shared';
import { publishEvent } from '../eventBus';
import { captureException } from '../sentry';

/**
 * The one place a hold change becomes an event (#14129, plan W3a Tasks 2 and 7; spec §7.5).
 *
 * A hold belongs to a partner, not to an org, and the bus is org-keyed: the event routes on the
 * partner id, as a partner-wide Wisp grant does (`services/eventBus.ts`, `wisp.grant.*`). The payload
 * carries ids, the package and version, the reason and the expiry; never the device counts or a
 * technician's note, which only partner-wide callers may read.
 *
 * Callers publish only after the hold or release has committed: the automatic hold once its own
 * transaction has returned (`ownFleet.ts`), the route through `runAfterDbContextCommit`. It never
 * throws: an event is a notification, and the change it announces is already on record.
 */

export type VersionHoldEventKind = 'held' | 'released';

export type VersionHoldEvent = {
  partnerId: string;
  provider: PatchProvider;
  packageId: string;
  version: string;
  origin: 'auto' | 'manual';
  reasonCode: HoldReasonCode;
  expiresAt: Date | null;
  /** The one org the hold applies to; null for every org under the partner. */
  limitedToOrgId: string | null;
  /** The user who held or released the version; null for an automatic hold. */
  actorUserId: string | null;
};

export const VERSION_HOLD_EVENT_TYPES = {
  held: 'patch.version_held',
  released: 'patch.version_released',
} as const satisfies Record<VersionHoldEventKind, string>;

const SOURCE = 'patchHolds';

export async function publishVersionHoldEvent(kind: VersionHoldEventKind, event: VersionHoldEvent): Promise<void> {
  const type = VERSION_HOLD_EVENT_TYPES[kind];
  try {
    await publishEvent(type, event.partnerId, {
      partnerId: event.partnerId,
      provider: event.provider,
      packageId: event.packageId,
      version: event.version,
      origin: event.origin,
      reasonCode: event.reasonCode,
      expiresAt: event.expiresAt ? event.expiresAt.toISOString() : null,
      limitedToOrgId: event.limitedToOrgId,
      actorUserId: event.actorUserId,
    }, SOURCE, {
      priority: kind === 'held' ? 'high' : 'normal',
      ...(event.actorUserId ? { userId: event.actorUserId } : {}),
    });
  } catch (err) {
    console.error(`[patchHolds] publishing ${type} failed; the hold change is already recorded`, {
      partnerId: event.partnerId, provider: event.provider, packageId: event.packageId, version: event.version,
      error: err,
    });
    // Not retried: the change is on record, and the next change to the hold publishes again.
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      errorId: 'patch-version-hold-event-publish-failed',
      eventType: type,
      partnerId: event.partnerId,
    });
  }
}
