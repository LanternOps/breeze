import type { HoldOrigin, HoldReasonCode, PatchProvider } from '@breeze/shared';
import { providerKeyString, type ProviderKey } from '../patchOutcomes/providerKey';

/**
 * Pure matching over a loaded held-versions index (#14129, plan W3a, contract C6). No database
 * import, so pure modules (the approval evaluator) can use it; `resolver.ts` loads the index.
 *
 * A version matches a hold exactly after trimming, case-insensitively, the rule the agent applies
 * too (agent/internal/patching/winget_outcome.go `heldVersion`).
 */

export type HeldVersionOrigin = 'partner_auto' | 'partner_manual' | 'advisory';

export type HeldVersion = {
  provider: PatchProvider;
  packageId: string;
  version: string;
  origin: HeldVersionOrigin;
  reasonCode: HoldReasonCode;
  expiresAt: Date | null;
};

/** The origin as the API names it, the words `GET /patches/held-versions` uses. */
export function holdOriginOf(hold: Pick<HeldVersion, 'origin'>): HoldOrigin {
  if (hold.origin === 'partner_auto') return 'auto';
  return hold.origin === 'partner_manual' ? 'manual' : 'advisory';
}

/** Key = `providerKeyString(key)`. A package with no held version has no entry. */
export type HeldVersionIndex = Map<string, HeldVersion[]>;

/** Normalises a version for comparison: trimmed, lower-cased. */
export function normalizeHeldVersion(version: string): string {
  return version.trim().toLowerCase();
}

/** Every held version of one package (empty when none). */
export function heldVersionsOf(index: HeldVersionIndex, key: ProviderKey): HeldVersion[] {
  return index.get(providerKeyString(key)) ?? [];
}

/** The hold on exactly `version` of `key`, or null. A null or blank version is never "held" here. */
export function findHeld(index: HeldVersionIndex, key: ProviderKey, version: string | null): HeldVersion | null {
  if (version === null) return null;
  const wanted = normalizeHeldVersion(version);
  if (wanted === '') return null;
  return heldVersionsOf(index, key).find((h) => normalizeHeldVersion(h.version) === wanted) ?? null;
}

/**
 * The hold that lasts longest among `holds`: one with no expiry wins, else the latest expiry.
 * Used to say "held until" when the device's version is unknown and any held version stops it.
 */
export function longestHold(holds: readonly HeldVersion[]): HeldVersion | null {
  let best: HeldVersion | null = null;
  for (const h of holds) {
    if (best === null) { best = h; continue; }
    if (best.expiresAt === null) continue;
    if (h.expiresAt === null || h.expiresAt.getTime() > best.expiresAt.getTime()) best = h;
  }
  return best;
}

/**
 * Whether THIS device's offered version of a package is held. `version` must be the device's own
 * reported version (`device_patches.available_version`), never the shared `patches` row's. When it
 * is unknown (null or blank), any held version of the package holds it: the server cannot prove
 * the device is not being offered a held one.
 */
export function heldForDevice(
  index: HeldVersionIndex,
  key: ProviderKey,
  version: string | null,
): HeldVersion | null {
  if (version !== null && normalizeHeldVersion(version) !== '') return findHeld(index, key, version);
  return longestHold(heldVersionsOf(index, key));
}
