/**
 * Send a saved change of a DNS policy to the provider.
 *
 * The job is queued after the change has committed. Queued before, a fast worker
 * could find no policy, or read its old list; and a request would keep its
 * transaction open while Redis is away. If the job is lost, or cannot be queued,
 * the policy is still `pending`, and the regular DNS sync sends it (every 15
 * minutes, jobs/dnsSyncJob.ts). So the change is on its way in either case.
 */
import { runAfterDbContextCommit } from '../db';
import { schedulePolicySync } from '../jobs/dnsSyncJob';
import { captureException } from './sentry';

export function syncDnsPolicyAfterCommit(policyId: string, addedDomains: string[]): void {
  runAfterDbContextCommit('dns.policySync', () =>
    schedulePolicySync(policyId, { add: addedDomains }).catch((error: unknown) => {
      console.error(`[dns-security] Sync of policy ${policyId} was not queued; the regular sync will send its changes:`, error);
      captureException(error);
    }));
}
