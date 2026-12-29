/**
 * W08 — per-instance pacing for agent WebSocket upgrades.
 *
 * TokenBucket bounds the accept RATE; SetupSlots bounds how many upgrades are
 * between admission and the end of `onOpen` at once (auth transaction,
 * markOnline, device load, presence lease — routes/agentWs.ts). A burst of
 * rate-admitted upgrades can otherwise start more transactions than the pool
 * has slots before the level controller reacts.
 *
 * Both are process-local by design: each API instance protects its own loop
 * and pool (spec W1c "per instance").
 */
export class TokenBucket {
  private tokens: number;
  private lastMs: number;

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.tokens = burst;
    this.lastMs = now();
  }

  /** Refill, clamp to the scaled capacity, then take one token if available. */
  tryTake(scale: number): boolean {
    this.refill(scale);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /** Give back one token (never above the scaled capacity). */
  refund(scale: number): void {
    this.refill(scale);
    this.tokens = Math.min(Math.max(1, this.burst * scale), this.tokens + 1);
  }

  available(scale: number): number {
    this.refill(scale);
    return this.tokens;
  }

  private refill(scale: number): void {
    const nowMs = this.now();
    const capacity = Math.max(1, this.burst * scale);
    this.tokens = Math.min(capacity, this.tokens + ((nowMs - this.lastMs) / 1000) * this.ratePerSec * scale);
    this.lastMs = nowMs;
  }
}

export interface WsSetupSlot {
  release(): void;
  /** Run `fn` once when the slot is released, whichever way; at once if it already is. */
  onRelease?(fn: () => void): void;
}

/** The Node socket under an upgrade request, as far as slot release needs it. */
export interface UpgradeSocket {
  readonly destroyed?: boolean;
  once(event: 'close', listener: () => void): unknown;
  off(event: 'close', listener: () => void): unknown;
}

/**
 * Return `slot` when the upgrade socket closes. An accepted upgrade whose
 * handshake the ws library then aborts (bad Sec-WebSocket-Key or Version, peer
 * gone) destroys the socket without running onOpen, onClose or onError, so
 * without this the slot would wait out the hold-limit backstop. Release is
 * idempotent: a socket that did open returns its slot when onOpen finishes,
 * and the later close changes nothing. Whichever way the slot is returned, the
 * close listener added here is removed with it, so none outlives the slot.
 */
export function releaseSetupSlotOnClose(slot: WsSetupSlot, socket: UpgradeSocket | null | undefined): void {
  if (!socket || typeof socket.once !== 'function' || typeof socket.off !== 'function') return;
  if (socket.destroyed) {
    slot.release();
    return;
  }
  const onClose = () => slot.release();
  socket.once('close', onClose);
  slot.onRelease?.(() => socket.off('close', onClose));
}

export class SetupSlots {
  private count = 0;

  constructor(
    private readonly max: number,
    private readonly holdLimitMs = 30_000,
  ) {}

  get inFlight(): number {
    return this.count;
  }

  tryAcquire(): WsSetupSlot | null {
    if (this.count >= this.max) return null;
    this.count += 1;
    let released = false;
    // Backstop: a slot handed to WS handlers that never run must not be lost
    // forever. Normally returned sooner: when onOpen finishes, or when the
    // upgrade socket closes (releaseSetupSlotOnClose).
    const timer = setTimeout(() => slot.release(), this.holdLimitMs);
    timer.unref?.();
    const onRelease: Array<() => void> = [];
    const slot: WsSetupSlot = {
      release: () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        this.count -= 1;
        for (const fn of onRelease.splice(0)) fn();
      },
      onRelease: (fn) => {
        if (released) fn();
        else onRelease.push(fn);
      },
    };
    return slot;
  }
}
