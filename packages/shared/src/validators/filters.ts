import { z } from 'zod';
import { withFilterBounds } from './filterBounds';

// ============================================
// Filter Operator Schemas
// ============================================

export const filterOperatorSchema = z.enum([
  // Comparison operators
  'equals',
  'notEquals',
  'greaterThan',
  'greaterThanOrEquals',
  'lessThan',
  'lessThanOrEquals',
  // Software-version operators
  'below',
  'atLeast',
  // String operators
  'contains',
  'notContains',
  'startsWith',
  'endsWith',
  'matches',
  // Collection operators
  'in',
  'notIn',
  'hasAny',
  'hasAll',
  'isEmpty',
  'isNotEmpty',
  // Null operators
  'isNull',
  'isNotNull',
  // Date operators
  'before',
  'after',
  'between',
  'withinLast',
  'notWithinLast'
]);

// ============================================
// Filter Value Schemas
// ============================================

// `between`: each end as sent, a number, a text or a Date, never coerced.
// Only the column decides what an end must be (the API's request-rule check,
// `apps/api/src/services/requestRule.ts`), and this schema does not know the
// column. It used to coerce: `{ from: 10, to: 90 }` parsed as a date range in
// January 1970 (#3369), and later `{ from: "10", to: "90" }` on a number field
// parsed as dates in 2001 and 1990, and `"2026-02-30"` as 2 March (#14387).
const rangeEndSchema = z.union([z.number(), z.string(), z.date()]);
const rangeValueSchema = z.object({
  from: rangeEndSchema,
  to: rangeEndSchema
});

const relativeTimeValueSchema = z.object({
  amount: z.number().positive(),
  unit: z.enum(['minutes', 'hours', 'days', 'weeks', 'months'])
});

export const softwareVersionValueSchema = z.object({
  name: z.string().trim().min(1).max(500),
  version: z.string().trim().min(1).max(100)
});

// Union order is significant throughout: Zod returns the FIRST branch that
// parses, so a broader branch placed earlier shadows a narrower one. No branch
// coerces: every value parses as the same value, in the same kind, that was
// sent (#14387). A Date is accepted only as a Date (an internal caller's), and
// the API stores it as its ISO text.
export const filterValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.array(z.number()),
  z.date(),
  rangeValueSchema,
  relativeTimeValueSchema,
  // Required name/version keys cannot match the existing range/time branches.
  // Keep this after those branches so their existing precedence is preserved.
  softwareVersionValueSchema
]);

// ============================================
// Filter Condition Schemas
// ============================================

/** Operators that read no value: a stored condition may hold `value: null` for one. */
const VALUELESS_FILTER_OPERATORS: ReadonlySet<string> = new Set(['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty']);

/**
 * A condition's keys, unrefined: for a caller that extends it with its own
 * value schema (the AI fleet tools). A request or stored condition is read
 * with `filterConditionSchema`.
 */
export const filterConditionFieldsSchema = z.object({
  field: z
    .string()
    .min(1)
    .refine((field) => {
      if (field.startsWith('custom.')) {
        const customKey = field.slice('custom.'.length);
        return /^[a-z][a-z0-9_]*$/.test(customKey);
      }
      return /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*$/.test(field);
    }, 'Invalid filter field key format'),
  operator: filterOperatorSchema,
  // Null is read only where the operator takes no value (refined below): the
  // group routes store any value, so a stored `isNull` condition can hold
  // `value: null`, and it is read as stored, unchanged (#14387).
  value: filterValueSchema.nullable().optional()
});

export const filterConditionSchema = filterConditionFieldsSchema.refine(
  (condition) => condition.value !== null || VALUELESS_FILTER_OPERATORS.has(condition.operator),
  { message: 'A null value is read only on an operator that takes no value', path: ['value'] },
);

type FilterConditionGroupShape = {
  operator: 'AND' | 'OR';
  conditions: Array<
    | { field: string; operator: string; value?: unknown }
    | { operator: 'AND' | 'OR'; conditions: unknown[] }
  >;
};

/**
 * The shape of a group of conditions and nested groups, with no size limit.
 * For reading a stored document (a flow step, a saved target), which is read
 * as it was stored. A request takes `filterConditionGroupSchema` instead.
 */
export const filterConditionGroupShapeSchema: z.ZodType<FilterConditionGroupShape> = z.lazy(() =>
  z.object({
    operator: z.enum(['AND', 'OR']),
    conditions: z
      .array(z.union([filterConditionSchema, filterConditionGroupShapeSchema]))
      .min(1)
  })
);

/**
 * A group of conditions as a request carries it: at most
 * `MAX_FILTER_CONDITIONS` conditions and `MAX_FILTER_DEPTH` levels deep,
 * checked before the recursive parse (see `filterBounds.ts`).
 */
export const filterConditionGroupSchema: z.ZodType<FilterConditionGroupShape> =
  withFilterBounds(filterConditionGroupShapeSchema);

export const filterRootSchema = withFilterBounds(z.union([
  filterConditionSchema,
  filterConditionGroupShapeSchema
]));

// ============================================
// Saved Filter Schemas
// ============================================

// ONE definition of `description`, shared by create and update. The dashboard
// sends an explicit `null` for a blank description on BOTH verbs; when only
// update accepted null, every create without a description 400'd with
// "expected string, received null" — the same create/update drift that broke
// static group creation in #3159. Accepted forms, identical on both verbs:
// omitted, a string, or `null` meaning "no description".
const savedFilterDescriptionField = z.string().max(1000).nullable().optional();

export const createSavedFilterSchema = z.object({
  name: z.string().min(1).max(200),
  description: savedFilterDescriptionField,
  conditions: filterConditionGroupSchema
});

export const updateSavedFilterSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: savedFilterDescriptionField,
  conditions: filterConditionGroupSchema.optional()
});

export const savedFilterQuerySchema = z.object({
  search: z.string().optional(),
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(50)
});

// ============================================
// Custom Field Schemas
// ============================================

export const customFieldTypeSchema = z.enum([
  'text',
  'number',
  'boolean',
  'dropdown',
  'date'
]);

export const customFieldOptionsSchema = z.object({
  choices: z
    .array(
      z.object({
        label: z.string().min(1),
        value: z.string().min(1)
      })
    )
    .optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  minLength: z.number().min(0).optional(),
  maxLength: z.number().min(1).optional(),
  pattern: z.string().optional()
});

export const createCustomFieldSchema = z.object({
  name: z.string().min(1).max(100),
  fieldKey: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z][a-z0-9_]*$/, 'Field key must be lowercase alphanumeric with underscores'),
  type: customFieldTypeSchema,
  // .nullable().optional() so the create form can send explicit null
  // for unused fields. Non-Dropdown types omit options; field types
  // without a deviceTypes scope send null rather than leaving the key
  // out. The update schema already accepts null for deviceTypes; this
  // brings the create schema to the same shape.
  options: customFieldOptionsSchema.nullable().optional(),
  required: z.boolean().default(false),
  defaultValue: z.unknown().optional(),
  deviceTypes: z.array(z.enum(['windows', 'macos', 'linux'])).nullable().optional()
});

export const updateCustomFieldSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  options: customFieldOptionsSchema.nullable().optional(),
  required: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
  deviceTypes: z.array(z.enum(['windows', 'macos', 'linux'])).nullable().optional()
});

export const customFieldQuerySchema = z.object({
  type: customFieldTypeSchema.optional(),
  search: z.string().optional()
});

// ============================================
// Device Group Filter Schemas
// ============================================

export const createDynamicGroupSchema = z.object({
  name: z.string().min(1).max(255),
  siteId: z.string().guid().optional(),
  filterConditions: filterConditionGroupSchema,
  parentId: z.string().guid().optional()
});

export const updateDynamicGroupSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  siteId: z.string().guid().nullable().optional(),
  filterConditions: filterConditionGroupSchema.optional(),
  parentId: z.string().guid().nullable().optional()
});

export const pinDeviceToGroupSchema = z.object({
  deviceId: z.string().guid(),
  pin: z.boolean()
});

// ============================================
// Deployment Schemas
// ============================================

export const rolloutConfigSchema = z.object({
  type: z.enum(['immediate', 'staggered']),
  staggered: z
    .object({
      batchSize: z.union([
        z.number().positive(),
        z.string().regex(/^\d+%$/, 'Batch size must be a positive number or a percentage such as 25%'),
      ]),
      batchDelayMinutes: z.number().min(0),
      pauseOnFailureCount: z.number().min(1).optional(),
      pauseOnFailurePercent: z.number().min(1).max(100).optional()
    })
    .optional(),
  respectMaintenanceWindows: z.boolean().default(false),
  retryConfig: z.object({
    maxRetries: z.number().min(0).max(10).default(3),
    backoffMinutes: z.array(z.number().min(1)).default([5, 15, 60])
  })
});

/**
 * A target config as stored. Flow steps are read with it at save and again at
 * run time, so its filter has no limit of its own (a flow document's size and
 * input depth are limited by `flows/structure.ts`); an automation or
 * deployment request takes `deploymentTargetConfigRequestSchema`.
 */
export const deploymentTargetConfigSchema = z.object({
  type: z.enum(['devices', 'groups', 'filter', 'all']),
  deviceIds: z.array(z.string().guid()).optional(),
  groupIds: z.array(z.string().guid()).optional(),
  filter: filterConditionGroupShapeSchema.optional()
});

/** `deploymentTargetConfigSchema` as a request takes it: the filter within the filter limits. */
export const deploymentTargetConfigRequestSchema = deploymentTargetConfigSchema.extend({
  filter: filterConditionGroupSchema.optional()
});

/** Most device groups one script run names: as many as the devices it may take. */
export const SCRIPT_RUN_MAX_GROUPS = 500;

/**
 * The `target` of a script run (`POST /scripts/:id/execute`): one or more saved
 * device groups. A narrowing of `deploymentTargetConfigSchema` to `groups`, not
 * a new target vocabulary. The server resolves it to concrete device ids at
 * execution time (materialized membership); nothing stores the group id.
 */
export const scriptRunGroupTargetSchema = z.object({
  type: z.literal('groups'),
  groupIds: z.array(z.string().guid()).min(1).max(SCRIPT_RUN_MAX_GROUPS)
});

/**
 * `deploymentTargetConfigSchema` with the member lists made mandatory for the
 * types that need them. Used to validate an automation's `conditions` when it is
 * a target config: without it an empty `groupIds` or a missing `filter` persists
 * and the run quietly targets nothing.
 */
export const automationTargetConfigSchema = deploymentTargetConfigRequestSchema.superRefine((target, ctx) => {
  const need = (ok: boolean, path: string, message: string) => {
    if (!ok) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  };
  if (target.type === 'groups') {
    need((target.groupIds?.length ?? 0) > 0, 'groupIds', 'A groups target requires at least one group');
  }
  if (target.type === 'devices') {
    need((target.deviceIds?.length ?? 0) > 0, 'deviceIds', 'A devices target requires at least one device');
  }
  if (target.type === 'filter') {
    need(target.filter !== undefined, 'filter', 'A filter target requires a filter');
  }
});

export const deploymentScheduleSchema = z.object({
  type: z.enum(['immediate', 'scheduled', 'maintenance_window']),
  scheduledAt: z.coerce.date().optional(),
  maintenanceWindowId: z.string().guid().optional()
});

export const scriptPayloadSchema = z.object({
  type: z.literal('script'),
  scriptId: z.string().guid(),
  parameters: z.record(z.string(), z.unknown()).optional()
});

export const patchPayloadSchema = z.object({
  type: z.literal('patch'),
  patchIds: z.array(z.string().guid()).min(1)
});

export const softwarePayloadSchema = z.object({
  type: z.literal('software'),
  packageId: z.string().guid(),
  action: z.enum(['install', 'uninstall', 'update'])
});

export const policyPayloadSchema = z.object({
  type: z.literal('policy'),
  policyId: z.string().guid()
});

export const deploymentPayloadSchema = z.discriminatedUnion('type', [
  scriptPayloadSchema,
  patchPayloadSchema,
  softwarePayloadSchema,
  policyPayloadSchema
]);

export const createDeploymentSchema = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(['script', 'patch', 'software', 'policy']),
  payload: deploymentPayloadSchema,
  targetConfig: deploymentTargetConfigRequestSchema,
  schedule: deploymentScheduleSchema.optional(),
  rolloutConfig: rolloutConfigSchema
});

export const updateDeploymentSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  schedule: deploymentScheduleSchema.optional(),
  rolloutConfig: rolloutConfigSchema.optional()
});

export const deploymentQuerySchema = z.object({
  status: z
    .enum(['draft', 'scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed'])
    .optional(),
  type: z.enum(['script', 'patch', 'software', 'policy']).optional(),
  search: z.string().optional(),
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(100).default(50)
});

// ============================================
// Filter Preview Schemas
// ============================================

export const filterPreviewSchema = z.object({
  conditions: filterConditionGroupSchema,
  limit: z.number().min(1).max(100).default(10)
});
