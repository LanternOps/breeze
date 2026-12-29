/**
 * Wisp delegation W2 (#11085) — "Continue" for a device-troubleshooting run:
 * a fresh run seeded from a settled prior one (plan Decision 4; no in-place
 * resume). The launcher (specialistLaunchers.ts) calls `continuationOf` to
 * decide whether the prior run may be continued from here, and
 * `buildContinuationSeed` for the seed text (rendered by the pure
 * `renderContinuationSeed`, troubleshootProfile.ts).
 *
 * Reads in short system contexts; every read is pinned to the prior run's own
 * org, and `continuationOf` refuses a prior run of another org, device or
 * grant before anything of it is read into a seed.
 */
import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import {
  TROUBLESHOOT_MAX_CONTINUATION_CHAIN,
  renderContinuationSeed,
  type ContinuationStep,
} from '../aiAgents/troubleshootProfile';
import { loadRunContinuationSteps } from '../aiAgents/runContinuationSteps';

/** A prior run may be continued only once it has settled. */
const SETTLED = new Set(['completed', 'failed', 'awaiting_approval', 'cancelled']);

export type ContinuationRefusalDetail =
  | 'not_found' | 'not_troubleshooting' | 'other_org' | 'other_device' | 'other_grant' | 'not_settled' | 'chain_limit';

export type ContinuationCheck = { ok: true; chain: number } | { ok: false; detail: ContinuationRefusalDetail };

/** `wisp-specialist-continue-<fromRunId>-<chain>`: a second continuation of the same run replays the first. */
export function continuationDedupeKey(fromRunId: string, chain: number): string {
  return `wisp-specialist-continue-${fromRunId}-${chain}`;
}

const systemRead = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

function priorChain(triggerRef: unknown): number {
  const chain = ((triggerRef ?? null) as { continuation?: { chain?: unknown } } | null)?.continuation?.chain;
  return typeof chain === 'number' && Number.isInteger(chain) && chain > 0 ? chain : 0;
}

/**
 * May `fromRunId` be continued by a new run on (orgId, deviceId) under
 * grantId? `grantId` is absent only on the advisory precheck (which has no
 * grant); the launcher always passes it. On success, `chain` is the NEW run's.
 */
export async function continuationOf(args: {
  fromRunId: string;
  orgId: string;
  deviceId: string;
  grantId?: string;
}): Promise<ContinuationCheck> {
  const [prior] = await systemRead(() => db
    .select({
      id: aiAgentRuns.id,
      profile: aiAgentRuns.profile,
      orgId: aiAgentRuns.orgId,
      deviceId: aiAgentRuns.deviceId,
      grantId: aiAgentRuns.grantId,
      status: aiAgentRuns.status,
      triggerRef: aiAgentRuns.triggerRef,
    })
    .from(aiAgentRuns)
    .where(eq(aiAgentRuns.id, args.fromRunId))
    .limit(1));
  if (!prior) return { ok: false, detail: 'not_found' };
  // Org first: nothing about another org's run is reported beyond "not yours".
  if (prior.orgId !== args.orgId) return { ok: false, detail: 'other_org' };
  if (prior.profile !== 'device_troubleshooting') return { ok: false, detail: 'not_troubleshooting' };
  if (prior.deviceId !== args.deviceId) return { ok: false, detail: 'other_device' };
  if (args.grantId !== undefined && prior.grantId !== args.grantId) return { ok: false, detail: 'other_grant' };
  if (!SETTLED.has(prior.status)) return { ok: false, detail: 'not_settled' };
  const chain = priorChain(prior.triggerRef);
  if (chain >= TROUBLESHOOT_MAX_CONTINUATION_CHAIN) return { ok: false, detail: 'chain_limit' };
  return { ok: true, chain: chain + 1 };
}

/**
 * The seed for a continuation of `priorRunId` (already checked by
 * `continuationOf`): the prior summary and each step it proposed, with its
 * status and, once released, its outcome. The renderer describes each result
 * by structure and fits the whole to TROUBLESHOOT_CONTINUATION_SEED_MAX_BYTES.
 */
export async function buildContinuationSeed(priorRunId: string): Promise<string> {
  const { summary, steps } = await loadRunContinuationSteps(priorRunId);
  return renderContinuationSeed({
    fromRunId: priorRunId,
    summary,
    steps: steps.map(({ label, status, result, errorCode }): ContinuationStep => ({ label, status, result, errorCode })),
  });
}
