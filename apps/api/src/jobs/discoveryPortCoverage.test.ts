import { describe, expect, it } from 'vitest';
import { portsNotScanned } from './discoveryPortCoverage';

const SCAN = ['arp', 'ping', 'port_scan', 'snmp'];
const web = { scheme: 'https' as const, checkedAt: '2026-12-28T10:00:00Z' };
const pinged = { methods: ['ping'] };
const arpOnly = { methods: ['arp'] };
const withPorts = (openPorts: Array<{ port: number; service: string; web?: typeof web | null }>) => ({ methods: ['ping', 'port_scan'], openPorts });
const check = (methods: string[] | null, host: Parameters<ReturnType<typeof portsNotScanned>>[0], others: Array<typeof host> = []) =>
  portsNotScanned(methods, [host, ...others])(host);

describe('portsNotScanned (#15481)', () => {
  it('a host that carries ports, also [], was scanned', () => {
    expect(check(['ping'], { ...pinged, openPorts: [] })).toBe(false);
    expect(check(SCAN, withPorts([{ port: 22, service: 'ssh' }]))).toBe(false);
  });

  it.each([
    ['an empty list elsewhere', { ...pinged, openPorts: [] }],
    ['a web object elsewhere', withPorts([{ port: 443, service: 'https', web }])],
    ['a web null elsewhere', withPorts([{ port: 80, service: 'http', web: null }])],
  ])('a missing list means not scanned when the agent shows it sends empty ones: %s', (_name, other) => {
    expect(check(SCAN, arpOnly, [other])).toBe(true);
    expect(check(SCAN, pinged, [other])).toBe(true);
  });

  it('a host that did not answer the ping was not scanned when another host did, for any agent', () => {
    expect(check(SCAN, arpOnly, [withPorts([{ port: 22, service: 'ssh' }])])).toBe(true);
    expect(check(SCAN, { methods: ['snmp'] }, [pinged])).toBe(true);
  });

  it('an older agent scanned the host and found nothing: it answered the ping, or nothing did', () => {
    expect(check(SCAN, pinged, [withPorts([{ port: 22, service: 'ssh' }])])).toBe(false);
    expect(check(SCAN, arpOnly, [{ methods: ['port_scan'], openPorts: [{ port: 22, service: 'ssh' }] }])).toBe(false);
  });

  it('a partial list without a port says nothing about the stored ones; with ports it does', () => {
    expect(check(SCAN, { ...pinged, openPortsPartial: true })).toBe(true);
    expect(check(SCAN, { ...pinged, openPorts: [], openPortsPartial: true })).toBe(true);
    expect(check(SCAN, { ...withPorts([{ port: 22, service: 'ssh' }]), openPortsPartial: true })).toBe(false);
  });

  it('an agent that sends a partial list also sends empty ones, so a missing list elsewhere means not scanned', () => {
    expect(check(SCAN, pinged, [{ ...withPorts([{ port: 22, service: 'ssh' }]), openPortsPartial: true }])).toBe(true);
  });

  it('an explicit null means not scanned', () => {
    expect(check(SCAN, { ...pinged, openPorts: null })).toBe(true);
  });

  it('reads the methods: left out, included, empty (agent defaults) and unknown', () => {
    expect(check(['arp', 'ping'], pinged)).toBe(true);
    expect(check(SCAN, pinged)).toBe(false);
    expect(check([], pinged)).toBe(false);
    expect(check(null, pinged)).toBe(false);
  });
});
