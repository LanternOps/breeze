/**
 * What the stored evaluation says about devices and their update ring (#15191): the
 * state of each one, and the `ringCompliance` object that every answer about patch
 * compliance carries. Pure; the rows come from standings.ts.
 */
import type { PatchComplianceExceptions } from '../../db/schema';

/** The states of a measured group or device, the worst first. */
const MEASURED_STATES = ['no-recent-data', 'overdue', 'within-deadline', 'up-to-date'] as const;
type MeasuredState = (typeof MEASURED_STATES)[number];

export type GroupStanding = MeasuredState | 'not-covered' | 'never-scanned';

/** `calculating`: not judged yet. `not-measured`: left out of the percentage, with a reason. */
export const DEVICE_RING_STATES = [...MEASURED_STATES, 'not-measured', 'calculating'] as const;
export type DeviceRingState = (typeof DEVICE_RING_STATES)[number];

/** A device and its row, whose values are null when it has none yet. */
export interface DeviceRingFacts {
  deviceId: string;
  pendingReboot: boolean | null;
  judged: boolean;
  ringId: string | null;
  os: GroupStanding;
  thirdParty: GroupStanding;
  osDueAt: Date | null;
  thirdPartyDueAt: Date | null;
  osAwaiting: number | null;
  thirdPartyAwaiting: number | null;
  exceptions: PatchComplianceExceptions | null;
}

type NotMeasuredReason = 'noUsableRing' | 'notCovered' | 'neverScanned';

export interface DeviceRingStanding {
  state: DeviceRingState;
  notMeasuredReason: NotMeasuredReason | null;
  /** The earliest due date of an update that a job may install. */
  dueAt: Date | null;
  /** Updates that wait for somebody to approve or decline them. */
  awaiting: number;
}

const isMeasured = (standing: GroupStanding): standing is MeasuredState =>
  standing !== 'not-covered' && standing !== 'never-scanned';

/** The device's own state: the worst of its measured groups. */
export function deviceRingStanding(facts: DeviceRingFacts): DeviceRingStanding {
  const none = { notMeasuredReason: null, dueAt: null, awaiting: 0 };
  if (!facts.judged) return { ...none, state: 'calculating' };
  if (facts.ringId === null) return { ...none, state: 'not-measured', notMeasuredReason: 'noUsableRing' };

  const groups = [facts.os, facts.thirdParty];
  const state = MEASURED_STATES.find((candidate) => groups.includes(candidate));
  const due = [facts.osDueAt, facts.thirdPartyDueAt].filter((date) => date !== null);
  return {
    state: state ?? 'not-measured',
    // Never scanned as soon as the policy covers a group: a scan would measure it.
    notMeasuredReason: state ? null : groups.includes('never-scanned') ? 'neverScanned' : 'notCovered',
    dueAt: due.length > 0 ? new Date(Math.min(...due.map((date) => date.getTime()))) : null,
    awaiting: (facts.osAwaiting ?? 0) + (facts.thirdPartyAwaiting ?? 0),
  };
}

export interface RingComplianceSummary {
  devices: {
    total: number; upToDate: number; withinDeadline: number; overdue: number;
    noRecentData: number; notMeasured: number; calculating: number;
  };
  notMeasuredReasons: Record<NotMeasuredReason, number>;
  /** Up to date or within the deadline, of the measured devices. Null when none was measured. */
  percent: number | null;
  os: GroupCompliance;
  thirdParty: GroupCompliance;
  /** `patches` adds up each device's own: one update that waits on two devices counts twice. */
  awaitingDecision: { patches: number; devices: number };
  /** Updates kept out by the rules, a person or the device, by reason. Added up in the same way. */
  exceptions: Record<string, number>;
  pendingReboot: number;
}

export interface GroupCompliance { percent: number | null; measured: number; notMeasured: number }

/** Rounded down, so that 100 always means every measured device. */
const percentOf = (compliant: number, measured: number) =>
  measured > 0 ? Math.floor((compliant * 100) / measured) : null;

export function summarizeRingCompliance(rows: readonly DeviceRingFacts[]): RingComplianceSummary {
  const states: Record<DeviceRingState, number> = {
    'no-recent-data': 0, overdue: 0, 'within-deadline': 0, 'up-to-date': 0, 'not-measured': 0, calculating: 0,
  };
  const notMeasuredReasons = { noUsableRing: 0, notCovered: 0, neverScanned: 0 };
  const groups = { os: { compliant: 0, measured: 0 }, thirdParty: { compliant: 0, measured: 0 } };
  const awaitingDecision = { patches: 0, devices: 0 };
  const exceptions: Record<string, number> = {};
  let pendingReboot = 0;

  for (const facts of rows) {
    if (facts.pendingReboot) pendingReboot += 1;
    const standing = deviceRingStanding(facts);
    states[standing.state] += 1;
    if (standing.notMeasuredReason) notMeasuredReasons[standing.notMeasuredReason] += 1;
    if (standing.awaiting > 0) {
      awaitingDecision.patches += standing.awaiting;
      awaitingDecision.devices += 1;
    }
    if (!facts.judged || facts.ringId === null) continue;
    for (const name of ['os', 'thirdParty'] as const) {
      if (!isMeasured(facts[name])) continue;
      groups[name].measured += 1;
      if (facts[name] === 'up-to-date' || facts[name] === 'within-deadline') groups[name].compliant += 1;
    }
    for (const reasons of [facts.exceptions?.os, facts.exceptions?.third_party]) {
      for (const [reason, count] of Object.entries(reasons ?? {})) {
        exceptions[reason] = (exceptions[reason] ?? 0) + (count ?? 0);
      }
    }
  }

  const judged = rows.length - states.calculating;
  const group = ({ compliant, measured }: { compliant: number; measured: number }): GroupCompliance =>
    ({ percent: percentOf(compliant, measured), measured, notMeasured: judged - measured });
  return {
    devices: {
      total: rows.length,
      upToDate: states['up-to-date'],
      withinDeadline: states['within-deadline'],
      overdue: states.overdue,
      noRecentData: states['no-recent-data'],
      notMeasured: states['not-measured'],
      calculating: states.calculating,
    },
    notMeasuredReasons,
    percent: percentOf(states['up-to-date'] + states['within-deadline'], judged - states['not-measured']),
    os: group(groups.os),
    thirdParty: group(groups.thirdParty),
    awaitingDecision,
    exceptions,
    pendingReboot,
  };
}
