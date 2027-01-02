import { providerPackageIdSchema, type HoldOrigin, type HoldReasonCode } from '@breeze/shared';
import { heldVersionsOf, loadHeldVersions, normalizeHeldVersion, type HeldVersion } from './resolver';
import { holdOriginOf } from './match';

/**
 * Holds on a `software_update` command (#14133, plan W3a Task 5; spec §8.4.3). The device Software
 * tab and the `manage_device_software` AI tool can upgrade a winget package by id outside any patch
 * job; the server applies the same check before queueing.
 *
 *  - The package has any held version (for this device's partner) that is not confirmed → refused,
 *    whether or not the caller pinned a version and whether or not the pin itself is held. The
 *    server cannot guarantee which version the agent ends on: after a pinned attempt fails, the
 *    agent's Windows chain retries an unpinned `winget upgrade --id <pkg>`
 *    (agent/internal/remote/tools/software_update.go `buildWindowsUpdateAttempts`), which installs
 *    whatever winget offers, held or not. So every request follows the "version unknown" rule.
 *  - The only way through is confirming every held version of the package (the route's audited
 *    `confirmHeld`); the AI tool never confirms.
 *
 * Installs outside a ring use the defaults (spec §8.5): automatic holds count. A package id that is
 * not a valid provider id can carry no hold. A resolver error throws: nothing is queued unchecked.
 */

export type SoftwareUpdateHoldRefusal = {
  code: 'held_version';
  held: Array<{ packageId: string; version: string; reasonCode: HoldReasonCode; origin: HoldOrigin; expiresAt: string | null }>;
};

function describe(h: HeldVersion) {
  return {
    packageId: h.packageId,
    version: h.version,
    reasonCode: h.reasonCode,
    origin: holdOriginOf(h),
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
  /** The caller's pin. Recorded by callers, deliberately not trusted here (see the module comment). */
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

  // Every held version blocks, pin or no pin (see the module comment): the pin is not what decides
  // which version the agent ends on.
  const confirmed = new Set((input.confirmedVersions ?? []).map(normalizeHeldVersion));
  const isConfirmed = (h: HeldVersion) => confirmed.has(normalizeHeldVersion(h.version));
  const unconfirmed = held.filter((h) => !isConfirmed(h));
  if (unconfirmed.length > 0) return { refused: { code: 'held_version', held: unconfirmed.map(describe) }, overridden: [] };
  return { refused: null, overridden: held.map((h) => h.version) };
}
