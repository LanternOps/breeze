import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Queue, RedisConnection, Worker } from 'bullmq';
import Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A BullMQ connection asks for the server's version (`INFO`) before it is ready.
 * When it is closed while that answer is outstanding, its start fails, and BullMQ
 * 5 reports the failure as an `error` event after `close()` has removed every
 * listener. Such an event throws, inside a `.catch()` that nobody waits for: an
 * unhandled "Connection is closed.", which ends a test run and is reported as
 * fatal when the API stops soon after its start.
 *
 * patches/bullmq@5.81.2.patch emits the event only when somebody listens, as
 * BullMQ 6 does. Delete this file with the BullMQ 6 upgrade (#10016).
 */
describe('a BullMQ connection that is closed while it starts', { timeout: 60_000 }, () => {
  const PATIENT = { timeout: 30_000, interval: 5 };
  let server: Server;
  let redis: Redis;
  let waitingForInfo: number;
  const sockets = new Set<Socket>();
  const emit = vi.spyOn(RedisConnection.prototype, 'emit');

  /** Answers every command but `INFO`, so that no connection gets ready. */
  function answer(socket: Socket): void {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      for (const command of data.toString().split(/(?=^\*\d+\r\n)/m)) {
        if (/\r\ninfo\r\n/i.test(command)) waitingForInfo += 1;
        else socket.write('+OK\r\n');
      }
    });
  }

  beforeEach(async () => {
    waitingForInfo = 0;
    emit.mockClear();
    server = createServer(answer);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    redis = new Redis({
      host: '127.0.0.1', port: (server.address() as AddressInfo).port, maxRetriesPerRequest: null, enableReadyCheck: false,
    });
  });
  afterEach(async () => {
    redis.disconnect();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise((resolve) => { server.close(resolve); });
  });

  const thrown = () => emit.mock.results.filter((result) => result.type === 'throw').map((result) => String(result.value));
  /** The failed start has reached the handler of the constructor. */
  const startsFailed = async (...connections: RedisConnection[]) => {
    await Promise.all(connections.map((connection) => expect(connection.client).rejects.toThrow('Connection is closed')));
    await new Promise((resolve) => { setImmediate(resolve); });
  };

  it('a worker: its own blocking connection', async () => {
    const worker = new Worker('close-while-starting', async () => undefined, { connection: redis as never, autorun: false });
    worker.on('error', () => undefined);
    const { blockingConnection } = worker as unknown as { blockingConnection: RedisConnection };
    // The shared connection and the worker's own.
    await vi.waitFor(() => expect(waitingForInfo).toBe(2), PATIENT);

    await worker.close();
    await startsFailed(blockingConnection);
    expect(thrown()).toEqual([]);
  });

  it('a queue: the shared connection, closed after it', async () => {
    const queue = new Queue('close-while-starting', { connection: redis as never });
    queue.on('error', () => undefined);
    const { connection } = queue as unknown as { connection: RedisConnection };
    await vi.waitFor(() => expect(waitingForInfo).toBeGreaterThan(0), PATIENT);

    await queue.close();
    redis.disconnect();
    await startsFailed(connection);
    expect(thrown()).toEqual([]);
  });

  it('still reports a start that fails while somebody listens', async () => {
    const queue = new Queue('close-while-starting', { connection: redis as never });
    const errors: string[] = [];
    queue.on('error', (error) => errors.push(error.message));
    const { connection } = queue as unknown as { connection: RedisConnection };
    await vi.waitFor(() => expect(waitingForInfo).toBeGreaterThan(0), PATIENT);

    redis.disconnect();
    await startsFailed(connection);
    expect(errors).toContain('Connection is closed.');
    await queue.close();
  });
});
