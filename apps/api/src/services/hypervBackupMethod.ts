/**
 * The Hyper-V backup method a device's backup policy asks for, and the payload
 * fields that select it (#13125 W07a).
 *
 * One reader for the scheduled worker, the on-demand route and the AI tool, so
 * a profile-linked policy behaves the same everywhere: a profile link reads
 * the profile's Hyper-V selection (as resolved into `selectionSpecs`), a custom
 * link reads the settings row's `targets`.
 *
 * The payload fields are emitted only when the method is `checkpoint` AND the
 * BACKUP_HYPERV_CHECKPOINT rollout flag allows the device's organization.
 * Otherwise nothing is added and the agent runs today's export method; the
 * helper capability gate (backupWriteHelperGate) then refuses a checkpoint
 * payload to a helper that cannot run it.
 */
import { HYPERV_BACKUP_METHODS, type HypervBackupMethod } from '@breeze/shared';
import { hypervCheckpointEnabledForOrg } from './backupHypervCheckpointFlag';
import type { BackupSelectionSpec } from './featureConfigResolver';

export type HypervMethodFields = {
  method: HypervBackupMethod;
  crashConsistentFallback: boolean;
};

export type HypervMethodPayload = { backupMethod: 'checkpoint'; allowCrashConsistent?: true };

const EXPORT_FIELDS: HypervMethodFields = { method: 'export', crashConsistentFallback: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads `method` and `crashConsistentFallback` from Hyper-V targets; anything invalid reads as export. */
export function hypervMethodFromTargets(targets: unknown): HypervMethodFields {
  if (!isRecord(targets)) return EXPORT_FIELDS;
  const method = (HYPERV_BACKUP_METHODS as readonly unknown[]).includes(targets.method)
    ? (targets.method as HypervBackupMethod)
    : 'export';
  return { method, crashConsistentFallback: targets.crashConsistentFallback === true };
}

export function hypervMethodFromResolvedConfig(
  resolved: {
    settings: { targets: unknown; backupProfileId?: string | null } | null;
    selectionSpecs: BackupSelectionSpec[] | null;
  } | null,
): HypervMethodFields {
  if (!resolved) return EXPORT_FIELDS;
  // A profile link reads only the profile: the settings row of a profile link
  // can hold a stale custom-link value, and a broken profile link must not
  // fall through to it.
  if (resolved.selectionSpecs || resolved.settings?.backupProfileId) {
    const spec = resolved.selectionSpecs?.find((s) => s.backupMode === 'hyperv');
    return spec ? hypervMethodFromTargets(spec.targets) : EXPORT_FIELDS;
  }
  return hypervMethodFromTargets(resolved.settings?.targets);
}

/**
 * Payload fields for a `hyperv_backup` command: `{}` unless the method is
 * `checkpoint` and the rollout flag allows `orgId` (`null` = no organization,
 * allowed only when the flag is `on`).
 */
const loggedDowngradedOrgs = new Set<string>();

export function hypervMethodPayload(
  fields: HypervMethodFields,
  orgId: string | null,
): HypervMethodPayload | Record<string, never> {
  if (fields.method !== 'checkpoint') return {};
  if (!hypervCheckpointEnabledForOrg(orgId)) {
    // By design the export method runs instead (no failed job), but say so
    // once per organization and process so the downgrade is visible.
    const key = orgId ?? '(no organization)';
    if (!loggedDowngradedOrgs.has(key)) {
      loggedDowngradedOrgs.add(key);
      console.info(
        `[backup-hyperv] A backup policy for org ${key} asks for the checkpoint method, but BACKUP_HYPERV_CHECKPOINT does not allow it; running the export method`,
      );
    }
    return {};
  }
  return fields.crashConsistentFallback
    ? { backupMethod: 'checkpoint', allowCrashConsistent: true }
    : { backupMethod: 'checkpoint' };
}
