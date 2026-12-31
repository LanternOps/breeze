/**
 * AI Fleet Tool Input Schemas
 *
 * Zod schemas for validating fleet orchestration tool inputs.
 */

import { z } from 'zod';
import { filterConditionFieldsSchema } from '@breeze/shared/validators';
import { describeGroupRule, groupDescriptionText, MAX_GROUP_DESCRIPTION_TEXT, MAX_GROUP_RULE_TEXT } from './deviceGroupRuleText';
import { FULLY_COMPARED_SOFTWARE_VERSION, isRuleDateText, RULE_DATE_TEXT } from './deviceGroupRuleValues';
import { pageZodShape } from './aiToolPagination';
import { GENERATE_REPORT_TYPES } from './aiReportTypes';
import { ERROR_CODES, GROUP_ADMISSION_STATES, type GroupAdmissionState } from '@breeze/shared';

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

/** The assistant's refusal of an update without filterConditions to a dynamic group that has no rule. */
export const RULE_LESS_GROUP_UPDATE_REFUSAL =
  'This group is dynamic and has no rule, and saving it removes the devices a former rule added. '
  + 'Send filterConditions: null to save it with no rule, or send a rule.';

/**
 * Most review changes one assistant update confirms. Each one is named in the
 * approval text; a save that moves more groups into review is made in the web
 * app.
 */
export const MAX_ASSISTANT_REVIEW_CONFIRMATIONS = 50;

/** The assistant may confirm entering review, never leaving it (#13824 ruling Q3). */
export const ASSISTANT_REVIEW_EXIT_REFUSAL =
  `${ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON}: only a person signed in to the dashboard can take a device group out of review. `
  + 'Ask the user to save this change in Device Groups.';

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
 * The rule's value. Narrower than the shared filter schema, and stated so the
 * assistant is shown it: a text or list item is not empty, a list has an item,
 * and an object value is strict, so a key its shape does not have is refused
 * instead of dropped. The REST schema stays as it is, so stored rules keep
 * validating.
 *
 * Which of these shapes a field and operator take is the value allowlist
 * (`deviceGroupRuleValues.ts`), applied below through the rule text: a value
 * outside it is refused before an approval is filed.
 *
 * A date is the text sent, a date or a UTC date and time: the approval text
 * shows it as sent and the database reads it as written.
 */
const ruleText = z.string().min(1);

const ruleDateText = z.string()
  .regex(RULE_DATE_TEXT, { message: 'A date must be written as 2026-01-31, or as 2026-01-31T09:30:00Z in UTC' })
  .refine(isRuleDateText, { message: 'A date must be a real calendar date and time' });

const toolFilterValueSchema = z.union([
  ruleText,
  z.number(),
  z.boolean(),
  z.array(ruleText).min(1),
  z.strictObject({ from: z.number(), to: z.number() }),
  z.strictObject({ from: ruleDateText, to: ruleDateText }),
  z.strictObject({ amount: z.number().positive(), unit: z.enum(['minutes', 'hours', 'days', 'weeks', 'months']) }),
  z.strictObject({
    name: softwareName,
    version: z.string().max(100).regex(FULLY_COMPARED_SOFTWARE_VERSION, {
      message: 'A software version must be numbers separated by dots, such as 23.1 or 10.0.5, with an optional leading v',
    }),
  }),
]);

const toolFilterConditionSchema = filterConditionFieldsSchema.extend({ value: toolFilterValueSchema.optional() });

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
      message: 'This rule has a value the filter would not read as written, so it cannot be shown for approval as it would run: '
        + `${text.problem}. Change that condition, or ask the user to create or edit this group in the Breeze web app instead.`,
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

/**
 * A device group description; null (update) clears it. Shown quoted in the
 * approval impact text, in full, so one whose shown text is too long is
 * refused before filing, as a rule is.
 */
const groupDescriptionSchema = z.string().max(1000).superRefine((description, ctx) => {
  if (groupDescriptionText(description).length > MAX_GROUP_DESCRIPTION_TEXT) {
    ctx.addIssue({
      code: 'custom',
      message: `This description is too long to show in full for approval. ${MAKE_IT_IN_THE_WEB_APP}`,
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
    action: z.enum(['list', 'get', 'preview', 'membership_log', 'review_state', 'create', 'update', 'delete', 'add_devices', 'remove_devices']),
    groupId: uuid.optional(),
    name: z.string().trim().min(1, 'Group name is required').max(255).optional(),
    description: groupDescriptionSchema.nullable().optional(),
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
    // review_state (#13824 A5): one admission state's page, keyed by device id.
    admissionState: z.enum(GROUP_ADMISSION_STATES as [GroupAdmissionState, ...GroupAdmissionState[]]).optional(),
    cursor: uuid.optional(),
    // update: the review changes a 409 GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED
    // listed, each bound to its revision. The approval text names every one.
    confirmReviewChange: z.array(z.object({
      groupId: uuid,
      direction: z.enum(['enter', 'exit']),
      revision: z.number().int().min(0),
    }).strict()).max(MAX_ASSISTANT_REVIEW_CONFIRMATIONS).optional(),
  }).refine(
    (d) => d.confirmReviewChange === undefined || d.action === 'update',
    { message: 'confirmReviewChange is only for update' },
  ).refine(
    (d) => !(d.confirmReviewChange ?? []).some((change) => change.direction === 'exit'),
    { message: ASSISTANT_REVIEW_EXIT_REFUSAL, path: ['confirmReviewChange'] },
  ).refine(
    (d) => {
      const needsId = ['get', 'membership_log', 'review_state', 'update', 'delete', 'add_devices', 'remove_devices'];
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
