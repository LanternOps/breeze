/**
 * Per-connection message-rate budget for the agent WebSocket's `onMessage`
 * dispatch (`routes/agentWs.ts`).
 *
 * `checkAgentWsRateLimitDistributed` bounds how often an agent credential can
 * OPEN a new connection, but once a socket is open there is no limit at all
 * on how fast it can send FRAMES on it — every frame runs JSON.parse plus
 * schema validation plus (for most message types) a DB/Redis-backed handler,
 * all on the shared event loop. A single connection sending frames as fast as
 * the transport allows can starve every OTHER agent's connection sharing the
 * process. This module adds a simple in-memory token bucket, one per socket,
 * checked at the very top of `onMessage` before any parsing or handler work.
 *
 * Scoped to the SOCKET, not the agent id: keyed by a `WeakMap` on the
 * `WSContext` instance itself, so state is per-connection and is reclaimed by
 * the garbage collector when the socket closes — nothing to reset between
 * reconnects, and nothing that can carry over across a test file's ~5,600-line
 * shared-state suite the way an agent-id-keyed map would (many tests reuse
 * the same literal agent id across cases; a fresh mock `ws` object per test
 * keeps each case's bucket independent).
 *
 * Sized against real agent-ws traffic: heartbeat ping/pong (one pair roughly
 * every `AGENT_PING_INTERVAL_MS`, tens of seconds), command results (one frame
 * per command, not a stream), the WS-fallback desktop/terminal streams, capped
 * at `agent/internal/remote/desktop/ws_stream.go`'s `MaxFPS` (1-30, default
 * 15), and tunnel data (VNC). The general refill rate and burst
 * capacity below sit comfortably above a 30fps video stream plus concurrent
 * terminal output. Tunnel data is not in that sum: it is a byte stream whose
 * pieces can be tiny and many, far above any other traffic here, so the data
 * of a tunnel the agent owns has limits of its own — see
 * `checkAgentWsTunnelBudget`.
 */

const DECIMAL_INT = /^[+-]?\d+(?:\.\d+)?$/;

function envInt(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw || !DECIMAL_INT.test(raw)) return defaultValue;
  return Math.trunc(Number(raw));
}

/** Burst capacity in messages — comfortably above a multi-second burst at the sustained refill rate. */
const AGENT_WS_MESSAGE_BUDGET_CAPACITY = envInt('AGENT_WS_MESSAGE_BUDGET_CAPACITY', 300);
/** Sustained refill rate in messages/second — well above a 30fps desktop stream plus terminal chatter. */
const AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = envInt('AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND', 60);

/**
 * SEPARATE budgets for the two message types that carry TERMINAL STATUS
 * (`command_result`, `update_status`) — see #3001: a silently dropped
 * `command_result` reads to an operator as a successful job vanishing,
 * reaped as "stalled" 15 minutes later with zero trace. Sharing the general
 * per-frame budget would reintroduce that exact symptom under sustained
 * throttling, since the general budget is deliberately type-blind.
 *
 * The two types get DIFFERENT ceilings, not one shared "terminal" bucket:
 *
 * - `command_result` volume is bounded by outstanding commands on a device
 *   (not a per-second stream like desktop/terminal frames), so it can
 *   afford real headroom for a reconnect flush of queued results — sized to
 *   a realistic burst, not an unbounded escape hatch from the general lane.
 * - `update_status` is a self-update notification a device sends at most a
 *   few times a day — it is also the frame type that serializes most on the
 *   database (each frame holds a per-frame transaction that serializes on
 *   the `devices` row). Giving it MORE
 *   throughput than the general lane would widen exactly the mechanism this
 *   whole budget exists to bound, so its ceiling sits AT the general lane's
 *   own default and must never be raised past it.
 *
 * Both lanes can still return 'close' on sustained abuse, same as the
 * general lane — a socket that floods exclusively with one terminal-state
 * type must not be immune to disconnection.
 */
const AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_CAPACITY = envInt('AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_CAPACITY', 600);
const AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_REFILL_PER_SECOND = envInt('AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_REFILL_PER_SECOND', 120);
/** At or below the general lane's own defaults — see the module doc above. Independently tunable, but never DEFAULTS above general. */
const AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_CAPACITY = envInt('AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_CAPACITY', AGENT_WS_MESSAGE_BUDGET_CAPACITY);
const AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_REFILL_PER_SECOND = envInt('AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_REFILL_PER_SECOND', AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND);

interface SocketBucket {
  tokens: number;
  lastRefillAt: number;
  /** Consecutive throttled frames since the bucket last had a token to give. */
  consecutiveDrops: number;
  /** Total throttled frames on this connection, for the close-on-sustained-abuse threshold and logging. */
  totalDrops: number;
}

export type AgentWsMessageBudgetVerdict = 'allow' | 'drop' | 'close';
export type AgentWsMessageBudgetKind = 'general' | 'command_result' | 'update_status';

const BUCKET_MAPS: Record<AgentWsMessageBudgetKind, WeakMap<object, SocketBucket>> = {
  general: new WeakMap(),
  command_result: new WeakMap(),
  update_status: new WeakMap(),
};

const BUCKET_CONFIG: Record<AgentWsMessageBudgetKind, { capacity: number; refillPerSecond: number }> = {
  general: { capacity: AGENT_WS_MESSAGE_BUDGET_CAPACITY, refillPerSecond: AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND },
  command_result: {
    capacity: AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_CAPACITY,
    refillPerSecond: AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_REFILL_PER_SECOND,
  },
  update_status: {
    capacity: AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_CAPACITY,
    refillPerSecond: AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_REFILL_PER_SECOND,
  },
};

/**
 * A socket that is STILL sending after this many consecutive throttled
 * frames is not bursting, it is sustaining abuse — close it rather than
 * dropping forever. Comfortably above any legitimate momentary burst once the
 * bucket is empty (a healthy agent backs off; nothing in the codebase retries
 * a WS frame in a tight loop). Shared across all three lanes: sustained abuse
 * is sustained abuse regardless of which message type it is dressed up as.
 */
const SUSTAINED_ABUSE_CLOSE_THRESHOLD = envInt('AGENT_WS_MESSAGE_BUDGET_CLOSE_THRESHOLD', 200);

let totalThrottledMessages = 0;
let totalClosedConnections = 0;

/**
 * Consume one token for `socketKey` (the live `WSContext`, used only as a
 * WeakMap identity — never read or serialized). Returns 'allow' when the
 * frame should proceed, 'drop' when it should be discarded (counted, logged
 * periodically — the caller decides whether that's silent or signalled), or
 * 'close' when the connection has sustained abuse past the point a
 * drop-and-count response is appropriate.
 *
 * `kind` selects one of three independent per-socket lanes — see the module
 * doc above for why `command_result` and `update_status` are sized
 * differently from each other, not shared. All three lanes can return
 * 'close' on sustained abuse.
 */
export function checkAgentWsMessageBudget(
  socketKey: object,
  agentId: string,
  now: number = Date.now(),
  kind: AgentWsMessageBudgetKind = 'general',
): AgentWsMessageBudgetVerdict {
  const bucketMap = BUCKET_MAPS[kind];
  const { capacity, refillPerSecond } = BUCKET_CONFIG[kind];

  let bucket = bucketMap.get(socketKey);
  if (!bucket) {
    bucket = {
      tokens: capacity,
      lastRefillAt: now,
      consecutiveDrops: 0,
      totalDrops: 0,
    };
    bucketMap.set(socketKey, bucket);
  }

  const elapsedMs = Math.max(0, now - bucket.lastRefillAt);
  if (elapsedMs > 0) {
    const refill = (elapsedMs / 1000) * refillPerSecond;
    bucket.tokens = Math.min(capacity, bucket.tokens + refill);
    bucket.lastRefillAt = now;
  }

  if (bucket.tokens < 1) {
    bucket.consecutiveDrops += 1;
    bucket.totalDrops += 1;
    totalThrottledMessages += 1;

    // Log the first drop and then periodically, not every drop — a sustained
    // flood would otherwise itself become a logging flood. The caller layers
    // its OWN unconditional error-level log on top of this for a terminal-kind
    // drop (see routes/agentWs.ts), so a lost command_result is never only
    // this periodic line.
    if (bucket.totalDrops === 1 || bucket.totalDrops % 100 === 0) {
      console.warn(
        `[AgentWs] Message-rate budget exceeded for agent ${agentId} `
        + `(dropped ${bucket.totalDrops} frame(s) on this connection, budget=${kind})`,
      );
    }

    if (bucket.consecutiveDrops >= SUSTAINED_ABUSE_CLOSE_THRESHOLD) {
      totalClosedConnections += 1;
      console.warn(
        `[AgentWs] Closing connection for agent ${agentId} after ${bucket.consecutiveDrops} `
        + `consecutive message-rate-budget drops on the ${kind} lane (sustained abuse)`,
      );
      for (const map of Object.values(BUCKET_MAPS)) map.delete(socketKey);
      return 'close';
    }

    return 'drop';
  }

  bucket.tokens -= 1;
  bucket.consecutiveDrops = 0;
  return 'allow';
}

/** Process-wide throttle metric, for observability/tests. */
export function getAgentWsMessageBudgetMetrics(): { throttled: number; closed: number } {
  return { throttled: totalThrottledMessages, closed: totalClosedConnections };
}

/** Test-only: reset the process-wide metrics between test cases. */
export function __resetAgentWsMessageBudgetMetricsForTest(): void {
  totalThrottledMessages = 0;
  totalClosedConnections = 0;
}

/** Like `envInt`, and the default as well for a value that is not above zero: no tunnel could live with it. */
function positiveEnvInt(name: string, defaultValue: number): number {
  const value = envInt(name, defaultValue);
  return value > 0 ? value : defaultValue;
}

/**
 * Tunnel data (`[0x03][36-byte tunnel id][data]`): one lane per tunnel and
 * socket, which counts messages and bytes.
 *
 * A tunnel carries a byte stream, and one with a gap is of no use. So nothing
 * is ever dropped in the middle: over the limit the tunnel ENDS (verdict
 * 'end'), and the agent's connection stays.
 *
 * The numbers are for agents that send one message per read from the target.
 * Such reads can be tens of bytes, and a screen update is hundreds or thousands
 * of them within a few milliseconds:
 * - 10,000 messages at once hold several such updates in a row; 4,000 a second
 *   is their steady rate. Agents that join their reads need a small part of it.
 * - 64 MB at once is two uncompressed 4K screens (33 MB each); 32 MB a second
 *   is one such screen every second, or a link of about 270 Mbit/s kept full.
 *
 * All tunnels of one connection together get what TUNNEL_LANES_IN_TOTAL lanes
 * hold. The tunnel whose frame does not fit ends; the others go on.
 */
const TUNNEL_MESSAGE_CAPACITY = positiveEnvInt('AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY', 10_000);
const TUNNEL_MESSAGE_REFILL_PER_SECOND = positiveEnvInt('AGENT_WS_TUNNEL_MESSAGE_BUDGET_REFILL_PER_SECOND', 4_000);
const TUNNEL_BYTE_CAPACITY = positiveEnvInt('AGENT_WS_TUNNEL_BYTE_BUDGET_CAPACITY', 64 * 1024 * 1024);
const TUNNEL_BYTE_REFILL_PER_SECOND = positiveEnvInt('AGENT_WS_TUNNEL_BYTE_BUDGET_REFILL_PER_SECOND', 32 * 1024 * 1024);

/** A tunnel alone is always held by its own lane first. */
const TUNNEL_LANES_IN_TOTAL = 2;

/** The server takes no larger frame of tunnel data (`onMessage` in routes/agentWs.ts). */
const TUNNEL_MAX_FRAME_BYTES = 1_000_000;

/**
 * After a tunnel ended, whatever the reason, its agent goes on sending until it
 * hears of it. For this long from the first such frame, and up to one burst of
 * the lane, they are dropped without counting against the connection.
 */
const TUNNEL_LATE_FRAMES_MS = 10_000;
/** A lane not used for this long is full again, so it can be forgotten. */
const TUNNEL_LANE_IDLE_MS = 60_000;

const TUNNEL_FRAME_TYPE = 0x03;
const TUNNEL_FRAME_HEADER_BYTES = 37;

interface TunnelTokens {
  messages: number;
  bytes: number;
  lastFrameAt: number;
}

interface TunnelLane extends TunnelTokens {
  /** It went over its limit. Nothing of this tunnel is relayed any more. */
  ended: boolean;
  /** Since when, and how much, came after the tunnel's end. */
  lateSince: number | null;
  lateMessages: number;
  lateBytes: number;
}

interface SocketTunnels {
  lanes: Map<string, TunnelLane>;
  /** What all tunnels of the socket together may still send. */
  total: TunnelTokens;
}

const TUNNEL_LANES = new WeakMap<object, SocketTunnels>();

function fullTunnelTokens(lanes: number, now: number): TunnelTokens {
  return { messages: lanes * TUNNEL_MESSAGE_CAPACITY, bytes: lanes * TUNNEL_BYTE_CAPACITY, lastFrameAt: now };
}

/** Refill `tokens`, which hold `lanes` lanes, up to `now`. */
function refillTunnelTokens(tokens: TunnelTokens, lanes: number, now: number): void {
  const laneSeconds = lanes * Math.max(0, now - tokens.lastFrameAt) / 1000;
  tokens.messages = Math.min(lanes * TUNNEL_MESSAGE_CAPACITY, tokens.messages + laneSeconds * TUNNEL_MESSAGE_REFILL_PER_SECOND);
  tokens.bytes = Math.min(lanes * TUNNEL_BYTE_CAPACITY, tokens.bytes + laneSeconds * TUNNEL_BYTE_REFILL_PER_SECOND);
  tokens.lastFrameAt = now;
}

const holdsFrame = (tokens: TunnelTokens, bytes: number): boolean => tokens.messages >= 1 && tokens.bytes >= bytes;

/**
 * Tunnels that went over their limit, oldest first. An agent that reconnects
 * before the end is through has a new socket, and its data still has the gap:
 * there the tunnel is ended again.
 */
const OVER_LIMIT_TUNNELS = new Set<string>();
const MAX_OVER_LIMIT_TUNNELS = 1_000;

/**
 * Remember, for every connection, that the tunnel went over its limit. Called
 * where the tunnel is ended: only for a connection whose credential still holds.
 */
export function rememberTunnelOverLimit(tunnelId: string): void {
  OVER_LIMIT_TUNNELS.add(tunnelId);
  if (OVER_LIMIT_TUNNELS.size <= MAX_OVER_LIMIT_TUNNELS) return;
  for (const oldest of OVER_LIMIT_TUNNELS) {
    OVER_LIMIT_TUNNELS.delete(oldest);
    return;
  }
}

export interface AgentWsTunnelFrame {
  tunnelId: string;
  /** Length of the whole frame. */
  bytes: number;
}

/** The tunnel a raw frame is for, or null when it is not tunnel data. */
export function readTunnelFrame(data: unknown): AgentWsTunnelFrame | null {
  const buf = Buffer.isBuffer(data) ? data : data instanceof ArrayBuffer ? Buffer.from(data) : null;
  if (!buf || buf.length <= TUNNEL_FRAME_HEADER_BYTES || buf[0] !== TUNNEL_FRAME_TYPE) return null;
  return { tunnelId: buf.toString('utf8', 1, TUNNEL_FRAME_HEADER_BYTES), bytes: buf.length };
}

/**
 * The verdict for a frame of tunnel data. `owned` is whether the agent owns the
 * tunnel now. A frame of a tunnel it does not own is general traffic, except
 * for a short time after a tunnel it used on this socket has ended.
 *
 * On top of the general verdicts: 'end' — the tunnel is over its limit: end it
 * and call `rememberTunnelOverLimit`
 * (returned once per tunnel and socket); 'late' — drop the frame, it is no abuse.
 */
export function checkAgentWsTunnelBudget(
  socketKey: object,
  agentId: string,
  frame: AgentWsTunnelFrame,
  owned: boolean,
  now: number = Date.now(),
): AgentWsMessageBudgetVerdict | 'end' | 'late' {
  let tunnels = TUNNEL_LANES.get(socketKey);
  let lane = tunnels?.lanes.get(frame.tunnelId);

  if (owned && !lane?.ended) {
    if (!tunnels) {
      tunnels = { lanes: new Map(), total: fullTunnelTokens(TUNNEL_LANES_IN_TOTAL, now) };
      TUNNEL_LANES.set(socketKey, tunnels);
    }
    const { lanes, total } = tunnels;
    if (!lane) {
      forgetIdleTunnelLanes(lanes, now);
      lane = {
        ...fullTunnelTokens(1, now),
        ended: false,
        lateSince: null,
        lateMessages: 0,
        lateBytes: 0,
      };
      lanes.set(frame.tunnelId, lane);
    }
    refillTunnelTokens(lane, 1, now);
    refillTunnelTokens(total, TUNNEL_LANES_IN_TOTAL, now);
    const fits = frame.bytes <= TUNNEL_MAX_FRAME_BYTES && holdsFrame(lane, frame.bytes) && holdsFrame(total, frame.bytes);
    if (fits && !OVER_LIMIT_TUNNELS.has(frame.tunnelId)) {
      for (const tokens of [lane, total]) {
        tokens.messages -= 1;
        tokens.bytes -= frame.bytes;
      }
      return 'allow';
    }
    lane.ended = true;
    lane.lateSince = now;
    console.warn(
      `[AgentWs] Tunnel ${frame.tunnelId.slice(0, 12)} of agent ${agentId} is over its limit; ending it `
      + `(frame of ${frame.bytes} bytes, room for ${Math.floor(lane.messages)} messages and ${Math.floor(lane.bytes)} bytes, `
      + `for all its tunnels ${Math.floor(total.messages)} and ${Math.floor(total.bytes)})`,
    );
    return 'end';
  }

  if (lane && isLateTunnelFrame(lane, frame.bytes, now)) return 'late';
  const verdict = checkAgentWsMessageBudget(socketKey, agentId, now);
  // Until its end is through, the tunnel still counts as owned: what is let
  // through here must not be relayed after the gap.
  return verdict === 'allow' && lane?.ended ? 'late' : verdict;
}

function isLateTunnelFrame(lane: TunnelLane, bytes: number, now: number): boolean {
  lane.lateSince ??= now;
  lane.lateMessages += 1;
  lane.lateBytes += bytes;
  return now - lane.lateSince < TUNNEL_LATE_FRAMES_MS
    && lane.lateMessages <= TUNNEL_MESSAGE_CAPACITY
    && lane.lateBytes <= TUNNEL_BYTE_CAPACITY;
}

function forgetIdleTunnelLanes(lanes: Map<string, TunnelLane>, now: number): void {
  for (const [tunnelId, lane] of lanes) {
    if (!lane.ended && now - lane.lastFrameAt >= TUNNEL_LANE_IDLE_MS) lanes.delete(tunnelId);
  }
}
