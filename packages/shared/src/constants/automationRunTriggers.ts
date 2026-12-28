/**
 * The trigger fields of the configuration-policy run list
 * (GET /configuration-policies/:id/automation-runs, #13838), shared so the API
 * serializer and the web history read the same shapes.
 *
 * Leaf module, no imports.
 */

/** One trigger's events on one UTC day: covered by a run, or dropped by the rate limit. */
export interface AutomationTriggerCounter {
  triggerKey: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  covered: number;
  dropped: number;
}

/**
 * `triggerCounters` of the run list: the last 7 UTC days, only days with a
 * non-zero count, newest first. `null` means unknown (no Redis), not zero.
 */
export type AutomationTriggerCounters = AutomationTriggerCounter[] | null;

/** The trigger that created a run; both null on runs from before multi-trigger items. */
export interface AutomationRunTriggerRef {
  triggerKind: string | null;
  triggerKey: string | null;
}
