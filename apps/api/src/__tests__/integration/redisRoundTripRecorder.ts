/**
 * #13889 (W06 of #13883) — counts the Redis commands and round trips a request
 * issues, by wrapping ioredis' `Redis.prototype.sendCommand`.
 *
 * Every command reaches `sendCommand`. A command sent on its own is one round
 * trip. Commands queued on a `pipeline()` or `multi()` are handed to
 * `sendCommand` with the pipeline's private write buffer as the `stream`
 * argument, one fresh buffer per `exec()`, and the buffer writes them to the
 * socket together: every distinct buffer is one round trip. (A MULTI/EXEC
 * transaction therefore counts its MULTI and EXEC frames as commands, which
 * they are on the wire.)
 *
 * Only steady-state counts are meaningful: while a client is still connecting,
 * ioredis replays its offline queue through `sendCommand` a second time.
 *
 * Clients passed to `ignore` (the test's own fixture client) are not counted.
 */
import Redis from 'ioredis';

export interface RedisCall {
  /** Lower-case command name, e.g. `zadd`, `multi`, `evalsha`. */
  name: string;
  /** The pipeline write buffer this command went out with; null when sent alone. */
  pipeline: object | null;
  /** First application frames under the call, outermost last (`file:function`). */
  callers: string[];
}

export interface RedisCallSummary {
  commands: number;
  roundTrips: number;
  /** Per round trip: its command names, and who issued it. */
  trips: Array<{ commands: string[]; caller: string }>;
}

const state = {
  recording: false,
  calls: [] as RedisCall[],
  ignored: new WeakSet<object>(),
  installed: false,
};

const APP_FRAME = /\/apps\/api\/src\/(?!__tests__\/)([^:)]+):\d+:\d+/;

function appCallers(stack: string | undefined): string[] {
  if (!stack) return [];
  const out: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const file = APP_FRAME.exec(line)?.[1];
    if (!file || file.startsWith('services/redis.ts')) continue;
    const fn = /at (?:async )?([^\s(]+) \(/.exec(line)?.[1] ?? '<anonymous>';
    out.push(`${file}:${fn}`);
    if (out.length >= 4) break;
  }
  return out;
}

export function installRedisRoundTripRecorder(ignore: readonly object[] = []): void {
  for (const client of ignore) state.ignored.add(client);
  if (state.installed) return;
  state.installed = true;
  type Send = (this: Redis, command: { name: string }, stream?: object, node?: unknown) => unknown;
  const proto = Redis.prototype as unknown as { sendCommand: Send };
  const original = proto.sendCommand;
  proto.sendCommand = function sendCommandRecorded(this: Redis, command, stream, node) {
    if (state.recording && !state.ignored.has(this)) {
      state.calls.push({
        name: String(command?.name ?? '?').toLowerCase(),
        pipeline: stream && (stream as { isPipeline?: boolean }).isPipeline ? stream : null,
        callers: appCallers(new Error().stack),
      });
    }
    return original.call(this, command, stream, node);
  };
}

export function startRedisRecording(): void {
  state.calls = [];
  state.recording = true;
}

export function stopRedisRecording(): RedisCall[] {
  state.recording = false;
  const calls = state.calls;
  state.calls = [];
  return calls;
}

export function summarizeRedisCalls(calls: readonly RedisCall[]): RedisCallSummary {
  const trips: RedisCallSummary['trips'] = [];
  const byPipeline = new Map<object, { commands: string[]; caller: string }>();
  for (const call of calls) {
    const caller = call.callers.slice(0, 2).join(' < ') || '<unknown>';
    if (!call.pipeline) {
      trips.push({ commands: [call.name], caller });
      continue;
    }
    let trip = byPipeline.get(call.pipeline);
    if (!trip) {
      trip = { commands: [], caller };
      byPipeline.set(call.pipeline, trip);
      trips.push(trip);
    }
    trip.commands.push(call.name);
  }
  return { commands: calls.length, roundTrips: trips.length, trips };
}
