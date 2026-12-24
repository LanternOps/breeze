/**
 * Whether a command must wait for the heartbeat behind an older one, asked by
 * the two paths that push a command as soon as it is queued:
 * `dispatchDeviceCommand` and `executeCommand` (#14401, #14978).
 *
 * The agent keeps the last restart schedule, setting or policy it receives.
 * Pushed while an older one may still arrive, a newer one would be replaced by
 * it. The older one waits for the heartbeat itself (the device was away, its push
 * failed or ran out of its turn), or was claimed a moment ago and may be on its
 * way (#15086). The newer one stays `pending`: the heartbeat claims in the order
 * of creation. It does not depend on the older one, which may as well expire or be
 * cancelled, and one that is never answered holds it back for `inFlightWindowMs`
 * (a restart that is due soon, not at all).
 *
 * The claim asks by the same rule (services/commandOlderInFlight.ts), and that is
 * what holds under concurrency. Asked here first, a command that must wait is not
 * locked for it, and waits for the follow-ups this process owes the agent.
 *
 * `executeCommand` waits for the answer, so it asks again while it does, and
 * pushes the command once the older one has ended.
 */
import { db, withSystemDbAccessContext } from '../db';
import { commandsBehindOlder } from './commandOlderInFlight';
import { typesDeliveredInOrder } from './commandReconcilePolicy';
import { earlierFollowUps, hasExpiredFollowUp } from './commandResultFollowUp';

type OrderedCommand = { id: string; type: string; agentId: string };

/** Called after the command's row has been written, before it is claimed. A type whose order does not matter asks nothing. */
export async function mustWaitBehindOlder(command: OrderedCommand): Promise<boolean> {
  if (typesDeliveredInOrder(command.type).length === 0) return false;
  const followUps = earlierFollowUps(command.agentId);
  if (followUps) await followUps;
  // The expired push is asked about first: it releases its row before it ends.
  if (hasExpiredFollowUp(command.agentId)) return true;
  return withSystemDbAccessContext(async () => (await commandsBehindOlder(db, [command], { now: new Date() })).has(command.id));
}
