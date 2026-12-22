/**
 * What has been requested for a device's group re-evaluation and not yet
 * evaluated, shared by every process (#14248, #13656 W4b).
 *
 * The queue coalesces requests for one device into one job under a fixed id.
 * Merging into that job is a read-then-write, and an `add` under an id that
 * already exists is dropped, so two processes requesting at the same time
 * could lose one request's changed fields. Every request therefore records its
 * fields here first, atomically, and the fixed-id job evaluates the union of
 * its own payload and this record (`jobs/deviceGroupJobs.ts`).
 *
 * One Redis hash per device: one entry per changed field, plus one for
 * `device.created` (which subsumes every field). The value is a token unique
 * to the request that wrote it last. An entry is removed only while it still
 * holds the token that was read, so a field reported again during its own
 * evaluation stays recorded. A plain set cannot tell the two reports apart.
 *
 * The hash is bounded by the field names a device can report, disappears when
 * its last entry is removed, and expires `PENDING_TTL_MS` after the last
 * request. It uses the queue's own connection: it is reachable whenever the
 * job itself is.
 *
 * Nothing here throws. The caller is told about a failure and takes a path
 * that does not need this record.
 */
import { randomUUID } from 'node:crypto';

import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { Counter } from 'prom-client';

import { metricsRegistry } from '../services/metricsRegistry';

/** Far longer than a job waits, queue backlog and retries included. */
export const PENDING_TTL_MS = 24 * 60 * 60_000;

export const DEVICE_GROUP_REEVAL_PENDING_ERRORS_METRIC = 'breeze_device_group_reeval_pending_errors_total';

const CREATED_ENTRY = 'event:device.created';
const FIELD_PREFIX = 'field:';

/** Entry name to the token it held when read or written. */
export type PendingTokens = Record<string, string>;

export interface PendingReevaluation {
  eventType: 'device.created' | 'device.updated';
  changedFields: string[];
  tokens: PendingTokens;
}

type Operation = 'record' | 'read' | 'clear';

/**
 * `record`: the request was queued as a job of its own. `read`: the job
 * evaluated every group. `clear`: entries stay and are evaluated once more.
 */
export const pendingReevaluationErrors: Counter<'operation'> =
  (metricsRegistry.getSingleMetric(DEVICE_GROUP_REEVAL_PENDING_ERRORS_METRIC) as Counter<'operation'> | undefined)
  ?? new Counter({
    name: DEVICE_GROUP_REEVAL_PENDING_ERRORS_METRIC,
    help: 'Failed Redis operations on the pending device group re-evaluation record (#14248)',
    labelNames: ['operation'],
    registers: [metricsRegistry],
  });

const lastLoggedAt = new Map<Operation, number>();

/** Counted every time, logged at most once a minute: heartbeats reach this. */
function failed(operation: Operation, deviceId: string, error: unknown): void {
  pendingReevaluationErrors.inc({ operation });
  const now = Date.now();
  if (now - (lastLoggedAt.get(operation) ?? 0) < 60_000) return;
  lastLoggedAt.set(operation, now);
  console.error(`[DeviceGroupJobs] pending re-evaluation ${operation} failed for device ${deviceId}:`, error);
}

export function pendingReevaluationKey(deviceId: string): string {
  return `breeze:device-groups:reeval-pending:${deviceId}`;
}

async function connection(queue: Queue): Promise<Redis> {
  return await queue.client as unknown as Redis;
}

function fromEntries(tokens: PendingTokens): PendingReevaluation {
  const entries = Object.keys(tokens);
  return {
    eventType: entries.includes(CREATED_ENTRY) ? 'device.created' : 'device.updated',
    changedFields: entries.filter((entry) => entry.startsWith(FIELD_PREFIX)).map((entry) => entry.slice(FIELD_PREFIX.length)),
    tokens,
  };
}

/** Record a request. Returns the entries it wrote, or null when that failed. */
export async function recordPendingReevaluation(
  queue: Queue,
  deviceId: string,
  request: Pick<PendingReevaluation, 'eventType' | 'changedFields'>,
): Promise<PendingTokens | null> {
  const token = randomUUID();
  const tokens: PendingTokens = {};
  if (request.eventType === 'device.created') tokens[CREATED_ENTRY] = token;
  for (const field of request.changedFields) tokens[`${FIELD_PREFIX}${field}`] = token;
  if (Object.keys(tokens).length === 0) return tokens;
  try {
    const key = pendingReevaluationKey(deviceId);
    const results = await (await connection(queue)).multi().hset(key, tokens).pexpire(key, PENDING_TTL_MS).exec();
    if (!results) throw new Error('Redis MULTI was aborted (EXEC returned null)');
    for (const [error] of results) if (error) throw error;
    return tokens;
  } catch (error) {
    failed('record', deviceId, error);
    return null;
  }
}

/** Everything recorded for the device, or null when it could not be read. */
export async function readPendingReevaluation(queue: Queue, deviceId: string): Promise<PendingReevaluation | null> {
  try {
    return fromEntries(await (await connection(queue)).hgetall(pendingReevaluationKey(deviceId)));
  } catch (error) {
    failed('read', deviceId, error);
    return null;
  }
}

/** Remove the entries that still hold the given token, then return the rest. */
const CLEAR_PENDING_LUA = `
for i = 1, #ARGV, 2 do
  if redis.call('HGET', KEYS[1], ARGV[i]) == ARGV[i + 1] then redis.call('HDEL', KEYS[1], ARGV[i]) end
end
return redis.call('HGETALL', KEYS[1])
`;

/**
 * Remove the entries whose token is unchanged. Returns what remains: requests
 * recorded since `tokens` was read. A failure removes nothing, reports
 * nothing remaining, and leaves the entries to the device's next job.
 */
export async function clearPendingReevaluation(
  queue: Queue,
  deviceId: string,
  tokens: PendingTokens,
): Promise<PendingReevaluation> {
  try {
    const rest = await (await connection(queue)).eval(
      CLEAR_PENDING_LUA, 1, pendingReevaluationKey(deviceId), ...Object.entries(tokens).flat(),
    ) as string[];
    const remaining: PendingTokens = {};
    for (let i = 0; i < rest.length; i += 2) remaining[rest[i]!] = rest[i + 1]!;
    return fromEntries(remaining);
  } catch (error) {
    failed('clear', deviceId, error);
    return fromEntries({});
  }
}
