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

// `between` on a number field. MUST be tried before `dateRangeValueSchema`:
// `z.coerce.date()` accepts a plain number as epoch-milliseconds, so
// `{ from: 10, to: 90 }` — a perfectly ordinary "metrics.cpuPercent between
// 10 and 90" — used to parse as the date range 1970-01-01T00:00:00.010Z ..
// .090Z and was then compared against a numeric column. Discovered while
// fixing #3369. The web UI hides numeric `between`
// (apps/web/src/components/filters/filterFields.ts), which is why it went
// unnoticed, but the REST API, dynamic groups and the AI fleet tool accept it.
const numberRangeValueSchema = z.object({
  from: z.number(),
  to: z.number()
});

const dateRangeValueSchema = z.object({
  from: z.coerce.date(),
  to: z.coerce.date()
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
// parses, so a broader branch placed earlier shadows a narrower one. `z.string()`
// leading means an ISO date string stays a string (harmless — Postgres coerces
// it against the column), while `z.coerce.date()` only ever fires for a real
// `Date` instance or inside the range schemas.
//
// The arrays MUST come before `z.coerce.date()`: coercion calls `new Date(v)`,
// and `new Date(['server-1'])` stringifies the one-element array and parses it
// as 2001-01-01. A single "is any of" / "has" selection such as `['Floor 2']`
// was turned into a Date, and the filter engine then failed with "Value must
// be array" (#8760 review).
export const filterValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
  z.array(z.number()),
  z.coerce.date(),
  numberRangeValueSchema,
  dateRangeValueSchema,
  relativeTimeValueSchema,
  // Required name/version keys cannot match the existing range/time branches.
  // Keep this after those branches so their existing precedence is preserved.
  softwareVersionValueSchema
]);

// ============================================
// Filter Condition Schemas
// ============================================

export const filterConditionSchema = z.object({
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
  value: filterValueSchema.optional()
});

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

/**
 * The `target` of a script run (`POST /scripts/:id/execute`): one or more saved
 * device groups. A narrowing of `deploymentTargetConfigSchema` to `groups`, not
 * a new target vocabulary. The server resolves it to concrete device ids at
 * execution time (materialized membership); nothing stores the group id.
 */
export const scriptRunGroupTargetSchema = z.object({
  type: z.literal('groups'),
  groupIds: z.array(z.string().guid()).min(1).max(100)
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
