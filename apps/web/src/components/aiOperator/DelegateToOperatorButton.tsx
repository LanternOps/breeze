/**
 * "Delegate to Operator" action (W08 of #5205, #5246). Renders nothing unless
 * the `aiOperatorTasks` runtime flag is on (`useAiOperatorTasksGate`) — this
 * gates a write action that starts autonomous remediation on a customer
 * machine, and the gate defaults closed (see featuresStore.ts). It also renders
 * nothing without ai_agents.write, which the API requires for it (#14340).
 *
 * Opens a dialog collecting a required service name, then POSTs a
 * fixed `service_recovery` recipe task and navigates to the new task's
 * detail page. The recipe is not selectable in this slice.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot } from 'lucide-react';
import '@/lib/i18n';
import { fetchForOrg } from '@/lib/orgFetch';
import { navigateTo } from '@/lib/navigation';
import { useAiOperatorTasksGate } from '../../stores/featuresStore';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { ActionError, runAction } from '@/lib/runAction';
import { randomUuid } from '@/lib/randomUuid';
import { usePermissions } from '@/lib/permissions';

const SERVICE_NAME_MAX_LENGTH = 255;

export interface DelegateToOperatorButtonProps {
  orgId: string;
  deviceId: string;
  /** Hostname / display name, shown read-only in the confirm dialog. */
  deviceLabel: string;
  /** Org name, shown read-only when provided. */
  orgLabel?: string;
  source: { kind: 'alert'; id: string } | { kind: 'device'; id: string };
  /** Prefill for the service name field (e.g. from the triggering alert). */
  defaultServiceName?: string;
  className?: string;
}

export function DelegateToOperatorButton({
  orgId,
  deviceId,
  deviceLabel,
  orgLabel,
  source,
  defaultServiceName,
  className,
}: DelegateToOperatorButtonProps) {
  const { t } = useTranslation('aiOperator');
  const { enabled, loaded } = useAiOperatorTasksGate();
  const { can } = usePermissions();

  const uid = useId();
  const [open, setOpen] = useState(false);
  const [serviceName, setServiceName] = useState(defaultServiceName ?? '');
  const [openedWith, setOpenedWith] = useState(serviceName);
  const [touched, setTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Minted once per OPENED dialog and kept stable across retries of that same
  // dialog, so a double-click on Confirm — or a retry after a network blip —
  // reuses the same key and the server can dedupe it into a single task
  // instead of creating two. Only re-minted when the dialog is (re-)opened.
  const idempotencyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (open) {
      idempotencyKeyRef.current = `delegate-${randomUuid()}`;
      setServiceName(defaultServiceName ?? '');
      setOpenedWith(defaultServiceName ?? '');
      setTouched(false);
    }
    // defaultServiceName intentionally excluded: only re-read when the dialog
    // opens, not on every prop change while it's open. (No eslint-disable for
    // react-hooks/exhaustive-deps here — the rule is not registered in this
    // repo's config, so disabling it IS itself a lint error.)
  }, [open]);

  const trimmedServiceName = serviceName.trim();
  const showError = touched && trimmedServiceName.length === 0;

  const handleOpen = useCallback(() => setOpen(true), []);

  const { requestClose, discardDialog, release } = useDiscardGuard({
    dirty: open && serviceName !== openedWith,
    busy: submitting,
    onClose: () => setOpen(false),
  });

  const handleConfirm = useCallback(() => {
    if (trimmedServiceName.length === 0) {
      setTouched(true);
      return;
    }
    const clientIdempotencyKey = idempotencyKeyRef.current;
    if (!clientIdempotencyKey) return;

    setSubmitting(true);
    void (async () => {
      try {
        const result = await runAction<{ taskId: string }>({
          request: () => fetchForOrg(orgId, '/ai/operator/tasks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mode: 'live',
              recipeKey: 'service_recovery',
              recipeVersion: 1,
              orgId,
              deviceId,
              inputs: { serviceName: trimmedServiceName },
              sourceKind: source.kind,
              sourceId: source.id,
              clientIdempotencyKey,
            }),
          }),
          errorFallback: t('delegate.failed'),
          successMessage: t('delegate.queued'),
        });
        release();
        setOpen(false);
        await navigateTo(`/operator/tasks/${result.taskId}`);
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
        if (!(err instanceof ActionError)) {
          showToast({ type: 'error', message: t('delegate.failed') });
        }
        // non-401 ActionError was already toasted by runAction — don't double-toast
      } finally {
        setSubmitting(false);
      }
    })();
  }, [trimmedServiceName, orgId, deviceId, source, t, release]);

  // Below every hook: the flags and the permissions can arrive after the first render.
  if (!loaded || !enabled || !can('ai_agents', 'write')) return null;

  return (
    <>
      <button
        type="button"
        data-testid="delegate-to-operator"
        onClick={handleOpen}
        className={className ?? 'inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors'}
      >
        <Bot className="h-4 w-4" aria-hidden="true" />
        {t('delegate.button')}
      </button>

      <Dialog
        open={open}
        onClose={requestClose}
        title={t('delegate.dialogTitle')}
        labelledBy={`${uid}-title`}
        describedBy={`${uid}-message`}
        maxWidth="md"
        className="p-6"
      >
        <div>
          <h2 id={`${uid}-title`} className="text-base font-semibold [overflow-wrap:anywhere]">{t('delegate.dialogTitle')}</h2>
          <p id={`${uid}-message`} className="mb-4 mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{t('delegate.dialogMessage')}</p>
          <div className="space-y-3">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              {orgLabel !== undefined && (
                <div>
                  <dt className="text-xs uppercase text-muted-foreground">{t('delegate.orgLabel')}</dt>
                  <dd className="[overflow-wrap:anywhere]">{orgLabel}</dd>
                </div>
              )}
              <div>
                <dt className="text-xs uppercase text-muted-foreground">{t('delegate.deviceLabel')}</dt>
                <dd className="[overflow-wrap:anywhere]">{deviceLabel}</dd>
              </div>
            </dl>

            <div className="space-y-1">
              <label htmlFor="delegate-to-operator-service-input" className="text-sm font-medium text-foreground">
                {t('delegate.serviceNameLabel')}
              </label>
              <input
                id="delegate-to-operator-service-input"
                data-testid="delegate-to-operator-service"
                type="text"
                required
                maxLength={SERVICE_NAME_MAX_LENGTH}
                value={serviceName}
                onChange={(e) => setServiceName(e.target.value)}
                onBlur={() => setTouched(true)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                placeholder={t('delegate.serviceNamePlaceholder')}
              />
              {showError && (
                <p data-testid="delegate-to-operator-error" className="text-sm text-destructive">
                  {t('delegate.serviceNameError')}
                </p>
              )}
            </div>

            <p className="text-sm text-muted-foreground">
              {t('delegate.workflowLabel')}: {t('delegate.workflowName')}
            </p>
          </div>
        </div>
        <div className="mt-6 flex shrink-0 justify-end gap-3">
          <button
            type="button"
            onClick={requestClose}
            aria-disabled={submitting}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={submitting || trimmedServiceName.length === 0 ? undefined : handleConfirm}
            aria-disabled={submitting || trimmedServiceName.length === 0}
            aria-busy={submitting}
            data-testid="delegate-to-operator-confirm"
            className="rounded-md px-4 py-2 text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90"
          >
            {submitting ? t('common:states.processing') : t('delegate.confirmLabel')}
          </button>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}

export default DelegateToOperatorButton;
