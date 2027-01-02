import { AlertTriangle } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { usePermissions } from '@/lib/permissions';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { type AttentionItem, attentionIconMap, formatTime, localizeIsoTimestamps } from './backupDashboardHelpers';
import { BackupFailureCategoryHint } from './BackupFailureCategoryBadge';
import { DeviceNameLink } from './DeviceNameLink';
import '../../lib/i18n';

/** A failing device in the language of the person; null for another item and for an older API. */
function backupFailingText(item: AttentionItem, t: TFunction<'backup'>): { title: string; description: string } | null {
  if (item.kind !== 'backup_failing' || !item.problem || !item.at) return null;
  const count = item.failures ?? 1;
  const problem = {
    failed: () => t('deviceBackupTab.lastBackupFailed'),
    partial: () => t('backupOverviewContent.failing.partial'),
    file_errors: () => t('backupOverviewContent.failing.fileErrors'),
    failures: () => t('backupOverviewContent.failing.failures', { count }),
    unsuccessful: () => t('backupOverviewContent.failing.unsuccessful', { count }),
  }[item.problem]?.();
  if (!problem) return null;
  const date = formatTime(item.at);
  const when = item.problem === 'file_errors'
    ? t('backupOverviewContent.failing.completedAt', { date })
    : t('backupOverviewContent.failing.lastUnsuccessful', { date });
  return { title: `${item.deviceName}: ${problem}`, description: [item.reason, when].filter(Boolean).join(' · ') };
}

/** The title of an entry; the name of its device, with which the title begins, opens the device. */
function AttentionTitle({ item, children }: { item: AttentionItem; children: string }) {
  const { deviceId, deviceName } = item;
  const named = Boolean(deviceId && deviceName) && children.startsWith(`${deviceName}: `);
  return (
    <span data-attention-title className="min-w-0 break-words">
      {named && <DeviceNameLink id={deviceId!} name={deviceName!} />}
      {named ? children.slice(deviceName!.length) : children}
    </span>
  );
}

/** One entry that needs attention, in the overview box and in the list of all. */
export function AttentionEntry({ item }: { item: AttentionItem }) {
  const { t } = useTranslation('backup');
  // The tab that the link opens reads the profiles.
  const mayReadProfiles = usePermissions().can('backup', 'read');
  const severity = item.severity ?? 'warning';
  const Icon = attentionIconMap[severity] ?? AlertTriangle;
  return (
    <div
      className={cn(
        'rounded-md border p-4',
        severity === 'critical' && 'border-destructive/30 bg-destructive/5',
        severity === 'warning' && 'border-warning/30 bg-warning/5',
        (severity === 'info' || severity === 'success') && 'bg-muted/20'
      )}
    >
      <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
        <Icon
          className={cn(
            'h-4 w-4 shrink-0',
            severity === 'critical' && 'text-destructive',
            severity === 'warning' && 'text-warning-ink',
            severity === 'info' && 'text-muted-foreground',
            severity === 'success' && 'text-success-ink'
          )}
        />
        <AttentionTitle item={item}>{item.kind === 'destination_failing'
          ? t('failureCause.destination.title', {
              name: item.destinationName ?? item.title,
              failing: item.failingDevices ?? 0,
              total: item.totalDevices ?? 0,
            })
          : item.kind === 'large_backup_in_parts'
            ? `${item.deviceName}: ${t('parts.title')}`
            : backupFailingText(item, t)?.title ?? item.title}</AttentionTitle>
      </div>
      {item.kind === 'destination_failing' ? (
        <>
          <BackupFailureCategoryHint
            category={item.failureCategory ?? 'storage'}
            cause={item.failureCause}
            hint={item.destinationRefusing ? t('failureCause.destination.refusing') : undefined}
            className="mt-1"
          />
          {mayReadProfiles && <a
            href="/backup#profiles"
            onClick={(event) => claimSamePageHashClick(event)}
            data-testid="backup-destination-attention-link"
            className="mt-1 inline-block text-xs underline"
          >
            {t('failureCause.destination.link')}
          </a>}
        </>
      ) : item.kind === 'large_backup_in_parts' ? (
        <p data-testid="backup-parts-attention" className="mt-1 text-xs text-muted-foreground">
          {item.stalled ? t('parts.stalled') : t('parts.restore')}
        </p>
      ) : (
        item.description && (
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {backupFailingText(item, t)?.description ?? localizeIsoTimestamps(item.description)}
          </p>
        )
      )}
    </div>
  );
}
