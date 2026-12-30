/**
 * Stands in for the network underneath `net.Socket`: whatever address a client
 * socket is about to connect to is recorded, and the connection then goes to
 * 127.0.0.1 on the same port.
 *
 * It replaces only that last step, so everything above it is real: the agents,
 * the policy, TLS and HTTP. A test can therefore let a request to a private or a
 * public address reach a local server, and an empty list means that no socket
 * tried to connect anywhere.
 *
 * Undo with `vi.restoreAllMocks()`.
 */
import net from 'net';
import type { LookupAddress } from 'dns';
import type { LookupFunction } from 'net';
import { vi } from 'vitest';

type AnyCallback = (...answer: unknown[]) => void;

/** `lookup`, with its answer recorded in `dialed` and replaced by loopback. Errors pass through. */
function recordAnswer(lookup: LookupFunction, dialed: string[]): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, callback: AnyCallback) => {
    lookup(hostname, { ...options, all: true }, (err, records) => {
      if (err) return callback(err);
      dialed.push((records as unknown as LookupAddress[])[0]!.address);
      if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
    });
  }) as unknown as LookupFunction;
}

/** Returns the live list of addresses dialed, in order. */
export function recordSocketDials(): string[] {
  const dialed: string[] = [];
  const realConnect = net.Socket.prototype.connect as (...args: unknown[]) => net.Socket;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    // net.connect passes one [options, callback] array, tls.connect the options.
    const packed = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
    const options = packed[0] as net.TcpNetConnectOpts;
    if (net.isIP(options.host ?? '') !== 0) {
      dialed.push(options.host!);
      packed[0] = { ...options, host: '127.0.0.1' };
    } else {
      if (!options.lookup) throw new Error(`no lookup on the socket for ${options.host}`);
      packed[0] = { ...options, lookup: recordAnswer(options.lookup, dialed) };
    }
    return Reflect.apply(realConnect, this, args);
  } as never);
  return dialed;
}
