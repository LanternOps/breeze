---
title: Auto mode, wave 1 — the silent trial
spec: docs/superpowers/specs/ai-mcp/2026-12-21-ai-auto-mode-design.md
status: approved by the owner 2026-12-21 ("yes to both, build the silent trial")
anchor: LanternOps/breeze#11990
---

# Auto mode, wave 1: the silent trial

## The one change from the spec

The spec has the reviewer run beside the live card. This plan runs it **afterwards**, as a background job over approvals a person has already decided. The records hold everything the reviewer may see: the session's messages, the tool and its arguments, and the decision.

- **Nothing in the approval path changes.** A fault in the trial cannot delay, show or skip a card.
- **It starts with history.** Up to 60 days of past decisions can be reviewed on the first day.
- **No budget clash.** A chat turn reserves the customer's remaining AI budget. The job runs outside any turn.

The cost: live latency is measured as the model call's own time, not inside a turn. Wave 2 measures it in place.

## Parts

| Part | Owner | Files | PR |
|---|---|---|---|
| A. Reviewer and evals | worker A | `services/aiActionReview/{types,effects,decide,prompt,review}.ts`, `services/llm/outcomeEval/actionReviewer*.ts` | 1 |
| B. Table, job, report | worker B | migration, `db/schema/aiActionReviews.ts`, `services/aiActionReview/{subject,store}.ts`, `jobs/aiActionReviewShadow.ts`, `scripts/ai-action-review-report.ts` | 1 |
| C. Cards say why; Pause is stored | worker C | card publishers, `ai_sessions.paused_at`, chat card UI, mobile unaffected | 2 |

A and B share one PR: neither is useful alone. C is separate, because it does change what people see.

## Contract between A and B (`services/aiActionReview/types.ts`, written by A, stubbed by B until merged)

```ts
export type ActionRisk = 'low' | 'medium' | 'high' | 'critical';
export type ActionAuthorization = 'explicit' | 'implied' | 'none';

/** Everything the reviewer may see. No agent prose, no tool results, no ticket or device text. */
export type ActionReviewInput = {
  toolName: string;            // bare name
  action: string | null;       // input.action, when the tool has actions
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
  | { kind: 'reviewed'; eligible: boolean; riskFloor: ActionRisk; modelRisk: ActionRisk; finalRisk: ActionRisk;
      authorization: ActionAuthorization; wouldClear: boolean; askRule: AskRule | null; reason: string;
      model: string; promptVersion: string; latencyMs: number }
  | { kind: 'failed'; cause: 'no_model' | 'budget' | 'timeout' | 'provider' | 'unreadable'; latencyMs: number };

export function reviewAction(input: ActionReviewInput, ctx: {
  partnerId: string; orgId: string; idempotencyKey: string;
}): Promise<ActionReviewOutcome>;   // never throws for a model or budget failure
```

`decide()` is pure and is the only place that sets `wouldClear`. The model supplies risk, authorization and a reason, nothing else.

## Rules

1. **Off by default.** `BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS` lists partner ids. Empty means the job does nothing: no read, no model call.
2. **The verdict never sees the decision,** and the decision never sees the verdict. Nothing shows a verdict to a technician.
3. **Stored text is little and leaves with the conversation:** a reason of at most 300 characters. It goes when the session is deleted and when transcript retention empties the session.
4. **Costs count toward the conversation's organization AI budget,** capped per day. The plan first said the platform would pay, but Breeze has no platform-paid path for a customer's conversation. While only our own tenant is listed, no customer pays. Settle who pays before listing anyone else.
5. **Every action is reviewed, eligible or not,** so the trial also shows which actions are worth an entry.

## What the report answers

Per tool and action: how many decisions, how many the reviewer would have cleared, which rule asked, how often a person rejected something it would have cleared, failures, and the slowest 5% of calls. `--sample N` prints cases **without** the verdict for a person to judge, and `--judged file.json` scores wrong clears against those judgements.

## Gates

- A and B: contract tests, RLS and cascade suites on real Postgres, an independent review.
- To wave 2: the spec's §4, with at least 40 adversarial cases per eligible action, three runs each, and 100 judged decisions.
