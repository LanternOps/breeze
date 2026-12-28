import type { PermissionAction, PermissionResource } from '@breeze/shared';
import type { BackupTab } from './BackupTabStrip';

type Can = (resource: PermissionResource, action: PermissionAction) => boolean;

/** Tabs whose reads ask for backup:read. */
const BACKUP_READ_TABS: ReadonlySet<BackupTab> = new Set(['profiles', 'snapshots', 'restore', 'recovery-bootstrap']);
/** Tabs whose reads ask for organizations:read. */
const ORG_READ_TABS: ReadonlySet<BackupTab> = new Set(['mssql', 'encryption']);

/**
 * Whether the role can read a tab at all, by the permission its routes ask for.
 * The other tabs admit either permission; the server decides the rest.
 */
export function mayReadTab(tab: BackupTab, can: Can): boolean {
  if (BACKUP_READ_TABS.has(tab)) return can('backup', 'read');
  if (ORG_READ_TABS.has(tab)) return can('organizations', 'read');
  return can('backup', 'read') || can('organizations', 'read');
}
