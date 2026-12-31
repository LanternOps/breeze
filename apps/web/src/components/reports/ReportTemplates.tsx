import { useCallback, useEffect, useMemo, useRef, useState, type ElementType, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import {
  Activity,
  Banknote,
  BarChart3,
  Bell,
  CalendarClock,
  FileText,
  Gauge,
  HardDriveDownload,
  KeyRound,
  Laptop,
  Loader2,
  PiggyBank,
  Plus,
  Repeat,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Timer,
  Trophy
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { usePermissions } from '@/lib/permissions';
import { pushUrl, replaceUrl, seedRouterHistoryState } from '@/lib/replaceUrl';
import { claimHashChange } from '@/lib/samePageHistory';
import { useHashState } from '@/lib/useHashState';
import { usePageHistory } from '@/lib/usePageHistory';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import ReportBuilder, { type ReportBuilderFormValues } from './ReportBuilder';
import { BUILDER_STATE_KEYS, reportTypeSurvivesBuilder, storableConfig } from './builderReportConfig';
import { PostureReportOptionsForm } from './PostureReportOptionsForm';
import { ReportOwnerScopeField, useDefaultReportOwnerScope, type ReportOwnerScope } from './ReportOwnerScopeField';
import {
  DEFAULT_HARDWARE_LIFECYCLE_OPTIONS,
  HardwareLifecycleOptionsForm,
  hardwareLifecycleOptionsFromConfig,
  type HardwareLifecycleOptions,
} from './HardwareLifecycleOptionsForm';
import {
  DEFAULT_BACKUP_STATUS_OPTIONS,
  BackupStatusOptionsForm,
  backupStatusOptionsFromConfig,
  type BackupStatusOptions,
} from './BackupStatusOptionsForm';
import {
  DEFAULT_THREAT_DETECTION_OPTIONS,
  ThreatDetectionOptionsForm,
  threatDetectionOptionsFromConfig,
  type ThreatDetectionOptions,
} from './ThreatDetectionOptionsForm';
import {
  DEFAULT_ENDPOINT_MANAGEMENT_OPTIONS,
  EndpointManagementOptionsForm,
  endpointManagementOptionsFromConfig,
  type EndpointManagementOptions,
} from './EndpointManagementOptionsForm';
import {
  DEFAULT_VULNERABILITY_MANAGEMENT_OPTIONS,
  VulnerabilityManagementOptionsForm,
  vulnerabilityManagementOptionsFromConfig,
  type VulnerabilityManagementOptions,
} from './VulnerabilityManagementOptionsForm';
import {
  DEFAULT_IDENTITY_ACCESS_OPTIONS,
  IdentityAccessOptionsForm,
  identityAccessOptionsFromConfig,
  type IdentityAccessOptions,
} from './IdentityAccessOptionsForm';
import {
  DEFAULT_TICKET_SLA_PERFORMANCE_OPTIONS,
  ticketSlaPerformanceConfigFromOptions,
  TicketSlaPerformanceOptionsForm,
  ticketSlaPerformanceOptionsFromConfig,
  type TicketSlaPerformanceOptions,
} from './TicketSlaPerformanceOptionsForm';
import {
  DEFAULT_TICKET_SLA_OPTIONS,
  TicketSlaOptionsForm,
  ticketSlaConfigFromOptions,
  ticketSlaOptionsFromConfig,
  type TicketSlaOptions,
} from './TicketSlaOptionsForm';
import {
  DEFAULT_TECHNICIAN_TIME_OPTIONS,
  TechnicianTimeOptionsForm,
  technicianTimeConfigFromOptions,
  technicianTimeOptionsFromConfig,
  type TechnicianTimeOptions,
} from './TechnicianTimeOptionsForm';
import {
  DEFAULT_AR_AGING_OPTIONS,
  ArAgingOptionsForm,
  arAgingConfigFromOptions,
  arAgingOptionsFromConfig,
  type ArAgingOptions,
} from './ArAgingOptionsForm';
import {
  DEFAULT_AI_USAGE_BY_CLIENT_OPTIONS,
  AiUsageByClientOptionsForm,
  aiUsageByClientConfigFromOptions,
  aiUsageByClientOptionsFromConfig,
  type AiUsageByClientOptions,
} from './AiUsageByClientOptionsForm';
import {
  DEFAULT_MRR_RENEWALS_OPTIONS,
  MrrRenewalsOptionsForm,
  mrrRenewalsConfigFromOptions,
  mrrRenewalsOptionsFromConfig,
  type MrrRenewalsOptions,
} from './MrrRenewalsOptionsForm';
import {
  DEFAULT_QUOTE_WIN_RATE_OPTIONS,
  QuoteWinRateOptionsForm,
  quoteWinRateConfigFromOptions,
  quoteWinRateOptionsFromConfig,
  type QuoteWinRateOptions,
} from './QuoteWinRateOptionsForm';
import {
  DEFAULT_CLIENT_PROFITABILITY_OPTIONS,
  ClientProfitabilityOptionsForm,
  clientProfitabilityConfigFromOptions,
  clientProfitabilityOptionsFromConfig,
  type ClientProfitabilityOptions,
} from './ClientProfitabilityOptionsForm';
import type { ReportFormat, ReportSchedule } from './ReportsList';
import { fetchWithAuth } from '../../stores/auth';
import { OrgPickerField, useReportTargetOrg } from './OrgPickerField';
import { createSeries } from './series/seriesApi';
import { namesOf, openWithFailedContacts, storeContacts } from './contactRecipients';
import { isSeriesEligibleReportType, stripSeriesConfig } from './series/seriesConfig';
import {
  TemplateDeliveryFields,
  initialTemplateDelivery,
  singleOrgDeliveryOf,
  type TemplateDeliveryValue,
} from './TemplateDeliveryFields';
import { TemplateDialog } from './TemplateDialog';
import { ListCutNote } from './ListCutNote';
import { useReportActions, type ActionableReport } from './reportActions';
import { isSystemManagedReportType } from './systemManagedReports';
import { ActionMenu } from '../shared/ActionMenu';
import { Dialog } from '../shared/Dialog';
import { FilterSelect } from '../shared/FilterSelect';
import { PageHeader } from '../shared/PageHeader';
import { SearchBox } from '../shared/filter/SearchBox';
import { NoMatchState } from '../shared/states/NoMatchState';
import { useOrgStore } from '../../stores/orgStore';
import {
  BUSINESS_OPTION_CONFIG_KEYS,
  BUSINESS_REFUSED_CONFIG_KEYS,
  isSelectorlessOrgReportType,
  omitConfigKeys,
} from './businessReportConfig';
import { showToast } from '../shared/Toast';
import { ActionError, runAction } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { asList } from '@/lib/asList';
import { useTranslation } from 'react-i18next';
import { useJwtClaims } from '@/lib/authScope';
import { isBusinessReportType, useCanUseBusinessReportType } from './businessReportAccess';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

type TemplateTone = {
  iconBg: string;
  iconColor: string;
};

/** Which labelled section of the gallery a card sits in. Curated business
 *  reports (#3198) are the MSP's own numbers — SLA, utilisation, money — and
 *  read differently from the customer-facing evidence artifacts, so they get
 *  their own section rather than a fourteenth card in one flat grid. A saved
 *  report stands in its own section and never takes the place of a template. */
type TemplateGroup = 'business' | 'general' | 'saved';

type ReportTemplate = {
  id: string;
  name: string;
  description: string;
  defaults: Partial<ReportBuilderFormValues>;
  icon: ElementType;
  tone: TemplateTone;
  group: TemplateGroup;
  previewImage?: string;
  /** The report behind a card of the saved section. */
  report?: ActionableReport & { orgId?: string | null };
  /** The config that report was saved with: the options the dialog opens with,
   *  and for a business type its Default range tile. */
  savedConfig?: Record<string, unknown>;
  /** The curated template whose description a saved report without its own one shows. */
  describedBy?: string;
};

type TemplateApiItem = Partial<ReportTemplate> & {
  orgId?: string | null;
  portalSelfService?: boolean;
  seriesId?: string | null;
  previewUrl?: string;
  reportType?: string;
  type?: string;
  config?: {
    dateRange?: ReportBuilderFormValues['dateRange'];
    filters?: ReportBuilderFormValues['filters'];
    period?: { kind?: unknown };
    asOf?: unknown;
  };
  schedule?: ReportSchedule;
  format?: ReportFormat;
};

type TemplateReportType = ReportBuilderFormValues['type'];

const reportTypeValues: TemplateReportType[] = [
  'device_inventory',
  'software_inventory',
  'alert_summary',
  'compliance',
  'performance',
  'executive_summary',
  'security_compliance_posture',
  'hardware_lifecycle',
  'backup_status',
  'threat_detection_review',
  'endpoint_management_review',
  'vulnerability_management',
  'identity_access_review',
  'ticket_sla_attainment',
  'technician_time_billability',
  'ar_aging',
  'ai_usage_by_client',
  'mrr_renewals',
  'quote_win_rate',
  'client_profitability',
  'ticket_sla_performance'
];

const scheduleValues: ReportSchedule[] = ['one_time', 'daily', 'weekly', 'monthly'];
const formatValues: ReportFormat[] = ['csv', 'pdf', 'excel'];

const defaultTemplates: ReportTemplate[] = [
  {
    id: 'ticket_sla_attainment',
    name: 'Ticket SLA attainment',
    description:
      'Response and resolution attainment for the period, recomputed from the ticket timestamps rather than read off the breach stamps — so a ticket answered late but eventually answered still counts as a miss. Grouped by organization, priority, technician or category.',
    defaults: {
      name: 'Ticket SLA attainment',
      type: 'ticket_sla_attainment',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Gauge,
    tone: { iconBg: 'bg-indigo-500/15', iconColor: 'text-indigo-600' },
    group: 'business'
  },
  {
    id: 'technician_time_billability',
    name: 'Technician time & billability',
    description:
      'Logged time against an assumed weekly capacity, the billable / included / non-billable split, and how much of the billable time has actually been approved and billed. Technicians with no time in the period are listed at zero rather than dropped.',
    defaults: {
      name: 'Technician time & billability',
      type: 'technician_time_billability',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Timer,
    tone: { iconBg: 'bg-emerald-500/15', iconColor: 'text-emerald-600' },
    group: 'business'
  },
  {
    id: 'ar_aging',
    name: 'AR aging',
    description:
      'Unpaid invoice balances bucketed current / 1–30 / 31–60 / 61–90 / 90+ days past due, one set of totals per currency with no conversion. Invoices with no due date get their own bucket, never "current".',
    defaults: {
      name: 'AR aging',
      type: 'ar_aging',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Banknote,
    tone: { iconBg: 'bg-cyan-500/15', iconColor: 'text-cyan-600' },
    group: 'business'
  },
  {
    id: 'ai_usage_by_client',
    name: 'AI usage by client',
    description:
      'Platform AI usage per client for the period: requests, tokens, Breeze cost, the amount to charge from the client\'s billing profile, and what has already been invoiced. Included usage and unpriced models are shown separately, never blended in.',
    defaults: {
      name: 'AI usage by client',
      type: 'ai_usage_by_client',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Sparkles,
    tone: { iconBg: 'bg-violet-500/15', iconColor: 'text-violet-600' },
    group: 'business'
  },
  {
    id: 'mrr_renewals',
    name: 'MRR & renewals',
    description:
      'Monthly and annual recurring revenue from active contracts, measured on the day the report runs, with the contracts renewing inside the chosen horizon and what has actually been billed as recurring. One set of totals per currency, never converted.',
    defaults: {
      name: 'MRR & renewals',
      type: 'mrr_renewals',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Repeat,
    tone: { iconBg: 'bg-teal-500/15', iconColor: 'text-teal-600' },
    group: 'business'
  },
  {
    id: 'quote_win_rate',
    name: 'Quote win rate',
    description:
      'The share of sent quotes that were won, counted per opportunity so a revised and re-sent quote counts once. The headline rate covers decided opportunities only, with the still-open count beside it. Values are pre-tax, one set per currency, never converted.',
    defaults: {
      name: 'Quote win rate',
      type: 'quote_win_rate',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Trophy,
    tone: { iconBg: 'bg-amber-500/15', iconColor: 'text-amber-600' },
    group: 'business'
  },
  {
    id: 'client_profitability',
    name: 'Client profitability',
    description:
      'Billed revenue per client for the period by source (recurring, labor, product, AI, other), with the hours logged against it and an optional labor-cost estimate from one blended hourly rate. Figures using that rate are labelled as estimates. One set of totals per currency, never converted.',
    defaults: {
      name: 'Client profitability',
      type: 'client_profitability',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: PiggyBank,
    tone: { iconBg: 'bg-lime-500/15', iconColor: 'text-lime-600' },
    group: 'business'
  },
  {
    id: 'security_compliance_posture',
    name: 'Security & Compliance Posture (Insurance)',
    description:
      'Insurance/vetting-ready evidence: EDR coverage, encryption, firewall, patching, vulnerabilities, privileged access, and security integrations with percent-implemented rollups.',
    defaults: {
      name: 'Security & Compliance Posture',
      type: 'security_compliance_posture',
      dateRange: { preset: 'last_30_days' },
      schedule: 'one_time',
      format: 'pdf'
    },
    icon: ShieldCheck,
    tone: {
      iconBg: 'bg-indigo-500/15',
      iconColor: 'text-indigo-600'
    },
    group: 'general'
  },
  {
    id: 'hardware_lifecycle',
    name: 'Hardware Lifecycle Report',
    description:
      'Customer-ready device replacement plan: age, warranty, replace-by dates and OS support status, with a staged recommendation.',
    defaults: {
      name: 'Hardware Lifecycle Report',
      type: 'hardware_lifecycle',
      dateRange: { preset: 'last_30_days' },
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: CalendarClock,
    tone: {
      iconBg: 'bg-emerald-500/15',
      iconColor: 'text-emerald-600'
    },
    group: 'general'
  },
  {
    id: 'backup_status',
    name: 'Backup Status Report',
    description:
      "Every device's backup status across Breeze and connected backup providers, in one snapshot: coverage buckets, last successful backup, and a 28-day history per device.",
    defaults: {
      name: 'Backup Status Report',
      type: 'backup_status',
      dateRange: { preset: 'last_30_days' },
      // One-time by default: the report is an as-of snapshot. A recurring
      // cadence is set afterwards from the report's edit page.
      schedule: 'one_time',
      format: 'pdf'
    },
    icon: HardDriveDownload,
    tone: {
      iconBg: 'bg-sky-500/15',
      iconColor: 'text-sky-600'
    },
    group: 'general'
  },
  {
    id: 'threat_detection_review',
    name: 'Threat Detection Review',
    description:
      'The threat detections held for a period, with the window actually covered stated on the face of it — never a zero for a source that was not connected.',
    defaults: {
      name: 'Threat Detection Review',
      type: 'threat_detection_review',
      dateRange: { preset: 'last_30_days' },
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: ShieldAlert,
    tone: {
      iconBg: 'bg-rose-500/15',
      iconColor: 'text-rose-600'
    },
    group: 'general'
  },
  {
    id: 'endpoint_management_review',
    name: 'Intune Endpoint Management Review',
    description:
      'Microsoft Intune evidence: enrolment coverage, compliance breakdown with a 30-day trend, stale enrolments and licence seats, with the freshness of each sync stated.',
    defaults: {
      name: 'Intune Endpoint Management Review',
      type: 'endpoint_management_review',
      dateRange: { preset: 'last_30_days' },
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Laptop,
    tone: {
      iconBg: 'bg-cyan-500/15',
      iconColor: 'text-cyan-600'
    },
    group: 'general'
  },
  {
    id: 'vulnerability_management',
    name: 'Vulnerability Management Report',
    description:
      'Open findings by severity with actively exploited (KEV) and high-EPSS called out separately, the patchable findings to remediate first, and the accepted-risk exceptions expiring next period.',
    defaults: {
      name: 'Vulnerability Management Report',
      type: 'vulnerability_management',
      dateRange: { preset: 'last_30_days' },
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: ShieldAlert,
    tone: {
      iconBg: 'bg-rose-500/15',
      iconColor: 'text-rose-600'
    },
    group: 'general'
  },
  {
    id: 'identity_access_review',
    name: 'Identity & Access Review',
    description:
      'Interactive Microsoft 365 sign-ins for a period, with the identity inventory, dormant accounts, conditional access posture and remote-access client presence — and the window actually covered stated on the face of it.',
    defaults: {
      name: 'Identity & Access Review',
      type: 'identity_access_review',
      dateRange: { preset: 'last_30_days' },
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: KeyRound,
    tone: {
      iconBg: 'bg-sky-500/15',
      iconColor: 'text-sky-600'
    },
    group: 'general'
  },
  {
    id: 'ticket_sla_performance',
    name: 'SLA performance',
    description: 'Customer-ready response and resolution times against SLA, by priority, with breaches.',
    defaults: {
      name: 'SLA performance',
      type: 'ticket_sla_performance',
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: Timer,
    tone: { iconBg: 'bg-teal-500/15', iconColor: 'text-teal-600' },
    group: 'general'
  },
  {
    id: 'executive_summary',
    name: 'Executive Summary',
    description: 'High-level KPIs, risk posture, and strategic trends for leadership.',
    defaults: {
      name: 'Executive Summary',
      type: 'executive_summary',
      dateRange: { preset: 'last_30_days' },
      schedule: 'monthly',
      format: 'pdf'
    },
    icon: BarChart3,
    tone: {
      iconBg: 'bg-sky-500/15',
      iconColor: 'text-sky-600'
    },
    group: 'general'
  },
  {
    id: 'device_health',
    name: 'Device Health Report',
    description: 'Average and highest CPU, memory and disk use per device in the period.',
    defaults: {
      name: 'Device Health Report',
      type: 'performance',
      dateRange: { preset: 'last_7_days' },
      schedule: 'weekly',
      format: 'pdf'
    },
    icon: Activity,
    tone: {
      iconBg: 'bg-emerald-500/15',
      iconColor: 'text-emerald-600'
    },
    group: 'general'
  },
  {
    id: 'alert_summary',
    name: 'Alert Summary Report',
    description: 'One row per critical or high alert in the period, with counts per severity.',
    defaults: {
      name: 'Alert Summary Report',
      type: 'alert_summary',
      dateRange: { preset: 'last_7_days' },
      filters: { severity: ['critical', 'high'] },
      schedule: 'weekly',
      format: 'pdf'
    },
    icon: Bell,
    tone: {
      iconBg: 'bg-rose-500/15',
      iconColor: 'text-rose-600'
    },
    group: 'general'
  },
];

// `reports.reportTemplates.templates.<id>.{name,description}` only exists for
// these curated ids. A server-synced template (a saved report, `extras` in
// `mergeTemplates`, or one that matched a curated card by name but kept its
// own saved-report id) has no such key, so looking it up unconditionally
// fires i18next's `missingKeyHandler` on every render — console noise
// locally, a Sentry warning in prod (sweep B2). Gate the lookup on the id
// actually being curated.
const defaultTemplateIds = new Set(defaultTemplates.map(template => template.id));

const typeAliases: Record<string, TemplateReportType> = {
  device_health: 'performance',
  alert_summary: 'alert_summary'
};

const resolveReportType = (
  value: string | undefined,
  fallback: TemplateReportType
): TemplateReportType => {
  if (!value) return fallback;
  if (reportTypeValues.includes(value as TemplateReportType)) {
    return value as TemplateReportType;
  }
  const normalized = value.toLowerCase().replace(/\s+/g, '_');
  if (reportTypeValues.includes(normalized as TemplateReportType)) {
    return normalized as TemplateReportType;
  }
  return typeAliases[normalized] ?? fallback;
};

const resolveSchedule = (value: unknown, fallback: ReportSchedule): ReportSchedule => {
  if (typeof value === 'string' && scheduleValues.includes(value as ReportSchedule)) {
    return value as ReportSchedule;
  }
  return fallback;
};

const resolveFormat = (value: unknown, fallback: ReportFormat): ReportFormat => {
  if (typeof value === 'string' && formatValues.includes(value as ReportFormat)) {
    return value as ReportFormat;
  }
  return fallback;
};

const normalizeTemplate = (item: TemplateApiItem, fallback?: ReportTemplate): ReportTemplate | null => {
  const name = item.name ?? fallback?.name;
  if (!name) return null;

  // A saved report keeps its own id also when it has the name of a template,
  // whose icon and description it then borrows: two saved reports under one
  // name are two cards.
  const id = item.id ?? fallback?.id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const previewImage = item.previewImage ?? item.previewUrl ?? fallback?.previewImage;
  const fallbackType = fallback?.defaults.type ?? 'executive_summary';
  const rawType = item.defaults?.type ?? item.type ?? item.reportType ?? fallback?.defaults.type;
  const resolvedType = resolveReportType(typeof rawType === 'string' ? rawType : undefined, fallbackType);
  // A copy of a saved report takes what that report has: one without a period
  // covers all time, one without a filter covers every row.
  const dateRange =
    item.defaults?.dateRange ?? item.config?.dateRange
    ?? (item.config ? null : fallback?.defaults.dateRange ?? { preset: 'last_30_days' });
  const filters = item.defaults?.filters ?? item.config?.filters ?? (item.config ? {} : fallback?.defaults.filters ?? {});
  const fallbackSchedule = fallback?.defaults.schedule ?? 'monthly';
  const fallbackFormat = fallback?.defaults.format ?? 'pdf';
  const schedule = resolveSchedule(item.defaults?.schedule ?? item.schedule ?? fallback?.defaults.schedule, fallbackSchedule);
  const format = resolveFormat(item.defaults?.format ?? item.format ?? fallback?.defaults.format, fallbackFormat);

  return {
    id,
    name,
    description: item.description ?? '',
    ...(!item.description && fallback ? { describedBy: fallback.id } : {}),
    defaults: {
      ...fallback?.defaults,
      ...item.defaults,
      name,
      type: resolvedType,
      dateRange,
      filters,
      schedule,
      format
    },
    icon: fallback?.icon ?? FileText,
    tone: fallback?.tone ?? {
      iconBg: 'bg-slate-500/15',
      iconColor: 'text-slate-600'
    },
    group: 'saved',
    previewImage,
    report: { id, name, type: resolvedType, portalSelfService: item.portalSelfService, seriesId: item.seriesId, orgId: item.orgId },
    ...(item.config ? { savedConfig: { ...item.config } } : {})
  };
};

/** Types that cover all time without a period; the other types apply their own default or have none. */
const ALL_TIME_WITHOUT_PERIOD: ReadonlySet<string> = new Set(['alert_summary', 'executive_summary']);

/** `config.dateRange` of a report made from a template; none when the template covers all time. */
const templatePeriod = ({ defaults: { dateRange } }: ReportTemplate) =>
  dateRange === null ? {} : { dateRange: dateRange ?? { preset: 'last_30_days' } };

/**
 * The options of a saved report that a copy keeps although no dialog shows
 * them. Not its schedule and recipients, which the dialog asks for; and what
 * names sites, devices or groups stays with the organization it belongs to.
 */
const keptConfig = ({ savedConfig, report, defaults }: ReportTemplate, orgId: string | null | undefined): Record<string, unknown> => {
  if (!savedConfig) return {};
  const kept = omitConfigKeys(storableConfig(savedConfig), [
    'schedule', 'emailRecipients', 'dateRange', 'legacyFilters', 'exportFormats',
    ...BUILDER_STATE_KEYS,
    // A form leaves some of its options out to mean the default: the stored value must not come back.
    ...BUSINESS_OPTION_CONFIG_KEYS,
    ...(isSelectorlessOrgReportType(defaults.type) ? BUSINESS_REFUSED_CONFIG_KEYS : []),
  ]);
  return report?.orgId && report.orgId === orgId ? kept : stripSeriesConfig(kept);
};

/** To how many sites a configuration limits its report; 0 when it covers all. */
const siteCount = (config: Record<string, unknown>): number => {
  const inFilters = (config.filters as { siteIds?: unknown } | null | undefined)?.siteIds;
  return new Set([config.sites, config.siteIds, inFilters].flatMap((ids) => (Array.isArray(ids) ? ids : []))).size;
};

/** No dialog has a field for the sites, so a copy that keeps the limit says it. */
function CopiedSitesNote({ count }: { count: number }) {
  const { t } = useTranslation('reports');
  if (count === 0) return null;
  return (
    <p data-testid="template-copy-limited" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
      {t('reports.reportTemplates.copyLimited', { count })}
    </p>
  );
}

/** The saved reports as cards, without those the platform makes itself. */
const savedTemplates = (items: TemplateApiItem[]) => {
  const byId = new Map(defaultTemplates.map(template => [template.id, template]));
  const byName = new Map(defaultTemplates.map(template => [template.name.toLowerCase(), template]));
  return items.flatMap(item => {
    if (isSystemManagedReportType((item.type ?? '') as ActionableReport['type'])) return [];
    const template = normalizeTemplate(item, byId.get(item.id ?? '') ?? byName.get(item.name?.toLowerCase() ?? ''));
    return template ? [template] : [];
  });
};

/** `added` after `shown`; a report that moved between two pages is there once. */
const withoutRepeats = (templates: ReportTemplate[]) => [...new Map(templates.map(template => [template.id, template])).values()];

/** A real screenshot when the template provides one; otherwise nothing. */
const TemplatePreviewImage = ({ template, alt }: { template: ReportTemplate; alt: string }) => {
  if (!template.previewImage) return null;
  return (
    <img
      src={template.previewImage}
      alt={alt}
      className="mt-4 h-28 w-full rounded-md border object-cover"
    />
  );
};

/** Honest definition list of what the template actually produces. */
/**
 * The Default range tile for a business report type (#3198). Those types have
 * no ad-hoc date range — the server refuses one — but they do have a real
 * period: the one a saved report stored, else the config schema's own default
 * (a full calendar month for ticket_sla_attainment / technician_time_billability / ai_usage_by_client).
 * ar_aging has no period at all — it is a running balance as of the run date,
 * or as of the fixed date a saved report pinned.
 */
function businessDefaultRange(template: ReportTemplate, t: (key: string) => string): string | null {
  const type = template.defaults.type;
  const saved = template.savedConfig;
  const periodKind = (saved?.period as { kind?: unknown } | undefined)?.kind;
  if (type === 'mrr_renewals') return t('reports.reportTemplates.spec.asOfRunDate');
  if (type === 'ar_aging') {
    return typeof saved?.asOf === 'string' && saved.asOf
      ? saved.asOf
      : t('reports.reportTemplates.spec.asOfRunDate');
  }
  if (type === 'ticket_sla_attainment' || type === 'technician_time_billability' || type === 'ai_usage_by_client' || type === 'quote_win_rate' || type === 'client_profitability' || type === 'ticket_sla_performance') {
    switch (periodKind) {
      case 'last_full_month': return t('reports.reportPeriod.kinds.last_full_month');
      case 'last_30_days': return t('reports.reportPeriod.kinds.last_30_days');
      case 'last_quarter': return t('reports.reportPeriod.kinds.last_quarter');
      case 'custom': return t('reports.reportPeriod.kinds.custom');
      default: return t('reports.reportTemplates.spec.lastFullMonth');
    }
  }
  return null;
}

const TemplateSpec = ({ items }: { items: { label: string; value: string }[] }) => (
  <dl className="mt-4 grid grid-cols-3 divide-x divide-border rounded-md border bg-muted/30">
    {items.map(item => (
      <div key={item.label} className="px-3 py-2.5">
        <dt className="text-[11px] text-muted-foreground">{item.label}</dt>
        <dd className="mt-0.5 text-sm font-medium text-foreground">{item.value}</dd>
      </div>
    ))}
  </dl>
);

/** One labelled section of the gallery. The grid classes are lifted verbatim
 *  from the previous flat grid so card layout is unchanged. */
const TemplateSection = ({
  group,
  title,
  description,
  children,
}: {
  group: TemplateGroup;
  title: string;
  description?: string;
  children: ReactNode;
}) => (
  <section data-testid={`report-template-group-${group}`} className="space-y-4">
    <div>
      <h2 className="text-sm font-semibold tracking-tight">{title}</h2>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}
    </div>
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">{children}</div>
  </section>
);

/** The template named by the address (`#template=<id>`). */
const templateInHash = (hash: string): string | null => parseHashGrammar(hash, []).params.template?.[0] ?? null;

/** How many pages of saved reports are read to find the one a link names. */
const LINK_PAGE_CAP = 20;

/** The types that ask their options in a dialog of their own here. The rest go to the form, or to the plain dialog. */
const OWN_DIALOG_TYPES: ReadonlySet<string> = new Set([
  'security_compliance_posture', 'hardware_lifecycle', 'backup_status', 'threat_detection_review', 'endpoint_management_review',
  'vulnerability_management', 'identity_access_review', 'ticket_sla_performance',
]);
const dialogOf = (type: string | undefined): 'own' | 'business' | 'plain' | 'form' => {
  if (type && OWN_DIALOG_TYPES.has(type)) return 'own';
  if (isBusinessReportType(type)) return 'business';
  return type && !reportTypeSurvivesBuilder(type) ? 'plain' : 'form';
};

type SavedList = {
  templates: ReportTemplate[];
  /** Rows in front of the last page that was read, and with it: more than the cards made of them, when some have none. */
  before: number;
  read: number;
  total: number;
  /** The last page that was read; 0 before the first. */
  page: number;
  /** The organization of the switcher for which they were read; null for all. */
  orgId: string | null;
};
const NO_SAVED: SavedList = { templates: [], before: 0, read: 0, total: 0, page: 0, orgId: null };

export default function ReportTemplates() {
  const { t } = useTranslation('reports');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // Multi-org series W01 (spec §3.7): the org a template creates for — the
  // switcher's org, else the one picked on this page. "Choosing a template
  // no longer posts the ambient currentOrgId blindly."
  const orgTarget = useReportTargetOrg();
  const jwtClaims = useJwtClaims();
  const canUseBusinessReportType = useCanUseBusinessReportType();
  // POST /reports asks for `reports:write`. While the grants are being read nothing is offered, and nothing refused.
  const { permissions, can } = usePermissions();
  const mayCreate = permissions !== undefined && can('reports', 'write');
  const createReason = permissions !== undefined && !mayCreate ? t('reports.reportActions.locked.permission') : null;
  const { currentOrgId, allOrgs, organizations } = useOrgStore();
  /** False while the switcher is about to choose its organization: it names none, and nobody asked for all of them. */
  const scopeChosen = currentOrgId !== null || allOrgs !== false || (organizations ?? []).length === 0;
  const [saved, setSaved] = useState(NO_SAVED);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  /** The last read of the saved reports failed. */
  const [readFailed, setReadFailed] = useState(false);
  const [backupRequired, setBackupRequired] = useState(false);
  // #8796: who a curated template's report is for and where it is sent —
  // Covers (W03), the single-org schedule, contacts and addresses. One value
  // for whichever curated modal is open; reset on every modal open. The
  // single-org target stays W01's page-level orgTarget.
  const [templateDelivery, setTemplateDelivery] = useState<TemplateDeliveryValue>(() => initialTemplateDelivery(undefined));
  /** An address in the field of the dialog that is not added yet. */
  const [emailText, setEmailText] = useState('');
  const [seriesScheduleMissing, setSeriesScheduleMissing] = useState(false);
  const [lifecycleOptions, setLifecycleOptions] = useState<HardwareLifecycleOptions>(DEFAULT_HARDWARE_LIFECYCLE_OPTIONS);
  const [threatOptions, setThreatOptions] = useState<ThreatDetectionOptions>(DEFAULT_THREAT_DETECTION_OPTIONS);
  const [endpointManagementOptions, setEndpointManagementOptions] = useState<EndpointManagementOptions>(DEFAULT_ENDPOINT_MANAGEMENT_OPTIONS);
  const [vulnerabilityOptions, setVulnerabilityOptions] = useState<VulnerabilityManagementOptions>(DEFAULT_VULNERABILITY_MANAGEMENT_OPTIONS);
  const [backupStatusOptions, setBackupStatusOptions] = useState<BackupStatusOptions>(DEFAULT_BACKUP_STATUS_OPTIONS);
  const [identityOptions, setIdentityOptions] = useState<IdentityAccessOptions>(DEFAULT_IDENTITY_ACCESS_OPTIONS);
  const [slaPerformanceOptions, setSlaPerformanceOptions] = useState<TicketSlaPerformanceOptions>(DEFAULT_TICKET_SLA_PERFORMANCE_OPTIONS);
  const [ticketSlaOptions, setTicketSlaOptions] = useState<TicketSlaOptions>(DEFAULT_TICKET_SLA_OPTIONS);
  const [technicianTimeOptions, setTechnicianTimeOptions] = useState<TechnicianTimeOptions>(DEFAULT_TECHNICIAN_TIME_OPTIONS);
  const [arAgingOptions, setArAgingOptions] = useState<ArAgingOptions>(DEFAULT_AR_AGING_OPTIONS);
  const [aiUsageOptions, setAiUsageOptions] = useState<AiUsageByClientOptions>(DEFAULT_AI_USAGE_BY_CLIENT_OPTIONS);
  const [mrrRenewalsOptions, setMrrRenewalsOptions] = useState<MrrRenewalsOptions>(DEFAULT_MRR_RENEWALS_OPTIONS);
  const [quoteWinRateOptions, setQuoteWinRateOptions] = useState<QuoteWinRateOptions>(DEFAULT_QUOTE_WIN_RATE_OPTIONS);
  const [clientProfitabilityOptions, setClientProfitabilityOptions] = useState<ClientProfitabilityOptions>(DEFAULT_CLIENT_PROFITABILITY_OPTIONS);
  // Create-only ownership for the business modal. The selector renders only
  // for a resolved partner-scope token; everyone else creates org-owned.
  const {
    canChoose: canChooseOwnerScope,
    defaultScope: defaultOwnerScope,
    needsOrganization: ownerNeedsOrganization,
  } = useDefaultReportOwnerScope();
  const [ownerScope, setOwnerScope] = useState<ReportOwnerScope>('organization');
  // A token can go from partner-scope to org-scope mid-session (e.g. a
  // refresh while the modal is open) without the `ownerScope` state — set
  // when the modal opened, or by the now-hidden radio — ever changing. Never
  // trust that state once canChoose has gone false; a de-privileged token
  // can no longer legally submit 'partner'.
  const effectiveOwnerScope: ReportOwnerScope = canChooseOwnerScope ? ownerScope : 'organization';
  usePageHistory();
  const [linkedId, setLinkedId] = useHashState<string | null>(null, (hash) => templateInHash(hash) ?? undefined);
  /** The template on screen, as it was when it was opened: a later read of the list does not change its options. */
  const [opened, setOpened] = useState<ReportTemplate | null>(null);
  /** The form without a template. */
  const [blankOpen, setBlankOpen] = useState(false);
  const [finished, setFinished] = useState(false);
  const ofType = (type: string) => (opened?.defaults.type === type ? opened : null);
  const postureTemplate = ofType('security_compliance_posture');
  const lifecycleTemplate = ofType('hardware_lifecycle');
  const backupStatusTemplate = ofType('backup_status');
  const threatTemplate = ofType('threat_detection_review');
  const endpointManagementTemplate = ofType('endpoint_management_review');
  const vulnerabilityTemplate = ofType('vulnerability_management');
  const identityTemplate = ofType('identity_access_review');
  const slaPerformanceTemplate = ofType('ticket_sla_performance');
  const openedDialog = opened && dialogOf(opened.defaults.type);
  // One options modal for the business report types (#3198 W03); the type picks the form it renders.
  const businessTemplate = openedDialog === 'business' ? opened : null;
  /** A template whose type has no options of its own: only when it runs and who gets it. */
  const plainTemplate = openedDialog === 'plain' ? opened : null;
  const activeTemplate = openedDialog === 'form' ? opened : null;
  const builderOpen = blankOpen || activeTemplate !== null;
  const [creatingId, setCreatingId] = useState<string | null>(null);
  /** The request that makes the report got no answer: it may exist. */
  const [createLost, setCreateLost] = useState(false);

  const readSeq = useRef(0);
  /**
   * Reads the saved reports up to page `toPage`: from the start, or on from a
   * list that is shown (`from`). That one begins with its last page again: a
   * report that was deleted since moves the ones behind it over the border. What
   * it read stays when a later page fails, and it ends as soon as `enough`.
   */
  const fetchTemplates = useCallback(async (toPage = 1, from?: SavedList, enough?: (list: SavedList) => boolean) => {
    const seq = ++readSeq.current;
    const isCurrent = () => readSeq.current === seq;
    setLoading(true);
    setError(undefined);
    setReadFailed(false);
    try {
      const firstPage = from?.page || 1;
      let next = from ?? { ...NO_SAVED, orgId: currentOrgId };
      for (let page = firstPage; page <= toPage && (page === firstPage || next.total > next.read); page++) {
        const response = await fetchWithAuth(page === 1 ? '/reports/templates' : `/reports/templates?page=${page}`);
        if (!response.ok) {
          throw new Error(stableT('reports.reportTemplates.errors.fetchTemplates'));
        }
        const data = await response.json();
        if (!isCurrent()) return;
        const items = asList<TemplateApiItem>(data, 'templates');
        const before = page === next.page ? next.before : next.read;
        const read = before + items.length;
        next = {
          templates: withoutRepeats([...next.templates, ...savedTemplates(items)]),
          before,
          read,
          total: Math.max(Number(data?.pagination?.total ?? 0), read),
          page,
          orgId: next.orgId,
        };
        if (from) setSaved(next);
        if (enough?.(next)) break;
      }
      if (!from) setSaved(next);
    } catch (err) {
      if (isCurrent()) {
        setError(err instanceof Error ? err.message : stableT('reports.reportTemplates.errors.loadTemplates'));
        setReadFailed(true);
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [stableT, currentOrgId]);

  // The reports of the organization before leave with it, and its late answer is dropped.
  useEffect(() => {
    setSaved(NO_SAVED);
    void fetchTemplates();
  }, [fetchTemplates]);

  const actions = useReportActions<ActionableReport>({
    onGenerated: () => {},
    onDeleted: ({ id }) => {
      setSaved(before => ({ ...before, templates: before.templates.filter(template => template.id !== id), read: before.read - 1, total: before.total - 1 }));
      if (saved.total > saved.read) void fetchTemplates(saved.page);
    },
  });

  /** The Cancel of the open dialog: it asks first when something would be lost. */
  const cancelRef = useRef<(() => void) | null>(null);
  /** Where a step through the history leads, while the dialog is asked to close for it. */
  const stepTo = useRef<string | null>(null);
  const closeTemplate = useCallback(() => {
    const { pathname, search, hash } = window.location;
    const next = stepTo.current ?? writeHashKeys(hash, { template: null }, []);
    stepTo.current = null;
    replaceUrl(`${pathname}${search}${next}`);
    setLinkedId(templateInHash(next));
    setOpened(null);
    setBlankOpen(false);
  }, [setLinkedId]);

  /** The form is sending the report: as in the other dialogs, nothing closes it. */
  const formSaving = useRef(false);
  /** The form that is open has sent its report, with success or not. */
  const formSent = useRef(false);
  const noteFormSaving = useCallback((saving: boolean) => {
    formSaving.current = saving;
    if (saving) formSent.current = true;
  }, []);

  /** Before the page leaves for the report that was made: Back must not open the filled dialog again. */
  const dropTemplate = useCallback(() => {
    const { pathname, search, hash } = window.location;
    const next = writeHashKeys(hash, { template: null }, []);
    if (next !== hash) replaceUrl(`${pathname}${search}${next}`);
  }, []);

  // The form leaves by itself after a multi-org report and after contacts that
  // could not be stored. That way has no link behind it; a link that the person
  // clicks, Back and the way to the login keep the template in the address.
  useEffect(() => {
    const onLeave = (event: Event) => {
      const { sourceElement, navigationType } = event as Event & { sourceElement?: Element; navigationType?: string };
      if (formSent.current && !sourceElement && navigationType === 'push') dropTemplate();
    };
    document.addEventListener('astro:before-preparation', onLeave);
    return () => document.removeEventListener('astro:before-preparation', onLeave);
  }, [dropTemplate]);

  // Back and Forward close the dialog as its Cancel does. While it stays open
  // (its question, or the report is being made) it gets an entry of its own
  // again, so that the next Back is one more step on this page.
  const onScreen = useRef<{ id: string | null } | null>(null);
  onScreen.current = opened ? { id: opened.id } : blankOpen ? { id: null } : null;
  useEffect(() => claimHashChange((event) => {
    const { hash } = window.location;
    if (!onScreen.current || !cancelRef.current || templateInHash(hash) === onScreen.current.id) return false;
    seedRouterHistoryState();
    stepTo.current = hash;
    if (!formSaving.current) cancelRef.current();
    if (stepTo.current !== null) {
      stepTo.current = null;
      pushUrl(event.oldURL);
    }
    return true;
  }), []);

  // A link that waits for its organization, or was looked for in another one, is still good after the switch.
  useEffect(() => keepHashAcrossOrgSwitch(() => {
    const id = onScreen.current ? null : templateInHash(window.location.hash);
    return id === null ? null : writeHashKeys('', { template: [id] }, []);
  }), []);

  /** The report is made: the way to it does not ask about the options. */
  const leaveFinished = () => {
    flushSync(() => setFinished(true));
    dropTemplate();
  };

  // Reports whose type the freeform builder would downgrade are saved directly
  // with their true type instead of being routed through it.
  const handleCreateDirect = useCallback(
    async (
      template: ReportTemplate,
      postureConfig: Record<string, unknown> = {},
      owner: ReportOwnerScope = 'organization',
      delivery?: TemplateDeliveryValue,
    ) => {
      const covers = delivery?.covers;
      // Defense in depth — handleUseTemplate already refuses to open a
      // template without an org; nothing that would 400 is ever sent.
      if (owner === 'organization' && covers?.mode !== 'series' && orgTarget.missing) {
        setError(t('reports.orgPicker.chooseFirst'));
        return;
      }
      setCreatingId(template.id);
      const isBusiness = isBusinessReportType(template.defaults.type);
      try {
        if (covers?.mode === 'series') {
          if (covers.targetMode === 'selected' && covers.orgIds.length === 0) {
            showToast({ type: 'error', message: t('reports.series.targeting.noneSelected') });
            return;
          }
          // Recurring-only: the user must have picked a schedule (never defaulted
          // from a one-time template). The field shows the required message.
          const seriesSchedule = delivery?.seriesSchedule;
          if (!seriesSchedule) {
            setSeriesScheduleMissing(true);
            return;
          }
          const name = template.defaults.name ?? template.name;
          const created = await createSeries(
            {
              name,
              type: template.defaults.type as string,
              format: template.defaults.format ?? 'pdf',
              schedule: seriesSchedule,
              config: stripSeriesConfig({ ...keptConfig(template, null), ...templatePeriod(template), ...postureConfig }),
              targetMode: covers.targetMode,
              orgIds: covers.orgIds,
              recipientRule: covers.recipientRule,
              internalCc: covers.internalCc,
            },
            {
              errorFallback: t('reports.series.builder.saveFailed'),
              successMessage: t('reports.series.builder.created', { name }),
            },
          );
          leaveFinished();
          void navigateTo(created?.series?.id ? `/reports#series/${created.series.id}` : '/reports');
          return;
        }
        // #8796: a curated dialog says when the report runs and who receives
        // it; a business template keeps its own cadence and no recipients.
        const singleOrg = delivery ? singleOrgDeliveryOf(delivery) : null;
        const name = template.defaults.name ?? template.name;
        const created = await runAction<{ id?: string } | null>({
          request: () =>
            fetchWithAuth('/reports', {
              method: 'POST',
              body: JSON.stringify({
                name,
                type: template.defaults.type,
                schedule: singleOrg?.schedule ?? template.defaults.schedule ?? 'one_time',
                format: template.defaults.format ?? 'pdf',
                // Ownership. A business create states it explicitly: `ownerScope`
                // is the only ownership input — the partner id is derived
                // server-side from auth.partnerId, and a partner-owned report
                // has no orgId by construction (the API's partner arm is
                // `orgId: z.never()`, so an orgId beside it is a 400). Every
                // other type keeps its original org-owned body.
                ...(isBusiness && owner === 'partner'
                  ? { ownerScope: 'partner' as const }
                  : {
                      ...(isBusiness ? { ownerScope: 'organization' as const } : {}),
                      ...(orgTarget.orgId ? { orgId: orgTarget.orgId } : {})
                    }),
                // Business report config schemas (#3198) REFUSE a dateRange
                // (and filters/sites/orgId/orgIds/siteIds/deviceIds) that
                // "selects something" — the server 400s. Those types have no
                // ad-hoc selection at all, so the config is exactly what the
                // type's options form mapped (`*ConfigFromOptions`), never a
                // dateRange.
                config: isBusiness
                  ? { ...postureConfig }
                  : {
                      ...keptConfig(template, orgTarget.orgId),
                      // The same refusal, on an org-owned type that keeps its delivery keys.
                      ...(isSelectorlessOrgReportType(template.defaults.type)
                        ? {}
                        : templatePeriod(template)),
                      ...postureConfig,
                      ...(singleOrg && singleOrg.emailRecipients.length > 0
                        ? { emailRecipients: singleOrg.emailRecipients }
                        : {})
                    }
              })
          }),
          errorFallback: t('reports.reportTemplates.errors.createReport'),
          suppressErrorToast: (status) => status === 0,
          onUnauthorized: () => {
            void navigateTo('/login', { replace: true });
          }
        });
        // The same steps as in the form: "saved" is said after the contacts.
        const contacts = singleOrg?.contacts ?? [];
        const failed = contacts.length === 0
          ? null
          : created?.id
            ? await storeContacts(t, created.id, contacts.map((contact) => ({ contact, add: true })))
            : { names: namesOf(contacts), reason: t('reports.reportBuilder.recipients.updateFailed') };
        leaveFinished();
        if (failed) {
          openWithFailedContacts(t, created?.id, failed);
          return;
        }
        showToast({ type: 'success', message: t('reports.reportBuilder.success.created', { name }) });
        void navigateTo('/reports');
      } catch (err) {
        // runAction said every other failure (toast, or redirect on 401).
        if (err instanceof ActionError && err.status === 0) setCreateLost(true);
      } finally {
        setCreatingId(null);
      }
    },
    [orgTarget.orgId, orgTarget.missing, t]
  );

  /** False: refused, and the page says why. */
  const openTemplate = useCallback(
    (template: ReportTemplate): boolean => {
      // Curated templates whose report type the builder can't represent (it
      // would silently downgrade them) are created directly; everything the
      // builder round-trips losslessly goes through the builder for tailoring.
      const type = template.defaults.type;
      // A business template carries its own ownership control (partner-owned
      // by default under All organizations); every other template needs an org.
      // W03: a partner-wide user may open a series-eligible template with no
      // org picked — it can be sent as one report per organization. The org
      // is still required (handleCreateDirect, and the builder's own guard)
      // if they keep it to one organization.
      // Business types have their own ownership control.
      const mayFanOut = canChooseOwnerScope && isSeriesEligibleReportType(type);
      if (!isBusinessReportType(type) && orgTarget.missing && !mayFanOut) {
        setError(t('reports.orgPicker.chooseFirst'));
        return false;
      }
      setOpened(template);
      setFinished(false);
      setEmailText('');
      formSent.current = false;
      setTemplateDelivery(initialTemplateDelivery(template.defaults.schedule));
      setSeriesScheduleMissing(false);
      setCreateLost(false);
      // Seeded on every open, never the last submission's values: a saved
      // report opens with the options it stored, a template with the defaults.
      const saved = template.savedConfig;
      if (type === 'security_compliance_posture') {
        // Left out means required, as the server reads it.
        setBackupRequired(saved ? saved.backupRequired !== false : false);
      }
      if (type === 'hardware_lifecycle') {
        setLifecycleOptions(saved ? hardwareLifecycleOptionsFromConfig(saved) : DEFAULT_HARDWARE_LIFECYCLE_OPTIONS);
      }
      if (type === 'backup_status') {
        setBackupStatusOptions(saved ? backupStatusOptionsFromConfig(saved) : DEFAULT_BACKUP_STATUS_OPTIONS);
      }
      if (type === 'threat_detection_review') {
        setThreatOptions(saved ? threatDetectionOptionsFromConfig(saved) : DEFAULT_THREAT_DETECTION_OPTIONS);
      }
      if (type === 'endpoint_management_review') {
        setEndpointManagementOptions(saved ? endpointManagementOptionsFromConfig(saved) : DEFAULT_ENDPOINT_MANAGEMENT_OPTIONS);
      }
      if (type === 'vulnerability_management') {
        setVulnerabilityOptions(saved ? vulnerabilityManagementOptionsFromConfig(saved) : DEFAULT_VULNERABILITY_MANAGEMENT_OPTIONS);
      }
      if (type === 'identity_access_review') {
        setIdentityOptions(saved ? identityAccessOptionsFromConfig(saved) : DEFAULT_IDENTITY_ACCESS_OPTIONS);
      }
      if (type === 'ticket_sla_performance') {
        setSlaPerformanceOptions(saved ? ticketSlaPerformanceOptionsFromConfig(saved) : DEFAULT_TICKET_SLA_PERFORMANCE_OPTIONS);
      }
      if (isBusinessReportType(type)) {
        setTicketSlaOptions(saved ? ticketSlaOptionsFromConfig(saved) : DEFAULT_TICKET_SLA_OPTIONS);
        setTechnicianTimeOptions(saved ? technicianTimeOptionsFromConfig(saved) : DEFAULT_TECHNICIAN_TIME_OPTIONS);
        setArAgingOptions(saved ? arAgingOptionsFromConfig(saved) : DEFAULT_AR_AGING_OPTIONS);
        setAiUsageOptions(saved ? aiUsageByClientOptionsFromConfig(saved) : DEFAULT_AI_USAGE_BY_CLIENT_OPTIONS);
        setMrrRenewalsOptions(saved ? mrrRenewalsOptionsFromConfig(saved) : DEFAULT_MRR_RENEWALS_OPTIONS);
        setQuoteWinRateOptions(saved ? quoteWinRateOptionsFromConfig(saved) : DEFAULT_QUOTE_WIN_RATE_OPTIONS);
        setClientProfitabilityOptions(saved ? clientProfitabilityOptionsFromConfig(saved) : DEFAULT_CLIENT_PROFITABILITY_OPTIONS);
        setOwnerScope(defaultOwnerScope);
      }
      return true;
    },
    [defaultOwnerScope, orgTarget.missing, t, canChooseOwnerScope]
  );

  const handleUseTemplate = (template: ReportTemplate) => {
    if (!openTemplate(template)) return;
    setLinkedId(template.id);
    // A step of its own: Back closes the dialog.
    window.location.hash = writeHashKeys(window.location.hash, { template: [template.id] }, []);
  };

  const renderBusinessOptionsForm = (template: ReportTemplate, cancel: () => void) => {
    const shared = {
      busy: creatingId === template.id,
      onCancel: cancel,
    };
    switch (template.defaults.type) {
      case 'ticket_sla_attainment':
        return (
          <TicketSlaOptionsForm
            {...shared}
            value={ticketSlaOptions}
            onChange={setTicketSlaOptions}
            submitLabel={t('reports.ticketSlaOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, ticketSlaConfigFromOptions(ticketSlaOptions), effectiveOwnerScope);
            }}
          />
        );
      case 'technician_time_billability':
        return (
          <TechnicianTimeOptionsForm
            {...shared}
            value={technicianTimeOptions}
            onChange={setTechnicianTimeOptions}
            submitLabel={t('reports.technicianTimeOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, technicianTimeConfigFromOptions(technicianTimeOptions), effectiveOwnerScope);
            }}
          />
        );
      case 'ar_aging':
        return (
          <ArAgingOptionsForm
            {...shared}
            value={arAgingOptions}
            onChange={setArAgingOptions}
            submitLabel={t('reports.arAgingOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, arAgingConfigFromOptions(arAgingOptions), effectiveOwnerScope);
            }}
          />
        );
      case 'ai_usage_by_client':
        return (
          <AiUsageByClientOptionsForm
            {...shared}
            value={aiUsageOptions}
            onChange={setAiUsageOptions}
            submitLabel={t('reports.aiUsageByClientOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, aiUsageByClientConfigFromOptions(aiUsageOptions), effectiveOwnerScope);
            }}
          />
        );
      case 'mrr_renewals':
        return (
          <MrrRenewalsOptionsForm
            {...shared}
            value={mrrRenewalsOptions}
            onChange={setMrrRenewalsOptions}
            submitLabel={t('reports.mrrRenewalsOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, mrrRenewalsConfigFromOptions(mrrRenewalsOptions), effectiveOwnerScope);
            }}
          />
        );
      case 'quote_win_rate':
        return (
          <QuoteWinRateOptionsForm
            {...shared}
            value={quoteWinRateOptions}
            onChange={setQuoteWinRateOptions}
            submitLabel={t('reports.quoteWinRateOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, quoteWinRateConfigFromOptions(quoteWinRateOptions), effectiveOwnerScope);
            }}
          />
        );
      case 'client_profitability':
        return (
          <ClientProfitabilityOptionsForm
            {...shared}
            value={clientProfitabilityOptions}
            onChange={setClientProfitabilityOptions}
            submitLabel={t('reports.clientProfitabilityOptions.createReport')}
            onSubmit={() => {
              void handleCreateDirect(template, clientProfitabilityConfigFromOptions(clientProfitabilityOptions), effectiveOwnerScope);
            }}
          />
        );
      default:
        return null;
    }
  };

  /**
   * The modal shell every curated template shares (#8796): the template's name,
   * who the report is for and where it is sent (TemplateDeliveryFields), then
   * the template's own options form with its Create / Cancel buttons. It
   * scrolls, because Covers + recipients outgrow a laptop viewport.
   */
  const renderTemplateModal = (
    template: ReportTemplate,
    options: unknown,
    close: () => void,
    optionsForm: (cancel: () => void) => ReactNode,
  ) => (
    <TemplateDialog
      key={template.id}
      testId={`template-modal-${template.defaults.type}`}
      title={t('reports.reportTemplates.useTemplateTitle', { name: getTemplateDisplayName(template) })}
      values={[options, templateDelivery, emailText]}
      busy={creatingId === template.id}
      lost={createLost}
      onContinue={() => setCreateLost(false)}
      finished={finished}
      cancelRef={cancelRef}
      onClose={close}
    >
      {(cancel) => (
        <>
          <CopiedSitesNote count={siteCount(keptConfig(template, templateDelivery.covers.mode === 'series' ? null : orgTarget.orgId))} />
          <TemplateDeliveryFields
            reportType={template.defaults.type ?? ''}
            value={templateDelivery}
            onChange={(next) => {
              setTemplateDelivery(next);
              if (next.seriesSchedule) setSeriesScheduleMissing(false);
            }}
            onEmailText={setEmailText}
            orgTarget={orgTarget}
            seriesScheduleMissing={seriesScheduleMissing}
          />
          {optionsForm(cancel)}
        </>
      )}
    </TemplateDialog>
  );

  const builderDefaults = useMemo(() => {
    if (!activeTemplate) return undefined;
    const fallbackType = activeTemplate.defaults.type ?? 'executive_summary';
    const defaults: Partial<ReportBuilderFormValues> = {
      ...activeTemplate.defaults,
      name: activeTemplate.defaults.name ?? activeTemplate.name,
      type: fallbackType
    };

    // Its sites and devices stay with the organization of the saved report.
    if (activeTemplate.report?.orgId && activeTemplate.report.orgId !== orgTarget.orgId) {
      defaults.filters = stripSeriesConfig({ filters: activeTemplate.defaults.filters }).filters as typeof defaults.filters;
    }

    return defaults;
  }, [activeTemplate, orgTarget.orgId]);

  const handleSubmit = useCallback(() => {
    dropTemplate();
    void navigateTo('/reports');
  }, [dropTemplate]);

  const getReportTypeLabel = (type: string) => t(/* i18n-dynamic */ `reports.reportTemplates.reportTypes.${type}`);
  const getScheduleLabel = (schedule: ReportSchedule) => t(/* i18n-dynamic */ `reports.reportTemplates.schedules.${schedule}`);
  const getFormatLabel = (format: ReportFormat) => t(/* i18n-dynamic */ `reports.reportTemplates.formats.${format}`);
  const getTemplateDisplayName = (template: ReportTemplate) =>
    defaultTemplateIds.has(template.id)
      ? t(/* i18n-dynamic */ `reports.reportTemplates.templates.${template.id}.name`, { defaultValue: template.name })
      : template.name;
  const getTemplateDescription = (template: ReportTemplate) => {
    const curated = template.describedBy ?? template.id;
    return defaultTemplateIds.has(curated)
      ? t(/* i18n-dynamic */ `reports.reportTemplates.templates.${curated}.description`, { defaultValue: template.description })
      : template.description || t('reports.reportTemplates.savedReport');
  };

  // The Business group is MSP-internal (audience: msp_staff) and every type in
  // it 403s for an org-scope caller — so hide the section entirely unless the
  // JWT claims are resolved to partner scope (never on 'unresolved', which is
  // "unknown", not "denied"), and hide any card the user individually lacks
  // the required permission for.
  const isPartnerScope = jwtClaims.status === 'resolved' && jwtClaims.claims.scope === 'partner';
  const words = search.trim().toLowerCase();
  const mayUse = (template: ReportTemplate) =>
    canUseBusinessReportType(template.defaults.type) && (isPartnerScope || !isBusinessReportType(template.defaults.type));
  const isShown = (template: ReportTemplate) =>
    mayUse(template)
    && (!typeFilter || template.defaults.type === typeFilter)
    && (!words || `${getTemplateDisplayName(template)} ${getTemplateDescription(template)}`.toLowerCase().includes(words));
  const businessTemplates = defaultTemplates.filter(template => template.group === 'business' && isShown(template));
  const generalTemplates = defaultTemplates.filter(template => template.group === 'general' && isShown(template));
  const shownSaved = saved.templates.filter(isShown);

  // The template of the address, until it is on screen.
  const wanted = opened || blankOpen ? null : linkedId;
  const wantedNow = useRef(wanted);
  wantedNow.current = wanted;
  // Only a list of the present choice says what is there: the one before is on screen until the next is read.
  const listIsCurrent = saved.page > 0 && saved.orgId === currentOrgId && scopeChosen;
  const linked = defaultTemplates.find(template => template.id === wanted)
    ?? (listIsCurrent ? saved.templates.find(template => template.id === wanted) : undefined);
  // What the reader may use is known with their permissions, and for a business template with their token.
  const accessKnown = permissions !== undefined && (jwtClaims.status === 'resolved' || !isBusinessReportType(linked?.defaults.type));
  const orgKnown = !orgTarget.pending && scopeChosen && (jwtClaims.status === 'resolved' || !orgTarget.missing);
  const readsOn = saved.total > saved.read && saved.page < LINK_PAGE_CAP;
  const linkFailed = wanted !== null && (linked ? accessKnown && !mayUse(linked) : listIsCurrent && !loading && !readFailed && !readsOn);
  const linkOpens = linked !== undefined && accessKnown && mayCreate && mayUse(linked) && orgKnown;
  useEffect(() => {
    if (linked && linkOpens) openTemplate(linked);
  }, [linked, linkOpens, openTemplate]);
  // A saved report behind the pages that are loaded.
  const savedNow = useRef(saved);
  savedNow.current = saved;
  const looksOn = wanted !== null && !linked && createReason === null && listIsCurrent && !loading && !readFailed && readsOn;
  useEffect(() => {
    if (!looksOn) return;
    void fetchTemplates(LINK_PAGE_CAP, savedNow.current, ({ templates }) =>
      wantedNow.current === null || templates.some(template => template.id === wantedNow.current));
  }, [looksOn, fetchTemplates]);

  const nothingFound = businessTemplates.length + generalTemplates.length + shownSaved.length === 0;

  const renderCard = (template: ReportTemplate) => {
    const Icon = template.icon;
    const scheduleLabel = template.defaults.schedule
      ? getScheduleLabel(template.defaults.schedule)
      : t('reports.reportTemplates.custom');
    const formatLabel = template.defaults.format ? getFormatLabel(template.defaults.format) : t('reports.reportTemplates.custom');
    const reportTypeLabel = template.defaults.type ? getReportTypeLabel(template.defaults.type) : t('reports.reportTemplates.template');
    const displayName = getTemplateDisplayName(template);
    const description = getTemplateDescription(template);

    return (
      <div
        key={template.id}
        data-testid={`report-template-card-${template.id}`}
        className="group flex h-full flex-col rounded-lg border bg-card p-5 shadow-xs transition hover:-translate-y-1 hover:shadow-md"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className={cn('flex h-10 w-10 items-center justify-center rounded-md', template.tone.iconBg)}>
              <Icon className={cn('h-5 w-5', template.tone.iconColor)} />
            </div>
            <div>
              <p className="text-sm font-semibold">{displayName}</p>
              <p
                data-testid={`report-template-type-${template.defaults.type ?? 'unknown'}`}
                className="text-xs text-muted-foreground"
              >
                {reportTypeLabel}
              </p>
            </div>
          </div>
          {template.report && (
            <ActionMenu
              label={t('reports.reportActions.menu', { name: displayName })}
              items={actions.items(template.report)}
              testId={`report-actions-${template.id}`}
              triggerClassName="flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-muted"
            />
          )}
        </div>

        <p className="mt-3 text-sm text-muted-foreground">{description}</p>

        <TemplatePreviewImage
          template={template}
          alt={t('reports.reportTemplates.previewAlt', { name: displayName })}
        />

        <TemplateSpec
          items={[
            { label: t('reports.reportTemplates.spec.cadence'), value: scheduleLabel },
            { label: t('reports.reportTemplates.spec.format'), value: formatLabel },
            {
              label: t('reports.reportTemplates.spec.defaultRange'),
              // Business types derive it from their period / asOf, never the
              // dateRange they cannot carry (see businessDefaultRange).
              value:
                businessDefaultRange(template, t)
                  ?? (template.defaults.dateRange === null && template.defaults.type === 'performance'
                      // What the server takes when none is stored.
                      ? t('reports.reportBuilder.period.presets.last_30_days')
                      : template.defaults.dateRange === null && ALL_TIME_WITHOUT_PERIOD.has(template.defaults.type ?? '')
                      ? t('reports.reportBuilder.period.presets.all_time')
                      : template.defaults.dateRange?.preset
                      ? t(/* i18n-dynamic */ `reports.reportBuilder.period.presets.${template.defaults.dateRange.preset}`, { defaultValue: t('reports.reportTemplates.custom') })
                      : template.defaults.dateRange === null
                      ? t('reports.reportTemplates.standardRange')
                      : t('reports.reportTemplates.custom')),
            },
          ]}
        />

        <div className="mt-auto pt-4">
          <button
            type="button"
            data-testid={`report-template-use-${template.id}`}
            onClick={() => handleUseTemplate(template)}
            disabled={!mayCreate || creatingId === template.id}
            title={createReason ?? undefined}
            className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 text-xs font-semibold text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {creatingId === template.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('reports.reportTemplates.useTemplate')}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('reports.reportTemplates.title')}
        headingTestId="reports-templates-heading"
        description={t('reports.reportTemplates.description')}
        actions={
          <>
            {loading && (
              <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('reports.reportTemplates.syncing')}
              </span>
            )}
            <button
              type="button"
              onClick={() => setBlankOpen(true)}
              disabled={!mayCreate}
              title={createReason ?? undefined}
              data-testid="report-templates-new"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Plus className="h-4 w-4" />
              {t('reports.reportTemplates.newReport')}
            </button>
          </>
        }
      />

      {orgTarget.pickerVisible && (
        <div className="max-w-sm">
          <OrgPickerField
            testId="report-templates-org-picker"
            id="report-templates-target-org"
            value={orgTarget.pickedOrgId}
            onChange={(orgId) => {
              orgTarget.setPickedOrgId(orgId);
              setError(undefined);
            }}
            options={orgTarget.options}
          />
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {(linkFailed || (wanted !== null && createReason)) && (
        <p role="status" data-testid="report-templates-link-gone" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          {createReason ?? t('reports.reportTemplates.linkGone')}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-h-10 min-w-0 items-center rounded-md border bg-background px-3 max-sm:w-full">
          <SearchBox value={search} onChange={setSearch} scope={t('reports.reportTemplates.search')} wait={false} testId="report-templates-search" />
        </div>
        <FilterSelect
          label={t('reports.reportsList.table.type')}
          value={typeFilter}
          onChange={(event) => setTypeFilter(event.target.value)}
          data-testid="report-templates-type"
          className="max-w-full sm:w-52"
        >
          <option value="">{t('reports.reportsList.allTypes')}</option>
          {reportTypeValues
            .filter(type => canUseBusinessReportType(type) && (isPartnerScope || !isBusinessReportType(type)))
            .map(type => <option key={type} value={type}>{getReportTypeLabel(type)}</option>)}
        </FilterSelect>
      </div>

      <div className="space-y-8">
        {nothingFound && (
          <NoMatchState
            testId="report-templates-no-match"
            object={t('reports.reportTemplates.objects')}
            onClearFilters={() => { setSearch(''); setTypeFilter(''); }}
          />
        )}
        {businessTemplates.length > 0 && (
          <TemplateSection
            group="business"
            title={t('reports.reportTemplates.groups.business')}
            description={t('reports.reportTemplates.groups.businessDescription')}
          >
            {businessTemplates.map(renderCard)}
          </TemplateSection>
        )}
        {generalTemplates.length > 0 && (
          <TemplateSection group="general" title={t('reports.reportTemplates.groups.general')}>
            {generalTemplates.map(renderCard)}
          </TemplateSection>
        )}
        {shownSaved.length > 0 && (
          <TemplateSection group="saved" title={t('reports.reportTemplates.groups.saved')} description={t('reports.reportTemplates.groups.savedDescription')}>
            {shownSaved.map(renderCard)}
          </TemplateSection>
        )}
        {saved.total > saved.read && (
          <ListCutNote
            shown={saved.read}
            total={saved.total}
            loading={loading}
            onLoadMore={() => void fetchTemplates(saved.page + 1, saved)}
            note={words || typeFilter ? t('reports.reportTemplates.searchOnShown') : undefined}
            testId="report-templates-cut"
          />
        )}
      </div>

      <Dialog
        open={builderOpen}
        // The form's own Cancel: it asks first when there are unsaved edits.
        onClose={() => { if (!formSaving.current) (cancelRef.current ?? closeTemplate)(); }}
        title={activeTemplate
          ? t('reports.reportTemplates.useTemplateTitle', { name: getTemplateDisplayName(activeTemplate) })
          : t('reports.reportTemplates.newReport')}
        maxWidth="5xl"
        className="max-h-[90vh] overflow-y-auto p-6"
      >
        <h2 className="text-lg font-semibold">
          {activeTemplate
            ? t('reports.reportTemplates.useTemplateTitle', { name: getTemplateDisplayName(activeTemplate) })
            : t('reports.reportTemplates.newReport')}
        </h2>
        <p className="text-sm text-muted-foreground">
          {activeTemplate
            ? getTemplateDescription(activeTemplate)
            : t('reports.reportTemplates.blankConfigurationDescription')}
        </p>
            <div className="mt-6 space-y-4">
              <CopiedSitesNote count={siteCount({ filters: builderDefaults?.filters })} />
              <ReportBuilder
                key={activeTemplate?.id ?? 'custom-template'}
                mode="create"
                defaultValues={builderDefaults}
                defaultOrgId={orgTarget.orgId}
                onSubmit={handleSubmit}
                onCancel={closeTemplate}
                onSavingChange={noteFormSaving}
                cancelRef={cancelRef}
              />
            </div>
      </Dialog>
      {actions.dialog}

      {lifecycleTemplate && renderTemplateModal(
        lifecycleTemplate,
        lifecycleOptions,
        closeTemplate,
        (cancel) => <HardwareLifecycleOptionsForm
          value={lifecycleOptions}
          onChange={setLifecycleOptions}
          busy={creatingId === lifecycleTemplate.id}
          submitLabel={t('reports.lifecycleOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(lifecycleTemplate, { ...lifecycleOptions }, 'organization', templateDelivery);
          }}
        />
      )}

      {threatTemplate && renderTemplateModal(
        threatTemplate,
        threatOptions,
        closeTemplate,
        (cancel) => <ThreatDetectionOptionsForm
          value={threatOptions}
          onChange={setThreatOptions}
          busy={creatingId === threatTemplate.id}
          submitLabel={t('reports.threatDetectionOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(threatTemplate, { ...threatOptions }, 'organization', templateDelivery);
          }}
        />
      )}

      {endpointManagementTemplate && renderTemplateModal(
        endpointManagementTemplate,
        endpointManagementOptions,
        closeTemplate,
        (cancel) => <EndpointManagementOptionsForm
          value={endpointManagementOptions}
          onChange={setEndpointManagementOptions}
          busy={creatingId === endpointManagementTemplate.id}
          submitLabel={t('reports.endpointManagementOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(endpointManagementTemplate, { ...endpointManagementOptions }, 'organization', templateDelivery);
          }}
        />
      )}

      {vulnerabilityTemplate && renderTemplateModal(
        vulnerabilityTemplate,
        vulnerabilityOptions,
        closeTemplate,
        (cancel) => <VulnerabilityManagementOptionsForm
          value={vulnerabilityOptions}
          onChange={setVulnerabilityOptions}
          busy={creatingId === vulnerabilityTemplate.id}
          submitLabel={t('reports.vulnerabilityManagementOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(vulnerabilityTemplate, { ...vulnerabilityOptions }, 'organization', templateDelivery);
          }}
        />
      )}

      {backupStatusTemplate && renderTemplateModal(
        backupStatusTemplate,
        backupStatusOptions,
        closeTemplate,
        (cancel) => <BackupStatusOptionsForm
          value={backupStatusOptions}
          onChange={setBackupStatusOptions}
          busy={creatingId === backupStatusTemplate.id}
          submitLabel={t('reports.backupStatusOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(backupStatusTemplate, { ...backupStatusOptions }, 'organization', templateDelivery);
          }}
        />
      )}

      {identityTemplate && renderTemplateModal(
        identityTemplate,
        identityOptions,
        closeTemplate,
        (cancel) => <IdentityAccessOptionsForm
          value={identityOptions}
          onChange={setIdentityOptions}
          busy={creatingId === identityTemplate.id}
          submitLabel={t('reports.identityAccessOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(identityTemplate, { ...identityOptions }, 'organization', templateDelivery);
          }}
        />
      )}

      {slaPerformanceTemplate && renderTemplateModal(
        slaPerformanceTemplate,
        slaPerformanceOptions,
        closeTemplate,
        (cancel) => <TicketSlaPerformanceOptionsForm
          value={slaPerformanceOptions}
          onChange={setSlaPerformanceOptions}
          busy={creatingId === slaPerformanceTemplate.id}
          submitLabel={t('reports.ticketSlaPerformanceOptions.createReport')}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(slaPerformanceTemplate, ticketSlaPerformanceConfigFromOptions(slaPerformanceOptions), 'organization', templateDelivery);
          }}
        />
      )}

      {businessTemplate && (
        <TemplateDialog
          key={businessTemplate.id}
          testId="business-report-options-modal"
          title={t('reports.reportTemplates.useTemplateTitle', { name: getTemplateDisplayName(businessTemplate) })}
          values={[ownerScope, ticketSlaOptions, technicianTimeOptions, arAgingOptions, aiUsageOptions, mrrRenewalsOptions, quoteWinRateOptions, clientProfitabilityOptions]}
          busy={creatingId === businessTemplate.id}
          lost={createLost}
          onContinue={() => setCreateLost(false)}
          finished={finished}
          cancelRef={cancelRef}
          onClose={closeTemplate}
        >
          {(cancel) => (
            <>
            {/* Ownership (the create-only ownerScope selector) is common to all
                three business types, so it belongs here in the shared shell,
                above the type-specific form, and its value joins the POST
                body in handleCreateDirect beside `config`. */}
              <ReportOwnerScopeField value={ownerScope} onChange={setOwnerScope} />
              {/* A user who may only create single-organization reports, with
                  no organization focused: nothing could own the report, so the
                  field shows a pick-an-organization hint and there is no form
                  to submit — only a way out. */}
              {ownerNeedsOrganization ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    className="rounded-md border px-4 py-2 text-sm"
                    onClick={cancel}
                  >
                    {t('common:actions.cancel')}
                  </button>
                </div>
              ) : (
                renderBusinessOptionsForm(businessTemplate, cancel)
              )}
            </>
          )}
        </TemplateDialog>
      )}

      {plainTemplate && renderTemplateModal(
        plainTemplate,
        null,
        closeTemplate,
        (cancel) => (
          <div className="flex justify-end gap-2">
            <button type="button" className="rounded-md border px-4 py-2 text-sm" onClick={cancel}>
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              data-testid="template-create-report"
              disabled={creatingId === plainTemplate.id}
              onClick={() => void handleCreateDirect(plainTemplate, {}, 'organization', templateDelivery)}
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
            >
              {t('reports.postureOptions.createReport')}
            </button>
          </div>
        ),
      )}

      {postureTemplate && renderTemplateModal(
        postureTemplate,
        backupRequired,
        closeTemplate,
        (cancel) => <PostureReportOptionsForm
          backupRequired={backupRequired}
          busy={creatingId === postureTemplate.id}
          submitLabel={t('reports.postureOptions.createReport')}
          onBackupRequiredChange={setBackupRequired}
          onCancel={cancel}
          onSubmit={() => {
            void handleCreateDirect(postureTemplate, { backupRequired }, 'organization', templateDelivery);
          }}
        />
      )}
    </div>
  );
}
