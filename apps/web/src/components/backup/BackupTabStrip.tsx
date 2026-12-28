import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { usePageHistory } from '@/lib/usePageHistory';
import type { FeatureKey } from '@breeze/shared';
import { panIntoView } from '@/lib/scrollWithin';
import { cn } from '@/lib/utils';
import { useHashState } from '@/lib/useHashState';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import MaturityBadge from '../shared/MaturityBadge';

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

function renderTabBadge(tab: BackupTab) {
  const feature = TAB_FEATURE[tab];
  return feature ? <MaturityBadge feature={feature} /> : null;
}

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

/** The tab in the URL hash, and the tabs on offer. */
export function useBackupTab() {
  usePageHistory();
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [hashTab, setHashTab] = useHashState<BackupTab>('overview', tabFromHash);
  const encryption = useFeatureAvailable('backup_client_encryption');
  const visibleTabs = useMemo(
    () => (encryption.available ? ALL_TABS : ALL_TABS.filter((tab) => tab !== ENCRYPTION_TAB)),
    [encryption.available],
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

export function BackupTabStrip({ activeTab, visibleTabs, selectTab }: ReturnType<typeof useBackupTab>) {
  const { t } = useTranslation('backup');
  const activeRef = useRef<HTMLButtonElement>(null);
  // On a narrow screen a link can open a tab that lies outside the strip.
  useEffect(() => {
    if (activeRef.current) panIntoView(activeRef.current);
  }, [activeTab, visibleTabs]);
  return (
    <div data-testid="backup-tabs" className="flex gap-1 overflow-x-auto border-b">
      {visibleTabs.map((tab) => (
        <button
          key={tab}
          ref={activeTab === tab ? activeRef : undefined}
          type="button"
          onClick={() => selectTab(tab)}
          className={cn(
            'flex shrink-0 items-center gap-1.5 border-b-2 px-4 py-2 text-sm font-medium transition-colors',
            activeTab === tab
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          )}
        >
          {tabLabel(tab, t)}
          {renderTabBadge(tab)}
        </button>
      ))}
    </div>
  );
}
