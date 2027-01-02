/**
 * What the device record offered before its More actions became the shared menu
 * (#14902), one row per action. `DeviceDetailPage.actionsTable.test.tsx` runs it
 * against the real page: these actions reach real machines, so a change of menu
 * must change none of them.
 */

/** A device in one state the record can show. */
export type StateId = 'online' | 'offline' | 'silent' | 'maintenance' | 'isolated' | 'decommissioned';

/** Why an action is disabled, as text; `null` = it can be run. An absent state = not offered. */
export type Offer = Partial<Record<StateId, string | null>>;

export interface ActionRow {
  label: string;
  /** Every permission it needs. */
  permissions: string[];
  /** Without a permission it is shown disabled with this reason, instead of left out. */
  withoutPermission?: string;
  offer: Offer;
  /** The fixture device's OS; Windows when absent. */
  os?: 'macos';
  /** Why it is disabled on a Mac. */
  onMac?: string;
  /** On a wide screen it is in the Power menu, which does not open for a removed device. */
  power?: true;
}

const OFFLINE = 'Device is offline';
const MAINTENANCE = 'Device is in maintenance mode';
const REMOVED = 'Device is removed';

/** Needs a device that is connected now, which one in maintenance (last seen just now) is. */
const LIVE: Offer = { online: null, isolated: null, offline: OFFLINE, silent: OFFLINE, maintenance: null, decommissioned: REMOVED };
/** The server takes it only while the stored status is `online`, which maintenance replaces until the next report. */
const STORED_ONLINE: Offer = { ...LIVE, maintenance: MAINTENANCE };
const always = (reason: string | null): Offer =>
  ({ online: reason, isolated: reason, offline: reason, silent: reason, maintenance: reason, decommissioned: reason });
const without = (offer: Offer, ...states: StateId[]): Offer =>
  Object.fromEntries(Object.entries(offer).filter(([state]) => !states.includes(state as StateId)));

export const ACTION_TABLE: ActionRow[] = [
  { label: 'Wake', permissions: ['devices:execute'], offer: { offline: null, silent: null } },
  { label: 'Run script', permissions: ['scripts:execute'], offer: { online: null, isolated: null, maintenance: null, decommissioned: REMOVED } },
  { label: 'Run script when online', permissions: ['scripts:execute'], offer: { offline: null, silent: null } },
  {
    label: 'Connect Desktop', permissions: ['remote:access'], offer: STORED_ONLINE,
    withoutPermission: "Remote desktop needs the Remote Access permission (remote:access), which your role doesn't include. Ask an administrator for a role that has it. A built-in role can't be changed: the administrator can clone it, add Remote Access and assign the copy to you.",
  },
  { label: 'Remote Tools', permissions: ['devices:execute'], offer: LIVE },
  // A wide screen lists Reboot in the Power menu, and in More when that menu does not open.
  { label: 'Reboot', permissions: ['devices:execute'], offer: without(LIVE, 'offline', 'silent') },
  { label: 'Reboot when online', permissions: ['devices:execute'], offer: { offline: null, silent: null } },
  { label: 'Force reboot now', permissions: ['devices:execute'], offer: STORED_ONLINE, power: true },
  { label: 'Reboot in safe mode', permissions: ['devices:execute'], offer: LIVE, power: true },
  { label: 'Shut down', permissions: ['devices:execute'], offer: LIVE, power: true },
  // Lock, Send message and Add to group are on the record as in the list (#14905).
  { label: 'Lock', permissions: ['devices:execute'], offer: without(always(null), 'decommissioned'), onMac: 'Cannot be locked: ' },
  { label: 'Send message', permissions: ['endpoint_messages:send'], offer: without(always(null), 'decommissioned') },
  { label: 'Add to group', permissions: ['devices:write'], offer: without(always(null), 'decommissioned') },
  { label: 'Isolate from network…', permissions: ['devices:execute'], offer: { ...without(always(null), 'isolated'), decommissioned: 'This device’s lifecycle status prevents a new isolation.' } },
  { label: 'Release isolation…', permissions: ['devices:execute'], offer: { isolated: null } },
  { label: 'Start chat', permissions: ['endpoint_messages:send', 'tickets:write'], offer: without(always(null), 'decommissioned') },
  { label: 'Refresh', permissions: ['devices:execute'], offer: LIVE },
  { label: 'Run vendor updates', permissions: ['devices:execute'], offer: STORED_ONLINE },
  // A deployment to a removed device only ever ends as failed (#15233).
  { label: 'Deploy software', permissions: ['devices:execute'], offer: { ...always(null), decommissioned: REMOVED } },
  { label: 'Install Homebrew', permissions: ['devices:execute'], offer: always(null), os: 'macos' },
  { label: 'Clear Sessions', permissions: ['devices:read', 'remote:access'], offer: always(null) },
  { label: 'Restart agent', permissions: ['devices:recover_agent'], offer: without(always(null), 'decommissioned') },
  { label: 'Move to Organization', permissions: ['devices:write', 'organizations:write'], offer: always(null) },
  { label: 'Edit details', permissions: ['devices:write'], offer: always(null) },
  { label: 'Move to site', permissions: ['devices:write'], offer: always(null) },
  { label: 'Start maintenance', permissions: ['devices:write'], offer: without(always(null), 'maintenance', 'decommissioned') },
  { label: 'End maintenance', permissions: ['devices:write'], offer: { maintenance: null } },
  { label: 'Remove', permissions: ['devices:delete'], offer: without(always(null), 'decommissioned') },
  { label: 'Restore', permissions: ['devices:delete'], offer: { decommissioned: null } },
  { label: 'Delete permanently', permissions: ['devices:delete'], offer: { decommissioned: null } },
];

export const ALL_PERMISSIONS = [...new Set(ACTION_TABLE.flatMap((row) => row.permissions))].sort();
