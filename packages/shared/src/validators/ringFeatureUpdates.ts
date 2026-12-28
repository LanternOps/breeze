import { z } from 'zod';

/**
 * Update Ring Windows feature-update policy — `patch_policies.feature_updates`.
 *
 * A ring decides whether the devices it covers receive Windows feature
 * releases ("Windows 11, version 25H2"):
 *
 *  - `block` (default): never offered. The agent filters them out of its scan
 *    and the approval evaluator denies any that still arrive. Identical to the
 *    agent's behaviour before this control existed.
 *  - `allow`: the newest release Windows Update offers is reported and goes
 *    through the ring's normal approval rules (a `feature` category override
 *    with auto-approve installs it automatically). Windows only: a
 *    non-Microsoft `feature` patch is always manual (isNonWindowsFeatureUpdate).
 *  - `pin`: only the named release passes; the agent also writes the Windows
 *    Update for Business TargetReleaseVersion policy so Windows itself offers
 *    and holds at that release.
 *
 * The agent parses the same shape (patching.ParseFeatureUpdatePolicy); keep
 * the field names and the product ids in sync.
 */
export const FEATURE_UPDATE_PRODUCTS = ['windows-11', 'windows-10'] as const;
export type FeatureUpdateProduct = (typeof FEATURE_UPDATE_PRODUCTS)[number];

/** A Windows release token: two digits, H, 1 or 2 — e.g. 25H2. */
const RELEASE_TOKEN = /^\d{2}H[12]$/i;

export const ringFeatureUpdatesSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('block') }),
  z.object({ mode: z.literal('allow') }),
  z.object({
    mode: z.literal('pin'),
    product: z.enum(FEATURE_UPDATE_PRODUCTS),
    targetVersion: z
      .string()
      .trim()
      .regex(RELEASE_TOKEN, 'Enter a release like 25H2.')
      .transform((v) => v.toUpperCase()),
  }),
]);

export type RingFeatureUpdates = z.infer<typeof ringFeatureUpdatesSchema>;

export const DEFAULT_RING_FEATURE_UPDATES: RingFeatureUpdates = { mode: 'block' };

/**
 * How Windows Update titles a feature release: the title STARTS with the
 * product (optionally after "Feature update to" / "Upgrade to"), then
 * "version <release>" — "Windows 11, version 24H2", "Feature update to
 * Windows 10, version 22H2 via Enablement Package (KB5015684)". Anchoring at
 * the start keeps everything that merely names a release out: "2026-10
 * Cumulative Update for Windows 11 Version 24H2 …", ".NET Framework 4.8.1 for
 * Windows 11, version 24H2 …". The agent's windowsFeatureUpdateTitlePattern is
 * the same expression; keep them identical.
 */
const WINDOWS_FEATURE_UPDATE_TITLE = /^\s*(?:feature update to |upgrade to )?windows (10|11)\b[^\d]*?\bversion (\d{2}H[12])\b/i;

export function parseWindowsFeatureUpdateTitle(
  title: string,
): { product: FeatureUpdateProduct; version: string } | null {
  const m = WINDOWS_FEATURE_UPDATE_TITLE.exec(title);
  if (!m) return null;
  return { product: `windows-${m[1]}` as FeatureUpdateProduct, version: m[2]!.toUpperCase() };
}

/**
 * What the feature-update gate reads from one patch candidate.
 *
 * `category` is this device's own reported category (or the curated
 * catalog's); null or empty when the device has not reported one. `title` is
 * the effective title, and `titleReported` says whether it is this device's
 * own report (or the curated catalog's) rather than the shared catalog title,
 * which the first device to report the update wrote.
 */
export interface FeatureUpdateGateCandidate {
  source: string;
  category: string | null;
  title: string;
  titleReported: boolean;
}

/**
 * A Windows Update row whose device has not reported its title and has
 * reported either no category or `feature`: nothing this device reported
 * says which release, if any, it is.
 */
function hasNoOwnClassification(patch: FeatureUpdateGateCandidate): boolean {
  return patch.source === 'microsoft' && !patch.titleReported && (!patch.category || patch.category === 'feature');
}

/**
 * Whether a patch candidate is a Windows feature release the ring policy
 * governs: Microsoft source, the agent's `feature` category (WUA Upgrades /
 * Feature Packs) and a release title. A .NET "Feature Pack" has no release
 * token and is left to the ordinary category rules.
 *
 * A row with no category yet (its device has not reported one) may be a
 * feature release: it counts as one when its title is a release title, or
 * when its device has not reported a title (the shared title then decides
 * nothing). A row whose device reported `feature` but no title counts as
 * one too. The policy gate overrides a manual approval, and an unknown
 * category must not carry a release the ring blocks past it. Once the device
 * reports a category other than `feature`, that category decides.
 */
export function isWindowsFeatureUpdateCandidate(patch: FeatureUpdateGateCandidate): boolean {
  if (patch.source !== 'microsoft') return false;
  if (patch.category && patch.category !== 'feature') return false;
  if (hasNoOwnClassification(patch)) return true;
  return parseWindowsFeatureUpdateTitle(patch.title) !== null;
}

/**
 * The ring's feature-update gate for one candidate of a scheduled install:
 *
 *  - `pass`: not a feature release, or the policy allows it;
 *  - `blocked`: a feature release the policy blocks, or off the pinned release;
 *  - `awaiting_device_report`: a Windows Update row whose device has not
 *    reported its title (and reported no category, or `feature`), under a
 *    ring that blocks or pins feature releases. Nothing this device reported
 *    says which release it is, so it waits for the device's next scan.
 *
 * The device's own Install action does not pass through this gate.
 */
export type FeatureUpdateGateVerdict = 'pass' | 'blocked' | 'awaiting_device_report';

export function featureUpdateGate(
  policy: RingFeatureUpdates,
  patch: FeatureUpdateGateCandidate,
): FeatureUpdateGateVerdict {
  if (!isWindowsFeatureUpdateCandidate(patch)) return 'pass';
  if (hasNoOwnClassification(patch)) return policy.mode === 'allow' ? 'pass' : 'awaiting_device_report';
  return featureUpdateAllowed(policy, patch.title) ? 'pass' : 'blocked';
}

/**
 * Whether a patch is a feature update from a platform the ring's
 * feature-update policy does not govern: any non-Microsoft patch with the
 * `feature` category (#13529). In practice that is a macOS major upgrade
 * (macOS 15 → 26); a Linux or third-party row reported as `feature` is
 * treated the same.
 *
 * The block / allow / pin policy above and a Feature Updates category rule
 * were designed for Windows. Until rings get a control for other platforms,
 * such a patch is never auto-approved: the approval evaluator returns
 * "awaiting manual approval" before any category rule or ring-level
 * auto-approve can admit it. An explicit manual approval still installs it.
 *
 * `category` is the effective category (the shared classification, else the
 * device's own report) and is compared case- and whitespace-insensitively.
 * Every Microsoft `feature` patch is excluded, including one that is not a
 * Windows release (a .NET Feature Pack): those keep the ordinary rules.
 */
export function isNonWindowsFeatureUpdate(patch: {
  source?: string | null;
  category?: string | null;
}): boolean {
  return patch.source !== 'microsoft' && typeof patch.category === 'string' && patch.category.trim().toLowerCase() === 'feature';
}

/** The policy decision for one feature-update title. `pin` is an exact product + release match. */
export function featureUpdateAllowed(policy: RingFeatureUpdates, title: string): boolean {
  switch (policy.mode) {
    case 'allow':
      return true;
    case 'pin': {
      const parsed = parseWindowsFeatureUpdateTitle(title);
      return parsed !== null && parsed.product === policy.product && parsed.version === policy.targetVersion.toUpperCase();
    }
    default:
      return false;
  }
}

/**
 * Read a stored `feature_updates` value with a fail-closed fallback: anything
 * that does not parse is `block`. Callers that want to report drift check
 * `parsed.success` themselves via the schema.
 */
export function coerceRingFeatureUpdates(raw: unknown): RingFeatureUpdates {
  const parsed = ringFeatureUpdatesSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_RING_FEATURE_UPDATES;
}
