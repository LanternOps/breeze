import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { runAction, ActionError } from '@/lib/runAction';
import { fetchTicketConfig } from '@/lib/ticketConfigApi';
import type { TicketConfig } from '@/lib/ticketConfigApi';
import { priorityConfig } from '../tickets/ticketConfig';
import type { TicketPriority } from '../tickets/ticketConfig';
import InheritedField from '../shared/InheritedField';
import { useReportDirty } from './useReportDirty';
import PermissionFieldset, { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import type { BusinessCalendarDto, ResolvedBusinessCalendarDto } from '@breeze/shared';

const PRIORITIES = Object.keys(priorityConfig) as TicketPriority[];

type SlaOverride = {
  responseMinutes?: number;
  resolutionMinutes?: number;
};

type OrgTicketSettings = {
  orgId: string;
  slaOverrides: Partial<Record<TicketPriority, SlaOverride>>;
};

type DraftSlaRow = {
  responseMinutes: string;
  resolutionMinutes: string;
};

function rowsFrom(overrides: OrgTicketSettings['slaOverrides'] | undefined): Record<TicketPriority, DraftSlaRow> {
  return Object.fromEntries(PRIORITIES.map(p => [p, {
    responseMinutes: String(overrides?.[p]?.responseMinutes ?? ''),
    resolutionMinutes: String(overrides?.[p]?.resolutionMinutes ?? '')
  }])) as Record<TicketPriority, DraftSlaRow>;
}

/** All non-blank cells: a blank one means absent, which clears the override. */
function overridesFrom(rows: Record<TicketPriority, DraftSlaRow>): OrgTicketSettings['slaOverrides'] {
  const overrides: OrgTicketSettings['slaOverrides'] = {};
  for (const p of PRIORITIES) {
    const { responseMinutes, resolutionMinutes } = rows[p];
    if (responseMinutes.trim() === '' && resolutionMinutes.trim() === '') continue;
    overrides[p] = {
      ...(responseMinutes.trim() !== '' ? { responseMinutes: Number(responseMinutes) } : {}),
      ...(resolutionMinutes.trim() !== '' ? { resolutionMinutes: Number(resolutionMinutes) } : {}),
    };
  }
  return overrides;
}

// Customer work approval overrides (#8196). Blank string = inherit; the API
// returns the RESOLVED value + source, so a field is an override iff source==='org'.
const APPROVAL_FIELDS = ['enabled', 'budgetTrigger', 'afterHoursTrigger', 'enforcement', 'requestTtlHours'] as const;
type ApprovalField = (typeof APPROVAL_FIELDS)[number];
type ApprovalSource = 'org' | 'partner' | 'default';
type ApprovalDraft = Record<ApprovalField, string>;
type ApprovalResolved = Record<ApprovalField, { value: string; source: ApprovalSource }>;
const TTL_MIN = 1;
const TTL_MAX = 720;
const BLANK_APPROVAL: ApprovalDraft = { enabled: '', budgetTrigger: '', afterHoursTrigger: '', enforcement: '', requestTtlHours: '' };
const APPROVAL_TESTID: Record<ApprovalField, string> = {
  enabled: 'org-approval-enabled',
  budgetTrigger: 'org-approval-budget-trigger',
  afterHoursTrigger: 'org-approval-after-hours-trigger',
  enforcement: 'org-approval-enforcement',
  requestTtlHours: 'org-approval-ttl',
};

function parseApproval(data: unknown): { draft: ApprovalDraft; resolved: ApprovalResolved } | null {
  if (!data || typeof data !== 'object') return null;
  const rec = data as Record<string, { value?: unknown; source?: unknown } | undefined>;
  const draft = { ...BLANK_APPROVAL };
  const resolved = {} as ApprovalResolved;
  for (const key of APPROVAL_FIELDS) {
    const field = rec[key];
    if (!field || field.value === undefined || field.value === null) return null;
    const source: ApprovalSource = field.source === 'org' || field.source === 'partner' ? field.source : 'default';
    resolved[key] = { value: String(field.value), source };
    if (source === 'org') draft[key] = String(field.value);
  }
  return { draft, resolved };
}

type CalendarEnvelope<T> = { data?: T };

type OrgTicketSettingsEditorProps = {
  orgId: string;
  onDirty: (dirty?: boolean) => void;
  /** Fired as a save starts: an edit made after it is not part of that save. */
  onSaving?: () => void;
  onSave: () => void;
};

export default function OrgTicketSettingsEditor({ orgId, onDirty, onSaving, onSave }: OrgTicketSettingsEditorProps) {
  const { t } = useTranslation('settings');
  const mayChange = useMayChange('organizations', 'write');
  const [settings, setSettings] = useState<OrgTicketSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [partnerConfig, setPartnerConfig] = useState<TicketConfig | null>(null);

  const [approvalBase, setApprovalBase] = useState<ApprovalDraft>(BLANK_APPROVAL);
  const [approval, setApproval] = useState<ApprovalDraft>(BLANK_APPROVAL);
  const [approvalResolved, setApprovalResolved] = useState<ApprovalResolved | null>(null);
  const [approvalLoadFailed, setApprovalLoadFailed] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);

  // Business-hours calendar override (#8973). '' = inherit; the API returns the RESOLVED calendar.
  const [calendarOptions, setCalendarOptions] = useState<BusinessCalendarDto[]>([]);
  const [calendarResolved, setCalendarResolved] = useState<ResolvedBusinessCalendarDto | null>(null);
  const [calendarBase, setCalendarBase] = useState('');
  const [calendarDraft, setCalendarDraft] = useState('');
  const [calendarLoadFailed, setCalendarLoadFailed] = useState<'failed' | 'denied' | null>(null);

  // Draft state for the form
  const [slaRows, setSlaRows] = useState<Record<TicketPriority, DraftSlaRow>>(() => rowsFrom(undefined));

  useReportDirty(
    !loading && settings !== null && (
      JSON.stringify(overridesFrom(slaRows)) !== JSON.stringify(overridesFrom(rowsFrom(settings.slaOverrides)))
      || (approvalResolved !== null && APPROVAL_FIELDS.some(field => approval[field] !== approvalBase[field]))
      || (calendarResolved !== null && calendarDraft !== calendarBase)
    ),
    onDirty,
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      const [res, config] = await Promise.all([
        fetchWithAuth(`/orgs/organizations/${orgId}/ticket-settings`),
        fetchTicketConfig()
      ]);
      if (res.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      if (!res.ok) throw new Error(`ticket settings load failed: ${res.status}`);
      const body = (await res.json()) as { data: OrgTicketSettings };
      const data = body.data;
      setSettings(data);
      setPartnerConfig(config);
      setSlaRows(rowsFrom(data.slaOverrides));
    } catch (err) {
      console.warn('[OrgTicketSettingsEditor] load failed', err);
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => { void load(); }, [load]);

  // `sent`: a re-read after a save of those values; a field edited since stays.
  const loadApproval = useCallback(async (sent?: ApprovalDraft) => {
    setApprovalLoadFailed(false);
    try {
      const res = await fetchWithAuth(`/orgs/${orgId}/ticketing/approval-settings`);
      if (!res.ok) throw new Error(`approval settings load failed: ${res.status}`);
      const body = (await res.json()) as { data?: unknown };
      const parsed = parseApproval(body.data);
      if (!parsed) throw new Error('approval settings response malformed');
      setApprovalBase(parsed.draft);
      setApproval(current => (sent
        ? (Object.fromEntries(APPROVAL_FIELDS.map(f => [f, current[f] === sent[f] ? parsed.draft[f] : current[f]])) as ApprovalDraft)
        : parsed.draft));
      setApprovalResolved(parsed.resolved);
    } catch (err) {
      console.warn('[OrgTicketSettingsEditor] approval settings load failed', err);
      setApprovalResolved(null);
      setApprovalLoadFailed(true);
    }
  }, [orgId]);

  useEffect(() => { void loadApproval(); }, [loadApproval]);

  const loadCalendars = useCallback(async (sent?: string) => {
    setCalendarLoadFailed(null);
    let denied = false;
    try {
      const [listRes, resolvedRes] = await Promise.all([
        fetchWithAuth(`/business-calendars?orgId=${orgId}`),
        fetchWithAuth(`/business-calendars/resolved?orgId=${orgId}`),
      ]);
      denied = listRes.status === 403 || resolvedRes.status === 403;
      if (!listRes.ok || !resolvedRes.ok) throw new Error('business calendar load failed');
      const list = (await listRes.json()) as CalendarEnvelope<BusinessCalendarDto[]>;
      const resolved = (await resolvedRes.json()) as CalendarEnvelope<ResolvedBusinessCalendarDto>;
      if (!resolved.data) throw new Error('business calendar response malformed');
      setCalendarOptions((list.data ?? []).filter((c) => !c.archivedAt));
      setCalendarResolved(resolved.data);
      setCalendarBase(resolved.data.overrideCalendarId ?? '');
      const stored = resolved.data.overrideCalendarId ?? '';
      setCalendarDraft(current => (sent === undefined || current === sent ? stored : current));
    } catch (err) {
      console.warn('[OrgTicketSettingsEditor] business calendar load failed', err);
      setCalendarResolved(null);
      setCalendarLoadFailed(denied ? 'denied' : 'failed');
    }
  }, [orgId]);

  useEffect(() => { void loadCalendars(); }, [loadCalendars]);

  const updateApproval = (field: ApprovalField, value: string) => {
    setApproval(prev => ({ ...prev, [field]: value }));
  };

  const updateSlaRow = (priority: TicketPriority, field: keyof DraftSlaRow, value: string) => {
    setSlaRows(prev => ({ ...prev, [priority]: { ...prev[priority], [field]: value } }));
  };

  const save = useCallback(async () => {
    if (!settings || saving) return;
    const ttlDraft = approval.requestTtlHours.trim();
    if (approvalResolved && ttlDraft !== '') {
      const ttl = Number(ttlDraft);
      if (!Number.isInteger(ttl) || ttl < TTL_MIN || ttl > TTL_MAX) {
        setApprovalError(t('orgTicketSettingsEditor.approval.ttlRange', { min: TTL_MIN, max: TTL_MAX }));
        return;
      }
    }
    setApprovalError(null);
    setSaving(true);
    onSaving?.();
    try {
      const slaOverrides = overridesFrom(slaRows);
      const patch = { slaOverrides };

      // Only changed fields go out; `null` clears an override (= inherit).
      const approvalPatch: Record<string, unknown> = {};
      if (approvalResolved) {
        for (const field of APPROVAL_FIELDS) {
          if (approval[field] === approvalBase[field]) continue;
          if (approval[field].trim() === '') approvalPatch[field] = null;
          else if (field === 'requestTtlHours') approvalPatch[field] = Number(approval[field]);
          else if (field === 'enforcement') approvalPatch[field] = approval[field];
          else approvalPatch[field] = approval[field] === 'true';
        }
      }
      const hasApprovalPatch = Object.keys(approvalPatch).length > 0;
      const hasCalendarPatch = calendarResolved !== null && calendarDraft !== calendarBase;

      await runAction({
        request: () => fetchWithAuth(`/orgs/organizations/${orgId}/ticket-settings`, {
          method: 'PATCH',
          body: JSON.stringify(patch)
        }),
        errorFallback: t('orgTicketSettingsEditor.errors.save'),
        // With an approval patch pending, toast once after BOTH succeed.
        successMessage: hasApprovalPatch || hasCalendarPatch ? undefined : t('orgTicketSettingsEditor.toasts.saved'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
      setSettings(current => (current ? { ...current, slaOverrides } : current));
      if (hasApprovalPatch) {
        await runAction({
          request: () => fetchWithAuth(`/orgs/${orgId}/ticketing/approval-settings`, {
            method: 'PATCH',
            body: JSON.stringify(approvalPatch)
          }),
          errorFallback: t('orgTicketSettingsEditor.errors.savedApprovalFailed'),
          successMessage: hasCalendarPatch ? undefined : t('orgTicketSettingsEditor.toasts.saved'),
          onUnauthorized: () => void navigateTo('/login', { replace: true })
        });
        // Re-fetch so a cleared field shows the inherited value and its source.
        await loadApproval(approval);
      }
      if (hasCalendarPatch) {
        // null = inherit the partner default.
        await runAction({
          request: () => fetchWithAuth(`/business-calendars/orgs/${orgId}/override`, {
            method: 'PUT',
            body: JSON.stringify({ calendarId: calendarDraft === '' ? null : calendarDraft })
          }),
          errorFallback: t('orgTicketSettingsEditor.businessCalendar.errors.save'),
          successMessage: t('orgTicketSettingsEditor.toasts.saved'),
          onUnauthorized: () => void navigateTo('/login', { replace: true })
        });
        await loadCalendars(calendarDraft);
      }
      onSave();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('orgTicketSettingsEditor.errors.save') });
    } finally {
      setSaving(false);
    }
  }, [settings, saving, slaRows, orgId, onSaving, onSave, t, approval, approvalBase, approvalResolved, loadApproval, calendarResolved, calendarDraft, calendarBase, loadCalendars]);

  // The inherited (partner-default) SLA number for a given priority+field, or
  // null when the partner has no value configured — feeds InheritedField's
  // inheritedValue prop (rule 4: always show the VALUE, not just the source).
  /** The partner's own name for a priority, or its name in the language of the page. */
  const priorityName = (priority: TicketPriority) =>
    partnerConfig?.priorities[priority]?.label || t(/* i18n-dynamic */ `tickets:ticketsPage.priority.${priority}`);

  const partnerSlaValue = (priority: TicketPriority, field: 'response' | 'resolution'): string | null => {
    const pSetting = partnerConfig?.priorities[priority];
    if (!pSetting) return null;
    const val = field === 'response' ? pSetting.responseSlaMinutes : pSetting.resolutionSlaMinutes;
    return val != null ? String(val) : null;
  };

  const sourceLabel = (source: ApprovalSource) =>
    source === 'org'
      ? t('orgTicketSettingsEditor.approval.sourceOrg')
      : source === 'partner'
        ? t('orgTicketSettingsEditor.approval.sourcePartner')
        : t('orgTicketSettingsEditor.approval.sourceDefault');

  // Human text for an inherited value (booleans / enforcement are stored as strings).
  const valueLabel = (field: ApprovalField, value: string) => {
    if (field === 'enforcement') {
      return value === 'hard'
        ? t('orgTicketSettingsEditor.approval.enforcementHard')
        : t('orgTicketSettingsEditor.approval.enforcementSoft');
    }
    if (field === 'requestTtlHours') return value;
    return value === 'true' ? t('orgTicketSettingsEditor.approval.on') : t('orgTicketSettingsEditor.approval.off');
  };

  const clearButton = (field: ApprovalField) =>
    approval[field] !== '' ? (
      <button
        type="button"
        onClick={() => updateApproval(field, '')}
        className="mt-1 text-xs text-muted-foreground underline hover:text-foreground"
        data-testid={`${APPROVAL_TESTID[field]}-clear`}
      >
        {t('orgTicketSettingsEditor.approval.clear')}
      </button>
    ) : null;

  // Select-style override (boolean / enum). '' = inherit, showing the inherited value + source.
  const approvalSelect = (field: Exclude<ApprovalField, 'requestTtlHours'>, label: string, options: { value: string; label: string }[]) => {
    const resolved = approvalResolved?.[field];
    const inheriting = approval[field] === '';
    return (
      <div key={field}>
        <label className="text-sm font-medium" htmlFor={APPROVAL_TESTID[field]}>{label}</label>
        <select
          id={APPROVAL_TESTID[field]}
          data-testid={APPROVAL_TESTID[field]}
          className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm disabled:opacity-50"
          value={approval[field]}
          disabled={!approvalResolved}
          onChange={(e) => updateApproval(field, e.target.value)}
        >
          <option value="">
            {resolved && approvalBase[field] === ''
              ? t('orgTicketSettingsEditor.approval.inheritValue', { value: valueLabel(field, resolved.value) })
              : t('orgTicketSettingsEditor.approval.inherit')}
          </option>
          {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        {resolved && inheriting && approvalBase[field] === '' ? (
          <p className="mt-1 text-xs text-muted-foreground" data-testid={`${APPROVAL_TESTID[field]}-source`}>
            {t('common:inheritedField.inheritsFrom', { source: sourceLabel(resolved.source) })}
          </p>
        ) : inheriting ? (
          <p className="mt-1 text-xs text-muted-foreground" data-testid={`${APPROVAL_TESTID[field]}-source`}>
            {t('orgTicketSettingsEditor.approval.pendingInherit')}
          </p>
        ) : (
          <p className="mt-1 text-xs text-muted-foreground" data-testid={`${APPROVAL_TESTID[field]}-source`}>
            {sourceLabel('org')}
          </p>
        )}
        {clearButton(field)}
      </div>
    );
  };

  const onOffOptions = [
    { value: 'true', label: t('orgTicketSettingsEditor.approval.on') },
    { value: 'false', label: t('orgTicketSettingsEditor.approval.off') },
  ];

  // "Inherited: <name> (<where>)" — what a blank picker resolves to right now.
  const partnerDefaultCalendar = calendarOptions.find((c) => c.ownerScope === 'partner' && c.isPartnerDefault) ?? null;
  const inheritedText = (() => {
    const fromResolved = calendarBase === '' ? calendarResolved : null;
    const name = fromResolved ? fromResolved.calendarName : partnerDefaultCalendar?.name ?? null;
    return name
      ? t('orgTicketSettingsEditor.businessCalendar.inheritedDefault', { name })
      : t('orgTicketSettingsEditor.businessCalendar.inheritedNone');
  })();
  const overrideMissing = calendarDraft !== '' && !calendarOptions.some((c) => c.id === calendarDraft);

  if (loading) {
    return <p className="text-sm text-muted-foreground">{t('orgTicketSettingsEditor.loading')}</p>;
  }

  if (loadError || !settings) {
    return (
      <div className="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="org-ticket-load-error">
        {t('orgTicketSettingsEditor.errors.load')}{' '}
        <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="org-ticket-settings">
      {/* One fieldset per form, so that the Retry buttons beside them keep working. */}
      <ReadOnlyNote allowed={mayChange} className="" />
      <section className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('orgTicketSettingsEditor.sla.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('orgTicketSettingsEditor.sla.description')}
        </p>
        <p className="mt-1 text-xs text-warning-ink" data-testid="org-ticket-sla-direction-note">
          {t('orgTicketSettingsEditor.sla.categoryOverridesNote')}
        </p>
        <PermissionFieldset allowed={mayChange} note={false} className="mt-4 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="pb-2 pr-4 font-medium">{t('orgTicketSettingsEditor.sla.priority')}</th>
                <th className="pb-2 pr-4 font-medium">{t('orgTicketSettingsEditor.sla.response')}</th>
                <th className="pb-2 font-medium">{t('orgTicketSettingsEditor.sla.resolution')}</th>
              </tr>
            </thead>
            <tbody className="space-y-2">
              {PRIORITIES.map(p => (
                <tr key={p}>
                  <td className="py-1.5 pr-4 font-medium">
                    {priorityName(p)}
                  </td>
                  <td className="py-1.5 pr-4">
                    <InheritedField
                      id={`org-ticket-sla-${p}-response`}
                      label={`${priorityName(p)} ${t('orgTicketSettingsEditor.sla.response')}`}
                      hideLabel
                      value={slaRows[p].responseMinutes}
                      onChange={(v) => updateSlaRow(p, 'responseMinutes', v)}
                      inheritedValue={partnerSlaValue(p, 'response')}
                      inheritedSource={t('orgTicketSettingsEditor.partnerDefault')}
                      type="number"
                      min={1}
                      inputWidthClassName="w-28"
                      data-testid={`org-ticket-sla-${p}-response`}
                    />
                  </td>
                  <td className="py-1.5">
                    <InheritedField
                      id={`org-ticket-sla-${p}-resolution`}
                      label={`${priorityName(p)} ${t('orgTicketSettingsEditor.sla.resolution')}`}
                      hideLabel
                      value={slaRows[p].resolutionMinutes}
                      onChange={(v) => updateSlaRow(p, 'resolutionMinutes', v)}
                      inheritedValue={partnerSlaValue(p, 'resolution')}
                      inheritedSource={t('orgTicketSettingsEditor.partnerDefault')}
                      type="number"
                      min={1}
                      inputWidthClassName="w-28"
                      data-testid={`org-ticket-sla-${p}-resolution`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </PermissionFieldset>
      </section>

      <section className="rounded-lg border bg-card p-6 shadow-xs" data-testid="org-approval-section">
        <h2 className="text-lg font-semibold">{t('orgTicketSettingsEditor.approval.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('orgTicketSettingsEditor.approval.description')}</p>
        {approvalLoadFailed && (
          <div className="mt-3 text-sm text-destructive" role="alert" data-testid="org-approval-load-error">
            {t('orgTicketSettingsEditor.approval.loadFailed')}{' '}
            <button type="button" onClick={() => void loadApproval()} className="underline">
              {t('common:actions.retry')}
            </button>
          </div>
        )}
        <PermissionFieldset allowed={mayChange} note={false} className="mt-4 grid gap-4 sm:grid-cols-2">
          {approvalSelect('enabled', t('orgTicketSettingsEditor.approval.enabled'), onOffOptions)}
          {approvalSelect('budgetTrigger', t('orgTicketSettingsEditor.approval.budgetTrigger'), onOffOptions)}
          {approvalSelect('afterHoursTrigger', t('orgTicketSettingsEditor.approval.afterHoursTrigger'), onOffOptions)}
          {approvalSelect('enforcement', t('orgTicketSettingsEditor.approval.enforcement'), [
            { value: 'soft', label: t('orgTicketSettingsEditor.approval.enforcementSoft') },
            { value: 'hard', label: t('orgTicketSettingsEditor.approval.enforcementHard') },
          ])}
          <div>
            <InheritedField
              id="org-approval-ttl"
              label={t('orgTicketSettingsEditor.approval.ttl')}
              value={approval.requestTtlHours}
              onChange={(v) => updateApproval('requestTtlHours', v)}
              inheritedValue={approvalResolved && approvalBase.requestTtlHours === '' ? approvalResolved.requestTtlHours.value : null}
              inheritedSource={approvalResolved ? sourceLabel(approvalResolved.requestTtlHours.source) : t('orgTicketSettingsEditor.partnerDefault')}
              type="number"
              min={TTL_MIN}
              max={TTL_MAX}
              disabled={!approvalResolved}
              data-testid="org-approval-ttl"
            />
            {clearButton('requestTtlHours')}
          </div>
        </PermissionFieldset>
        {approvalError && (
          <p className="mt-2 text-sm text-destructive" data-testid="org-approval-error">{approvalError}</p>
        )}
      </section>

      <section className="rounded-lg border bg-card p-6 shadow-xs" data-testid="org-business-calendar-section">
        <h2 className="text-lg font-semibold">{t('orgTicketSettingsEditor.businessCalendar.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('orgTicketSettingsEditor.businessCalendar.description')}</p>
        {calendarLoadFailed === 'denied' && (
          <p role="note" className="mt-3 text-sm text-muted-foreground" data-testid="org-business-calendar-denied">
            {t('common:shared.accessDenied.message')}
          </p>
        )}
        {calendarLoadFailed === 'failed' && (
          <div className="mt-3 text-sm text-destructive" role="alert" data-testid="org-business-calendar-load-error">
            {t('orgTicketSettingsEditor.businessCalendar.loadFailed')}{' '}
            <button type="button" onClick={() => void loadCalendars()} className="underline">
              {t('common:actions.retry')}
            </button>
          </div>
        )}
        <div className="mt-4 max-w-md">
          <label className="text-sm font-medium" htmlFor="org-business-calendar">{t('orgTicketSettingsEditor.businessCalendar.label')}</label>
          <select
            id="org-business-calendar"
            data-testid="org-business-calendar"
            className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm disabled:opacity-50"
            value={calendarDraft}
            disabled={!mayChange || !calendarResolved}
            onChange={(e) => setCalendarDraft(e.target.value)}
          >
            <option value="">{t('orgTicketSettingsEditor.businessCalendar.inherit')}</option>
            {overrideMissing && (
              <option value={calendarDraft}>{t('orgTicketSettingsEditor.businessCalendar.archivedOverride')}</option>
            )}
            {calendarOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.ownerScope === 'partner'
                  ? t('orgTicketSettingsEditor.businessCalendar.partnerWideOption', { name: c.name })
                  : c.name}
              </option>
            ))}
          </select>
          {calendarResolved && calendarDraft === '' && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="org-business-calendar-source">
              {inheritedText}
            </p>
          )}
        </div>
      </section>

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void save()}
          disabled={!mayChange || saving}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          data-testid="org-ticket-save"
        >
          {saving ? t('common:states.saving') : t('orgTicketSettingsEditor.actions.save')}
        </button>
      </div>
    </div>
  );
}
