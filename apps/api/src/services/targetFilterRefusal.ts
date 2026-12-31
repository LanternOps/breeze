/**
 * A filter target (`{ type: 'filter', filter }`) of a Job, a flow step or a
 * deployment that matches on a field the device reports about itself.
 *
 * Such a filter never selects the devices something is RUN on: the device's own
 * agent reports the value, so the device would decide by its own report whether
 * it is a target. The run refuses it (`deploymentTargetResolver.ts`); this
 * module gives the save and enable checks the same answer, from the same field
 * list (`EXECUTION_REFUSED_AGENT_FIELDS` in `filterEngine.ts`, read through
 * `inlineFilterHasExecutionRefusedFields`), and holds the one text that says why.
 */
import { isUnchangedStoredRule, parseGroupFilterShape, storedRuleTooDeep } from './deviceGroupFilterShape';
import { inlineFilterHasExecutionRefusedFields } from './executionTargetGating';

/** Why a filter on these fields selects no device to run on, and what to use instead. */
export function refusedFilterFieldsReason(fields: readonly string[]): string {
  return `This filter target was refused because it matches on field(s) the device reports about itself (${fields.join(', ')}), `
    + 'so a device could decide by its own report whether it is a target. Use other fields, such as site or operating system, '
    + 'or choose a device group instead (a group with such rules runs on the devices you admit).';
}

function filterOfTarget(target: unknown): unknown {
  const t = target as { type?: unknown; filter?: unknown } | null | undefined;
  return typeof t === 'object' && t !== null && t.type === 'filter' ? t.filter : undefined;
}

/** The fields of a filter target that a run refuses, in filter order; empty for every other target and for a filter that cannot be read. */
export function refusedTargetFilterFields(target: unknown): string[] {
  const filter = filterOfTarget(target);
  if (filter === undefined || storedRuleTooDeep(filter)) return [];
  const shape = parseGroupFilterShape(filter);
  return shape.ok ? inlineFilterHasExecutionRefusedFields(shape.filter) : [];
}

/** Whether both are filter targets with the same filter. */
export function sameTargetFilter(sent: unknown, stored: unknown): boolean {
  const a = filterOfTarget(sent);
  const b = filterOfTarget(stored);
  return a !== undefined && b !== undefined && isUnchangedStoredRule(a, b);
}

export const TARGET_FILTER_REFUSED = 'TARGET_FILTER_REFUSED';

export type JobTargetFilterCheck =
  /** With `warnings`: the stored filter was sent back unchanged; the Job runs on no device until it changes. */
  | { ok: true; warnings?: undefined; fields?: undefined }
  | { ok: true; warnings: string[]; fields: string[] }
  | { ok: false; error: string; code: typeof TARGET_FILTER_REFUSED; fields: string[] };

/**
 * May this save store, or turn on, a Job with this filter target? A new or
 * changed filter on such a field is refused, and so is turning a Job on that
 * has one. Anything else about a Job that already has one stays editable.
 */
export function checkJobTargetFilter(input: {
  /** The target in the request; undefined when the save does not touch it. */
  sent: unknown;
  /** The target stored now; undefined for a new Job. */
  stored: unknown;
  /** The save turns the Job on. */
  turnsOn: boolean;
}): JobTargetFilterCheck {
  const { sent, stored, turnsOn } = input;
  const fields = refusedTargetFilterFields(sent === undefined ? stored : sent);
  if (fields.length === 0) return { ok: true };
  const reason = refusedFilterFieldsReason(fields);
  if (turnsOn || (sent !== undefined && !sameTargetFilter(sent, stored))) {
    return { ok: false, error: reason, code: TARGET_FILTER_REFUSED, fields };
  }
  return sent === undefined ? { ok: true } : { ok: true, warnings: [reason], fields };
}
