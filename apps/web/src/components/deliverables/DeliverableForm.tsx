import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  MANAGED_EVIDENCE_REPORT_TYPES,
  defaultPortalVisibleForCadence,
  isDeliverableEvidenceReportType,
  type CreateDeliverableInput,
  type ManagedEvidenceReportType,
  type UpdateDeliverableInput,
} from '@breeze/shared';
import {
  createDeliverable,
  updateDeliverable,
  type Deliverable,
  type DeliverableCadence,
  type DeliverableCompletionMode,
  type Fetcher,
} from '../../lib/api/serviceDeliverables';
import { listChecklistTemplates, type ChecklistTemplate } from '../../lib/api/ticketChecklistTemplates';
import { ActionError, handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { useAuthStore } from '../../stores/auth';
import { findMade, holds, madeBy } from '../../lib/findMade';
import { isUnknownOutcome } from '../../lib/unknownOutcome';
import { useLostAnswer } from '../../lib/useLostAnswer';
import { fetchAllPages, ListFetchError } from '../../lib/fetchAllPages';
import { formatNumber } from '../../lib/i18n/format';
import { localDateInputValue } from '../../lib/localDate';
import { HELD_BUTTON, heldBy, LostAnswerFields, LostAnswerNotice } from '../shared/LostAnswerNotice';
import { showToast } from '../shared/Toast';
import { OwnerField, TicketCategoryField } from './RoutingFields';
import { CONTRACT_OPTIONS_LIMIT } from './useContractOptions';

const CADENCES: readonly DeliverableCadence[] = ['monthly', 'quarterly', 'semiannual', 'annual', 'one_time'];
const COMPLETION_MODES: readonly DeliverableCompletionMode[] = ['explicit', 'on_ticket_resolve'];

/** Minimal shape read off `/reports` rows — full `Report` type lives in
 *  ReportsList.tsx, which this form does not otherwise depend on. */
interface EvidenceReportOption {
  id: string;
  name: string;
  /** Set for the organization's managed definition of a report type. */
  managedType: ManagedEvidenceReportType | null;
}

/** #11566: a picked report TYPE in the evidence `<select>`; any other
 *  non-empty value is a report id. */
const TYPE_PREFIX = 'type:';

function managedTypeOf(row: Record<string, unknown>): ManagedEvidenceReportType | null {
  if (row.portalSelfService !== true) return null;
  return MANAGED_EVIDENCE_REPORT_TYPES.find((type) => type === row.type) ?? null;
}

/** The client refuses a 2xx that is no answer of the API: that, too, leaves open whether it was saved. */
const isLost = (status: number, code: string | undefined, body: unknown) =>
  isUnknownOutcome(status, code, body) || (status >= 200 && status < 300);

export interface DeliverableFormProps {
  fetcher: Fetcher;
  orgId: string;
  /** When set, the deliverable is pinned to this contract and the contract
   *  picker is hidden. */
  contractId?: string | null;
  /** Contracts to choose from when `contractId` is not fixed. */
  contractOptions?: Array<{ id: string; name: string; startDate?: string | null }>;
  /** How many contracts there are; more than `contractOptions` = the choice is cut and says so. */
  contractsTotal?: number;
  /** The list may hold only the first contracts; how many there are is not known. */
  contractsLimited?: boolean;
  /** Start date of the pinned `contractId`; the default for `effectiveFrom` (spec §4.1). */
  contractStartDate?: string | null;
  /** Lifecycle of the `contractOptions` load when `contractId` is not fixed:
   *  `'loading'` disables the picker, `'failed'` shows an inline error and
   *  blocks Save — a deliverable that belongs under a contract must never be
   *  silently created standalone because the list did not arrive. */
  contractsState?: 'loading' | 'failed';
  /** Present in edit mode; cadence and anchor date become read-only. */
  initial?: Deliverable;
  onSaved: (d: Deliverable) => void;
  /** Closed before it was known whether a new one was saved: read the list again. The form says it. */
  onUnknown?: () => void;
  onCancel: () => void;
}

interface FormState {
  name: string;
  description: string;
  contractId: string;
  cadence: DeliverableCadence;
  anchorDueDate: string;
  effectiveFrom: string;
  effectiveUntil: string;
  leadDays: string;
  graceDays: string;
  artifactRequired: boolean;
  completionMode: DeliverableCompletionMode;
  /** '' = none, `type:<report type>` or a report id. */
  autoEvidence: string;
  portalVisible: boolean;
  sortOrder: string;
  /** #5808 W03 — internal runbook prose. Never shown to the customer. */
  instructions: string;
  /** #5808 W03 — a pointer to a checklist template seeded onto occurrences'
   *  tickets. '' means none. */
  checklistTemplateId: string;
  /** Who gets the ticket of each occurrence, and its category. '' means none. */
  ownerUserId: string;
  ticketCategoryId: string;
}

function laterOf(a: string, b: string): string {
  return a > b ? a : b;
}

function todayISO(): string {
  return localDateInputValue();
}

function initialState(initial: Deliverable | undefined, fixedContractId: string | null | undefined, contractStartDate?: string | null): FormState {
  if (initial) {
    return {
      name: initial.name,
      description: initial.description ?? '',
      contractId: initial.contractId ?? '',
      cadence: initial.cadence,
      anchorDueDate: initial.anchorDueDate,
      effectiveFrom: initial.effectiveFrom,
      effectiveUntil: initial.effectiveUntil ?? '',
      leadDays: String(initial.leadDays),
      graceDays: String(initial.graceDays),
      artifactRequired: initial.artifactRequired,
      completionMode: initial.completionMode,
      autoEvidence: initial.autoEvidenceReportId ?? '',
      portalVisible: initial.portalVisible,
      sortOrder: String(initial.sortOrder),
      instructions: initial.instructions ?? '',
      checklistTemplateId: initial.checklistTemplateId ?? '',
      ownerUserId: initial.ownerUserId ?? '',
      ticketCategoryId: initial.ticketCategoryId ?? '',
    };
  }
  const today = todayISO();
  return {
    name: '',
    description: '',
    contractId: fixedContractId ?? '',
    cadence: 'monthly',
    anchorDueDate: laterOf(today, (fixedContractId && contractStartDate) || today),
    effectiveFrom: (fixedContractId && contractStartDate) || today,
    effectiveUntil: '',
    leadDays: '7',
    graceDays: '14',
    artifactRequired: true,
    completionMode: 'on_ticket_resolve',
    autoEvidence: '',
    portalVisible: defaultPortalVisibleForCadence('monthly'),
    sortOrder: '0',
    instructions: '',
    checklistTemplateId: '',
    ownerUserId: '',
    ticketCategoryId: '',
  };
}

function intOr(value: string, fallback: number): number {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

const inputClass =
  'w-full rounded-md border bg-background px-2 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-60';
const labelClass = 'block text-xs font-medium text-muted-foreground';

export default function DeliverableForm({
  fetcher,
  orgId,
  contractId: fixedContractId,
  contractOptions,
  contractsTotal,
  contractsLimited = false,
  contractStartDate,
  contractsState,
  initial: opened,
  onSaved,
  onUnknown,
  onCancel,
}: DeliverableFormProps) {
  const { t } = useTranslation('deliverables');
  const { t: tReports } = useTranslation('reports');
  const { t: tCommon } = useTranslation('common');
  const uid = useId();
  const id = (field: string) => `${uid}-${field}`;
  /** Found after a lost answer, with the form changed since: the next Save changes it. */
  const [made, setMade] = useState<Deliverable | null>(null);
  const [form, setForm] = useState<FormState>(() => initialState(opened, fixedContractId, contractStartDate));
  /** Nobody can change these two later. */
  const canBecome = (row: Deliverable, next: FormState) => next.cadence === row.cadence && next.anchorDueDate === row.anchorDueDate;
  const initial = opened ?? (made && canBecome(made, form) ? made : undefined);
  const isEdit = Boolean(initial);
  // #9308: contract start seeds effectiveFrom (and the due date) only until the user edits them.
  const touched = useRef({ effectiveFrom: false, anchorDueDate: false });
  // #9315. Until the user touches the portal toggle it follows the cadence
  // (off for one-time, on for recurring). Edit mode starts "touched": the
  // stored value is a real choice, and cadence is read-only there anyway.
  const [portalTouched, setPortalTouched] = useState(Boolean(opened));
  const [saving, setSaving] = useState(false);
  const lostAnswer = useLostAnswer();
  const [error, setError] = useState<string | null>(null);
  // null = not known (still loading, or the load failed): never shown as "none".
  const [evidenceReports, setEvidenceReports] = useState<EvidenceReportOption[] | null>(null);
  const [evidenceReportsFailed, setEvidenceReportsFailed] = useState(false);
  // #5808 W03 — the checklist-template picker. A failed load must not block
  // the form: it just falls back to offering only "None" (no toast — this is
  // a picker convenience, not a mutation).
  const [templates, setTemplates] = useState<ChecklistTemplate[]>([]);

  useEffect(() => {
    let cancelled = false;
    void listChecklistTemplates(fetcher)
      .then((rows) => {
        if (!cancelled) setTemplates(rows.filter((tpl) => tpl.isActive));
      })
      .catch((err) => {
        // A failed fetch is NOT "this MSP has no checklist templates", and the
        // picker cannot tell the two apart on its own. console.error is the
        // only trace this path can leave — the web app has no client-side
        // Sentry — so log it even though the degrade itself is correct
        // (blocking deliverable creation over an optional picker would be
        // worse). Same precedent as TicketChecklistCard.tsx.
        console.error('[DeliverableForm] failed to load checklist templates', err);
        if (!cancelled) setTemplates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [fetcher]);

  // The picker is always offered when no contract is pinned — an empty list
  // still lets the user confirm "not tied to a contract" deliberately. When
  // EDITING it is offered even if the table pinned a contract (#9302): the pin
  // only fixes where a NEW deliverable lands; an existing one must be movable.
  const showContractPicker = isEdit || !fixedContractId;
  // The current contract stays selectable even if the caller's list omits it
  // (e.g. paused/expired), so opening the dialog never silently re-files the row.
  const pickerOptions = [...(contractOptions ?? [])];
  if (initial?.contractId && !pickerOptions.some((c) => c.id === initial.contractId)) {
    pickerOptions.push({ id: initial.contractId, name: initial.contractName ?? initial.contractId });
  }
  const contractsFailed = showContractPicker && contractsState === 'failed';
  const contractsShown = contractOptions?.length ?? 0;
  const contractsCut = !contractsFailed && contractsShown > 0 && contractsTotal !== undefined && contractsTotal > contractsShown;
  const contractsLoading = showContractPicker && contractsState === 'loading';
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));
  const pickContract = (contractId: string) => {
    const start = contractOptions?.find((c) => c.id === contractId)?.startDate || todayISO();
    setForm((f) => ({
      ...f,
      contractId,
      ...(isEdit || touched.current.effectiveFrom ? {} : { effectiveFrom: start }),
      ...(isEdit || touched.current.anchorDueDate ? {} : { anchorDueDate: laterOf(todayISO(), start) }),
    }));
  };

  // The organization's reports, for two things (#11566): to name the managed
  // definition a picked report type resolves to, and to offer the other reports
  // the API accepts as evidence (`isDeliverableEvidenceReportType` is the rule
  // on both sides). The report types themselves need no load, so a failed one
  // never blocks the form.
  useEffect(() => {
    let cancelled = false;
    setEvidenceReports(null);
    setEvidenceReportsFailed(false);
    void (async () => {
      try {
        const rows = await fetchAllPages<Record<string, unknown>>(async (page, limit) => {
          const res = await fetcher(
            `/reports?orgId=${encodeURIComponent(orgId)}&ownerScope=organization&page=${page}&limit=${limit}`,
            { orgIdOverride: orgId },
          );
          if (!res.ok) throw new ListFetchError(res.status, 'failed to load reports');
          return res.json();
        });
        const usable = (rows ?? []).filter((r) => typeof r.type === 'string' && isDeliverableEvidenceReportType(r.type));
        if (!cancelled) {
          setEvidenceReports(usable.map((r) => ({ id: String(r.id), name: String(r.name), managedType: managedTypeOf(r) })));
        }
      } catch (err) {
        console.error('[DeliverableForm] failed to load evidence reports', err);
        if (!cancelled) setEvidenceReportsFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetcher, orgId]);

  // A linked managed definition is shown as its type. The stored id stays in
  // the form until the user picks something else, so a save does not relink it.
  const linkedType = evidenceReports?.find((r) => r.id === form.autoEvidence)?.managedType;
  const evidenceValue = linkedType ? `${TYPE_PREFIX}${linkedType}` : form.autoEvidence;
  const pickedType = evidenceValue.startsWith(TYPE_PREFIX) ? evidenceValue.slice(TYPE_PREFIX.length) : null;
  const pickedDefinition = pickedType ? evidenceReports?.find((r) => r.managedType === pickedType) : undefined;
  const otherReports = evidenceReports?.filter((r) => r.managedType === null) ?? [];

  const resolvedContractId = (): string | null | undefined => {
    if (showContractPicker) return form.contractId || null;
    if (fixedContractId) return fixedContractId;
    return isEdit ? undefined : null;
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    // Enter in a field submits past the disabled Save button; the guard has to
    // live here too or a failed contracts load still files the row standalone.
    if (saving || contractsFailed) return;
    void lostAnswer.press(send);
  };

  const send = async () => {
    setError(null);
    setSaving(true);
    const pressedAt = Date.now();
    /** What was found after a lost answer was deleted since: it cannot be changed any more. */
    const isGone = (status: number) => status === 404 && !opened && initial !== undefined;
    const sent = {
      name: form.name.trim(),
      contractId: resolvedContractId() ?? null,
      cadence: form.cadence,
      anchorDueDate: form.anchorDueDate,
      effectiveFrom: form.effectiveFrom,
      effectiveUntil: form.effectiveUntil,
      description: form.description,
      instructions: form.instructions,
    };
    try {
      const common = {
        name: form.name.trim(),
        description: form.description.trim() ? form.description.trim() : null,
        effectiveFrom: form.effectiveFrom,
        effectiveUntil: form.effectiveUntil ? form.effectiveUntil : null,
        leadDays: intOr(form.leadDays, 7),
        graceDays: intOr(form.graceDays, 14),
        artifactRequired: form.artifactRequired,
        completionMode: form.completionMode,
        ...(form.autoEvidence.startsWith(TYPE_PREFIX)
          ? { autoEvidenceReportType: form.autoEvidence.slice(TYPE_PREFIX.length) as ManagedEvidenceReportType }
          : { autoEvidenceReportId: form.autoEvidence || null }),
        portalVisible: form.portalVisible,
        sortOrder: intOr(form.sortOrder, 0),
        instructions: form.instructions.trim() || null,
        checklistTemplateId: form.checklistTemplateId || null,
        // Only when changed: the server checks what it is sent, and a person who
        // left in the meantime must not stop the rest from being saved.
        ...(form.ownerUserId !== (initial?.ownerUserId ?? '') ? { ownerUserId: form.ownerUserId || null } : {}),
        ...(form.ticketCategoryId !== (initial?.ticketCategoryId ?? '') ? { ticketCategoryId: form.ticketCategoryId || null } : {}),
      };
      const contractId = resolvedContractId();
      let saved: Deliverable;
      if (initial) {
        // cadence + anchorDueDate are deliberately absent: history is not rewritten (spec §16).
        const body: UpdateDeliverableInput = { ...common, ...(contractId !== undefined ? { contractId } : {}) };
        saved = await runClientAction(() => updateDeliverable(fetcher, orgId, initial.id, body), {
          errorFallback: t('errors.saveFailed'),
          successMessage: t('toast.saved'),
          suppressErrorToast: isGone,
        });
      } else {
        const body: CreateDeliverableInput = {
          ...common,
          contractId: contractId ?? null,
          cadence: form.cadence,
          anchorDueDate: form.anchorDueDate,
        };
        saved = await runClientAction(() => createDeliverable(fetcher, orgId, body), {
          errorFallback: t('errors.saveFailed'),
          successMessage: t('toast.saved'),
          suppressErrorToast: isLost,
        });
      }
      onSaved(saved);
    } catch (err) {
      if (err instanceof ActionError && err.status === 409 && err.code === 'DUPLICATE_NAME') {
        setError(t('errors.duplicateName'));
        return;
      }
      if (initial && err instanceof ActionError && isGone(err.status)) {
        setMade(null);
        const message = tCommon('lostAnswer.gone', { name: initial.name });
        setError(message);
        showToast({ type: 'warning', message });
        onUnknown?.();
        return;
      }
      if (!initial && err instanceof ActionError && isLost(err.status, err.code, err.body)) {
        lostAnswer.begin(async () => {
          const made = await findMade<Deliverable>({
            pressedAt,
            // The whole list: this route has no pages.
            read: () => fetcher(`/orgs/${encodeURIComponent(orgId)}/deliverables?includeInactive=true`),
            fits: (row) => row.name === sent.name && row.contractId === sent.contractId
              && madeBy(row, useAuthStore.getState().user?.id) && holds(row, sent),
          });
          return made && {
            name: made.name,
            done: () => {
              showToast({ type: 'success', message: tCommon('lostAnswer.found', { name: made.name }) });
              onSaved(made);
            },
            keep: () => {
              setMade(made);
              onUnknown?.();
            },
            changes: (now) => {
              const next = now as FormState;
              return canBecome(made, next) || (next.name.trim() === made.name ? 'name' : false);
            },
          };
        }, () => {
          showToast({ type: 'warning', message: tCommon('lostAnswer.closed', { name: sent.name }) });
          onUnknown?.();
        });
        return;
      }
      if (err instanceof ActionError && err.status !== 401) setError(err.message);
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3" data-testid="deliverable-form" noValidate>
      <LostAnswerFields lost={lostAnswer} content={() => form} noticeId={id('lost')} className="space-y-3">
      <div>
        <label htmlFor={id('name')} className={labelClass}>{t('form.name')}</label>
        <input
          id={id('name')}
          className={inputClass}
          value={form.name}
          onChange={(e) => set('name', e.target.value)}
          required
          maxLength={200}
        />
      </div>
      <div>
        <label htmlFor={id('description')} className={labelClass}>{t('form.description')}</label>
        <textarea
          id={id('description')}
          className={inputClass}
          rows={2}
          value={form.description}
          onChange={(e) => set('description', e.target.value)}
          maxLength={2000}
        />
      </div>
      {showContractPicker && (
        <div>
          <label htmlFor={id('contract')} className={labelClass}>{t('form.contract')}</label>
          <select
            id={id('contract')}
            className={inputClass}
            value={form.contractId}
            onChange={(e) => pickContract(e.target.value)}
            disabled={contractsLoading || contractsFailed}
            aria-invalid={contractsFailed || undefined}
            aria-describedby={contractsCut || contractsLimited ? id('contracts-cut') : undefined}
            data-testid="deliverable-form-contract"
          >
            <option value="">{t('form.noContract')}</option>
            {pickerOptions.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          {contractsFailed && (
            <p className="mt-1 text-xs text-destructive" role="alert" data-testid="deliverable-form-contracts-error">
              {t('form.contractsUnavailable')}
            </p>
          )}
          {contractsCut && (
            <p id={id('contracts-cut')} className="mt-1 text-xs text-muted-foreground" data-testid="deliverable-form-contracts-cut">
              {t('form.contractsCut', { shown: formatNumber(contractsShown), total: formatNumber(contractsTotal) })}
            </p>
          )}
          {!contractsCut && contractsLimited && (
            <p id={id('contracts-cut')} className="mt-1 text-xs text-muted-foreground">{t('form.contractsLimit', { limit: CONTRACT_OPTIONS_LIMIT })}</p>
          )}
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={id('cadence')} className={labelClass}>{t('form.cadence')}</label>
          <select
            id={id('cadence')}
            className={inputClass}
            value={form.cadence}
            onChange={(e) => {
              const cadence = e.target.value as DeliverableCadence;
              setForm((f) => ({
                ...f,
                cadence,
                ...(portalTouched ? {} : { portalVisible: defaultPortalVisibleForCadence(cadence) }),
              }));
            }}
            disabled={isEdit}
            data-testid="deliverable-form-cadence"
          >
            {CADENCES.map((c) => (
              <option key={c} value={c}>{t(/* i18n-dynamic */ `cadence.${c}`)}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={id('anchor')} className={labelClass}>{t('form.anchorDueDate')}</label>
          <input
            id={id('anchor')}
            type="date"
            className={inputClass}
            value={form.anchorDueDate}
            onChange={(e) => { touched.current.anchorDueDate = true; set('anchorDueDate', e.target.value); }}
            disabled={isEdit}
            required
            data-testid="deliverable-form-anchor"
          />
        </div>
        <div>
          <label htmlFor={id('from')} className={labelClass}>{t('form.effectiveFrom')}</label>
          <input
            id={id('from')}
            type="date"
            className={inputClass}
            value={form.effectiveFrom}
            onChange={(e) => { touched.current.effectiveFrom = true; set('effectiveFrom', e.target.value); }}
            required
          />
        </div>
        <div>
          <label htmlFor={id('until')} className={labelClass}>{t('form.effectiveUntil')}</label>
          <input
            id={id('until')}
            type="date"
            className={inputClass}
            value={form.effectiveUntil}
            onChange={(e) => set('effectiveUntil', e.target.value)}
          />
        </div>
        <div>
          <label htmlFor={id('lead')} className={labelClass}>{t('form.leadDays')}</label>
          <input
            id={id('lead')}
            type="number"
            min={0}
            max={365}
            className={inputClass}
            value={form.leadDays}
            onChange={(e) => set('leadDays', e.target.value)}
          />
        </div>
        <div>
          <label htmlFor={id('grace')} className={labelClass}>{t('form.graceDays')}</label>
          <input
            id={id('grace')}
            type="number"
            min={0}
            max={365}
            className={inputClass}
            value={form.graceDays}
            onChange={(e) => set('graceDays', e.target.value)}
          />
        </div>
        <div>
          <label htmlFor={id('mode')} className={labelClass}>{t('form.completionMode.label')}</label>
          <select
            id={id('mode')}
            className={inputClass}
            value={form.completionMode}
            onChange={(e) => set('completionMode', e.target.value as DeliverableCompletionMode)}
          >
            {COMPLETION_MODES.map((m) => (
              <option key={m} value={m}>{t(/* i18n-dynamic */ `form.completionMode.${m}`)}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={id('sort')} className={labelClass}>{t('form.sortOrder')}</label>
          <input
            id={id('sort')}
            type="number"
            min={0}
            className={inputClass}
            value={form.sortOrder}
            onChange={(e) => set('sortOrder', e.target.value)}
          />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <OwnerField
          fetcher={fetcher}
          orgId={orgId}
          value={form.ownerUserId}
          saved={initial?.ownerUserId ?? ''}
          onChange={(value) => set('ownerUserId', value)}
          className={inputClass}
          labelClassName={labelClass}
        />
        <TicketCategoryField
          fetcher={fetcher}
          orgId={orgId}
          value={form.ticketCategoryId}
          saved={initial?.ticketCategoryId ?? ''}
          onChange={(value) => set('ticketCategoryId', value)}
          className={inputClass}
          labelClassName={labelClass}
        />
      </div>
      <div>
        <label htmlFor={id('autoEvidenceReport')} className={labelClass}>{t('form.autoEvidenceReport')}</label>
        <select
          id={id('autoEvidenceReport')}
          className={inputClass}
          value={evidenceValue}
          onChange={(e) => set('autoEvidence', e.target.value)}
          aria-describedby={id('autoEvidenceHelp')}
          data-testid="deliverable-auto-evidence-report"
        >
          <option value="">{t('form.autoEvidenceNone')}</option>
          <optgroup label={t('form.autoEvidenceTypes')}>
            {MANAGED_EVIDENCE_REPORT_TYPES.map((type) => (
              <option key={type} value={`${TYPE_PREFIX}${type}`}>
                {tReports(/* i18n-dynamic */ `reports.reportsList.reportTypes.${type}`)}
              </option>
            ))}
          </optgroup>
          {otherReports.length > 0 && (
            <optgroup label={t('form.autoEvidenceOwnReports')}>
              {otherReports.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </optgroup>
          )}
          {/* A linked report that is not in the list (not loaded, archived, no
              access) must stay selectable, or a save would show "None" while
              silently keeping the id. */}
          {evidenceValue && !pickedType && !otherReports.some((r) => r.id === evidenceValue) && (
            <option value={evidenceValue}>{evidenceValue}</option>
          )}
        </select>
        <div id={id('autoEvidenceHelp')} className="mt-1 space-y-1 text-xs text-muted-foreground">
          <p>{t('form.autoEvidenceHelp')}</p>
          {pickedType && evidenceReports && (
            <p data-testid="deliverable-auto-evidence-target">
              {pickedDefinition
                ? t('form.autoEvidenceTarget', { name: pickedDefinition.name })
                : t('form.autoEvidenceTargetNew')}
            </p>
          )}
          {evidenceReportsFailed && (
            <p data-testid="deliverable-auto-evidence-load-failed">{t('form.autoEvidenceLoadFailed')}</p>
          )}
        </div>
      </div>
      <div className="space-y-1.5">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.artifactRequired}
            onChange={(e) => set('artifactRequired', e.target.checked)}
            data-testid="deliverable-form-artifact-required"
          />
          {t('form.artifactRequired')}
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.portalVisible}
            onChange={(e) => {
              setPortalTouched(true);
              set('portalVisible', e.target.checked);
            }}
            data-testid="deliverable-form-portal-visible"
          />
          {t('form.portalVisible')}
        </label>
      </div>
      <div>
        <label htmlFor={id('instructions')} className={labelClass}>{t('form.instructions')}</label>
        <textarea
          id={id('instructions')}
          className={inputClass}
          rows={3}
          value={form.instructions}
          onChange={(e) => set('instructions', e.target.value)}
          maxLength={10000}
        />
        <p className="mt-1 text-xs text-muted-foreground" data-testid="deliverable-instructions-hint">
          {t('form.instructionsHint')}
        </p>
      </div>
      <div>
        <label htmlFor={id('checklistTemplate')} className={labelClass}>{t('form.checklistTemplate')}</label>
        <select
          id={id('checklistTemplate')}
          className={inputClass}
          value={form.checklistTemplateId}
          onChange={(e) => set('checklistTemplateId', e.target.value)}
          data-testid="deliverable-checklist-template"
        >
          <option value="">{t('form.checklistTemplateNone')}</option>
          {templates.map((tpl) => (
            <option key={tpl.id} value={tpl.id}>
              {tpl.orgId === null ? `${tpl.name} — ${t('form.checklistTemplateAllOrgs')}` : tpl.name}
            </option>
          ))}
        </select>
        <a
          href="/settings/ticket-checklist-templates"
          className="mt-1 inline-block text-xs text-muted-foreground underline hover:text-foreground"
        >
          {t('form.checklistTemplateManage')}
        </a>
      </div>
      </LostAnswerFields>
      {error && (
        <p className="text-sm text-destructive" role="alert" data-testid="deliverable-form-error">
          {error}
        </p>
      )}
      <LostAnswerNotice lost={lostAnswer} id={id('lost')} testId="deliverable-form-lost" />
      <div className="flex justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
          data-testid="deliverable-form-cancel"
        >
          {t('actions.cancel')}
        </button>
        <button
          type="submit"
          disabled={saving || !form.name.trim() || contractsFailed}
          {...heldBy(lostAnswer, id('lost'))}
          className={`rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 ${HELD_BUTTON}`}
          data-testid="deliverable-form-save"
        >
          {t('actions.save')}
        </button>
      </div>
    </form>
  );
}
