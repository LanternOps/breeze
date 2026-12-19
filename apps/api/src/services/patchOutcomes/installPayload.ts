import { agentSupportsPatchOutcomes, providerVersionSchema } from '@breeze/shared';
import { patchProviderKey } from './providerKey';

/**
 * One `install_patches` payload builder for every creator (#14129, plan W2a Task 8, contract C6):
 * the patch job executor, the device-tab install route, and (later) CVE remediation.
 *
 * For a verifiable winget ref it adds only `expectedVersion` and `restoreOnMissing`. It adds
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
 * Holds arrive in W3a: `followAutomaticHolds` and `confirmedHeld` are accepted now so the contract
 * is stable, and ignored. In this wave the helper never refuses.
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
      refused: Array<{
        patchId: string;
        reason: 'held_version' | 'agent_too_old_for_held_package';
        packageId: string;
        version: string | null;
        expiresAt: string | null;
      }>;
    };

export type BuildInstallPatchesPayloadInput = {
  orgId: string;
  agentVersion: string | null;
  refs: InstallPatchRefInput[];
  /** patchJobId, patchIds, restorePoint, evaluationRingId … Must not carry `patches`. */
  base: Record<string, unknown>;
  /** Default true. */
  restoreOnMissing?: boolean;
  /** Default true. Read by W3a; ignored in this wave. */
  followAutomaticHolds?: boolean;
  /** Read by W3a; ignored in this wave. */
  confirmedHeld?: Array<{ patchId: string; version: string }>;
};

function buildRef(ref: InstallPatchRefInput, restoreOnMissing: boolean): Record<string, unknown> {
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
  return out;
}

export async function buildInstallPatchesPayload(
  input: BuildInstallPatchesPayloadInput,
): Promise<InstallPayloadDecision> {
  const restoreOnMissing = input.restoreOnMissing ?? true;
  const payload: Record<string, unknown> = {
    ...input.base,
    patches: input.refs.map((ref) => buildRef(ref, restoreOnMissing)),
  };
  if (agentSupportsPatchOutcomes(input.agentVersion)) {
    payload.outcomeVerification = 1;
  }
  return { ok: true, payload };
}
