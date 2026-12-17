/**
 * The delivery a result handler owes for a follow-up command it queued (#14401, #13656 W2e).
 *
 * The handler queues the row with `deferDelivery`, so it commits or rolls back with the result, and returns
 * this for its transport to run once that transaction has committed. Pushed earlier, the command could reach
 * the agent before its row is visible, and with a second API process the relay refuses a push made while a DB
 * context is held. A process that dies in between leaves the row `pending` for the heartbeat.
 *
 * Order. A push made inside the result's transaction was out before anyone could see the result. Now the
 * commit comes first, so each delivery takes a turn for its agent the moment it starts, and
 * `dispatchCommandToAgent` holds every other send to that agent from this process until it ends. For a restart
 * the order matters: the agent keeps the last schedule it receives. The turn opens on the COMMIT reply; a command
 * caused by the committed result has at least its device read and its insert to do before it is sent.
 * A turn ends with the delivery, or after the relay's own transport deadline, so a stuck one holds nobody longer.
 * A send made inside a held DB context waits too, holding its connection: usually for the one claim and
 * socket write ahead of it, and only behind a follow-up to the same agent.
 * Not ordered: sends that do not go through `dispatchCommandToAgent` (with one API process `agentRouting` writes
 * to the socket itself, which is how Wake-on-LAN sends), and sends from another process. A heartbeat claims
 * pending rows oldest first, so it takes a follow-up before a later row; but one that comes while a push has
 * claimed the follow-up and not yet written it gets only the later row.
 *
 * The WebSocket transport waits for the turn before it acknowledges the result. The REST route cannot: its
 * transaction belongs to the auth middleware and commits after the handler has answered.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { runAfterDbContextCommit } from '../db';
import type { CommandResultAfterCommit } from './commandResultHandlers';
import type { DispatchDeviceCommandResult } from './dispatchDeviceCommand';
import { captureException } from './sentry';

/** `RELAY_TRANSPORT_DEADLINE_MS`, the longest a push itself takes. Pinned by the test; importing it would load the relay here. */
export const FOLLOW_UP_TURN_MS = 7_000;

/** A delivery under way: when it ends, and when the ones that began before it have ended. */
interface Turn {
  ended: Promise<unknown>;
  earlier: Promise<unknown> | undefined;
}
const turnsByAgent = new Map<string, Set<Turn>>();
const ownTurn = new AsyncLocalStorage<Turn>();

/**
 * The follow-up deliveries to this agent that began before now, or before the caller's own when it is one.
 * `undefined` when there are none, which is nearly always: every send asks this, so that answer is one lookup.
 */
export function earlierFollowUps(agentId: string): Promise<unknown> | undefined {
  const turns = turnsByAgent.get(agentId);
  if (!turns) return undefined;
  const own = ownTurn.getStore();
  if (own && turns.has(own)) return own.earlier;
  return Promise.all([...turns].map(({ ended }) => ended));
}

function takeTurn(agentId: string, push: () => Promise<unknown>): Promise<void> {
  const turns = turnsByAgent.get(agentId) ?? new Set<Turn>();
  const turn: Turn = { ended: Promise.resolve(), earlier: earlierFollowUps(agentId) };
  turns.add(turn);
  turnsByAgent.set(agentId, turns);
  let timer: NodeJS.Timeout | undefined;
  const ended = Promise.race([
    ownTurn.run(turn, push),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, FOLLOW_UP_TURN_MS); }),
  ])
    // `deliver` never rejects; a throw here must still not reach the transport, whose result is recorded.
    .catch((err: unknown) => { captureException(err instanceof Error ? err : new Error(String(err))); })
    .then(() => {
      clearTimeout(timer);
      turns.delete(turn);
      if (turns.size === 0) turnsByAgent.delete(agentId);
    });
  turn.ended = ended;
  return ended;
}

export function followUpAfterCommit(params: {
  label: string;
  /** The agent that reported the result. */
  agentId: string;
  /** The queue's own (`QueueCommandForExecutionResult.deliver`). Absent when there is nothing to push, for example to an offline device. */
  deliver: (() => Promise<DispatchDeviceCommandResult>) | undefined;
  onDelivered?: (result: DispatchDeviceCommandResult) => void;
}): CommandResultAfterCommit | undefined {
  const { label, agentId, deliver, onDelivered } = params;
  if (!deliver) return undefined;
  return {
    kind: 'afterCommit',
    label,
    run: async () => {
      let turn: Promise<void> | undefined;
      // Starts at once: the transports run this with no context held. Inside one it would start after that
      // commits, and waiting for it here would wait for ourselves, so then nothing is waited for.
      runAfterDbContextCommit(label, () => {
        turn = takeTurn(agentId, async () => {
          const result = await deliver();
          onDelivered?.(result);
        });
        return turn;
      });
      await turn;
    },
  };
}
