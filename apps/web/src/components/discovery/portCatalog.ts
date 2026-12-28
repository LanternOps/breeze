// The port catalog itself lives in @breeze/shared (`utils/networkPorts.ts`),
// because the API reads the web pages of a device from it too.

export { defaultSchemeForPort, describePort, isWebPort } from '@breeze/shared';
export type { PortDescription, PortKind } from '@breeze/shared';

// Ascending by port number. `Array.prototype.sort` is stable in every engine
// this app ships to, so equal-port entries (e.g. two scans of the same port
// with different service labels) keep their relative order.
export function sortPorts<T extends { port: number }>(ports: T[]): T[] {
  return [...ports].sort((a, b) => a.port - b.port);
}
