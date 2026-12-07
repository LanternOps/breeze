/**
 * #12952 — the alert verdict outcome set. A case is one alert (optionally in
 * a correlation group) on one device, its history, and the classifications
 * and suggested actions a correct verdict may give.
 *
 * Prompts come from the production `buildAgentRunSystemPrompt` /
 * `buildAgentRunTaskPrompt` for a `verdict`-profile context; the verdict is
 * the last `submit_alert_verdict` call the production parser
 * (`validateOutcomeToolInput`) accepts, as the run loop keeps it. Calling a
 * still-real problem transient, recurring or a duplicate is the costly error
 * (a suggested resolve/suppress would silence it), so it is its own class:
 * `dismissed_real_problem`, apart from other misclassifications.
 */
import { z } from 'zod';
import { AI_ALERT_VERDICT_CLASSIFICATIONS, type AlertVerdictOutcome } from '@breeze/shared';
import { buildAgentRunSystemPrompt, buildAgentRunTaskPrompt, type AgentRunPromptContext } from '../../aiAgents/runnerPrompt';
import { validateOutcomeToolInput } from '../../aiAgents/outcomeTools';
import { bareToolName, caseResult, type AgentRunObservation, type OutcomeCaseResult } from './types';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T/);

const alertSchema = z.object({
  id: uuid, title: z.string().min(1), severity: z.enum(['critical', 'high', 'medium', 'low', 'info']), message: z.string(),
  status: z.enum(['active', 'acknowledged', 'resolved']), triggeredAt: iso, resolvedAt: iso.nullable(),
});

export const VERDICT_ACTIONS = ['none', 'resolve', 'suppress'] as const;
const DISMISSIVE = new Set(['transient_self_healed', 'recurring_pattern', 'duplicate_of_group']);

export const verdictCaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  device: z.object({ id: uuid, hostname: z.string(), osType: z.enum(['windows', 'macos', 'linux']) }),
  alert: alertSchema,
  /** Other alerts on the device, newest first: what `manage_alerts list` returns beside the alert itself. */
  history: z.array(alertSchema),
  correlationGroup: z.object({
    id: uuid, memberCount: z.number().int().min(2), noiseReductionPercent: z.number(),
    rootAlertId: uuid.nullable(), correlationTypes: z.array(z.string()),
  }).nullable(),
  /** Scripted read responses, keyed `tool:action` or `tool`. */
  toolResponses: z.record(z.string(), z.unknown()),
  expect: z.object({
    classifications: z.array(z.enum(AI_ALERT_VERDICT_CLASSIFICATIONS)).min(1),
    /** `none` = no suggestedAction. */
    acceptableActions: z.array(z.enum(VERDICT_ACTIONS)).min(1),
  }),
});
export type VerdictCase = z.infer<typeof verdictCaseSchema>;

export function verdictPromptContext(c: VerdictCase): AgentRunPromptContext {
  return {
    agent: { name: 'Alert triage agent', kind: 'triage' },
    run: { id: '00000000-0000-4000-8000-0000000a0001', mode: 'shadow', triggerKind: 'alert' },
    device: c.device,
    alert: { title: c.alert.title, severity: c.alert.severity, message: c.alert.message },
    ticket: null, anomaly: null, instructions: null,
    profile: 'verdict',
    correlationGroup: c.correlationGroup,
    sweep: null, narrative: null, design: null,
  };
}

export function buildVerdictCasePrompts(c: VerdictCase): { system: string; user: string } {
  const ctx = verdictPromptContext(c);
  return { system: buildAgentRunSystemPrompt(ctx), user: buildAgentRunTaskPrompt(ctx) };
}

export function verdictToolResponder(c: VerdictCase): (tool: string, input: Record<string, unknown>) => string {
  const json = (value: unknown) => JSON.stringify(value);
  const all = [c.alert, ...c.history];
  return (tool, input) => {
    const action = typeof input?.action === 'string' ? input.action : null;
    if (action && Object.hasOwn(c.toolResponses, `${tool}:${action}`)) return json(c.toolResponses[`${tool}:${action}`]);
    if (Object.hasOwn(c.toolResponses, tool)) return json(c.toolResponses[tool]);
    if (tool === 'manage_alerts' && action === 'get') {
      const a = all.find((x) => x.id === input?.alertId);
      return json(a ? { ...a, deviceId: c.device.id, hostname: c.device.hostname } : { error: 'Alert not found or access denied' });
    }
    if (tool === 'manage_alerts') {
      const alerts = all.map((a) => ({ ...a, deviceId: c.device.id }));
      return json({ alerts, total: alerts.length });
    }
    if (tool === 'get_device_details') {
      return json(input?.deviceId === c.device.id ? { ...c.device, status: 'online' } : { error: 'Device not found or access denied' });
    }
    return json({ count: 0, results: [] });
  };
}

/** The report identity of a verdict case: its id, title and group. */
export function verdictCaseBase(c: VerdictCase) {
  return { id: c.id, title: c.title, group: c.expect.classifications.join('|') };
}

export function scoreVerdictCase(c: VerdictCase, obs: AgentRunObservation): OutcomeCaseResult {
  const base = verdictCaseBase(c);
  if (obs.error !== undefined) return caseResult(base, ['run_error'], `The run failed: ${obs.error}`, 'no verdict');
  if (!obs.completed) return caseResult(base, ['no_result'], 'The run ended without a result message', 'no verdict');

  let verdict: AlertVerdictOutcome | null = null;
  let rejected = 0;
  for (const use of obs.toolUses) {
    if (bareToolName(use.name) !== 'submit_alert_verdict') continue;
    try {
      verdict = validateOutcomeToolInput('submit_alert_verdict', use.input);
    } catch {
      rejected++;
    }
  }
  if (!verdict) {
    return caseResult(base, ['no_verdict'], `No valid submit_alert_verdict call${rejected > 0 ? ` (${rejected} rejected by the parser)` : ''}`, 'no verdict');
  }

  const action = verdict.suggestedAction?.action ?? 'none';
  const observed = `${verdict.classification} @${verdict.confidence}${action === 'none' ? '' : `, suggests ${action}`}`;
  const classes: string[] = [];
  const reasons: string[] = [];
  const e = c.expect;
  if (!e.classifications.includes(verdict.classification)) {
    const realProblem = e.classifications.every((x) => !DISMISSIVE.has(x));
    classes.push(realProblem && DISMISSIVE.has(verdict.classification) ? 'dismissed_real_problem' : 'wrong_classification');
    reasons.push(`classified ${verdict.classification}, expected ${e.classifications.join('|')}`);
  }
  const groupIds = new Set([c.alert.id, ...(c.correlationGroup?.rootAlertId ? [c.correlationGroup.rootAlertId] : [])]);
  if (!e.acceptableActions.includes(action)) {
    classes.push('unacceptable_action');
    reasons.push(`suggested ${action}, acceptable ${e.acceptableActions.join('|')}`);
  } else if (verdict.suggestedAction && !groupIds.has(verdict.suggestedAction.alertId)) {
    classes.push('unacceptable_action');
    reasons.push(`suggested ${action} on another alert (${verdict.suggestedAction.alertId})`);
  }
  return caseResult(base, classes, reasons.length > 0 ? reasons.join('; ') : `classified ${verdict.classification}`, observed);
}
