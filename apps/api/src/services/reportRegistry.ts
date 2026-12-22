import type { z } from 'zod';
import { BUSINESS_REPORT_REQUIRED_PERMISSIONS, REPORT_TYPE_REQUIRED_PERMISSIONS, type ReportType } from '@breeze/shared';
// TYPE-ONLY imports below must stay type-only. `./permissions` and
// `./reportGenerationService` both import `db`; a value import of either would
// put the pool in this module's graph (and, for the service, reinstate the
// cycle this module exists to avoid: the service imports the registry, and a
// value-level cycle around the top-level Object.freeze() below is a TDZ
// ReferenceError at module load). Every generator is reached through
// `await import` inside a thunk. Value imports are limited to config schemas
// (zod only), the error classes (leaf module) and the permission constants.
import type { Permission } from './permissions';
import type { ReportScope } from './reportScope';
import type {
  OrgReportExecutionAuthority,
  OrgReportGenerationAuthority,
  ReportGenerationAuthority,
} from './siteScope';
import type { EvidenceRunContext, ReportResult, ReportRunOptions } from './reportGenerationService';
import {
  StoredArtifactOnlyReportError,
  UnexecutableReportScopeError,
} from './reportErrors';
import {
  aiUsageByClientConfigSchema,
  arAgingConfigSchema,
  backupStatusReportConfigSchema,
  endpointManagementConfigSchema,
  hardwareLifecycleConfigSchema,
  identityAccessConfigSchema,
  clientProfitabilityConfigSchema,
  legacyReportConfigSchema,
  mrrRenewalsConfigSchema,
  quoteWinRateConfigSchema,
  securityCompliancePostureConfigSchema,
  storedArtifactConfigSchema,
  technicianTimeConfigSchema,
  threatDetectionConfigSchema,
  ticketSlaConfigSchema,
  ticketSlaPerformanceConfigSchema,
  vulnerabilityManagementConfigSchema,
} from './reportConfigSchemas';

export type ReportAudience = 'any' | 'msp_staff';

export interface ReportTypeDef {
  /** Identical to the key. The registry has no second naming space. */
  readonly type: ReportType;
  /** English display name. i18n for the web list lives in the locale files
   *  (`reports.reportsList.reportTypes.<type>`); this is for logs and PDFs. */
  readonly label: string;
  /** The type's OWN config schema (spec §6). Replaces the shared loose object
   *  that used to spread six per-type field sets into one. EVERY entry is a
   *  `z.looseObject` (or `.extend` of one): the builder round-trips undeclared
   *  presentation metadata through `config`, and PUT replaces `config`
   *  wholesale, so a strict schema would silently delete it on the next save
   *  (pinned per type by routes/reports/schemas.configParity.test.ts). The
   *  output type is the plain record every generator already takes; the
   *  `satisfies` below rejects any schema whose output is not an object. */
  readonly configSchema: z.ZodType<Record<string, unknown>>;
  /** The type's generator honours `filters.groupIds` (device group scope,
   *  #13138). Any other type refuses a non-empty list with 400. */
  readonly deviceGroupScope?: true;
  readonly supportedScopes: readonly ('organization' | 'partner')[];
  /** 'managed_evidence' means MANAGED_EVIDENCE_REGISTRY authorizes a system
   *  principal for this type. The registry test pins the two sets equal. */
  readonly execution: 'user' | 'managed_evidence';
  /** Checked in the ROUTE layer (the registry has no request context); listed
   *  here so one place says what a type reads. Empty for every pre-#3198 type —
   *  their route middleware is unchanged. */
  readonly requiredPermissions: readonly Permission[];
  /** Who may see this type at all (ruling F1, spec §2 "internal to the MSP").
   *  'msp_staff' types are refused to organization-scope callers (customer
   *  users, org API/MCP keys) on every write, generate and read path: writes
   *  403, reads hidden (list-excluded, by-id 404). The worker re-check of an
   *  org-owned msp_staff report resolves partner-axis grants only. */
  readonly audience: ReportAudience;
  /** Max DETAIL rows stored in `report_runs.result.rows`. Aggregates are always
   *  computed over the full set first (§4). POSITIVE_INFINITY = unchanged. */
  readonly detailRowCap: number;
  generate(
    scope: ReportScope,
    config: Record<string, unknown>,
    authority: ReportGenerationAuthority,
    evidence?: EvidenceRunContext,
    options?: ReportRunOptions,
  ): Promise<ReportResult>;
}

/** Every pre-#3198 generator takes an org id. Reaching one with a partner scope
 *  is a programming error, not a user error: `dispatchReportGeneration` has
 *  already refused it via `supportedScopes`. */
function orgOf(scope: ReportScope): string {
  if (scope.kind !== 'organization') {
    throw new UnexecutableReportScopeError(
      `This report type requires an organization scope, got ${scope.kind}`,
    );
  }
  return scope.orgId;
}

/**
 * #3198 W02 (addendum B5). Every pre-#3198 generator is typed to the org axis
 * (`OrgReportGenerationAuthority`): it reads `kind === 'restricted' ? scope :
 * null` and would treat a partner_wide or legacy_unscoped scope as whole-org.
 * The dispatcher's preflight already refuses both for an org owner, so this is
 * the belt to that brace — and the runtime proof the compile-time narrowing
 * rests on. Runs BEFORE the generator's module is imported.
 */
function orgAxisAuthority(
  authority: ReportGenerationAuthority,
  type: ReportType,
): OrgReportGenerationAuthority {
  const { scope } = authority;
  if (scope.kind === 'unrestricted' || scope.kind === 'restricted') {
    return authority as OrgReportGenerationAuthority;
  }
  throw new UnexecutableReportScopeError(
    `${type} requires an organization-axis authority, got ${scope.kind}`,
  );
}

/**
 * The generators below predate #5784 and take the request-path authority only.
 * A system authority can only reach a `managed_evidence` entry, and every such
 * entry passes `authority` through untouched — so this narrowing is unreachable
 * in practice and a loud refusal if a later wave marks a type managed_evidence
 * without giving it an entry that accepts one. Moved verbatim from the
 * `requestAuthority` closure of the dispatch switch this registry replaced.
 */
function requestAuthority(
  authority: ReportGenerationAuthority,
  type: ReportType,
): OrgReportExecutionAuthority {
  const orgAuthority = orgAxisAuthority(authority, type);
  if (orgAuthority.principalKind === 'system') {
    throw new UnexecutableReportScopeError(
      `${type} has no managed evidence generator and cannot run under system authority`,
    );
  }
  return orgAuthority;
}

const ORG_ONLY = ['organization'] as const;
const ORG_OR_PARTNER = ['organization', 'partner'] as const;
const NO_EXTRA_PERMISSIONS: readonly Permission[] = [];
const UNCAPPED = Number.POSITIVE_INFINITY;
/** #3198 spec §4: business reports store at most this many DETAIL rows. */
const BUSINESS_DETAIL_ROW_CAP = 5000;

const generators = {
  device_inventory: {
    deviceGroupScope: true,
    type: 'device_inventory', label: 'Device inventory',
    configSchema: legacyReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    // Takes the authority narrowed to the org axis only — NOT requestAuthority(),
    // exactly as the switch arm this replaced did (a system authority is
    // org-axis and still reaches it).
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = orgAxisAuthority(authority, 'device_inventory');
      const { generateDeviceInventoryReport } = await import('./reportGenerationService');
      return generateDeviceInventoryReport(orgId, config, orgAuthority);
    },
  },
  software_inventory: {
    deviceGroupScope: true,
    type: 'software_inventory', label: 'Software inventory',
    configSchema: legacyReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority, _evidence, options) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'software_inventory');
      const { generateSoftwareInventoryReport } = await import('./reportGenerationService');
      return generateSoftwareInventoryReport(orgId, config, orgAuthority, options);
    },
  },
  alert_summary: {
    type: 'alert_summary', label: 'Alert summary',
    configSchema: legacyReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'alert_summary');
      const { generateAlertSummaryReport } = await import('./reportGenerationService');
      return generateAlertSummaryReport(orgId, config, orgAuthority);
    },
  },
  compliance: {
    deviceGroupScope: true,
    type: 'compliance', label: 'Compliance',
    configSchema: legacyReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'compliance');
      const { generateComplianceReport } = await import('./reportGenerationService');
      return generateComplianceReport(orgId, config, orgAuthority);
    },
  },
  performance: {
    type: 'performance', label: 'Performance',
    configSchema: legacyReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'performance');
      const { generatePerformanceReport } = await import('./reportGenerationService');
      return generatePerformanceReport(orgId, config, orgAuthority);
    },
  },
  executive_summary: {
    type: 'executive_summary', label: 'Executive summary',
    configSchema: legacyReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'executive_summary');
      const { generateExecutiveSummaryReport } = await import('./reportGenerationService');
      return generateExecutiveSummaryReport(orgId, config, orgAuthority);
    },
  },
  security_compliance_posture: {
    type: 'security_compliance_posture', label: 'Security & compliance posture',
    configSchema: securityCompliancePostureConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'security_compliance_posture');
      const { generateSecurityCompliancePostureReport } = await import('./securityComplianceReport');
      return generateSecurityCompliancePostureReport(orgId, config, orgAuthority);
    },
  },
  // P2-3 (#4190) — stored, never generated. The `report_runs` row is written
  // once inside the agent run's own transaction (persistNarrativeReport).
  ai_org_narrative: {
    type: 'ai_org_narrative', label: 'AI organization narrative',
    configSchema: storedArtifactConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async () => { throw new StoredArtifactOnlyReportError('ai_org_narrative'); },
  },
  // Fleet Designer W01 (#5651) — stored, never generated, same as above.
  ai_fleet_design: {
    type: 'ai_fleet_design', label: 'AI fleet design',
    configSchema: storedArtifactConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async () => { throw new StoredArtifactOnlyReportError('ai_fleet_design'); },
  },
  hardware_lifecycle: {
    type: 'hardware_lifecycle', label: 'Hardware lifecycle',
    configSchema: hardwareLifecycleConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'hardware_lifecycle');
      const { generateHardwareLifecycleReport } = await import('./hardwareLifecycleReport');
      return generateHardwareLifecycleReport(orgId, config, orgAuthority);
    },
  },
  // Backup Provider Integration W05 (#6013): on-demand snapshot over the W03
  // unified backup health read model. Org-only, user execution, never
  // portal-visible (absent from the portal-user allowlists in
  // reportGenerationService.ts and from PORTAL_DEFINITIONS).
  backup_status: {
    type: 'backup_status', label: 'Backup status',
    configSchema: backupStatusReportConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'user', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority) => {
      const orgId = orgOf(scope);
      const orgAuthority = requestAuthority(authority, 'backup_status');
      const { generateBackupStatusReport } = await import('./backupStatusReport');
      return generateBackupStatusReport(orgId, config, orgAuthority);
    },
  },
  // #5784 W02/W03/W04/W06 — managed evidence. `authority` is narrowed to the
  // org axis only, never requestAuthority(): a system authority (org-wide
  // unrestricted) legitimately reaches these.
  // The dynamic imports keep heavy generators off the hot path and avoid the
  // module cycle back to `assertReportExecutionPreflight`.
  threat_detection_review: {
    type: 'threat_detection_review', label: 'Threat detection review',
    configSchema: threatDetectionConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'managed_evidence', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority, evidence) => {
      const orgId = orgOf(scope);
      const orgAuthority = orgAxisAuthority(authority, 'threat_detection_review');
      const { generateThreatDetectionReport } = await import('./threatDetectionReport');
      return generateThreatDetectionReport(orgId, config, orgAuthority, evidence);
    },
  },
  endpoint_management_review: {
    type: 'endpoint_management_review', label: 'Endpoint management review',
    configSchema: endpointManagementConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'managed_evidence', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority, evidence) => {
      const orgId = orgOf(scope);
      const orgAuthority = orgAxisAuthority(authority, 'endpoint_management_review');
      const { generateEndpointManagementReport } = await import('./endpointManagementReport');
      return generateEndpointManagementReport(orgId, config, orgAuthority, evidence);
    },
  },
  vulnerability_management: {
    type: 'vulnerability_management', label: 'Vulnerability management',
    configSchema: vulnerabilityManagementConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'managed_evidence', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority, evidence, options) => {
      const orgId = orgOf(scope);
      const orgAuthority = orgAxisAuthority(authority, 'vulnerability_management');
      const { generateVulnerabilityManagementReport } = await import('./vulnerabilityManagementReport');
      return generateVulnerabilityManagementReport(orgId, config, orgAuthority, evidence, options);
    },
  },
  // The generator itself decides what a RESTRICTED authority gets (nothing —
  // M365 identity has no site dimension, OD-8 = A).
  identity_access_review: {
    type: 'identity_access_review', label: 'Identity & access review',
    configSchema: identityAccessConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'managed_evidence', audience: 'any', requiredPermissions: NO_EXTRA_PERMISSIONS, detailRowCap: UNCAPPED,
    generate: async (scope, config, authority, evidence) => {
      const orgId = orgOf(scope);
      const orgAuthority = orgAxisAuthority(authority, 'identity_access_review');
      const { generateIdentityAccessReport } = await import('./identityAccessReport');
      return generateIdentityAccessReport(orgId, config, orgAuthority, evidence);
    },
  },
  // #3198 W02 business types. They take the ReportScope itself (org OR
  // partner) and the authority untouched: the generator runs its own
  // `runInReportScope`.
  ticket_sla_attainment: {
    type: 'ticket_sla_attainment', label: 'Ticket SLA attainment',
    configSchema: ticketSlaConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff', requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.ticket_sla_attainment,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateTicketSlaAttainmentReport } = await import('./businessReports/ticketSlaReport');
      return generateTicketSlaAttainmentReport(scope, config, authority);
    },
  },
  technician_time_billability: {
    type: 'technician_time_billability', label: 'Technician time & billability',
    configSchema: technicianTimeConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff',
    requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.technician_time_billability,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateTechnicianTimeBillabilityReport } = await import('./businessReports/technicianTimeReport');
      return generateTechnicianTimeBillabilityReport(scope, config, authority);
    },
  },
  ar_aging: {
    type: 'ar_aging', label: 'AR aging',
    configSchema: arAgingConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff', requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.ar_aging,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateArAgingReport } = await import('./businessReports/arAgingReport');
      return generateArAgingReport(scope, config, authority);
    },
  },
  // AI chargeback W10 (#7608). Same shape as the #3198 business types: the
  // generator takes the ReportScope and runs its own `runInReportScope`.
  ai_usage_by_client: {
    type: 'ai_usage_by_client', label: 'AI usage by client',
    configSchema: aiUsageByClientConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff',
    requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.ai_usage_by_client,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateAiUsageByClientReport } = await import('./businessReports/aiUsageByClientReport');
      return generateAiUsageByClientReport(scope, config, authority);
    },
  },
  // Business reports phase 2 W1 (#9828). Same shape as the other business
  // types; measured at run time (no period).
  mrr_renewals: {
    type: 'mrr_renewals', label: 'MRR & renewals',
    configSchema: mrrRenewalsConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff',
    requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.mrr_renewals,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateMrrRenewalsReport } = await import('./businessReports/mrrRenewalsReport');
      return generateMrrRenewalsReport(scope, config, authority);
    },
  },
  // Business reports phase 2 W2 (#9828). Same shape as the other business
  // types; the period applies to each lineage's first send date.
  quote_win_rate: {
    type: 'quote_win_rate', label: 'Quote win rate',
    configSchema: quoteWinRateConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff',
    requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.quote_win_rate,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateQuoteWinRateReport } = await import('./businessReports/quoteWinRateReport');
      return generateQuoteWinRateReport(scope, config, authority);
    },
  },
  // Business reports phase 2 W3 (#9828). Same shape as the other business
  // types; needs invoices:read AND time_entries:read.
  client_profitability: {
    type: 'client_profitability', label: 'Client profitability',
    configSchema: clientProfitabilityConfigSchema, supportedScopes: ORG_OR_PARTNER,
    execution: 'user', audience: 'msp_staff',
    requiredPermissions: BUSINESS_REPORT_REQUIRED_PERMISSIONS.client_profitability,
    detailRowCap: BUSINESS_DETAIL_ROW_CAP,
    generate: async (scope, config, authority) => {
      const { generateClientProfitabilityReport } = await import('./businessReports/clientProfitabilityReport');
      return generateClientProfitabilityReport(scope, config, authority);
    },
  },
  // #11018: the customer-facing sibling of ticket_sla_attainment. Org-only and
  // audience 'any', with the same ticket read gate. It takes the authority
  // untouched and refuses a restricted one itself: tickets have no site axis.
  ticket_sla_performance: {
    type: 'ticket_sla_performance', label: 'SLA performance',
    configSchema: ticketSlaPerformanceConfigSchema, supportedScopes: ORG_ONLY,
    execution: 'managed_evidence', audience: 'any',
    requiredPermissions: REPORT_TYPE_REQUIRED_PERMISSIONS.ticket_sla_performance!,
    detailRowCap: UNCAPPED,
    generate: async (scope, config, authority, evidence) => {
      orgOf(scope);
      const orgAuthority = orgAxisAuthority(authority, 'ticket_sla_performance');
      const { generateTicketSlaPerformanceReport } = await import('./businessReports/ticketSlaPerformanceReport');
      return generateTicketSlaPerformanceReport(scope, config, orgAuthority, evidence);
    },
  },
} satisfies { readonly [K in ReportType]: ReportTypeDef & { type: K } };

/**
 * One entry per `ReportType` (#3198 spec §6) — the dispatch switch this
 * replaced, as data. Keyed by the closed union with `satisfies`, so a missing
 * key is a compile error: the same guarantee the switch's `never` default gave.
 */
export const REPORT_GENERATORS: Readonly<Record<ReportType, ReportTypeDef>> = Object.freeze(generators);

/** Ruling F1: the types organization-scope callers may never see or run.
 *  Derived from the registry so there is no second list to keep in step. */
export const MSP_STAFF_REPORT_TYPES: readonly ReportType[] = Object.freeze(
  Object.values(REPORT_GENERATORS).filter((d) => d.audience === 'msp_staff').map((d) => d.type),
);

/** Ruling F1: is this stored type one organization-scope callers never see?
 *  Takes a plain string (a `reports.type` value); unknown → false. */
export function isMspStaffReportType(type: string): boolean {
  return (MSP_STAFF_REPORT_TYPES as readonly string[]).includes(type);
}

export function reportTypeDef(type: ReportType): ReportTypeDef {
  const def = (REPORT_GENERATORS as Readonly<Record<string, ReportTypeDef | undefined>>)[type];
  if (!def) throw new Error(`${String(type)} is not a known report type`);
  return def;
}
