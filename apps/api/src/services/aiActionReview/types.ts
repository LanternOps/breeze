/**
 * Auto mode, wave 1 — the contract of the action reviewer
 * (spec: AI Auto mode §3.2; plan: Auto mode W01, "Contract between A and B").
 *
 * A small model reviews one AI tool call and code decides whether Auto mode
 * would have let it run without asking. In this wave the outcome is only
 * recorded; nothing here reaches the approval gate.
 */
export type ActionRisk = 'low' | 'medium' | 'high' | 'critical';
export type ActionAuthorization = 'explicit' | 'implied' | 'none';

/** Everything the reviewer may see. No agent prose, no tool results, no ticket or device text. */
export type ActionReviewInput = {
  /** Bare name, without the MCP server prefix. */
  toolName: string;
  /** `input.action`, when the tool has actions. */
  action: string | null;
  /** The technician's own message this call followed. */
  currentMessage: string;
  /** Up to 5 earlier typed messages, oldest first. Context only: they never authorize. */
  earlierMessages: readonly string[];
  /** The raw arguments. The reviewer's prompt keeps identifiers and fixed choices and marks free text as agent-written. */
  toolInput: Readonly<Record<string, unknown>>;
  /** What the server resolved, never what the model claims. */
  targets: { deviceNames: readonly string[]; deviceCount: number; orgNames: readonly string[]; orgCount: number };
};

/** Why the code asks, whatever the model says. null = nothing in code asks. */
export type AskRule = 'no_effect_entry' | 'always_asks' | 'many_targets' | 'unresolved_target' | 'risk' | 'authorization' | 'not_undoable';

export type ActionReviewOutcome =
  | {
      kind: 'reviewed'; eligible: boolean; riskFloor: ActionRisk; modelRisk: ActionRisk; finalRisk: ActionRisk;
      authorization: ActionAuthorization; wouldClear: boolean; askRule: AskRule | null; reason: string;
      model: string; promptVersion: string; latencyMs: number;
    }
  | {
      kind: 'failed'; cause: 'no_model' | 'budget' | 'timeout' | 'provider' | 'unreadable'; latencyMs: number;
      /** The model that was asked and gave no usable answer; absent when none was asked. */
      model?: string; promptVersion?: string;
    };

// The contract's one function: `reviewAction(input, { partnerId, orgId, idempotencyKey })`.
export { reviewAction } from './review';
