import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { BackupHealthRow } from '@breeze/shared';
import { useTranslation } from 'react-i18next';

import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { entityHref } from '../shared/EntityLink';
import type { ObjectAction } from '../shared/list';
import { backUpOne, backUpSeveral, listNames, type BackupTarget } from './backupHealthRun';
import '../../lib/i18n';

/** What `POST /backup/jobs/run/:deviceId` asks for. */
const PERMISSION = 'devices:execute';

export const isSaas = (row: BackupHealthRow) => row.accountType === 'm365' || row.accountType === 'gws';
/** The Breeze device whose pages the row opens; a cloud account is none. */
export const linkedDevice = (row: BackupHealthRow) => (isSaas(row) ? null : row.deviceId);
const canStart = (row: BackupHealthRow) => row.source === 'breeze' && linkedDevice(row) !== null;

/** What the question is about; it keeps these rows when the list is read again behind it. */
type Question = { of: string; targets: BackupTarget[]; offline: number; alreadyAsked: number; otherProducts: number; cloudAccounts: number };

/**
 * What a person can do with the rows of the health list: start a backup, for one row or for the ticked
 * ones, and open the device. No restore, no deletion and no change of a policy starts here.
 */
export function useBackupHealthActions({ rows, nameOf, viewKey, onStarted }: {
  rows: BackupHealthRow[];
  nameOf: (row: BackupHealthRow) => string;
  /** The list and its page: a question about another one is closed. */
  viewKey: string;
  /** A backup started, or may have: the list is worth reading again. */
  onStarted?: () => void;
}): {
  actions: ObjectAction<BackupHealthRow, unknown>[];
  /** Rows can be ticked: there is something to do with several of them. */
  selectable: boolean;
  /** A change clears the ticks. */
  selectionKey: string;
  /** The question and the progress of a run. */
  extra: ReactNode;
} {
  const { t } = useTranslation('backup');
  const selectable = usePermissions().can('devices', 'execute');
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [starting, setStarting] = useState<ReadonlySet<string>>(new Set());
  const [question, setQuestion] = useState<Question | null>(null);
  const [running, setRunning] = useState<{ done: number; total: number; by: string | null } | null>(null);
  // The run of whoever was signed in before is nothing to the next person.
  const progress = running?.by === userId ? running : null;
  const [runs, setRuns] = useState(0);

  const view = JSON.stringify([viewKey, userId]);
  const live = useRef({ rows, nameOf, view, onStarted });
  live.current = { rows, nameOf, view, onStarted };

  const actions = useMemo<ObjectAction<BackupHealthRow, unknown>[]>(() => {
    const rowOf = (id: string | undefined) => live.current.rows.find((row) => row.key === id);
    const targetOf = (row: BackupHealthRow): BackupTarget =>
      ({ key: row.key, deviceId: row.deviceId!, orgId: row.orgId, name: live.current.nameOf(row) });
    const appliesTo = (row: BackupHealthRow) => {
      if (isSaas(row)) return { reason: t('backupHealth.backUpNow.cloudAccount') };
      if (!canStart(row)) return { reason: t('backupHealth.backUpNow.otherProduct') };
      return starting.has(row.key) ? { reason: t('backupHealth.backUpNow.starting') } : true as const;
    };
    const open = (tab?: string) => async (targets: { mode: string; ids?: string[] }) => {
      const row = rowOf(targets.ids?.[0]);
      const deviceId = row && linkedDevice(row);
      if (deviceId) await navigateTo(entityHref('device', deviceId, tab));
    };
    const hasDevice = (row: BackupHealthRow) => linkedDevice(row) !== null;
    return [
      {
        id: 'backUp', label: t('backupHealth.backUpNow.action'), permission: PERMISSION, surfaces: ['row'], primary: true,
        accessibleName: (row) => t('backupHealth.backUpNow.ofDevice', { device: nameOf(row), message: t('backupHealth.backUpNow.action') }),
        visibleFor: canStart,
        appliesTo,
        run: async (targets) => {
          const row = targets.mode === 'ids' ? rowOf(targets.ids[0]) : undefined;
          if (!row || !canStart(row)) return;
          const target = targetOf(row);
          setStarting((now) => new Set(now).add(target.key));
          try {
            if (await backUpOne(target)) live.current.onStarted?.();
          } finally {
            setStarting((now) => new Set([...now].filter((key) => key !== target.key)));
          }
        },
      },
      {
        id: 'backUpSelected', label: t('backupHealth.backUpNow.action'), permission: PERMISSION, surfaces: ['bulk'],
        matching: false, explainIneligible: true,
        blockedReason: progress ? t('backupOverviewContent.run.progress', { done: progress.done, total: progress.total }) : undefined,
        appliesTo,
        run: async (targets) => {
          if (targets.mode !== 'ids') return;
          const ticked = targets.ids.flatMap((id) => rowOf(id) ?? []);
          const ready = ticked.filter((row) => appliesTo(row) === true);
          if (ready.length === 0) return;
          const cloudAccounts = ticked.filter(isSaas).length;
          setQuestion({
            of: live.current.view,
            targets: ready.map(targetOf),
            offline: ready.filter((row) => row.agentOnline === false).length,
            alreadyAsked: ticked.filter((row) => canStart(row)).length - ready.length,
            otherProducts: ticked.filter((row) => !canStart(row)).length - cloudAccounts,
            cloudAccounts,
          });
        },
      },
      { id: 'openTab', label: t('backupHealth.backUpNow.openTab'), surfaces: ['row'], visibleFor: hasDevice, appliesTo: () => true, run: open('backup') },
      { id: 'openDevice', label: t('backupHealth.backUpNow.openDevice'), surfaces: ['row'], visibleFor: hasDevice, appliesTo: () => true, run: open() },
    ];
  }, [t, starting, progress, nameOf]);

  const asked = question?.of === view ? question : null;
  const confirm = async () => {
    if (!asked) return;
    const { targets } = asked;
    const keys = new Set(targets.map((target) => target.key));
    setQuestion(null);
    setRuns((n) => n + 1);
    setStarting((now) => new Set([...now, ...keys]));
    setRunning({ done: 0, total: targets.length, by: userId });
    try {
      const worthReading = await backUpSeveral(targets, (done) => setRunning({ done, total: targets.length, by: userId }));
      // Also when another page or filter is on screen by now: it may show some of these devices.
      if (worthReading) live.current.onStarted?.();
    } finally {
      setRunning(null);
      setStarting((now) => new Set([...now].filter((key) => !keys.has(key))));
    }
  };

  const extra = (
    <>
      <p role="status" className={progress ? 'text-sm text-muted-foreground' : 'sr-only'} data-testid="backup-health-run-progress">
        {progress && `${t('backupOverviewContent.run.progress', { done: progress.done, total: progress.total })} ${t('backupOverviewContent.run.keepOpen')}`}
      </p>
      <ConfirmDialog
        open={asked !== null}
        onClose={() => setQuestion(null)}
        onConfirm={() => void confirm()}
        variant="warning"
        title={t('backupHealth.backUpNow.title', { count: asked?.targets.length ?? 0 })}
        message={asked && (
          <span className="block space-y-2">
            <span className="block">
              {t('backupHealth.backUpNow.message', { names: listNames(asked.targets.map((target) => target.name)) })}
            </span>
            {asked.offline > 0 && <span className="block">{t('backupHealth.backUpNow.offline', { count: asked.offline })}</span>}
            {asked.alreadyAsked > 0 && <span className="block">{t('backupHealth.backUpNow.alreadyAsked', { count: asked.alreadyAsked })}</span>}
            {asked.otherProducts > 0 && <span className="block">{t('backupHealth.backUpNow.otherProducts', { count: asked.otherProducts })}</span>}
            {asked.cloudAccounts > 0 && <span className="block">{t('backupHealth.backUpNow.cloudAccounts', { count: asked.cloudAccounts })}</span>}
          </span>
        )}
        confirmLabel={t('backupHealth.backUpNow.action')}
        confirmTestId="backup-health-run-confirm"
        dialogTestId="backup-health-run-question"
        scrollBody
      />
    </>
  );

  return { actions, selectable, selectionKey: `${view}:${runs}`, extra };
}
