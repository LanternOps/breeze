import { useCallback, useMemo, type ReactNode } from 'react';
import { Archive, Camera, Database, KeyRound, LayoutDashboard, LifeBuoy, Monitor, RotateCcw, ShieldCheck, SlidersHorizontal, Timer, type LucideIcon } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { usePageHistory } from '@/lib/usePageHistory';
import type { FeatureKey } from '@breeze/shared';
import { useHashState } from '@/lib/useHashState';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import { useJwtClaims } from '../../lib/authScope';
import { hasPermission, usePermissions } from '../../lib/permissions';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PermissionsRegion } from '../shared/states/PermissionsRegion';
import { mayReadTab } from './backupTabAccess';

export type BackupTab = 'overview' | 'verification' | 'profiles' | 'snapshots' | 'restore' | 'mssql' | 'hyperv' | 'vault' | 'sla' | 'encryption' | 'recovery-bootstrap';

export const ALL_TABS: BackupTab[] = ['overview', 'verification', 'profiles', 'snapshots', 'restore', 'mssql', 'hyperv', 'vault', 'sla', 'encryption', 'recovery-bootstrap'];

/** The name of a tab: the words of the heading or the kind it stands for, where one exists. */
export function tabLabel(tab: BackupTab, t: TFunction<'backup'>): string {
  switch (tab) {
    case 'overview': return t('backupTabs.overview');
    case 'verification': return t('backupTabs.verification');
    case 'profiles': return t('backupTabs.profiles');
    case 'snapshots': return t('snapshotBrowser.snapshots');
    case 'restore': return t('backupTabs.restore');
    case 'mssql': return t('backupJobList.kind.mssql');
    case 'hyperv': return t('backupJobList.kind.hyperv');
    case 'vault': return t('backupTabs.vault');
    case 'sla': return t('backupTabs.sla');
    case 'encryption': return t('backupTabs.encryption');
    case 'recovery-bootstrap': return t('recoveryBootstrapTab.recoveryBootstrap');
  }
}

/** Tabs whose feature carries the Beta label. Tabs without a registry key carry none. */
const TAB_FEATURE: Partial<Record<BackupTab, FeatureKey>> = {
  mssql: 'backup_mssql',
  hyperv: 'backup_hyperv',
  'recovery-bootstrap': 'backup_bare_metal',
  sla: 'backup_sla',
  vault: 'backup_local_vault',
};

function isValidTab(hash: string): hash is BackupTab {
  return ALL_TABS.includes(hash as BackupTab);
}

// The restore tab's hash can carry a `?snapshot=…&paths=…` query (#6456), and a
// list keeps its filter and the open row behind an `&`: only what is before counts.
function tabFromHash(hash: string): BackupTab | undefined {
  const base = hash.split(/[?&]/)[0]!;
  return isValidTab(base) ? base : undefined;
}

// Client-side encryption is a hidden feature in the feature maturity registry:
// its tab is offered only while the server previews it.
export const ENCRYPTION_TAB: BackupTab = 'encryption';

/**
 * The tab in the URL hash, and the tabs on offer to this person. A tab waits
 * until it is known that they can read it, so that none goes away. A link can
 * open a tab that is not among them: the page then says that access is missing.
 */
export function useBackupTab() {
  usePageHistory();
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [hashTab, setHashTab] = useHashState<BackupTab>('overview', tabFromHash);
  const encryption = useFeatureAvailable('backup_client_encryption');
  const { permissions } = usePermissions();
  const jwt = useJwtClaims();
  const ownOrganization = jwt.status === 'resolved' && jwt.claims.scope === 'organization';
  const visibleTabs = useMemo(
    () => ALL_TABS.filter((tab) =>
      (encryption.available || tab !== ENCRYPTION_TAB)
      && mayReadTab(tab, (resource, action) => hasPermission(permissions, resource, action), ownOrganization)),
    [encryption.available, permissions, ownOrganization],
  );
  // A #encryption deep link while the feature is hidden lands on the overview
  // (as an unknown hash would). Until /config settles it stays put, so a
  // previewed deep link does not flash the overview first.
  const activeTab: BackupTab =
    hashTab === ENCRYPTION_TAB && encryption.settled && !encryption.available ? 'overview' : hashTab;
  const selectTab = useCallback((tab: BackupTab) => {
    setHashTab(tab);
    window.location.hash = tab === 'overview' ? '' : tab;
  }, [setHashTab]);
  return { activeTab, visibleTabs, selectTab };
}

const TAB_ICON: Record<BackupTab, LucideIcon> = {
  overview: LayoutDashboard,
  verification: ShieldCheck,
  profiles: SlidersHorizontal,
  snapshots: Camera,
  restore: RotateCcw,
  mssql: Database,
  hyperv: Monitor,
  vault: Archive,
  sla: Timer,
  encryption: KeyRound,
  'recovery-bootstrap': LifeBuoy,
};

const TAB_PREFIX = 'backup-tab-';

export function BackupTabStrip({ activeTab, visibleTabs, selectTab }: ReturnType<typeof useBackupTab>) {
  const { t } = useTranslation(['backup', 'common']);
  const { permissions } = usePermissions();
  const none = visibleTabs.length === 0;
  if (none && permissions) return null;
  return (
    <PermissionsRegion label={t('common:nav.deviceBackup')} pending={none} rows={1} testId="backup-tabs">
      <div data-testid="backup-tabs">
        <OverflowTabs
          tabs={visibleTabs.map((id) => {
            const Icon = TAB_ICON[id];
            return { id, label: tabLabel(id, t), icon: <Icon className="h-4 w-4" aria-hidden="true" />, feature: TAB_FEATURE[id] };
          })}
          activeTab={activeTab}
          onTabChange={(id) => selectTab(id as BackupTab)}
          testIdPrefix={TAB_PREFIX}
          ariaLabel={t('common:nav.deviceBackup')}
          mobileMode="scroll"
        />
      </div>
    </PermissionsRegion>
  );
}

/** What the open tab shows, tied to its tab; without that tab in the strip there is none to tie it to. */
export function BackupTabPanel({ activeTab, visibleTabs, children }: { activeTab: BackupTab; visibleTabs: readonly BackupTab[]; children: ReactNode }) {
  const tied = visibleTabs.includes(activeTab)
    ? { role: 'tabpanel', id: overflowPanelId(activeTab, TAB_PREFIX), 'aria-labelledby': overflowTabId(activeTab, TAB_PREFIX) }
    : {};
  return (
    <div {...tied} className="space-y-6">
      {children}
    </div>
  );
}
