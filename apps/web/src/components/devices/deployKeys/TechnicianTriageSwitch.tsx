import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../../stores/auth';
import { ActionError, runAction } from '../../../lib/runAction';
import { showToast } from '../../shared/Toast';
import { StatusPill } from '../../billing/shared/StatusPill';
import { preAssignmentPath } from '../../../lib/preAssignmentPath';
import { invalidateHoldingAreaAccess } from '../../../lib/holdingAreaAccess';
import { deployKeyRefusalMessage } from './deployKeyCopy';
import { suppressStepUpToast, useDeployKeyStepUp } from './useDeployKeyStepUp';
import '../../../lib/i18n';

export interface TechnicianTriageSwitchProps {
  /** The `?partnerId=` a system-scope caller sends; null for partner scope. */
  partnerId: string | null;
  /** The partner the routes resolved (from the key list): the step-up grant is bound to it. */
  resolvedPartnerId: string;
}

/**
 * The partner's technician-triage switch (#8318 §9.1, wave H), beside the
 * deploy-key switch: full partner admins only (the key tab is theirs).
 * Turning it on needs step-up (`holding_area_technician_access_enable`);
 * turning it off takes effect at once. The text says what turning it on
 * exposes (§9.3): every technician sees the whole partner's holding area.
 */
export default function TechnicianTriageSwitch({ partnerId, resolvedPartnerId }: TechnicianTriageSwitchProps) {
  const { t } = useTranslation('devices');
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const stepUp = useDeployKeyStepUp('technician-triage-switch', 'deployKeys.technicianTriage.stepUpIntro');

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const response = await fetchWithAuth(preAssignmentPath('/pre-assignment/access', partnerId));
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json() as { technicianAccess?: unknown };
      setEnabled(body.technicianAccess === true);
    } catch {
      setLoadFailed(true);
    }
  }, [partnerId]);

  useEffect(() => { void load(); }, [load]);

  const setSwitch = useCallback(async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    const fallback = t('deployKeys.technicianTriage.failed');
    const send = (grant?: string) => runAction({
      request: () => fetchWithAuth(preAssignmentPath('/pre-assignment/technician-access', partnerId), {
        method: 'POST',
        body: JSON.stringify({ enabled: next, ...(grant ? { stepUpGrant: grant } : {}) }),
      }),
      errorFallback: fallback,
      friendly: (code, _message, body) => deployKeyRefusalMessage(t, code, body),
      suppressErrorToast: suppressStepUpToast,
      successMessage: next ? t('deployKeys.technicianTriage.turnedOn') : t('deployKeys.technicianTriage.turnedOff'),
    }).then(() => undefined);
    try {
      const done = next
        ? await stepUp.run({
          operation: 'holding_area_technician_access_enable',
          // routes/auth/schemas.ts holdingAreaTechnicianAccessEnableStepUpResource
          resource: { partnerId: resolvedPartnerId, enabled: true },
          submit: send,
          fallback,
        })
        : await send().then(() => true, (err) => {
          if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
          return false;
        });
      if (done) {
        invalidateHoldingAreaAccess();
        await load();
      }
    } finally {
      setBusy(false);
    }
  }, [busy, partnerId, resolvedPartnerId, stepUp, load, t]);

  return (
    <section className="space-y-3 rounded-lg border bg-card p-4 shadow-xs" data-testid="technician-triage-switch">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold">{t('deployKeys.technicianTriage.title')}</h2>
            {enabled !== null && (
              <StatusPill
                role={enabled ? 'success' : 'neutral'}
                label={enabled ? t('deployKeys.technicianTriage.on') : t('deployKeys.technicianTriage.off')}
                testId="technician-triage-state"
              />
            )}
          </div>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t('deployKeys.technicianTriage.description')}</p>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground" data-testid="technician-triage-exposure">
            {t('deployKeys.technicianTriage.exposure')}
          </p>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground" data-testid="technician-triage-role-needed">
            {t('deployKeys.technicianTriage.roleNeeded')}
          </p>
        </div>
        {loadFailed ? (
          <button
            type="button"
            onClick={() => void load()}
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            data-testid="technician-triage-retry"
          >
            {t('common:actions.retry')}
          </button>
        ) : enabled === null ? null : enabled ? (
          <button
            type="button"
            onClick={() => void setSwitch(false)}
            disabled={busy}
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
            data-testid="technician-triage-off"
          >
            {t('deployKeys.technicianTriage.turnOff')}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void setSwitch(true)}
            disabled={busy || stepUp.pending}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            data-testid="technician-triage-on"
          >
            {t('deployKeys.technicianTriage.turnOn')}
          </button>
        )}
      </div>
      {loadFailed && (
        <p className="text-sm text-destructive" role="alert" data-testid="technician-triage-load-error">
          {t('deployKeys.technicianTriage.loadFailed')}
        </p>
      )}
      {stepUp.prompt}
    </section>
  );
}
