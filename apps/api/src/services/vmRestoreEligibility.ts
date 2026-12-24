import { vmRestoreRefusal, type VmRestoreRefusal } from '@breeze/shared';
import { resolveSnapshotPlatform } from './bareMetalRebuildSchemas';

/** Why a backup_snapshots row cannot become a virtual machine (null: it can). */
export function snapshotVmRestoreRefusal(
  snapshot: { backupType?: string | null; metadata?: unknown; layoutManifest?: unknown },
  engine: 'hyperv' | 'rebuild',
): VmRestoreRefusal | null {
  const kind = (snapshot.metadata as { backupKind?: unknown } | null | undefined)?.backupKind;
  return vmRestoreRefusal({
    backupType: snapshot.backupType,
    backupKind: typeof kind === 'string' ? kind : null,
    layoutPlatform: resolveSnapshotPlatform(snapshot.layoutManifest),
  }, engine);
}
