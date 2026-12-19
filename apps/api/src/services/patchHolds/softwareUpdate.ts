import { providerPackageIdSchema, type HoldReasonCode } from '@breeze/shared';
import { findHeld, heldVersionsOf, loadHeldVersions, normalizeHeldVersion, type HeldVersion } from './resolver';

/**
 * Holds on a `software_update` command (#14133, plan W3a Task 5; spec §8.4.3). The device Software
 * tab and the `manage_device_software` AI tool can upgrade a winget package by id outside any patch
 * job; the server applies the same check before queueing.
 *
 *  - `version` set and held (and not confirmed) → refused.
 *  - no `version` and the package has any held version not confirmed → refused: the server cannot
 *    pin the command, and the agent installs whatever winget offers.
 *
 * Installs outside a ring use the defaults (spec §8.5): automatic holds count. A package id that is
 * not a valid provider id can carry no hold. A resolver error throws: nothing is queued unchecked.
 */

export type SoftwareUpdateHoldRefusal = {
  code: 'held_version';
  held: Array<{ packageId: string; version: string; reasonCode: HoldReasonCode; expiresAt: string | null }>;
};

function describe(h: HeldVersion) {
  return {
    packageId: h.packageId,
    version: h.version,
    reasonCode: h.reasonCode,
    expiresAt: h.expiresAt ? h.expiresAt.toISOString() : null,
  };
}

export type SoftwareUpdateHoldCheck = {
  /** Non-null = do not queue. */
  refused: SoftwareUpdateHoldRefusal | null;
  /** Held versions a confirmation let through (for the override audit); empty when none. */
  overridden: string[];
};

export async function checkSoftwareUpdateHolds(input: {
  orgId: string;
  /** The winget id the command would carry; undefined/null = the command names no package id. */
  packageId: string | null | undefined;
  version: string | null | undefined;
  /** Held versions the tech confirmed (the route only; the AI tool never confirms). */
  confirmedVersions?: readonly string[];
}): Promise<SoftwareUpdateHoldCheck> {
  const none: SoftwareUpdateHoldCheck = { refused: null, overridden: [] };
  if (!input.packageId || !providerPackageIdSchema.safeParse(input.packageId).success) return none;
  const key = { provider: 'winget' as const, packageId: input.packageId };
  const index = await loadHeldVersions(input.orgId, [key]);
  const held = heldVersionsOf(index, key);
  if (held.length === 0) return none;

  const confirmed = new Set((input.confirmedVersions ?? []).map(normalizeHeldVersion));
  const version = input.version?.trim() ? input.version : null;
  const blocking = version
    ? [findHeld(index, key, version)].filter((h): h is HeldVersion => h !== null)
    : held;
  const isConfirmed = (h: HeldVersion) => confirmed.has(normalizeHeldVersion(h.version));
  const unconfirmed = blocking.filter((h) => !isConfirmed(h));
  if (unconfirmed.length > 0) return { refused: { code: 'held_version', held: unconfirmed.map(describe) }, overridden: [] };
  return { refused: null, overridden: blocking.filter(isConfirmed).map((h) => h.version) };
}
