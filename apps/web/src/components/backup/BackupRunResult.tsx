import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import '../../lib/i18n';

const REASONS = [
  'offline', 'already_running', 'broken_profile', 'no_config', 'create_failed', 'dispatch_failed', 'request_failed', 'seed_not_due',
] as const;
type RunReason = (typeof REASONS)[number];

/** Devices that share one reason for not starting. `names` can be shorter than `count`. */
export type NotStartedGroup = { reason: string; count: number; names: string[] };
export type BackupRunOutcome = {
  started: number;
  notStarted: NotStartedGroup[];
  /**
   * "Run overdue" only, in devices: how many started and were refused, the names
   * of those that gave no answer, how many were never asked because the run
   * `ended` early, and how many more are overdue than one run takes.
   */
  overdue?: {
    started: number;
    refused: number;
    unknown: string[];
    notSent: number;
    left: number;
    ended?: 'stopped' | 'signedOut' | 'sessionPending' | 'mfa';
  };
};
/** `leftOut` is absent when the API only counts. */
export type RunAllPreview = {
  deviceCount: number;
  alreadyRunning: number;
  offline: number;
  leftOut?: NotStartedDevice[];
};
type NotStartedDevice = { deviceId: string; deviceName?: string | null; reason: string };

const NAMES_SHOWN = 10;

export function groupNotStarted(
  devices: ReadonlyArray<{ name: string; reason: string }>,
): NotStartedGroup[] {
  const groups = new Map<string, NotStartedGroup>();
  for (const { name, reason } of devices) {
    const group = groups.get(reason) ?? { reason, count: 0, names: [] };
    group.count += 1;
    group.names.push(name);
    groups.set(reason, group);
  }
  return [...groups.values()];
}

export const groupDevices = (devices: readonly NotStartedDevice[]): NotStartedGroup[] =>
  groupNotStarted(devices.map((d) => ({ name: d.deviceName ?? d.deviceId.slice(0, 8), reason: d.reason })));

const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

/** The run-all response: named devices when the API sends them, else its counters. */
export function parseRunAllOutcome(result: Record<string, unknown>): BackupRunOutcome {
  const started = count(result.created);
  if (Array.isArray(result.notStarted)) {
    return {
      started,
      notStarted: groupDevices(result.notStarted as NotStartedDevice[]),
    };
  }
  const counters: Array<[RunReason, unknown]> = [
    ['already_running', result.skippedRunning],
    ['offline', result.skippedOffline],
    ['broken_profile', result.skippedBrokenProfile],
    ['create_failed', result.failedToCreate],
    ['dispatch_failed', result.failed],
  ];
  return {
    started,
    notStarted: counters
      .filter(([, value]) => count(value) > 0)
      .map(([reason, value]) => ({ reason, count: count(value), names: [] })),
  };
}

/** One line per reason, with the devices it holds for. */
export function NotStartedList({ groups }: { groups: readonly NotStartedGroup[] }) {
  const { t } = useTranslation('backup');
  return (
    <ul className="list-disc pl-5">
      {groups.map((group) => {
        const reason = (REASONS as readonly string[]).includes(group.reason)
          ? t(/* i18n-dynamic */ `backupOverviewContent.run.reason.${group.reason as RunReason}`)
          : group.reason;
        const names = group.names.slice(0, NAMES_SHOWN);
        const more = group.names.length - names.length;
        return (
          <li key={group.reason}>
            {t('backupOverviewContent.run.group', { reason, count: group.count })}
            {names.length > 0 && ` – ${names.join(', ')}`}
            {more > 0 && ` ${t('backupOverviewContent.run.more', { count: more })}`}
          </li>
        );
      })}
    </ul>
  );
}

/** What a run started and what it did not, with the reason. Green only when nothing was left out. */
export default function BackupRunResult({ outcome, testId }: { outcome: BackupRunOutcome; testId: string }) {
  const { t } = useTranslation('backup');
  const { started, notStarted, overdue } = outcome;
  const uncertain = Boolean(overdue && (overdue.left > 0 || overdue.notSent > 0 || overdue.unknown.length > 0));
  const asked = overdue ? overdue.started + overdue.refused + overdue.unknown.length + overdue.notSent : null;
  const tone = notStarted.length === 0 && !uncertain
    ? started > 0 ? 'success' : 'neutral'
    // A backup that already runs is no failure of this one.
    : !uncertain && notStarted.every((group) => group.reason === 'already_running')
      ? started > 0 ? 'success' : 'neutral'
      : started > 0 || overdue?.unknown.length || overdue?.ended === 'stopped' ? 'warning' : 'destructive';

  return (
    <div
      role="status"
      data-testid={testId}
      data-tone={tone}
      className={cn(
        'rounded-md border px-3 py-2 text-sm',
        tone === 'success' && 'border-success/40 bg-success/10 text-success',
        tone === 'neutral' && 'bg-muted/40 text-muted-foreground',
        tone === 'warning' && 'border-warning/40 bg-warning/10 text-warning',
        tone === 'destructive' && 'border-destructive/40 bg-destructive/10 text-destructive',
      )}
    >
      <p className="font-medium">
        {started > 0 && t('backupOverviewContent.run.started', { count: started })}
        {started === 0 && asked !== 0 && t('backupOverviewContent.run.noneStarted')}
        {asked === 0 && t('backupOverviewContent.run.noneOverdue')}
      </p>
      {overdue && asked !== 0 && (
        <p className="mt-1">
          {overdue.ended && `${t(/* i18n-dynamic */ `backupOverviewContent.run.ended.${overdue.ended}`)} `}
          {overdue.ended
            ? t('backupOverviewContent.run.overdueDevicesEnded', {
              started: overdue.started, refused: overdue.refused, unknown: overdue.unknown.length, notSent: overdue.notSent,
            })
            : t('backupOverviewContent.run.overdueDevices', {
              started: overdue.started, refused: overdue.refused, unknown: overdue.unknown.length,
            })}
          {overdue.left > 0 && ` ${t('backupOverviewContent.run.overdueLeft', { count: overdue.left })}`}
        </p>
      )}
      {overdue && overdue.unknown.length > 0 && (
        <p className="mt-1" data-testid="backup-run-unknown">
          {t('backupOverviewContent.run.unknown', { count: overdue.unknown.length })}
          {` ${overdue.unknown.slice(0, NAMES_SHOWN).join(', ')}`}
          {overdue.unknown.length > NAMES_SHOWN && ` ${t('backupOverviewContent.run.more', { count: overdue.unknown.length - NAMES_SHOWN })}`}
        </p>
      )}
      {notStarted.length > 0 && (
        <>
          <p className="mt-1">{t('backupOverviewContent.run.notStartedHeading')}</p>
          <NotStartedList groups={notStarted} />
        </>
      )}
    </div>
  );
}
