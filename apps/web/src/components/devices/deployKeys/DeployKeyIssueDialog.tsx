import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, KeyRound } from 'lucide-react';
import { Dialog } from '../../shared/Dialog';
import { useDiscardGuard } from '../../settings/useDiscardGuard';
import { fetchWithAuth } from '../../../stores/auth';
import { preAssignmentPath } from '../../../lib/preAssignmentPath';
import { ActionError, runAction } from '../../../lib/runAction';
import {
  canonicalDeployKeyMintResource,
  canonicalDeployKeyRotateResource,
  deployKeyMintRequestBody,
  deployKeyRotateRequestBody,
  parseSourceCidrs,
  type DeployKeyLimits,
  type DeployKeyRow,
  type DeployKeyTerms,
} from '../../../lib/deployKeyResource';
import { suppressStepUpToast, useDeployKeyStepUp } from './useDeployKeyStepUp';
import { deployKeyRefusalMessage } from './deployKeyCopy';
import '../../../lib/i18n';

/** Suggested limits for a new key; the admin chooses, at most the ceilings. */
export const DEPLOY_KEY_DEFAULT_TERMS = { expiresInDays: 180, maxUsage: 100, maxParked: 10 } as const;

export interface DeployKeyIssueDialogProps {
  open: boolean;
  /** The listing's partner: the step-up resource binds it. */
  partnerId: string;
  /** `?partnerId=` for a system-scope caller; null for partner scope (the token names it). */
  requestPartnerId?: string | null;
  limits: DeployKeyLimits;
  /** Absent: mint a new key. Present: rotate this key (its successor keeps the image label). */
  rotateFrom?: DeployKeyRow | null;
  onClose: () => void;
  /** A key was issued: the list should reload. */
  onIssued: () => void;
}

interface IssuedKey {
  plaintext: string;
  name: string;
  imageLabel: string;
}

function clamp(value: number, max: number): number {
  return Math.min(Math.max(1, value), max);
}

/**
 * Mint a deploy key, or rotate one into a successor (#8318 wave D-2, spec
 * §10). Both open a way to enroll, so both need step-up bound to the key's
 * limits (useDeployKeyStepUp). The key is shown once, here, with a copy
 * button; the dialog drops it on close and nothing can show it again.
 */
export default function DeployKeyIssueDialog({ open, partnerId, requestPartnerId = null, limits, rotateFrom, onClose, onIssued }: DeployKeyIssueDialogProps) {
  const { t } = useTranslation('devices');
  const rotating = Boolean(rotateFrom);
  const stepUp = useDeployKeyStepUp('deploy-key-issue');

  const [name, setName] = useState('');
  const [imageLabel, setImageLabel] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<number>(DEPLOY_KEY_DEFAULT_TERMS.expiresInDays);
  const [maxUsage, setMaxUsage] = useState<number>(DEPLOY_KEY_DEFAULT_TERMS.maxUsage);
  const [maxParked, setMaxParked] = useState<number>(DEPLOY_KEY_DEFAULT_TERMS.maxParked);
  const [sourceText, setSourceText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  // What the form was filled with when it opened: a rotation starts from the old key.
  const [openedWith, setOpenedWith] = useState<string | null>(null);

  // Reset the form when the dialog opens or targets another key, and only
  // then. Issuing a key reloads the list, which hands this dialog new
  // `limits` and `rotateFrom` objects; resetting on those would drop the key
  // shown once before the admin could copy it.
  const latest = useRef({ rotateFrom, limits });
  latest.current = { rotateFrom, limits };
  const rotateFromId = rotateFrom?.id ?? null;
  useEffect(() => {
    if (!open) return;
    const { rotateFrom: from, limits: lim } = latest.current;
    const start = {
      name: from?.name ?? '',
      imageLabel: from?.imageLabel ?? '',
      expiresInDays: clamp(DEPLOY_KEY_DEFAULT_TERMS.expiresInDays, lim.maxTtlDays),
      maxUsage: clamp(from?.maxUsage ?? DEPLOY_KEY_DEFAULT_TERMS.maxUsage, lim.maxUsage),
      maxParked: clamp(from?.maxParked ?? DEPLOY_KEY_DEFAULT_TERMS.maxParked, lim.maxParked),
      sourceText: (from?.sourceCidrs ?? []).join('\n'),
    };
    setName(start.name);
    setImageLabel(start.imageLabel);
    setExpiresInDays(start.expiresInDays);
    setMaxUsage(start.maxUsage);
    setMaxParked(start.maxParked);
    setSourceText(start.sourceText);
    setOpenedWith(JSON.stringify(start));
    setSubmitting(false);
    setError(null);
    setIssued(null);
    setCopied(false);
    setCopyFailed(false);
  }, [open, rotateFromId]);

  const terms: DeployKeyTerms = useMemo(() => ({
    expiresInDays,
    maxUsage,
    maxParked,
    sourceCidrs: parseSourceCidrs(sourceText),
  }), [expiresInDays, maxUsage, maxParked, sourceText]);

  const inRange = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max;
  const formValid = name.trim().length > 0
    && (rotating || imageLabel.trim().length > 0)
    && inRange(expiresInDays, limits.maxTtlDays)
    && inRange(maxUsage, limits.maxUsage)
    && inRange(maxParked, limits.maxParked);

  const submit = useCallback(async () => {
    setError(null);
    const fallback = rotating ? t('deployKeys.issue.rotateFailed') : t('deployKeys.issue.mintFailed');
    const issue = rotating && rotateFrom
      ? (() => {
        const resource = canonicalDeployKeyRotateResource({ partnerId, deployKeyId: rotateFrom.id, terms });
        return {
          operation: 'deploy_key_rotate' as const,
          resource,
          path: preAssignmentPath(`/pre-assignment/deploy-keys/${rotateFrom.id}/rotate`, requestPartnerId),
          body: (grant?: string) => deployKeyRotateRequestBody(resource, name, grant),
          success: t('deployKeys.issue.rotated', { name: name.trim() }),
        };
      })()
      : (() => {
        const resource = canonicalDeployKeyMintResource({ partnerId, imageLabel, terms });
        return {
          operation: 'deploy_key_mint' as const,
          resource,
          path: preAssignmentPath('/pre-assignment/deploy-keys', requestPartnerId),
          body: (grant?: string) => deployKeyMintRequestBody(resource, name, grant),
          success: t('deployKeys.issue.minted', { name: name.trim() }),
        };
      })();

    // A holder, not a `let`: the request callback fills it after an await.
    const issued: { key: string | null } = { key: null };
    const done = await stepUp.run({
      operation: issue.operation,
      resource: issue.resource,
      fallback,
      submit: async (grant) => {
        try {
          const data = await runAction<{ key: string }>({
            request: () => fetchWithAuth(issue.path, { method: 'POST', body: JSON.stringify(issue.body(grant)) }),
            errorFallback: fallback,
            friendly: (code, _message, body) => deployKeyRefusalMessage(t, code, body),
            suppressErrorToast: suppressStepUpToast,
            successMessage: issue.success,
          });
          issued.key = data.key;
        } catch (err) {
          // Keep the refusal on screen beside the form (it was also toasted).
          if (err instanceof ActionError && err.status !== 401 && !suppressStepUpToast(err.status, err.code)) {
            setError(err.message);
          }
          throw err;
        }
      },
    });

    if (done && issued.key) {
      setIssued({ plaintext: issued.key, name: name.trim(), imageLabel: rotateFrom?.imageLabel ?? imageLabel.trim() });
      onIssued();
    }
  }, [rotating, rotateFrom, partnerId, requestPartnerId, terms, name, imageLabel, stepUp, onIssued, t]);

  const handleSubmit = () => {
    if (submitting || !formValid) return;
    setSubmitting(true);
    void submit().finally(() => setSubmitting(false));
  };

  const copy = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.plaintext);
      setCopied(true);
      setCopyFailed(false);
    } catch (err) {
      // The key stays selectable on screen; log the failure, never the key.
      console.warn('[DeployKeyIssueDialog] clipboard write failed', err);
      setCopied(false);
      setCopyFailed(true);
    }
  };

  const close = () => {
    stepUp.cancel();
    onClose();
  };
  const changed = openedWith !== null
    && JSON.stringify({ name, imageLabel, expiresInDays, maxUsage, maxParked, sourceText }) !== openedWith;
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: open && !issued && changed,
    // The prompt for the second factor can be left.
    busy: submitting && (!stepUp.pending || stepUp.busy),
    onClose: close,
  });

  const title = issued
    ? t('deployKeys.issue.revealTitle')
    : rotating
      ? t('deployKeys.issue.rotateTitle', { name: rotateFrom?.name ?? '' })
      : t('deployKeys.issue.mintTitle');
  const locked = submitting || stepUp.pending;
  const inputClass = 'mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50';

  return (
    <>
    <Dialog open={open} onClose={requestClose} title={title} maxWidth="lg" className="p-6" dismissOnBackdrop={!issued && !locked}>
      <div className="flex gap-4">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
          <KeyRound className="h-5 w-5 text-primary" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold text-foreground">{title}</h3>
          {!issued && (
            <p className="mt-1 text-sm text-muted-foreground">
              {rotating ? t('deployKeys.issue.rotateDescription') : t('deployKeys.issue.mintDescription')}
            </p>
          )}
        </div>
      </div>

      {issued ? (
        <div className="mt-4 space-y-3" data-testid="deploy-key-reveal">
          <div className="flex gap-2 rounded-md border border-warning/40 bg-warning/15 p-3 text-sm text-warning-ink" data-testid="deploy-key-reveal-warning">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <p>{t('deployKeys.issue.revealWarning')}</p>
          </div>
          <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t('deployKeys.columns.name')}</dt>
            <dd className="break-all">{issued.name}</dd>
            <dt className="text-muted-foreground">{t('deployKeys.columns.imageLabel')}</dt>
            <dd className="break-all">{issued.imageLabel}</dd>
          </dl>
          <div className="flex items-center gap-2">
            <code className="flex-1 select-all break-all rounded-sm bg-muted px-2 py-1.5 font-mono text-sm" data-testid="deploy-key-reveal-value">
              {issued.plaintext}
            </code>
            <button
              type="button"
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
              onClick={() => void copy()}
              data-testid="deploy-key-reveal-copy"
            >
              {copied ? t('deployKeys.issue.copied') : t('common:actions.copy')}
            </button>
          </div>
          {copyFailed && (
            <p role="status" className="text-xs text-destructive" data-testid="deploy-key-reveal-copy-failed">{t('deployKeys.issue.copyFailed')}</p>
          )}
          <p className="text-xs text-muted-foreground">{t('deployKeys.issue.revealUsage')}</p>
          <code className="block select-all break-all rounded-sm bg-muted px-2 py-1.5 font-mono text-xs" data-testid="deploy-key-reveal-command">
            {`breeze-agent enroll ${issued.plaintext}`}
          </code>
          <div className="flex justify-end">
            <button
              type="button"
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              onClick={close}
              data-testid="deploy-key-reveal-done"
            >
              {t('common:actions.done')}
            </button>
          </div>
        </div>
      ) : (
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => { event.preventDefault(); handleSubmit(); }}
          data-testid="deploy-key-issue-form"
        >
          <label className="block text-sm font-medium">
            {t('deployKeys.columns.name')}
            <input
              className={inputClass}
              value={name}
              maxLength={255}
              onChange={(event) => setName(event.target.value)}
              disabled={locked}
              data-testid="deploy-key-issue-name"
            />
          </label>
          {rotating ? (
            <p className="text-sm" data-testid="deploy-key-issue-image-label-fixed">
              <span className="text-muted-foreground">{t('deployKeys.columns.imageLabel')}: </span>
              {rotateFrom?.imageLabel}
            </p>
          ) : (
            <label className="block text-sm font-medium">
              {t('deployKeys.columns.imageLabel')}
              <input
                className={inputClass}
                value={imageLabel}
                maxLength={100}
                onChange={(event) => setImageLabel(event.target.value)}
                disabled={locked}
                data-testid="deploy-key-issue-image-label"
              />
              <span className="mt-1 block text-xs font-normal text-muted-foreground">
                {t('deployKeys.issue.imageLabelHelp', { max: limits.maxActivePerImage })}
              </span>
            </label>
          )}
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block text-sm font-medium">
              {t('deployKeys.issue.lifetime')}
              <input
                type="number"
                min={1}
                max={limits.maxTtlDays}
                className={inputClass}
                value={Number.isNaN(expiresInDays) ? '' : expiresInDays}
                onChange={(event) => setExpiresInDays(event.target.valueAsNumber)}
                disabled={locked}
                data-testid="deploy-key-issue-lifetime"
              />
              <span className="mt-1 block text-xs font-normal text-muted-foreground">{t('deployKeys.issue.atMost', { max: limits.maxTtlDays })}</span>
            </label>
            <label className="block text-sm font-medium">
              {t('deployKeys.issue.maxUsage')}
              <input
                type="number"
                min={1}
                max={limits.maxUsage}
                className={inputClass}
                value={Number.isNaN(maxUsage) ? '' : maxUsage}
                onChange={(event) => setMaxUsage(event.target.valueAsNumber)}
                disabled={locked}
                data-testid="deploy-key-issue-max-usage"
              />
              <span className="mt-1 block text-xs font-normal text-muted-foreground">{t('deployKeys.issue.atMost', { max: limits.maxUsage })}</span>
            </label>
            <label className="block text-sm font-medium">
              {t('deployKeys.issue.maxParked')}
              <input
                type="number"
                min={1}
                max={limits.maxParked}
                className={inputClass}
                value={Number.isNaN(maxParked) ? '' : maxParked}
                onChange={(event) => setMaxParked(event.target.valueAsNumber)}
                disabled={locked}
                data-testid="deploy-key-issue-max-parked"
              />
              <span className="mt-1 block text-xs font-normal text-muted-foreground">{t('deployKeys.issue.atMost', { max: limits.maxParked })}</span>
            </label>
          </div>
          <label className="block text-sm font-medium">
            {t('deployKeys.issue.sourceCidrs')}
            <textarea
              className="mt-1 min-h-[4.5rem] w-full rounded-md border bg-background px-3 py-2 font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50"
              value={sourceText}
              onChange={(event) => setSourceText(event.target.value)}
              placeholder="203.0.113.0/24"
              disabled={locked}
              data-testid="deploy-key-issue-source-cidrs"
            />
            <span className="mt-1 block text-xs font-normal text-muted-foreground">{t('deployKeys.issue.sourceCidrsHelp')}</span>
          </label>
          {rotating && (
            <p className="text-xs text-muted-foreground" data-testid="deploy-key-issue-rotate-note">{t('deployKeys.issue.rotateNote')}</p>
          )}
          {error && (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="deploy-key-issue-error">
              {error}
            </p>
          )}
          {stepUp.prompt}
          {!stepUp.pending && (
            <div className="flex justify-end gap-3 pt-2">
              <button type="button" className="rounded-md border px-4 py-2 text-sm hover:bg-muted" onClick={requestClose} disabled={submitting} data-testid="deploy-key-issue-cancel">
                {t('common:actions.cancel')}
              </button>
              <button
                type="submit"
                className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                disabled={!formValid || submitting}
                data-testid="deploy-key-issue-submit"
              >
                {rotating ? t('deployKeys.issue.rotateSubmit') : t('deployKeys.issue.mintSubmit')}
              </button>
            </div>
          )}
        </form>
      )}
    </Dialog>
    {discardDialog}
    </>
  );
}
