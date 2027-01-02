import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError, mayHaveHappened, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { saidOnlyWhile, startedInOrg } from './orgOfAction';

/** What a recovery says about its code. */
export interface RecoveryCodeFacts {
  id: string;
  status: string;
  codeExpiresAt: string;
  failureReason: string | null;
  /** The code was made on this page's panel and nobody typed it yet. */
  codeOpen: boolean;
  /** A run of a recovery plan, or a rebuild on a host, started the recovery: it is ended there. */
  startedBy: 'plan' | 'host' | null;
}

/** A moment of a recovery, its snapshot included: one way to write it in the whole panel. */
export const formatRecoveryTime = (timestamp: string) =>
  formatDateTime(timestamp, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Mirrors BARE_METAL_RECOVERY_TERMINAL on the API. */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['checked_in', 'completed', 'failed', 'refused']);

/**
 * Whether the recovery still waits for its code. The server keeps such a one
 * as under way for good, also once the code ran out, and refuses a new one for
 * the same device meanwhile.
 */
export function unusedCode(recovery: RecoveryCodeFacts): 'valid' | 'ran-out' | null {
  const expires = Date.parse(recovery.codeExpiresAt);
  if (recovery.status !== 'created' || !recovery.codeOpen || Number.isNaN(expires)) return null;
  return expires <= Date.now() ? 'ran-out' : 'valid';
}

export const wasCancelled = (recovery: Pick<RecoveryCodeFacts, 'status' | 'failureReason'>) =>
  recovery.status === 'failed' && recovery.failureReason === 'cancelled';

/** Says how long an unused code holds its device, and ends the recovery once the code ran out. */
export function UnusedRecoveryCode<R extends RecoveryCodeFacts>({ recovery, device, snapshotTaken, orgQuery, read, parse, onRead, onUnauthorized }: {
  recovery: R;
  device: string;
  snapshotTaken: string;
  orgQuery: string;
  /** The recovery as the server has it now, or null when it could not be read. */
  read: (id: string) => Promise<R | null>;
  parse: (payload: unknown) => R | null;
  /** Each newer state of the recovery that came to light here. */
  onRead: (recovery: R) => void;
  onUnauthorized: () => void;
}) {
  const { t } = useTranslation(['backup', 'common']);
  const { permissions, can } = usePermissions();
  const mayEnd = !permissions || can('backup', 'write');
  const [asking, setAsking] = useState(false);
  const [ending, setEnding] = useState(false);
  const state = unusedCode(recovery);
  if (state === null) {
    if (!recovery.startedBy || TERMINAL_STATUSES.has(recovery.status)) return null;
    return (
      <p className="text-sm text-muted-foreground" data-testid="bare-metal-recovery-started-by">
        {recovery.startedBy === 'plan' ? t('bareMetalRecovery.unused.startedByPlan') : t('bareMetalRecovery.unused.startedByHost')}
      </p>
    );
  }
  const time = formatRecoveryTime(recovery.codeExpiresAt);
  // There before its text, or a screen reader may miss that the code ran out.
  const region = (text: string) => <p role="status" className="sr-only" data-testid="bare-metal-recovery-code-status">{text}</p>;

  if (state === 'valid') {
    return (
      <>
        {region('')}
        <p className="text-sm text-muted-foreground" data-testid="bare-metal-recovery-code-open">
          {t('bareMetalRecovery.unused.validUntil', { time })}
          {mayEnd && <> {t('bareMetalRecovery.unused.cancelAfter')}</>}
        </p>
      </>
    );
  }

  const end = async () => {
    const stays = startedInOrg();
    const say = (type: 'success' | 'error', message: string) => { if (stays()) showToast({ type, message }); };
    setEnding(true);
    try {
      // Cancel ends a running recovery too: one whose code was used since the last read must go on.
      const now = await read(recovery.id);
      if (!now) {
        say('error', t('bareMetalRecovery.unused.notRead'));
        return;
      }
      if (unusedCode(now) !== 'ran-out') {
        say('error', t('bareMetalRecovery.unused.changed'));
        onRead(now);
        return;
      }
      onRead(await runAction(saidOnlyWhile<R>(stays, {
        request: () => fetchWithAuth(`/backup/bmr/recoveries/${recovery.id}/cancel${orgQuery && `?${orgQuery}`}`, {
          method: 'POST',
          body: JSON.stringify({ onlyIfNotBegun: true }),
        }),
        errorFallback: t('bareMetalRecovery.unused.cancelFailed'),
        successMessage: t('bareMetalRecovery.unused.cancelledToast', { name: device }),
        friendly: (code) => (code === 'invalid_state' ? t('bareMetalRecovery.unused.changed') : undefined),
        // Without an answer the recovery is read again first, and then it says what happened.
        suppressErrorToast: (status) => status === 0 || status >= 500 || (status >= 200 && status < 300),
        parseSuccess: (data) => {
          const ended = parse(data);
          if (!ended) throw new Error('no recovery in the answer');
          return ended;
        },
        onUnauthorized,
      })));
    } catch (err) {
      handleActionError(err, t('bareMetalRecovery.unused.cancelFailed'));
      if (err instanceof ActionError && err.status === 401) return;
      const now = await read(recovery.id);
      if (mayHaveHappened(err) || (err instanceof ActionError && err.status < 300)) {
        if (!now) say('error', t('bareMetalRecovery.unused.cancelNotKnown'));
        else if (wasCancelled(now)) say('success', t('bareMetalRecovery.unused.cancelledToast', { name: device }));
        else say('error', t('bareMetalRecovery.unused.cancelFailed'));
      }
      if (now) onRead(now);
    } finally {
      setEnding(false);
      setAsking(false);
    }
  };

  return (
    <>
      {region(t('bareMetalRecovery.unused.ranOut', { time }))}
      <div
        className="flex items-start gap-2 rounded border border-warning/40 bg-warning/15 px-3 py-2 text-sm text-warning-ink"
        data-testid="bare-metal-recovery-ran-out"
      >
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-2">
          {/* The status region above has the same sentence for a screen reader. */}
          <p aria-hidden="true">{t('bareMetalRecovery.unused.ranOut', { time })}</p>
          {mayEnd ? (
            <button
              type="button"
              className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted"
              data-testid="bare-metal-recovery-cancel"
              onClick={() => setAsking(true)}
            >
              {t('bareMetalRecovery.unused.cancel')}
            </button>
          ) : (
            <p>{t('bareMetalRecovery.unused.cancelNotAllowed')}</p>
          )}
        </div>
        <ConfirmDialog
          open={asking}
          onClose={() => setAsking(false)}
          onConfirm={() => void end()}
          isLoading={ending}
          title={t('bareMetalRecovery.unused.cancelTitle')}
          message={(
            <div className="space-y-2">
              <p>{t('bareMetalRecovery.unused.cancelEnds')}</p>
              <div className="text-foreground">
                <p>{t('bareMetalRecovery.subject.device')}: {device}</p>
                <p>{t('bareMetalRecovery.subject.snapshot')}: {snapshotTaken}</p>
              </div>
              <p>{t('bareMetalRecovery.unused.cancelKeeps')}</p>
            </div>
          )}
          confirmLabel={t('bareMetalRecovery.unused.cancel')}
          cancelLabel={t('bareMetalRecovery.unused.keep')}
          confirmTestId="bare-metal-recovery-cancel-confirm"
          dialogTestId="bare-metal-recovery-cancel-dialog"
        />
      </div>
    </>
  );
}
