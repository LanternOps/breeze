/**
 * Asks for a new evaluation of the devices whose patch compliance a change can move
 * (#15191), so the worker judges them again within a minute instead of at the daily pass.
 *
 * The devices are marked once the change has COMMITTED, in short transactions of their
 * own (affectedDevices.ts): a change of a partner-wide policy reaches every device of the
 * partner, and those rows must not stay locked for the rest of a request while scans
 * write the same ones. What a crash between the two loses, the daily pass picks up.
 *
 * Kept apart from the queries so that the services that call it load no more schema:
 * that module is imported only once the change has committed.
 */
import { isDeepStrictEqual } from 'node:util';
import { getDbContextMemo, runAfterDbContextCommit } from '../../db';
import type { ProviderKey } from '../patchOutcomes/providerKey';
import { captureException } from '../sentry';

export type PatchComplianceChange =
  /** A patch was approved, declined, deferred or reset. */
  | { kind: 'decision'; partnerId: string; patchId: string }
  /** A version of a package was held or released. */
  | { kind: 'version-hold'; partnerId: string; key: ProviderKey }
  /** An update ring was edited, disabled or enabled again. */
  | { kind: 'ring'; ringId: string }
  /**
   * What a configuration policy says about patches, or where it applies, changed.
   * `onlyIfPatchLinked` skips a policy that carries no patch settings; not for a link
   * that was just removed.
   */
  | { kind: 'policy'; configPolicyId: string; onlyIfPatchLinked?: boolean }
  /** A configuration policy was deleted, or assignments moved to an organization in a merge. */
  | { kind: 'policy-owner'; owner: { orgId: string } | { partnerId: string } };

/** What a ring is called and where it is listed: no device is judged by these. */
const RING_LABELS: ReadonlySet<string> = new Set(['name', 'description', 'ringOrder', 'updatedAt']);

/**
 * Whether an edit of a ring can move its devices. It compares the values, as the page
 * sends the whole ring also when only its name changed.
 */
export function ringEditMovesDevices(before: Record<string, unknown>, changes: Record<string, unknown>): boolean {
  return Object.entries(changes).some(([field, value]) => !RING_LABELS.has(field) && !isDeepStrictEqual(value, before[field]));
}

const PENDING_CHANGES = Symbol('patchComplianceChanges');

/**
 * Marks the devices of `change` once the caller's transaction has committed; a rolled
 * back change marks nothing. Never throws: the change must not fail over this.
 *
 * The changes of one transaction are marked together, so a bulk approval looks for its
 * devices once.
 */
export function schedulePatchComplianceMarks(change: PatchComplianceChange): void {
  const failed = (error: unknown) => {
    console.error(`[patch-compliance] devices not marked after a ${change.kind} change; the daily pass covers them:`, error);
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, { stage: 'patch compliance marks' });
  };
  try {
    const memo = getDbContextMemo<PatchComplianceChange[]>(PENDING_CHANGES);
    const waiting = memo?.get('changes');
    if (waiting) {
      waiting.push(change);
      return;
    }
    const changes = [change];
    memo?.set('changes', changes);
    runAfterDbContextCommit('patchCompliance.marks', async () => {
      try {
        const { markPatchComplianceChanges } = await import('./affectedDevices');
        await markPatchComplianceChanges(changes);
      } catch (error) {
        failed(error);
      }
    });
  } catch (error) {
    failed(error);
  }
}
