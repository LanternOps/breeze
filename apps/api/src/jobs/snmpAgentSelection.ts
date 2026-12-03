/**
 * Which online agent polls an SNMP device (#8950, interim).
 *
 * The SNMP worker used to take `.limit(1)` of any eligible agent with no
 * ordering, so a DMZ server or a remote laptop could be handed a poll for a
 * LAN-only target and time out. This module only ORDERS the candidates the
 * worker already loaded under its unchanged org/site/ephemeral/parked/online
 * filter; it never widens the eligible set. Rows with no agent id are dropped
 * (they could not be dispatched to anyway), and the worker's bounded reads may
 * omit lower-ranked agents, never the best one.
 *
 * Order:
 *   1. an agent with an interface address on the same /24 as the target —
 *      private IPv4 targets only (see `ipv4Slash24Prefix`). /24 is an
 *      approximation: no subnet mask or prefix is reliably stored per interface,
 *      so an agent on a wider LAN but outside the target's /24 loses this step,
 *      and an off-site laptop whose home network reuses the same private /24
 *      wins it.
 *   2. server-class devices (`device_role = 'server'`) before everything else;
 *   3. oldest enrolment, then device id, so the pick is stable between polls.
 *
 * The real fix is the designated per-site monitoring agent proposed in #8950.
 */

import { ipv4Slash24Prefix } from '../services/networkExecutorSelection';

export interface SnmpAgentDeviceRow {
  deviceId: string;
  agentId: string | null;
  deviceRole: string | null;
  enrolledAt: Date | string | null;
}

export interface SnmpAgentAddressRow extends SnmpAgentDeviceRow {
  ipAddress: string | null;
}

export interface SnmpAgentCandidate extends SnmpAgentDeviceRow {
  addresses: ReadonlyArray<string | null>;
}

/**
 * Merge the worker's two reads — the server-first device list and the rows of
 * devices with an address on the target's /24 — into one candidate per device.
 */
export function buildSnmpAgentCandidates(
  deviceRows: ReadonlyArray<SnmpAgentDeviceRow>,
  addressRows: ReadonlyArray<SnmpAgentAddressRow>,
): SnmpAgentCandidate[] {
  const byDevice = new Map<string, SnmpAgentDeviceRow & { addresses: Array<string | null> }>();
  const ensure = (row: SnmpAgentDeviceRow) => {
    let entry = byDevice.get(row.deviceId);
    if (!entry) {
      entry = {
        deviceId: row.deviceId,
        agentId: row.agentId,
        deviceRole: row.deviceRole,
        enrolledAt: row.enrolledAt,
        addresses: [],
      };
      byDevice.set(row.deviceId, entry);
    }
    return entry;
  };
  for (const row of deviceRows) ensure(row);
  for (const row of addressRows) ensure(row).addresses.push(row.ipAddress);
  return [...byDevice.values()];
}

function enrolledAtMs(value: Date | string | null): number {
  if (value === null) return Number.POSITIVE_INFINITY;
  const ms = (value instanceof Date ? value : new Date(value)).getTime();
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/** Candidates with an agent id, best first. Pure; does not mutate its input. */
export function rankSnmpAgentCandidates(
  candidates: ReadonlyArray<SnmpAgentCandidate>,
  targetIp: string | null | undefined,
): SnmpAgentCandidate[] {
  const targetPrefix = ipv4Slash24Prefix(targetIp);
  const keyed = candidates
    .filter((c) => typeof c.agentId === 'string' && c.agentId.length > 0)
    .map((c) => ({
      c,
      onSubnet: targetPrefix !== null && c.addresses.some((a) => ipv4Slash24Prefix(a) === targetPrefix),
      server: c.deviceRole === 'server',
      enrolled: enrolledAtMs(c.enrolledAt),
    }));

  keyed.sort((x, y) => {
    if (x.onSubnet !== y.onSubnet) return x.onSubnet ? -1 : 1;
    if (x.server !== y.server) return x.server ? -1 : 1;
    if (x.enrolled !== y.enrolled) return x.enrolled < y.enrolled ? -1 : 1;
    // Plain code-unit compare: for lowercase UUID text this matches Postgres
    // uuid ordering, which the worker's SQL ORDER BY uses for the same key.
    if (x.c.deviceId === y.c.deviceId) return 0;
    return x.c.deviceId < y.c.deviceId ? -1 : 1;
  });

  return keyed.map((k) => k.c);
}

export function pickSnmpAgent(
  candidates: ReadonlyArray<SnmpAgentCandidate>,
  targetIp: string | null | undefined,
): string | null {
  return rankSnmpAgentCandidates(candidates, targetIp)[0]?.agentId ?? null;
}
