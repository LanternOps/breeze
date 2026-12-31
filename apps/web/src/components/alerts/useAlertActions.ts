import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { runAction, ActionError } from '../../lib/runAction';

/** Minimum alert shape the single-alert actions need. */
export type ActionableAlert = { id: string; title: string; status: string; suppressedUntil?: string | null };

export type AlertAction = 'acknowledge' | 'resolve' | 'suppress' | 'unsuppress' | 'dismiss';

/** What the server returns for an alert it changed; every field is optional here. */
type AlertAnswer = { status?: string } | null;

export type UseAlertActionsOptions<A extends ActionableAlert> = {
  /** Re-read the host surface's alerts (fire-and-forget). */
  refresh: () => unknown;
  /** Write an accepted change into the host's copy of THAT alert. Never called for a refused request. */
  patchAlert: (id: string, patch: Record<string, unknown>) => void;
  /** The server accepted the action; the host may update or close a panel that shows this alert. */
  onSettled?: (action: AlertAction, alert: A) => void;
  /** The alert changed since it was read. The host may re-read a panel that shows it. */
  onConflict?: (alert: A) => void;
};

type ActionRequest = {
  action: AlertAction;
  body?: Record<string, unknown>;
  errorFallback: string;
  successMessage?: string | ((answer: AlertAnswer) => string);
  /** A refusal of any kind leaves it unknown what the alert is now: read it again. */
  rereadWhenRefused?: boolean;
  patch: (answer: AlertAnswer) => Record<string, unknown> | null;
};

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * Acknowledge / Resolve / Suppress / End suppression / Dismiss for one alert,
 * shared by the alerts list, the alert's own page and the device's alert
 * history (#8137), so there is one copy of the requests, the 409
 * compare-and-swap handling (#4094) and the messages.
 *
 * - The new status is shown only after the server accepted it.
 * - The alert is captured by the press (or by the question it answers), so a
 *   list that is read again or another opened alert cannot redirect it.
 * - A refusal because the alert changed first reads it again.
 * - One request per alert at a time: a second press while one runs is dropped.
 */
export function useAlertActions<A extends ActionableAlert>(options: UseAlertActionsOptions<A>) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('alerts');
  // The host's CURRENT callbacks: a request outlives the render that sent it.
  const host = useRef(options);
  host.current = options;

  const inFlight = useRef(new Set<string>());
  const [submittingIds, setSubmittingIds] = useState<ReadonlySet<string>>(NO_IDS);
  const [suppressTarget, setSuppressTarget] = useState<A | null>(null);
  const [dismissTarget, setDismissTarget] = useState<A | null>(null);
  const [resolveTarget, setResolveTarget] = useState<A | null>(null);

  /** Close the Resolve question, unless it is about another alert by now. */
  const closeResolve = useCallback((alert: A) => {
    setResolveTarget((open) => (open?.id === alert.id ? null : open));
  }, []);

  /** Resolves true once the server accepted the action. */
  const send = useCallback(async (alert: A, request: ActionRequest): Promise<boolean> => {
    // A ref, not state: the second of two quick presses runs before a render.
    if (inFlight.current.has(alert.id)) return false;
    inFlight.current.add(alert.id);
    setSubmittingIds(new Set(inFlight.current));
    let answer: AlertAnswer;
    try {
      answer = await runAction<AlertAnswer>({
        request: () => fetchWithAuth(`/alerts/${alert.id}/${request.action}`, {
          method: 'POST',
          ...(request.body ? { body: JSON.stringify(request.body) } : {}),
        }),
        errorFallback: request.errorFallback,
        successMessage: request.successMessage,
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
    } catch (err) {
      // runAction already toasted any ActionError (and 401 → login redirect).
      if (!(err instanceof ActionError)) {
        console.error(`[alerts] ${request.action} failed`, alert.id, err);
        showToast({ message: request.errorFallback, type: 'error' });
      }
      // 409, 404, or 400 for a status that no longer allows the action: someone
      // else changed or removed the alert first. Read the current state rather than keep offering
      // a finished action.
      const status = err instanceof ActionError ? err.status : 0;
      const changed = status === 409 || status === 400 || status === 404;
      if (changed && request.action === 'resolve') closeResolve(alert);
      if (changed || (request.rereadWhenRefused && status !== 401)) {
        host.current.onConflict?.(alert);
        host.current.refresh();
      }
      return false;
    } finally {
      inFlight.current.delete(alert.id);
      setSubmittingIds(new Set(inFlight.current));
    }
    if (request.action === 'resolve') closeResolve(alert);
    // Outside the try: the action was accepted, so nothing below may report it as failed.
    const patch = request.patch(answer);
    if (patch) host.current.patchAlert(alert.id, patch);
    host.current.onSettled?.(request.action, alert);
    host.current.refresh();
    return true;
  }, [closeResolve]);

  /** Close an open question, e.g. when the host now shows another organization. */
  const cancelQuestions = useCallback(() => {
    setSuppressTarget(null);
    setDismissTarget(null);
    setResolveTarget(null);
  }, []);

  const acknowledge = useCallback((alert: A) => send(alert, {
    action: 'acknowledge',
    errorFallback: t('alertsPage.failedToAcknowledgeAlert'),
    successMessage: t('alertsPage.alertAcknowledged'),
    patch: () => ({ status: 'acknowledged', acknowledgedAt: new Date().toISOString() }),
  }), [send, t]);

  /**
   * The answer to the Resolve question. The question stays open until the server
   * accepted, so that a refusal does not cost the note.
   */
  const resolve = useCallback((alert: A, note = '') => {
    return send(alert, {
      action: 'resolve',
      // Always a JSON body: the validator refuses an empty one (#9622).
      body: { note },
      errorFallback: t('alertsPage.failedToResolveAlert'),
      successMessage: t('alertsPage.alertResolved'),
      patch: () => ({ status: 'resolved', resolvedAt: new Date().toISOString() }),
    });
  }, [send, t]);

  // The Undo toast and "End suppression" differ only in what they know: Undo
  // has the status from before and sends it, the action has not and lets the
  // server choose (#8966).
  const endSuppression = useCallback((alert: A, body: Record<string, unknown>, successMessage?: ActionRequest['successMessage']) => send(alert, {
    action: 'unsuppress',
    body,
    errorFallback: t('alertsPage.failedToRestoreAlert'),
    successMessage,
    rereadWhenRefused: true,
    patch: (answer) => {
      const status = answer?.status ?? body.restoreStatus;
      // No status in the answer: the refresh that follows shows it.
      return typeof status === 'string' ? { status, suppressedUntil: null } : null;
    },
  }), [send, t]);

  const unsuppress = useCallback(
    // An alert that was once acknowledged comes back as acknowledged, not as
    // active, so the message says what the server answered.
    (alert: A) => endSuppression(alert, {}, (answer) => {
      const status = answer?.status;
      return status
        ? t('alertActions.suppressionEndedStatus', {
          title: alert.title,
          status: t(/* i18n-dynamic */ `alertDetails.status.${status}`, { defaultValue: status }),
        })
        : t('alertActions.suppressionEnded', { title: alert.title });
    }),
    [endSuppression, t],
  );

  /** `until === null` means no end ("Forever"): no `until` is sent. */
  const confirmSuppress = useCallback(async (alert: A, until: Date | null) => {
    setSuppressTarget(null);
    const suppressedUntil = until ? until.toISOString() : null;
    const accepted = await send(alert, {
      action: 'suppress',
      body: suppressedUntil ? { until: suppressedUntil } : {},
      errorFallback: t('alertsPage.failedToSuppressAlert'),
      patch: () => ({ status: 'suppressed', suppressedUntil }),
    });
    if (!accepted) return;
    const before = alert.status;
    const message = t('alertsPage.alertSuppressed', { title: alert.title });
    // Undo of a changed suppression puts back its former end; one that is over, or not known, cannot be.
    const formerEnd = alert.suppressedUntil;
    if (before === 'suppressed' && (formerEnd === undefined || (formerEnd !== null && Date.parse(formerEnd) <= Date.now()))) {
      showToast({ message, type: 'success' });
      return;
    }
    let undone = false;
    showToast({
      message,
      type: 'undo',
      onUndo: () => {
        // A second press would be refused (409) for an Undo that worked.
        if (undone) return;
        undone = true;
        if (before === 'suppressed') {
          void send(alert, {
            action: 'suppress',
            body: formerEnd ? { until: formerEnd } : {},
            errorFallback: t('alertsPage.failedToSuppressAlert'),
            rereadWhenRefused: true,
            patch: () => ({ status: 'suppressed', suppressedUntil: formerEnd }),
          });
          return;
        }
        void endSuppression(alert, before === 'active' || before === 'acknowledged' ? { restoreStatus: before } : {});
      },
      duration: 5000,
    });
  }, [send, endSuppression, t]);

  const confirmDismiss = useCallback((alert: A) => {
    setDismissTarget(null);
    return send(alert, {
      action: 'dismiss',
      errorFallback: t('alertActions.dismissFailed'),
      successMessage: t('alertActions.dismissed', { title: alert.title }),
      patch: () => ({ status: 'dismissed' }),
    });
  }, [send, t]);

  return {
    /** Alerts with a request in flight. */
    submittingIds,
    cancelQuestions,
    acknowledge,
    resolve,
    unsuppress,
    // Actions that ask first. `AlertActionDialogs` draws the questions.
    suppressTarget,
    requestSuppress: useCallback((alert: A) => setSuppressTarget(alert), []),
    cancelSuppress: useCallback(() => setSuppressTarget(null), []),
    confirmSuppress,
    dismissTarget,
    requestDismiss: useCallback((alert: A) => setDismissTarget(alert), []),
    cancelDismiss: useCallback(() => setDismissTarget(null), []),
    confirmDismiss,
    resolveTarget,
    requestResolve: useCallback((alert: A) => setResolveTarget(alert), []),
    cancelResolve: useCallback(() => setResolveTarget(null), []),
  };
}

export type AlertActions<A extends ActionableAlert> = ReturnType<typeof useAlertActions<A>>;
