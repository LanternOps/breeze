/**
 * AI Fleet Tool Input Schemas
 *
 * Zod schemas for validating fleet orchestration tool inputs.
 */

import { z } from 'zod';
import { filterConditionSchema } from '@breeze/shared/validators';
import { describeGroupRule, FULLY_COMPARED_SOFTWARE_VERSION, MAX_GROUP_RULE_TEXT } from './deviceGroupRuleText';
import { pageZodShape } from './aiToolPagination';
import { GENERATE_REPORT_TYPES } from './aiReportTypes';

const uuid = z.string().guid();

/*
 * Bounds on a device group rule sent by the assistant. A person approves the
 * rule from its full text (`deviceGroupRuleText.ts`), so the rule must stay
 * small enough to read in full; a longer one is made in the web app instead.
 */
/** Most conditions a device group rule may hold through the assistant. */
export const MAX_GROUP_RULE_CONDITIONS = 25;
/** Most levels of groups of conditions, counting the outer group. */
export const MAX_GROUP_RULE_DEPTH = 3;
/** Longest text value, list item or field name in a rule. */
export const MAX_GROUP_RULE_VALUE_LENGTH = 500;
/** Most items in a list value. */
export const MAX_GROUP_RULE_LIST_ITEMS = 50;

/** The assistant's refusal of a rule for a static group. */
export const STATIC_GROUP_RULE_REFUSAL =
  'A static group has no rule. Create it with type "dynamic" to use filterConditions, or leave filterConditions out.';

const MAKE_IT_IN_THE_WEB_APP = 'Ask the user to create or edit this group in the Breeze web app instead.';

interface RuleSize { conditions: number; depth: number; problems: Set<string> }

function measureValue(value: unknown, size: RuleSize): void {
  if (typeof value === 'string') {
    if (value.length > MAX_GROUP_RULE_VALUE_LENGTH) {
      size.problems.add(`A rule value may hold at most ${MAX_GROUP_RULE_VALUE_LENGTH} characters`);
    }
  } else if (Array.isArray(value)) {
    if (value.length > MAX_GROUP_RULE_LIST_ITEMS) size.problems.add(`A rule list may hold at most ${MAX_GROUP_RULE_LIST_ITEMS} items`);
    for (const item of value) measureValue(item, size);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) measureValue(item, size);
  }
}

function measureRule(node: unknown, depth: number, size: RuleSize): void {
  if (!node || typeof node !== 'object') return;
  const record = node as { conditions?: unknown; field?: unknown; value?: unknown };
  if (Array.isArray(record.conditions)) {
    size.depth = Math.max(size.depth, depth);
    for (const child of record.conditions) measureRule(child, depth + 1, size);
    return;
  }
  size.conditions += 1;
  measureValue(record.field, size);
  measureValue(record.value, size);
}

/**
 * A software name: the engine trims it, so a name with leading or trailing
 * spaces is refused instead of being stored in one form and run in another.
 */
const softwareName = z.string().min(1).max(500)
  .refine((text) => text === text.trim(), { message: 'A software name may not start or end with spaces' });

/*
 * The rule's value, as the shared filter schema accepts it, except that an
 * object value is strict: a key the value's shape does not have is refused
 * instead of dropped, so the approver reads every key the request carries.
 * The REST schema stays as it is, so stored rules keep validating.
 *
 * A date range keeps its ends as the text sent (each must read as a date):
 * the approval text shows them as sent, the filter engine compares them as
 * dates, and the schema can be stated as JSON Schema for the assistant.
 */
const dateText = z.string().trim().min(1).max(100)
  .refine((text) => !Number.isNaN(Date.parse(text)), { message: 'A date range end must be a date' });

const toolFilterValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.array(z.number()),
  z.strictObject({ from: z.number(), to: z.number() }),
  z.strictObject({ from: dateText, to: dateText }),
  z.strictObject({ amount: z.number().positive(), unit: z.enum(['minutes', 'hours', 'days', 'weeks', 'months']) }),
  z.strictObject({
    name: softwareName,
    version: z.string().max(100).regex(FULLY_COMPARED_SOFTWARE_VERSION, {
      message: 'A software version must be numbers separated by dots, such as 23.1 or 10.0.5, with an optional leading v',
    }),
  }),
]);

const toolFilterConditionSchema = filterConditionSchema.extend({ value: toolFilterValueSchema.optional() });

type ToolFilterGroup = {
  operator: 'AND' | 'OR';
  conditions: Array<z.infer<typeof toolFilterConditionSchema> | ToolFilterGroup>;
};

const toolFilterGroupSchema: z.ZodType<ToolFilterGroup> = z.lazy(() => z.object({
  operator: z.enum(['AND', 'OR']),
  conditions: z.array(z.union([toolFilterConditionSchema, toolFilterGroupSchema])).min(1),
}));

/** A device group rule: an AND/OR group of conditions and nested groups, within the bounds above. */
const groupRuleSchema = toolFilterGroupSchema.superRefine((rule, ctx) => {
  const size: RuleSize = { conditions: 0, depth: 0, problems: new Set() };
  measureRule(rule, 1, size);
  if (size.conditions > MAX_GROUP_RULE_CONDITIONS) {
    size.problems.add(`A rule may hold at most ${MAX_GROUP_RULE_CONDITIONS} conditions`);
  }
  if (size.depth > MAX_GROUP_RULE_DEPTH) {
    size.problems.add(`Groups of conditions may nest at most ${MAX_GROUP_RULE_DEPTH} levels deep`);
  }
  for (const problem of size.problems) ctx.addIssue({ code: 'custom', message: `${problem}. ${MAKE_IT_IN_THE_WEB_APP}` });
  if (size.problems.size > 0) return;
  const text = describeGroupRule(rule);
  if (!text.renderable) {
    ctx.addIssue({
      code: 'custom',
      message: 'This rule has a value the filter would not read as written (for example a range under "within the last", '
        + 'or a software version with a suffix), '
        + `so it cannot be shown for approval as it would run. ${MAKE_IT_IN_THE_WEB_APP}`,
    });
    return;
  }
  if (text.text.length > MAX_GROUP_RULE_TEXT) {
    ctx.addIssue({
      code: 'custom',
      message: `This rule is too long to show in full for approval. ${MAKE_IT_IN_THE_WEB_APP}`,
    });
  }
});

export const fleetToolInputSchemas: Record<string, z.ZodType> = {
  manage_deployments: z.object({
    action: z.enum(['list', 'get', 'device_status', 'create', 'start', 'pause', 'resume', 'cancel']),
    deploymentId: uuid.optional(),
    status: z.enum(['draft', 'pending', 'running', 'paused', 'completed', 'failed', 'cancelled']).optional(),
    name: z.string().min(1).max(200).optional(),
    type: z.string().max(50).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    targetType: z.string().max(20).optional(),
    targetConfig: z.record(z.string(), z.unknown()).optional(),
    rolloutConfig: z.record(z.string(), z.unknown()).optional(),
    schedule: z.record(z.string(), z.unknown()).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    orgId: uuid.optional(),
  }).refine(
    (d) => {
      const needsId = ['get', 'device_status', 'start', 'pause', 'resume', 'cancel'];
      return !needsId.includes(d.action) || !!d.deploymentId;
    },
    { message: 'deploymentId is required for this action' },
  ).refine(
    (d) => d.action !== 'create' || (!!d.name && !!d.type && !!d.payload && !!d.targetType && !!d.targetConfig && !!d.rolloutConfig),
    { message: 'name, type, payload, targetType, targetConfig, and rolloutConfig are required for create' },
  ),

  manage_patches: z.object({
    action: z.enum(['list', 'compliance', 'scan', 'approve', 'decline', 'defer', 'bulk_approve', 'install', 'rollback', 'setup_auto_approval', 'device_history']),
    patchId: uuid.optional(),
    patchName: z.string().min(1).max(300).optional(),
    patchIds: z.array(uuid).max(50).optional(),
    deviceIds: z.array(uuid).max(50).optional(),
    deviceId: uuid.optional(),
    ringId: uuid.optional(),
    allRings: z.boolean().optional(),
    source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
    severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
    status: z.enum(['pending', 'approved', 'rejected', 'deferred']).optional(),
    resultStatus: z.enum(['pending', 'running', 'queued', 'completed', 'failed', 'skipped']).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    deferUntil: z.string().datetime({ offset: true }).optional(),
    notes: z.string().max(1000).optional(),
    configPolicyId: uuid.optional(),
    scheduleFrequency: z.enum(['daily', 'weekly', 'monthly']).optional(),
    scheduleTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    rebootPolicy: z.enum(['if_required', 'always', 'never']).optional(),
    sources: z.array(z.enum(['os', 'third_party', 'custom'])).optional(),
    ...pageZodShape(25, 100),
    orgId: uuid.optional(),
  }).refine(
    (d) => {
      // rollback keeps a hard patchId requirement (it also needs deviceIds, a
      // narrower and more deliberate action); approve/decline/defer accept a
      // name/KB lookup in place of the UUID (#5585 — "decline by name").
      if (d.action === 'rollback') return !!d.patchId;
      const needsPatchId = ['approve', 'decline', 'defer'];
      return !needsPatchId.includes(d.action) || !!d.patchId || !!d.patchName;
    },
    { message: 'patchId (or patchName) is required for this action' },
  ).refine(
    (d) => d.action !== 'bulk_approve' || (Array.isArray(d.patchIds) && d.patchIds.length > 0),
    { message: 'patchIds is required for bulk_approve' },
  ).refine(
    (d) => d.action !== 'install' || (Array.isArray(d.patchIds) && d.patchIds.length > 0 && Array.isArray(d.deviceIds) && d.deviceIds.length > 0),
    { message: 'patchIds and deviceIds are required for install' },
  ).refine(
    (d) => d.action !== 'scan' || (Array.isArray(d.deviceIds) && d.deviceIds.length > 0),
    { message: 'deviceIds is required for scan' },
  ).refine(
    (d) => d.action !== 'rollback' || (Array.isArray(d.deviceIds) && d.deviceIds.length > 0),
    { message: 'deviceIds is required for rollback' },
  ).refine(
    (d) => !(d.allRings && d.ringId),
    { message: 'ringId cannot be combined with allRings' },
  ).refine(
    (d) => !d.allRings || d.action === 'decline',
    { message: 'allRings is only valid for the decline action' },
  ).refine(
    (d) => d.action !== 'device_history' || !!d.deviceId,
    { message: 'deviceId is required for device_history' },
  ),

  manage_groups: z.object({
    action: z.enum(['list', 'get', 'preview', 'membership_log', 'create', 'update', 'delete', 'add_devices', 'remove_devices']),
    groupId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    type: z.enum(['static', 'dynamic']).optional(),
    siteId: uuid.optional(),
    // A group (AND/OR) of conditions and nested groups, as the group routes
    // take it, within the bounds above; null (update) clears the rule. Fields,
    // operators and values are checked by the save path (validateFilter),
    // which names what is wrong. A static group create takes no rule.
    filterConditions: groupRuleSchema.nullable().optional(),
    deviceIds: z.array(uuid).max(100).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    orgId: uuid.optional(),
  }).refine(
    (d) => {
      const needsId = ['get', 'membership_log', 'update', 'delete', 'add_devices', 'remove_devices'];
      return !needsId.includes(d.action) || !!d.groupId;
    },
    { message: 'groupId is required for this action' },
  ).refine(
    (d) => d.action !== 'create' || !!d.name,
    { message: 'name is required for create' },
  ).refine(
    (d) => !['add_devices', 'remove_devices'].includes(d.action) || (Array.isArray(d.deviceIds) && d.deviceIds.length > 0),
    { message: 'deviceIds is required for add_devices/remove_devices' },
  ).refine(
    (d) => d.action !== 'preview' || !!d.filterConditions,
    { message: 'filterConditions is required for preview' },
  ).refine(
    (d) => d.action !== 'create' || d.type === 'dynamic' || d.filterConditions === undefined || d.filterConditions === null,
    { message: STATIC_GROUP_RULE_REFUSAL },
  ),

  manage_maintenance_windows: z.object({
    action: z.enum(['list', 'get', 'active_now', 'create', 'update', 'delete']),
    windowId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    description: z.string().max(2000).optional(),
    startTime: z.string().datetime({ offset: true }).optional(),
    endTime: z.string().datetime({ offset: true }).optional(),
    timezone: z.string().max(50).optional(),
    recurrence: z.enum(['once', 'daily', 'weekly', 'monthly', 'custom']).optional(),
    recurrenceRule: z.record(z.string(), z.unknown()).optional(),
    targetType: z.string().max(50).optional(),
    siteIds: z.array(uuid).optional(),
    groupIds: z.array(uuid).optional(),
    deviceIds: z.array(uuid).optional(),
    suppressAlerts: z.boolean().optional(),
    suppressPatching: z.boolean().optional(),
    suppressAutomations: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).refine(
    (d) => {
      const needsId = ['get', 'update', 'delete'];
      return !needsId.includes(d.action) || !!d.windowId;
    },
    { message: 'windowId is required for this action' },
  ).refine(
    (d) => d.action !== 'create' || (!!d.name && !!d.startTime && !!d.endTime && !!d.targetType),
    { message: 'name, startTime, endTime, and targetType are required for create' },
  ),

  manage_automations: z.object({
    action: z.enum(['list', 'get', 'history', 'create', 'update', 'delete', 'enable', 'disable', 'run']),
    automationId: uuid.optional(),
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    trigger: z.record(z.string(), z.unknown()).optional(),
    conditions: z.record(z.string(), z.unknown()).optional(),
    actions: z.array(z.record(z.string(), z.unknown())).min(1).max(20).optional(),
    onFailure: z.enum(['stop', 'continue', 'notify']).optional(),
    enabled: z.boolean().optional(),
    triggerType: z.enum(['schedule', 'event', 'webhook', 'manual']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).refine(
    (d) => {
      const needsId = ['get', 'history', 'update', 'delete', 'enable', 'disable', 'run'];
      return !needsId.includes(d.action) || !!d.automationId;
    },
    { message: 'automationId is required for this action' },
  ).refine(
    (d) => d.action !== 'create' || (!!d.name && !!d.trigger && Array.isArray(d.actions) && d.actions.length > 0),
    { message: 'name, trigger, and actions are required for create' },
  ),

  manage_alert_rules: z.object({
    action: z.enum(['list_rules', 'get_rule', 'test_rule', 'list_channels', 'alert_summary']),
    ruleId: uuid.optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).refine(
    (d) => !['get_rule', 'test_rule'].includes(d.action) || !!d.ruleId,
    { message: 'ruleId is required for this action' },
  ),

  generate_report: z.object({
    action: z.enum(['list', 'generate', 'data', 'create', 'update', 'delete', 'history', 'download']),
    reportId: uuid.optional(),
    reportRunId: uuid.optional(),
    reportType: z.enum(GENERATE_REPORT_TYPES).optional(),
    name: z.string().min(1).max(255).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    schedule: z.enum(['one_time', 'daily', 'weekly', 'monthly']).optional(),
    format: z.enum(['csv', 'pdf', 'excel']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    orgId: uuid.optional(),
  }).refine(
    (d) => {
      const needsId = ['update', 'delete', 'history'];
      return !needsId.includes(d.action) || !!d.reportId;
    },
    { message: 'reportId is required for this action' },
  ).refine(
    (d) => d.action !== 'generate' || (!!d.reportId || !!d.reportType),
    { message: 'reportId or reportType is required for generate' },
  ).refine(
    (d) => d.action !== 'data' || !!d.reportType,
    { message: 'reportType is required for data' },
  ).refine(
    (d) => d.action !== 'create' || (!!d.name && !!d.reportType),
    { message: 'name and reportType are required for create' },
  ).refine(
    (d) => d.action !== 'download' || !!d.reportRunId,
    { message: 'reportRunId is required for download' },
  ),

  manage_service_monitors: z.object({
    action: z.enum(['list']),
    configPolicyId: uuid.optional(),
  }),
};
