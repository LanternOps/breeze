// apps/web/src/components/devices/networkDevice/settings/DangerSection.tsx
// Approval triage and destructive removal (spec §10 Danger, D9).
//
// Approve/Dismiss live here as well as on Discovery's rows on purpose: spec F7
// found that the "Approved" badge is the ONLY signal on a deep-linked pending
// asset and carries no action, so an operator who arrived from a topology node
// or a saved link had no way to act on it at all.

import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { showToast } from '@/components/shared/Toast';
import { ENTITY_LINK_CLASS } from '@/components/shared/EntityLink';
import { usePermissions } from '@/lib/permissions';
import { ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import type { DiscoveredAsset } from '@/components/networkAssets/assetTypes';
import { SettingsSectionShell } from './SettingsSectionShell';
import { checksOfRefusal, readBoundChecks, type BoundCheck } from './boundNetworkChecks';
import { useNetworkAssetMutations } from './useNetworkAssetMutations';

type PendingAction = 'approve' | 'dismiss' | 'delete';
/** The open question: still looking for network checks, free to delete, or kept by `checks`. */
type DeleteQuestion = { state: 'reading' | 'free' } | { state: 'kept'; checks: BoundCheck[] };

export function DangerSection({
  asset,
  assetId,
  onSaved,
  onClose,
  onAnnounce,
}: {
  asset: DiscoveredAsset;
  assetId: string;
  onSaved: () => void | boolean | Promise<void | boolean>;
  onClose: () => void;
  onAnnounce: (message: string) => void;
}) {
  const { t } = useTranslation('devices');
  const { approve, dismiss, deleteAsset } = useNetworkAssetMutations();
  const [pending, setPending] = useState<PendingAction | null>(null);
  const { can } = usePermissions();
  // As the routes ask: PATCH …/approve and …/dismiss, DELETE …/assets/:id.
  const mayChange = can('devices', 'write');
  const mayOpenMonitors = can('alerts', 'read');
  const [question, setQuestion] = useState<DeleteQuestion | null>(null);
  const asked = useRef(0);
  const [typedName, setTypedName] = useState('');

  const displayName = asset.label || asset.hostname || asset.ip;
  // Case-insensitive and trimmed: the gate exists to prove deliberate intent,
  // not to be a typing exam, and a scan-authored name can carry capitals the
  // operator has no reason to reproduce.
  const deleteArmed = typedName.trim().toLowerCase() === displayName.trim().toLowerCase();

  /** Opens the question, and says in it what the server would refuse. `refused`: what it just did refuse. */
  const askDelete = async (refused?: BoundCheck[]) => {
    const turn = ++asked.current;
    setTypedName('');
    setQuestion({ state: 'reading' });
    const checks = await readBoundChecks(assetId);
    if (turn !== asked.current) return; // closed or asked again meanwhile
    if (checks?.length) setQuestion({ state: 'kept', checks });
    else setQuestion(refused ? { state: 'kept', checks: refused } : { state: 'free' });
  };
  const closeQuestion = () => {
    asked.current++;
    setQuestion(null);
  };

  /** Runs a mutation, returns whether it succeeded. Never leaves a silent failure. */
  const run = async (
    action: PendingAction, fn: () => Promise<void>, fallback: string, onRefused?: (err: ActionError) => void,
  ): Promise<boolean> => {
    setPending(action);
    try {
      await fn();
      return true;
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return false; // auth redirect owns it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
      else onRefused?.(err);
      return false;
    } finally {
      setPending(null);
    }
  };

  const handleApprove = async () => {
    const okResult = await run('approve', () => approve(assetId),
      t('networkDeviceDetailPage.settings.toasts.approveFailed'));
    if (!okResult) return;
    if (await onSaved() === false) {
      showToast({ type: 'error', message: t('networkDeviceDetailPage.settings.refreshFailed') });
    }
    onAnnounce(t('networkDeviceDetailPage.settings.toasts.approved'));
  };

  const handleDismiss = async () => {
    const okResult = await run('dismiss', () => dismiss(assetId),
      t('networkDeviceDetailPage.settings.toasts.dismissFailed'));
    if (!okResult) return;
    if (await onSaved() === false) {
      showToast({ type: 'error', message: t('networkDeviceDetailPage.settings.refreshFailed') });
    }
    onAnnounce(t('networkDeviceDetailPage.settings.toasts.dismissed'));
  };

  const handleDelete = async () => {
    closeQuestion();
    const okResult = await run('delete', () => deleteAsset(assetId),
      t('networkDeviceDetailPage.settings.toasts.assetDeleteFailed'),
      (err) => {
        const checks = checksOfRefusal(err);
        if (checks) void askDelete(checks);
      });
    if (!okResult) return;
    onAnnounce(t('networkDeviceDetailPage.settings.toasts.assetDeleted'));
    onClose();
    // The asset is gone; staying would drop the operator on the page's
    // not-found state with no explanation of why.
    void navigateTo('/devices#class=network');
  };

  // Without a name there is only a link to offer, to a person who may open it.
  const listed = question?.state === 'kept' ? question.checks.filter(({ name }) => name !== null || mayOpenMonitors) : [];

  const explainerKey =
    asset.approvalStatus === 'pending'
      ? 'networkDeviceDetailPage.settings.danger.pendingExplainer'
      : asset.approvalStatus === 'dismissed'
        ? 'networkDeviceDetailPage.settings.danger.dismissedExplainer'
        : 'networkDeviceDetailPage.settings.danger.approvedExplainer';

  return (
    <SettingsSectionShell
      section="danger"
      title={t('networkDeviceDetailPage.settings.sections.danger')}
      description={mayChange ? t('networkDeviceDetailPage.settings.danger.description') : undefined}
    >
      <div className="space-y-6 text-sm">
        <div className="rounded-md border p-4">
          <h4 className="text-sm font-medium">{t('networkDeviceDetailPage.settings.danger.approvalTitle')}</h4>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="network-settings-approval-explainer">
            {t(/* i18n-dynamic */ explainerKey)}
          </p>
          {mayChange && <div className="mt-3 flex flex-wrap items-center gap-2">
            {asset.approvalStatus !== 'approved' && (
              <button
                type="button"
                data-testid="network-settings-approve"
                onClick={() => void handleApprove()}
                disabled={pending !== null}
                className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {pending === 'approve'
                  ? t('common:states.saving')
                  : t('networkDeviceDetailPage.settings.danger.approve')}
              </button>
            )}
            {asset.approvalStatus !== 'dismissed' && (
              <button
                type="button"
                data-testid="network-settings-dismiss"
                onClick={() => void handleDismiss()}
                disabled={pending !== null}
                className="h-8 rounded-md border px-3 text-xs font-medium text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {pending === 'dismiss'
                  ? t('common:states.saving')
                  : t('networkDeviceDetailPage.settings.danger.dismiss')}
              </button>
            )}
          </div>}
        </div>

        {mayChange && <div className="rounded-md border border-destructive/40 p-4">
          <h4 className="text-sm font-medium text-destructive">
            {t('networkDeviceDetailPage.settings.danger.deleteTitle')}
          </h4>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('networkDeviceDetailPage.settings.danger.deleteDescription')}
          </p>
          <button
            type="button"
            data-testid="network-settings-delete"
            onClick={() => void askDelete()}
            disabled={pending !== null}
            className="mt-3 h-8 rounded-md border border-destructive/40 px-3 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('networkDeviceDetailPage.settings.danger.deleteAsset')}
          </button>
        </div>}
      </div>

      <ConfirmDialog
        open={question !== null}
        onClose={closeQuestion}
        onConfirm={() => void handleDelete()}
        title={question?.state === 'kept'
          ? t('networkDeviceDetailPage.settings.danger.deleteKeptTitle')
          : t('networkDeviceDetailPage.settings.danger.deleteConfirmTitle')}
        message={
          // One live region over all states, so that the answer is read out when it arrives.
          <span role="status">
            {question?.state === 'kept'
              ? t('networkDeviceDetailPage.settings.danger.deleteKeptMessage', { name: displayName })
              : question?.state === 'free'
                ? t('networkDeviceDetailPage.settings.danger.deleteConfirmMessage', { name: displayName })
                : t('common:states.loading')}
          </span>
        }
        confirmLabel={t('networkDeviceDetailPage.settings.danger.deleteAsset')}
        variant="destructive"
        isLoading={pending === 'delete'}
        confirmDisabled={question?.state !== 'free' || !deleteArmed}
        confirmTestId="network-settings-delete-confirm"
        dialogTestId="network-settings-delete-dialog"
      >
        {question?.state === 'kept' && (
          <div className="space-y-3 text-xs text-muted-foreground">
            {listed.length > 0 && (
              <ul className="list-disc space-y-1 break-words pl-5" data-testid="network-settings-delete-checks">
                {listed.map(({ id, name, monitorId, retired }) => {
                  const text = name ?? t('networkDeviceDetailPage.settings.danger.openMonitor');
                  return (
                    <li key={id}>
                      {monitorId && mayOpenMonitors
                        ? <a href={`/alerts/monitors/${encodeURIComponent(monitorId)}`} className={ENTITY_LINK_CLASS}>{text}</a>
                        : retired ? t('networkDeviceDetailPage.settings.danger.retiredCheck', { name: text }) : text}
                    </li>
                  );
                })}
              </ul>
            )}
            {/* Only an approved asset is on those lists. */}
            {asset.approvalStatus === 'approved' && <p>{t('networkDeviceDetailPage.settings.danger.deleteKeptDismiss')}</p>}
          </div>
        )}
        {question?.state === 'free' && <div className="space-y-3">
          {/* What the transaction of DELETE /discovery/assets/:id removes. No network check is
              among it: the route refuses an asset that has one. */}
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            <li>{t('networkDeviceDetailPage.settings.danger.cascade.snmp')}</li>
            <li>{t('networkDeviceDetailPage.settings.danger.cascade.metrics')}</li>
            <li>{t('networkDeviceDetailPage.settings.danger.cascade.thresholds')}</li>
            <li>{t('networkDeviceDetailPage.settings.danger.cascade.topology')}</li>
          </ul>
          <div>
            <label
              htmlFor="network-settings-delete-confirm-input"
              className="block text-xs font-medium text-muted-foreground"
            >
              {t('networkDeviceDetailPage.settings.danger.deleteConfirmPrompt', { name: displayName })}
            </label>
            <input
              id="network-settings-delete-confirm-input"
              data-testid="network-settings-delete-confirm-input"
              type="text"
              autoFocus
              value={typedName}
              autoComplete="off"
              onChange={(e) => setTypedName(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        </div>}
      </ConfirmDialog>
    </SettingsSectionShell>
  );
}
