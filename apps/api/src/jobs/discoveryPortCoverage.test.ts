import { describe, expect, it } from 'vitest';
import { portsToStore, storedPortsStand } from './discoveryPortCoverage';
import { normalizeOpenPorts } from './queueSchemas';

const SCAN = ['arp', 'ping', 'port_scan', 'snmp'];
const web = { scheme: 'https' as const, checkedAt: '2026-12-28T10:00:00Z' };
const ssh = { port: 22, service: 'ssh' };

describe('storedPortsStand (#15481)', () => {
  it('a list that carries ports, or a complete empty one, is an answer whatever the methods say', () => {
    for (const methods of [SCAN, ['ping'], [], null]) {
      expect(storedPortsStand({ openPorts: [ssh] }, methods)).toBe(false);
      expect(storedPortsStand({ openPorts: [ssh], openPortsPartial: true }, methods)).toBe(false);
      expect(storedPortsStand({ openPorts: [] }, methods)).toBe(false);
    }
  });

  it('null, and a partial list without a port, say nothing about the ports whatever the methods say', () => {
    for (const methods of [SCAN, ['ping'], [], null]) {
      expect(storedPortsStand({ openPorts: null }, methods)).toBe(true);
      expect(storedPortsStand({ openPorts: [], openPortsPartial: true }, methods)).toBe(true);
      expect(storedPortsStand({ openPortsPartial: true }, methods)).toBe(true);
    }
  });

  it('a missing key is an older agent: only its methods tell whether ports were scanned', () => {
    expect(storedPortsStand({}, ['arp', 'ping'])).toBe(true);
    expect(storedPortsStand({}, SCAN)).toBe(false);
    expect(storedPortsStand({}, [])).toBe(false); // the agent then uses its defaults, port scan included
    expect(storedPortsStand({}, null)).toBe(false);
  });
});

describe('portsToStore (#15481)', () => {
  it('gives null for no list and for a partial list without a port', () => {
    expect([{}, { openPorts: null }, { openPorts: [], openPortsPartial: true as const }].map(portsToStore)).toEqual([null, null, null]);
    expect(portsToStore({ openPorts: [] })).toEqual([]);
    expect(portsToStore({ openPorts: [ssh], openPortsPartial: true })).toEqual([ssh]);
  });
});

describe('normalizeOpenPorts (#15481)', () => {
  it('keeps one entry per port, preferring a web server, then a checked port, then the first', () => {
    expect(normalizeOpenPorts([
      { port: 443, service: 'a' }, { port: 443, service: 'b', web }, { port: 443, service: 'c', web: null },
      { port: 80, service: 'a' }, { port: 80, service: 'b', web: null },
      { port: 22, service: 'first' }, { port: 22, service: 'second' },
    ])).toEqual([{ port: 443, service: 'b', web }, { port: 80, service: 'b', web: null }, { port: 22, service: 'first' }]);
  });

  it('treats a dropped web value like a missing one', () => {
    expect(normalizeOpenPorts([{ port: 443, service: 'a', web: undefined }, { port: 443, service: 'b', web }]))
      .toEqual([{ port: 443, service: 'b', web }]);
  });

  it('drops what is not a port number', () => {
    expect(normalizeOpenPorts([{ port: 0, service: 'x' }, { port: 65536, service: 'x' }, { port: 65535, service: 'x' }, { port: 1, service: 'x' }])
      .map((p) => p.port)).toEqual([65535, 1]);
  });
});
