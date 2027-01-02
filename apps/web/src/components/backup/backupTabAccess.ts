import type { PermissionAction, PermissionResource } from '@breeze/shared';
import type { BackupTab } from './BackupTabStrip';

type Can = (resource: PermissionResource, action: PermissionAction) => boolean;

/** Tabs whose reads ask for backup:read. */
const BACKUP_READ_TABS: ReadonlySet<BackupTab> = new Set(['profiles', 'snapshots', 'restore', 'recovery-bootstrap']);
/** Tabs whose reads ask for organizations:read. */
const ORG_READ_TABS: ReadonlySet<BackupTab> = new Set(['mssql', 'encryption']);

/**
 * Whether the role can read a tab at all, by the permission its routes ask for.
 * The other tabs ask for organizations:read, or for backup:read from a user of
 * an organization, who reads its own (`requireOrgReadOrOwnOrgRead`). Leave
 * `ownOrganization` out where the scope is not known: the server decides then.
 */
export function mayReadTab(tab: BackupTab, can: Can, ownOrganization = true): boolean {
  if (BACKUP_READ_TABS.has(tab)) return can('backup', 'read');
  if (ORG_READ_TABS.has(tab)) return can('organizations', 'read');
  // Its restore asks for backup:read whoever asks, its machines for organizations:read.
  if (tab === 'hyperv') return can('backup', 'read') || can('organizations', 'read');
  return can('organizations', 'read') || (ownOrganization && can('backup', 'read'));
}
