import { z } from 'zod';
import { TICKET_DEVICE_WORK_GOAL_MAX, TICKET_DEVICE_WORK_GOAL_MIN } from '../types/ticketTriage';
import {
  TICKET_WORK_CHECKED_ITEM_MAX,
  TICKET_WORK_CHECKED_MAX_ITEMS,
  TICKET_WORK_CLAIM_MAX,
  TICKET_WORK_EVIDENCE_TOOL_MAX,
  TICKET_WORK_FINDINGS_MAX_ITEMS,
  TICKET_WORK_FINDING_BASES,
  TICKET_WORK_PROPOSED_NEXT_MAX,
  TICKET_WORK_SUMMARY_MAX,
  type TicketWorkFindings,
} from '../types/ticketWork';

/**
 * Every control/format codepoint (C0, DEL, C1, bidi overrides). The text ends
 * up in a ticket note a technician reads, so it may not carry one. Same rule
 * as the triage proposal validator (`./ticketTriage`).
 */
const CONTROL_OR_FORMAT = /\p{C}/gu;

/**
 * The raw length ceiling is checked first, so control-character padding
 * cannot dodge it; the minimum is re-checked after sanitizing, so a value of
 * only control characters or whitespace is not "non-empty".
 */
const sanitizedText = (min: number, max: number, label: string) => z.string()
  .max(max, { message: `${label} must be at most ${max} characters` })
  .transform((v) => v.replace(CONTROL_OR_FORMAT, '').trim())
  .refine((v) => v.length >= min, { message: `${label} must be at least ${min} characters` });

const findingSchema = z.object({
  claim: sanitizedText(1, TICKET_WORK_CLAIM_MAX, 'claim'),
  basis: z.enum(TICKET_WORK_FINDING_BASES),
  evidenceTool: sanitizedText(1, TICKET_WORK_EVIDENCE_TOOL_MAX, 'evidenceTool').optional(),
}).strict();

/** The `submit_ticket_findings` outcome-tool payload (#4176 W04). Strict at every level. */
export const ticketWorkFindingsSchema = z.object({
  summary: sanitizedText(1, TICKET_WORK_SUMMARY_MAX, 'summary'),
  checked: z.array(sanitizedText(1, TICKET_WORK_CHECKED_ITEM_MAX, 'checked item')).max(TICKET_WORK_CHECKED_MAX_ITEMS),
  findings: z.array(findingSchema).max(TICKET_WORK_FINDINGS_MAX_ITEMS),
  proposedNext: sanitizedText(1, TICKET_WORK_PROPOSED_NEXT_MAX, 'proposedNext').optional(),
}).strict().transform((v): TicketWorkFindings => v);

/** A technician-typed or triage-proposed goal: 5..500 characters after trim (W00 C3). */
export const ticketWorkGoalSchema = sanitizedText(TICKET_DEVICE_WORK_GOAL_MIN, TICKET_DEVICE_WORK_GOAL_MAX, 'goal');
