/**
 * Test support: lease managers whose forwarding deadline really runs out, as
 * the Redis-backed one's does (20 s after the last renewal that succeeded). The
 * default test managers never expire.
 */
import type { RemoteWsSharedLeaseManager } from '../../services/remoteWsSharedLease';

const FORWARDING_MS = 20_000;

export interface ExpiringTestLeases {
  leases: RemoteWsSharedLeaseManager;
  /** Renewals started from now on wait until `release`. */
  hold(): void;
  release(): void;
  /** Renewals started from now on fail: another process owns the session. */
  lose(): void;
}

export function expiringTestLeases(base: RemoteWsSharedLeaseManager): ExpiringTestLeases {
  let gate: { promise: Promise<void>; open: () => void } | null = null;
  let lost = false;
  const leases: RemoteWsSharedLeaseManager = {
    ...base,
    acquire: async (kind, sessionId) => {
      const acquired = await base.acquire(kind, sessionId);
      if (acquired.ok) acquired.claim.safeForwardingUntilMonotonicMs = performance.now() + FORWARDING_MS;
      return acquired;
    },
    renew: async (claim) => {
      if (gate) await gate.promise;
      if (lost) throw new Error('remote websocket lease owner_mismatch');
      return { ...claim, safeForwardingUntilMonotonicMs: performance.now() + FORWARDING_MS };
    },
  };
  return {
    leases,
    hold: () => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => { open = resolve; });
      gate = { promise, open };
    },
    release: () => { gate?.open(); gate = null; },
    lose: () => { lost = true; },
  };
}
