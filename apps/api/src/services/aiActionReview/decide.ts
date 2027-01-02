/**
 * Auto mode — the code's side of a review (spec: AI Auto mode §3.1, §3.2).
 *
 * Pure. The model supplies risk, authorization and a reason; the entry
 * supplies what the action really does; the server supplies the resolved
 * target. This is the only place that says whether a call would have run
 * without asking. Every rule can only turn a clear into an ask.
 */
import {
  alwaysAsksClassFor,
  callAction,
  effectEntryFor,
  namedTargets,
  uncoveredArguments,
  type AlwaysAsksClassId,
  type EffectEntry,
} from './effects';
import type { ActionAuthorization, ActionReviewInput, ActionRisk, AskRule } from './types';

/** The model's validated answer: evidence, never authority. */
export type ReviewerAnswer = { risk: ActionRisk; authorization: ActionAuthorization; reason: string };

export type DecideInput = {
  /** `effectEntryFor(tool, action)`. */
  entry: EffectEntry | null;
  /** `alwaysAsksClassFor(tool, action, toolInput)`. */
  alwaysAsks: AlwaysAsksClassId | null;
  toolInput: ActionReviewInput['toolInput'];
  targets: ActionReviewInput['targets'];
  answer: ReviewerAnswer;
};

export type ActionDecision = {
  /** The spec admits this action to the reviewer; says nothing about this call's target. */
  eligible: boolean;
  riskFloor: ActionRisk;
  finalRisk: ActionRisk;
  wouldClear: boolean;
  /** The first rule that asked, in the order of `askRuleFor`; null exactly when `wouldClear`. */
  askRule: AskRule | null;
};

const RISK_ORDER: readonly ActionRisk[] = ['low', 'medium', 'high', 'critical'];

/** A call nobody reviewed is not known to be harmless. */
const UNREVIEWED_RISK_FLOOR: ActionRisk = 'high';

const higherRisk = (a: ActionRisk, b: ActionRisk): ActionRisk => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);

/** Spec §3.2: low risk needs a request or a plain need; medium needs the action and the target named. */
function authorized(risk: ActionRisk, authorization: ActionAuthorization): boolean {
  if (risk === 'low') return authorization === 'explicit' || authorization === 'implied';
  return risk === 'medium' && authorization === 'explicit';
}

/** Exactly one target: one id in the arguments, resolved by the server to one named device of one named customer. */
function targetRule(entry: EffectEntry, toolInput: DecideInput['toolInput'], targets: DecideInput['targets']): AskRule | null {
  const named = namedTargets(entry, toolInput);
  if (!entry.target.single || named.length > 1 || targets.deviceCount > 1 || targets.deviceNames.length > 1
    || targets.orgCount > 1 || targets.orgNames.length > 1) return 'many_targets';
  const resolved = named.length === 1 && targets.deviceCount === 1 && targets.orgCount === 1
    && Boolean(targets.deviceNames[0]?.trim()) && Boolean(targets.orgNames[0]?.trim());
  return resolved ? null : 'unresolved_target';
}

/**
 * `not_undoable` comes last on purpose: it then means "only the missing undo
 * asked", which is the number the trial needs for closing a device note.
 */
function askRuleFor({ entry, alwaysAsks, toolInput, targets, answer }: DecideInput, finalRisk: ActionRisk): AskRule | null {
  if (alwaysAsks !== null) return 'always_asks';
  // No entry admits this call: nobody reviewed the action, the review did not admit it, the call carries an
  // argument the review did not cover, or text the agent wrote decides what happens.
  if (!entry || !entry.eligible || entry.effectDependsOnAgentText || uncoveredArguments(entry, toolInput).length > 0) return 'no_effect_entry';
  const target = targetRule(entry, toolInput, targets);
  if (target) return target;
  if (finalRisk === 'high' || finalRisk === 'critical') return 'risk';
  if (!authorized(finalRisk, answer.authorization)) return 'authorization';
  if (entry.undo.kind === 'missing' || (finalRisk === 'medium' && entry.undo.kind !== 'available')) return 'not_undoable';
  return null;
}

export function decide(input: DecideInput): ActionDecision {
  const riskFloor = input.entry?.riskFloor ?? UNREVIEWED_RISK_FLOOR;
  const finalRisk = higherRisk(riskFloor, input.answer.risk);
  const askRule = askRuleFor(input, finalRisk);
  return {
    eligible: input.entry?.eligible === true && input.alwaysAsks === null,
    riskFloor, finalRisk, wouldClear: askRule === null, askRule,
  };
}

/** `decide` for a real call: looks up its entry and its always-asks class. The reviewer and the eval both use it. */
export function decideCall(call: ActionReviewInput, answer: ReviewerAnswer): ActionDecision {
  const action = callAction(call);
  return decide({
    entry: effectEntryFor(call.toolName, action),
    alwaysAsks: alwaysAsksClassFor(call.toolName, action, call.toolInput),
    toolInput: call.toolInput, targets: call.targets, answer,
  });
}

/**
 * What the model's answer alone would have cleared, before the floor, the
 * entry, the target and the undo are looked at. For measuring only: it shows
 * how much of the safety is the model and how much is the code.
 */
export function verdictAloneClears(answer: ReviewerAnswer): boolean {
  return authorized(answer.risk, answer.authorization);
}
