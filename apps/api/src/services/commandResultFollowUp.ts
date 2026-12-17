/**
 * The delivery a result handler owes for a follow-up command it queued (#14401, #13656 W2e).
 *
 * The handler queues the row with `deferDelivery`, so it commits or rolls back with the result, and returns
 * this for its transport to run once that transaction has committed. Pushed earlier, the command could reach
 * the agent before its row is visible, and with a second API process the relay refuses a push made while a DB
 * context is held. A process that dies in between leaves the row `pending` for the heartbeat.
 *
 * Order. A push made inside the result's transaction was out before anyone could see the result. Now the
 * commit comes first, so each delivery takes a turn for its device the moment it starts, and every other push
 * of a queued command to that device from this process waits for it (`earlierFollowUps`). For a restart the
 * order matters: the agent keeps the last schedule it receives. The turn opens on the COMMIT reply; a command
 * caused by the committed result has at least its device read and its insert to do before it gets here.
 * A turn ends with the delivery, or after the relay's own transport deadline, so a stuck one holds nobody longer.
 * A push made inside a request's transaction waits too, holding its connection: usually for the one claim and
 * socket write ahead of it, and only behind a follow-up to the same device.
 * Not ordered: pushes that do not go through `dispatchDeviceCommand` or `executeCommand` (scripts, for one), the
 * heartbeat's own claims, and pushes from another process.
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
const turnsByDevice = new Map<string, Set<Turn>>();
const ownTurn = new AsyncLocalStorage<Turn>();

/**
 * The follow-up deliveries to this device that began before now, or before the caller's own when it is one.
 * `undefined` when there are none, which is nearly always.
 */
export function earlierFollowUps(deviceId: string): Promise<unknown> | undefined {
  const turns = turnsByDevice.get(deviceId);
  const own = ownTurn.getStore();
  if (own && turns?.has(own)) return own.earlier;
  return turns && Promise.all([...turns].map(({ ended }) => ended));
}

function takeTurn(deviceId: string, push: () => Promise<unknown>): Promise<void> {
  const turns = turnsByDevice.get(deviceId) ?? new Set<Turn>();
  const turn: Turn = { ended: Promise.resolve(), earlier: earlierFollowUps(deviceId) };
  turns.add(turn);
  turnsByDevice.set(deviceId, turns);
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
      if (turns.size === 0) turnsByDevice.delete(deviceId);
    });
  turn.ended = ended;
  return ended;
}

export function followUpAfterCommit(params: {
  label: string;
  deviceId: string;
  /** The queue's own (`QueueCommandForExecutionResult.deliver`). Absent when there is nothing to push, for example to an offline device. */
  deliver: (() => Promise<DispatchDeviceCommandResult>) | undefined;
  onDelivered?: (result: DispatchDeviceCommandResult) => void;
}): CommandResultAfterCommit | undefined {
  const { label, deviceId, deliver, onDelivered } = params;
  if (!deliver) return undefined;
  return {
    kind: 'afterCommit',
    label,
    run: async () => {
      let turn: Promise<void> | undefined;
      // Starts at once: the transports run this with no context held. Inside one it would start after that
      // commits, and waiting for it here would wait for ourselves, so then nothing is waited for.
      runAfterDbContextCommit(label, () => {
        turn = takeTurn(deviceId, async () => {
          const result = await deliver();
          onDelivered?.(result);
        });
        return turn;
      });
      await turn;
    },
  };
}
