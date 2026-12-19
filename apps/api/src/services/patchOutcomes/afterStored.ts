import type { BrokenInstallChange } from './brokenInstalls';
import type { StoredOutcome } from './ingest';

/**
 * What a result owes once its transaction has committed (#14129, plan W2a Tasks 4 and 7): events,
 * the "App missing after update" alert, and its resolution. Called by the three outcome result
 * handlers with the rows that call stored and the broken-install records it changed. Never throws.
 */
export type AfterOutcomesStoredInput = {
  orgId: string;
  siteId: string | null;
  deviceId: string;
  outcomes: StoredOutcome[];
  changes: BrokenInstallChange[];
};

export async function afterOutcomesStored(_input: AfterOutcomesStoredInput): Promise<void> {
  // Filled in by Tasks 6 and 7.
}
