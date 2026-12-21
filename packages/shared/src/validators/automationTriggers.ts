import { z } from 'zod';
import { POLICY_AUTOMATION_EVENT_TYPES } from '../constants/policyAutomationEventTypes';

/**
 * One job, several triggers (#13824, contract C8). A config-policy automation
 * item, and later a flow, carries a list of triggers; each trigger has a stable
 * `id` (the server mints it; storage calls it `trigger_key`) that run history
 * and occurrence keys use.
 *
 * Named `jobTrigger*` because `automationTriggerSchema` (validators/
 * automationActions.ts) is the standalone automation's single `trigger`, a
 * different shape, and both are re-exported from the validators barrel.
 *
 * Leaf module: it imports nothing from the barrel, so the barrel can re-export
 * it without an initialisation cycle (see automationActions.ts).
 */

export const MAX_TRIGGERS = 5;
export const MAX_SCHEDULE_TRIGGERS = 3;
export const QUIET_PERIOD_MINUTES = { default: 60, min: 0, max: 1440 } as const;
export const JOB_TRIGGER_TIMEZONE_MAX = 64;
export const JOB_TRIGGER_EVENT_TYPE_MAX = 100;
export const JOB_TRIGGER_CRON_MAX = 100;

export type JobTriggerHost = 'config_policy' | 'flow';

/**
 * The five-field cron rule every automation schedule uses: five fields
 * separated by whitespace. Field contents are checked where the schedule is
 * evaluated, as before; this predicate is the save-time shape check.
 */
export function isFiveFieldCron(cronExpression: string): boolean {
  const trimmed = cronExpression.trim();
  return trimmed.length > 0 && trimmed.split(/\s+/).length === 5;
}

export const quietPeriodMinutesSchema = z
  .number()
  .int()
  .min(QUIET_PERIOD_MINUTES.min)
  .max(QUIET_PERIOD_MINUTES.max);

const triggerId = z.string().uuid();

function triggerShapes<Id extends z.ZodTypeAny>(id: Id) {
  return [
    z.object({
      id,
      kind: z.literal('schedule'),
      cron: z.string().max(JOB_TRIGGER_CRON_MAX).refine(isFiveFieldCron, {
        message: 'cron must have 5 fields (minute hour day-of-month month day-of-week)',
      }),
      timezone: z.string().min(1).max(JOB_TRIGGER_TIMEZONE_MAX),
    }).strict(),
    z.object({
      id,
      kind: z.literal('event'),
      eventType: z.string().min(1).max(JOB_TRIGGER_EVENT_TYPE_MAX),
      filter: z.unknown().optional(),
    }).strict(),
    z.object({
      id,
      kind: z.literal('webhook'),
    }).strict(),
  ] as const;
}

/** A stored trigger: `id` present. */
export const jobTriggerSchema = z.discriminatedUnion('kind', [...triggerShapes(triggerId)]);
/** A trigger as a caller sends it: `id` is optional, and kept only when it names one of the job's own triggers. */
export const jobTriggerInputSchema = z.discriminatedUnion('kind', [...triggerShapes(triggerId.optional())]);

export type JobTrigger = z.infer<typeof jobTriggerSchema>;
export type JobTriggerInput = z.infer<typeof jobTriggerInputSchema>;

const policyEventTypes: ReadonlySet<string> = new Set(POLICY_AUTOMATION_EVENT_TYPES);

/**
 * The list rules both hosts share (count and per-kind caps, unique ids, one
 * event per type). Exported for the flow document, whose trigger items carry
 * host fields of their own (validators/flows.ts).
 */
export function refineJobTriggerList(
  triggers: ReadonlyArray<JobTriggerInput>,
  ctx: z.RefinementCtx,
  host: JobTriggerHost,
  maxTriggers: number,
): void {
  if (triggers.length > maxTriggers) {
    ctx.addIssue({
      code: 'custom',
      message: `at most ${maxTriggers} trigger${maxTriggers === 1 ? '' : 's'} allowed`,
      params: { reason: 'trigger_limit' },
    });
  }
  const ids = new Set<string>();
  const eventTypes = new Set<string>();
  let schedules = 0;
  let webhooks = 0;
  triggers.forEach((trigger, index) => {
    if (trigger.id !== undefined) {
      const key = trigger.id.toLowerCase();
      if (ids.has(key)) {
        ctx.addIssue({ code: 'custom', path: [index, 'id'], message: 'trigger ids must be unique' });
      }
      ids.add(key);
    }
    if (trigger.kind === 'schedule') {
      schedules += 1;
      if (schedules > MAX_SCHEDULE_TRIGGERS) {
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: `at most ${MAX_SCHEDULE_TRIGGERS} schedule triggers allowed`,
          params: { reason: 'trigger_limit' },
        });
      }
    } else if (trigger.kind === 'event') {
      if (eventTypes.has(trigger.eventType)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'eventType'],
          message: `only one trigger per event type (${trigger.eventType})`,
        });
      }
      eventTypes.add(trigger.eventType);
      if (host === 'config_policy') {
        if (!policyEventTypes.has(trigger.eventType)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'eventType'],
            message: `eventType must be one of ${POLICY_AUTOMATION_EVENT_TYPES.join(', ')}`,
          });
        }
        if (trigger.filter !== undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'filter'],
            message: 'a configuration policy automation event trigger takes no filter',
          });
        }
      }
    } else {
      webhooks += 1;
      if (host !== 'flow') {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'kind'],
          message: 'webhook triggers are available on flows only',
        });
      } else if (webhooks > 1) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'kind'],
          message: 'at most one webhook trigger allowed',
          params: { reason: 'trigger_limit' },
        });
      }
    }
  });
}

/** A stored trigger list for `host`: 0 to `maxTriggers` (default and ceiling {@link MAX_TRIGGERS}). */
export function jobTriggerListSchema(host: JobTriggerHost, maxTriggers: number = MAX_TRIGGERS): z.ZodType<JobTrigger[]> {
  const max = Math.min(maxTriggers, MAX_TRIGGERS);
  return z.array(jobTriggerSchema).superRefine((triggers, ctx) => refineJobTriggerList(triggers, ctx, host, max));
}

/** A trigger list as a caller sends it: the same rules, `id` optional. */
export function jobTriggerInputListSchema(host: JobTriggerHost, maxTriggers: number = MAX_TRIGGERS): z.ZodType<JobTriggerInput[]> {
  const max = Math.min(maxTriggers, MAX_TRIGGERS);
  return z.array(jobTriggerInputSchema).superRefine((triggers, ctx) => refineJobTriggerList(triggers, ctx, host, max));
}

/** True when a Zod issue from a trigger list schema is a count limit (too many triggers, schedules or webhooks). */
export function isJobTriggerLimitIssue(issue: z.ZodIssue): boolean {
  return issue.code === 'custom'
    && (issue as z.ZodIssue & { params?: { reason?: unknown } }).params?.reason === 'trigger_limit';
}
