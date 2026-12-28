import { z } from 'zod';
import type { Redis } from 'ioredis';
import type { MonitoringConfigUpdate } from '../routes/agents/helpers';
import { watchKey } from './monitoringActiveWatches';
import { redactSecretsDeep } from './secretRedaction';

/**
 * Service/process check results reported by an agent
 * (`PUT /agents/:id/monitoring-results`).
 *
 * What one device can make the server store is bounded by its configuration:
 *  - each element is checked on its own; a malformed one is dropped, not
 *    allowed to fail the whole batch; an oversized `details` is cut to its
 *    cap and marked, the result kept;
 *  - only results for watches the device is configured to watch are kept
 *    (the same watch set the heartbeat delivers to the agent), one per watch
 *    per request, under the configured name;
 *  - at most one stored row per watch per minimum interval (derived from the
 *    configured check interval): a result that arrives sooner replaces the
 *    watch's latest row, which keeps its first timestamp; one device's
 *    reports are serialized by a transaction-scoped advisory lock;
 *  - consecutive-failure counters live in ONE Redis hash per device, with a
 *    field cap; a field expires a TTL after its own last failure;
 *  - real-time events are capped per request.
 */

/** `service_process_check_results.name` is varchar(255). */
export const MAX_MONITORING_RESULT_NAME_LENGTH = 255;

/**
 * Serialized size limit for the free-form `details` object. The agent sends
 * an error message or a unit state there, well under this; a larger object is
 * cut to fit and marked `truncated: true`.
 */
export const MAX_MONITORING_RESULT_DETAILS_BYTES = 2 * 1024;

/** Ceiling on a `details` object before it is cut (the request body cap bounds it too). */
const MAX_RAW_DETAILS_BYTES = 1024 * 1024;

/**
 * Most consecutive-failure counters kept for one device. Equal to the
 * per-request result cap, which is itself sized above any real watch set.
 */
export const MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE = 1000;

/** Most `monitoring.check_failed` / `check_recovered` events one request publishes. */
export const MAX_MONITORING_EVENTS_PER_REQUEST = 256;

/** The failure-counter hash lives this long after its last failure. */
export const MONITORING_FAILURE_COUNTER_TTL_SECONDS = 3600;

const CHECK_STATUSES = ['running', 'stopped', 'not_found', 'error'] as const;
export type MonitoringCheckStatus = (typeof CHECK_STATUSES)[number];

const monitoringResultSchema = z.object({
  watchType: z.enum(['service', 'process']),
  name: z.string().min(1).max(MAX_MONITORING_RESULT_NAME_LENGTH),
  // An unknown status is stored as 'error', as before.
  status: z.string().max(32),
  cpuPercent: z.number().finite().min(0).max(100_000).optional(),
  memoryMb: z.number().finite().min(0).max(1_000_000_000).optional(),
  pid: z.number().int().min(0).max(2_147_483_647).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  autoRestartAttempted: z.boolean().optional(),
  autoRestartSucceeded: z.boolean().nullable().optional(),
});

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf-8');
}

/**
 * Returns `details` unchanged when it fits MAX_MONITORING_RESULT_DETAILS_BYTES.
 * Otherwise keeps entries in order while they fit, shortening a string value
 * that does not, and adds `truncated: true`.
 */
export function capMonitoringDetails(details: Record<string, unknown>): Record<string, unknown> {
  if (byteLength(details) <= MAX_MONITORING_RESULT_DETAILS_BYTES) return details;
  const out: Record<string, unknown> = { truncated: true };
  for (const [key, value] of Object.entries(details)) {
    if (key === 'truncated') continue;
    const candidate = { ...out, [key]: value };
    if (byteLength(candidate) <= MAX_MONITORING_RESULT_DETAILS_BYTES) {
      out[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      let lo = 0;
      let hi = value.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (byteLength({ ...out, [key]: value.slice(0, mid) }) <= MAX_MONITORING_RESULT_DETAILS_BYTES) lo = mid;
        else hi = mid - 1;
      }
      if (lo > 0) out[key] = value.slice(0, lo);
    }
    break;
  }
  return out;
}

export interface MonitoringResult {
  watchType: 'service' | 'process';
  name: string;
  status: MonitoringCheckStatus;
  cpuPercent: number | null;
  memoryMb: number | null;
  pid: number | null;
  details: Record<string, unknown> | null;
  autoRestartAttempted: boolean;
  autoRestartSucceeded: boolean | null;
}

/** Validates each element on its own; returns the valid ones and how many were dropped. */
export function parseMonitoringResults(raw: readonly unknown[]): { results: MonitoringResult[]; dropped: number } {
  const results: MonitoringResult[] = [];
  let dropped = 0;
  for (const element of raw) {
    const parsed = monitoringResultSchema.safeParse(element);
    if (!parsed.success || (parsed.data.details !== undefined && byteLength(parsed.data.details) > MAX_RAW_DETAILS_BYTES)) {
      dropped += 1;
      continue;
    }
    const r = parsed.data;
    results.push({
      watchType: r.watchType,
      name: r.name,
      status: (CHECK_STATUSES as readonly string[]).includes(r.status) ? (r.status as MonitoringCheckStatus) : 'error',
      cpuPercent: r.cpuPercent ?? null,
      memoryMb: r.memoryMb ?? null,
      pid: r.pid ?? null,
      // Redact before cutting: a secret split by the cap would no longer
      // match the redaction patterns.
      details: r.details ? capMonitoringDetails(redactSecretsDeep(r.details) as Record<string, unknown>) : null,
      autoRestartAttempted: r.autoRestartAttempted === true,
      autoRestartSucceeded: typeof r.autoRestartSucceeded === 'boolean' ? r.autoRestartSucceeded : null,
    });
  }
  return { results, dropped };
}

/**
 * Keeps one result per watch (the last one in the batch) and, when the
 * device's watch set is known, only results for configured watches, renamed
 * to the configured name. Matching is case-insensitive on the name, as in
 * the device views (`watchKey`).
 *
 * `config` null or undefined means the watch set could not be resolved this
 * time: results are kept (still one per watch and within the per-request and
 * per-device caps) rather than lost on a transient resolver error.
 */
export function selectConfiguredResults(
  results: readonly MonitoringResult[],
  config: MonitoringConfigUpdate | null | undefined,
): { accepted: MonitoringResult[]; dropped: number; watchSetKnown: boolean } {
  const configured = config
    ? new Map(config.watches.map((w) => [watchKey(w.watch_type, w.name), w.name]))
    : null;

  const byKey = new Map<string, MonitoringResult>();
  let dropped = 0;
  for (const result of results) {
    const key = watchKey(result.watchType, result.name);
    let name = result.name;
    if (configured) {
      const configuredName = configured.get(key);
      if (configuredName === undefined) {
        dropped += 1;
        continue;
      }
      name = configuredName;
    }
    if (byKey.has(key)) {
      dropped += 1;
      byKey.delete(key);
    }
    byKey.set(key, { ...result, name });
  }
  return { accepted: [...byKey.values()], dropped, watchSetKnown: configured !== null };
}

/**
 * Shortest gap between two stored rows of one watch. The agent runs a pass
 * every `check_interval_seconds` (at least 10) and also each time it restarts
 * its checks, which it does on every heartbeat that delivers the monitoring
 * settings (every 60 s by default), so its regular passes are never closer
 * than min(interval, 60 s). Half of that leaves every regular pass its own
 * row; only a pass that lands right after another (a tick racing the
 * heartbeat restart, a retried upload) replaces it. 5 s when the watch set,
 * and so the interval, is unknown.
 */
export function monitoringResultMinIntervalMs(checkIntervalSeconds: number | null | undefined): number {
  if (typeof checkIntervalSeconds !== 'number' || !Number.isFinite(checkIntervalSeconds)) return 5_000;
  const regularGapSeconds = Math.min(Math.max(10, checkIntervalSeconds), 60);
  return Math.max(5, regularGapSeconds / 2) * 1000;
}

export interface LatestMonitoringRow {
  id: string;
  watchType: string;
  name: string;
  timestamp: Date;
}

/**
 * Splits accepted results into new rows and replacements of a watch's latest
 * row. `latest` holds the device's rows for these watches newest first; a
 * watch whose latest row is less than `minIntervalMs` old has that row
 * replaced (the newest reading wins, nothing is lost), any other gets a row.
 * A replacement keeps the row's timestamp, so the window is anchored to the
 * row's first reading and readings that keep arriving sooner than the window
 * still get a new row once it has passed.
 */
export function planMonitoringWrites(
  accepted: readonly MonitoringResult[],
  latest: readonly LatestMonitoringRow[],
  now: Date,
  minIntervalMs: number,
): { inserts: MonitoringResult[]; replacements: Array<{ id: string; result: MonitoringResult }> } {
  const newest = new Map<string, LatestMonitoringRow>();
  for (const row of latest) {
    const key = watchKey(row.watchType, row.name);
    if (!newest.has(key)) newest.set(key, row);
  }
  const inserts: MonitoringResult[] = [];
  const replacements: Array<{ id: string; result: MonitoringResult }> = [];
  for (const result of accepted) {
    const row = newest.get(watchKey(result.watchType, result.name));
    if (row && now.getTime() - row.timestamp.getTime() < minIntervalMs) {
      replacements.push({ id: row.id, result });
    } else {
      inserts.push(result);
    }
  }
  return { inserts, replacements };
}

export function monitoringFailureCounterKey(deviceId: string): string {
  return `svc-mon:failures:${deviceId}`;
}

/**
 * KEYS[1] the device's counter hash; ARGV[1] field cap; ARGV[2] TTL seconds;
 * ARGV[3] the current time (epoch seconds); then (op, field) pairs. Each field
 * holds `count:lastFailureEpoch`. First, every field whose last failure is
 * older than the TTL is removed, so a watch that failed and was then removed
 * from the configuration does not keep its count while the device reports
 * other watches. 'f' (failure) increments the field and stamps it, unless the
 * field is new and the hash is already at the cap (returns -1). 'r' (running)
 * deletes the field and returns its previous count. The hash's own TTL is
 * refreshed only when a failure was counted.
 */
const FAILURE_COUNTER_SCRIPT = `
local cap = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cutoff = now - ttl
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  local stamp = tonumber(string.match(all[i + 1], ':(%d+)$'))
  if stamp == nil or stamp <= cutoff then
    redis.call('HDEL', KEYS[1], all[i])
  end
end
local counted = false
local out = {}
for i = 4, #ARGV, 2 do
  local op = ARGV[i]
  local field = ARGV[i + 1]
  local previous = redis.call('HGET', KEYS[1], field)
  local count = 0
  if previous then
    count = tonumber(string.match(previous, '^(%d+):')) or 0
  end
  if op == 'f' then
    if previous or redis.call('HLEN', KEYS[1]) < cap then
      count = count + 1
      redis.call('HSET', KEYS[1], field, count .. ':' .. now)
      counted = true
      out[#out + 1] = count
    else
      out[#out + 1] = -1
    end
  else
    redis.call('HDEL', KEYS[1], field)
    out[#out + 1] = count
  end
end
if counted then
  redis.call('EXPIRE', KEYS[1], ttl)
end
return out
`;

/**
 * Updates the device's consecutive-failure counters in one round trip.
 * Returns, per result in order, the failure count after a failure, the count
 * before a recovery, or -1 for a failure not counted because the hash is at
 * its field cap. A Redis error (including a refused write when Redis is out
 * of memory) is thrown to the caller. Counters are keyed by watch type and
 * name, so a service and a process of the same name count apart.
 */
export async function applyMonitoringFailureCounters(
  redis: Redis,
  deviceId: string,
  results: ReadonlyArray<Pick<MonitoringResult, 'watchType' | 'name' | 'status'>>,
  nowMs: number = Date.now(),
): Promise<number[]> {
  if (results.length === 0) return [];
  const args: Array<string | number> = [
    MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE,
    MONITORING_FAILURE_COUNTER_TTL_SECONDS,
    Math.floor(nowMs / 1000),
  ];
  for (const result of results) {
    args.push(result.status === 'running' ? 'r' : 'f', `${result.watchType}:${result.name}`);
  }
  const reply = await redis.eval(FAILURE_COUNTER_SCRIPT, 1, monitoringFailureCounterKey(deviceId), ...args);
  return Array.isArray(reply) ? reply.map((value) => Number(value)) : [];
}
