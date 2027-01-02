/** What the Breeze agent can do with a threat, by its status: for its page, its menu and the bar of the ticked ones. */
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

/** For several threats at once. A file is put back one at a time, after a question of its own. */
export const BULK_THREAT_ACTIONS: readonly BreezeThreatAction[] = offeredThreatActions('active');

/** Whether a threat can be ticked: it offers everything the bar does. */
export const canTickThreat = (status: string): boolean => {
  const offered = offeredThreatActions(status);
  return BULK_THREAT_ACTIONS.every((action) => offered.includes(action));
};
