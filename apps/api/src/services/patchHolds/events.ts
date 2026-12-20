import type { HoldReasonCode, PatchProvider } from '@breeze/shared';

/**
 * The one place a hold change becomes an event (#14129, plan W3a Task 7; spec §7.5).
 *
 * `patch.version_held` / `patch.version_released` are event types added by the W3a Task 2 follow-up
 * (the automatic own-fleet hold), which owns `services/eventBus.ts`. Until it lands this is a logged
 * no-op, so every caller already goes through the function the follow-up wires to `publishEvent`.
 * It never throws: an event is a notification, and a hold or release has already committed.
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
  /** The user who held or released the version; null for an automatic hold. */
  actorUserId: string | null;
};

export const VERSION_HOLD_EVENT_TYPES = {
  held: 'patch.version_held',
  released: 'patch.version_released',
} as const satisfies Record<VersionHoldEventKind, string>;

export async function publishVersionHoldEvent(kind: VersionHoldEventKind, event: VersionHoldEvent): Promise<void> {
  console.info('[patchHolds] event not yet published (wired by the W3a Task 2 follow-up)', {
    type: VERSION_HOLD_EVENT_TYPES[kind],
    partnerId: event.partnerId,
    provider: event.provider,
    packageId: event.packageId,
    version: event.version,
    origin: event.origin,
    reasonCode: event.reasonCode,
  });
}
