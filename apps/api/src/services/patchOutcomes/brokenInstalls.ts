import type { ProviderKey } from './providerKey';
import type { StoredOutcome } from './ingest';
import type { PatchFinalizerExecutor } from '../patchJobFinalizer';

export type BrokenInstallChange = {
  recordId: string;
  orgId: string;
  deviceId: string;
  key: ProviderKey;
  change: 'opened' | 'opened_restored' | 'recovered';
  fromVersion: string | null;
  failedVersion: string | null;
};

export async function applyOutcomesToBrokenInstalls(
  _outcomes: readonly StoredOutcome[],
  _ctx: { orgId: string; deviceId: string },
  _executor: PatchFinalizerExecutor,
): Promise<BrokenInstallChange[]> {
  return []; // Task 5
}
