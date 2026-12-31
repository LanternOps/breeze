import { PATCH_OUTCOMES, type PatchOutcome } from '@breeze/shared';

/** True when `value` is one of the outcome vocabulary's words (spec §6.1). */
export function isPatchOutcome(value: unknown): value is PatchOutcome {
  return typeof value === 'string' && (PATCH_OUTCOMES as readonly string[]).includes(value);
}
