import { z } from 'zod';
import { automationActionSchema } from './automationActions';
import { TIME_SYNC_FINDING_CODES } from '../constants/timeSync';
import type { RearmMode } from '../utils/alertLifecycle';
import {
  alertCooldownMinutesSchema,
  isValidRearmPair,
  REARM_PAIR_MESSAGE,
  rearmFieldsShape,
} from './alertLifecycle';

/**
 * Monitor definitions (#5287 W02).
 *
 * A monitor is ONE object carrying a condition, a severity, responses and
 * delivery — the thing a technician actually authors. The API compiles each
 * definition into the alert template / alert rule / automation rows the
 * existing sweep, dispatcher and automation worker already execute, so nothing
 * downstream learns a new shape.
 *
 * Every kind here maps onto a handler that already exists in
 * `apps/api/src/services/alertConditions`; the per-kind condition schemas below
 * are the AUTHORING shape (what the editor collects), not the evaluation shape.
 * The API's kind registry translates one into the other.
 */
export const MONITOR_KINDS = [
  'cpu', 'memory', 'disk', 'offline', 'event_log', 'patch_compliance',
  'service', 'process', 'process_resource', 'cert_expiry',
  'bandwidth', 'disk_io', 'network_errors',
  'antivirus', 'software_presence', 'backup_continuity', 'script', 'network_check',
  // W05c1 (alerting consolidation, spec C8): "all/any of the following". Children
  // are restricted to SERVER_EVALUATED_MONITOR_KINDS — agent-delivered and
  // worker-provisioned kinds are selected by ROOT kind when agent config, script
  // probes and network rows are built (helpers.ts, monitorScriptWorker.ts,
  // monitorCompiler.ts), so a composite child of those kinds would never
  // receive evidence.
  'composite',
  // W03 (hardware & RAID monitoring): root-only, evaluates fresh component
  // evidence supplied by the hardware health leaf handler. Not a legal
  // composite child — see `compositeChildSchema` below.
  'hardware_health',
  // W02 (time sync): root-only, evaluates accepted time-sync snapshot findings.
  'time_sync',
  // W06 (workload inventory, #8195): root-only, server-evaluated from the
  // upstream_* columns the image-currency pass writes on device_workloads.
  'container_image_currency',
  // Disk space over time (#13090): root-only, server-evaluated from the stored
  // nightly volume forecast on device_volumes.
  'disk_runway',
] as const;
export type MonitorKind = (typeof MONITOR_KINDS)[number];
export const monitorKindSchema = z.enum(MONITOR_KINDS);

/** Kinds whose evidence the server sweep reads itself — the only legal composite children. */
export const SERVER_EVALUATED_MONITOR_KINDS = [
  'cpu', 'memory', 'disk', 'offline', 'event_log', 'patch_compliance', 'cert_expiry',
  'bandwidth', 'disk_io', 'network_errors', 'antivirus', 'software_presence', 'backup_continuity',
] as const satisfies readonly MonitorKind[];
export type ServerEvaluatedMonitorKind = (typeof SERVER_EVALUATED_MONITOR_KINDS)[number];

const operatorSchema = z.enum(['gt', 'gte', 'lt', 'lte', 'eq', 'neq']);
const durationMinutesSchema = z.number().int().min(1).max(1440).optional();

/** Percentage thresholds (cpu / memory / disk share one shape). */
const percentThresholdCondition = z
  .object({
    operator: operatorSchema,
    value: z.number().min(0).max(100),
    durationMinutes: durationMinutesSchema,
  })
  .strict();

export type NetworkCheckType = 'icmp_ping' | 'tcp_port' | 'http_check' | 'dns_check';
/** Per-type authoring options retained in compiled network configuration. */
export const NETWORK_CHECK_OPTION_KEYS: Record<NetworkCheckType, readonly string[]> = {
  icmp_ping: ['count', 'packetSize'],
  tcp_port: ['port', 'expectBanner'],
  http_check: ['expectStatus', 'method', 'expectedBody', 'headers', 'followRedirects', 'verifySsl'],
  dns_check: ['recordType', 'expectedValue', 'nameserver'],
};
const NETWORK_CHECK_ALL_OPTION_KEYS = [...new Set(Object.values(NETWORK_CHECK_OPTION_KEYS).flat())];

const leafConditionSchemas = {
  cpu: percentThresholdCondition,
  memory: percentThresholdCondition,
  disk: percentThresholdCondition,
  offline: z
    .object({ durationMinutes: z.number().int().min(1).max(10080).default(5) })
    .strict(),
  event_log: z
    .object({
      category: z.enum(['security', 'hardware', 'application', 'system']),
      // 'info' (#8174): Information-level Application events are collected only
      // from the provider allowlist in ./eventLogProviders.ts; saves warn otherwise.
      level: z.enum(['info', 'warning', 'error', 'critical']),
      sourcePattern: z.string().max(200).optional(),
      messagePattern: z.string().max(500).optional(),
      // Windows event IDs (#14799). Empty or absent = no ID filter.
      eventIds: z.array(z.number().int().min(0).max(65535)).max(50).optional(),
      countThreshold: z.number().int().min(1).default(1),
      windowMinutes: z.number().int().min(1).max(1440).default(60),
    })
    .strict(),
  patch_compliance: z
    .object({ operator: operatorSchema, value: z.number().min(0).max(100) })
    .strict(),
  service: z
    .object({
      serviceName: z.string().min(1).max(255),
      consecutiveFailures: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  process: z
    .object({
      processName: z.string().min(1).max(255),
      consecutiveFailures: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  process_resource: z
    .object({
      resource: z.enum(['cpu', 'memory']),
      processName: z.string().min(1).max(255),
      operator: operatorSchema,
      value: z.number().min(0),
      durationMinutes: durationMinutesSchema,
    })
    .strict(),
  cert_expiry: z.object({ withinDays: z.number().int().min(1).max(365) }).strict(),
  bandwidth: z
    .object({
      direction: z.enum(['in', 'out', 'total']),
      operator: operatorSchema,
      value: z.number().min(0),
      durationMinutes: durationMinutesSchema,
    })
    .strict(),
  disk_io: z
    .object({
      direction: z.enum(['read', 'write', 'total']),
      operator: operatorSchema,
      value: z.number().min(0),
      durationMinutes: durationMinutesSchema,
    })
    .strict(),
  network_errors: z
    .object({
      interfaceName: z.string().max(100).optional(),
      errorType: z.enum(['in', 'out', 'total']),
      operator: operatorSchema,
      value: z.number().min(0),
      windowMinutes: z.number().int().min(1).max(1440).optional(),
    })
    .strict(),
  antivirus: z
    .object({
      check: z.enum(['not_protected', 'definitions_stale', 'realtime_disabled', 'threats_present']),
      staleAfterDays: z.number().int().min(1).max(365).optional(), // 'definitions_stale' only
      minThreatCount: z.number().int().min(1).max(1000).optional(), // 'threats_present' only
      durationMinutes: z.number().int().min(1).max(1440).optional(), // 'not_protected' and 'realtime_disabled' only
    })
    .strict()
    .refine((v) => v.check !== 'definitions_stale' || v.staleAfterDays != null, {
      message: 'staleAfterDays required for definitions_stale',
      path: ['staleAfterDays'],
    }),
  software_presence: z
    .object({
      name: z.string().min(1).max(500),
      vendor: z.string().max(200).optional(),
      presence: z.enum(['installed', 'not_installed', 'version_below']),
      version: z.string().max(100).optional(), // 'version_below' only
    })
    .strict()
    .refine((v) => v.presence !== 'version_below' || !!v.version, {
      message: 'version required for version_below',
      path: ['version'],
    }),
  backup_continuity: z
    .object({
      // completed_with_errors (#5396): newest terminal run had file failures
      // under the partial threshold. Takes no extra fields.
      check: z.enum(['no_successful_backup', 'consecutive_failures', 'completed_with_errors']),
      maxAgeHours: z.number().int().min(1).max(8760).optional(), // 'no_successful_backup' only
      failureCount: z.number().int().min(1).max(50).optional(), // 'consecutive_failures' only
    })
    .strict()
    .refine((v) => v.check !== 'no_successful_backup' || v.maxAgeHours != null, {
      message: 'maxAgeHours required for no_successful_backup',
      path: ['maxAgeHours'],
    })
    .refine((v) => v.check !== 'consecutive_failures' || v.failureCount != null, {
      message: 'failureCount required for consecutive_failures',
      path: ['failureCount'],
    }),
  script: z
    .object({
      scriptId: z.string().uuid(),
      intervalMinutes: z.number().int().min(5).max(1440).default(60),
      timeoutSeconds: z.number().int().min(10).max(3600).default(300),
      parameters: z.record(z.string(), z.unknown()).optional(),
      // How long the script must keep failing before the monitor breaches,
      // measured between its oldest and newest failing run. Absent: the newest
      // run alone decides.
      durationMinutes: durationMinutesSchema,
      // Exit-code verdict is the default. A `::breeze:monitor::` marker line in
      // stdout overrides it with a richer detail string; a script that emits
      // neither and exits 0 passes.
      breachOnNonZeroExit: z.boolean().default(true),
    })
    .strict(),
  network_check: z
    .object({
      // These labels ARE the existing `monitor_type` pgEnum values, so the
      // compiler adapter never maps a vocabulary.
      checkType: z.enum(['icmp_ping', 'tcp_port', 'http_check', 'dns_check']),
      target: z.string().min(1).max(500),
      // Asset binding is ownership-sensitive and cannot be overridden by policy.
      assetId: z.string().uuid().optional(),
      port: z.number().int().min(1).max(65535).optional(), // tcp_port
      count: z.number().int().min(1).max(20).optional(),
      // packetSize and headers preserve legacy configuration; agents currently ignore them.
      packetSize: z.number().int().min(16).max(65535).optional(),
      expectBanner: z.string().max(500).optional(),
      method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS']).optional(),
      expectedBody: z.string().max(2000).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      verifySsl: z.boolean().optional(),
      recordType: z.enum(['A', 'AAAA', 'MX', 'CNAME', 'TXT', 'NS']).optional(),
      expectedValue: z.string().max(500).optional(),
      nameserver: z.string().max(255).optional(),
      expectStatus: z.number().int().min(100).max(599).optional(), // http_check
      // http_check only. Left unset, the compiler picks a default: false when
      // `expectStatus` is itself a 3xx (following the redirect would evaluate
      // the FINAL hop's status instead of the one being asserted, #6510), true
      // otherwise (matches the agent's own default).
      followRedirects: z.boolean().optional(),
      degradedIsFailure: z.boolean().default(false),
      maxResponseMs: z.number().int().min(1).max(600000).optional(),
      pollingIntervalSeconds: z.number().int().min(10).max(86400).default(60),
      timeoutSeconds: z.number().int().min(1).max(300).default(5),
      consecutiveFailures: z.number().int().min(1).max(100).default(2),
    })
    .strict()
    .refine((v) => v.checkType !== 'tcp_port' || v.port != null, {
      message: 'port required for tcp_port',
      path: ['port'],
    })
    .superRefine((value, ctx) => {
      const allowed = new Set(NETWORK_CHECK_OPTION_KEYS[value.checkType]);
      for (const key of NETWORK_CHECK_ALL_OPTION_KEYS) {
        if ((value as Record<string, unknown>)[key] !== undefined && !allowed.has(key)) {
          ctx.addIssue({ code: 'custom', path: [key], message: `${key} is not an option of ${value.checkType}` });
        }
      }
    }),
  hardware_health: z
    .object({
      componentTypes: z
        .array(z.enum(['controller', 'virtual_disk', 'physical_disk', 'cache_battery', 'enclosure', 'collector']))
        .min(1),
      minHealth: z.enum(['warning', 'critical']),
      includePredictiveFailure: z.boolean().default(true),
      consecutiveSnapshots: z.number().int().min(1).max(10).default(2),
    })
    .strict(),
  time_sync: z
    .object({
      findings: z.array(z.enum(TIME_SYNC_FINDING_CODES)).min(1),
      consecutiveSnapshots: z.number().int().min(1).max(10).default(2),
    })
    .strict(),
  // One subject per image repository:tag on the device; breaching once the
  // image has been `behind` for at least `minDaysBehind` days (behind_since).
  container_image_currency: z
    .object({
      minDaysBehind: z.number().int().min(0).max(365).default(7),
    })
    .strict(),
  // One subject per volume; breaching when a growing forecast built from
  // recorded days only is projected to fill within `withinDays` days (#13090).
  disk_runway: z
    .object({
      withinDays: z.number().int().min(1).max(365).default(30),
    })
    .strict(),
} satisfies Record<Exclude<MonitorKind, 'composite'>, z.ZodTypeAny>;

const compositeChildSchema = z
  .object({
    kind: z.enum(SERVER_EVALUATED_MONITOR_KINDS),
    condition: z.record(z.string(), z.unknown()),
  })
  .strict();

/**
 * `{ match, children }` — no nesting (the child kind enum excludes `composite`),
 * 2..10 children, each child condition validated against its own kind schema so
 * an invalid leaf fails HERE with a `children[i].condition` path, never at
 * compile time. The API kind spec compiles it to `{ logic: and|or, conditions }`,
 * which `alertConditions/index.ts` `evaluateConditionRecursive` already walks.
 */
export const compositeConditionSchema = z
  .object({
    match: z.enum(['all', 'any']).default('all'),
    children: z.array(compositeChildSchema).min(2).max(10),
  })
  .strict()
  .superRefine((value, ctx) => {
    value.children.forEach((child, index) => {
      const result = leafConditionSchemas[child.kind].safeParse(child.condition);
      if (!result.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['children', index, 'condition'],
          message: `child condition does not match kind ${child.kind}: ${result.error.issues[0]?.message ?? 'invalid'}`,
        });
      }
    });
  });
export type CompositeCondition = z.infer<typeof compositeConditionSchema>;

export const monitorConditionSchemas = {
  ...leafConditionSchemas,
  composite: compositeConditionSchema,
} satisfies Record<MonitorKind, z.ZodTypeAny>;


export type MonitorConditionSchemas = typeof monitorConditionSchemas;
export type NetworkCheckMonitorCondition = z.infer<typeof monitorConditionSchemas.network_check>;

/**
 * Kinds that have a distinct recovery signal, so an explicit "Clears when"
 * condition means something (alert re-arm W3, #10765). Every other kind clears
 * on the inverse of its trigger. The API's kind spec `recoverySupported` must
 * agree (kinds/index.test.ts).
 */
export const RECOVERY_CONDITION_KINDS = ['event_log'] as const satisfies readonly MonitorKind[];
export type RecoveryConditionKind = (typeof RECOVERY_CONDITION_KINDS)[number];

export function isRecoveryConditionKind(kind: MonitorKind): kind is RecoveryConditionKind {
  return (RECOVERY_CONDITION_KINDS as readonly MonitorKind[]).includes(kind);
}

/** Deepest group nesting worth walking; the engine bails at the same depth. */
const MAX_RECOVERY_GROUP_DEPTH = 10;

/**
 * A pre-W3 raw alert-condition blob the engine can evaluate: a leaf with a
 * `type`, or a `{ logic, conditions }` group of those. A `{ conditions: [...] }`
 * group with no `logic` is NOT one: the engine reads it as a leaf with no type,
 * so its alerts could never auto-resolve (#10935).
 */
export function isLegacyRecoveryCondition(value: unknown, depth = 0): boolean {
  if (depth > MAX_RECOVERY_GROUP_DEPTH) return false;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if ('logic' in record) {
    return (record.logic === 'and' || record.logic === 'or')
      && Array.isArray(record.conditions)
      && record.conditions.length > 0
      && record.conditions.every((child) => isLegacyRecoveryCondition(child, depth + 1));
  }
  return typeof record.type === 'string' && record.type.length > 0;
}

/** True when `value` parses as `kind`'s schema and `kind` supports a recovery condition. */
export function isKindShapedRecoveryCondition(kind: MonitorKind, value: unknown): boolean {
  return isRecoveryConditionKind(kind) && monitorConditionSchemas[kind].safeParse(value).success;
}

/**
 * Why `value` cannot be saved as `kind`'s recovery condition, worded to follow
 * the field name, or null when it can. `allowLegacy` admits a raw blob (ND3): rows that already carry one stay
 * editable, but a new monitor cannot start out with one.
 */
export function recoveryConditionProblem(
  kind: MonitorKind,
  value: unknown,
  { allowLegacy }: { allowLegacy: boolean },
): string | null {
  if (value === null || value === undefined) return null;
  if (allowLegacy && isLegacyRecoveryCondition(value)) return null;
  if (!isRecoveryConditionKind(kind)) {
    return `only supported for kinds: ${RECOVERY_CONDITION_KINDS.join(', ')}`;
  }
  return isKindShapedRecoveryCondition(kind, value) ? null : `does not match kind ${kind}`;
}

/** Responses reuse the automation action vocabulary verbatim. */
export const monitorResponsesSchema = z.array(automationActionSchema).max(10);
export const monitorDeliveryModeSchema = z.enum(['none', 'inherit', 'channels']);
export type MonitorDeliveryMode = z.infer<typeof monitorDeliveryModeSchema>;
export const monitorSeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);

const monitorDefinitionFields = {
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  kind: monitorKindSchema,
  enabled: z.boolean(),
  condition: z.record(z.string(), z.unknown()),
  severity: monitorSeveritySchema,
  // Alert lifecycle overrides (#10765): null or omitted on create = inherit the
  // device's org override, then its partner default. No create default: a new
  // monitor inherits. The re-arm pair rule is in `refineDefinition`.
  cooldownMinutes: alertCooldownMinutesSchema.nullable().optional(),
  autoResolve: z.boolean().nullable().optional(),
  ...rearmFieldsShape,
  autoResolveConditions: z.record(z.string(), z.unknown()).nullable().optional(),
  responses: monitorResponsesSchema,
  deliveryMode: monitorDeliveryModeSchema,
  deliveryChannelIds: z.array(z.string().uuid()).max(20),
  escalationPolicyId: z.string().uuid().nullable().optional(),
  recurrenceThreshold: z.number().int().min(2).max(100).nullable().optional(),
  recurrenceWindowHours: z.number().int().min(1).max(8760).nullable().optional(),
  recurrenceActions: monitorResponsesSchema,
  pauseResponsesOnEscalation: z.boolean(),
  aiAgentId: z.string().uuid().nullable().optional(),
  // Alert → PSA ticket (#10528): the PSA board this monitor's tickets go to,
  // overriding the bound connection's board. Partner-level config: the API
  // refuses a change from a caller who cannot manage partner-wide config.
  psaBoardId: z.number().int().positive().max(2_147_483_647).nullable().optional(),
};

const baseDefinition = z.object(monitorDefinitionFields);

/**
 * Defaults belong to CREATE only. Zod's `.partial()` still applies a field's
 * `.default()` to an omitted key, so a default in `monitorDefinitionFields`
 * would make every PATCH overwrite that stored setting.
 */
const createOnlyDefaults = {
  enabled: monitorDefinitionFields.enabled.default(true),
  responses: monitorDefinitionFields.responses.default([]),
  deliveryMode: monitorDefinitionFields.deliveryMode.default('inherit'),
  deliveryChannelIds: monitorDefinitionFields.deliveryChannelIds.default([]),
  recurrenceActions: monitorDefinitionFields.recurrenceActions.default([]),
  pauseResponsesOnEscalation: monitorDefinitionFields.pauseResponsesOnEscalation.default(true),
};

interface MonitorDefinitionShape {
  kind?: MonitorKind;
  condition?: Record<string, unknown>;
  recurrenceThreshold?: number | null;
  recurrenceWindowHours?: number | null;
  deliveryMode?: MonitorDeliveryMode;
  deliveryChannelIds?: string[];
  responses?: Array<{ type: string }>;
  aiAgentId?: string | null;
  rearmMode?: RearmMode | null;
  rearmDelayMinutes?: number | null;
  autoResolveConditions?: Record<string, unknown> | null;
}

/**
 * Cross-field rules shared by create and update.
 *
 * The condition check is skipped when `kind` is absent, which only happens on a
 * PATCH that does not change the kind — the service re-validates the MERGED
 * definition against the stored kind, so a partial update can never persist a
 * condition that does not match. The delivery check skips an absent
 * `deliveryChannelIds` for the same reason: create always has it from its
 * default, and an absent list on a PATCH means the stored channels stay.
 *
 * `allowLegacyRecovery` is true on update only: see `recoveryConditionProblem`.
 * With no `kind` in the patch, a value that fits no recovery kind at all is
 * still refused here; the service checks the rest against the stored kind.
 */
function refineDefinition<T extends z.ZodType<MonitorDefinitionShape>>(
  schema: T,
  { allowLegacyRecovery }: { allowLegacyRecovery: boolean },
) {
  return schema
    .superRefine((v, ctx) => {
      const value = v.autoResolveConditions;
      if (value === undefined || value === null) return;
      const options = { allowLegacy: allowLegacyRecovery };
      const fitsSomeKind = RECOVERY_CONDITION_KINDS.some((kind) => recoveryConditionProblem(kind, value, options) === null);
      const problem = v.kind
        ? recoveryConditionProblem(v.kind, value, options)
        : fitsSomeKind ? null : `does not match any of: ${RECOVERY_CONDITION_KINDS.join(', ')}`;
      if (problem) ctx.addIssue({ code: 'custom', path: ['autoResolveConditions'], message: problem });
    })
    .refine(
      (v) => {
        if (!v.kind) return true;
        if (v.condition === undefined) return true;
        return monitorConditionSchemas[v.kind].safeParse(v.condition).success;
      },
      { message: 'condition does not match kind', path: ['condition'] },
    )
    .refine((v) => (v.recurrenceThreshold == null) === (v.recurrenceWindowHours == null), {
      message: 'recurrenceThreshold and recurrenceWindowHours must be set together',
      path: ['recurrenceThreshold'],
    })
    .refine((v) => v.deliveryMode !== 'channels' || v.deliveryChannelIds === undefined || v.deliveryChannelIds.length > 0, {
      message: 'deliveryChannelIds required when deliveryMode is channels',
      path: ['deliveryChannelIds'],
    })
    .refine((v) => !(v.responses ?? []).some((a) => a.type === 'ai_triage') || !!v.aiAgentId, {
      message: 'ai_triage responses require aiAgentId',
      path: ['responses'],
    })
    .refine(isValidRearmPair, { message: REARM_PAIR_MESSAGE, path: ['rearmDelayMinutes'] });
}

/**
 * `ownerScope` exists on CREATE only (CLAUDE.md "Partner-Wide First" step 2).
 * `baseDefinition` carries no ownerScope and zod strips unknown keys, so an
 * update can never re-home a definition from an org to its partner or back.
 */
export const createMonitorDefinitionSchema = refineDefinition(
  baseDefinition.extend({
    ...createOnlyDefaults,
    ownerScope: z.enum(['organization', 'partner']).default('organization'),
    orgId: z.string().uuid().optional(),
  }),
  { allowLegacyRecovery: false },
);

export const updateMonitorDefinitionSchema = refineDefinition(baseDefinition.partial(), { allowLegacyRecovery: true });

export type CreateMonitorDefinitionInput = z.infer<typeof createMonitorDefinitionSchema>;
export type UpdateMonitorDefinitionInput = z.infer<typeof updateMonitorDefinitionSchema>;

/**
 * `monitors` configuration-policy feature inline settings: the attachment list
 * for one policy. `overrides` is a partial condition — only the keys the kind
 * marks overridable are honoured, and the API re-validates the merged result.
 */
export const monitorAttachmentItemSchema = z.object({
  monitorId: z.string().uuid(),
  enabled: z.boolean().default(true),
  overrides: z.record(z.string(), z.unknown()).nullable().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

export const monitorsInheritanceSchema = z.enum(['cumulative', 'replace']);
export type MonitorsInheritance = z.infer<typeof monitorsInheritanceSchema>;

/**
 * `inheritance` (W05c1, spec §Inheritance correction): how this policy's
 * attachment set combines with the rest of the device's chain in
 * `resolveMonitorsForDevice`.
 *  - cumulative (default): every attachment in the chain competes per monitor,
 *    closest wins; the parent's attachments are consulted.
 *  - replace: among the chain's REPLACE-mode links only the closest one
 *    contributes, and that link's parent is not consulted. Cumulative links in
 *    the same chain still add. This is exactly how the legacy `alert_rule`
 *    feature was selected (closest policy holding the feature wins), which is
 *    what a converted policy needs to reproduce its inline behaviour.
 */
export const monitorsInlineSettingsSchema = z.object({
  // A settings row represents an explicit interval; omission inherits the parent.
  checkIntervalSeconds: z.number().int().min(10).max(3600).optional(),
  items: z.array(monitorAttachmentItemSchema).max(200).default([]),
  inheritance: monitorsInheritanceSchema.default('cumulative'),
});
export type MonitorsInlineSettings = z.infer<typeof monitorsInlineSettingsSchema>;
export type MonitorAttachmentItem = z.infer<typeof monitorAttachmentItemSchema>;
