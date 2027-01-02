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
 * Older ticket versions name no owner. With BREEZE_REMOTE_TICKET_V3 off they
 * are redeemed as they always were, and nothing here is asked. With it on they
 * are refused while another API process is proven live (instanceRegistry.ts),
 * before the ticket is spent.
 *
 * Doubt counts for an unbound ticket and against a bound one. An unbound one is
 * refused only on evidence of another process: not on a registry that fails or
 * stays silent, nor on what a process that was gone before this one started
 * left behind. (One that dies while this one runs counts until its record
 * expires, 30 s at most.) A V3 ticket that names this process is refused while
 * the local socket has no epoch yet.
 *
 * At mint, a lease that cannot name a generation (none, no epoch because an
 * older process wrote it, or no answer) yields a V2 ticket.
 *
 * `slot` is the owner's stable name (BREEZE_INSTANCE_SLOT). It only says where
 * to send the viewer. It is never compared here: a restarted process keeps its
 * slot and holds none of its predecessor's sockets.
 */
import { Counter } from 'prom-client';
import { breezeInstanceSlot, remoteTicketV3Enabled } from '../config/env';
import { readAgentPresenceLease } from './agentPresence';
import { apiSlotUrl } from './apiSlots';
import { INSTANCE_ID } from './instanceIdentity';
import { anyInstanceLive, provenPeerInstances, readInstanceSlot } from './instanceRegistry';
import { metricsRegistry } from './metricsRegistry';

/** Longest wait for the registry or a lease while a viewer connects or a ticket is minted. */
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
 * it names this one, which does not hold that socket. `not_sole_instance`: it
 * names no owner and another API process is live.
 * `owner_unavailable`: it names a socket held here whose epoch is not known,
 * because no lease write has been answered yet. Nothing is wrong with the
 * bearer, so every transport answers 503 and never 401. The ticket is spent all
 * the same, like every V3 refusal: to try again is to mint another.
 */
export type TicketOwnerRefusal =
  | 'owner_mismatch' | 'generation_mismatch' | 'not_sole_instance' | 'owner_unavailable';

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
for (const reason of ['owner_mismatch', 'generation_mismatch', 'not_sole_instance', 'owner_unavailable'] as const) {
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
    slot: await ownerSlot(lease.instanceId, () => degradedMintsTotal.inc({ reason: 'slot_unavailable' })),
  };
}

/** A failed read answers `null`: it costs the viewer only the URL. */
async function ownerSlot(instanceId: string, onFailure: () => void): Promise<string | null> {
  if (instanceId === INSTANCE_ID) return breezeInstanceSlot();
  try {
    const slot = await withinDeadline(readInstanceSlot(instanceId));
    failing.delete("reading the owner's slot");
    return slot;
  } catch (err) {
    noteFailure("reading the owner's slot", err);
    onFailure();
    return null;
  }
}

/**
 * The slot URL of the process that holds the agent's socket, from its presence
 * lease and the instance registry (two reads), or `null` when the lease names
 * no one, the owner has no slot the proxy routes to, or Redis does not answer
 * in time. Never throws. A hint like the lease itself: the owner checks its own
 * socket. Never call it inside a DB context. (#13656 W3a2)
 */
export async function readOwnerSlotUrl(agentId: string): Promise<string | null> {
  let read: Awaited<ReturnType<typeof readAgentPresenceLease>>;
  try {
    read = await withinDeadline(readAgentPresenceLease(agentId));
    if ('unavailable' in read) throw new Error('Redis did not answer');
  } catch (err) {
    noteFailure("reading the presence lease for the owner's slot", err);
    return null;
  }
  failing.delete("reading the presence lease for the owner's slot");
  if (!read.lease) return null;
  return apiSlotUrl(await ownerSlot(read.lease.instanceId, () => {})) ?? null;
}

/** Why this process must not redeem a ticket that names `owner`, or `null`. */
export async function refuseOwnedTicket(owner: RemoteTicketOwner): Promise<TicketOwnerRefusal | null> {
  if (owner.instanceId !== INSTANCE_ID) return recordTicketRefusal('owner_mismatch');
  // Loaded here because agentWs.ts imports the routes that redeem tickets.
  const { ticketSocketRefusal } = await import('../routes/remoteTicketSocket');
  const refusal = ticketSocketRefusal(owner);
  return refusal && recordTicketRefusal(refusal);
}

/**
 * Whether a ticket that names no owner may have to be refused: the switch is on
 * and another API process has been seen running. No Redis call, so redemption
 * costs nothing extra with the switch off, or on one process.
 */
export function unboundTicketsInDoubt(): boolean {
  return remoteTicketV3Enabled() && provenPeerInstances().length > 0;
}

/**
 * Why this process must not redeem a ticket that names no owner, or `null`.
 * Confirms that a process seen running still has its record; no answer means
 * there is no evidence, and the ticket is redeemed.
 */
export async function refuseUnboundTicket(): Promise<'not_sole_instance' | null> {
  if (!unboundTicketsInDoubt()) return null;
  let live: boolean;
  try {
    live = await withinDeadline(anyInstanceLive(provenPeerInstances()));
  } catch (err) {
    noteFailure('confirming another live API process at redemption', err);
    return null;
  }
  failing.delete('confirming another live API process at redemption');
  if (!live) return null;
  recordTicketRefusal('not_sole_instance');
  return 'not_sole_instance';
}

/** Count a refusal. Also called by the session routes, whose later check can refuse too. */
export function recordTicketRefusal(reason: TicketOwnerRefusal): TicketOwnerRefusal {
  refusalsTotal.inc({ reason });
  return reason;
}
