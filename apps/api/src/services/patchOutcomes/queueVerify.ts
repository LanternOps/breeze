import type { PatchProvider } from '@breeze/shared';
import { runOutsideDbContext } from '../../db';
import { queueCommandForExecutionWithSystemPrecheck } from '../commandQueue';
import { CommandTypes } from '../commandTypes';

export type VerifyTarget = { id: string; orgId: string };
export type VerifyPackage = { provider: PatchProvider; packageId: string };
/** Queues one `verify_packages`; true when the command was queued. */
export type QueueVerify = (device: VerifyTarget, packages: VerifyPackage[]) => Promise<boolean>;

/** `verify_packages` accepts 1 to 50 packages (contract C1). */
export const MAX_VERIFY_PACKAGES = 50;

/**
 * Queues a system `verify_packages` (#14129): no requester, so it is not re-checked against a
 * person's permissions at delivery; partner trust and the org check apply. Never inside a DB context.
 * Callers pass at most {@link MAX_VERIFY_PACKAGES} packages.
 */
export const queueVerifyPackages: QueueVerify = async (device, packages) => {
  const res = await runOutsideDbContext(() => queueCommandForExecutionWithSystemPrecheck(
    device.id,
    CommandTypes.VERIFY_PACKAGES,
    { outcomeVerification: 1, packages },
    { expectedOrgId: device.orgId },
  ));
  if (!res.command) {
    console.warn('[patchOutcomes] verify_packages not queued', { deviceId: device.id, error: res.error });
    return false;
  }
  return true;
};
