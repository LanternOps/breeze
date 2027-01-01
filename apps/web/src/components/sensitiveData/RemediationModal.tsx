import '@/lib/i18n';
import { useId, useState } from 'react';
import { X, AlertTriangle, ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { fetchWithAuth } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';
import { REMEDIATION_ACTIONS } from './constants';
import { REMOVAL_ACTIONS, type NotQueued, type RemovalAction } from './removalState';

type RemediationModalProps = {
  findingIds: string[];
  /** What to call a finding in the list of failures, by id: its file path. */
  findingLabels?: Readonly<Record<string, string>>;
  /** The action that a finding waits for already, by its id: it is not sent a second time. */
  waiting?: Readonly<Record<string, RemovalAction>>;
  /** The dialog closed and nothing was sent, or all of it was refused: the selection is as it was. */
  onClose: () => void;
  /** The dialog closed on a result, however it was closed. `doneIds` went through and must not be sent again; `failed` could not be queued. */
  onComplete: (doneIds: string[], failed: Record<string, NotQueued>) => void;
};

/** The answer of `POST /sensitive-data/remediate`. `updated` counts the findings it looked at, a failed one too. */
type RemediationResult = {
  queued: Array<{ findingId: string; commandId: string }>;
  failed: Array<{ findingId: string; error: string }>;
  updated: number;
};

type Outcome = 'success' | 'partial' | 'failed';

const OUTCOME_BOX: Record<Outcome, string> = {
  success: 'border-success/30 bg-success/10 text-success',
  partial: 'border-warning/40 bg-warning/10 text-warning',
  failed: 'border-destructive/40 bg-destructive/10 text-destructive',
};

function readResult(data: unknown): RemediationResult {
  const raw = (data ?? {}) as Partial<RemediationResult>;
  return {
    queued: Array.isArray(raw.queued) ? raw.queued : [],
    failed: Array.isArray(raw.failed) ? raw.failed : [],
    updated: typeof raw.updated === 'number' ? raw.updated : 0,
  };
}

type Step = 'select' | 'confirm' | 'second_approval' | 'result';

export default function RemediationModal({ findingIds, findingLabels, waiting = {}, onClose, onComplete }: RemediationModalProps) {
  const { t } = useTranslation('security');
  const tokenId = useId();
  const [step, setStep] = useState<Step>('select');
  const [action, setAction] = useState('');
  const [secondApprovalToken, setSecondApprovalToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<RemediationResult | null>(null);
  // No answer came, or the server broke off: some of the files may be queued all the same.
  const [unsure, setUnsure] = useState(false);

  const selectedAction = REMEDIATION_ACTIONS.find((a) => a.value === action);
  const isDestructive = selectedAction?.destructive ?? false;
  const isSecureDelete = action === 'secure_delete';

  // A destructive action queues one command per finding; the others change the
  // findings at once. A selected finding the answer leaves out was not queued.
  const waitingIds = (value: string) => findingIds.filter((id) => waiting[id] === value);
  const sendIds = findingIds.filter((id) => waiting[id] !== action);
  const leftOut = findingIds.length - sendIds.length;
  const total = sendIds.length;
  const done = !result ? 0 : isDestructive ? result.queued.length : result.updated;
  const outcome: Outcome = done === 0 ? 'failed' : done < total || result!.failed.length > 0 ? 'partial' : 'success';

  // The one way out, for X, Cancel, Escape, the backdrop and Done. A running
  // request may already have queued files, so it has to answer first.
  const handleClose = () => {
    if (submitting) return;
    if (!result) return unsure ? onComplete([], {}) : onClose();
    const removal = REMOVAL_ACTIONS.find((known) => known === action);
    if (removal) {
      return onComplete(
        result.queued.map(({ findingId }) => findingId),
        Object.fromEntries(result.failed.map(({ findingId, error: reason }) => [findingId, { action: removal, reason }])),
      );
    }
    const failedIds = new Set(result.failed.map(({ findingId }) => findingId));
    onComplete(result.updated > 0 ? sendIds.filter((id) => !failedIds.has(id)) : [], {});
  };

  const handleSelectAction = () => {
    if (!action) return;
    if (isDestructive) {
      setStep('confirm');
    } else {
      handleSubmit(false);
    }
  };

  const handleConfirm = () => {
    if (isSecureDelete) {
      setStep('second_approval');
    } else {
      handleSubmit(true);
    }
  };

  const handleSubmit = async (confirmed: boolean) => {
    let status = 0;
    try {
      setSubmitting(true);
      setError(undefined);

      const body: Record<string, unknown> = {
        findingIds: sendIds,
        action,
      };
      if (confirmed) body.confirm = true;
      if (isSecureDelete && secondApprovalToken) {
        body.secondApprovalToken = secondApprovalToken;
        body.confirm = true;
      }

      const res = await fetchWithAuth('/sensitive-data/remediate', {
        method: 'POST',
        body: JSON.stringify(body),
      });

      status = res.status;
      const json = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(
          json.error ||
            t('sensitiveDataRemediationModal.errors.remediationFailed', {
              defaultValue: 'Remediation failed',
            }),
        );
      }

      setResult(readResult(json.data));
      setStep('result');
    } catch (err) {
      if (status === 0 || status >= 500) setUnsure(true);
      setError(
        err instanceof Error
          ? err.message
          : t('sensitiveDataRemediationModal.errors.remediationFailed', {
              defaultValue: 'Remediation failed',
            }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={true}
      onClose={handleClose}
      title={t('sensitiveDataRemediationModal.title', { defaultValue: 'Remediate Findings' })}
      maxWidth="md"
      className="p-6"
    >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">
            {t('sensitiveDataRemediationModal.title', { defaultValue: 'Remediate Findings' })}
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={submitting}
            className="rounded-md p-1 hover:bg-muted disabled:opacity-50"
            aria-label={t('common:actions.close')}
            title={t('common:actions.close')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-2 text-sm text-muted-foreground">
          {t('sensitiveDataRemediationModal.selectedCount', {
            defaultValue: '{{count}} finding selected',
            defaultValue_plural: '{{count}} findings selected',
            count: findingIds.length,
          })}
        </p>

        {error && (
          <div className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
        )}

        {/* Step 1: Select Action */}
        {step === 'select' && (
          <div className="mt-4 space-y-3">
            {REMEDIATION_ACTIONS.map((a) => {
              const waits = waitingIds(a.value).length;
              return (
              <button
                key={a.value}
                type="button"
                onClick={() => setAction(a.value)}
                disabled={waits > 0 && waits === findingIds.length}
                className={`flex w-full items-center gap-3 rounded-md border px-4 py-3 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
                  action === a.value ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'
                }`}
              >
                {a.destructive ? (
                  <AlertTriangle className="h-4 w-4 text-destructive" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-muted-foreground" />
                )}
                <div>
                  <span className="text-sm font-medium">{a.label}</span>
                  {a.destructive && (
                    <span className="ml-2 text-xs text-destructive">
                      {t('sensitiveDataRemediationModal.badges.destructive', {
                        defaultValue: 'Destructive',
                      })}
                    </span>
                  )}
                  {waits > 0 && (
                    <span className="block text-xs text-muted-foreground">
                      {waits === findingIds.length
                        ? t('sensitiveDataRemediationModal.waiting.all')
                        : t('sensitiveDataRemediationModal.waiting.some', { count: waits, formatted: formatNumber(waits) })}
                    </span>
                  )}
                </div>
              </button>
              );
            })}
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={handleClose} disabled={submitting} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50">
                {t('common:actions.cancel', { defaultValue: 'Cancel' })}
              </button>
              <button
                type="button"
                onClick={handleSelectAction}
                disabled={!action || submitting}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {submitting
                  ? t('sensitiveDataRemediationModal.actions.processing', {
                      defaultValue: 'Processing...',
                    })
                  : t('sensitiveDataRemediationModal.actions.continue', { defaultValue: 'Continue' })}
              </button>
            </div>
          </div>
        )}

        {/* Step 2: Confirmation for destructive actions */}
        {step === 'confirm' && (
          <div className="mt-4 space-y-4">
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-destructive" />
                <span className="font-semibold text-destructive">
                  {t('sensitiveDataRemediationModal.confirm.title', {
                    defaultValue: 'Destructive Action',
                  })}
                </span>
              </div>
              <p className="mt-2 text-sm">
                {t('sensitiveDataRemediationModal.confirm.beforeAction', {
                  defaultValue: 'You are about to',
                })}{' '}
                <strong>{selectedAction?.label.toLowerCase()}</strong>{' '}
                {t('sensitiveDataRemediationModal.confirm.findingCount', {
                  defaultValue: '{{count}} finding.',
                  defaultValue_plural: '{{count}} findings.',
                  count: sendIds.length,
                })}{' '}
                {t('sensitiveDataRemediationModal.confirm.afterCount', {
                  defaultValue: 'This action may modify or remove files on target devices.',
                })}
              </p>
              {leftOut > 0 && (
                <p className="mt-2 text-sm" data-testid="remediation-left-out">
                  {t('sensitiveDataRemediationModal.waiting.leftOut', { count: leftOut, formatted: formatNumber(leftOut) })}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setStep('select')} disabled={submitting} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50">
                {t('common:actions.back', { defaultValue: 'Back' })}
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={submitting}
                className="h-9 rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
              >
                {submitting
                  ? t('sensitiveDataRemediationModal.actions.processing', {
                      defaultValue: 'Processing...',
                    })
                  : isSecureDelete
                    ? t('common:actions.next', { defaultValue: 'Next' })
                    : t('common:actions.confirm', { defaultValue: 'Confirm' })}
              </button>
            </div>
          </div>
        )}

        {/* Step 3: Second approval for secure_delete */}
        {step === 'second_approval' && (
          <div className="mt-4 space-y-4">
            <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4">
              <p className="text-sm font-medium text-destructive">
                {t('sensitiveDataRemediationModal.secondApproval.notice')}
              </p>
              <p id={`${tokenId}-source`} className="mt-2 text-sm">
                {t('sensitiveDataRemediationModal.secondApproval.source')}
              </p>
            </div>
            <div>
              <label htmlFor={tokenId} className="text-sm font-medium">
                {t('sensitiveDataRemediationModal.secondApproval.approvalToken', {
                  defaultValue: 'Approval Token',
                })}
              </label>
              <input
                id={tokenId}
                aria-describedby={`${tokenId}-source`}
                type="password"
                autoComplete="off"
                value={secondApprovalToken}
                onChange={(e) => setSecondApprovalToken(e.target.value)}
                placeholder={t('sensitiveDataRemediationModal.secondApproval.placeholder', {
                  defaultValue: 'Enter second approval token',
                })}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setStep('confirm')} disabled={submitting} className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50">
                {t('common:actions.back', { defaultValue: 'Back' })}
              </button>
              <button
                type="button"
                onClick={() => handleSubmit(true)}
                disabled={submitting}
                className="h-9 rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
              >
                {submitting
                  ? t('sensitiveDataRemediationModal.actions.processing', {
                      defaultValue: 'Processing...',
                    })
                  : t('sensitiveDataRemediationModal.actions.confirmSecureDelete', {
                      defaultValue: 'Confirm Secure Delete',
                    })}
              </button>
            </div>
          </div>
        )}

        {/* Step 4: Result */}
        {step === 'result' && result && (
          <div className="mt-4 space-y-4">
            <div
              role={outcome === 'success' ? 'status' : 'alert'}
              data-testid="remediation-result"
              data-outcome={outcome}
              className={`rounded-md border p-4 ${OUTCOME_BOX[outcome]}`}
            >
              <p className="text-sm font-medium">
                {outcome === 'success'
                  ? t('sensitiveDataRemediationModal.result.success')
                  : outcome === 'partial'
                    ? t('sensitiveDataRemediationModal.result.partial')
                    : t('sensitiveDataRemediationModal.result.nothingQueued')}
              </p>
              {isDestructive ? (
                <p className="mt-1 text-sm">
                  {t('sensitiveDataRemediationModal.result.queuedOf', { queued: result.queued.length, total })}
                </p>
              ) : (
                <p className="mt-1 text-sm">
                  {t('sensitiveDataRemediationModal.result.updated', { count: result.updated })}
                </p>
              )}
              {result.failed.length > 0 && (
                <>
                  <p className="mt-3 text-sm font-medium">{t('sensitiveDataRemediationModal.result.failedList')}</p>
                  <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto text-xs">
                    {result.failed.map(({ findingId, error: reason }) => (
                      <li key={findingId} data-testid="remediation-failed-row">
                        <span className="block break-all font-mono">{findingLabels?.[findingId] ?? findingId}</span>
                        <span className="block text-foreground">{reason}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleClose}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                {t('common:actions.done', { defaultValue: 'Done' })}
              </button>
            </div>
          </div>
        )}
    </Dialog>
  );
}
