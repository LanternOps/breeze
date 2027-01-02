/**
 * Per-tunnel relay state that exists before (and independently of) a browser
 * socket: which agent owns a tunnel, and the frames the agent sent before a
 * browser attached (a VNC server sends its banner as soon as the agent opens
 * the TCP connection).
 *
 * An entry is created when the agent reports the tunnel open. It is released
 * through `releaseTunnelRelayState` by every path that ends the tunnel:
 *   - the browser socket closing (routes/tunnelWs.ts lifecycle),
 *   - the agent reporting the tunnel closed or the open failed (routes/agentWs.ts),
 *   - the REST close route (routes/tunnels.ts),
 *   - a teardown that ends the session row (closeTunnelSession in routes/tunnelWs.ts),
 *   - and the sweep below, which covers what this process cannot observe
 *     directly: a tunnel no browser attached to within the attach deadline,
 *     an agent that disconnected and did not come back, and a session row
 *     ended by another process.
 *
 * Early-frame bytes, with a fixed amount for each frame, are capped per tunnel, per device and per process, with a
 * small per-tunnel reserve the shared limits cannot take. Once a frame is
 * refused for a limit, every later frame for that tunnel is refused too and
 * the tunnel is ended, so a browser never receives a stream with a gap.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { tunnelSessions } from '../db/schema';
import { revokeViewerSession } from '../services/viewerTokenRevocation';
import { getRemoteAccessBaseline } from '../services/policyBaselineDefaults';
import { dispatchCommandToAgent } from '../services/agentCommandRelay';
import { deliverAgentStop, type AgentStopCommand } from '../services/agentStopDelivery';
import { apiSlotsConfigured } from '../services/apiSlots';
import { isAgentConnected } from './agentWs';
import { holdsLiveAgentSocket } from './liveAgentSocket';

/** Early frames held for one tunnel before a browser attaches. */
export const MAX_EARLY_FRAME_BYTES_PER_TUNNEL = 512 * 1024;
/** One full buffer for each tunnel the baseline policy allows on a device at once. */
export const MAX_EARLY_FRAME_BYTES_PER_DEVICE =
  getRemoteAccessBaseline().maxConcurrentTunnels * MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
/** 32 MiB: 64 full tunnel buffers across every device served by this process. */
export const MAX_EARLY_FRAME_BYTES_PER_PROCESS = 64 * MAX_EARLY_FRAME_BYTES_PER_TUNNEL;
/**
 * The first 4 KiB of each tunnel (a VNC server's opening messages) are held
 * even when the device or process limit is reached, so tunnels on one device
 * or customer cannot use up the shared budget for everyone else.
 */
export const EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL = 4 * 1024;
/**
 * How long an opened tunnel may wait for a browser. Matches the agent's idle
 * reap of an unused tunnel socket (agent/internal/tunnel/manager.go), after
 * which a stock agent closes the tunnel on its own.
 */
export const TUNNEL_ATTACH_DEADLINE_MS = 5 * 60_000;
/** Agent tunnels survive a socket reconnect; give the agent this long to come back. */
export const TUNNEL_AGENT_RECONNECT_GRACE_MS = 30_000;
export const TUNNEL_RELAY_SWEEP_INTERVAL_MS = 30_000;
/**
 * Once an unattached tunnel's session row is ended, revoking its viewer tokens
 * and closing it on the agent is tried this many times, once per sweep (about
 * the agent's own idle reap of an unused tunnel socket), before the tunnel is
 * released anyway.
 */
export const TUNNEL_CLOSE_MAX_ATTEMPTS = 10;
/**
 * What holding one frame costs besides its bytes. Counted in every limit, or
 * many tiny frames would take far more memory than the limits say.
 */
export const EARLY_FRAME_OVERHEAD_BYTES = 256;
/** Recorded on the session row, and sent to a browser that attaches meanwhile. */
export const TUNNEL_EARLY_DATA_LIMIT_REASON = 'The device sent more data than can be held before the viewer connected';

const AGENT_DISCONNECTED_REASON = 'Agent disconnected';

const OPEN_TUNNEL_STATUSES = ['pending', 'connecting', 'active'] as const;
const NOT_ATTACHED_STATUSES = ['pending', 'connecting'] as const;
const STATUS_READ_BATCH = 500;

interface TunnelRelayEntry {
  agentId: string;
  deviceId: string;
  registeredAtMs: number;
  attached: boolean;
  /** The open was sent and the agent has not answered it yet ({@link trackOpeningTunnel}). */
  opening: boolean;
  frames: Uint8Array[];
  bufferedBytes: number;
  agentDisconnectedAtMs: number | null;
  /** A frame was refused for a byte limit; later frames are refused and the tunnel is ended. */
  overflowed: boolean;
  /** Why an `overflowed` tunnel ends, when it is not the byte limit. */
  endReason?: string;
  /** An end of this tunnel is in flight. */
  ending: boolean;
  /**
   * The session row was ended here, but revoking the viewer tokens or closing
   * the tunnel on the agent has not yet succeeded; the sweep keeps the entry
   * (its row is no longer open) and tries again.
   */
  closePending: boolean;
  closeAttempts: number;
  /** The viewer tokens were revoked after the row was ended here. */
  viewerRevoked: boolean;
  /** The close was sent to the agent (or may have been) after the row was ended here. */
  agentCloseSent: boolean;
}

const entries = new Map<string, TunnelRelayEntry>();
const deviceBufferedBytes = new Map<string, number>();
let processBufferedBytes = 0;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let sweepInFlight: Promise<void> | null = null;

function freeBufferedBytes(entry: TunnelRelayEntry): void {
  if (entry.bufferedBytes === 0) return;
  processBufferedBytes -= entry.bufferedBytes;
  const remaining = (deviceBufferedBytes.get(entry.deviceId) ?? 0) - entry.bufferedBytes;
  if (remaining > 0) deviceBufferedBytes.set(entry.deviceId, remaining);
  else deviceBufferedBytes.delete(entry.deviceId);
  entry.frames = [];
  entry.bufferedBytes = 0;
}

function ensureSweepTimer(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    void sweepTunnelRelayState().catch((err) => {
      console.error('[TunnelRelayState] sweep failed:', err);
    });
  }, TUNNEL_RELAY_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

function stopSweepTimerIfIdle(): void {
  if (entries.size > 0 || !sweepTimer) return;
  clearInterval(sweepTimer);
  sweepTimer = null;
}

/**
 * Record that `agentId` opened `tunnelId` for `deviceId`. `attached` is true
 * when a browser socket for the tunnel already exists on this process (the
 * browser may attach before the agent's open report arrives). A tunnel tracked
 * since its open was sent keeps what it has: the device's first bytes can come
 * before the agent's answer, and an end of it may be in flight.
 */
export function registerTunnelRelay(
  tunnelId: string,
  agentId: string,
  deviceId: string,
  options: { attached: boolean },
): void {
  const previous = entries.get(tunnelId);
  if (previous?.opening && previous.agentId === agentId && previous.deviceId === deviceId) {
    previous.opening = false;
    previous.registeredAtMs = Date.now();
    return;
  }
  if (previous) freeBufferedBytes(previous);
  entries.set(tunnelId, {
    agentId,
    deviceId,
    registeredAtMs: Date.now(),
    attached: options.attached,
    opening: false,
    frames: [],
    bufferedBytes: 0,
    agentDisconnectedAtMs: null,
    overflowed: false,
    ending: false,
    closePending: false,
    closeAttempts: 0,
    viewerRevoked: false,
    agentCloseSent: false,
  });
  ensureSweepTimer();
}

/** The agent that opened `tunnelId`, while the tunnel's relay state is held. */
export function getTunnelRelayOwner(tunnelId: string): string | undefined {
  return entries.get(tunnelId)?.agentId;
}

function exceedsEarlyFrameLimit(entry: TunnelRelayEntry, size: number, deviceBytes: number): boolean {
  if (entry.bufferedBytes + size > MAX_EARLY_FRAME_BYTES_PER_TUNNEL) return true;
  if (entry.bufferedBytes + size <= EARLY_FRAME_BYTES_RESERVED_PER_TUNNEL) return false;
  return deviceBytes + size > MAX_EARLY_FRAME_BYTES_PER_DEVICE
    || processBufferedBytes + size > MAX_EARLY_FRAME_BYTES_PER_PROCESS;
}

/**
 * Hold an agent frame until a browser attaches. Returns false (frame dropped)
 * when the tunnel is unknown, already attached, or a byte cap would be passed.
 * The first refusal for a cap marks the tunnel overflowed: its frames are
 * dropped, every later frame is refused, and the tunnel is ended.
 */
export function bufferTunnelEarlyFrame(tunnelId: string, data: Uint8Array): boolean {
  const entry = entries.get(tunnelId);
  if (!entry || entry.attached || entry.overflowed) return false;
  const size = data.length + EARLY_FRAME_OVERHEAD_BYTES;
  const deviceBytes = deviceBufferedBytes.get(entry.deviceId) ?? 0;
  if (exceedsEarlyFrameLimit(entry, size, deviceBytes)) {
    entry.overflowed = true;
    freeBufferedBytes(entry);
    console.warn(`[TunnelRelayState] early-frame limit reached for tunnel ${tunnelId.slice(0, 12)}; ending it`);
    void endTunnelThenRelease(tunnelId, entry, TUNNEL_EARLY_DATA_LIMIT_REASON);
    return false;
  }
  entry.frames.push(new Uint8Array(data));
  entry.bufferedBytes += size;
  deviceBufferedBytes.set(entry.deviceId, deviceBytes + size);
  processBufferedBytes += size;
  return true;
}

/**
 * A browser attached: hand over the buffered frames and stop buffering. The
 * ownership entry stays until the tunnel ends. Returns null when the tunnel's
 * early frames passed a limit: the browser must be closed, not relayed a
 * stream with a gap.
 */
export function takeTunnelEarlyFramesOnAttach(tunnelId: string): Uint8Array[] | null {
  const entry = entries.get(tunnelId);
  if (!entry) return [];
  if (entry.overflowed) return null;
  const frames = entry.frames;
  freeBufferedBytes(entry);
  entry.attached = true;
  return frames;
}

/** Release a tunnel's ownership and buffered frames. Safe to call more than once. */
export function releaseTunnelRelayState(tunnelId: string): boolean {
  const entry = entries.get(tunnelId);
  if (!entry) return false;
  freeBufferedBytes(entry);
  entries.delete(tunnelId);
  stopSweepTimerIfIdle();
  return true;
}

/** The agent's socket on this process closed; its tunnels may still come back with it. */
export function noteTunnelAgentDisconnected(agentId: string, nowMs: number = Date.now()): void {
  for (const entry of entries.values()) {
    if (entry.agentId === agentId && entry.agentDisconnectedAtMs === null) {
      entry.agentDisconnectedAtMs = nowMs;
    }
  }
}

/** Whether a tunnel of the agent is held on this process. */
export function holdsTunnelRelays(agentId: string): boolean {
  for (const entry of entries.values()) if (entry.agentId === agentId) return true;
  return false;
}

/**
 * The agent has left this process (#13656 W3b): its tunnels that no browser has
 * opened yet end at once, with the frames held for them. Called through
 * routes/agentMoveTeardown.ts, only with slots configured.
 */
export function endUnattachedTunnelsOnAgentMove(agentId: string): void {
  for (const [tunnelId, entry] of entries) if (entry.agentId === agentId) endMovedTunnel(tunnelId, entry);
}

function endMovedTunnel(tunnelId: string, entry: TunnelRelayEntry): void {
  void endUnattached(tunnelId, entry, AGENT_DISCONNECTED_REASON);
}

async function endUnattached(tunnelId: string, entry: TunnelRelayEntry, reason: string): Promise<void> {
  if (entry.attached || entry.closePending) return;
  freeBufferedBytes(entry);
  // Refuses later frames, and a browser that attaches meanwhile: it would get a stream with a gap.
  entry.overflowed = true;
  entry.endReason = reason;
  await endTunnelThenRelease(tunnelId, entry, reason);
}

/**
 * End a tunnel that no browser has opened yet. What fails, the row's update
 * included, is tried again by the sweep. Returns false when a browser holds the
 * tunnel, or it is not known here: then the caller ends it.
 */
export async function endTunnelWithoutViewer(tunnelId: string, reason: string): Promise<boolean> {
  const entry = entries.get(tunnelId);
  if (!entry || entry.attached) return false;
  await endUnattached(tunnelId, entry, reason);
  return true;
}

/**
 * With slots configured, hold a tunnel from the moment its open was sent, not
 * only from the agent's answer: when the agent moves in between, the answer goes
 * to another process and may never come, and the row would stay open. Call it
 * once the row is committed, and only with slots configured.
 *
 * `sentOn` is the connection token of the socket the open went out on. When that
 * one has ended before the commit, nothing here saw it end, and the open may
 * have been lost with it, also when the agent is connected here again: the
 * tunnel ends now.
 */
export function trackOpeningTunnel(tunnelId: string, agentId: string, deviceId: string, sentOn: string | null): void {
  if (entries.has(tunnelId)) return;
  registerTunnelRelay(tunnelId, agentId, deviceId, { attached: false });
  const entry = entries.get(tunnelId)!;
  entry.opening = true;
  if (sentOn === null || !holdsLiveAgentSocket(agentId, sentOn)) endMovedTunnel(tunnelId, entry);
}

/** The agent connected to this process again; a later drop starts a new grace. */
export function noteTunnelAgentReconnected(agentId: string): void {
  for (const entry of entries.values()) {
    if (entry.agentId === agentId) entry.agentDisconnectedAtMs = null;
  }
}

/**
 * End a tunnel that no browser holds: mark a not-yet-attached session row
 * disconnected, revoke its viewer tokens and tell the agent to close the
 * tunnel socket, relayed to whichever API process holds its connection.
 * Returns true when there is nothing left to do: the tokens were revoked and
 * the close was sent (or may have been), or the row was not this tunnel's to
 * end. Once the row is ended here the entry is marked `closePending`. The
 * revocation and the close are independent: each is tried whether or not the
 * other succeeded, and a later call retries only the one not yet done.
 */
async function endUnattachedTunnel(
  tunnelId: string,
  entry: TunnelRelayEntry,
  reason: string,
): Promise<boolean> {
  if (!entry.closePending) {
    const ended = await withSystemDbAccessContext(async () =>
    db
      .update(tunnelSessions)
      .set({ status: 'disconnected', endedAt: new Date(), errorMessage: reason, endReason: 'never_connected' })
      .where(and(
        eq(tunnelSessions.id, tunnelId),
        inArray(tunnelSessions.status, [...NOT_ATTACHED_STATUSES]),
      ))
      .returning({ id: tunnelSessions.id }),
    );
    if (ended.length === 0) return true;
    entry.closePending = true;
  }
  entry.closeAttempts += 1;
  if (!entry.viewerRevoked) {
    try {
      await revokeViewerSession(tunnelId);
      entry.viewerRevoked = true;
    } catch (err) {
      console.error(`[TunnelRelayState] failed to revoke viewer tokens for tunnel ${tunnelId.slice(0, 12)}:`, err);
    }
  }
  if (!entry.agentCloseSent) {
    const stop: AgentStopCommand = { id: `tun-close-${tunnelId}`, type: 'tunnel_close', payload: { tunnelId } };
    try {
      if (apiSlotsConfigured()) {
        // Repeats it until the agent answers, so there is nothing left to retry
        // here, once it is taken. Not taken when every cap is full: the next
        // sweep offers it again (#14399 item 3).
        entry.agentCloseSent = deliverAgentStop(entry.agentId, stop);
      } else {
        // The relay refuses to run inside a held DB context.
        const outcome = await runOutsideDbContext(() => dispatchCommandToAgent(entry.agentId, stop));
        entry.agentCloseSent = outcome.status === 'sent' || outcome.status === 'indeterminate';
      }
    } catch (err) {
      console.error(`[TunnelRelayState] failed to send the close for tunnel ${tunnelId.slice(0, 12)}:`, err);
    }
  }
  return entry.viewerRevoked && entry.agentCloseSent;
}

/**
 * End an unattached tunnel's session row, then release its relay state. If
 * the row update fails the entry is kept, so the session row is never left
 * open without it, and the next sweep tries again. If the row was ended but
 * the viewer tokens could not be revoked or the close did not reach the
 * agent, the entry is kept too and the next sweep retries those, up to
 * `TUNNEL_CLOSE_MAX_ATTEMPTS` times. If a browser attached meanwhile, the
 * entry stays with it and its lifecycle releases it.
 */
async function endTunnelThenRelease(tunnelId: string, entry: TunnelRelayEntry, reason: string): Promise<void> {
  if (entry.ending) return;
  entry.ending = true;
  let done = false;
  try {
    done = await endUnattachedTunnel(tunnelId, entry, reason);
  } catch (err) {
    console.error(`[TunnelRelayState] failed to end tunnel ${tunnelId.slice(0, 12)}:`, err);
  } finally {
    entry.ending = false;
  }
  if (!done) {
    if (!entry.closePending || entry.closeAttempts < TUNNEL_CLOSE_MAX_ATTEMPTS) return;
    console.warn(`[TunnelRelayState] could not close tunnel ${tunnelId.slice(0, 12)} on the agent after ${entry.closeAttempts} attempts; releasing it`);
  }
  if (entries.get(tunnelId) === entry && !entry.attached) releaseTunnelRelayState(tunnelId);
}

async function runSweep(nowMs: number): Promise<void> {
  const toEnd: Array<{
    tunnelId: string;
    entry: TunnelRelayEntry;
    reason: string;
    /** For an agent-disconnect end: the disconnect whose grace ran out. */
    disconnectedAtMs?: number;
  }> = [];

  for (const [tunnelId, entry] of entries) {
    if (entry.closePending) {
      toEnd.push({ tunnelId, entry, reason: '' });
      continue;
    }
    if (entry.attached) continue;
    if (entry.overflowed) {
      toEnd.push({ tunnelId, entry, reason: entry.endReason ?? TUNNEL_EARLY_DATA_LIMIT_REASON });
      continue;
    }
    if (nowMs - entry.registeredAtMs >= TUNNEL_ATTACH_DEADLINE_MS) {
      toEnd.push({ tunnelId, entry, reason: 'Tunnel was not attached in time' });
      continue;
    }
    if (entry.agentDisconnectedAtMs !== null) {
      if (isAgentConnected(entry.agentId)) {
        entry.agentDisconnectedAtMs = null;
      } else if (nowMs - entry.agentDisconnectedAtMs >= TUNNEL_AGENT_RECONNECT_GRACE_MS) {
        toEnd.push({ tunnelId, entry, reason: AGENT_DISCONNECTED_REASON, disconnectedAtMs: entry.agentDisconnectedAtMs });
      }
    }
  }

  // Session rows can end in another process (REST close, teardown, expiry).
  // Release any entry whose row is gone or no longer open.
  const ids = [...entries.keys()];
  for (let i = 0; i < ids.length; i += STATUS_READ_BATCH) {
    const batch = ids.slice(i, i + STATUS_READ_BATCH);
    let rows: Array<{ id: string; status: string }>;
    try {
      rows = await withSystemDbAccessContext(async () =>
        db
          .select({ id: tunnelSessions.id, status: tunnelSessions.status })
          .from(tunnelSessions)
          .where(inArray(tunnelSessions.id, batch))
          .limit(batch.length),
      );
    } catch (err) {
      // Keep the entries; the attach deadline still bounds unattached ones.
      console.error('[TunnelRelayState] session status read failed:', err);
      break;
    }
    const open = new Set(
      rows
        .filter((row) => (OPEN_TUNNEL_STATUSES as readonly string[]).includes(row.status))
        .map((row) => row.id),
    );
    for (const id of batch) {
      // An entry whose row this process ended stays until its close is done.
      if (!open.has(id) && !entries.get(id)?.closePending) releaseTunnelRelayState(id);
    }
  }

  for (const item of toEnd) {
    // Released above when its row was already not open; nothing to end.
    if (entries.get(item.tunnelId) !== item.entry) continue;
    // The sweep awaited the status read (and earlier ends) since it picked
    // this tunnel: a browser may have attached, or the agent come back. (A
    // tunnel whose row is already ended here only has its close retried.)
    if (!item.entry.closePending) {
      if (item.entry.attached) continue;
      if (item.disconnectedAtMs !== undefined) {
        // A reconnect cleared it, or a reconnect and a fresh drop replaced it
        // with a disconnect that gets its own grace.
        if (item.entry.agentDisconnectedAtMs !== item.disconnectedAtMs) continue;
        if (isAgentConnected(item.entry.agentId)) {
          item.entry.agentDisconnectedAtMs = null;
          continue;
        }
      }
    }
    await endTunnelThenRelease(item.tunnelId, item.entry, item.reason);
  }
}

/** One sweep pass. Runs on an interval while any entry is held; exported for tests. */
export async function sweepTunnelRelayState(nowMs: number = Date.now()): Promise<void> {
  if (sweepInFlight) return sweepInFlight;
  sweepInFlight = runSweep(nowMs).finally(() => {
    sweepInFlight = null;
  });
  return sweepInFlight;
}

export function getTunnelRelayStats(deviceId?: string): {
  tunnels: number;
  bufferedBytes: number;
  deviceBufferedBytes: number;
} {
  return {
    tunnels: entries.size,
    bufferedBytes: processBufferedBytes,
    deviceBufferedBytes: deviceId ? deviceBufferedBytes.get(deviceId) ?? 0 : 0,
  };
}

export function __resetTunnelRelayStateForTest(): void {
  entries.clear();
  deviceBufferedBytes.clear();
  processBufferedBytes = 0;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  sweepInFlight = null;
}
