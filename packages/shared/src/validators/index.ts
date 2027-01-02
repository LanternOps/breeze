import { CONFIG_FEATURE_TYPES } from '../constants/configFeatureTypes';
import { z } from 'zod';
import { utf16Max } from './unitLength';
import { applicationProvidersSchema } from './eventLogProviders';
import {
  ACTOR_TYPES,
  AUDIT_RESULTS,
  OS_TYPES,
  DEVICE_STATUSES,
  ALERT_SEVERITIES,
  SCRIPT_LANGUAGES,
  SCRIPT_RUN_AS,
  EXECUTION_STATUSES,
  ROLE_SCOPES,
  USER_STATUSES,
  NOTIFICATION_CHANNEL_TYPES
} from '../constants';
import { DEVICE_ROLES } from './deviceRoles';
import { alertRuleConditionSchema } from './alertRuleConditions';
import { automationActionSchema, automationTriggerSchema } from './automationActions';
import { canonicalizeTimezone, isValidIanaTimezone, UTC_TIMEZONE } from '../utils/timezone';

// #5289 — moved to a leaf module to break a barrel cycle; see that file's header.
export * from './automationActions';
export * from './automationTriggers';
export * from './listPreferences';
export * from './dashboardGroups';

export * from './reliability';
export * from './sendingDomains';
export * from './remoteAccessLauncherScheme';
export * from './helperPolicySettings';
export * from './httpUrl';
export * from './securityLimits';
export * from './currency';
export * from './remoteAccessInlineSettings';
export * from './ringFeatureUpdates';
export * from './warrantyInlineSettings';
export * from './systemProtectionInlineSettings';
export * from './containmentPolicy';
export * from './oemUpdatesPolicy';
export * from './wakeOnLanInlineSettings';
export * from './wakeStatus';
export * from './securityAgents';
export * from './devicePathFloor';
export * from './securityScanSweep';
export * from './safeRelativePath';
export * from './authenticator';
export * from './mfaRecoveryCode';
export * from './catalog';
export * from './listQuery';
export * from './invoices';
export * from './contracts';
export * from './relatedContracts';
export * from './workTypes';
export * from './mlFeedback';
export * from './quotes';
export * from './agreementRequests';
export * from './contractTemplates';
export * from './scriptProposals';
export * from './maintenanceWindow';
export * from './agentVersionPins';
export * from './enrollmentDefaults';
export * from './aiApprovalSettings';
export * from './softwareDetection';
export * from './softwareExitCodes';
export * from './softwareDownloadPolicy';
export * from './softwareVersionInstallSpec';
export * from './systemCleanup';
export * from './psa';
export * from './psaAlertTicketing';
export * from './deviceRoles';
export * from './deviceFunctions';
export * from './customFieldImport';
export * from './alertRuleConditions';
export * from './eventLogProviders';
export * from './complianceInlineSettings';
export * from './mcpDomains';
export * from './fleetFilter';

// ============================================
// Device Roles
// ============================================

// Orthogonal virtualization attribute (issue #1387). A virtual/VDI box is still
// a workstation (or server) — virtualization is a SECOND targeting axis, not a
// device role. The agent derives the platform from SMBIOS hardware identity
// strings (Manufacturer/Model/BIOS); these tokens are kept in sync with the
// agent's classify.go virtualizationMarkers list.
export const VIRTUALIZATION_PLATFORMS = [
  'vmware', 'hyperv', 'virtualbox', 'qemu', 'kvm', 'xen', 'bochs', 'parallels'
] as const;
export type VirtualizationPlatform = typeof VIRTUALIZATION_PLATFORMS[number];

// ============================================
// Common Validators
// ============================================

export const paginationSchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(50)
});

export const uuidSchema = z.string().guid();

export const dateRangeSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional()
});

// ============================================
// Auth Validators
// ============================================

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8)
});

export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1).max(255)
});

export const forgotPasswordSchema = z.object({
  email: z.string().email()
});

export const refreshTokenSchema = z.object({
  refreshToken: z.string()
});

export const mfaVerifySchema = z.object({
  code: z.string().length(6)
});

export const passwordResetSchema = z.object({
  token: z.string(),
  password: z.string().min(8)
});

// ============================================
// Organization Validators
// ============================================

export const createOrgSchema = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(['customer', 'internal']).default('customer'),
  maxDevices: z.number().positive().optional(),
  contractStart: z.coerce.date().optional(),
  contractEnd: z.coerce.date().optional(),
  billingContact: z.record(z.string(), z.unknown()).optional()
});

export const createSiteSchema = z.object({
  name: z.string().min(1).max(255),
  address: z.record(z.string(), z.unknown()).optional(),
  timezone: z.string().default('UTC'),
  contact: z.record(z.string(), z.unknown()).optional()
});

// ============================================
// User Validators
// ============================================

export const inviteUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(255),
  roleId: z.string().guid(),
  orgAccess: z.enum(['all', 'selected', 'none']).optional(),
  orgIds: z.array(z.string().guid()).optional(),
  siteIds: z.array(z.string().guid()).optional(),
  deviceGroupIds: z.array(z.string().guid()).optional()
});

export const createRoleSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  scope: z.enum(ROLE_SCOPES),
  permissions: z.array(z.string())
});

// ============================================
// Device Validators
// ============================================

export const updateDeviceSchema = z.object({
  // Nullable so callers can explicitly clear the display name; the
  // devices.display_name column is nullable. Keep in sync with the route
  // schema in apps/api/src/routes/devices/schemas.ts.
  displayName: z.string().max(255).nullable().optional(),
  siteId: z.string().guid().optional(),
  tags: z.array(z.string().max(50)).max(20).optional()
});

export const createDeviceGroupSchema = z.object({
  name: z.string().trim().min(1, 'Group name is required').max(255),
  siteId: z.string().guid().optional(),
  type: z.enum(['static', 'dynamic']),
  rules: z.record(z.string(), z.unknown()).optional(),
  parentId: z.string().guid().optional()
});

export const deviceQuerySchema = paginationSchema.extend({
  status: z.enum(DEVICE_STATUSES).optional(),
  osType: z.enum(OS_TYPES).optional(),
  siteId: z.string().guid().optional(),
  groupId: z.string().guid().optional(),
  search: z.string().optional()
});

// ============================================
// Script Validators
// ============================================

// Feature #3 (severity-by-exit-code): exit code → AlertSeverity (or null = no alert).
// Keys must be non-negative integer strings (e.g. "0", "1", "2"). Negative or
// fractional codes are runtime-only (SIGKILL = -9 on Unix); the schema only
// accepts the canonical wire-format representation.
//
// Lives here so route handlers, UI forms, and tests all import the same shape.
export const alertSeverityValueSchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);
export const exitCodeSeverityMappingSchema = z.record(
  z.string().regex(/^\d+$/, 'Exit codes must be non-negative integer strings'),
  alertSeverityValueSchema.nullable()
);

export const createScriptSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  category: z.string().max(100).optional(),
  osTypes: z.array(z.enum(OS_TYPES)).min(1),
  language: z.enum(SCRIPT_LANGUAGES),
  content: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()).optional(),
  timeoutSeconds: z.number().min(1).max(3600).default(300),
  runAs: z.enum(SCRIPT_RUN_AS).default('system')
});

export const executeScriptSchema = z.object({
  deviceIds: z.array(z.string().guid()).optional(),
  groupId: z.string().guid().optional(),
  parameters: z.record(z.string(), z.unknown()).optional()
}).refine(
  (data) => data.deviceIds?.length || data.groupId,
  { message: 'Must provide either deviceIds or groupId' }
);

// ============================================
// Automation Validators
// ============================================

export const createAutomationSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().default(true),
  trigger: automationTriggerSchema,
  conditions: z.record(z.string(), z.unknown()).optional(),
  actions: z.array(automationActionSchema).min(1),
  onFailure: z.enum(['stop', 'continue', 'notify']).default('stop'),
  notificationTargets: z.record(z.string(), z.unknown()).optional()
});

export const createPolicySchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().default(true),
  targets: z.record(z.string(), z.unknown()),
  rules: z.array(z.record(z.string(), z.unknown())).min(1),
  enforcement: z.enum(['monitor', 'warn', 'enforce']).default('monitor'),
  checkIntervalMinutes: z.number().min(5).max(1440).default(60),
  remediationScriptId: z.string().guid().optional()
});

// ============================================
// Alert Validators
// ============================================

export const createAlertRuleSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().default(true),
  severity: z.enum(ALERT_SEVERITIES),
  targets: z.record(z.string(), z.unknown()),
  conditions: z.record(z.string(), z.unknown()),
  cooldownMinutes: z.number().min(1).max(1440).default(15),
  escalationPolicyId: z.string().guid().optional(),
  notificationChannels: z.array(z.record(z.string(), z.unknown())).optional(),
  autoResolve: z.boolean().default(true)
});

export const alertQuerySchema = paginationSchema.extend({
  status: z.enum(['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed']).optional(),
  severity: z.enum(ALERT_SEVERITIES).optional(),
  deviceId: z.string().guid().optional()
});

// ============================================
// mTLS Settings Validators
// ============================================

export const orgMtlsSettingsSchema = z.object({
  certLifetimeDays: z.number().int().min(1).max(365).default(90),
  expiredCertPolicy: z.enum(['auto_reissue', 'quarantine']).default('auto_reissue')
});

// ============================================
// Helper Chat Settings Validators
// ============================================

export const orgHelperSettingsSchema = z.object({
  enabled: z.boolean().default(false),
});

// ============================================
// Log Forwarding Settings Validators
// ============================================

export const orgLogForwardingSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  elasticsearchUrl: z.string().trim().optional(),
  elasticsearchApiKey: z.string().trim().optional(),
  elasticsearchUsername: z.string().trim().optional(),
  elasticsearchPassword: z.string().optional(),
  indexPrefix: z.string().min(1).max(100).default('breeze-logs'),
}).superRefine((data, ctx) => {
  if (!data.enabled) {
    return;
  }

  if (!data.elasticsearchUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['elasticsearchUrl'],
      message: 'Log endpoint URL is required when log forwarding is enabled',
    });
  } else {
    try {
      const parsed = new URL(data.elasticsearchUrl);
      if (parsed.protocol !== 'https:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['elasticsearchUrl'],
          message: 'Log endpoint URL must use HTTPS',
        });
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['elasticsearchUrl'],
        message: 'Log endpoint URL must be a valid URL',
      });
    }
  }

  const hasApiKey = Boolean(data.elasticsearchApiKey);
  const hasBasicUser = Boolean(data.elasticsearchUsername);
  const hasBasicPassword = Boolean(data.elasticsearchPassword);
  const hasBasic = hasBasicUser || hasBasicPassword;

  if (hasApiKey && hasBasic) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Choose either API key or username+password auth, not both',
    });
  }

  if (!hasApiKey && !(hasBasicUser && hasBasicPassword)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Either API key or username+password required for log endpoint auth',
    });
  }
});

// ============================================
// Agent Validators
// ============================================

export const agentEnrollSchema = z.object({
  enrollmentKey: z.string(),
  hostname: z.string(),
  osType: z.enum(OS_TYPES),
  osVersion: z.string(),
  architecture: z.string(),
  hardwareInfo: z.object({
    cpuModel: z.string().optional(),
    cpuCores: z.number().optional(),
    ramTotalMb: z.number().optional(),
    serialNumber: z.string().optional(),
    productSku: z.string().optional(),
    manufacturer: z.string().optional(),
    model: z.string().optional(),
    motherboardManufacturer: z.string().optional(),
    motherboardProduct: z.string().optional(),
    motherboardVersion: z.string().optional(),
    // SMBIOS system UUID (#8318). Lenient: a malformed value is dropped, never
    // a validation failure; the API normalizes it again before storing.
    systemUuid: z.string().max(128).optional().catch(undefined)
  }).optional()
});

export const agentHeartbeatSchema = z.object({
  metrics: z.object({
    cpuPercent: z.number().min(0).max(100),
    ramPercent: z.number().min(0).max(100),
    ramUsedMb: z.number().min(0),
    diskPercent: z.number().min(0).max(100),
    diskUsedGb: z.number().min(0),
    diskActivityAvailable: z.boolean().optional(),
    diskReadBytes: z.number().int().min(0).optional(),
    diskWriteBytes: z.number().int().min(0).optional(),
    diskReadBps: z.number().int().min(0).optional(),
    diskWriteBps: z.number().int().min(0).optional(),
    diskReadOps: z.number().int().min(0).optional(),
    diskWriteOps: z.number().int().min(0).optional(),
    networkInBytes: z.number().optional(),
    networkOutBytes: z.number().optional(),
    bandwidthInBps: z.number().int().min(0).optional(),
    bandwidthOutBps: z.number().int().min(0).optional(),
    interfaceStats: z.array(z.object({
      name: z.string().min(1),
      inBytesPerSec: z.number().int().min(0),
      outBytesPerSec: z.number().int().min(0),
      inBytes: z.number().int().min(0),
      outBytes: z.number().int().min(0),
      inPackets: z.number().int().min(0),
      outPackets: z.number().int().min(0),
      inErrors: z.number().int().min(0),
      outErrors: z.number().int().min(0),
      speed: z.number().int().min(0).optional()
    })).max(100).optional(),
    processCount: z.number().optional()
  }),
  status: z.enum(['ok', 'warning', 'error']),
  agentVersion: z.string(),
  pendingReboot: z.boolean().optional(),
  lastUser: z.string().optional()
});

export const commandResultSchema = z.object({
  status: z.enum(['completed', 'failed', 'timeout']),
  exitCode: z.number().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  durationMs: z.number()
});

// Active-VPN-client presence (#2139). This is the AGENT-sent wire shape for one
// detected VPN — the API stamps `reportedAt` on ingest, so it is intentionally
// absent here. Mirrors the VpnPresence type in ../types minus reportedAt.
export const vpnProviderSchema = z.enum([
  'wireguard',
  'tailscale',
  'netbird',
  'zerotier',
  'openvpn',
  'cloudflare-warp',
  // Enterprise VPN / SSE clients (#8763). Closed enum: an API older than the
  // agent drops entries with a provider it doesn't know (per-entry salvage in
  // routes/agents/inventory.ts), so ship the API before promoting the agent.
  'zscaler',
  'globalprotect',
  'cisco-secure-client',
  'forticlient',
  'netskope',
  'generic'
]);

export const vpnDetectionSourceSchema = z.enum(['interface', 'service', 'process', 'adapter']);

// An inactive entry (client running, tunnel down) has no interface and no IPs,
// so `interfaceName` may be empty — but only when `active` is false. An active
// VPN without an interface would be a phantom, so the refine rejects it.
export const vpnPresenceIngestSchema = z
  .object({
    provider: vpnProviderSchema,
    active: z.boolean(),
    interfaceName: z.string().max(128),
    ipv4: z.string().max(45).optional(),
    ipv6: z.string().max(45).optional(),
    dnsName: z.string().max(255).optional(),
    detectionSource: vpnDetectionSourceSchema
  })
  .refine((vpn) => !vpn.active || vpn.interfaceName.length > 0, {
    message: 'interfaceName is required for an active VPN',
    path: ['interfaceName']
  });

// ============================================
// Filter Validators
// ============================================

export * from './filters';
export * from './filterBounds';

// ============================================
// Audit Validators
// ============================================

export const auditQuerySchema = paginationSchema.merge(dateRangeSchema).extend({
  actorId: z.string().guid().optional(),
  actorType: z.enum(ACTOR_TYPES).optional(),
  action: z.string().optional(),
  resourceType: z.string().optional(),
  resourceId: z.string().guid().optional(),
  result: z.enum(AUDIT_RESULTS).optional()
});

// ============================================
// Configuration Policy Validators
// ============================================

export const createConfigPolicySchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  status: z.enum(['active', 'inactive', 'archived']).optional(),
  orgId: z.string().guid().optional(),
  // Ownership axis (#1724). 'organization' (default) = the classic org-scoped
  // policy. 'partner' = partner-wide / all-orgs; the server derives the partner
  // from the caller's own partner_id — a client-supplied partner id is NEVER
  // trusted. orgId is ignored when ownerScope is 'partner'.
  ownerScope: z.enum(['organization', 'partner']).optional(),
  // One-level, create-only inheritance (#5080). Validated server-side against
  // the ownership rule (same org, or partner-wide of the org's partner) and by
  // the configuration_policies_parent_guard constraint trigger. Deliberately
  // absent from updateConfigPolicySchema: parent_policy_id is immutable.
  parentPolicyId: z.string().guid().optional(),
});

/**
 * Copy a configuration policy (#12309, #11776), to the same owner or to another
 * organization or the MSP. The server decides the owner's access from this
 * body, never from the client's claim. There is deliberately no `status` and no
 * assignment field: a copy is always created `inactive` and applies nowhere.
 *
 * `parentPolicyId`: omitted keeps the source's parent; `null` copies with no
 * parent; an id names a new parent, checked like a create's.
 */
export const copyConfigPolicySchema = z.object({
  name: z.string().min(1).max(255),
  ownerScope: z.enum(['organization', 'partner']),
  orgId: z.string().guid().optional(),
  parentPolicyId: z.string().guid().nullable().optional(),
  dryRun: z.boolean().optional(),
});
export type CopyConfigPolicyInput = z.infer<typeof copyConfigPolicySchema>;

/**
 * Why a copy leaves a feature behind. A closed set of codes, never free text:
 * the reason is shown to the caller, so it must not name or describe an entity
 * the caller cannot read. "Missing" and "belongs to someone else" share one code.
 * - org_only_feature: the feature cannot be set on an MSP-managed policy.
 * - linked_item_unavailable: it uses an item the new owner cannot link.
 * - settings_not_valid: its stored settings no longer pass today's checks.
 * - protected_values_withheld: an organization copying an MSP-managed policy
 *   does not see the MSP's command text, script parameters, request details
 *   or delivery ids, so a feature that holds any of them is not copied.
 */
export const CONFIG_POLICY_COPY_DROP_REASONS = [
  'org_only_feature',
  'linked_item_unavailable',
  'settings_not_valid',
  'protected_values_withheld',
] as const;
export type ConfigPolicyCopyDropReason = (typeof CONFIG_POLICY_COPY_DROP_REASONS)[number];

/**
 * A feature a copy carries, but not in the state the source had it. A closed
 * set of codes, returned the same way by the dry run and the real run.
 * - consent_required: HP warranty collection is copied switched off, with no
 *   licence acceptance. A copy never records acceptance of HP's licence on
 *   anyone's behalf; someone turns it on in the editor and accepts it there.
 */
export const CONFIG_POLICY_COPY_NOTICE_CODES = ['consent_required'] as const;
export type ConfigPolicyCopyNoticeCode = (typeof CONFIG_POLICY_COPY_NOTICE_CODES)[number];

export const updateConfigPolicySchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().optional(),
  status: z.enum(['active', 'inactive', 'archived']).optional(),
});

/**
 * Private database-to-export material used to reconstruct patch settings.
 * It is never valid in caller-controlled feature settings, regardless of the
 * feature type or nesting depth.
 */
export const CONFIG_POLICY_PATCH_INLINE_MIRROR_KEY = '__breezePatchInlineMirror';

export function containsConfigPolicyReservedKey(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;

  const pending: object[] = [value];
  const visited = new WeakSet<object>();
  let inspectedObjects = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    // JSON request bodies cannot contain cycles or shared object references.
    // Service callers can, so reject those structures instead of risking an
    // incomplete reservation scan. Bound work for the same fail-closed reason.
    if (visited.has(current) || inspectedObjects >= 10_000) return true;
    visited.add(current);
    inspectedObjects += 1;

    try {
      for (const key of Object.keys(current)) {
        if (key === CONFIG_POLICY_PATCH_INLINE_MIRROR_KEY) return true;
        const nested = (current as Record<string, unknown>)[key];
        if (nested !== null && typeof nested === 'object') pending.push(nested);
      }
    } catch {
      return true;
    }
  }
  return false;
}

export const configFeatureInlineSettingsSchema = z
  .record(z.string(), z.unknown())
  .superRefine((settings, ctx) => {
    if (containsConfigPolicyReservedKey(settings)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Reserved configuration feature material is not allowed',
      });
    }
  });

/**
 * `device_lifecycle` inline settings (#2787 item 4): "permanently delete
 * removed devices N days after removal".
 *
 * Pure JSONB (Pattern B) — no normalized table, same posture as pam /
 * vulnerability. `.strict()` so an unknown key is rejected rather than
 * persisted-and-echoed as if it took effect.
 *
 * `purgeRemovedAfterDays` is deliberately THREE-valued:
 *   - absent   → the policy exists but says nothing; nothing is purged.
 *   - null     → explicitly off. Meaningful in its own right: an org-level
 *                link with null OVERRIDES a partner-wide window, which is how
 *                one customer opts out of an MSP-wide retention rule.
 *   - 1..3650  → the retention window in days.
 *
 * The floor is 1, not 0: this setting drives an IRREVERSIBLE delete, so
 * "purge immediately" must not be expressible by a stray zero. The ceiling is
 * ten years, past which the feature is indistinguishable from "off".
 */
export const deviceLifecycleInlineSettingsSchema = z
  .object({
    purgeRemovedAfterDays: z.number().int().min(1).max(3650).nullable().optional(),
  })
  .strict();

export type DeviceLifecycleInlineSettings = z.infer<typeof deviceLifecycleInlineSettingsSchema>;

export const addFeatureLinkSchema = z.object({
  featureType: z.enum(CONFIG_FEATURE_TYPES),
  featurePolicyId: z.string().guid().optional(),
  inlineSettings: configFeatureInlineSettingsSchema.optional(),
}).refine(
  (data) => data.featurePolicyId || data.inlineSettings,
  { message: 'At least one of featurePolicyId or inlineSettings is required' }
);

const patchSourceValueSchema = z.enum([
  'os',
  'third_party',
  'custom',
  'firmware',
  'drivers',
  'microsoft',
  'apple',
  'linux',
]);

/**
 * Patch sources with no backing patch provider yet: they expand to an empty
 * allow-set at approval time (see patchApprovalEvaluator.buildAllowedPatchSources).
 * A selection made up ONLY of these would silently approve zero patches, so it
 * is rejected rather than saved as a no-op. Keep in sync with that expander.
 */
const PROVIDERLESS_PATCH_SOURCES = new Set<string>(['firmware', 'drivers']);

/**
 * Patch sources an app rule may target. 'linux' (#9370) names an apt/dnf
 * package; the agent installs Linux updates one package at a time
 * (`apt-get install --only-upgrade <pkg>`, `dnf update <pkg>`), so a package
 * the approval evaluator drops is never handed to the package manager.
 */
export const APP_RULE_SOURCES = ['third_party', 'custom', 'linux'] as const;

// Lengths below are UTF-16 code units (an astral char counts twice), via the
// shared `utf16Max` check. zod <=4.5 measured `.max()` this way; zod >=4.6
// counts code points. The ring app-rules backfill migration (2026-12-26-230000)
// emulates the UTF-16 rule in SQL, so it is pinned explicitly rather than left
// to the zod version (#9976).
export const policyAppRuleSchema = z.object({
  source: z.enum(APP_RULE_SOURCES),
  packageId: z.string().min(1).check(utf16Max(256, 'Too long: expected <=256 characters')),
  displayName: z.string().check(utf16Max(255, 'Too long: expected <=255 characters')).optional(),
  action: z.enum(['block', 'pin']),
  pinnedVersion: z.string().min(1).check(utf16Max(64, 'Too long: expected <=64 characters')).optional(),
}).superRefine((data, ctx) => {
  if (data.action === 'pin' && !data.pinnedVersion) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pinnedVersion'],
      message: 'Pinned version is required for pin rules.',
    });
  }
});

export type PolicyAppRule = z.infer<typeof policyAppRuleSchema>;

/** Patch sources the app-rule UI presents as one bucket (manual entries hardcode 'third_party'). */
const APP_RULE_THIRD_PARTY_BUCKET: readonly string[] = ['third_party', 'custom'];

/**
 * Package-manager prefixes the agent puts on Linux patch ids: the patch
 * manager reports `apt:<name>` / `yum:<name>` (dnf hosts use the yum
 * provider; 'dnf:' is accepted for hand-typed rules).
 */
const LINUX_PROVIDER_PREFIX = /^(?:apt|yum|dnf):/i;

/** A Linux patch's package name without the agent's `apt:`/`yum:` prefix (#9370). */
export function linuxPackageName(packageId: string): string {
  return packageId.replace(LINUX_PROVIDER_PREFIX, '');
}

/**
 * Canonical app-rule identity: 'third_party' and 'custom' collapse to one
 * 'third_party' bucket, packageId is lowercased. In the 'linux' bucket the
 * package-manager prefix is dropped, so a rule for `docker-ce` matches the
 * `apt:docker-ce` / `yum:docker-ce` id a Linux patch carries (#9370). The
 * single implementation — apps/api patchApprovalEvaluator.appRuleKey and the
 * web rule editor delegate here so the validator's uniqueness check and the
 * evaluator's lookup cannot disagree.
 */
export function canonicalAppRuleKey(source: string, packageId: string): string {
  const bucket = APP_RULE_THIRD_PARTY_BUCKET.includes(source) ? 'third_party' : source;
  const id = packageId.toLowerCase();
  return `${bucket}|${bucket === 'linux' ? linuxPackageName(id) : id}`;
}

/**
 * Update Ring per-app block/pin rules — `patch_policies.app_rules` (#8184).
 * Element type `policyAppRuleSchema` (the retired policy-level `apps` list
 * used the same one), max 200, unique by `canonicalAppRuleKey`.
 */
export const ringAppRulesSchema = z.array(policyAppRuleSchema).max(200).superRefine((rules, ctx) => {
  const seen = new Set<string>();
  rules.forEach((rule, i) => {
    const key = canonicalAppRuleKey(rule.source, rule.packageId);
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'packageId'], message: 'Duplicate application rule.' });
    }
    seen.add(key);
  });
});

export type RingAppRules = z.infer<typeof ringAppRulesSchema>;

/**
 * Typed shape for an Update Ring's `patch_policies.autoApprove` JSONB column.
 *
 * Part of issue #1317 (move patch approval rules from Config Policy to Update
 * Rings). The ring owns the WHAT-installs auto-approval gate: an enabled flag,
 * the severities that auto-approve, and a deferral window (days after a patch's
 * release before it is eligible to auto-approve). Empty `severities` while
 * `enabled` approves no OS patches; `thirdPartyApps` independently opts
 * third-party candidates in (dual consent with the policy's `sources`).
 *
 * The legacy/dormant `autoApprove` JSONB values (`{}`, `true`,
 * `{ enabled: true, severities: [...] }` without `deferralDays`) all still
 * parse downstream in patchApprovalEvaluator's `parseRingAutoApprove`, so this
 * stricter writer schema does not crash on already-stored rings. Note the read
 * path is fail-closed to MATCH this writer: an `enabled` ring with an empty
 * severity set (including the legacy boolean `true`) auto-approves NOTHING, so
 * a row that bypassed this schema (e.g. the manage_update_rings AI tool) can
 * never become more permissive than an explicitly-written one.
 */
export const ringAutoApproveSchema = z.object({
  enabled: z.boolean().default(false),
  severities: z.array(z.enum(['critical', 'important', 'moderate', 'low'])).default([]),
  deferralDays: z.number().int().min(0).max(365).default(0),
  // Third-party (winget/Chocolatey/Homebrew + 'custom') auto-approval. Severity
  // is not the control axis for these (they mostly ingest severity='unknown'),
  // so this is a source-level toggle. Dual consent applies at evaluation: the
  // config policy's `sources` must ALSO include 'third_party'.
  //
  // OPTIONAL (no default) on purpose: an omitted value means "writer predates
  // this field" and the API write path preserves the ring's current setting
  // (mergeRingAutoApproveWrite) instead of resetting it — a `.default(false)`
  // would make an old-shape replay indistinguishable from an explicit opt-out.
  thirdPartyApps: z.boolean().optional(),
  // Hold for third-party candidates, anchored on releaseDate when present,
  // first-seen otherwise (#2218). null = inherit deferralDays. Optional for
  // the same old-shape-preservation reason as thirdPartyApps.
  thirdPartyDeferralDays: z.number().int().min(0).max(365).nullable().optional(),
  // Opt-in to auto-approving patches with no severity rating (severity IS NULL
  // or the 'unknown' sentinel) — issue #3758. Fail-closed default: unrated
  // patches never auto-approve unless this is explicitly true. OPTIONAL (no
  // default) for the same old-shape-preservation reason as thirdPartyApps: an
  // omitted value means "writer predates this field" and is preserved by
  // mergeRingAutoApproveWrite, not reset to false.
  autoApproveUnrated: z.boolean().optional(),
}).superRefine((data, ctx) => {
  if (data.enabled && data.severities.length === 0 && !data.thirdPartyApps) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['severities'],
      message: 'Select at least one severity or enable third-party app auto-approval.',
    });
  }
});

export type RingAutoApprove = z.infer<typeof ringAutoApproveSchema>;

const RING_AUTO_APPROVE_SEVERITIES = new Set(['critical', 'important', 'moderate', 'low']);

/**
 * Resolve an incoming `autoApprove` write against the stored row. The two
 * third-party fields are OPTIONAL in `ringAutoApproveSchema` so a pre-2026-08
 * client replaying the old `{enabled, severities, deferralDays}` shape (a
 * script, a stale tab, an AI-tool partial write) cannot silently reset a
 * ring's third-party opt-in it doesn't know about: absent fields carry over
 * the stored row's effective values (same compat derivation as the API's
 * parseRingAutoApprove — an absent stored `thirdPartyApps` derives from the
 * stored severities); explicit values — including explicit `false` — always
 * win. Pass `storedRaw: undefined` on create to stamp the explicit defaults.
 */
export function mergeRingAutoApproveWrite(
  incoming: RingAutoApprove,
  storedRaw: unknown
): {
  enabled: boolean;
  severities: RingAutoApprove['severities'];
  deferralDays: number;
  thirdPartyApps: boolean;
  thirdPartyDeferralDays: number | null;
  autoApproveUnrated: boolean;
} {
  let storedThirdPartyApps = false;
  let storedThirdPartyDeferralDays: number | null = null;
  let storedAutoApproveUnrated = false;
  if (storedRaw && typeof storedRaw === 'object') {
    const stored = storedRaw as Record<string, unknown>;
    const storedSeverities = Array.isArray(stored.severities)
      ? stored.severities.filter(
          (s): s is string => typeof s === 'string' && RING_AUTO_APPROVE_SEVERITIES.has(s)
        )
      : [];
    storedThirdPartyApps =
      'thirdPartyApps' in stored ? stored.thirdPartyApps === true : storedSeverities.length > 0;
    const rawTp = stored.thirdPartyDeferralDays;
    storedThirdPartyDeferralDays =
      typeof rawTp === 'number' && Number.isInteger(rawTp) && rawTp >= 0 && rawTp <= 365
        ? rawTp
        : null;
    storedAutoApproveUnrated = stored.autoApproveUnrated === true;
  }
  return {
    enabled: incoming.enabled,
    severities: incoming.severities,
    deferralDays: incoming.deferralDays,
    thirdPartyApps: incoming.thirdPartyApps ?? storedThirdPartyApps,
    thirdPartyDeferralDays:
      incoming.thirdPartyDeferralDays !== undefined
        ? incoming.thirdPartyDeferralDays
        : storedThirdPartyDeferralDays,
    autoApproveUnrated: incoming.autoApproveUnrated ?? storedAutoApproveUnrated,
  };
}

// #8030: restart-prompt text limits. Mirrored by the varchar(n) lengths on
// config_policy_patch_settings (lengths only — the content rules below are not
// DB-enforced, which is why the API load and dispatch paths re-validate per
// field) and by the agent's SanitizeRebootPromptText, which drops (never
// truncates) a field that fails and falls back to the built-in text.
export const REBOOT_PROMPT_TITLE_MAX = 100;
export const REBOOT_PROMPT_BODY_MAX = 500;
export const REBOOT_PROMPT_BUTTON_MAX = 40;
/** The one placeholder the agent substitutes, with the time left until restart. */
export const REBOOT_PROMPT_COUNTDOWN_PLACEHOLDER = '{{countdown}}';

/**
 * One optional piece of restart-prompt text. Blank, whitespace-only, null and
 * absent all canonicalize to null — "use the built-in text" — so the stored row,
 * the partner export and the revision hash never disagree about an unset field.
 *
 * Plain text only. The prompt is rendered by MessageBox/toast XML on Windows,
 * AppleScript on macOS and zenity/notify-send on Linux; notify-send has no
 * reliable way to switch markup off, so `<` and `>` are refused outright rather
 * than escaped differently per OS. Control characters are refused too (newline
 * and tab are allowed in the body, which is multi-line). `{{...}}` is refused
 * unless it is exactly {{countdown}}, so a typo reaches the operator as a
 * validation error instead of reaching an end user verbatim.
 */
function restartPromptTextSchema(max: number, multiline: boolean) {
  return z
    .string()
    .nullish()
    .transform((value) => {
      const trimmed = value?.trim() ?? '';
      return trimmed === '' ? null : trimmed;
    })
    .pipe(
      z
        .string()
        .max(max)
        .refine((value) => !/[<>]/.test(value), {
          message: 'Restart-prompt text is plain text: "<" and ">" are not allowed.',
        })
        .refine(
          (value) => ![...value].some((ch) => {
            const code = ch.codePointAt(0)!;
            if (multiline && (ch === '\n' || ch === '\t')) return false;
            return code < 0x20 || code === 0x7f;
          }),
          { message: 'Restart-prompt text must not contain control characters.' },
        )
        .refine(
          (value) => value.replaceAll(REBOOT_PROMPT_COUNTDOWN_PLACEHOLDER, '').match(/\{\{|\}\}/) === null,
          { message: 'The only supported placeholder is {{countdown}}.' },
        )
        .nullable(),
    );
}

/** Per-field validators, for re-checking stored text at dispatch time. */
export const rebootPromptTextSchemas = {
  title: restartPromptTextSchema(REBOOT_PROMPT_TITLE_MAX, false),
  body: restartPromptTextSchema(REBOOT_PROMPT_BODY_MAX, true),
  button: restartPromptTextSchema(REBOOT_PROMPT_BUTTON_MAX, false),
} as const;

// #8188 (#1317 W04): auto-approval and per-app block/pin rules are owned by
// the Update Ring (patch_policies.auto_approve / app_rules). The retired
// policy-level keys (autoApprove, autoApproveSeverities,
// autoApproveDeferralDays, apps) are no longer defined here, so a payload that
// still carries them has them stripped rather than validated or stored.
export const patchInlineSettingsSchema = z.object({
  sources: z.array(patchSourceValueSchema).min(1).default(['os']),
  scheduleFrequency: z.enum(['daily', 'weekly', 'monthly']).default('weekly'),
  scheduleTime: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/).default('02:00'),
  scheduleDayOfWeek: z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']).default('sun'),
  scheduleDayOfMonth: z.number().int().min(1).max(28).default(1),
  // #5128 W3: what a scheduled install does when the device is offline at
  // dispatch. 'queue' (the default) persists the install_patches command with a
  // delivery deadline of min(patch TTL, next occurrence) so it runs on the
  // device's next check-in; 'skip' is the pre-#5128 behaviour of recording the
  // device as skipped and moving on.
  offlineBehavior: z.enum(['skip', 'queue']).default('queue'),
  rebootPolicy: z.enum(['never', 'if_required', 'always', 'maintenance_window']).default('if_required'),
  // #3197: how long the logged-in user is warned before a patch-triggered
  // reboot fires. Replaces the hardcoded 5-minute delay.
  rebootDelayMinutes: z.number().int().min(1).max(1440).default(15),
  // #3207: end-user reboot deferral budget. `rebootAllowDeferral` is the opt-in;
  // there is deliberately no "don't warn the user" switch — #3197 made at least
  // one warning an invariant and a silence toggle would re-create that defect.
  rebootAllowDeferral: z.boolean().default(false),
  rebootMaxDeferrals: z.number().int().min(0).max(10).default(3),
  rebootDeferralMinutes: z.number().int().min(5).max(1440).default(60),
  // #8030: optional replacement text for the end-user restart prompt, so an
  // MSP can warn users in their own language. null keeps the agent's built-in
  // English copy byte-for-byte. Plain text only: see restartPromptTextSchema.
  rebootPromptTitle: rebootPromptTextSchemas.title,
  rebootPromptBody: rebootPromptTextSchemas.body,
  rebootPromptButton: rebootPromptTextSchemas.button,
  // #12321: suspend BitLocker on the system drive just before every restart
  // Breeze sends to a Windows PC with a startup PIN or startup key, for up to
  // two restarts. Off by default. Turning it on is gated like vendor updates
  // (devices.execute + MFA; refused for AI tools).
  rebootSuspendBitLocker: z.boolean().default(false),
  // #1872: enforce Breeze as the sole patch source on Windows endpoints. When
  // true the agent suppresses the native Windows Update automatic-install
  // channel (NoAutoUpdate=1); Breeze's own WUA-driven installs are unaffected.
  exclusiveWindowsUpdate: z.boolean().default(false),
}).superRefine((data, ctx) => {
  if (data.sources.length > 0 && data.sources.every((s) => PROVIDERLESS_PATCH_SOURCES.has(s))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sources'],
      message: 'The selected patch sources (firmware/drivers) have no patch provider yet and would approve nothing. Include at least one of: os, third_party, custom.',
    });
  }

  // #3207: deferral enabled with a zero budget would render a "Postpone"
  // affordance that can never be used — a UI lie, not a policy.
  if (data.rebootAllowDeferral && data.rebootMaxDeferrals === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['rebootMaxDeferrals'],
      message: 'rebootMaxDeferrals must be at least 1 when deferral is enabled.',
    });
  }

  // 10080 minutes (7 days) is the agent's own ceiling on a scheduled reboot
  // (handlers_patch.go rejects delayMinutes outside 1-10080). The API sets the
  // hard deadline to delay + maxDeferrals x deferralMinutes, so the WHOLE sum
  // has to stay inside that horizon: bounding only the deferral product would
  // let a 1440-minute warning delay push the real deadline a day past it, and
  // this comment would then be promising something the check did not deliver.
  // With deferral off there is no deferral horizon at all and
  // rebootDelayMinutes is bounded by its own 1-1440 range instead.
  if (
    data.rebootAllowDeferral
    && data.rebootDelayMinutes + data.rebootMaxDeferrals * data.rebootDeferralMinutes > 10080
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['rebootDeferralMinutes'],
      message: 'rebootDelayMinutes + rebootMaxDeferrals x rebootDeferralMinutes must not exceed 10080 minutes (7 days).',
    });
  }
});

export * from './hardwareHealth';
export * from './timeSync';
export * from './workloads';

export const eventLogInlineSettingsSchema = z.object({
  applicationProviders: applicationProvidersSchema,
  retentionDays: z.number().int().min(7).max(365).default(30),
  maxEventsPerCycle: z.number().int().min(10).max(500).default(100),
  collectCategories: z.array(z.enum(['security', 'hardware', 'application', 'system'])).min(1).default(['security', 'hardware', 'application', 'system']),
  minimumLevel: z.enum(['info', 'warning', 'error', 'critical']).default('info'),
  // 15m default (was 5m) — each collection pass fans out subprocess work on
  // the agent; on macOS a `log show` pass costs seconds of CPU even when it
  // returns nothing (issue #2390). Still configurable 1-60.
  collectionIntervalMinutes: z.number().int().min(1).max(60).default(15),
  rateLimitPerHour: z.number().int().min(100).max(100000).default(12000),
});

export const sensitiveDataInlineSettingsSchema = z.object({
  detectionClasses: z.array(z.enum(['credential', 'pci', 'phi', 'pii', 'financial'])).min(1).default(['credential']),
  includePaths: z.array(z.string().min(1).max(2048)).max(256).default([]),
  excludePaths: z.array(z.string().min(1).max(2048)).max(256).default([]),
  fileTypes: z.array(z.string().min(1).max(32)).max(128).default([]),
  maxFileSizeBytes: z.number().int().min(1024).max(1073741824).default(104857600),
  workers: z.number().int().min(1).max(32).default(4),
  timeoutSeconds: z.number().int().min(5).max(1800).default(300),
  suppressPatternIds: z.array(z.string().min(1).max(80)).max(200).default([]),
  scheduleType: z.enum(['manual', 'interval', 'cron']).default('manual'),
  intervalMinutes: z.number().int().min(5).max(10080).optional(),
  cron: z.string().max(120).optional(),
  timezone: z.string().max(64).default('UTC'),
});

export const onedriveLibraryMappingSchema = z.object({
  libraryId: z.string().min(1).max(1024),
  displayName: z.string().min(1).max(255),
  siteUrl: z.string().max(1024).nullable().optional(),
  siteId: z.string().max(512).nullable().optional(),
  webId: z.string().max(128).nullable().optional(),
  listId: z.string().max(128).nullable().optional(),
  targetingMode: z.enum(['everyone', 'graph_group', 'local_ad_group']).default('everyone'),
  groupId: z.string().max(128).nullable().optional(),
  groupName: z.string().max(255).nullable().optional(),
  hiveScope: z.enum(['hkcu', 'hklm']).default('hkcu'),
  enabled: z.boolean().default(true),
}).superRefine((lib, ctx) => {
  if (lib.targetingMode === 'graph_group' && !lib.groupId && !lib.groupName) {
    ctx.addIssue({ code: 'custom', message: 'graph_group targeting requires groupId or groupName', path: ['groupId'] });
  }
  if (lib.targetingMode === 'local_ad_group' && !lib.groupName) {
    ctx.addIssue({ code: 'custom', message: 'local_ad_group targeting requires groupName (agent resolves by name)', path: ['groupName'] });
  }
});

export const onedriveHelperInlineSettingsSchema = z.object({
  silentAccountConfig: z.boolean().default(true),
  filesOnDemand: z.boolean().default(true),
  kfmSilentOptIn: z.boolean().default(false),
  kfmFolders: z.array(z.enum(['Desktop', 'Documents', 'Pictures'])).default(['Desktop', 'Documents', 'Pictures']),
  kfmBlockOptOut: z.boolean().default(false),
  tenantAssociationId: z.string().max(64).nullable().optional(),
  restartOnChange: z.boolean().default(true),
  libraries: z.array(onedriveLibraryMappingSchema).max(100).default([]),
});

export const alertRuleItemSchema = z.object({
  name: z.string().min(1).max(200),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).default('medium'),
  conditions: z.array(alertRuleConditionSchema).min(1).max(10),
  cooldownMinutes: z.number().int().min(1).max(1440).default(5),
  autoResolve: z.boolean().default(false),
  autoResolveConditions: z.array(alertRuleConditionSchema).nullable().optional(),
  titleTemplate: z.string().max(500).optional(),
  messageTemplate: z.string().max(2000).optional(),
  sortOrder: z.number().int().min(0).optional(),
  // #5289 delivery parity: a config-policy alert rule could never say WHERE it
  // notifies or WHICH escalation policy it uses, so those alerts silently fell
  // back to org defaults while the standalone alert-rule path honoured both.
  escalationPolicyId: z.string().uuid().nullable().optional(),
  // `.nullable()` matches its siblings above and, critically, the READ path:
  // assembleInlineSettings returns the raw column, which is NULL whenever the
  // rule never set channels (config_policy_alert_rules.notification_channel_ids
  // is nullable, decomposeInlineSettings writes `?? null`). Without it, reading
  // a link and saving it straight back — the retire path, and every editor
  // round trip — threw `expected array, received null` (#5653).
  notificationChannelIds: z.array(z.string().uuid()).max(20).nullable().optional(),
  rationale: z.string().trim().max(2000).nullable().optional(),
});

export const updateFeatureLinkSchema = z.object({
  featurePolicyId: z.string().guid().nullable().optional(),
  inlineSettings: configFeatureInlineSettingsSchema.nullable().optional(),
});

export const assignPolicySchema = z.object({
  level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
  // Optional: for the 'partner' level the server derives the target from the
  // caller's / policy's own partner_id (#1724) and ignores any client value.
  // Required (enforced server-side) for all other levels.
  targetId: z.string().guid().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  roleFilter: z.array(z.enum(DEVICE_ROLES)).optional(),
  osFilter: z.array(z.enum(['windows', 'macos', 'linux'])).optional(),
});

/**
 * The staged Apply (#12466, plan W02b G3): one diff-shaped request that adds,
 * edits and removes assignments of one policy. Each list is capped at 200.
 * `update` changes only priority and filters; level, target and policy never
 * change. Per-field checks stay on the fields (zod 4.6 skips a superRefine once
 * a field fails); the superRefine holds only the cross-entry rules: an id
 * appears at most once across `update` and `remove`.
 */
export const applyAssignmentsSchema = z.object({
  add: z.array(assignPolicySchema).max(200).default([]),
  update: z.array(z.object({
    id: z.string().guid(),
    priority: z.number().int().min(0).max(1000).optional(),
    roleFilter: z.array(z.enum(DEVICE_ROLES)).nullable().optional(),
    osFilter: z.array(z.enum(['windows', 'macos', 'linux'])).nullable().optional(),
  })).max(200).default([]),
  remove: z.array(z.string().guid()).max(200).default([]),
  dryRun: z.boolean().optional(),
}).superRefine((data, ctx) => {
  const updateIds = new Set<string>();
  data.update.forEach((entry, index) => {
    if (updateIds.has(entry.id)) {
      ctx.addIssue({ code: 'custom', path: ['update', index, 'id'], message: 'An assignment appears more than once in update' });
    }
    updateIds.add(entry.id);
  });
  const removeIds = new Set<string>();
  data.remove.forEach((id, index) => {
    if (updateIds.has(id)) {
      ctx.addIssue({ code: 'custom', path: ['remove', index], message: 'An assignment cannot be both updated and removed' });
    } else if (removeIds.has(id)) {
      ctx.addIssue({ code: 'custom', path: ['remove', index], message: 'An assignment appears more than once in remove' });
    }
    removeIds.add(id);
  });
});
export type ApplyAssignmentsInput = z.infer<typeof applyAssignmentsSchema>;

export const diffSchema = z.object({
  add: z.array(z.object({
    configPolicyId: z.string().guid(),
    level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
    targetId: z.string().guid(),
    priority: z.number().int().min(0).optional(),
  })).optional(),
  remove: z.array(z.string().guid()).optional(),
});

export const listConfigPoliciesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['active', 'inactive', 'archived']).optional(),
  search: z.string().optional(),
  orgId: z.string().guid().optional(),
  // #12462 W03a: policies that apply to this organization (any status), plus
  // inactive and archived policies that apply nowhere. `orgId` keeps its meaning.
  appliesToOrgId: z.string().guid().optional(),
  // Policies with no assignments and no child policies.
  notApplied: z.enum(['true']).optional(),
});

export const targetQuerySchema = z.object({
  level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
  targetId: z.string().guid(),
});

export const configPolicyIdParamSchema = z.object({ id: z.string().guid() });
export const configPolicyLinkIdParamSchema = z.object({ id: z.string().guid(), linkId: z.string().guid() });
export const configPolicyAssignmentIdParamSchema = z.object({ id: z.string().guid(), aid: z.string().guid() });
export const configPolicyDeviceIdParamSchema = z.object({ deviceId: z.string().guid() });

// ============================================
// AI Validators
// ============================================

export * from './ai';
export * from './aiAgents';
export * from './aiAgentGraduation';
export * from './aiAgentSchedules';
export * from './aiOperator';
export * from './aiOperatorIdentity';
export * from './aiOperatorOnboarding';
export * from './orgNarrative';
export * from './fleetDesign';
export * from './fleetDesignApply';
export * from './aiPatchPlan';
export * from './remediationResearch';
export * from './ticketTriage';
export * from './ticketWork';
export * from './aiAgentImpact';
export * from './aiAgentImpactMeasured';

// ============================================
// Tenant Variable Validators (#3409)
// ============================================

export * from './tenantVariables';
export * from './variableTokens';
export * from './scriptParameters';
export * from './scriptParameterDefinitions';

// ============================================
// Ticket Validators
// ============================================

export * from './tickets';
export * from './alertExternalRefs';
export * from './ticketForms';
export * from './serviceCatalog';
export * from './queryParams';
export * from './timeEntries';
export * from './portal';
// Portal registration W3 (#11380): access policy patch/view + access-request decide body.
export * from './portalAccessPolicy';
export * from './ticketConfig';
export * from './retiredLabourPricing';
export * from './retiredAiModelFields';
export * from './partnerTicketingSettings';
export * from './aiReplyDisclosure';
export * from './ticketApproval';
export * from './siteLocation';
export * from './auditRetention';
export * from './ticketPushPreferences';
export * from './clientAiDlp';
export * from './boundedRegex';
export * from './quickSupport';

// ============================================
// Backup Target Validators
// ============================================

export {
  backupExcludePatternsSchema,
  fileTargetsSchema,
  hypervTargetsSchema,
  HYPERV_BACKUP_METHODS,
  type HypervBackupMethod,
  hypervStagingDirSchema,
  isValidHypervStagingDir,
  HYPERV_STAGING_DIR_MAX_LENGTH,
  mssqlTargetsSchema,
  systemImageTargetsSchema,
  backupModeSchema,
  backupScheduleSchema,
  backupRetentionSchema,
  backupRetentionUpdateSchema,
  backupInlineSettingsSchema,
  backupProfileLinkedInlineSettingsSchema,
  backupProfileSelectionsSchema,
  enabledBackupSelections,
  createBackupProfileSchema,
  updateBackupProfileSchema,
  type BackupMode,
  type BackupSchedule,
  type BackupRetention,
  type BackupInlineSettings,
  type BackupProfileSelections,
  type CreateBackupProfileInput,
  type UpdateBackupProfileInput,
} from './backupTargets';
export {
  HYPERV_BACKUP_KINDS,
  HYPERV_CHECKPOINT_SCHEMA_VERSION,
  HYPERV_CHECKPOINT_FILE_ROLES,
  isHypervBackupKind,
  hypervCheckpointManifestSchema,
  hypervCheckpointDiskSchema,
  hypervCheckpointAttachmentSchema,
  hypervCheckpointFileSchema,
  hypervCheckpointGraphErrors,
  hypervDiskFileNameProblem,
  type HypervBackupKind,
  type HypervCheckpointFileRole,
  type HypervCheckpointManifest,
  type HypervCheckpointDisk,
  type HypervCheckpointAttachment,
  type HypervCheckpointFile,
} from './hypervCheckpointManifest';
export * from './backupDestinationPrefix';
export {
  deliverableCadenceSchema,
  deliverableCompletionModeSchema,
  createDeliverableSchema,
  updateDeliverableSchema,
  listDeliverablesQuerySchema,
  reportRunEvidenceRefSchema,
  documentEvidenceRefSchema,
  contractDocumentEvidenceRefSchema,
  evidenceRefSchema,
  addEvidenceSchema,
  deliverOccurrenceSchema,
  waiveOccurrenceSchema,
  rescheduleOccurrenceSchema,
  bulkRescheduleOccurrencesSchema,
  listOccurrencesQuerySchema,
  moveDeliverablesSchema,
  type MoveDeliverablesInput,
  type CreateDeliverableInput,
  type UpdateDeliverableInput,
  type DeliverOccurrenceInput,
  type WaiveOccurrenceInput,
  type RescheduleOccurrenceInput,
  type BulkRescheduleOccurrencesInput,
  type ListOccurrencesQuery,
  type AddEvidenceInput,
  type EvidenceRef,
} from './serviceDeliverables';
export {
  CHECKLIST_ITEM_SOURCES,
  checklistItemSourceSchema,
  checklistItemCreateSchema,
  checklistItemPatchSchema,
  checklistReorderSchema,
  type ChecklistItemSource,
  type ChecklistItemCreateInput,
  type ChecklistItemPatchInput,
  type ChecklistReorderInput,
  checklistTemplateOwnerScopeSchema,
  createChecklistTemplateSchema,
  updateChecklistTemplateSchema,
  createChecklistTemplateItemSchema,
  updateChecklistTemplateItemSchema,
  checklistTemplateItemReorderSchema,
  listChecklistTemplatesQuerySchema,
  applyChecklistTemplateSchema,
  saveChecklistAsTemplateSchema,
  duplicateChecklistTemplateSchema,
  type SaveChecklistAsTemplateInput,
  type DuplicateChecklistTemplateInput,
  type ChecklistTemplateOwnerScope,
  type CreateChecklistTemplateInput,
  type UpdateChecklistTemplateInput,
  type CreateChecklistTemplateItemInput,
  type UpdateChecklistTemplateItemInput,
  type ChecklistTemplateItemReorderInput,
  type ListChecklistTemplatesQuery,
  type ApplyChecklistTemplateInput,
} from './ticketChecklists';
export {
  templateOwnerScopeSchema,
  createTemplateItemSchema,
  updateTemplateItemSchema,
  createTemplateSetSchema,
  updateTemplateSetSchema,
  listTemplateSetsQuerySchema,
  applyTemplateSetSchema,
  MANAGED_EVIDENCE_REPORT_TYPES,
  defaultPortalVisibleForCadence,
  type ManagedEvidenceReportType,
  type CreateTemplateItemInput,
  type UpdateTemplateItemInput,
  type CreateTemplateSetInput,
  type UpdateTemplateSetInput,
  type ApplyTemplateSetInput,
  type TemplateOwnerScope,
} from './deliverableTemplates';
export {
  keyDateKindSchema,
  createKeyDateSchema,
  updateKeyDateSchema,
  type CreateKeyDateInput,
  type UpdateKeyDateInput,
} from './orgKeyDates';
export {
  orgDocumentCategorySchema,
  uploadDocumentMetaSchema,
  replaceDocumentMetaSchema,
  updateDocumentSchema,
  listDocumentsQuerySchema,
  type OrgDocumentCategory,
  type UploadDocumentMeta,
  type ReplaceDocumentMeta,
  type UpdateDocumentInput,
  type ListDocumentsQuery,
} from './orgDocuments';

// #5289 — monitor definitions. monitors.ts imports automationActionSchema from
// the ./automationActions leaf (never from this barrel), so this re-export
// carries no initialisation-order hazard.
export * from './monitors';

// Alert lifecycle defaults (partner → org → monitor; spec 2026-10-29-alert-rearm-lifecycle §6).
export * from './alertLifecycle';

// Tool sources (BYO MCP/OpenAPI, spec 2026-09-07)
export * from './toolSources';

// Intelligent network topology canonical wire contracts (#5996)
export * from './topology';

export * from './topologyCollection';

// Learned networks heartbeat attachment report (#12369 B1)
export * from './networkAttachments';

export * from './topologyConfiguration';

export * from './topologyPresence';

export * from './topologyDiagnostics';

export { canonicalizeTopologyContext, canonicalizeTopologySection } from './topologyCollectionCanonical';

// Physical topology collection contracts (M2 #5998)
export * from './topologyPhysical';
export * from './topologyPhysicalNormalized';
export * from './topologyUnifiNormalized';
export * from './topologyUnifiV2';
export * from './topologyUnifiV2Normalized';
export { canonicalizeUnifiResourceV2 } from './topologyUnifiV2Canonical';
export { canonicalizeAdjacencyReport, canonicalizeAdjacencyScope, canonicalizeUnifiResource } from './topologyPhysicalCanonical';
export type { AdjacencyDigestIdentity, UnifiDigestIdentity } from './topologyPhysicalCanonical';

// Interface measurement telemetry contracts (M3 #5999)
export * from './topologyTelemetry';
// Incident impact and change history contracts (M3 #5999 Task 10)
export * from './topologyInvestigation';
// Topology AI investigation contracts (M4 #6000)
export * from './topologyAi';
export * from './topologyMonitoring';

export * from './billingProfiles';

/**
 * `maintenance` inline settings (issue #6312).
 *
 * The maintenance link is the canonical suppression source — `isInMaintenanceWindow`
 * feeds every alert/patch/script/reboot consumer — and its evaluator
 * (`featureConfigResolver.maintenanceOccurrenceStart`) DEGRADES rather than
 * rejects: an unknown recurrence returns `null` (window never opens), an
 * invalid timezone falls back to UTC with a console.warn, an unparseable
 * `windowStart` anchors to midnight, and a non-positive `durationHours` makes
 * `windowEnd <= windowStart` so the window is never active. Each of those
 * leaves the operator with a 2xx and a policy that looks configured but
 * suppresses nothing, visible only in server logs at evaluation time. This
 * schema is the write-time gate that turns all four into a 400.
 *
 * Every field is optional with the default the pre-#6312 `typeof` coercion in
 * `decomposeInlineSettings` applied, so a partial payload keeps behaving as it
 * did; what changes is that a WRONG-TYPED or out-of-range value is now
 * rejected instead of silently replaced by that default.
 *
 * `.strict()` so an unknown key is rejected rather than persisted-and-echoed
 * from the JSONB mirror as if it took effect (same posture as
 * device_lifecycle / remote_access).
 */

/** Bare time of day, e.g. "1:50", "01:50" or "01:50:00". */
export const MAINTENANCE_TIME_OF_DAY_PATTERN = /^(\d{1,2}):(\d{2})(?::\d{2})?$/;
/** Time component of a naive (zoneless) ISO-8601-ish datetime, e.g. "2026-03-15T02:00". */
export const MAINTENANCE_DATETIME_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T ](\d{1,2}):(\d{2})/;
/** Date-only form accepted for a `once` window, e.g. "2026-03-15". */
export const MAINTENANCE_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/**
 * A trailing `Z` or `±HH:MM` offset. Such a value names an *instant*, so its
 * digits are not wall-clock time in the window's timezone. Legal for `once`
 * (the evaluator renders it into the zone); rejected for a recurring cadence,
 * where `parseRecurringWindowAnchor` treats it as unparseable.
 *
 * These four patterns are the single source of truth: `featureConfigResolver`
 * imports them rather than keeping its own copies, so the write gate and the
 * evaluator can never drift apart about what a stored value means.
 */
export const MAINTENANCE_EXPLICIT_UTC_OFFSET_PATTERN = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export const MAINTENANCE_RECURRENCES = ['once', 'daily', 'weekly', 'monthly'] as const;

/**
 * #9574: the weekday a `weekly` window opens on, in the window's timezone.
 * Same vocabulary as `patchInlineSettingsSchema.scheduleDayOfWeek`. Index
 * order matches `Date#getUTCDay()` (0 = Sunday), which the evaluator relies on.
 */
export const MAINTENANCE_DAYS_OF_WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type MaintenanceDayOfWeek = (typeof MAINTENANCE_DAYS_OF_WEEK)[number];
/**
 * #9574: the day a `monthly` window opens on. 1–31; in a month with fewer
 * days the window opens on that month's last day, so 31 means "the last day
 * of every month" and no month is skipped.
 */
export const MAINTENANCE_DAY_OF_MONTH_MAX = 31;

/** True when `value` is a time-of-day a recurring window can be anchored to. */
function isRecurringWindowAnchor(value: string): boolean {
  if (MAINTENANCE_EXPLICIT_UTC_OFFSET_PATTERN.test(value)) return false;
  const match =
    MAINTENANCE_TIME_OF_DAY_PATTERN.exec(value) ?? MAINTENANCE_DATETIME_TIME_PATTERN.exec(value);
  if (!match) return false;
  return Number(match[1]) <= 23 && Number(match[2]) <= 59;
}

/** True when `value` is a start a `once` window can actually be anchored to. */
function isOnceWindowStart(value: string): boolean {
  if (MAINTENANCE_EXPLICIT_UTC_OFFSET_PATTERN.test(value)) {
    return !Number.isNaN(new Date(value).getTime());
  }
  if (MAINTENANCE_DATE_ONLY_PATTERN.test(value)) {
    return !Number.isNaN(new Date(`${value}T00:00:00Z`).getTime());
  }
  if (!MAINTENANCE_DATETIME_TIME_PATTERN.test(value)) return false;
  return !Number.isNaN(new Date(`${value.replace(' ', 'T')}Z`).getTime());
}

export const maintenanceInlineSettingsSchema = z
  .object({
    recurrence: z.enum(MAINTENANCE_RECURRENCES).default('weekly'),
    // Nullable AND empty-string-able: every pre-#4224 recurring row stored NULL
    // and the web form posts "" for "no explicit anchor". Both normalize to
    // null, which the evaluator reads as midnight.
    // 30 = the config_policy_maintenance_settings.window_start varchar width;
    // a longer value would otherwise reach Postgres and raise 22001 as a 500.
    windowStart: z.string().max(30).nullish(),
    // #9574: read only by `weekly` / `monthly` respectively, but stored for
    // every recurrence so switching cadence back keeps the admin's choice. The
    // defaults are the days the evaluator pinned before these fields existed.
    dayOfWeek: z.enum(MAINTENANCE_DAYS_OF_WEEK).default('sun'),
    dayOfMonth: z.number().int().min(1).max(MAINTENANCE_DAY_OF_MONTH_MAX).default(1),
    // 72h ceiling matches the documented AI-tool contract; the floor is 1
    // because a zero/negative duration yields a window that never opens.
    durationHours: z.number().int().min(1).max(72).default(2),
    timezone: z
      .string()
      .min(1)
      .refine(isValidIanaTimezone, { message: 'Must be a valid IANA timezone (e.g. America/New_York)' })
      // The refine above has already rejected anything canonicalizeTimezone
      // would return null for, so the `??` is defensive-only and never a
      // silent fallback on bad input — a non-IANA zone is a 400, not a UTC.
      .transform((tz) => canonicalizeTimezone(tz) ?? UTC_TIMEZONE)
      .default(UTC_TIMEZONE),
    suppressAlerts: z.boolean().default(true),
    suppressPatching: z.boolean().default(false),
    suppressAutomations: z.boolean().default(false),
    suppressScripts: z.boolean().default(false),
    rebootIfPending: z.boolean().default(false),
    // 1440 = one day of lead time; beyond that the notice precedes the previous
    // occurrence of a daily window.
    notifyBeforeMinutes: z.number().int().min(0).max(1440).default(15),
    notifyOnStart: z.boolean().default(true),
    notifyOnEnd: z.boolean().default(true),
  })
  .strict()
  .transform((settings) => ({
    ...settings,
    windowStart: (settings.windowStart ?? '').trim() === '' ? null : settings.windowStart!.trim(),
  }))
  .superRefine((settings, ctx) => {
    if (settings.recurrence === 'once') {
      if (settings.windowStart === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['windowStart'],
          message: "A 'once' maintenance window requires a windowStart; without one the window never opens",
        });
        return;
      }
      if (!isOnceWindowStart(settings.windowStart)) {
        ctx.addIssue({
          code: 'custom',
          path: ['windowStart'],
          message: "windowStart for a 'once' window must be a datetime, e.g. 2026-03-15T02:00",
        });
      }
      return;
    }
    if (settings.windowStart !== null && !isRecurringWindowAnchor(settings.windowStart)) {
      ctx.addIssue({
        code: 'custom',
        path: ['windowStart'],
        message:
          "windowStart for a recurring window must be an HH:MM local time of day (no 'Z' or UTC offset)",
      });
    }
  });

export type MaintenanceInlineSettings = z.infer<typeof maintenanceInlineSettingsSchema>;
export * from './callerVerification';
export * from './endpointMessage';
export * from './endpointChat';

// Business reports (#3198 W02)
export * from './businessReports';

// Partner company-identity tolerant reader (#6228 W05)
export * from './companyIdentity';

// AI model registry W01 (#7599): option / support / rate schemas.
export * from './aiModelOptions';
export * from './aiModelChoice';
export * from './aiModelRegistryApi';
export * from './autopay';
export * from './flows';
export * from './businessCalendars';
export * from './ticketRouting';
export * from './trustCenter';
export * from './trustCenterDeclarations';
export * from './trustCenterAccess';
export * from './trustCenterContent';
export * from './trustCenterTemplate';
export * from './trustCenterEmbed';
export * from './launchPurchaseSelection';
export * from './signupIntent';
export * from './wispConcerns';
export * from './wispCheckIns';
export * from './wispNudgePreferences';
export * from './wispSpecialists';
export * from './wispStandingInstruction';
export * from './wisp';
export * from './flowRuns';
export * from './flowBudgets';
export * from './flowWebhooks';
export * from './flowConversions';
export * from './flowDrafts';
export * from './networkIsolation';
export * from './oemUpdates';
export * from './oemObserve';
export * from './hpWarrantyObserve';
export * from './unitLength';
export * from './migrationWindows';
export * from './deviceList';
export * from './networkAssetList';

// Third-party patch outcomes (#14129)
export * from './patchOutcome';

// Software removal from the Software inventory page.
export * from './softwareRemoval';

// Software policy rule schema (#7947, #8959)
export * from './softwarePolicyRules';
export * from './softwareInventoryBulk';

// Command reconcile on agent reconnect (#14621)
export * from './commandReconcile';

// Open threats of every source in one list (#15677)
export * from './securityFindings';
