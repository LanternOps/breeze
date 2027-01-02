import { agentSupportsPatchOutcomes, providerVersionSchema, type HoldOrigin, type HoldReasonCode } from '@breeze/shared';
import { patchProviderKey, type ProviderKey } from './providerKey';
import {
  findHeld,
  heldVersionsOf,
  loadHeldVersions,
  longestHold,
  normalizeHeldVersion,
  type HeldVersion,
  type HeldVersionIndex,
} from '../patchHolds/resolver';
import { holdOriginOf } from '../patchHolds/match';

/**
 * One `install_patches` payload builder for every creator (#14129, plan W2a Task 8, contract C6):
 * the patch job executor, the device-tab install route and CVE remediation (#14577).
 *
 * For a verifiable winget ref it adds only `expectedVersion`, `restoreOnMissing` and, when the
 * package has held versions, `heldVersions` (below). It adds
 * `outcomeVerification: 1` at the top level only when the device's agent can verify outcomes
 * (`agentSupportsPatchOutcomes`).
 *
 * It never creates, rewrites or normalises a ref's identity: `id`, `source`, `externalId` and
 * `packageId` go out exactly as the caller computed them, null and a `winget:` prefix included.
 * The package id an install sends must be the one THIS device reported, never one derived from the
 * shared `patches` row, which other tenants' devices write. `expectedVersion` obeys the same rule:
 * the caller passes only this device's own reported version, or null.
 *
 * Every key of `base` passes through unchanged. A ref with no provider key (Windows Update,
 * Chocolatey, Homebrew, Linux, a malformed winget id) gets nothing added.
 *
 * Holds (W3a, #14133). For each winget ref the partner's held versions are read once
 * (`loadHeldVersions`, automatic holds only when `followAutomaticHolds`):
 *   1. the ref's `expectedVersion` (THIS device's offered version) is held and not confirmed →
 *      refused `held_version`;
 *   2. the package has any held version left after confirmations and the agent cannot check holds
 *      itself (`agentSupportsPatchOutcomes`) → refused `agent_too_old_for_held_package` (spec §6.4);
 *   3. otherwise the ref carries `heldVersions`: every held version of the package minus a
 *      confirmed one (omitted when empty). The agent compares the version winget offers at install
 *      time against it and skips a held one.
 * Any refusal makes the whole decision `ok: false`; the caller decides what to do (skip those
 * patches, answer 409). A confirmed version is recorded on the payload as `confirmedHeld`, and
 * automatic holds switched off as `followAutomaticHolds: false` (both server-only, the agent
 * ignores them), so the delivery re-check (installPatchesRevalidation.ts) reads holds the way the
 * payload was built. A resolver error throws: no install goes out
 * unchecked. This helper only adds `heldVersions` and `confirmedHeld`; it never changes identity.
 */

export type InstallPatchRefInput = {
  patchId: string;
  source: string;
  externalId: string | null;
  title: string | null;
  /** Sent only when the key is present on the input (the device route sends it only beside a restore point). */
  category?: string | null;
  /**
   * The package id THIS device reported, passed through untouched (null included). Sent only when
   * the key is present on the input.
   */
  packageId?: string | null;
  /** THIS device's own reported version (`device_patches.available_version`), never the shared row's. */
  expectedVersion: string | null;
};

export type InstallPayloadDecision =
  | { ok: true; payload: Record<string, unknown> }
  | {
      ok: false;
      refused: InstallPayloadRefusal[];
    };

export type InstallPayloadRefusal = {
  patchId: string;
  reason: 'held_version' | 'agent_too_old_for_held_package';
  /** The provider package id the hold names. */
  packageId: string;
  /** The held version for `held_version`; this device's offered version (or null) otherwise. */
  version: string | null;
  reasonCode: HoldReasonCode;
  origin: HoldOrigin;
  /** ISO; null = held until released. */
  expiresAt: string | null;
};

export type BuildInstallPatchesPayloadInput = {
  orgId: string;
  agentVersion: string | null;
  refs: InstallPatchRefInput[];
  /** patchJobId, patchIds, restorePoint, evaluationRingId … Must not carry `patches`. */
  base: Record<string, unknown>;
  /** Default true. */
  restoreOnMissing?: boolean;
  /** Default true. False = only manual holds stop the install (the ring's `hold_failing_versions`). */
  followAutomaticHolds?: boolean;
  /** Held versions a technician confirmed for this install, per patch (device route, one-off). */
  confirmedHeld?: Array<{ patchId: string; version: string }>;
  /** Held versions the caller already read for this org and these packages; read here when absent. */
  heldIndex?: HeldVersionIndex;
};

function buildRef(
  ref: InstallPatchRefInput,
  restoreOnMissing: boolean,
  heldVersions: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: ref.patchId,
    source: ref.source,
    externalId: ref.externalId,
    title: ref.title,
  };
  if ('packageId' in ref) out.packageId = ref.packageId;
  if ('category' in ref) out.category = ref.category;

  // The provider key only decides whether the ref is a verifiable winget package; nothing from it
  // is written into the ref.
  if (!patchProviderKey({ source: ref.source, externalId: ref.externalId })) return out;

  // A version that fails validation would be echoed back in the result and make ingestion drop the
  // whole outcome entry, so it is not sent. The agent installs the version it reads itself.
  if (ref.expectedVersion !== null && providerVersionSchema.safeParse(ref.expectedVersion).success) {
    out.expectedVersion = ref.expectedVersion;
  }
  out.restoreOnMissing = restoreOnMissing;
  if (heldVersions.length > 0) out.heldVersions = [...heldVersions];
  return out;
}

function iso(date: Date | null): string | null {
  return date ? date.toISOString() : null;
}

type RefJudgement =
  | { refused: InstallPayloadRefusal }
  | { heldVersions: string[]; confirmed: Array<{ patchId: string; version: string }> };

function judgeRef(
  ref: InstallPatchRefInput,
  key: ProviderKey,
  index: HeldVersionIndex,
  confirmedForRef: ReadonlySet<string>,
  agentChecksHolds: boolean,
): RefJudgement {
  const held = heldVersionsOf(index, key);
  if (held.length === 0) return { heldVersions: [], confirmed: [] };

  const isConfirmed = (h: HeldVersion) => confirmedForRef.has(normalizeHeldVersion(h.version));
  const hit = findHeld(index, key, ref.expectedVersion);
  if (hit && !isConfirmed(hit)) {
    return {
      refused: {
        patchId: ref.patchId,
        reason: 'held_version',
        packageId: hit.packageId,
        version: hit.version,
        reasonCode: hit.reasonCode,
        origin: holdOriginOf(hit),
        expiresAt: iso(hit.expiresAt),
      },
    };
  }

  const remaining = held.filter((h) => !isConfirmed(h));
  const confirmed = held.filter(isConfirmed).map((h) => ({ patchId: ref.patchId, version: h.version }));
  if (remaining.length > 0 && !agentChecksHolds) {
    // The agent cannot compare what winget offers against the list, and the server's idea of the
    // version may be stale: send nothing rather than risk a held version (spec §6.4).
    const representative = longestHold(remaining)!;
    return {
      refused: {
        patchId: ref.patchId,
        reason: 'agent_too_old_for_held_package',
        packageId: representative.packageId,
        version: ref.expectedVersion,
        reasonCode: representative.reasonCode,
        origin: holdOriginOf(representative),
        expiresAt: iso(representative.expiresAt),
      },
    };
  }
  return { heldVersions: remaining.map((h) => h.version), confirmed };
}

export async function buildInstallPatchesPayload(
  input: BuildInstallPatchesPayloadInput,
): Promise<InstallPayloadDecision> {
  const restoreOnMissing = input.restoreOnMissing ?? true;
  const agentChecksHolds = agentSupportsPatchOutcomes(input.agentVersion);

  const keyed = input.refs.map((ref) => ({
    ref,
    key: patchProviderKey({ source: ref.source, externalId: ref.externalId }),
  }));
  const keys = keyed.flatMap(({ key }) => (key ? [key] : []));
  const index: HeldVersionIndex = input.heldIndex ?? (keys.length > 0
    ? await loadHeldVersions(input.orgId, keys, { includeAutomatic: input.followAutomaticHolds ?? true })
    : new Map());

  const confirmedByPatch = new Map<string, Set<string>>();
  for (const c of input.confirmedHeld ?? []) {
    const set = confirmedByPatch.get(c.patchId) ?? new Set<string>();
    set.add(normalizeHeldVersion(c.version));
    confirmedByPatch.set(c.patchId, set);
  }

  const refused: InstallPayloadRefusal[] = [];
  const confirmedHeld: Array<{ patchId: string; version: string }> = [];
  const patches: Record<string, unknown>[] = [];
  for (const { ref, key } of keyed) {
    if (!key) {
      patches.push(buildRef(ref, restoreOnMissing, []));
      continue;
    }
    const judgement = judgeRef(ref, key, index, confirmedByPatch.get(ref.patchId) ?? new Set(), agentChecksHolds);
    if ('refused' in judgement) {
      refused.push(judgement.refused);
      continue;
    }
    confirmedHeld.push(...judgement.confirmed);
    patches.push(buildRef(ref, restoreOnMissing, judgement.heldVersions));
  }
  if (refused.length > 0) return { ok: false, refused };

  const payload: Record<string, unknown> = { ...input.base, patches };
  if (confirmedHeld.length > 0) payload.confirmedHeld = confirmedHeld;
  // Server-only, like `confirmedHeld`: the delivery re-check must read holds the way this payload
  // was built, or a ring with automatic holds switched off would have every install cancelled.
  if (input.followAutomaticHolds === false && keys.length > 0) payload.followAutomaticHolds = false;
  if (agentChecksHolds) {
    payload.outcomeVerification = 1;
  }
  return { ok: true, payload };
}
