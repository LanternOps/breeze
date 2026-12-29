/**
 * The permit of one relayed command send (#15336): what lets the caller of a
 * relay that nobody answered know that the command was not, and never will be,
 * written.
 *
 * Before: an owner that died with the job in its queue never answers, so the
 * caller could only answer `indeterminate`, and the command waited for its
 * timeout although nothing had been sent.
 *
 * The caller opens a permit for the relay before it enqueues the job
 * ({@link openRelayPermit}). The owner takes it in the script that takes the
 * send claim, before anything is written ({@link TAKE_RELAY_PERMIT_LUA}). When
 * the caller's wait ends without an answer, it withdraws the permit
 * ({@link withdrawRelayPermit}). Taking and withdrawing each need it `open`;
 * withdrawing also needs that no relay of the command holds or has used its send
 * claim.
 *
 * Why the two never both succeed:
 * - Each is one script on one Redis server, which runs scripts one after the
 *   other, and either changes the permit so that the other one refuses.
 * - A permit that is not there counts as refused, for both. So one that expired,
 *   was evicted, deleted or flushed never lets a command out, however late the
 *   owner comes back and whatever its clock says.
 * - A Redis that restarted may have forgotten its last writes: a permit that was
 *   taken, and the frame written, can be `open` again. So the permit counts only
 *   on the server process that opened it. Its `run_id` is new at every start; the
 *   job carries it and both scripts compare it. The same holds for a replica that
 *   took over.
 *
 * The owner writes only after it took the permit. A caller that got no answer
 * releases the command only after it withdrew it. So never both. (An answer of
 * the owner that nothing was sent releases it as before.)
 *
 * An owner of the previous release takes the claim without the permit. Its
 * registry record does not say `relayPermit` (services/instanceRegistry.ts), so
 * none is opened for a relay to it, and an unanswered one stays `indeterminate`.
 * The same on a Redis whose scripts may not read INFO, or that cannot use two
 * keys in one script (a cluster): the caller logs that, as it is so for good.
 *
 * The key is per relay, not per command: a command that was withdrawn may be
 * relayed again at once, and the old job still finds its own permit withdrawn.
 *
 * LEAF: Redis and the instance registry only.
 */
import { instanceOwnerKey } from './instanceRegistry';
import { getRedis } from './redis';

/**
 * Longer than the caller may take until it withdraws (RELAY_TRANSPORT_DEADLINE_MS,
 * 7 s); a test pins that. Nothing else depends on it: an expired permit is refused.
 */
export const RELAY_PERMIT_TTL_MS = 10_000;

/** What a relay job carries about its permit: the Redis server process that holds it. */
export interface RelayPermit {
  relayId: string;
  serverRunId: string;
}

export function relayPermitKey(relayId: string): string {
  return `agent-relay-permit:${relayId}`;
}

const SERVER_RUN_ID_LUA = `string.match(redis.call('INFO', 'server'), 'run_id:(%x+)')`;

// KEYS: permit, the owner's registry record. ARGV: TTL. The run id, or nil: this owner takes no permits.
const OPEN_LUA = `
local ok, owner = pcall(cjson.decode, redis.call('GET', KEYS[2]) or '')
if not ok or type(owner) ~= 'table' or owner.relayPermit ~= true then return false end
local run = ${SERVER_RUN_ID_LUA}
if not run then return redis.error_reply('INFO server has no run_id') end
redis.call('SET', KEYS[1], 'open', 'PX', ARGV[1])
return run
`;

/**
 * Open the permit of the relay `relayId` to `instanceId`, before its job is
 * enqueued. `null`: that owner does not know permits, or there is no Redis
 * client. Rejects when the script fails.
 */
export async function openRelayPermit(relayId: string, instanceId: string): Promise<RelayPermit | null> {
  const redis = getRedis();
  if (!redis) return null;
  const run = await redis.eval(OPEN_LUA, 2, relayPermitKey(relayId), instanceOwnerKey(instanceId), String(RELAY_PERMIT_TTL_MS));
  return typeof run === 'string' && run.length > 0 ? { relayId, serverRunId: run } : null;
}

/**
 * The step of the send-claim script (`claimRelaySend`) that takes the permit:
 * KEYS[2], for the server run ARGV[2]. Returns 3 from that script, with nothing
 * changed, when it cannot be taken. Without ARGV[2] the job has no permit.
 */
export const TAKE_RELAY_PERMIT_LUA = `
if ARGV[2] then
  if redis.call('GET', KEYS[2]) ~= 'open' or ${SERVER_RUN_ID_LUA} ~= ARGV[2] then return 3 end
  redis.call('SET', KEYS[2], 'taken', 'PX', ARGV[3])
end
`;

// KEYS: permit, the command's send claim. ARGV: run id, TTL. 'withdrawn' counts
// as done: ioredis sends a script again when its connection drops before the
// reply, and only this caller withdraws this permit. A send claim is another
// relay of the same command, which may have written it.
const WITHDRAW_LUA = `
local state = redis.call('GET', KEYS[1])
if state == 'withdrawn' then return 1 end
if state ~= 'open' or redis.call('EXISTS', KEYS[2]) == 1 or ${SERVER_RUN_ID_LUA} ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], 'withdrawn', 'PX', ARGV[2])
return 1
`;

/**
 * Withdraw the permit. True: nothing was written under this relay, and nothing
 * ever will be. False: the owner took it first, or it cannot be told. Rejects
 * when the script fails, which says nothing either.
 */
export async function withdrawRelayPermit(permit: RelayPermit, sendClaimKey: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  const done = await redis.eval(
    WITHDRAW_LUA, 2, relayPermitKey(permit.relayId), sendClaimKey, permit.serverRunId, String(RELAY_PERMIT_TTL_MS),
  );
  return done === 1;
}
