import { useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { deviceDisplayLabel } from '../../../lib/deviceDisplayLabel';
import { requestS1ThreatAction, type S1Threat } from '../../../lib/edr';
import { ActionError } from '../../../lib/runAction';
import { useOrgStore } from '../../../stores/orgStore';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { showToast } from '../../shared/Toast';
import { claimThreatRequests, releaseThreatRequests, s1RequestKey } from '../threatRequests';

const NAMES_SHOWN = 5;

/**
 * Quarantine of several SentinelOne threats: it asks first, naming the threats
 * and their devices, sends one request for each, one after the other, and says
 * once how it went. `afterwards` gets the threats that were requested.
 */
export function useS1Quarantine(afterwards: (requested: S1Threat[]) => void): {
  ask: (threats: S1Threat[]) => void;
  sending: boolean;
  dialog: JSX.Element | null;
  /** The threats that were not requested, each with its reason: more than a toast can hold. */
  notice: JSX.Element | null;
} {
  const { t } = useTranslation('security');
  const allOrganizations = useOrgScope().scope === 'all';
  const organizations = useOrgStore((s) => s.organizations);
  const [question, setQuestion] = useState<S1Threat[] | null>(null);
  const [sending, setSending] = useState(false);
  const [refusals, setRefusals] = useState<{ message: string; lines: Array<{ id: string; text: string }> } | null>(null);

  const lineOf = (threat: S1Threat): string => {
    const names = {
      threat: threat.threatName ?? t('threatActionDialog.unknownThreat'),
      device: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName, threat.deviceId ?? t('threatActionDialog.unknownDevice')),
    };
    const organization = allOrganizations && organizations.find((org) => org.id === threat.orgId)?.name;
    return organization ? t('threatActionDialog.targetInOrganization', { ...names, organization }) : t('threatActionDialog.target', names);
  };

  const send = async (threats: S1Threat[]) => {
    setSending(true);
    setRefusals(null);
    // One device takes one request at a time, so its key is held for the whole batch.
    const held = claimThreatRequests([...new Set(threats.map(s1RequestKey))]);
    const refused: Array<{ id: string; text: string }> = [];
    const warnings: string[] = [];
    const requested: S1Threat[] = [];
    try {
      for (const threat of threats) {
        if (!held.has(s1RequestKey(threat))) {
          refused.push({ id: threat.id, text: `${lineOf(threat)}: ${t('threatActionDialog.deviceInFlight')}` });
          continue;
        }
        try {
          warnings.push(...await requestS1ThreatAction(threat.orgId, threat.id, 'quarantine', {
            errorFallback: t('threatActionDialog.s1Failed', { action: t('threatActionDialog.quarantine.label') }),
            // One message for all of them, below.
            suppressErrorToast: (status) => status !== 401,
          }));
          requested.push(threat);
        } catch (err) {
          // The redirect to the sign-in handles it, and the next one would be refused as well.
          if (err instanceof ActionError && err.status === 401) return;
          refused.push({ id: threat.id, text: `${lineOf(threat)}: ${err instanceof Error ? err.message : String(err)}` });
        }
      }
    } finally {
      releaseThreatRequests(held);
      setSending(false);
    }
    const detail = [...new Set(warnings)].join('\n') || undefined;
    if (refused.length === 0) {
      showToast({ type: detail ? 'warning' : 'success', message: t('edrFindings.quarantineRequested', { count: requested.length }), detail });
    } else {
      const message = t('edrFindings.quarantineRequestedSome', { done: requested.length, total: threats.length });
      showToast({ type: 'error', message, detail });
      setRefusals({ message, lines: refused });
    }
    afterwards(requested);
  };

  const devices = new Set(question?.map(s1RequestKey)).size;
  const dialog = question && (
    <ConfirmDialog
      open
      onClose={() => setQuestion(null)}
      onConfirm={() => {
        setQuestion(null);
        void send(question);
      }}
      title={t('threatActionDialog.quarantine.titleMany', { count: question.length })}
      message={t('edrFindings.quarantineMessage')}
      confirmLabel={t('threatActionDialog.quarantine.label')}
      confirmTestId="s1-quarantine-confirm"
      dialogTestId="s1-quarantine-dialog"
    >
      <ul className="space-y-1 text-sm">
        {question.slice(0, NAMES_SHOWN).map((threat) => <li key={threat.id} className="wrap-break-word">{lineOf(threat)}</li>)}
        {question.length > NAMES_SHOWN && (
          <li className="text-muted-foreground">{t('threatActionDialog.more', { count: question.length - NAMES_SHOWN })}</li>
        )}
      </ul>
      <p className="mt-2 text-sm text-muted-foreground">{t('threatActionDialog.devices', { count: devices })}</p>
    </ConfirmDialog>
  );
  const notice = refusals && (
    <section className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm" data-testid="s1-quarantine-refused">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="font-medium">{refusals.message}</p>
        <button type="button" onClick={() => setRefusals(null)} className="rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted">
          {t('common:shared.toast.dismiss')}
        </button>
      </div>
      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
        {refusals.lines.map(({ id, text }) => <li key={id} className="wrap-break-word">{text}</li>)}
      </ul>
    </section>
  );
  return { ask: setQuestion, sending, dialog, notice };
}
