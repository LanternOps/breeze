/**
 * The order of the command writes from this process to one agent, while each
 * waits for its delivery record (#14621, `recordThenWrite` in routes/agentWs.ts).
 *
 * An agent keeps the last restart schedule or setting it receives, so an older
 * command must not arrive after a newer one. Each write takes a turn. A command
 * that was not written arrives later, usually with a heartbeat, so those of its
 * group (`deliveryOrderGroup`) that wait behind it are given back to the
 * heartbeat, and nothing newer of the group is written for a moment after: the
 * heartbeat hands them over in the order they were created. The command that
 * began this may itself be tried again meanwhile (`executeCommand` does while an
 * agent reconnects): all the others come after it.
 *
 * Kept per agent, not per connection: the agent's next socket may take the newer
 * command while the older one still waits on the socket it replaced (#14978). An
 * entry goes when the last turn has ended or the hold is over, so the maps hold
 * only agents with a write under way or just given back.
 *
 * Not ordered here: a socket that took its place on another API process. A restart
 * schedule or a setting is ordered across processes by its claim (services/commandOlderInFlight.ts).
 */

import { deliveryOrderGroup } from './commandReconcilePolicy';

/**
 * How long after a command was given back no other that needs a record is
 * written. It returns to `pending` in this time, where a newer one sees it and
 * waits behind it (`mustWaitBehindOlder`).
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

/** The agent's newest turn, of any group. */
const turns = new Map<string, Promise<unknown>>();
/** The newest turn of an agent's group: whether its command was given back. */
const groupTurns = new Map<string, Promise<boolean>>();
/** The groups nothing is written of for a moment, but the command that began it, and the timer that ends it. */
const holds = new Map<string, { first: string; timer: ReturnType<typeof setTimeout> }>();

export interface DeliveryTurn {
  /** Ends when every turn before this one has: whether a command of the group was given back. */
  readonly ahead: Promise<boolean> | undefined;
  /** The command, or one before it, was not written: those of its group behind it must not be either. */
  giveBack(): void;
}

function groupOf(agentId: string, type: string): string | null {
  const group = deliveryOrderGroup(type);
  return group === null ? null : `${agentId} ${group}`;
}

/** Whether the command must not be written now, because one of its group before it was not. */
export function deliveryHeld(agentId: string, command: { id: string; type: string }): boolean {
  const group = groupOf(agentId, command.type);
  const held = group === null ? undefined : holds.get(group);
  return held !== undefined && held.first !== command.id;
}

/** While a hold lasts, its first command stays the first: the later ones were given back because of it. */
function hold(group: string, commandId: string): void {
  const held = holds.get(group);
  clearTimeout(held?.timer);
  const timer = setTimeout(() => { holds.delete(group); }, GIVEN_BACK_HOLD_MS);
  timer.unref();
  holds.set(group, { first: held?.first ?? commandId, timer });
}

/** Sets the newest turn, which is forgotten once it has ended unless there is a newer one. */
function setNewest<T>(newest: Map<string, Promise<T>>, key: string, turn: Promise<T>): void {
  newest.set(key, turn);
  void turn.then(() => { if (newest.get(key) === turn) newest.delete(key); });
}

/** Runs `write` at once, as the agent's newest turn. `write` waits for `ahead` itself. */
export function inDeliveryTurn<T>(
  agentId: string,
  command: { id: string; type: string },
  write: (turn: DeliveryTurn) => Promise<T>,
): Promise<T> {
  const group = groupOf(agentId, command.type);
  const before = turns.get(agentId);
  const beforeInGroup = group === null ? undefined : groupTurns.get(group);
  let givenBack = false;
  const written = write({
    ahead: before && before.then(async () => (await beforeInGroup) ?? false),
    giveBack: () => {
      if (group === null) return;
      givenBack = true;
      hold(group, command.id);
    },
  });
  // It ends after those before it, whatever `write` did.
  const turn = Promise.allSettled([before, written]).then(() => givenBack);
  setNewest(turns, agentId, turn);
  if (group !== null) setNewest(groupTurns, group, turn);
  return written;
}

/** How many entries there are. For the test that none is left behind. */
export function openDeliveryOrders(): number {
  return turns.size + groupTurns.size + holds.size;
}
