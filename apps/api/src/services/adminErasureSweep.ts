import { offerEach } from '../jobs/offerEach';
import { enqueueTenantErasure } from '../jobs/tenantErasure';
import { closeLapsedErasures, listAdminErasuresToOffer, nothingDeletedNote } from './orgJobRequests';
import { captureException } from './sentry';

/**
 * Erasure requests, on each offboarding sweep.
 *
 * An organization that a platform admin confirmed for erasure is usually live,
 * so nothing about the organization itself calls for the erasure: the request is
 * all there is. One whose job is gone is offered to the queue under its own id.
 * The worker claims it once and checks it again before it deletes anything
 * (jobs/tenantErasure.ts).
 *
 * A confirmation is good for 24 hours (ORG_JOB_REQUEST_TTL_MS). A request that
 * was not started by then, or that was started and gives no sign of life, is
 * closed and reported to the operators, and a person must confirm again. It is
 * never carried out late, and never taken up a second time. The system's own requests are closed in
 * the same way without a report: the sweep that wrote them writes new ones.
 */
export async function sweepAdminErasures(): Promise<{ offered: number; lapsed: number }> {
  let lapsed = 0;
  try {
    lapsed = await closeLapsed();
  } catch (error) {
    // The requests that are still good do not depend on it; a lapsed one is never among them.
    console.error('[adminErasureSweep] could not close the lapsed requests; the next pass tries again:', error);
    captureException(error);
  }

  const open = await listAdminErasuresToOffer();
  // A job that waits or runs is reused; only a missing or spent one is replaced.
  const offered = await offerEach('adminErasureSweep', open, ({ id, subjectOrgId }) =>
    enqueueTenantErasure({ orgId: subjectOrgId, requestId: id, source: 'platform_admin' }));
  return { offered, lapsed };
}

async function closeLapsed(): Promise<number> {
  const lapsed = await closeLapsedErasures();
  for (const request of lapsed) {
    const what = `the erasure of organization ${request.subjectOrgId} (request ${request.id})`;
    if (request.basis !== 'platform_admin' || !request.organizationExists) {
      console.log(`[adminErasureSweep] closed ${what}: ${request.organizationExists ? 'it lapsed' : 'the organization is erased already'}`);
      continue;
    }
    const message = request.started
      ? `[adminErasureSweep] ${what} started and did not end; the organization may be partly erased. Confirm it again to finish it.`
      : `[adminErasureSweep] ${what} was confirmed on ${request.createdAt.toISOString()} and never ran; ${await nothingDeletedNote(request.subjectOrgId)}. Confirm it again if it is still wanted.`;
    console.error(message);
    captureException(new Error(message));
  }
  return lapsed.length;
}
