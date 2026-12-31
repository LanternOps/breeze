/**
 * The "Check now" probe for one discovered asset, shared by
 * POST /discovery/assets/:id/probe and the AI tool `probe_network_asset`
 * (full-control W09, #6779).
 *
 * Two calls, because the pending stamp must COMMIT before the wait (#14322): the
 * agent's result is written by another transaction, which cannot see a stamp that
 * is not committed, matches no row and is lost.
 *
 *   - `stampAssetProbe` runs in the short transaction in which the caller resolved
 *     the asset inside its org and site ceiling (resolveAssetForMutation, or the
 *     tool's own scope gate). Nothing here decides who may probe.
 *   - `runStampedProbe` runs after that commit, with NO transaction held; it opens
 *     its own short ones through `inDb`.
 *
 *   2. require ip_address and site_id
 *   3. refuse a second in-flight probe (409 PROBE_IN_FLIGHT)
 *   4. pick a site-strict executor (409 NO_AGENT_IN_SITE)
 *   5. stamp pending + last_probe_ref, THEN dispatch — never the other way
 *      round, or a fast agent's result arrives before the row it must match
 *   6. wait up to 8 s, then answer 200 or 202
 */
import { and, eq, isNull, lt, ne, or } from 'drizzle-orm';
import { db, runOutsideDbContext } from '../db';
import { discoveredAssets } from '../db/schema';
import { loadAssetSiteId, selectNetworkExecutor } from './networkExecutorSelection';
import { dispatchCommandToAgent } from './agentCommandRelay';
import {
  applyProbeResult,
  awaitProbeResult,
  buildProbeCommandId,
  PROBE_IN_FLIGHT_MS,
  PROBE_WAIT_MS,
  type ProbeDbPhase,
} from './assetProbe';
import { deriveReachability } from './assetReachability';
import { loadReachabilityInputs } from './assetReachabilityLoader';

export type ProbeAsset = typeof discoveredAssets.$inferSelect;

export type AssetProbeResponse = { status: 200 | 202 | 409 | 422; body: Record<string, unknown> };

async function reachabilityFor(assetId: string) {
  const input = (await loadReachabilityInputs([assetId])).get(assetId);
  return input ? deriveReachability(input) : null;
}

export type StampedProbe = {
  assetId: string;
  ipAddress: string;
  siteId: string;
  agentId: string;
  commandId: string;
  startedAt: Date;
};

const inFlight = (): AssetProbeResponse =>
  ({ status: 409, body: { error: 'A probe is already running for this asset', code: 'PROBE_IN_FLIGHT' } });

/** Steps 2 to 5a: every check, then the pending stamp. */
export async function stampAssetProbe(asset: ProbeAsset): Promise<{ refused: AssetProbeResponse } | { probe: StampedProbe }> {
  // 2. A probe needs somewhere to send a ping from and somewhere to send it to.
  if (!asset.ipAddress) {
    return { refused: { status: 422, body: { error: 'This asset has no IP address to probe', code: 'ASSET_NO_IP' } } };
  }
  const siteId = await loadAssetSiteId(asset.orgId, asset.id);
  if (!siteId) {
    return { refused: { status: 422, body: { error: 'This asset has no site, so no agent can be chosen to probe it', code: 'ASSET_NO_SITE' } } };
  }

  // 3. One in-flight probe per asset (spec §5 rate limit). A stale pending is
  //    not in flight — deriveReachability already reads it as failed.
  if (
    asset.lastProbeStatus === 'pending'
    && asset.lastProbeAt
    && Date.now() - new Date(asset.lastProbeAt).getTime() < PROBE_IN_FLIGHT_MS
  ) {
    return { refused: inFlight() };
  }

  // 4. Site-strict executor. No org-wide fallback for asset-bound work.
  const pick = await selectNetworkExecutor({ orgId: asset.orgId, siteId, targetIp: asset.ipAddress });
  if ('error' in pick) {
    return { refused: { status: 409, body: { error: 'No online agent in this asset’s site', code: 'NO_AGENT_IN_SITE' } } };
  }

  // 5. Stamp BEFORE dispatch. A local switch can answer in single-digit
  //    milliseconds; if the stamp landed after the send, applyProbeResult's
  //    CAS would find no pending row and drop a perfectly good result.
  //    The in-flight rule again, on the stored row: of two clicks at the same
  //    moment, the second waits here for the first and then matches nothing.
  const commandId = buildProbeCommandId(asset.id);
  const startedAt = new Date();
  const stamped = await db
    .update(discoveredAssets)
    .set({
      lastProbeAt: startedAt,
      lastProbeStatus: 'pending',
      lastProbeRef: commandId,
      lastProbeResponseMs: null,
      updatedAt: startedAt,
    })
    .where(and(
      eq(discoveredAssets.id, asset.id),
      eq(discoveredAssets.orgId, asset.orgId),
      or(
        isNull(discoveredAssets.lastProbeStatus),
        ne(discoveredAssets.lastProbeStatus, 'pending'),
        isNull(discoveredAssets.lastProbeAt),
        lt(discoveredAssets.lastProbeAt, new Date(startedAt.getTime() - PROBE_IN_FLIGHT_MS)),
      ),
    ))
    .returning({ id: discoveredAssets.id });
  if (stamped.length === 0) return { refused: inFlight() };

  return {
    probe: { assetId: asset.id, ipAddress: String(asset.ipAddress), siteId, agentId: pick.agentId, commandId, startedAt },
  };
}

/** Steps 5b and 6: send, wait, answer. Call it after the stamp has committed. */
export async function runStampedProbe(probe: StampedProbe, inDb: ProbeDbPhase): Promise<AssetProbeResponse> {
  const { assetId, ipAddress, siteId, agentId, commandId, startedAt } = probe;
  const reachability = () => inDb(() => reachabilityFor(assetId));
  const waiting = awaitProbeResult(commandId, PROBE_WAIT_MS, inDb);
  // The relay refuses to run inside a held DB context (#4142). The send touches
  // no database.
  const outcome = await runOutsideDbContext(() => dispatchCommandToAgent(
    agentId,
    {
      id: commandId,
      type: 'network_ping',
      payload: {
        target: ipAddress,
        timeout: 5,
        count: 3,
        // Read back by recordOrphanedResultExpectation on the instance that
        // owns the agent socket (spec §5 correlation). The agent ignores both.
        probeAssetId: assetId,
        probeSiteId: siteId,
      },
    },
    { priority: 'probe' },
  ));

  if (outcome.status !== 'sent') {
    // The agent went away between the pick and the send. Close the probe out
    // now rather than leaving a pending stamp to time out in two minutes.
    //
    // `outcome.message` is the ONLY place the real cause exists: relay seal
    // and enqueue failures put `relay … failed: <err>` there, and
    // services/agentCommandRelay.ts logs nothing of its own. Dropping it
    // would lose the diagnosis entirely — not in the response, not in the
    // logs, not in Sentry.
    const dispatchError = 'message' in outcome && outcome.message
      ? `dispatch ${outcome.status}: ${outcome.message}`
      : `dispatch ${outcome.status}`;
    console.warn(`[AssetProbe] Dispatch of ${commandId} to agent ${agentId} did not send: ${dispatchError}`);

    const applied = await inDb(() => applyProbeResult({
      commandId,
      assetId,
      expectedIp: ipAddress,
      expectedSiteId: siteId,
      status: 'failed',
      responseMs: null,
      error: dispatchError,
    }));
    // `indeterminate` says nothing about execution — the frame may have gone
    // out anyway, and the genuine result may already have landed on the WS
    // path and cleared the pending stamp. When the CAS finds no row, our
    // locally-assumed 'failed' is NOT the truth: report the derived state
    // instead of a response body that contradicts its own reachability
    // block.
    const derived = await reachability();
    if (!applied) {
      console.warn(
        `[AssetProbe] Dispatch-failure stamp for ${commandId} did not correlate `
        + '(a real result landed first, or the asset moved); reporting the derived state instead.'
      );
    }
    return {
      status: applied ? 200 : 202,
      body: {
        probe: applied
          ? { state: 'failed', responseMs: null, observedAt: startedAt.toISOString(), agentId, error: dispatchError }
          : { state: 'pending', responseMs: null, observedAt: startedAt.toISOString(), agentId, error: dispatchError },
        reachability: derived,
      },
    };
  }

  const result = await waiting;
  if (!result) {
    // Spec §5.4 — the late result is written by the agentWs handler; the page
    // re-fetches the asset every 3 s for up to 60 s while pending.
    return {
      status: 202,
      body: {
        probe: { state: 'pending', responseMs: null, observedAt: startedAt.toISOString(), agentId },
        reachability: await reachability(),
      },
    };
  }

  return {
    status: 200,
    body: {
      probe: {
        state: result.status,
        responseMs: result.responseMs,
        observedAt: startedAt.toISOString(),
        agentId,
        error: result.error,
      },
      reachability: await reachability(),
    },
  };
}
