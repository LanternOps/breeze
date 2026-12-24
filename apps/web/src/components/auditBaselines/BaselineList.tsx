import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Plus, Pencil } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { runAction, handleActionError } from '@/lib/runAction';
import { EmptyState, LoadErrorState, LoadingState, readBody, StateRegion, useRead } from '../shared/states';
import { useOrgStore } from '../../stores/orgStore';
import BaselineFormModal, { type Baseline } from './BaselineFormModal';

const osLabelKey: Record<string, string> = { windows: 'windows', macos: 'macos', linux: 'linux' };
const profileLabelKey: Record<string, string> = { cis_l1: 'cisL1', cis_l2: 'cisL2', custom: 'custom' };
const osBadge: Record<string, string> = {
  windows: 'bg-blue-500/15 text-blue-700 border-blue-500/30',
  macos: 'bg-purple-500/15 text-purple-700 border-purple-500/30',
  linux: 'bg-orange-500/15 text-orange-700 border-orange-500/30',
};

async function loadBaselines(url: string): Promise<{ baselines: Baseline[]; canManage: boolean }> {
  const body = await readBody<Baseline[] | { data?: Baseline[]; canManage?: boolean } | null>(await fetchWithAuth(url));
  const baselines = Array.isArray(body) ? body : body?.data;
  if (!Array.isArray(baselines)) throw new Error('The baselines came without a list');
  return { baselines, canManage: Array.isArray(body) || body?.canManage !== false };
}

export default function BaselineList() {
  const { t } = useTranslation(['security', 'flows', 'common']);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [modalBaseline, setModalBaseline] = useState<Baseline | null | undefined>(undefined);
  const read = useRead(`/audit-baselines?${new URLSearchParams(currentOrgId ? { orgId: currentOrgId } : {})}`, loadBaselines, {
    keepOnFailure: (data) => data.baselines.length > 0,
  });

  const handleToggleActive = async (baseline: Baseline) => {
    // Only the new value: the route keeps every field an update leaves out, and
    // this row may be older than someone else's saved edit.
    const body: Record<string, unknown> = {
      id: baseline.id,
      isActive: !baseline.isActive,
    };
    // Toggling always takes the update path (`id` is set), and that path
    // matches on (id, orgId) — so send the baseline's own org, not whatever
    // the header currently has selected.
    const targetOrgId = baseline.orgId ?? currentOrgId;
    if (targetOrgId) body.orgId = targetOrgId;

    try {
      await runAction({
        request: () =>
          fetchWithAuth('/audit-baselines', {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        errorFallback: t('auditBaselinesBaselineList.messages.toggleFailed'),
        onUnauthorized: handleSessionExpired,
      });
      read.reload();
    } catch (err) {
      handleActionError(err, t('auditBaselinesBaselineList.messages.toggleFailed'));
    }
  };

  if (!read.data) {
    return (
      <StateRegion label={t('auditBaselinesAuditBaselinesPage.tabs.baselines')}>
        {read.error ? (
          <LoadErrorState
            error={read.error}
            onRetry={read.reload}
            title={t('auditBaselinesBaselineList.messages.fetchFailed')}
            testId="audit-baselines-failed"
          />
        ) : (
          <LoadingState layout="rows" label={t('auditBaselinesBaselineList.loading')} testId="audit-baselines-loading" />
        )}
      </StateRegion>
    );
  }
  // `canManage` is false when the API says the caller may not change baselines.
  const { baselines, canManage } = read.data;

  const newButton = (
    <button
      type="button"
      onClick={() => setModalBaseline(null)}
      className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
    >
      <Plus className="h-4 w-4" />
      {t('auditBaselinesBaselineList.actions.newBaseline')}
    </button>
  );

  return (
    <StateRegion label={t('auditBaselinesAuditBaselinesPage.tabs.baselines')} className="space-y-4">
      {read.error && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={read.reload}
          retrying={read.loading}
          testId="audit-baselines-stale"
          retryTestId="audit-baselines-stale-retry"
        />
      )}
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">
          {t('auditBaselinesBaselineList.baselineCount', { count: baselines.length })}
        </p>
        {canManage ? (
          baselines.length > 0 && newButton
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="audit-baselines-read-only">
            {t('flows:bulk.codes.DELEGATION_SCOPE_RESTRICTED')}
          </p>
        )}
      </div>

      {baselines.length === 0 ? (
        <EmptyState
          title={t('cisHardeningCisBaselinesTab.empty')}
          description={canManage ? t('auditBaselinesBaselineList.emptyHint') : undefined}
          action={canManage ? newButton : undefined}
          testId="audit-baselines-empty"
        />
      ) : (
      <div className="rounded-lg border bg-card shadow-xs">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('auditBaselinesBaselineList.table.name')}</th>
              <th className="px-4 py-3">{t('auditBaselinesBaselineList.table.os')}</th>
              <th className="px-4 py-3">{t('auditBaselinesBaselineList.table.profile')}</th>
              <th className="px-4 py-3">{t('auditBaselinesBaselineList.table.active')}</th>
              <th className="px-4 py-3">{t('auditBaselinesBaselineList.table.updated')}</th>
              <th className="px-4 py-3 text-right">{t('auditBaselinesBaselineList.table.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {baselines.map((bl) => (
                <tr key={bl.id} className="border-b last:border-0 hover:bg-muted/20">
                  <td className="px-4 py-3">
                    <a
                      href={`/audit-baselines/${bl.id}`}
                      className="font-medium text-primary hover:underline"
                    >
                      {bl.name}
                    </a>
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={cn(
                        'inline-flex rounded-full border px-2.5 py-0.5 text-xs font-medium',
                        osBadge[bl.osType] ?? ''
                      )}
                    >
                      {osLabelKey[bl.osType] ? t(/* i18n-dynamic */ `auditBaselinesBaselineList.os.${osLabelKey[bl.osType]}`) : bl.osType}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span className="inline-flex rounded-full border bg-muted/30 px-2.5 py-0.5 text-xs font-medium">
                      {profileLabelKey[bl.profile] ? t(/* i18n-dynamic */ `auditBaselinesBaselineList.profiles.${profileLabelKey[bl.profile]}`) : bl.profile}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => handleToggleActive(bl)}
                      disabled={!canManage}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition',
                        bl.isActive
                          ? 'bg-green-500/15 text-green-700 border-green-500/30'
                          : 'bg-gray-500/15 text-gray-600 border-gray-500/30'
                      )}
                    >
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          bl.isActive ? 'bg-green-500' : 'bg-gray-400'
                        )}
                      />
                      {bl.isActive
                        ? t('auditBaselinesBaselineList.status.active')
                        : t('auditBaselinesBaselineList.status.inactive')}
                    </button>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {new Date(bl.updatedAt).toLocaleDateString()}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => setModalBaseline(bl)}
                          className="rounded-md p-1.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                          title={t('auditBaselinesBaselineList.actions.edit')}
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}

      {modalBaseline !== undefined && (
        <BaselineFormModal
          baseline={modalBaseline}
          onClose={() => setModalBaseline(undefined)}
          onSaved={() => {
            setModalBaseline(undefined);
            read.reload();
          }}
        />
      )}
    </StateRegion>
  );
}
