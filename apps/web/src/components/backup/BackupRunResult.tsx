import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { EntityLink } from '../shared/EntityLink';
import '../../lib/i18n';

const REASONS = [
  'offline', 'already_running', 'broken_profile', 'no_config', 'create_failed', 'dispatch_failed', 'request_failed', 'seed_not_due',
] as const;
type RunReason = (typeof REASONS)[number];
export const isRunReason = (reason: unknown): reason is RunReason => (REASONS as readonly unknown[]).includes(reason);

/** Devices that share one reason for not starting. `names` can be shorter than `count`. */
export type NotStartedGroup = { reason: string; count: number; names: string[] };
export type BackupRunOutcome = {
  started: number;
  notStarted: NotStartedGroup[];
  /** The ids of the named devices, for their links. */
  deviceIds?: Readonly<Record<string, string>>;
  /**
   * "Run overdue" only, in devices: how many started (the names of those where
   * only some of the jobs did) and were refused, the names of those that gave no
   * answer, how many were never asked because the run `ended` early, and how
   * many more are overdue than the run was for.
   */
  overdue?: {
    started: number;
    partly: string[];
    refused: number;
    unknown: string[];
    notSent: number;
    left: number;
    ended?: 'stopped' | 'signedOut' | 'sessionPending' | 'mfa' | 'outage' | 'timeUp';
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

/** Ids by name; a name that two devices share leads to neither. */
export function idsByName(devices: ReadonlyArray<{ id: string; name: string }>): Record<string, string> {
  const ids = new Map<string, string | null>();
  for (const { id, name } of devices) ids.set(name, ids.has(name) && ids.get(name) !== id ? null : id);
  return Object.fromEntries([...ids].filter((entry): entry is [string, string] => entry[1] !== null));
}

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

const nameOf = (d: NotStartedDevice) => d.deviceName ?? d.deviceId.slice(0, 8);

export const groupDevices = (devices: readonly NotStartedDevice[]): NotStartedGroup[] =>
  groupNotStarted(devices.map((d) => ({ name: nameOf(d), reason: d.reason })));

const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

/** The run-all response: named devices when the API sends them, else its counters. */
export function parseRunAllOutcome(result: Record<string, unknown>): BackupRunOutcome {
  const started = count(result.created);
  if (Array.isArray(result.notStarted)) {
    const devices = result.notStarted as NotStartedDevice[];
    return {
      started,
      notStarted: groupDevices(devices),
      deviceIds: idsByName(devices.map((d) => ({ id: d.deviceId, name: nameOf(d) }))),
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

/** Device names in one line, each a link where its id is known. */
function DeviceNames({ names, ids }: { names: readonly string[]; ids?: BackupRunOutcome['deviceIds'] }) {
  const mayOpen = usePermissions().can('devices', 'read');
  return names.map((name, i) => (
    <span key={`${i}-${name}`}>
      {i > 0 && ', '}
      {mayOpen && ids && Object.hasOwn(ids, name) ? <EntityLink kind="device" id={ids[name]!} name={name} tone="muted" /> : name}
    </span>
  ));
}

/** One line per reason, with the devices it holds for. `deviceIds` makes their names links: not in a question, which a link would leave. */
export function NotStartedList({ groups, deviceIds }: { groups: readonly NotStartedGroup[]; deviceIds?: BackupRunOutcome['deviceIds'] }) {
  const { t } = useTranslation('backup');
  return (
    <ul className="list-disc pl-5">
      {groups.map((group) => {
        const reason = isRunReason(group.reason)
          ? t(/* i18n-dynamic */ `backupOverviewContent.run.reason.${group.reason}`)
          : group.reason;
        const names = group.names.slice(0, NAMES_SHOWN);
        const more = group.names.length - names.length;
        return (
          <li key={group.reason}>
            {t('backupOverviewContent.run.group', { reason, count: group.count })}
            {names.length > 0 && <> – <DeviceNames names={names} ids={deviceIds} /></>}
            {more > 0 && ` ${t('backupOverviewContent.run.more', { count: more })}`}
          </li>
        );
      })}
    </ul>
  );
}

const noneAsked = ({ overdue }: BackupRunOutcome) =>
  Boolean(overdue && overdue.started + overdue.refused + overdue.unknown.length + overdue.notSent === 0);
const isUncertain = ({ overdue }: BackupRunOutcome) =>
  Boolean(overdue && (overdue.left > 0 || overdue.notSent > 0 || overdue.unknown.length > 0 || overdue.partly.length > 0));

/** Every device was asked and every one started. */
export const startedAll = (outcome: BackupRunOutcome) => outcome.notStarted.length === 0 && !isUncertain(outcome);

/** What became of the devices of "Run overdue": the same words in the box and in the message for a page that was left. */
export function overdueText(outcome: BackupRunOutcome, t: TFunction): string {
  const { overdue } = outcome;
  if (!overdue) return '';
  const { started, refused, notSent, left, ended } = overdue;
  if (noneAsked(outcome)) return left > 0 ? t('backup:backupOverviewContent.run.noneReady') : t('backup:backupOverviewContent.run.noneOverdue');
  const counts = { started, refused, unknown: overdue.unknown.length };
  return [
    ended && t(/* i18n-dynamic */ `backup:backupOverviewContent.run.ended.${ended}`),
    ended ? t('backup:backupOverviewContent.run.overdueDevicesEnded', { ...counts, notSent }) : t('backup:backupOverviewContent.run.overdueDevices', counts),
    left > 0 && t('backup:backupOverviewContent.run.overdueLeft', { count: left }),
  ].filter(Boolean).join(' ');
}

/** The devices that started only some of their jobs, by name. */
export function partlyText({ overdue }: BackupRunOutcome, t: TFunction): string {
  const names = overdue?.partly ?? [];
  if (names.length === 0) return '';
  const more = names.length - NAMES_SHOWN;
  return `${t('backup:backupOverviewContent.run.partly', { count: names.length })} ${names.slice(0, NAMES_SHOWN).join(', ')}`
    + (more > 0 ? ` ${t('backup:backupOverviewContent.run.more', { count: more })}` : '');
}

/** What a run started and what it did not, with the reason. Green only when nothing was left out. */
export default function BackupRunResult({ outcome, testId }: { outcome: BackupRunOutcome; testId: string }) {
  const { t } = useTranslation('backup');
  const { started, notStarted, overdue, deviceIds } = outcome;
  const uncertain = isUncertain(outcome);
  const none = noneAsked(outcome);
  const tone = notStarted.length === 0 && !uncertain
    ? started > 0 ? 'success' : 'neutral'
    // A backup that already runs is no failure of this one.
    : !uncertain && notStarted.every((group) => group.reason === 'already_running')
      ? started > 0 ? 'success' : 'neutral'
      : started > 0 || none || overdue?.unknown.length || overdue?.ended === 'stopped' ? 'warning' : 'destructive';

  return (
    <div
      role="status"
      data-testid={testId}
      data-tone={tone}
      className={cn(
        'rounded-md border px-3 py-2 text-sm',
        tone === 'success' && 'border-success/40 bg-success/10 text-success-ink',
        tone === 'neutral' && 'bg-muted/40 text-muted-foreground',
        tone === 'warning' && 'border-warning/40 bg-warning/10 text-warning-ink',
        tone === 'destructive' && 'border-destructive/40 bg-destructive/10 text-destructive-ink',
      )}
    >
      <p className="font-medium">
        {started > 0 && t('backupOverviewContent.run.started', { count: started })}
        {started === 0 && (none ? overdueText(outcome, t) : t('backupOverviewContent.run.noneStarted'))}
      </p>
      {overdue && !none && <p className="mt-1">{overdueText(outcome, t)}</p>}
      {overdue && overdue.partly.length > 0 && (
        <p className="mt-1" data-testid="backup-run-partly">
          {t('backupOverviewContent.run.partly', { count: overdue.partly.length })}{' '}
          <DeviceNames names={overdue.partly.slice(0, NAMES_SHOWN)} ids={deviceIds} />
          {overdue.partly.length > NAMES_SHOWN && ` ${t('backupOverviewContent.run.more', { count: overdue.partly.length - NAMES_SHOWN })}`}
        </p>
      )}
      {overdue && overdue.unknown.length > 0 && (
        <p className="mt-1" data-testid="backup-run-unknown">
          {t('backupOverviewContent.run.unknown', { count: overdue.unknown.length })}
          {' '}
          <DeviceNames names={overdue.unknown.slice(0, NAMES_SHOWN)} ids={deviceIds} />
          {overdue.unknown.length > NAMES_SHOWN && ` ${t('backupOverviewContent.run.more', { count: overdue.unknown.length - NAMES_SHOWN })}`}
        </p>
      )}
      {notStarted.length > 0 && (
        <>
          <p className="mt-1">{t('backupOverviewContent.run.notStartedHeading')}</p>
          <NotStartedList groups={notStarted} deviceIds={deviceIds} />
        </>
      )}
    </div>
  );
}
