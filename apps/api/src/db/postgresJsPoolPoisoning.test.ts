import { EventEmitter } from 'node:events';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';

/**
 * Regression guard for the pool-poisoning bug behind #3214 (Breeze #3225).
 *
 * postgres.js 3.4.9 batched small writes behind a `setImmediate`. A socket that
 * died while that flush was still queued left the connection's write state
 * stuck, so no later flush was ever scheduled: every reconnect's StartupMessage
 * never reached the wire, the handshake hit `connect_timeout`, and the pool decayed
 * until the process restarted. Breeze carried a local patch for it until
 * postgres.js 4.x fixed it upstream. These tests now guard that the upstream
 * fix holds: after a socket closes right after connecting, the reconnect still
 * puts its handshake on the wire.
 *
 * Upstream issues closed by postgres.js 4.0:
 * - https://github.com/porsager/postgres/issues/1189
 * - https://github.com/porsager/postgres/issues/1208
 * - https://github.com/porsager/postgres/issues/1223
 * - https://github.com/porsager/postgres/issues/1248
 * - https://github.com/porsager/postgres/issues/1250
 * - https://github.com/porsager/postgres/issues/1358 (3.4.9 hang scenarios confirmed gone in 4.x)
 *
 * `db/dbPoolHealthMonitor.ts` stays as defense-in-depth: it detects pool
 * degradation from any cause.
 */

interface FakeSocket extends EventEmitter {
  readyState: string;
  bytesWritten: number;
  setKeepAlive(): void;
  write(buf: Buffer | string): boolean;
  destroy(): void;
  end(): void;
}

function createFakeSocket(): FakeSocket {
  const s = new EventEmitter() as FakeSocket;
  s.readyState = 'open';
  s.bytesWritten = 0;
  s.setKeepAlive = () => {};
  s.write = (buf: Buffer | string) => {
    s.bytesWritten += Buffer.byteLength(buf as Buffer);
    return true;
  };
  s.destroy = () => {
    s.readyState = 'closed';
  };
  s.end = () => {
    s.readyState = 'closed';
  };
  return s;
}

/**
 * Drives postgres.js against fake sockets supplied through its `socket` option.
 * With that option set, no TCP, TLS or real host is involved: the driver writes
 * its StartupMessage straight to the fake socket. The observable behavior under
 * test is that every reconnect after a socket close writes that message again.
 *
 * `killAttempts` names the attempts whose socket is closed right away, from a
 * `setImmediate` queued inside the socket factory, before the driver has
 * finished its first handshake write. No timing luck involved.
 */
async function runHandshakeAttempts(options: {
  killAttempts: ReadonlySet<number>;
  settleMs: number;
  /**
   * When set, the kill is deferred by this many ms instead of being queued as an
   * immediate — long enough for the handshake write to have already happened.
   * That is the negative control: the socket still dies, but only after the
   * write, and the connection recovers.
   */
  killDelayMs?: number;
}): Promise<number[]> {
  const sockets: FakeSocket[] = [];

  // `socket` is a genuine postgres.js option but is absent from the shipped
  // `.d.ts`, so the cast is unavoidable. It is what makes this test hermetic: no TCP, no
  // TLS, no database, no network timeouts.
  const driverOptions = {
    host: 'pool-poisoning.invalid',
    port: 5432,
    database: 'breeze',
    user: 'breeze',
    pass: '',
    max: 1,
    ssl: false,
    connect_timeout: 1,
    socket: () => {
      const socket = createFakeSocket();
      sockets.push(socket);
      const attempt = sockets.length;
      if (options.killAttempts.has(attempt)) {
        if (options.killDelayMs === undefined) {
          setImmediate(() => socket.emit('close', false));
        } else {
          setTimeout(() => socket.emit('close', false), options.killDelayMs);
        }
      }
      return socket;
    },
  };

  const sql = postgres(driverOptions as unknown as Parameters<typeof postgres>[0]);

  // Never resolves against a fake socket; we only care about the bytes the
  // driver puts (or fails to put) on the wire.
  void sql`select 1`.catch(() => undefined);

  await new Promise((resolve) => setTimeout(resolve, options.settleMs));
  await sql.end({ timeout: 0 }).catch(() => undefined);

  return sockets.map((s) => s.bytesWritten);
}

describe('postgres.js reconnect after a socket close (#3214)', () => {
  it('control: an undisturbed connection flushes its StartupMessage', async () => {
    // Proves the harness itself works — without this, the poisoning assertion
    // below could pass simply because the fake socket never receives anything.
    const written = await runHandshakeAttempts({
      killAttempts: new Set(),
      settleMs: 250,
    });

    expect(written.length).toBeGreaterThanOrEqual(1);
    expect(written[0]).toBeGreaterThan(0);
  }, 10_000);

  it('negative control: a socket that dies AFTER its flush leaves the connection able to write again', async () => {
    // Without this, the reconnect test below could pass or fail for an
    // unrelated reason. Here the socket dies just as hard, but after
    // its write, so attempt 2 completes its handshake write normally.
    const written = await runHandshakeAttempts({
      killAttempts: new Set([1]),
      killDelayMs: 60,
      settleMs: 1_500,
    });

    expect(written.length).toBeGreaterThanOrEqual(2);
    expect(written[0]).toBeGreaterThan(0);
    expect(
      written[1],
      'the reconnect after a FLUSHED socket death should still write',
    ).toBeGreaterThan(0);
  }, 15_000);

  it('a socket that closes right after connecting does not stop the reconnect from writing', async () => {
    // Attempt 1's socket is closed before its StartupMessage write completes. On 3.4.9 attempt 2
    // (a full reconnect with a brand-new socket) wrote zero bytes (the #3214 pool poisoning); 4.x must put it on the wire.
    const written = await runHandshakeAttempts({
      killAttempts: new Set([1]),
      settleMs: 1_500,
    });

    expect(
      written.length,
      'expected the driver to reconnect after the socket closed',
    ).toBeGreaterThanOrEqual(2);

    expect(
      written[1],
      'the reconnect after a mid-write socket death wrote ZERO bytes: the #3214 pool poisoning is back',
    ).toBeGreaterThan(0);
  }, 15_000);
});
