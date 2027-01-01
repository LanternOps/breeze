import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useStableT } from '@/lib/i18n/useStableT';
import { useCallback, useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import PermissionFieldset, { useMayChangeTicketSetup } from './PermissionFieldset';
import { runAction, handleActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { invalidateTicketConfig } from '../../lib/ticketConfigApi';
import BusinessHoursCard from './BusinessHoursCard';
import { parseSlaMinutes } from './slaMinutes';
import { priorityConfig, type TicketPriority } from '../tickets/ticketConfig';
import { useUnsavedForm } from './unsavedForms';

// Authoritative built-in SLA defaults (mirrors PRIORITY_SLA_DEFAULTS in apps/api).
const PRIORITY_SLA_PLACEHOLDER: Record<TicketPriority, { response: string; resolution: string }> = {
  urgent: { response: '60', resolution: '240' },
  high:   { response: '240', resolution: '1440' },
  normal: { response: '—', resolution: '—' },
  low:    { response: '—', resolution: '—' },
};

// Display order: urgent → high → normal → low.
const PRIORITY_ORDER: TicketPriority[] = ['urgent', 'high', 'normal', 'low'];

interface PrioritySetting {
  label: string | null;
  responseSlaMinutes: number | null;
  resolutionSlaMinutes: number | null;
}

type PrioritiesState = Record<TicketPriority, PrioritySetting>;

interface RowDraft {
  label: string;
  response: string;
  resolution: string;
}

type DraftState = Record<TicketPriority, RowDraft>;

const SLA_FIELDS = ['response', 'resolution'] as const;
const slaFieldId = (p: TicketPriority, field: (typeof SLA_FIELDS)[number]) => `priority-${field}-${p}`;

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

function buildDraft(priorities: PrioritiesState): DraftState {
  return Object.fromEntries(
    PRIORITY_ORDER.map((p) => {
      const s = priorities[p];
      return [
        p,
        {
          label: s.label ?? '',
          response: s.responseSlaMinutes !== null ? String(s.responseSlaMinutes) : '',
          resolution: s.resolutionSlaMinutes !== null ? String(s.resolutionSlaMinutes) : '',
        },
      ];
    })
  ) as DraftState;
}

/** The request, or the id of the first field that holds no time. */
function buildPayload(draft: DraftState): { priorities: PrioritiesState } | { invalidField: string } {
  const priorities = {} as PrioritiesState;
  for (const p of PRIORITY_ORDER) {
    const label = draft[p].label.trim() || null;
    const responseSlaMinutes = parseSlaMinutes(draft[p].response);
    if (responseSlaMinutes === undefined) return { invalidField: slaFieldId(p, 'response') };
    const resolutionSlaMinutes = parseSlaMinutes(draft[p].resolution);
    if (resolutionSlaMinutes === undefined) return { invalidField: slaFieldId(p, 'resolution') };
    priorities[p] = { label, responseSlaMinutes, resolutionSlaMinutes };
  }
  return { priorities };
}

const EMPTY_PRIORITIES: PrioritiesState = Object.fromEntries(
  PRIORITY_ORDER.map((p) => [p, { label: null, responseSlaMinutes: null, resolutionSlaMinutes: null }])
) as PrioritiesState;

export default function TicketPrioritiesTab() {
  const { t } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const mayChange = useMayChangeTicketSetup();
  const [priorities, setPriorities] = useState<PrioritiesState>(EMPTY_PRIORITIES);
  const [draft, setDraft] = useState<DraftState>(buildDraft(EMPTY_PRIORITIES));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  // Set by a refused Save; each field then clears its own reason as it is corrected.
  const [showInvalid, setShowInvalid] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await fetchWithAuth('/ticket-config');
      if (res.ok) {
        const body = (await res.json()) as { data: { priorities: PrioritiesState } };
        const loaded = body.data?.priorities ?? EMPTY_PRIORITIES;
        // Built first: an answer without a priority fails the read here, not the drawing.
        const loadedDraft = buildDraft(loaded);
        setPriorities(loaded);
        setDraft(loadedDraft);
      } else {
        setError(true);
      }
    } catch {
      setError(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  useUnsavedForm(JSON.stringify(draft) !== JSON.stringify(buildDraft(priorities)));

  const updateRow = useCallback((p: TicketPriority, field: keyof RowDraft, value: string) => {
    setDraft((prev) => ({ ...prev, [p]: { ...prev[p], [field]: value } }));
  }, []);

  const save = useCallback(async () => {
    const payload = buildPayload(draft);
    if ('invalidField' in payload) {
      setShowInvalid(true);
      document.getElementById(payload.invalidField)?.focus();
      return;
    }
    setShowInvalid(false);
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/ticket-config/priorities', {
            method: 'PUT',
            body: JSON.stringify(payload),
          }),
        errorFallback: stableT('ticketPrioritiesTab.couldnTSavePrioritiesAndSLAsRetry'),
        successMessage: stableT('ticketPrioritiesTab.prioritiesAndSLAsSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      invalidateTicketConfig();
      void load();
    } catch (err) {
      handleActionError(err, stableT('ticketPrioritiesTab.couldnTSavePrioritiesAndSLAsRetry'));
    }
    setSaving(false);
  }, [draft, load, stableT]);

  return (
    <div className="max-w-3xl" data-testid="ticket-priorities-tab">
      <div>
        <h2 className="text-lg font-semibold">{t('ticketPrioritiesTab.prioritiesAmpSLAs')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('ticketPrioritiesTab.renameTicketPrioritiesAndSetTheDefaultResponseAndResolut')}</p>
      </div>

      <div className="mt-6">
        {loading ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-priorities-loading">
            {t('ticketPrioritiesTab.loading')}</p>
        ) : error ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-priorities-error">
            {t('ticketPrioritiesTab.prioritySettingsFailedToLoad')}{' '}
            <button
              type="button"
              onClick={() => void load()}
              className="underline hover:text-foreground"
              data-testid="ticket-priorities-retry"
            >
              {t('ticketPrioritiesTab.retry')}</button>
          </p>
        ) : (
          <PermissionFieldset allowed={mayChange}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b">
                  <th className="pb-2 text-left text-xs font-semibold text-muted-foreground">{t('ticketPrioritiesTab.priority')}</th>
                  <th className="pb-2 text-left text-xs font-semibold text-muted-foreground">{t('ticketPrioritiesTab.label')}</th>
                  <th className="pb-2 text-left text-xs font-semibold text-muted-foreground">{t('ticketPrioritiesTab.responseMin')}</th>
                  <th className="pb-2 text-left text-xs font-semibold text-muted-foreground">{t('ticketPrioritiesTab.resolutionMin')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {PRIORITY_ORDER.map((p) => (
                  <tr key={p} data-testid={`priority-row-${p}`}>
                    <td className="py-3 pr-4 font-medium">{priorityConfig[p].label}</td>
                    <td className="py-3 pr-4">
                      <input
                        type="text"
                        value={draft[p].label}
                        onChange={(e) => updateRow(p, 'label', e.target.value)}
                        maxLength={40}
                        placeholder={priorityConfig[p].label}
                        className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                        data-testid={`priority-label-${p}`}
                      />
                    </td>
                    {SLA_FIELDS.map((field) => {
                      const id = slaFieldId(p, field);
                      const invalid = showInvalid && parseSlaMinutes(draft[p][field]) === undefined;
                      return (
                        <td key={field} className={field === 'response' ? 'py-3 pr-4' : 'py-3'}>
                          <input
                            id={id}
                            type="text"
                            value={draft[p][field]}
                            onChange={(e) => updateRow(p, field, e.target.value)}
                            placeholder={PRIORITY_SLA_PLACEHOLDER[p][field]}
                            aria-invalid={invalid || undefined}
                            aria-describedby={invalid ? `${id}-error` : 'priority-sla-format'}
                            className={`w-full rounded-md border bg-background px-2.5 py-1.5 text-sm ${invalid ? 'border-destructive' : ''}`}
                            data-testid={id}
                          />
                          {invalid && (
                            <p id={`${id}-error`} data-testid={`${id}-error`} role="alert" className="mt-1 text-xs text-destructive">
                              {t('ticketPrioritiesTab.slaTimeInvalid')}
                            </p>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>

            <p id="priority-sla-format" className="mt-3 text-xs text-muted-foreground">
              {t('ticketPrioritiesTab.slaTimeFormat')}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t('ticketPrioritiesTab.theseAreYourPartnerWideSLADefaultsEachTicketUsesTheMostS')}</p>

            <div className="mt-4">
              <button
                type="button"
                onClick={() => void save()}
                disabled={saving}
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                data-testid="priorities-save"
              >
                {saving ? t('ticketPrioritiesTab.saving') : t('ticketPrioritiesTab.save')}
              </button>
            </div>
          </PermissionFieldset>
        )}
      </div>

      <BusinessHoursCard />
    </div>
  );
}
