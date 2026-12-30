import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReportType } from '@breeze/shared';
import { runAction, handleActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import type { ActionMenuItem } from '../shared/ActionMenu';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { seriesFriendlyError } from './series/seriesApi';
import { isSystemManagedReportType } from './systemManagedReports';

/** What the actions need to know of a report. */
export type ActionableReport = {
  id: string;
  name: string;
  type: ReportType;
  portalSelfService?: boolean;
  seriesId?: string | null;
};

type Options<R> = {
  onGenerated: (report: R) => void;
  /** A refused report is stored as a failed run with its reason. */
  onGenerateFailed?: (report: R) => void;
  onDeleted: (report: R) => void;
};

/**
 * Generate now, Edit and Delete of a saved report, as the server grants them.
 * An action that it would refuse stays in the menu, disabled, with the reason.
 */
export function useReportActions<R extends ActionableReport>(options: Options<R>) {
  // An action can end after the page has changed its filter: then the page of now is told.
  const latest = useRef(options);
  latest.current = options;
  const { t } = useTranslation('reports');
  const { permissions, can } = usePermissions();
  /** Not said while the permissions are still being read. */
  const missing = (action: 'write' | 'delete') =>
    permissions !== undefined && !can('reports', action) ? t('reports.reportActions.locked.permission') : null;
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  // The report the question was opened for, whatever the list shows meanwhile.
  const [asked, setAsked] = useState<R | null>(null);

  /** Why nobody can change this report here (409 on PUT, generate and DELETE), or null. */
  const lockReason = (report: ActionableReport): string | null =>
    isSystemManagedReportType(report.type)
      ? t('reports.reportActions.locked.aiSchedule')
      : report.portalSelfService
        ? t('reports.reportActions.locked.portal')
        : null;

  const writeReason = (report: ActionableReport) =>
    lockReason(report) ?? missing('write');
  const deleteReason = (report: ActionableReport) =>
    lockReason(report)
    ?? (report.seriesId ? t('reports.reportActions.locked.series') : null)
    ?? missing('delete');

  const setBusy = (id: string, busy: boolean) =>
    setBusyIds((before) => {
      const next = new Set(before);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });

  const generate = async (report: R) => {
    setBusy(report.id, true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/reports/${report.id}/generate`, { method: 'POST' }),
        errorFallback: t('reports.reportsList.errors.generateReport'),
        friendly: (code, _message, body) => seriesFriendlyError(code, body),
        successMessage: t('reports.reportsList.success.generated', { name: report.name }),
      });
      latest.current.onGenerated(report);
    } catch (err) {
      handleActionError(err, t('reports.reportsList.errors.generateReport'));
      latest.current.onGenerateFailed?.(report);
    } finally {
      setBusy(report.id, false);
    }
  };

  const remove = async (report: R) => {
    setBusy(report.id, true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/reports/${report.id}`, { method: 'DELETE' }),
        errorFallback: t('reports.reportsList.errors.deleteReport'),
        successMessage: t('reports.reportsList.success.deleted', { name: report.name }),
      });
      latest.current.onDeleted(report);
    } catch (err) {
      handleActionError(err, t('reports.reportsList.errors.deleteReport'));
    } finally {
      setBusy(report.id, false);
    }
  };

  const generateItem = (report: R): ActionMenuItem => {
    const reason = writeReason(report);
    return {
      id: 'generate',
      label: t('reports.reportsList.actions.generateNow'),
      description: reason ?? undefined,
      disabled: reason !== null || busyIds.has(report.id),
      onSelect: () => void generate(report),
      testId: `report-generate-${report.id}`,
    };
  };
  const editItem = (report: R): ActionMenuItem => {
    const reason = writeReason(report);
    return {
      id: 'edit',
      label: t('reports.reportsList.actions.edit'),
      description: reason ?? undefined,
      disabled: reason !== null,
      href: `/reports/${report.id}/edit`,
      testId: `report-edit-${report.id}`,
    };
  };
  const deleteItem = (report: R): ActionMenuItem => {
    const reason = deleteReason(report);
    return {
      id: 'delete',
      label: t('reports.reportsList.actions.delete'),
      description: reason ?? undefined,
      disabled: reason !== null || busyIds.has(report.id),
      tone: 'destructive',
      onSelect: () => setAsked(report),
      testId: `report-delete-${report.id}`,
    };
  };

  const dialog: ReactNode = (
    <ConfirmDialog
      open={asked !== null}
      onClose={() => setAsked(null)}
      onConfirm={() => {
        const report = asked;
        setAsked(null);
        if (report) void remove(report);
      }}
      title={t('reports.reportActions.deleteTitle')}
      message={t('reports.reportActions.deleteMessage', { name: asked?.name ?? '' })}
      confirmLabel={t('reports.reportsList.actions.delete')}
      dialogTestId="report-delete-dialog"
      confirmTestId="report-delete-confirm"
    />
  );

  return {
    items: (report: R) => [generateItem(report), editItem(report), { ...deleteItem(report), separatorBefore: true }],
    deleteItem,
    generate,
    lockReason,
    writeReason,
    isBusy: (report: ActionableReport) => busyIds.has(report.id),
    dialog,
  };
}
