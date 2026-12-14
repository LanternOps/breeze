import type { StepUpRequiredError, StepUpRefusalReason } from './authenticatorAssurance';

type AssuranceLevel = StepUpRequiredError['requiredLevel'];

/**
 * The 403 body for a step-up refusal (#13278). `reason` is additive and only
 * present when the error carries one, so older clients see the same shape as
 * before. Structural input on purpose: lives apart from authenticatorAssurance
 * so route tests that mock that module keep working.
 */
export function stepUpRequiredBody(err: { requiredLevel: AssuranceLevel; reason?: StepUpRefusalReason }): {
  error: 'step_up_required';
  requiredLevel: AssuranceLevel;
  reason?: StepUpRefusalReason;
} {
  return {
    error: 'step_up_required',
    requiredLevel: err.requiredLevel,
    ...(err.reason ? { reason: err.reason } : {}),
  };
}
