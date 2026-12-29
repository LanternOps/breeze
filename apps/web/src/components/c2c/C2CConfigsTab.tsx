import { useState, type JSX } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import FeatureGate from '../shared/FeatureGate';
import { runC2cAction } from './c2cAction';
import { C2CConfigForm } from './C2CConfigForm';
import { DateCell, ROW_BUTTON } from './c2cCells';
import { isRevoked, type C2CConfig, type C2CConnection } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

interface C2CConfigsTabProps {
  orgId: string;
  connections: KeptList<C2CConnection>;
  configs: KeptList<C2CConfig>;
}

// Cloud Backup is a hidden feature: a file that calls its API carries the gate.
export function C2CConfigsTab(props: C2CConfigsTabProps): JSX.Element {
  return (
    <FeatureGate feature="c2c_backup">
      <ConfigsTable {...props} />
    </FeatureGate>
  );
}

function ConfigsTable({ orgId, connections, configs }: C2CConfigsTabProps): JSX.Element {
  const { t } = useTranslation('common');
  const canWrite = usePermissions().can('organizations', 'write');
  // The record as it was when the form or the question opened: the request goes to it.
  const [form, setForm] = useState<{ config: C2CConfig | null } | null>(null);
  const [deleting, setDeleting] = useState<C2CConfig | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const usable = connections.rows?.filter((connection) => !isRevoked(connection)) ?? [];
  const removed = new Map(connections.rows?.filter(isRevoked).map((connection) => [connection.id, connection.displayName]));
  let noNewReason: string | null = null;
  if (usable.length === 0) {
    if (connections.rows) noNewReason = t('longTail.c2c.C2CDashboard.configActions.needsConnection');
    else if (!connections.loading) noNewReason = t('longTail.c2c.C2CDashboard.configActions.connectionsUnread');
    else noNewReason = t('stateParts.loading');
  }

  const remove = async (config: C2CConfig) => {
    const { id, name } = config;
    setDeleteBusy(true);
    const outcome = await runC2cAction({
      request: () => fetchWithAuth(`/c2c/configs/${id}`, { method: 'DELETE', orgIdOverride: orgId }),
      errorFallback: t('longTail.c2c.C2CDashboard.configActions.deleteFailed', { name }),
      unknownMessage: t('longTail.c2c.C2CDashboard.configActions.deleteUnknown', { name }),
      successMessage: t('longTail.c2c.C2CDashboard.configActions.deleted', { name }),
    });
    setDeleteBusy(false);
    setDeleting(null);
    if (outcome.kind !== 'signedOut') configs.reload();
  };

  return (
    <div className="space-y-3">
      {canWrite && (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {noNewReason && <p id="c2c-new-config-reason" className="text-xs text-muted-foreground">{noNewReason}</p>}
          <button
            type="button"
            onClick={() => setForm({ config: null })}
            disabled={noNewReason !== null}
            aria-describedby={noNewReason ? 'c2c-new-config-reason' : undefined}
            className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-4 w-4" aria-hidden="true" /> {t('longTail.c2c.C2CDashboard.configActions.new')}
          </button>
        </div>
      )}
      <KeptListRegion
        list={configs}
        label={t('longTail.c2c.C2CDashboard.tabs.configs')}
        errorTitle={t('longTail.c2c.C2CDashboard.errors.loadConfigs')}
        emptyText={t('longTail.c2c.C2CDashboard.empty.configs')}
        columns={canWrite ? 6 : 5}
        testId="c2c-configs"
      >
        {(rows, emptyText) => (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('common:labels.name')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.scope')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.targetUsers')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('common:states.active')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('common:labels.createdAt')}</th>
                  {canWrite && <th className="px-4 py-3 text-right font-medium">{t('common:labels.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={canWrite ? 6 : 5} className="px-4 py-8 text-center text-muted-foreground">{emptyText}</td>
                  </tr>
                ) : (
                  rows.map((cfg) => (
                    <tr key={cfg.id} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="px-4 py-3 font-medium">
                        {cfg.name}
                        {removed.has(cfg.connectionId) && (
                          <p className="text-xs font-normal text-muted-foreground">
                            {t('longTail.c2c.C2CDashboard.configActions.connectionRemoved', { name: removed.get(cfg.connectionId) })}
                            {canWrite && cfg.isActive && ` ${t('longTail.c2c.C2CDashboard.configActions.switchOffRemoved')}`}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3">{cfg.backupScope}</td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {cfg.targetUsers == null || Array.isArray(cfg.targetUsers)
                          ? t('longTail.c2c.C2CDashboard.targetUsersCount', { count: cfg.targetUsers?.length ?? 0 })
                          : t('longTail.c2c.C2CDashboard.targetUsersUnreadable')}
                      </td>
                      <td className="px-4 py-3">
                        {cfg.isActive
                          ? <span className="text-emerald-600 dark:text-emerald-400">{t('common:labels.yes')}</span>
                          : <span className="text-muted-foreground">{t('common:labels.no')}</span>}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground"><DateCell value={cfg.createdAt} /></td>
                      {canWrite && (
                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              className={ROW_BUTTON}
                              aria-label={t('longTail.c2c.C2CDashboard.configActions.editName', { name: cfg.name })}
                              onClick={() => setForm({ config: cfg })}
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> {t('common:actions.edit')}
                            </button>
                            <button
                              type="button"
                              className={ROW_BUTTON}
                              aria-label={t('longTail.c2c.C2CDashboard.configActions.deleteName', { name: cfg.name })}
                              onClick={() => setDeleting(cfg)}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> {t('common:actions.delete')}
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </KeptListRegion>

      {form && (
        <C2CConfigForm
          orgId={orgId}
          config={form.config}
          connections={connections}
          onClose={() => setForm(null)}
          onSettled={configs.reload}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          // Escape also closes, and the end of the request would then close the next question.
          onClose={() => {
            if (!deleteBusy) setDeleting(null);
          }}
          onConfirm={() => void remove(deleting)}
          isLoading={deleteBusy}
          title={t('longTail.c2c.C2CDashboard.configActions.deleteTitle', { name: deleting.name })}
          message={t('longTail.c2c.C2CDashboard.configActions.deleteMessage')}
          confirmLabel={t('common:actions.delete')}
        />
      )}
    </div>
  );
}
