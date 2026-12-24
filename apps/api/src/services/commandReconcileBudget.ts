/**
 * The budgets of command reconcile (#14621, spec §5.6), per API process and
 * separate from connection admission: reconcile never takes a WebSocket setup
 * slot and never holds up a connect.
 *
 * One agent cannot use up what the others need. Its asks have a bucket of their
 * own that outlives its connections, so an agent that keeps reconnecting stops
 * at a few a minute. Its re-sends are made one after the other, so it has one
 * place in the queue for them, however many it is owed.
 */

/** Tokens at a fixed rate, up to `burst` of them. Time is this process's monotonic clock. */
export class TokenBucket {
  private tokens: number;
  private at: number;

  constructor(private readonly perSecond: number, private readonly burst: number, private readonly now: () => number = () => performance.now()) {
    this.tokens = burst;
    this.at = now();
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1_000) * this.perSecond);
    this.at = now;
  }

  tryTake(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** How long until the next token. */
  waitMs(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) / this.perSecond) * 1_000);
  }

  get full(): boolean {
    this.refill();
    return this.tokens >= this.burst;
  }
}

export const RECONCILE_ASKS_PER_SECOND = 20;
export const RECONCILE_ASK_BURST = 50;
/** An ask over the budget is put off by a random time up to this. The rows stay `sent`, so nothing is lost by waiting. */
export const RECONCILE_ASK_MAX_DEFER_MS = 60_000;
/** One agent's asks across all its connections here: a burst, then one every 12 s. */
export const RECONCILE_ASKS_PER_AGENT = 5;
const AGENT_ASKS_PER_SECOND = RECONCILE_ASKS_PER_AGENT / 60;
export const RECONCILE_RESENDS_PER_SECOND = 10;
/**
 * A re-send whose eligibility could not be read is tried again on the same
 * connection after this long, up to twice that at random, and the wait doubles
 * each time up to the maximum, for as long as the command has time left.
 */
export const RECONCILE_RECHECK_MIN_MS = 15_000;
export const RECONCILE_RECHECK_MAX_MS = 10 * 60_000;

export class AskBudget {
  private readonly all: TokenBucket;
  private readonly agents = new Map<string, TokenBucket>();

  constructor(private readonly now?: () => number) {
    this.all = new TokenBucket(RECONCILE_ASKS_PER_SECOND, RECONCILE_ASK_BURST, now);
  }

  /** Whether the agent may be asked now. A refusal takes nothing, neither from the agent nor from the rest. */
  tryTake(agentId: string): boolean {
    const own = this.agents.get(agentId) ?? new TokenBucket(AGENT_ASKS_PER_SECOND, RECONCILE_ASKS_PER_AGENT, this.now);
    if (own.waitMs() > 0 || this.all.waitMs() > 0) return false;
    own.tryTake();
    this.all.tryTake();
    this.agents.delete(agentId);
    this.agents.set(agentId, own); // last, so the first are those not asked for longest
    this.forgetIdle();
    return true;
  }

  /** A full bucket says the same as none. */
  private forgetIdle(): void {
    for (const [agentId, bucket] of this.agents) {
      if (!bucket.full) return;
      this.agents.delete(agentId);
    }
  }

  get size(): number {
    return this.agents.size;
  }
}

/** Re-sends in the order they asked, at a fixed rate. */
export class ResendQueue {
  private readonly bucket: TokenBucket;
  private waiting: Array<{ giveUpAt: number; settle: (go: boolean) => void }> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.bucket = new TokenBucket(RECONCILE_RESENDS_PER_SECOND, RECONCILE_RESENDS_PER_SECOND, now);
  }

  /** Resolves true when it is this re-send's turn, false when that takes longer than `withinMs`. */
  take(withinMs: number): Promise<boolean> {
    return new Promise((settle) => {
      this.waiting.push({ giveUpAt: this.now() + withinMs, settle });
      this.serve();
    });
  }

  get length(): number {
    return this.waiting.length;
  }

  private serve(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.now();
    this.waiting = this.waiting.filter((next) => {
      if (next.giveUpAt > now) return true;
      next.settle(false);
      return false;
    });
    while (this.waiting.length > 0 && this.bucket.tryTake()) this.waiting.shift()!.settle(true);
    if (this.waiting.length === 0) return;
    this.timer = setTimeout(() => this.serve(), Math.max(1, this.bucket.waitMs()));
    this.timer.unref?.();
  }
}

export const reconcileAskBudget = new AskBudget();
export const reconcileResendQueue = new ResendQueue();
