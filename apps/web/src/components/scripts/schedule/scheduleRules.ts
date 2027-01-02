/**
 * The rules of **Schedule…** in the run dialogs (#15666): for whom the flow is
 * made, why it cannot be made, and what goes to the flow editor. No request and
 * no React here.
 *
 * The rules explain; the server decides when the flow is saved and enabled.
 */
import { FLOW_PREFILL_NAME_MAX, type FlowPrefill, type FlowPrefillOwner } from '@/lib/flowPrefill';

export type ScheduleBlock =
  | 'no_permission'
  /** The organizations are known, and they differ. */
  | 'several_owners'
  /** Only after the read: a device was missing from a complete answer. */
  | 'devices_unavailable'
  | 'partner_forbidden'
  | 'partner_script'
  | 'script_other_owner'
  | 'elevated'
  /** Another identity than the script's own is chosen, and the person may no longer choose one. */
  | 'identity';

/** `orgId`, `siteId` and `os` are absent for a device that no page showed. */
export type ScheduleDevice = { id: string; name: string; orgId?: string; siteId?: string | null; os?: string };

export type ScheduleTarget =
  | { type: 'devices'; devices: ScheduleDevice[] }
  | { type: 'groups'; groups: Array<{ id: string; name: string; orgId?: string | null; partnerWide: boolean }> };

export type ScheduleScript = { id: string; name: string; orgId?: string | null; runAs?: 'system' | 'user' | 'elevated' };

export interface ScheduleRequest {
  script: ScheduleScript;
  parameters?: Record<string, unknown>;
  runAs: 'system' | 'user';
  target: ScheduleTarget;
}

/** What the signed-in person may do. A right that is not known counts as missing. */
export interface ScheduleRights {
  /** `automations:read` and `automations:write`: the pages of a flow need the first, saving one the second. */
  mayWrite: boolean;
  managesPartnerWide: boolean;
  /** `useMayChooseRunContext()`. */
  mayChooseIdentity: boolean;
}

/** `unknown`: nothing chosen, or an organization is missing. It is never guessed. */
export type OwnerVerdict = FlowPrefillOwner | 'several' | 'unknown';

/** Translates a key; i18next's `t`. */
export type NameTexts = (key: string, values: Record<string, unknown>) => string;

export function ownerOf(target: ScheduleTarget): OwnerVerdict {
  const rows = target.type === 'devices'
    ? target.devices.map(({ orgId }) => ({ orgId, partnerWide: false }))
    : target.groups;
  if (new Set(rows.map((row) => row.partnerWide)).size > 1) return 'several';
  const orgIds = new Set(rows.map((row) => row.orgId).filter(Boolean));
  if (orgIds.size > 1) return 'several';
  const [orgId] = orgIds;
  // A partner-wide group with an organization contradicts itself, so it is not known either.
  if (rows[0]?.partnerWide) return orgId ? 'unknown' : { scope: 'partner' };
  return orgId && rows.every((row) => row.orgId) ? { scope: 'organization', orgId } : 'unknown';
}

/**
 * The first reason why this cannot be scheduled, or null. Null also while an
 * organization is not known: it is read when the button is pressed. `runAs` is
 * the identity of a press; without it nothing is said about the identity.
 */
export function scheduleBlock(
  script: ScheduleScript,
  target: ScheduleTarget,
  rights: ScheduleRights,
  runAs?: ScheduleRequest['runAs'],
): ScheduleBlock | null {
  if (!rights.mayWrite) return 'no_permission';
  const owner = ownerOf(target);
  if (owner === 'several') return 'several_owners';
  if (owner !== 'unknown' && owner.scope === 'partner') {
    if (!rights.managesPartnerWide) return 'partner_forbidden';
    if (script.orgId) return 'partner_script';
  }
  // A script without an organization is a built-in or partner-wide one, or not known: the server decides then.
  if (owner !== 'unknown' && owner.scope === 'organization' && script.orgId && script.orgId !== owner.orgId) return 'script_other_owner';
  // Who may choose an identity schedules it as the system or the user, whichever the dialog shows.
  if (script.runAs === 'elevated' && !rights.mayChooseIdentity) return 'elevated';
  // Such an identity goes into the flow (`prefillFor`), and enabling it asks for the right to choose one.
  if (runAs && runAs !== script.runAs && !rights.mayChooseIdentity) return 'identity';
  return null;
}

const SYSTEMS = ['windows', 'macos', 'linux'];

export interface SystemCheck {
  /** The chosen devices that cannot run the script: a schedule is marked as failed for them each time. */
  unsupported: ScheduleDevice[];
  /** How many of the chosen devices have a system that is not known here, and may be another one. */
  unknown: number;
  /** There can be such devices, and none can be named. */
  unnamed: boolean;
}

/** `devices` is absent for a device group; `systems` are then those of the devices in it now. */
export function systemCheck(
  supported: readonly string[],
  devices: readonly ScheduleDevice[] | undefined,
  systems: readonly string[] = [],
): SystemCheck {
  if (!devices) return { unsupported: [], unknown: 0, unnamed: systems.some((os) => !supported.includes(os)) };
  const unsupported = devices.filter(({ os }) => os && !supported.includes(os));
  const unknown = SYSTEMS.every((os) => supported.includes(os)) ? 0 : devices.filter(({ os }) => !os).length;
  return { unsupported, unknown, unnamed: unsupported.length === 0 && unknown > 0 };
}

/** The one site of all devices, when each of them has it. */
function sharedSite(target: ScheduleTarget): string | undefined {
  if (target.type !== 'devices') return undefined;
  const sites = new Set(target.devices.map((device) => device.siteId));
  return sites.size === 1 ? [...sites][0] || undefined : undefined;
}

/** What the flow editor opens with. The caller has found the owner; it is not worked out a second time here. */
export function prefillFor(
  { script, parameters, runAs, target }: ScheduleRequest,
  owner: FlowPrefillOwner,
  { t, from }: { t: NameTexts; from: string },
): FlowPrefill {
  const rows = target.type === 'devices' ? target.devices : target.groups;
  const items = [...new Map(rows.map(({ id, name }) => [id, { id, name }])).values()];
  const [first] = items;
  // A device that no page showed carries its id as its name.
  const single = items.length === 1 && first!.name && first!.name !== first!.id ? first!.name : null;
  const flowName = single !== null
    ? t('scriptSchedule:name.item', { script: script.name, name: single })
    : t(/* i18n-dynamic */ `scriptSchedule:name.${target.type}`, { script: script.name, count: items.length });
  const siteId = sharedSite(target);
  return {
    owner,
    script: { id: script.id, name: script.name },
    // As typed: `putFlowPrefill` refuses a value that the editor could not take, so none is lost in silence.
    ...(parameters && Object.keys(parameters).length > 0 ? { parameters: parameters as FlowPrefill['parameters'] } : {}),
    ...(runAs !== script.runAs ? { runAs } : {}),
    target: { type: target.type, items },
    ...(siteId ? { siteId } : {}),
    flowName: flowName.slice(0, FLOW_PREFILL_NAME_MAX),
    from,
  };
}
