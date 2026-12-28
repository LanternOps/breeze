/**
 * Whether every running server knows a feature (#15431).
 *
 * During an upgrade processes of two versions run side by side. A feature that
 * an older process would undo or misread may only start once none is left. Each
 * process says what it can do ({@link SERVER_FEATURES}):
 * - an API process in its instance record (instanceRegistry.ts); an older
 *   record or a bare token names nothing;
 * - a job process in the name of its BullMQ workers, which Redis keeps as the
 *   client name of the worker's connection; an older one has none.
 *
 * {@link readFeatureSupport} asks the processes that run now. That is not enough
 * alone: a worker that is closing drops its named connection first and may still
 * run a job. So the software deployment scheduler's tick keeps a note of how
 * long the answer has been good ({@link noteFeatureSupport}), and
 * {@link serverFeatureReady} wants two minutes of it, longer than the 90 seconds
 * that a stopping container gets, plus a good answer now.
 *
 * Every time is the Redis command TIME, read in the scripts, so the clocks of
 * the machines do not matter. Doubt is never "ok": an error, or no answer
 * within {@link FEATURE_CHECK_DEADLINE_MS}, is `unreadable`. Nothing here throws.
 *
 * With an empty SERVER_FEATURES nothing is read from Redis. The functions that
 * take a plain string and its queues are the inner ones, for tests.
 */
import { Queue } from 'bullmq';
import { listLiveInstances } from './instanceRegistry';
import { getBullMQConnection, getRedis } from './redis';
import {
  FEATURE_QUEUES,
  FEATURE_WORKER_NAME_PREFIX,
  SERVER_FEATURES,
  type FeatureQueues,
  type ServerFeature,
} from './serverFeatureNames';

export * from './serverFeatureNames';

export type FeatureSupport = { ok: true } | { ok: false; reason: 'old_process' | 'no_process' | 'no_worker' | 'unreadable' };
export type FeatureReadiness = FeatureSupport | { ok: false; reason: 'too_soon' };

export const FEATURE_CHECK_DEADLINE_MS = 3_000;
/** How long the note must have been good. */
const NOTE_MIN_AGE_MS = 120_000;
/** The oldest check that still counts; a longer gap between two checks starts the note again. */
const NOTE_MAX_GAP_MS = 180_000;
const NOTE_TTL_MS = 10 * 60_000;
const REFUSAL_LOG_INTERVAL_MS = 60 * 60_000;

const noteKey = (feature: string) => `server-feature:${feature}`;

/** `run`'s result, or a rejection after the deadline. The work itself is not cancelled. */
async function withDeadline<T>(run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('no answer from Redis'), { code: 'DEADLINE' })), FEATURE_CHECK_DEADLINE_MS);
  });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The kind of an error for a log line: never its message, which can name a machine. */
function errorKind(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown';
  const { code } = err as { code?: unknown };
  // A Redis error reply starts with its kind: NOPERM, LOADING, ERR.
  return typeof code === 'string' ? code : /^[A-Z]{3,}\b/.exec(err.message)?.[0] ?? err.name;
}

/** The features one entry of `Queue.getWorkers()` names; `null` when Redis did not say who it is. */
export function workerFeatures(client: Record<string, string | undefined>): string[] | null {
  // BullMQ answers one entry without `rawname` where Redis has no CLIENT LIST.
  if (typeof client.rawname !== 'string') return null;
  const marker = `:w:${FEATURE_WORKER_NAME_PREFIX}`;
  const at = client.rawname.indexOf(marker);
  return at < 0 ? [] : client.rawname.slice(at + marker.length).split(',').filter(Boolean);
}

/**
 * One queue handle per name on this process's BullMQ connection, for reading
 * only. Kept, because opening one asks Redis for its version.
 */
const handles = new WeakMap<object, Map<string, QueueHandle>>();

type WorkerList = Array<Record<string, string | undefined>>;
interface QueueHandle {
  queue: Queue;
  /** The read that waits for Redis: shared, so that callers do not pile up reads on a Redis that does not answer. */
  pending: Promise<WorkerList> | null;
}

/**
 * Redis lists the clients of all its database numbers, but the instance records
 * belong to one: leave out a worker that is certainly on another number than
 * `connection`, which another environment uses. In doubt it counts.
 */
function onDatabaseOf(connection: object, client: Record<string, string | undefined>): boolean {
  const own = (connection as { options?: { db?: unknown } }).options?.db;
  if (typeof own !== 'number' || !/^\d+$/.test(client.db ?? '')) return true;
  return Number(client.db) === own;
}

async function listWorkers(name: string): Promise<WorkerList> {
  const connection = getBullMQConnection();
  let byName = handles.get(connection);
  if (!byName) handles.set(connection, byName = new Map());
  let handle = byName.get(name);
  if (!handle) {
    handle = { queue: new Queue(name, { connection, skipMetasUpdate: true }), pending: null };
    // The shared connection logs its own errors; getWorkers rejects with ours.
    handle.queue.on('error', () => {});
    byName.set(name, handle);
  }
  const { queue } = handle;
  const pending = handle.pending ??= queue.getWorkers();
  try {
    return (await pending).filter((client) => onDatabaseOf(connection, client));
  } catch (err) {
    // A handle whose first contact failed stays failed: open a new one next time.
    if (byName.get(name) === handle) {
      byName.delete(name);
      void queue.close().catch(() => {});
    }
    throw err;
  } finally {
    if (handle.pending === pending) handle.pending = null;
  }
}

async function askProcesses(feature: string, queues: FeatureQueues): Promise<FeatureSupport> {
  const [instances, required, optional] = await Promise.all([
    listLiveInstances(),
    Promise.all(queues.atLeastOne.map(listWorkers)),
    Promise.all(queues.ifAny.map(listWorkers)),
  ]);
  const workers = [...required, ...optional].flat().map(workerFeatures);
  if (workers.includes(null)) throw Object.assign(new Error('Redis does not list its clients'), { code: 'NO_CLIENT_LIST' });
  if (instances.length === 0) return { ok: false, reason: 'no_process' };
  const named = [...instances.map((instance) => instance.features), ...workers];
  if (!named.every((features) => features?.includes(feature))) return { ok: false, reason: 'old_process' };
  if (required.some((list) => list.length === 0)) return { ok: false, reason: 'no_worker' };
  return { ok: true };
}

async function probe(feature: string, queues: FeatureQueues): Promise<{ support: FeatureSupport; error?: string }> {
  try {
    return { support: await withDeadline(() => askProcesses(feature, queues)) };
  } catch (err) {
    return { support: { ok: false, reason: 'unreadable' }, error: errorKind(err) };
  }
}

export async function checkFeatureSupport(feature: string, queues: FeatureQueues): Promise<FeatureSupport> {
  return (await probe(feature, queues)).support;
}

/** Asks the running processes now. Never throws. */
export async function readFeatureSupport(feature: ServerFeature): Promise<FeatureSupport> {
  // This process does not know the feature: it is itself too old.
  if (!SERVER_FEATURES.includes(feature)) return { ok: false, reason: 'old_process' };
  return checkFeatureSupport(feature, FEATURE_QUEUES[feature]);
}

const NOW_MS_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

// KEYS[1] the note; ARGV: longest gap, expiry, '1' to start again. A time that
// is no number, or later than now (a replica with an earlier clock took over),
// starts the note again too.
const WRITE_NOTE_LUA = `${NOW_MS_LUA}
local note = redis.call('HMGET', KEYS[1], 'since', 'checkedAt')
local since, checked = tonumber(note[1] or ''), tonumber(note[2] or '')
if ARGV[3] == '1' or not since or not checked or since > now or checked > now or now - checked > tonumber(ARGV[1]) then
  since = now
end
redis.call('HSET', KEYS[1], 'since', string.format('%.0f', since), 'checkedAt', string.format('%.0f', now))
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

// KEYS[1] the note; ARGV: least age, oldest check. 1 = good for long enough.
const READ_NOTE_LUA = `${NOW_MS_LUA}
local note = redis.call('HMGET', KEYS[1], 'since', 'checkedAt')
local since, checked = tonumber(note[1] or ''), tonumber(note[2] or '')
if not since or not checked or checked > now then return 0 end
if now - since < tonumber(ARGV[1]) or now - checked > tonumber(ARGV[2]) then return 0 end
return 1
`;

function redisOrThrow() {
  const redis = getRedis();
  if (!redis) throw Object.assign(new Error('Redis unavailable'), { code: 'NO_REDIS' });
  return redis;
}

/** Features whose note should have been deleted and may still be there: the next good check starts it again. */
const owedRestart = new Set<string>();
/** When each feature's refusal was logged last, on this process's monotonic clock. */
const refusalLoggedAt = new Map<string, number>();

function logRefusal(feature: string, reason: string): void {
  const now = performance.now();
  const last = refusalLoggedAt.get(feature);
  if (last !== undefined && now - last < REFUSAL_LOG_INTERVAL_MS) return;
  refusalLoggedAt.set(feature, now);
  console.warn(`[serverFeatures] ${feature} is not ready on every running server: ${reason} (logged at most once an hour)`);
}

/** Check one feature and keep its note. Never throws. */
export async function noteFeature(feature: string, queues: FeatureQueues): Promise<void> {
  const { support, error } = await probe(feature, queues);
  if (!support.ok) {
    logRefusal(feature, error ? `${support.reason} (${error})` : support.reason);
    try {
      await withDeadline(async () => redisOrThrow().del(noteKey(feature)));
    } catch {
      // Logged above, or by the next tick. The note is not renewed meanwhile.
      owedRestart.add(feature);
    }
    return;
  }
  try {
    await withDeadline(async () => redisOrThrow().eval(
      WRITE_NOTE_LUA, 1, noteKey(feature), String(NOTE_MAX_GAP_MS), String(NOTE_TTL_MS), owedRestart.has(feature) ? '1' : '0',
    ));
    owedRestart.delete(feature);
  } catch (err) {
    logRefusal(feature, `the note could not be written (${errorKind(err)})`);
  }
}

/** The software deployment scheduler's tick, once a minute, first, in its own try. Never throws. */
export async function noteFeatureSupport(): Promise<void> {
  await Promise.all(SERVER_FEATURES.map((feature) => noteFeature(feature, FEATURE_QUEUES[feature])));
}

export async function featureNoteReady(feature: string, queues: FeatureQueues): Promise<FeatureReadiness> {
  const readNote = async () => {
    try {
      return await withDeadline(async () => redisOrThrow().eval(
        READ_NOTE_LUA, 1, noteKey(feature), String(NOTE_MIN_AGE_MS), String(NOTE_MAX_GAP_MS),
      ));
    } catch {
      return null;
    }
  };
  const [support, note] = await Promise.all([checkFeatureSupport(feature, queues), readNote()]);
  // What is wrong now says more than the age of the note.
  if (!support.ok) return support;
  if (note === null) return { ok: false, reason: 'unreadable' };
  return note === 1 ? { ok: true } : { ok: false, reason: 'too_soon' };
}

/** The note has been true for 120 s or more, was checked at most 180 s ago, and readFeatureSupport is ok now. Never throws. */
export async function serverFeatureReady(feature: ServerFeature): Promise<FeatureReadiness> {
  if (!SERVER_FEATURES.includes(feature)) return { ok: false, reason: 'old_process' };
  return featureNoteReady(feature, FEATURE_QUEUES[feature]);
}
