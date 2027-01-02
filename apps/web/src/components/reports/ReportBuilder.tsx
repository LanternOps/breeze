import { useEffect, useMemo, useRef, useState } from 'react';
import type { ElementType, FormEvent, MutableRefObject } from 'react';
import { flushSync } from 'react-dom';
import {
  Activity,
  Bell,
  Calendar,
  Loader2,
  Mail,
  Monitor,
  Package,
  Save,
  Shield,
  X
} from 'lucide-react';
import { unappliedReportRules } from '@breeze/shared';
import { cn } from '@/lib/utils';
import type { ReportFormat, ReportSchedule, ReportType } from './ReportsList';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { OrgPickerField, useReportTargetOrg } from './OrgPickerField';
import { runAction, ActionError } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import { ReportDeviceScopeField, reportTypeHasGroupScope } from './ReportDeviceScopeField';
import { useTranslation } from 'react-i18next';
import { isBusinessReportType } from './businessReportAccess';
import { hasTemplateOptionsForm } from './templateReportTypes';
import { BUSINESS_REFUSED_CONFIG_KEYS, isSelectorlessOrgReportType, omitConfigKeys } from './businessReportConfig';
import { CoversControl } from './series/CoversControl';
import { SeriesRecipientsSection } from './series/SeriesRecipientsSection';
import { availableCoversModes, coversFromSeries, firstCoveredOrgId, isSeriesEligibleReportType, sameTargets, stripSeriesConfig } from './series/seriesConfig';
import { useDefaultReportOwnerScope } from './ReportOwnerScopeField';
import { createSeries, replaceSeriesTargets, updateSeries } from './series/seriesApi';
import type { CoversValue, SeriesDetail } from './series/types';
import {
  BUILDER_REPORT_TYPES,
  BUILDER_STATE_KEYS,
  NEW_REPORT_PERIOD,
  buildReportConfig,
  isRecord,
  readDateRange,
  reportTypeHasPeriod,
  reportTypeSurvivesBuilder,
  storableConfig,
  stringList,
  type BuilderReportType,
  type ReportDateRange,
} from './builderReportConfig';
import { ReportDateRangeField, dateRangeIssue } from './ReportDateRangeField';
import { FixedFiltersLine } from './FixedFiltersLine';
import { ReportLivePreview } from './ReportLivePreview';
import { deniedReason, refusalReason, rowsKey, type GenerateReportRequest } from './previewRequest';
import { ContactRecipientsField, useContactRecipients, type ContactOption, openWithFailedContacts } from './contactRecipients';
import { ReportCreateLost } from './ReportCreateLost';
import { isRunTime } from './storedSchedule';
import { UnappliedRulesNotice, ruleFieldSection } from './UnappliedRulesNotice';

export type ReportBuilderFormValues = {
  name?: string;
  type: ReportType;
  schedule?: ReportSchedule;
  scheduleTime?: string;
  scheduleDay?: string;
  scheduleDate?: string;
  format?: ReportFormat;
  emailRecipients?: string[];
  /** Null = the report covers all time. Left out: a new report starts at 30
   *  days, a stored one covers all time. */
  dateRange?: ReportDateRange | null;
  filters?: Record<string, unknown>;
};

type ReportBuilderProps = {
  mode?: 'create' | 'edit' | 'adhoc' | 'builder';
  defaultValues?: Partial<ReportBuilderFormValues>;
  reportId?: string;
  /**
   * The report's stored `config`. PUT /reports/:id replaces `config` wholesale,
   * so anything the builder doesn't reconstruct is dropped on save. Report types
   * that carry their own config — `security_compliance_posture`,
   * `executive_summary` — must pass it here or their settings are silently reset
   * to schema defaults on the next edit.
   */
  baseConfig?: Record<string, unknown>;
  /**
   * The report being edited is partner-owned (`orgId` null, covers all the
   * partner's organizations, #3198). Its PUT must OMIT `orgId` entirely: the
   * API answers 400 `report_ownership_immutable` for any `orgId` on a
   * partner-owned row, `null` included, and ownership never changes on edit.
   */
  partnerOwned?: boolean;
  /**
   * Edit an existing multi-org report series (W03). The builder renders the
   * Covers control locked to series mode and saves through
   * PATCH /reports/series/:id (+ PUT /targets when the targets changed).
   * Mutually exclusive with `reportId`.
   */
  series?: SeriesDetail;
  /**
   * Multi-org series W01: the org to preselect in the All-organizations org
   * picker (the templates page passes the org chosen on the page). Ignored
   * when the switcher names an org, and in edit mode.
   */
  defaultOrgId?: string | null;
  /**
   * Edit mode: the org the edited report belongs to (ReportEditPage passes
   * `report.orgId`). Contact recipients are that org's contacts, whatever the
   * header switcher shows (All organizations included). Null for a
   * partner-owned report, which takes no contact recipients.
   */
  reportOrgId?: string | null;
  /**
   * The caller's own options (rendered outside the builder, e.g. a business
   * report's options panel on the edit page) are invalid: submit is disabled
   * and a submission is ignored, so a value the API would 400 on never leaves.
   */
  /** A text is the reason; `true` means an option above the form is not valid. */
  submitBlocked?: boolean | string;
  /** A save started or ended: a host with options of its own locks them meanwhile. */
  onSavingChange?: (saving: boolean) => void;
  /** `generated` is the /reports/generate response and `request` what was asked; both only in adhoc mode. */
  onSubmit?: (generated?: unknown, request?: GenerateReportRequest) => void | Promise<void>;
  /** Adhoc mode: show the report this request makes. */
  onPreview?: (request: GenerateReportRequest) => void | Promise<void>;
  /** Adhoc mode: the request that the choices on the form stand for now, or
   *  null while they make none. Called on opening and after each change. */
  onRequestChange?: (request: GenerateReportRequest | null) => void;
  /** Adhoc mode: Generate was pressed; `onSubmit` brings its result. */
  onGenerateStart?: () => void;
  onCancel?: () => void;
  /** Filled with what the Cancel button does (it asks first when there are
   *  unsaved edits), for a host with a close button of its own. */
  cancelRef?: MutableRefObject<(() => void) | null>;
};

const REPORT_TYPE_ICONS: Record<BuilderReportType, ElementType> = {
  device_inventory: Monitor,
  alert_summary: Bell,
  software_inventory: Package,
  compliance: Shield,
  performance: Activity
};

/** Listed only for a report opened as one-time (see `offersOneTime`). */
const oneTimeScheduleOption: { value: ReportSchedule; label: string; description: string } =
  { value: 'one_time', label: 'One-time', description: 'Run only when generated' };

const scheduleOptions: { value: ReportSchedule; label: string; description: string }[] = [
  { value: 'daily', label: 'Daily', description: 'Run every day' },
  { value: 'weekly', label: 'Weekly', description: 'Run once a week' },
  { value: 'monthly', label: 'Monthly', description: 'Run once a month' }
];

const exportFormatOptions: { value: ReportFormat; label: string; description: string }[] = [
  { value: 'pdf', label: 'PDF', description: 'Formatted document' },
  { value: 'csv', label: 'CSV', description: 'Comma-separated values' },
  { value: 'excel', label: 'Excel', description: 'Spreadsheet workbook' }
];

const weekDays = [
  { value: 'monday', label: 'Monday' },
  { value: 'tuesday', label: 'Tuesday' },
  { value: 'wednesday', label: 'Wednesday' },
  { value: 'thursday', label: 'Thursday' },
  { value: 'friday', label: 'Friday' },
  { value: 'saturday', label: 'Saturday' },
  { value: 'sunday', label: 'Sunday' }
];

/** Stored on a report, but not a day that the form offers: shown as it is. */
const isUnknownDay = (day: string) => !weekDays.some(({ value }) => value === day);

/** What a performance report without a period covers (metricsStore `reportRange`). */
const PERFORMANCE_DEFAULT_DAYS = 30;

const monthDays = Array.from({ length: 28 }, (_, index) => String(index + 1));
/** The schedule runs on the last day of a month that has no 31st. */
const LAST_DAY_OF_MONTH = '31';

// A loaded schedule is kept as it is, one_time included: saving must never
// change a report's cadence the user did not touch. Only a missing one
// defaults (to weekly, the builder's create default).
const normalizeSchedule = (value?: ReportSchedule): ReportSchedule => value ?? 'weekly';

export default function ReportBuilder({
  mode = 'create',
  defaultValues,
  reportId,
  baseConfig,
  partnerOwned = false,
  series,
  defaultOrgId,
  reportOrgId,
  submitBlocked = false,
  onSavingChange,
  onSubmit,
  onPreview,
  onRequestChange,
  onGenerateStart,
  onCancel,
  cancelRef
}: ReportBuilderProps) {
  const { t } = useTranslation('reports');
  const { currentOrgId } = useOrgStore();
  // Multi-org series W01 (spec §3.7): create/builder/adhoc need an org; edit
  // never re-homes a report, and a partner-owned report has no org at all.
  // Covers (W03): one org / one per org / combined. Create mode, and the locked
  // series edit; ownership is immutable once a report exists. Which org a
  // single-org report targets stays with W01's useReportTargetOrg below.
  const [covers, setCovers] = useState<CoversValue>(() => (series ? coversFromSeries(series) : { mode: 'org' }));
  const seriesMode = covers.mode === 'series';
  const showCovers = mode === 'create' || Boolean(series);
  const { canChoose: coversPartnerWide } = useDefaultReportOwnerScope();
  const orgTarget = useReportTargetOrg(defaultOrgId ?? null);
  const orgPickerApplies = mode !== 'edit' && !partnerOwned;
  // W03: a series has no single org. Its live preview reads the first org it
  // covers; its create/edit never sends an orgId (submitSeries returns before
  // the org payload is used). The org-required guard applies to org mode only.
  // Edit (no picker): the report's own org, whatever the switcher shows.
  const targetOrgId =
    covers.mode === 'series'
      ? firstCoveredOrgId(covers, orgTarget.options)
      : orgPickerApplies ? orgTarget.orgId : (reportOrgId ?? currentOrgId);
  const orgMissing = orgPickerApplies && covers.mode === 'org' && orgTarget.missing;
  // No org yet only because the org list has not arrived: the preview waits
  // rather than POST without an org (400 for a partner with several orgs).
  const previewOrgPending = !targetOrgId && orgTarget.pending;
  // A type the builder does not make (a business or curated template type, the
  // Executive Summary) keeps its own type: the builder then shows the report
  // details and the delivery section only.
  const givenType = defaultValues?.type ?? 'device_inventory';
  const [chosenType, setChosenType] = useState<BuilderReportType>(
    reportTypeSurvivesBuilder(givenType) ? givenType : 'device_inventory'
  );
  const reportType: ReportType = reportTypeSurvivesBuilder(givenType) ? chosenType : givenType;
  const builderType = reportTypeSurvivesBuilder(reportType) ? reportType : null;

  // The Covers card renders only when it has something to show (W03 final
  // review): more than one mode, W01's org picker, or the "can't fan out" note.
  const coversType: string = series ? series.series.type : reportType;
  const coversCardHasContent =
    Boolean(series)
    || availableCoversModes(coversType, coversPartnerWide).length > 1
    || (orgPickerApplies && orgTarget.pickerVisible)
    || (coversPartnerWide && !isBusinessReportType(coversType) && !isSeriesEligibleReportType(coversType));
  const [reportName, setReportName] = useState(defaultValues?.name ?? '');
  const [schedule, setSchedule] = useState<ReportSchedule>(normalizeSchedule(defaultValues?.schedule));
  // A one-time report (one being edited, or a one-time template's) keeps a
  // One-time choice next to the recurring ones; nothing else offers it, and a
  // multi-org report (recurring-only, submitSeries) never does.
  const offersOneTime = defaultValues?.schedule === 'one_time' && !seriesMode;
  const visibleScheduleOptions = offersOneTime ? [oneTimeScheduleOption, ...scheduleOptions] : scheduleOptions;
  const [scheduleTime, setScheduleTime] = useState(defaultValues?.scheduleTime ?? '09:00');
  const [scheduleDay, setScheduleDay] = useState(defaultValues?.scheduleDay ?? 'monday');
  const [scheduleDate, setScheduleDate] = useState(defaultValues?.scheduleDate ?? '1');
  const [format, setFormat] = useState<ReportFormat>(defaultValues?.format ?? 'pdf');
  const [emailRecipients, setEmailRecipients] = useState<string[]>(defaultValues?.emailRecipients ?? []);
  // Contact recipients are refused by the API for every business report type
  // (409 `report_type_partner_only_delivery`, org-owned included) and for any
  // partner-owned report (409 `partner_owned_report`: contact recipients hang
  // off an org-only composite FK). A picker that can only 409 is a silent
  // failure, so both skip the contacts fetch and deliver through the
  // free-text email list alone, which the worker already sends to.
  const businessType = isBusinessReportType(defaultValues?.type);
  const contactRecipientsRefused = businessType || partnerOwned;
  const [emailInput, setEmailInput] = useState('');
  const [emailError, setEmailError] = useState<string>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);
  /** The request that makes the report got no answer: it may exist. */
  const [createLost, setCreateLost] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState<string>();
  // Device groups the report is scoped to (#13138): config.filters.groupIds.
  const [groupIds, setGroupIds] = useState<string[]>(() => stringList(defaultValues?.filters?.groupIds));
  // Partner-wide ids stored on a series that the picker no longer lists.
  const [unavailableGroupIds, setUnavailableGroupIds] = useState<string[]>([]);
  // The period: what is stored (or a new report's 30 days) until the user
  // chooses another, so an untouched one is saved exactly as it was.
  const initialPeriod =
    defaultValues?.dateRange || (mode === 'edit' || (defaultValues?.dateRange === null && reportTypeHasPeriod(givenType)))
      ? readDateRange(defaultValues?.dateRange)
      : NEW_REPORT_PERIOD;
  const [periodEdit, setPeriodEdit] = useState<{ dateRange: ReportDateRange | null } | null>(null);
  const period = periodEdit ? periodEdit.dateRange : initialPeriod;
  const showPeriod = builderType !== null && reportTypeHasPeriod(builderType);
  const periodIssue = showPeriod && periodEdit ? dateRangeIssue(periodEdit.dateRange) : null;
  // Rules the old builder stored and no report ever applied (spec §3.6).
  const unappliedRules = useMemo(() => (builderType ? unappliedReportRules(builderType, baseConfig) : []), [builderType, baseConfig]);
  const [rulesRemoved, setRulesRemoved] = useState(false);
  const [userPickedOrg, setUserPickedOrg] = useState<string | null>(null);

  // Of a saved report its own org, never the header switcher's: under All
  // organizations the switcher names none, and under another org it names the
  // wrong one. `currentOrgId` only for a caller that does not say.
  const recipients = useContactRecipients({
    orgId: reportId ? (reportOrgId ?? currentOrgId) : targetOrgId,
    reportId,
    enabled: mode !== 'adhoc' && covers.mode === 'org' && schedule !== 'one_time' && !contactRecipientsRefused
  });
  // The server asks for `reports:export` (and MFA) to add someone who receives a report.
  const { permissions, can } = usePermissions();
  const recipientsLocked = permissions !== undefined && !can('reports', 'export');
  /** What the last save already stored, when the part after it failed. */
  const savedPart = useRef<string | null>(null);
  /** A change of the organizations got no answer or an error: which ones the server has is not known. */
  const targetsUnsure = useRef(false);

  // Group scope applies only to the report types whose generator reads it. A
  // new series drops the ids the partner picker does not list (organization
  // groups). A stored one keeps its own: dropping its only group unasked would
  // widen the report to every device.
  const groupScopeApplies = builderType !== null && reportTypeHasGroupScope(builderType) && !partnerOwned;
  const effectiveGroupIds = useMemo(
    () => (!groupScopeApplies ? [] : seriesMode && !series ? groupIds.filter((id) => !unavailableGroupIds.includes(id)) : groupIds),
    [groupScopeApplies, seriesMode, series, groupIds, unavailableGroupIds]
  );

  // The one configuration that Save stores, the preview shows and the ad hoc
  // page generates. What a template brings limits only the type it was made for.
  const inheritedFilters = isRecord(defaultValues?.filters) && reportType === givenType ? defaultValues.filters : undefined;
  const rowsConfig = builderType
    ? buildReportConfig({
        type: builderType,
        baseConfig: baseConfig ?? (mode === 'edit' ? {} : undefined),
        filters: inheritedFilters ?? (isRecord(baseConfig?.filters) ? baseConfig.filters : undefined),
        groupIds: groupScopeApplies ? effectiveGroupIds : undefined,
        dateRange: periodEdit ? periodEdit.dateRange : mode === 'edit' ? undefined : initialPeriod,
        removeUnappliedRules: rulesRemoved
      })
    : null;
  const deliveryConfig = {
    schedule: { time: scheduleTime, day: scheduleDay, date: scheduleDate },
    emailRecipients
  };
  const reportConfig = (): Record<string, unknown> => {
    if (rowsConfig) return { ...rowsConfig, ...deliveryConfig };
    // Business report types (#3198) are builder-opaque: their options come from
    // their own form via `baseConfig`, and the server REFUSES the builder's
    // selectors on them (dateRange/filters/… → 400). So the builder contributes
    // only the delivery keys the schedule worker reads.
    if (businessType) return { ...omitConfigKeys(baseConfig, BUSINESS_REFUSED_CONFIG_KEYS), ...deliveryConfig };
    const base = storableConfig(baseConfig ?? {});
    // Curated template types (#9265) own their options via `baseConfig` too.
    // Builder state stored on them by an older version is dropped on save.
    if (hasTemplateOptionsForm(reportType)) {
      return {
        ...omitConfigKeys(
          base,
          isSelectorlessOrgReportType(reportType)
            ? [...BUILDER_STATE_KEYS, ...BUSINESS_REFUSED_CONFIG_KEYS]
            : BUILDER_STATE_KEYS
        ),
        ...deliveryConfig
      };
    }
    // The Executive Summary: no options here, and nothing of the builder's.
    return { ...omitConfigKeys(base, [...BUILDER_STATE_KEYS, 'legacyFilters', 'exportFormats']), ...deliveryConfig };
  };
  const seriesConfig = (config: Record<string, unknown>) =>
    stripSeriesConfig(config, { partnerGroupIds: new Set(effectiveGroupIds) });

  // Live preview: only for a type the builder makes, and not on the ad hoc
  // page, which shows its own. It waits until the report can be made.
  const showLivePreview = builderType !== null && mode !== 'adhoc';
  const previewNeedsOrg = orgMissing || (seriesMode && !targetOrgId && !orgTarget.pending);
  const previewRequest: GenerateReportRequest | null =
    !showLivePreview || previewNeedsOrg || previewOrgPending || periodIssue
      ? null
      : {
          type: reportType,
          // Who receives the report says nothing about its rows.
          config: omitConfigKeys(seriesMode ? seriesConfig(reportConfig()) : reportConfig(), ['emailRecipients']),
          format,
          // A saved report brings its organization and its stored sites. An
          // older server does not know `reportId`, so it is told the organization.
          ...(mode === 'edit' && reportId
            ? { reportId, ...(reportOrgId ? { orgId: reportOrgId } : {}) }
            : targetOrgId ? { orgId: targetOrgId } : {})
        };
  const previewWaiting = previewNeedsOrg
    ? t('reports.orgPicker.previewNeedsOrg')
    : periodIssue === 'missing'
      ? t('reports.reportBuilder.livePreview.needsPeriod')
      : periodIssue
        ? t(/* i18n-dynamic */ `reports.reportPeriod.errors.${periodIssue}`)
        : undefined;

  // SF9: leaving with unsaved edits asks first. Of the organization only the
  // user's own choice counts: a default can arrive after the form opened.
  const formState = JSON.stringify([
    reportName, reportType, period, groupIds, format, schedule, scheduleTime, scheduleDay, scheduleDate,
    emailInput, baseConfig ?? null, covers, userPickedOrg, rulesRemoved
  ]);
  const [initialFormState] = useState(formState);
  const [savedRecipients, setSavedRecipients] = useState(emailRecipients);
  const [leaving, setLeaving] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const dirty =
    mode !== 'adhoc' && !leaving
    && (formState !== initialFormState || JSON.stringify(emailRecipients) !== JSON.stringify(savedRecipients) || recipients.dirty);
  useUnsavedGuard(dirty, t('reports.reportBuilder.unsaved.leave'));
  /** Saved or discarded: the navigation that follows must not ask again. */
  const releaseGuard = () => flushSync(() => setLeaving(true));
  const cancel = onCancel ?? (() => void navigateTo('/reports'));
  const requestCancel = () => {
    if (dirty) setConfirmingDiscard(true);
    else cancel();
  };
  useEffect(() => {
    if (!cancelRef) return;
    cancelRef.current = requestCancel;
    return () => {
      cancelRef.current = null;
    };
  });

  const getWeekDayLabel = (day: string) => t(/* i18n-dynamic */ `reports.reportBuilder.weekDays.${day}`);
  const getScheduleOptionLabel = (value: ReportSchedule) =>
    t(/* i18n-dynamic */ `reports.reportBuilder.scheduleOptions.${value}.label`);
  const getExportFormatLabel = (value: ReportFormat) =>
    t(/* i18n-dynamic */ `reports.reportBuilder.exportFormats.${value}.label`);
  // The worker attaches CSV for the Excel format (services/reportDelivery.ts).
  const excelSentAsCsv = schedule !== 'one_time';
  const getExportFormatDescription = (value: ReportFormat) =>
    value === 'excel' && excelSentAsCsv ? t('reports.reportBuilder.exportFormats.excel.scheduled') : t(/* i18n-dynamic */ `reports.reportBuilder.exportFormats.${value}.description`);

  const addEmailRecipient = () => {
    const trimmed = emailInput.trim();
    if (!trimmed) return;
    const isValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
    if (!isValid) {
      setEmailError(t('reports.reportBuilder.errors.validEmail'));
      return;
    }
    setEmailError(undefined);
    setEmailRecipients(prev => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setEmailInput('');
  };

  const removeEmailRecipient = (email: string) => {
    setEmailRecipients(prev => prev.filter(item => item !== email));
  };

  async function convertLegacyRecipient(email: string): Promise<void> {
    if (!reportId) return;
    try {
      const data = await runAction<{ data: ContactOption }>({
        request: () => fetchWithAuth(
          `/reports/${reportId}/recipients/convert`,
          {
            method: 'POST',
            body: JSON.stringify({ email })
          }
        ),
        successMessage: t('reports.reportBuilder.recipients.converted'),
        errorFallback: t('reports.reportBuilder.recipients.convertFailed'),
        friendly: (code) => code === 'MFA_REQUIRED'
          ? t('reports.reportBuilder.recipients.mfaRequired')
          : undefined
      });
      const withoutConverted = (current: string[]) =>
        current.filter(value => value.toLowerCase() !== email.toLowerCase());
      setEmailRecipients(withoutConverted);
      setSavedRecipients(withoutConverted);
      recipients.addSaved(data.data);
    } catch (actionError) {
      if (actionError instanceof ActionError && actionError.status === 401) return;
      if (!(actionError instanceof ActionError)) {
        setError(t('reports.reportBuilder.recipients.convertFailed'));
      }
    }
  }

  /** Ad hoc: what Preview, Refresh and Generate send. No delivery keys: nothing is saved. */
  const adhocRequest = (): GenerateReportRequest => ({
    type: reportType,
    config: rowsConfig ?? {},
    format,
    ...(targetOrgId ? { orgId: targetOrgId } : {})
  });

  const currentRequest = mode === 'adhoc' && !orgMissing && !previewOrgPending && !periodIssue ? adhocRequest() : null;
  const currentKey = currentRequest && rowsKey(currentRequest);
  useEffect(() => {
    onRequestChange?.(currentRequest);
    // Not on each render: the key and the format stand for the request.
  }, [currentKey, format, onRequestChange]);

  const handlePreview = async () => {
    if (!onPreview) return;
    if (orgMissing) {
      setError(t('reports.orgPicker.previewNeedsOrg'));
      return;
    }
    setPreviewing(true);
    setError(undefined);
    try {
      await onPreview(adhocRequest());
    } catch (err) {
      setError(err instanceof Error ? err.message : t('reports.reportBuilder.errors.generatePreview'));
    } finally {
      setPreviewing(false);
    }
  };

  type SeriesSubmitPayload = {
    name: string;
    type: string;
    schedule?: ReportSchedule;
    format: ReportFormat;
    config: Record<string, unknown>;
  };

  /** Create or edit a series. Owns its navigation: a saved series lands on its
   *  drill-down (`/reports#series/<id>`), not on the host's onSubmit. */
  const submitSeries = async (payload: SeriesSubmitPayload) => {
    if (covers.mode !== 'series') return;
    if (covers.targetMode === 'selected' && covers.orgIds.length === 0) {
      setError(t('reports.series.targeting.noneSelected'));
      return;
    }
    // Recurring-only. One-time is offered only for a report opened as
    // one-time; a multi-org report needs a recurring choice, never a silent
    // substitution.
    if (!payload.schedule || payload.schedule === 'one_time') {
      setError(t('reports.series.schedule.required'));
      return;
    }
    const config = seriesConfig(payload.config);
    const targets = { targetMode: covers.targetMode, orgIds: covers.orgIds };
    setSaving(true);
    try {
      if (series) {
        const id = series.series.id;
        const definition = { name: payload.name, format: payload.format, schedule: payload.schedule, config, recipientRule: covers.recipientRule, internalCc: covers.internalCc };
        // Two requests: "saved" is said after both, and the next try after a failure repeats only what is missing.
        const definitionKey = JSON.stringify(definition);
        if (savedPart.current !== definitionKey) {
          await updateSeries(id, definition, { errorFallback: t('reports.series.builder.saveFailed') });
          savedPart.current = definitionKey;
        }
        // Only when changed: PUT /targets bumps the revision and reconciles.
        if (targetsUnsure.current || !sameTargets(targets, { targetMode: series.series.targetMode, orgIds: series.targets })) {
          try {
            targetsUnsure.current = true;
            await replaceSeriesTargets(id, targets, { errorFallback: t('reports.series.builder.targetsFailed') });
            targetsUnsure.current = false;
          } catch (err) {
            setError(t('reports.series.builder.targetsFailed'));
            throw err;
          }
        }
        showToast({ type: 'success', message: t('reports.series.builder.saved', { name: payload.name }) });
        releaseGuard();
        void navigateTo(`/reports#series/${id}`);
        return;
      }
      const created = await createSeries(
        { name: payload.name, type: payload.type, format: payload.format, schedule: payload.schedule, config, ...targets, recipientRule: covers.recipientRule, internalCc: covers.internalCc },
        { errorFallback: t('reports.series.builder.saveFailed'), successMessage: t('reports.series.builder.created', { name: payload.name }) },
      );
      const id = created?.series?.id;
      releaseGuard();
      void navigateTo(id ? `/reports#series/${id}` : '/reports');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!series && err instanceof ActionError && err.status === 0) setCreateLost(true);
      if (!(err instanceof ActionError)) {
        setError((shown) => shown ?? (err instanceof Error ? err.message : t('reports.series.builder.saveFailed')));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleFormSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitBlocked || periodIssue || createLost) return;
    setError(undefined);
    setEmailError(undefined);

    // Multi-org series W01: never send a create that would 400 on orgId.
    if (orgMissing) {
      setError(t('reports.orgPicker.required'));
      return;
    }

    if (mode !== 'adhoc' && !reportName.trim()) {
      setError(t('reports.reportBuilder.errors.reportNameRequired'));
      return;
    }

    const payload = {
      name: reportName.trim() || 'Untitled Report',
      type: reportType,
      schedule,
      format,
      ...(targetOrgId && !partnerOwned ? { orgId: targetOrgId } : {}),
      config: reportConfig()
    };

    if (covers.mode === 'series') {
      await submitSeries(payload);
      return;
    }

    setSaving(true);
    try {
      if (mode === 'adhoc') {
        // One-off generation: nothing is saved or scheduled. The result goes
        // to the host so it renders what was generated (no second request).
        const request = adhocRequest();
        onGenerateStart?.();
        const generated = await runAction<unknown>({
          request: () =>
            fetchWithAuth('/reports/generate', {
              method: 'POST',
              body: JSON.stringify(request)
            }),
          errorFallback: t('reports.reportBuilder.errors.generateReport'),
          // Some refusals hold a code in `error` and their words in `message`.
          friendly: (_code, _message, body) => refusalReason(409, body) ?? deniedReason(body),
          onUnauthorized: () => {
            void navigateTo('/login', { replace: true });
          }
        });

        await onSubmit?.(generated, request);
      } else {
        const isEdit = mode === 'edit' && Boolean(reportId);

        const said = isEdit
          ? t('reports.reportBuilder.success.updated', { name: payload.name })
          : t('reports.reportBuilder.success.created', { name: payload.name });
        const onUnauthorized = () => {
          void navigateTo('/login', { replace: true });
        };
        // "Saved" is said after the contacts, and the next try after a failure repeats only what is missing.
        const payloadKey = JSON.stringify(payload);
        let savedId = reportId;
        if (savedPart.current !== payloadKey) {
          const saved = await runAction<{ id?: string } | null>({
            request: () =>
              isEdit
                ? fetchWithAuth(`/reports/${reportId}`, {
                    method: 'PUT',
                    body: JSON.stringify(payload)
                  })
                : fetchWithAuth('/reports', {
                    method: 'POST',
                    body: JSON.stringify(payload)
                  }),
            errorFallback: t('reports.reportBuilder.errors.saveReport'),
            suppressErrorToast: (status) => !isEdit && status === 0,
            onUnauthorized
          });
          if (isEdit) {
            savedPart.current = payloadKey;
            setSavedRecipients(emailRecipients);
          } else {
            savedId = saved?.id;
          }
        }

        const failed = !recipients.dirty
          ? null
          : savedId
            ? await recipients.save(savedId)
            : { names: recipients.changedNames, reason: t('reports.reportBuilder.recipients.updateFailed') };
        if (failed && isEdit) {
          if (failed.sessionEnded) return;
          const message = t('reports.reportBuilder.recipients.partFailed', { names: failed.names, reason: failed.reason });
          showToast({ type: 'error', message });
          setError(message);
          return;
        }
        if (failed) {
          releaseGuard();
          openWithFailedContacts(t, savedId, failed);
          return;
        }

        showToast({ type: 'success', message: said });
        releaseGuard();
        if (onSubmit) {
          await onSubmit();
        } else {
          void navigateTo('/reports');
        }
      }
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (mode === 'create' && err instanceof ActionError && err.status === 0) setCreateLost(true);
      if (!(err instanceof ActionError)) {
        setError(err instanceof Error ? err.message : t('reports.reportBuilder.errors.generic'));
      }
    } finally {
      setSaving(false);
    }
  };

  const scheduleLabel = getScheduleOptionLabel(schedule);
  const scheduleDetail =
    schedule === 'weekly'
      ? isUnknownDay(scheduleDay) ? scheduleDay : getWeekDayLabel(scheduleDay)
      : schedule === 'monthly'
        ? scheduleDate === LAST_DAY_OF_MONTH
          ? t('reports.reportBuilder.lastDayOfMonth')
          : t('reports.reportBuilder.scheduleDetail.day', { date: scheduleDate })
        : t('reports.reportBuilder.scheduleDetail.everyDay');

  /** Why the submit button is disabled. */
  const blockedReason = typeof submitBlocked === 'string'
    ? submitBlocked
    : submitBlocked
    ? t('reports.reportBuilder.blocked.options')
    : periodIssue
      ? t('reports.reportBuilder.blocked.period')
      : null;

  const adhoc = mode === 'adhoc';
  const showDelivery = !adhoc;
  /** Without a Covers card the organization is chosen above the name. */
  const picksOrgHere = orgPickerApplies && orgTarget.pickerVisible && !showCovers;

  return (
    <>
    <form
      onSubmit={handleFormSubmit}
      className={cn('grid gap-6', showLivePreview && 'lg:grid-cols-[minmax(0,1fr)_420px]')}
    >
      {/* Nothing typed while a save runs could still be part of it. The ad hoc page saves nothing. */}
      <fieldset disabled={saving && !adhoc} className="min-w-0 space-y-6">
        {error && (
          <div role="alert" data-testid="report-builder-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}

        <UnappliedRulesNotice
          rules={unappliedRules}
          fieldSection={ruleFieldSection(reportType, baseConfig)}
          series={Boolean(series)}
          removed={rulesRemoved}
          onRemove={() => setRulesRemoved(true)}
        />

        {showCovers && coversCardHasContent && (
          <div data-testid="report-builder-covers" className="rounded-lg border bg-card p-6 shadow-xs">
            <CoversControl
              reportType={coversType}
              value={covers}
              onChange={setCovers}
              lockMode={Boolean(series)}
              orgField={
                orgPickerApplies && orgTarget.pickerVisible ? (
                  <OrgPickerField
                    value={orgTarget.pickedOrgId}
                    onChange={(orgId) => {
                      orgTarget.setPickedOrgId(orgId);
                      setUserPickedOrg(orgId);
                      setError(undefined);
                    }}
                    options={orgTarget.options}
                  />
                ) : null
              }
            />
          </div>
        )}

        {/* The ad hoc page saves nothing, so it asks for no name. */}
        {(!adhoc || picksOrgHere) && (
        <div className="rounded-lg border bg-card p-6 shadow-xs space-y-4">
          {!adhoc && (
          <div>
            <h2 className="text-sm font-semibold">{t('reports.reportBuilder.sections.reportDetails.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('reports.reportBuilder.sections.reportDetails.description')}</p>
          </div>
          )}

          {picksOrgHere && (
            <OrgPickerField
              value={orgTarget.pickedOrgId}
              onChange={(orgId) => {
                orgTarget.setPickedOrgId(orgId);
                setUserPickedOrg(orgId);
                setError(undefined);
              }}
              options={orgTarget.options}
            />
          )}

          {!adhoc && (
          <div className="space-y-2 min-w-0">
            <label htmlFor="report-name" className="text-sm font-medium">
              {t('reports.reportBuilder.fieldsShared.reportName')}
            </label>
            <input
              id="report-name"
              data-testid="report-builder-name"
              placeholder={t('reports.reportBuilder.placeholders.reportName')}
              value={reportName}
              onChange={event => setReportName(event.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>
          )}
        </div>
        )}

        {builderType && (
        <>
        <div data-testid="report-builder-generic-sections" className="rounded-lg border bg-card p-6 shadow-xs space-y-4">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-muted-foreground" />
            <div>
              <h2 className="text-sm font-semibold">{t('reports.reportBuilder.sections.reportType.title')}</h2>
              <p className="text-xs text-muted-foreground">
                {mode === 'edit'
                  ? t('reports.reportBuilder.sections.reportType.fixed')
                  : t('reports.reportBuilder.sections.reportType.description')}
              </p>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
            {/* A saved report keeps its type (the API ignores another one), so editing shows that one only. */}
            {BUILDER_REPORT_TYPES.filter(type => mode !== 'edit' || type === builderType).map(type => {
              const isSelected = builderType === type;
              const Icon = REPORT_TYPE_ICONS[type];
              const className = cn(
                'flex min-w-0 flex-col items-start gap-2 rounded-lg border p-4 text-left transition',
                isSelected ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'hover:bg-muted'
              );
              const content = (
                <>
                  <div className="flex min-w-0 w-full items-center gap-2">
                    <Icon className={cn('h-5 w-5 shrink-0', isSelected ? 'text-primary' : 'text-muted-foreground')} />
                    <span className="truncate font-medium">{t(/* i18n-dynamic */ `reports.reportBuilder.reportTypes.${type}.label`)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `reports.reportBuilder.reportTypes.${type}.description`)}</p>
                </>
              );
              return mode === 'edit' ? (
                <div key={type} data-testid={`report-type-${type}`} className={className}>{content}</div>
              ) : (
                <button
                  key={type}
                  type="button"
                  data-testid={`report-type-${type}`}
                  aria-pressed={isSelected}
                  onClick={() => setChosenType(type)}
                  className={className}
                >
                  {content}
                </button>
              );
            })}
          </div>
        </div>

        {showPeriod && (
          <ReportDateRangeField
            value={period}
            editing={periodEdit !== null}
            issue={periodIssue}
            defaultDays={builderType === 'performance' ? PERFORMANCE_DEFAULT_DAYS : undefined}
            onChange={(dateRange) => setPeriodEdit({ dateRange })}
          />
        )}

        {groupScopeApplies && (
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <ReportDeviceScopeField
              orgId={targetOrgId}
              series={seriesMode}
              value={groupIds}
              onChange={setGroupIds}
              reportType={reportType}
              onUnavailableGroupsChange={setUnavailableGroupIds}
            />
          </div>
        )}

        <FixedFiltersLine type={builderType} filters={(rowsConfig && seriesMode ? seriesConfig(rowsConfig) : rowsConfig)?.filters} />
        </>
        )}

        {showDelivery && (
          <div className="rounded-lg border bg-card p-6 shadow-xs space-y-5">
            <div className="flex items-center gap-2">
              <Calendar className="h-4 w-4 text-muted-foreground" />
              <div>
                <h2 className="text-sm font-semibold">{t('reports.reportBuilder.sections.delivery.title')}</h2>
                <p className="text-xs text-muted-foreground">{t('reports.reportBuilder.sections.delivery.description')}</p>
              </div>
            </div>

            <div className="space-y-3">
              <p className="text-xs font-medium text-muted-foreground">{t('reports.reportBuilder.schedule')}</p>
              <div className="flex flex-wrap gap-2">
                {visibleScheduleOptions.map(option => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={schedule === option.value}
                    onClick={() => setSchedule(option.value)}
                    className={cn(
                      'rounded-md border px-3 py-2 text-xs font-medium transition',
                      schedule === option.value
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'hover:bg-muted'
                    )}
                  >
                    {getScheduleOptionLabel(option.value)}
                  </button>
                ))}
              </div>

              {schedule !== 'one_time' && (
              <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
                <div className="space-y-2">
                  <label htmlFor="report-builder-run-time" className="text-xs font-medium text-muted-foreground">{t('reports.reportBuilder.runTime')}</label>
                  <input
                    id="report-builder-run-time"
                    type="time"
                    aria-describedby="report-builder-run-time-zone"
                    value={scheduleTime}
                    onChange={event => setScheduleTime(event.target.value)}
                    className="h-9 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  {scheduleTime && !isRunTime(scheduleTime) && (
                    <p data-testid="report-stored-time" className="text-xs text-muted-foreground">
                      {t('reports.reportBuilder.storedTime', { value: scheduleTime })}
                    </p>
                  )}
                </div>
                {schedule === 'weekly' && (
                  <div className="space-y-2">
                    <label htmlFor="report-schedule-day-of-week" className="text-xs font-medium text-muted-foreground">
                      {t('reports.reportBuilder.dayOfWeek')}
                    </label>
                    <select
                      id="report-schedule-day-of-week"
                      value={scheduleDay}
                      onChange={event => setScheduleDay(event.target.value)}
                      className="h-9 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                    >
                      {weekDays.map(day => (
                        <option key={day.value} value={day.value}>
                          {getWeekDayLabel(day.value)}
                        </option>
                      ))}
                      {isUnknownDay(scheduleDay) && <option value={scheduleDay}>{scheduleDay}</option>}
                    </select>
                  </div>
                )}
                {schedule === 'monthly' && (
                  <div className="space-y-2">
                    <label htmlFor="report-schedule-day-of-month" className="text-xs font-medium text-muted-foreground">
                      {t('reports.reportBuilder.dayOfMonth')}
                    </label>
                    <select
                      id="report-schedule-day-of-month"
                      value={scheduleDate}
                      onChange={event => setScheduleDate(event.target.value)}
                      className="h-9 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                    >
                      {monthDays.map(day => (
                        <option key={day} value={day}>
                          {day}
                        </option>
                      ))}
                      {/* Stored by an earlier form: kept until another day is chosen. */}
                      {scheduleDate !== LAST_DAY_OF_MONTH && !monthDays.includes(scheduleDate) && (
                        <option value={scheduleDate}>{scheduleDate}</option>
                      )}
                      <option value={LAST_DAY_OF_MONTH}>{t('reports.reportBuilder.lastDayOfMonth')}</option>
                    </select>
                  </div>
                )}
              </div>
              )}
              {schedule !== 'one_time' && (
                <p id="report-builder-run-time-zone" className="text-xs text-muted-foreground">
                  {seriesMode
                    ? t('reports.reportBuilder.runTimeZone.series')
                    : partnerOwned || covers.mode === 'combined'
                      ? t('reports.reportBuilder.runTimeZone.partner')
                      : t('reports.reportBuilder.runTimeZone.org')}
                </p>
              )}
            </div>

            <div className="space-y-3">
              <p className="text-xs font-medium text-muted-foreground">{t('reports.reportBuilder.exportFormatsTitle')}</p>
              <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
                {exportFormatOptions.map(option => {
                  const isSelected = format === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      data-testid={`report-format-${option.value}`}
                      aria-pressed={isSelected}
                      onClick={() => setFormat(option.value)}
                      className={cn(
                        'flex min-w-0 flex-col items-start gap-1 rounded-md border px-3 py-2 text-left text-xs transition',
                        isSelected ? 'border-primary bg-primary/10 text-foreground' : 'hover:bg-muted'
                      )}
                    >
                      <span className="w-full truncate font-medium">{getExportFormatLabel(option.value)}</span>
                      <span className={cn('w-full text-muted-foreground', !(option.value === 'excel' && excelSentAsCsv) && 'truncate')}>{getExportFormatDescription(option.value)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Mail className="h-4 w-4 text-muted-foreground" />
                <p className="text-xs font-medium text-muted-foreground">{t('reports.reportBuilder.emailDistributionList')}</p>
              </div>
              {seriesMode && covers.mode === 'series' ? (
                <SeriesRecipientsSection
                  value={{ recipientRule: covers.recipientRule, internalCc: covers.internalCc }}
                  onChange={(recipients) => setCovers({ ...covers, ...recipients })}
                  targets={{ targetMode: covers.targetMode, orgIds: covers.orgIds }}
                />
              ) : (
                <>
                <div className="space-y-3">
                  {contactRecipientsRefused ? (
                    <p data-testid="report-partner-recipients-note" className="text-xs text-muted-foreground">
                      {businessType
                        ? t('reports.reportBuilder.recipients.businessEmailOnly')
                        : t('reports.reportBuilder.recipients.partnerOwnedEmailOnly')}
                    </p>
                  ) : schedule === 'one_time' ? (
                    // Contacts are not loaded for a one-time report: it is never
                    // emailed (runs.ts records no delivery; the worker skips it).
                    <p data-testid="report-one-time-recipients-note" className="text-xs text-muted-foreground">
                      {t('reports.reportBuilder.recipients.oneTimeNotEmailed')}
                    </p>
                  ) : (
                    <ContactRecipientsField recipients={recipients} locked={recipientsLocked} />
                  )}

                  {emailRecipients.length > 0 && (
                    <div>
                      <p className="text-xs font-medium text-muted-foreground">
                        {contactRecipientsRefused
                          ? t('reports.reportBuilder.recipients.emailAddresses')
                          : t('reports.reportBuilder.recipients.legacy')}
                      </p>
                      {emailRecipients.map(email => (
                        <div key={email} className="flex items-center justify-between gap-3 py-2">
                          <span className="text-sm">{email}</span>
                          <div className="flex items-center gap-2">
                            {reportId && !contactRecipientsRefused && savedRecipients.includes(email) && (
                              <button
                                type="button"
                                data-testid={`report-recipient-convert-${email}`}
                                onClick={() => void convertLegacyRecipient(email)}
                                className="text-xs font-medium text-primary"
                              >
                                {t('reports.reportBuilder.recipients.convert')}
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`report-recipient-remove-${email}`}
                              aria-label={`${t('common:actions.remove')}: ${email}`}
                              onClick={() => removeEmailRecipient(email)}
                            >
                              <X className="h-3 w-3 text-muted-foreground" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-2 sm:flex-row lg:flex-col xl:flex-row">
                  <input
                    type="email"
                    value={emailInput}
                    disabled={recipientsLocked}
                    onChange={event => setEmailInput(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        addEmailRecipient();
                      }
                    }}
                    aria-label={t('reports.reportBuilder.recipients.emailAddress')}
                    placeholder={t('reports.reportBuilder.placeholders.email')}
                    className="h-9 flex-1 rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <button
                    type="button"
                    onClick={addEmailRecipient}
                    disabled={recipientsLocked}
                    className="h-9 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-60"
                  >
                    {t('reports.reportBuilder.addRecipient')}
                  </button>
                </div>
                {recipientsLocked && (
                  <p data-testid="report-recipients-locked" className="text-xs text-muted-foreground">
                    {t('reports.series.errors.recipientsNeedExportAndMfa')}
                  </p>
                )}
                {emailError && <p className="text-xs text-destructive">{emailError}</p>}
                </>
              )}
            </div>
          </div>
        )}

        {createLost && <ReportCreateLost onContinue={() => setCreateLost(false)} />}
        {blockedReason && (
          <p id="report-builder-blocked" data-testid="report-builder-blocked" className="text-sm text-destructive sm:text-right">
            {blockedReason}
          </p>
        )}
        <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
          {(onCancel || mode !== 'adhoc') && (
            <button
              type="button"
              data-testid="report-builder-cancel"
              onClick={requestCancel}
              className="h-11 w-full rounded-md border bg-background text-sm font-medium text-foreground transition hover:bg-muted sm:w-auto sm:px-6"
            >
              {t('reports.reportBuilder.actions.cancel')}
            </button>
          )}

          {mode === 'adhoc' && onPreview && (
            <button
              type="button"
              data-testid="report-builder-preview"
              onClick={handlePreview}
              disabled={previewing || periodIssue !== null}
              className="flex h-11 w-full items-center justify-center gap-2 rounded-md border bg-background text-sm font-medium transition hover:bg-muted disabled:opacity-60 sm:w-auto sm:px-6"
            >
              {previewing ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t('reports.reportBuilder.actions.preview')}
            </button>
          )}

          <button
            data-testid="report-builder-submit"
            type="submit"
            aria-describedby={blockedReason ? 'report-builder-blocked' : undefined}
            disabled={saving || createLost || Boolean(submitBlocked) || periodIssue !== null}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-md bg-primary text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-60 sm:w-auto sm:px-6"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {mode === 'edit'
              ? t('reports.reportBuilder.actions.updateReport')
              : mode === 'adhoc'
                ? t('reports.reportBuilder.actions.generateReport')
                : t('reports.reportBuilder.actions.saveReport')}
          </button>
        </div>
      </fieldset>

      {showLivePreview && (
      <div data-testid="report-builder-live-preview" className="min-w-0 space-y-6 lg:sticky lg:top-6 self-start">
        <div className="rounded-lg border bg-card p-6 shadow-xs space-y-5">
          <div>
            <h2 className="text-sm font-semibold">{t('reports.reportBuilder.livePreview.title')}</h2>
            <p className="text-xs text-muted-foreground">{t('reports.reportBuilder.livePreview.description')}</p>
          </div>

          <div className="space-y-1">
            <h3 className="text-lg font-semibold">{reportName || t('reports.reportBuilder.livePreview.untitledReport')}</h3>
            <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `reports.reportBuilder.reportTypes.${builderType}.label`)}</p>
          </div>

          <div className="flex flex-wrap gap-2">
            <span className="rounded-md border bg-muted/30 px-2 py-1 text-xs">{scheduleLabel}</span>
            {schedule !== 'one_time' && (
              <span className="rounded-md border bg-muted/30 px-2 py-1 text-xs">{scheduleDetail}</span>
            )}
            <span className="rounded-md border bg-muted/30 px-2 py-1 text-xs">{getExportFormatLabel(format)}</span>
          </div>

          <ReportLivePreview request={previewRequest} waiting={previewWaiting} />
        </div>
      </div>
      )}
    </form>
    <ConfirmDialog
      open={confirmingDiscard}
      onClose={() => setConfirmingDiscard(false)}
      onConfirm={() => {
        setConfirmingDiscard(false);
        releaseGuard();
        cancel();
      }}
      variant="warning"
      title={t('reports.reportBuilder.unsaved.title')}
      message={t('reports.reportBuilder.unsaved.message')}
      confirmLabel={t('reports.reportBuilder.unsaved.discard')}
      cancelLabel={t('reports.reportBuilder.unsaved.keep')}
      dialogTestId="report-discard-dialog"
      confirmTestId="report-discard-confirm"
    />
    </>
  );
}
