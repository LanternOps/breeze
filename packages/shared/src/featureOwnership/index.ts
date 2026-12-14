import type { HiddenFeatureKey } from '../featureMaturity';
import type { HiddenFeatureOwnership } from './types';
import { ownership as assetCircuits } from './asset_circuits';
import { ownership as backupClientEncryption } from './backup_client_encryption';
import { ownership as backupInstantBoot } from './backup_instant_boot';
import { ownership as backupVmRestoreNew } from './backup_vm_restore_new';
import { ownership as c2cBackup } from './c2c_backup';
import { ownership as deviceCompare } from './device_compare';
import { ownership as deviceListV2 } from './device_list_v2';
import { ownership as hpWarrantyCollection } from './hp_warranty_collection';
import { ownership as remoteMultiMonitor } from './remote_multi_monitor';
import { ownership as sessionRecording } from './session_recording';

export type { HiddenFeatureOwnership } from './types';

/** One manifest per hidden key. Each owning change edits its own file, never this index. */
export const HIDDEN_FEATURE_OWNERSHIP: Readonly<Record<HiddenFeatureKey, HiddenFeatureOwnership>> = Object.freeze({
  c2c_backup: c2cBackup,
  device_compare: deviceCompare,
  session_recording: sessionRecording,
  asset_circuits: assetCircuits,
  backup_client_encryption: backupClientEncryption,
  backup_vm_restore_new: backupVmRestoreNew,
  backup_instant_boot: backupInstantBoot,
  hp_warranty_collection: hpWarrantyCollection,
  remote_multi_monitor: remoteMultiMonitor,
  device_list_v2: deviceListV2,
});

/** Tool name → hidden key, built once from every manifest's aiTools (enforced or not). */
export const AI_TOOL_FEATURE: ReadonlyMap<string, HiddenFeatureKey> = new Map(
  Object.values(HIDDEN_FEATURE_OWNERSHIP).flatMap((manifest) =>
    manifest.aiTools.map((tool) => [tool, manifest.key] as const),
  ),
);

function pathSegments(path: string): string[] {
  const pathname = path.split(/[?#]/, 1)[0] ?? '';
  return pathname.split('/').filter((segment) => segment !== '');
}

/** `path` equals `pattern` or lies below it; a `:name` pattern segment matches any one segment. */
function underPattern(pathParts: readonly string[], pattern: string): boolean {
  const patternParts = pathSegments(pattern);
  if (patternParts.length === 0 || pathParts.length < patternParts.length) return false;
  return patternParts.every((part, i) => part.startsWith(':') || part === pathParts[i]);
}

/** Same as hiddenFeatureForWebPath, over the given manifests (tests pass fixtures). */
export function hiddenFeatureForWebPathIn(
  path: string,
  manifests: readonly Pick<HiddenFeatureOwnership, 'key' | 'webPaths'>[],
): HiddenFeatureKey | undefined {
  const parts = pathSegments(path);
  if (parts.length === 0) return undefined;
  for (const manifest of manifests) {
    if (manifest.webPaths.some((pattern) => underPattern(parts, pattern))) return manifest.key;
  }
  return undefined;
}

/** The hidden key whose webPaths contain `path` (pathname only; hash and query stripped). */
export function hiddenFeatureForWebPath(path: string): HiddenFeatureKey | undefined {
  return hiddenFeatureForWebPathIn(path, Object.values(HIDDEN_FEATURE_OWNERSHIP));
}
