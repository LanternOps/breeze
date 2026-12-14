import { z } from 'zod';
import { AI_AGENT_KINDS } from '../types/aiAgents';
import { WISP_PROMOTION_LANES } from '../types/wispTrust';

/**
 * Body for the `manage_ai_agents:authorize_supervised_key` Tier-3 four-eyes
 * action intent — the only path that appends a colon key to an org row's
 * `ai_agents.actAssets.supervisedActionKeys` (P2-5, #4192).
 *
 * `opKey` is restricted to the colon form (`tool:action`) deliberately —
 * act-op keys (dot form, e.g. `manage_services.restart`) are outcome
 * evidence, never promotable.
 */
export const promoteSupervisedKeyRequestSchema = z.object({
  orgId: z.string().uuid(),
  kind: z.enum(AI_AGENT_KINDS),
  opKey: z.string().min(3).max(120).regex(/^[a-z0-9_]+:[a-z0-9_]+$/),
  lane: z.enum(WISP_PROMOTION_LANES).default('ordinary'),
}).strict();
export type PromoteSupervisedKeyRequest = z.infer<typeof promoteSupervisedKeyRequestSchema>;

/**
 * Body of `POST /graduation/revoke`. `kind` is optional and only disambiguates
 * an org that holds the same key under two agent kinds. `lane: 'wisp'` names a
 * Wisp-lane promotion and requires its `promotionId`; the ordinary lane takes
 * no `promotionId`.
 */
export const revokeSupervisedKeyRequestSchema = z.object({
  orgId: z.string().guid(),
  opKey: z.string().min(3).max(120).regex(/^[a-z0-9_]+:[a-z0-9_]+$/),
  kind: z.enum(AI_AGENT_KINDS).optional(),
  /** Operator-authored note. Recorded on the audit row, never on the agent policy. */
  reason: z.string().trim().min(1).max(500).optional(),
  lane: z.enum(WISP_PROMOTION_LANES).default('ordinary'),
  promotionId: z.string().uuid().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.lane === 'wisp' && value.promotionId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['promotionId'], message: 'promotionId is required for the wisp lane' });
  }
  if (value.lane === 'ordinary' && value.promotionId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['promotionId'], message: 'promotionId is only valid for the wisp lane' });
  }
});
export type RevokeSupervisedKeyRequest = z.infer<typeof revokeSupervisedKeyRequestSchema>;
