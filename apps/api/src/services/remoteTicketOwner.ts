/**
 * The owner generation a viewer ticket is bound to (#13656 W3a1).
 *
 * A remote session works only on the API process that holds the agent's
 * socket. A V3 ticket names that socket: the process (its boot instance id),
 * the socket's connection token and its presence epoch, all read from the
 * presence lease at mint. Only the process that still holds exactly that
 * socket redeems it. Everyone else refuses it, and since redeeming deletes a
 * ticket first, a refused one is gone: the viewer mints another, which names
 * the current owner.
 *
 * Older ticket versions name no owner, so they are redeemed only while this
 * process is the only live API instance in the registry (instanceRegistry.ts).
 *
 * Every doubt refuses. At mint, a lease that cannot name a generation (none,
 * no epoch because an older process wrote it, or no answer) yields a V2 ticket,
 * and that rule decides. At redemption, an unreadable registry, or a local
 * socket without an epoch yet, refuses.
 *
 * `slot` is the owner's stable name (BREEZE_INSTANCE_SLOT). It only says where
 * to send the viewer. It is never compared here: a restarted process keeps its
 * slot and holds none of its predecessor's sockets.
 */
import { Counter } from 'prom-client';
import { breezeInstanceSlot } from '../config/env';
import { readAgentPresenceLease } from './agentPresence';
import { INSTANCE_ID } from './instanceIdentity';
import { listLiveInstances, readInstanceSlot } from './instanceRegistry';
import { metricsRegistry } from './metricsRegistry';

/** Longest wait for the registry or a lease while a viewer connects. */
export const TICKET_OWNER_READ_TIMEOUT_MS = 2_000;

export interface RemoteTicketOwner {
  instanceId: string;
  connectionToken: string;
  epoch: number;
  /** Where to send the viewer; never proof of anything. */
  slot: string | null;
}

/**
 * `owner_mismatch`: the ticket names another process. `generation_mismatch`:
 * it names this one, which no longer (or not yet provably) holds that socket.
 * `not_sole_instance`: it names no owner and another API process is live.
 * `registry_unavailable`: it names no owner and the registry did not answer.
 */
export type TicketOwnerRefusal =
  | 'owner_mismatch' | 'generation_mismatch' | 'not_sole_instance' | 'registry_unavailable';

export const TICKET_REFUSALS_METRIC = 'breeze_remote_ticket_owner_refusals_total';
export const TICKET_DEGRADED_MINTS_METRIC = 'breeze_remote_ticket_degraded_mints_total';

/** The first three mint a V2 ticket. `slot_unavailable` mints a bound one, without a URL. */
type DegradedMint = 'no_lease' | 'no_epoch' | 'lease_unavailable' | 'slot_unavailable';

const refusalsTotal: Counter<'reason'> =
  (metricsRegistry.getSingleMetric(TICKET_REFUSALS_METRIC) as Counter<'reason'> | undefined)
  ?? new Counter({
    name: TICKET_REFUSALS_METRIC,
    help: 'Viewer tickets refused because this process is not their proven owner (#13656 W3a1)',
    labelNames: ['reason'],
    registers: [metricsRegistry],
  });
for (const reason of ['owner_mismatch', 'generation_mismatch', 'not_sole_instance', 'registry_unavailable'] as const) {
  refusalsTotal.inc({ reason }, 0);
}

const degradedMintsTotal: Counter<'reason'> =
  (metricsRegistry.getSingleMetric(TICKET_DEGRADED_MINTS_METRIC) as Counter<'reason'> | undefined)
  ?? new Counter({
    name: TICKET_DEGRADED_MINTS_METRIC,
    help: 'Viewer tickets minted without an owner, or without the slot it runs in, while BREEZE_REMOTE_TICKET_V3 is on (#13656 W3a1)',
    labelNames: ['reason'],
    registers: [metricsRegistry],
  });
for (const reason of ['no_lease', 'no_epoch', 'lease_unavailable', 'slot_unavailable'] as const) degradedMintsTotal.inc({ reason }, 0);

async function withinDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer within ${TICKET_OWNER_READ_TIMEOUT_MS} ms`)),
          TICKET_OWNER_READ_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// One line when a kind of read starts failing, not one per viewer.
const failing = new Set<string>();
function noteFailure(read: string, err: unknown): void {
  if (failing.has(read)) return;
  failing.add(read);
  console.warn(`[remoteTicketOwner] ${read} failed (reported once until it succeeds):`, err instanceof Error ? err.message : err);
}

/** Who owns the agent's socket now, for a ticket to name; `null` when nothing can be proven. Never throws. */
export async function readTicketOwner(agentId: string): Promise<RemoteTicketOwner | null> {
  const unbound = (reason: Exclude<DegradedMint, 'slot_unavailable'>) => { degradedMintsTotal.inc({ reason }); return null; };
  let read: Awaited<ReturnType<typeof readAgentPresenceLease>>;
  try {
    read = await withinDeadline(readAgentPresenceLease(agentId));
    if ('unavailable' in read) throw new Error('Redis did not answer');
  } catch (err) {
    noteFailure('reading the presence lease at mint', err);
    return unbound('lease_unavailable');
  }
  failing.delete('reading the presence lease at mint');
  const { lease } = read;
  if (!lease) return unbound('no_lease');
  if (lease.epoch === undefined) return unbound('no_epoch');
  return {
    instanceId: lease.instanceId,
    connectionToken: lease.connectionToken,
    epoch: lease.epoch,
    slot: await ownerSlot(lease.instanceId),
  };
}

/** The ticket is bound without it, so a failed read costs the viewer only the URL. */
async function ownerSlot(instanceId: string): Promise<string | null> {
  if (instanceId === INSTANCE_ID) return breezeInstanceSlot();
  try {
    const slot = await withinDeadline(readInstanceSlot(instanceId));
    failing.delete("reading the owner's slot");
    return slot;
  } catch (err) {
    noteFailure("reading the owner's slot", err);
    degradedMintsTotal.inc({ reason: 'slot_unavailable' });
    return null;
  }
}

/** Why this process must not redeem a ticket that names `owner`, or `null`. */
export async function refuseOwnedTicket(owner: RemoteTicketOwner): Promise<TicketOwnerRefusal | null> {
  if (owner.instanceId !== INSTANCE_ID) return recordTicketRefusal('owner_mismatch');
  // Loaded here because agentWs.ts imports the routes that redeem tickets.
  const { holdsTicketSocket } = await import('../routes/remoteTicketSocket');
  return holdsTicketSocket(owner) ? null : recordTicketRefusal('generation_mismatch');
}

/** Why this process must not redeem a ticket that names no owner, or `null`. */
export async function refuseUnboundTicket(): Promise<TicketOwnerRefusal | null> {
  let live: Awaited<ReturnType<typeof listLiveInstances>>;
  try {
    live = await withinDeadline(listLiveInstances());
  } catch (err) {
    noteFailure('reading the instance registry at redemption', err);
    return recordTicketRefusal('registry_unavailable');
  }
  failing.delete('reading the instance registry at redemption');
  // This process need not be listed: it is alive, and its own key may not be
  // written yet or may have lapsed.
  return live.some((instance) => instance.instanceId !== INSTANCE_ID) ? recordTicketRefusal('not_sole_instance') : null;
}

/** Count a refusal. Also called by the session routes, whose later check can refuse too. */
export function recordTicketRefusal(reason: TicketOwnerRefusal): TicketOwnerRefusal {
  refusalsTotal.inc({ reason });
  return reason;
}
