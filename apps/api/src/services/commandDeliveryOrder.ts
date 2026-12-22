/**
 * The order of the command writes from this process to one agent, while each
 * waits for its delivery record (#14621, `recordThenWrite` in routes/agentWs.ts).
 *
 * An agent keeps the last restart schedule or setting it receives, so an older
 * command must not arrive after a newer one. Each write takes a turn. A command
 * that was not written is given back to the heartbeat and arrives later, so those
 * waiting behind it are given back with it, and none is written for a moment
 * after: the heartbeat then hands them over in the order they were created.
 *
 * Kept per agent, not per connection: the agent's next socket may take the newer
 * command while the older one still waits on the socket it replaced (#14978). An
 * entry goes when the last turn has ended or the hold is over, so the maps hold
 * only agents with a write under way or just given back.
 *
 * Not ordered: a socket that took its place on another API process.
 */

/**
 * How long after a command was given back no other that needs a record is
 * written. It returns to `pending` in this time, where a newer one sees it and
 * waits behind it (`hasOlderPendingCommand`).
 */
export const GIVEN_BACK_HOLD_MS = 2_000;

/**
 * A send's answer when a command was not written because of its delivery record,
 * its own or that of one before it. Local or relayed, nothing was sent, and the
 * command arrives with the heartbeat once its claim is given back.
 */
export const NOT_RECORDED = {
  status: 'infrastructure_error',
  reason: 'not_recorded',
  message: 'the delivery record could not be written; nothing was sent',
} as const;

/** The agent's newest turn: whether its command was given back. */
const turns = new Map<string, Promise<boolean>>();
/** The agents nothing is written to for a moment, each with the timer that ends it. */
const holds = new Map<string, ReturnType<typeof setTimeout>>();

export interface DeliveryTurn {
  /** Ends with the turn before this one: whether its command was given back. */
  readonly ahead: Promise<boolean> | undefined;
  /** The command, or one before it, arrives with a heartbeat: those behind it must too. */
  giveBack(): void;
}

export function deliveriesHeld(agentId: string): boolean {
  return holds.has(agentId);
}

function hold(agentId: string): void {
  clearTimeout(holds.get(agentId));
  const timer = setTimeout(() => { holds.delete(agentId); }, GIVEN_BACK_HOLD_MS);
  timer.unref();
  holds.set(agentId, timer);
}

/** Runs `write` at once, as the agent's newest turn. `write` waits for `ahead` itself. */
export function inDeliveryTurn<T>(agentId: string, write: (turn: DeliveryTurn) => Promise<T>): Promise<T> {
  let givenBack = false;
  const written = write({
    ahead: turns.get(agentId),
    giveBack: () => { givenBack = true; hold(agentId); },
  });
  const turn = written.then(() => givenBack, () => givenBack);
  turns.set(agentId, turn);
  void turn.then(() => { if (turns.get(agentId) === turn) turns.delete(agentId); });
  return written;
}

/** How many agents have an entry. For the test that none is left behind. */
export function openDeliveryOrders(): number {
  return new Set([...turns.keys(), ...holds.keys()]).size;
}
