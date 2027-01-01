/** What the Breeze agent can do with a threat, by its status: for its details. */
export type BreezeThreatAction = 'quarantine' | 'restore' | 'remove';

/**
 * What the device can still do. Quarantining moves the file away and removing
 * deletes it: after either, the file is no longer at its path. A restored file
 * is back there because somebody decided so: nothing more is offered.
 */
const OFFERED: Readonly<Record<string, readonly BreezeThreatAction[]>> = {
  active: ['quarantine', 'remove'],
  quarantined: ['restore'],
  removed: [],
  restored: [],
};

export const offeredThreatActions = (status: string): readonly BreezeThreatAction[] => OFFERED[status] ?? [];
