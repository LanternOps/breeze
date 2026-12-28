import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { deviceDisplayLabel } from '../../../lib/deviceDisplayLabel';
import { requestS1ThreatAction, type S1Threat } from '../../../lib/edr';
import { ActionError } from '../../../lib/runAction';
import { useOrgStore } from '../../../stores/orgStore';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { showToast } from '../../shared/Toast';
import { claimThreatRequests, releaseThreatRequests, s1RequestKey } from '../threatRequests';

type Afterwards = (requested: S1Threat[]) => void;

interface Refusals {
  message: string;
  lines: Array<{ id: string; text: string }>;
}

export interface S1Quarantine {
  ask: (threats: S1Threat[]) => void;
  sending: boolean;
  /** The list on screen: it is told which threats were requested. Without a list there is no question either. */
  attach: (afterwards: Afterwards) => () => void;
  dialog: JSX.Element | null;
  /** The threats that were not requested, each with its reason: more than a toast can hold. */
  notice: JSX.Element | null;
}

/**
 * Quarantine of several SentinelOne threats: it asks first, naming the threats
 * and their devices, sends one request for each, one after the other, and says
 * once how it went. For the page and not for its list: another tab or
 * organization can be opened while it sends, and the result waits for the one it
 * was started in.
 */
export function useS1Quarantine(): S1Quarantine {
  const { t } = useTranslation('security');
  const allOrganizations = useOrgScope().scope === 'all';
  const organizations = useOrgStore((s) => s.organizations);
  const [question, setQuestion] = useState<S1Threat[] | null>(null);
  const [sending, setSending] = useState(false);
  const [refusals, setRefusals] = useState<ReadonlyMap<string, Refusals>>(new Map());
  // The result is kept for the organization in view when it was started, or for all.
  const view = useOrgStore((s) => s.currentOrgId) ?? 'all';
  const keep = (result: Refusals | null) => setRefusals((all) => {
    const next = new Map(all);
    if (result) next.set(view, result);
    else next.delete(view);
    return next;
  });
  const listener = useRef<Afterwards | null>(null);
  // At once, also for a second press that lands before the next render.
  const busy = useRef(false);
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);
  const attach = useCallback((afterwards: Afterwards) => {
    listener.current = afterwards;
    return () => {
      listener.current = null;
      setQuestion(null);
    };
  }, []);

  const lineOf = (threat: S1Threat): string => {
    const names = {
      threat: threat.threatName ?? t('threatActionDialog.unknownThreat'),
      device: deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName, threat.deviceId ?? t('threatActionDialog.unknownDevice')),
    };
    const organization = allOrganizations && organizations.find((org) => org.id === threat.orgId)?.name;
    return organization ? t('threatActionDialog.targetInOrganization', { ...names, organization }) : t('threatActionDialog.target', names);
  };

  const send = async (threats: S1Threat[]) => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    keep(null);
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
      busy.current = false;
      setSending(false);
    }
    // Without the page nothing else can name the refused ones.
    const detail = [...(onPage.current ? [] : refused.map(({ text }) => text)), ...new Set(warnings)].join('\n') || undefined;
    if (refused.length === 0) {
      showToast({ type: detail ? 'warning' : 'success', message: t('edrFindings.quarantineRequested', { count: requested.length }), detail });
    } else {
      const message = t('edrFindings.quarantineRequestedSome', { done: requested.length, total: threats.length });
      showToast({ type: 'error', message, detail });
      keep({ message, lines: refused });
    }
    listener.current?.(requested);
  };

  const devices = new Set(question?.flatMap((threat) => threat.deviceId ?? [])).size;
  const withoutDevice = question?.filter((threat) => !threat.deviceId).length ?? 0;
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
      {/* Focusable, so that the keyboard can scroll it. */}
      <div role="region" tabIndex={0} aria-label={t('securityS1ThreatList.sentineloneThreats')} className="max-h-60 overflow-y-auto rounded-md border p-3" data-testid="s1-quarantine-targets">
        <ul className="space-y-1 text-sm">
          {question.map((threat) => <li key={threat.id} className="wrap-break-word">{lineOf(threat)}</li>)}
        </ul>
      </div>
      <div className="mt-2 text-sm text-muted-foreground" data-testid="s1-quarantine-devices">
        {devices > 0 && <p>{t('threatActionDialog.devices', { count: devices })}</p>}
        {withoutDevice > 0 && <p>{t('edrFindings.withoutDevice', { count: withoutDevice })}</p>}
      </div>
    </ConfirmDialog>
  );
  const result = refusals.get(view);
  const notice = result ? (
    <section className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm" data-testid="s1-quarantine-refused">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="font-medium">{result.message}</p>
        <button type="button" onClick={() => keep(null)} className="rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted">
          {t('common:shared.toast.dismiss')}
        </button>
      </div>
      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
        {result.lines.map(({ id, text }) => <li key={id} className="wrap-break-word">{text}</li>)}
      </ul>
    </section>
  ) : null;
  return { ask: setQuestion, sending, attach, dialog, notice };
}
