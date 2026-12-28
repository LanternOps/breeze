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
 * Its delivery has then expired: it never writes to the agent any more, and its claim is released, so the row is
 * `pending` for the heartbeat. A newer restart schedule or setting is not pushed past one still owed (`dispatchDeviceCommand`):
 * it stays `pending` behind it, and the heartbeat claims both in the order they were created.
 * Two turns keep the order in which they were opened: that of the COMMIT replies as this process reads them. It is
 * the order of the commits when the second was sent after the first was answered; two results recorded at the same
 * time have no order to keep.
 * A send made inside a held DB context waits too, holding its connection: usually for the one claim and
 * socket write ahead of it, and only behind a follow-up to the same agent.
 * A send from another API process to an agent whose socket is here is relayed, and the relay consumer waits for
 * these turns before it writes, within that send's own delivery deadline (#14423). A result over the agent's socket
 * is handled here, on the owner, so its follow-ups are ordered against every process's sends.
 * Not ordered: sends that do not go through `dispatchCommandToAgent` or the relay consumer (with one API process
 * `agentRouting` writes to the socket itself, which is how Wake-on-LAN sends), and a follow-up whose result reached
 * a process that does not hold the agent's socket (a result over HTTP, or the per-device patch task on a worker):
 * its turn is taken on that process, which orders that process's sends only. A heartbeat claims pending rows oldest
 * first, so it takes a follow-up before a later row; but one that comes while a push has claimed the follow-up and
 * not yet written it gets only the later row, unless its type is one whose order the claim itself keeps
 * (services/commandOlderInFlight.ts).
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

/** A delivery under way: when its turn ends, and when the ones that began before it have ended. */
interface Turn {
  ended: Promise<unknown>;
  earlier: Promise<unknown> | undefined;
  /** When the turn ends at the latest (epoch ms). */
  endsAt: number;
  /** The turn ended before the delivery did. Later sends may be out, so the delivery must not write any more. */
  expired: boolean;
}
/** Until the delivery itself has ended, also once it has expired. */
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
  const open = [...turns].filter(({ expired }) => !expired);
  return open.length > 0 ? Promise.all(open.map(({ ended }) => ended)) : undefined;
}

/** The turn of the follow-up delivery this runs in. Read `expired` immediately before the write, with no await between. */
export function ownFollowUpTurn(): Readonly<Pick<Turn, 'endsAt' | 'expired'>> | undefined {
  return ownTurn.getStore();
}

/** Whether a follow-up to this agent has expired and not yet released its row, which is then still `sent`. */
export function hasExpiredFollowUp(agentId: string): boolean {
  return [...(turnsByAgent.get(agentId) ?? [])].some(({ expired }) => expired);
}

function takeTurn(agentId: string, push: () => Promise<unknown>): Promise<unknown> {
  const turns = turnsByAgent.get(agentId) ?? new Set<Turn>();
  const turn: Turn = {
    ended: Promise.resolve(), earlier: earlierFollowUps(agentId), endsAt: Date.now() + FOLLOW_UP_TURN_MS, expired: false,
  };
  turns.add(turn);
  turnsByAgent.set(agentId, turns);
  const delivery = (async () => {
    try {
      await ownTurn.run(turn, push);
    } catch (err) {
      // `deliver` never rejects; a throw here must still not reach the transport, whose result is recorded.
      captureException(err instanceof Error ? err : new Error(String(err)));
    } finally {
      turns.delete(turn);
      if (turns.size === 0) turnsByAgent.delete(agentId);
    }
  })().catch((err: unknown) => { console.error('[commandResultFollowUp] reporting a failed delivery failed', err); });
  let timer: NodeJS.Timeout | undefined;
  turn.ended = Promise.race([
    delivery,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => { turn.expired = true; resolve(); }, FOLLOW_UP_TURN_MS);
    }),
  ]).finally(() => { clearTimeout(timer); });
  return turn.ended;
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
      let turn: Promise<unknown> | undefined;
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
