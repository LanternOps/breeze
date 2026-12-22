/**
 * Whether a command must wait for the heartbeat behind an older one, asked by
 * the two paths that push a command as soon as it is queued:
 * `dispatchDeviceCommand` and `executeCommand` (#14401, #14978).
 *
 * The agent keeps the last restart schedule, setting or policy it receives. An
 * older one that was not written (the device was away, its push failed or ran
 * out of its turn) goes out with the heartbeat. Pushed now, a newer one would
 * arrive before it and be replaced by it, so it waits there too: the heartbeat
 * claims in the order of creation. It does not depend on the older one, which may
 * as well expire or be cancelled.
 *
 * An older one that is claimed at this moment is not seen: whether it goes out
 * is not known yet.
 */
import { hasOlderPendingCommand } from './commandDispatch';
import { typesDeliveredInOrder } from './commandReconcilePolicy';
import { earlierFollowUps, hasExpiredFollowUp } from './commandResultFollowUp';

/** Called after the command's row has been written, before it is claimed. A type whose order does not matter asks nothing. */
export async function mustWaitBehindOlder(command: { id: string; type: string; agentId: string }): Promise<boolean> {
  const inOrderWith = typesDeliveredInOrder(command.type);
  if (inOrderWith.length === 0) return false;
  const followUps = earlierFollowUps(command.agentId);
  if (followUps) await followUps;
  // The expired push is asked about first: it releases its row before it ends.
  return hasExpiredFollowUp(command.agentId) || hasOlderPendingCommand(command.id, inOrderWith);
}
