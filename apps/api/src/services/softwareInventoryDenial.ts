/**
 * What a Deny and "keep removing" ask before they write, and how they make sure
 * that the write did what was asked (#15430, spec §4.2 and §4.5). Used by
 * writeInventoryDefaultLists, in the transaction of the write and in the
 * caller's DB context. The order of the locks is at takeDefaultListsLock
 * (softwareInventoryDefaultLists.ts).
 *
 * Two questions, each a 409 with a code for exactly this state:
 *  - SOFTWARE_DENY_OTHER_VENDORS: a rule without a vendor denies the name from
 *    every vendor, and the organization has it from some;
 *  - SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED: the list would take devices from
 *    another policy, or bring stored rules to devices (softwareListTakeover.ts).
 * A code is no permission: it is read after every permission was checked.
 *
 * One that goes to `denied` of the Default Allowlist (placeDenial) brings no
 * list into force, so it asks only about other vendors. What was judged is then
 * that the allowlist decides these devices, and it is checked again after the write.
 */
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { SoftwareListConfirm, SoftwareListTakeover, SoftwareTitleKey } from '@breeze/shared/types';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { db } from '../db';
import {
  configPolicyAssignments, configPolicyEffectiveFeatureLinks, configPolicyFeatureLinks, configurationPolicies, devices, organizations,
  softwareComplianceStatus, softwareInventory, softwarePolicies,
} from '../db/schema';
import { lockConfigPolicies } from './configPolicyRowLock';
import { defaultListRelinkBrings } from './configPolicySoftwarePolicyLink';
import { canonicalHash } from './m365Sync/hash';
import { lockComplianceRows } from './softwareComplianceRowLock';
import {
  coversEveryVersion, DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_CONFIG_NAME, DEFAULT_BLOCKLIST_NAME, devicesDecidedBy, placeDenial, policyDevicesOf,
  readDefaultLists, type DefaultListRow,
} from './softwareInventoryDefaultLists';
import { readListTakeover, type ListTakeover } from './softwareListTakeover';
import { readRuleList } from './softwarePolicyRuleLists';
import { evaluateRuleArming } from './softwarePolicyService';

/** The two 409s that a person answers. No text of their own in the web app's table of error codes: the page has a dialog for each. */
export const SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED = 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED';
export const SOFTWARE_DENY_OTHER_VENDORS = 'SOFTWARE_DENY_OTHER_VENDORS';

/** How many rows a question about other vendors names. Its code covers all of them. */
const MAX_NAMED_ROWS = 50;
/** What the list would take over is asked of the resolver once per set of assignments, and each assignment to a single device makes one. */
export const MAX_SINGLE_DEVICE_ASSIGNMENTS = 500;

export type DenialAction = 'deny' | 'keep_removing';
type Refusal = { status: 409; body: Record<string, unknown> };

/** Ends the write with this answer. Thrown, so that the transaction around the write undoes what is written already. */
export class DenialStoppedError extends Error {
  constructor(readonly refusal: Refusal) {
    super(String(refusal.body.error));
    this.name = 'DenialStoppedError';
  }
}

/** Someone changed what was judged while the write ran. The write is undone and judged again. */
export class DenialStateChangedError extends Error {
  constructor() {
    super('What the default software list would decide changed during the write');
    this.name = 'DenialStateChangedError';
  }
}

/** Titles that Breeze installs as soon as the write is in force, which nobody could see before it. The write is undone and judged again without them. */
export class DenialManagedByWriteError extends Error {
  constructor(readonly managed: ReadonlyMap<string, { configPolicyName: string | null }>) {
    super('The write would bring titles of the request under the management of Breeze');
    this.name = 'DenialManagedByWriteError';
  }
}

/** How often, and how long apart, "keep removing" tries for a row that another writer holds. */
const HELD_TRIES = 5;
const HELD_WAIT_MS = 100;

const rootConfig = (orgId: string) => and(
  eq(configurationPolicies.orgId, orgId),
  eq(configurationPolicies.name, DEFAULT_BLOCKLIST_CONFIG_NAME),
  eq(configurationPolicies.status, 'active'),
);

/** True when the write has to add the list's link or its assignment to the organization. Only then a device can change hands. */
export async function denialPutsListInForce(orgId: string, listId: string | null): Promise<boolean> {
  if (listId === null) return true;
  return defaultListRelinkBrings(orgId, 'blocklist', DEFAULT_BLOCKLIST_NAME, DEFAULT_BLOCKLIST_CONFIG_NAME, async (id) => id === listId);
}

/** True when the list's configuration policy carries a security agents setting, its own or its parent's: an assignment of it can install titles. */
export async function denialCanInstall(orgId: string): Promise<boolean> {
  const rows = await db.select({ id: configPolicyEffectiveFeatureLinks.id })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyEffectiveFeatureLinks.configPolicyId))
    .where(and(rootConfig(orgId), eq(configPolicyEffectiveFeatureLinks.featureType, 'security_agents')))
    .limit(1);
  return rows.length > 0;
}

/**
 * Locks the organization's configuration policies that the judgement reads, with
 * their links and assignments: the list's own, its children, and when the list
 * comes into force each other one with a software policy. Policies of the partner
 * are not locked. An edit then waits, or this waits for it and reads what it left.
 * "Keep removing" holds the list FOR UPDATE, and an edit that holds one of these
 * rows refers to the list, so it never waits long for a row: the state changed.
 * Answers whether the list comes into force.
 */
export async function lockJudgedConfiguration(orgId: string, listId: string | null, action: DenialAction): Promise<boolean> {
  const comesIntoForce = await denialPutsListInForce(orgId, listId);
  const any = await lockPolicies(orgId, action, comesIntoForce);
  // An edit that this waited for took the list out of force: judged from the start, with every row locked.
  if (any && !comesIntoForce && await denialPutsListInForce(orgId, listId)) throw new DenialStateChangedError();
  return comesIntoForce;
}

/**
 * For a Deny or "keep removing" on the Default Allowlist: every configuration
 * policy of the organization with a software policy, in the same order, because
 * each of them can decide which list a device follows.
 */
export async function lockAllowlistConfiguration(orgId: string, action: DenialAction): Promise<void> {
  await lockPolicies(orgId, action, true);
}

/** Locks the list's own configuration policy and its children, and with `all` each other one with a software policy. False when there is none. */
async function lockPolicies(orgId: string, action: DenialAction, all: boolean): Promise<boolean> {
  const root = db.select({ id: configurationPolicies.id }).from(configurationPolicies).where(rootConfig(orgId));
  const policies = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(and(
      eq(configurationPolicies.orgId, orgId),
      eq(configurationPolicies.status, 'active'),
      or(
        rootConfig(orgId),
        inArray(configurationPolicies.parentPolicyId, root),
        ...(all ? [inArray(configurationPolicies.id, db
          .select({ id: configPolicyEffectiveFeatureLinks.configPolicyId })
          .from(configPolicyEffectiveFeatureLinks)
          .where(eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy')))] : []),
      ),
    ));
  const ids = policies.map((policy) => policy.id);
  if (ids.length === 0) return false;
  if (action === 'keep_removing') {
    if (!(await lockWithoutWaiting(ids))) throw new DenialStateChangedError();
  } else {
    await lockConfigPolicies(db, ids);
    await db.select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks)
      .where(inArray(configPolicyFeatureLinks.configPolicyId, ids)).orderBy(asc(configPolicyFeatureLinks.id)).for('no key update');
    await db.select({ id: configPolicyAssignments.id }).from(configPolicyAssignments)
      .where(inArray(configPolicyAssignments.configPolicyId, ids)).orderBy(asc(configPolicyAssignments.id)).for('no key update');
  }
  return true;
}

/** The rows that lockPolicies locks, in the same order. False when one is still held after the last try. */
async function lockWithoutWaiting(ids: readonly string[]): Promise<boolean> {
  const free = { skipLocked: true } as const;
  for (let attempt = 1; ; attempt += 1) {
    const all = (await Promise.all([
      db.select({ id: configurationPolicies.id }).from(configurationPolicies).where(inArray(configurationPolicies.id, [...ids])),
      db.select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks).where(inArray(configPolicyFeatureLinks.configPolicyId, [...ids])),
      db.select({ id: configPolicyAssignments.id }).from(configPolicyAssignments).where(inArray(configPolicyAssignments.configPolicyId, [...ids])),
    ])).flat();
    const locked = new Set([
      ...await db.select({ id: configurationPolicies.id }).from(configurationPolicies)
        .where(inArray(configurationPolicies.id, [...ids])).orderBy(asc(configurationPolicies.id)).for('no key update', free),
      ...await db.select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks)
        .where(inArray(configPolicyFeatureLinks.configPolicyId, [...ids])).orderBy(asc(configPolicyFeatureLinks.id)).for('no key update', free),
      ...await db.select({ id: configPolicyAssignments.id }).from(configPolicyAssignments)
        .where(inArray(configPolicyAssignments.configPolicyId, [...ids])).orderBy(asc(configPolicyAssignments.id)).for('no key update', free),
    ].map((row) => row.id));
    if (all.every((row) => locked.has(row.id))) return true;
    if (attempt >= HELD_TRIES) return false;
    await new Promise((resolve) => setTimeout(resolve, HELD_WAIT_MS));
  }
}

/** True when more single devices have a software policy of their own than can be judged in one request. */
async function tooManySingleDevices(orgId: string): Promise<boolean> {
  const rows = await db
    .select({ id: configPolicyAssignments.id })
    .from(configPolicyAssignments)
    .innerJoin(devices, and(eq(devices.id, configPolicyAssignments.targetId), eq(devices.orgId, orgId)))
    .innerJoin(configurationPolicies, and(
      eq(configurationPolicies.id, configPolicyAssignments.configPolicyId),
      eq(configurationPolicies.status, 'active'),
      or(
        eq(configurationPolicies.orgId, orgId),
        and(isNull(configurationPolicies.orgId), sql`${configurationPolicies.partnerId} = (
          SELECT ${organizations.partnerId} FROM ${organizations} WHERE ${organizations.id} = ${orgId})`),
      ),
    ))
    .leftJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy'),
    ))
    .where(and(
      eq(configPolicyAssignments.level, 'device'),
      or(
        isNotNull(configPolicyEffectiveFeatureLinks.id),
        rootConfig(orgId),
        inArray(configurationPolicies.parentPolicyId, db.select({ id: configurationPolicies.id }).from(configurationPolicies).where(rootConfig(orgId))),
      ),
    ))
    .limit(MAX_SINGLE_DEVICE_ASSIGNMENTS + 1);
  return rows.length > MAX_SINGLE_DEVICE_ASSIGNMENTS;
}

const TOO_MANY_MESSAGE = `This organization has more than ${MAX_SINGLE_DEVICE_ASSIGNMENTS} assignments to single devices that carry a software policy. `
  + `What "${DEFAULT_BLOCKLIST_NAME}" would take over cannot be worked out for so many, so nothing was saved. Assign those configuration policies `
  + `to groups or sites, or link "${DEFAULT_BLOCKLIST_NAME}" in "${DEFAULT_BLOCKLIST_CONFIG_NAME}" and assign that to the organization, then try again.`;

const lowerName = sql<string>`lower(btrim(${softwareInventory.name}))`;
const lowerVendor = sql<string>`lower(btrim(${softwareInventory.vendor}))`;

/** The rows of the organization's inventory with the name of one of `titles` (none has a vendor) and a vendor. */
async function readOtherVendors(orgId: string, titles: readonly SoftwareTitleKey[]): Promise<SoftwareTitleKey[]> {
  if (titles.length === 0) return [];
  const rows = await db
    .select({ name: sql<string>`min(${softwareInventory.name})`, vendor: sql<string>`min(${softwareInventory.vendor})` })
    .from(softwareInventory)
    .innerJoin(devices, and(eq(softwareInventory.deviceId, devices.id), eq(softwareInventory.orgId, devices.orgId)))
    .where(and(
      eq(softwareInventory.orgId, orgId),
      policyDevicesOf(orgId),
      sql`btrim(coalesce(${softwareInventory.vendor}, '')) <> ''`,
      sql`${lowerName} IN (SELECT lower(btrim(n)) FROM jsonb_array_elements_text(${JSON.stringify(titles.map((title) => title.name))}::jsonb) AS n)`,
    ))
    .groupBy(lowerName, lowerVendor)
    .orderBy(lowerName, lowerVendor);
  return rows.map((row) => ({ name: row.name, vendor: row.vendor }));
}

/**
 * The titles without a vendor for which the write starts something from every
 * vendor: on one of `lists`, the existing lists that will hold the denial, or on
 * the Blocklist that it creates (`creates`), a denial that is not there yet, or
 * with "keep removing" a removal by the list that gets the flag: the allowlist
 * `flagged`, or without one the Blocklist. And the name of the list that it
 * starts on: with "keep removing" the one that gets the flag, otherwise the
 * Blocklist before the Allowlist.
 */
function startsForEveryVendor(
  lists: readonly DefaultListRow[], creates: boolean, action: DenialAction, titles: readonly SoftwareTitleKey[], flagged: string | null,
): { titles: SoftwareTitleKey[]; policyName: string } {
  const startsOn = (row: DefaultListRow, title: SoftwareTitleKey) => {
    const getsFlag = action === 'keep_removing' && (flagged === null ? row.mode !== 'allowlist' : row.id === flagged);
    const armed = (rule: Record<string, unknown>) => !getsFlag || (rule.autoRemove === true && row.enforceMode);
    return !readRuleList(row.rules, row.mode === 'allowlist' ? 'denied' : 'software').some((rule) => coversEveryVersion(rule, title) && armed(rule));
  };
  const asked = titles.filter((title) => !title.vendor?.trim() && (creates || lists.some((row) => startsOn(row, title))));
  const onBlocklist = creates || lists.some((row) => row.mode === 'blocklist' && asked.some((title) => startsOn(row, title)));
  const startsFlagged = action === 'keep_removing' && lists.some((row) => row.id === flagged && asked.some((title) => startsOn(row, title)));
  return { titles: asked, policyName: onBlocklist && !startsFlagged ? DEFAULT_BLOCKLIST_NAME : DEFAULT_ALLOWLIST_NAME };
}

interface OtherVendors {
  titles: SoftwareTitleKey[];
  titleCount: number;
  /** The list whose entry covers them. The name of the field is the one of SOFTWARE_POLICY_WOULD_NOT_APPLY. */
  policyName: string;
  confirmCode: string;
}

async function askOtherVendors(
  orgId: string, action: DenialAction, lists: readonly DefaultListRow[], creates: boolean, titles: readonly SoftwareTitleKey[],
  flagged: string | null,
): Promise<OtherVendors | null> {
  const { titles: asked, policyName } = startsForEveryVendor(lists, creates, action, titles, flagged);
  const rows = await readOtherVendors(orgId, asked);
  if (rows.length === 0) return null;
  return {
    titles: rows.slice(0, MAX_NAMED_ROWS),
    titleCount: rows.length,
    policyName,
    confirmCode: canonicalHash({
      question: 'otherVendors', orgId, action, titles: asked.map(titleKeyIdentity), rows: rows.map(titleKeyIdentity),
      // Left out for the Blocklist, so that a server of the version before reads the same code.
      ...(policyName === DEFAULT_ALLOWLIST_NAME ? { policyName } : {}),
    }),
  };
}

function takeoverMessage({ gainedDeviceCount: gained, futureDevices }: SoftwareListTakeover): string {
  const which = gained > 0
    ? `${gained} device${gained === 1 ? '' : 's'} that it does not decide now`
    : futureDevices ? 'devices that are added later and that another policy would decide' : 'other devices than now';
  return `"${DEFAULT_BLOCKLIST_NAME}" would decide ${which}. Nothing was saved. Reload the page to see what this changes, then confirm it.`;
}

/** What was judged before the write, for the check after it. */
export interface JudgedDenial {
  /** The list decides these devices after the write and did not before. Empty when there was no question. */
  gainedDeviceIds: string[];
  /** The devices that the list decided before. Null when no question was asked. */
  decidedBefore: ReadonlySet<string> | null;
  /** The Deny goes to `denied` of this allowlist, which decides these devices. Absent for one on the blocklist. */
  allowlist?: { id: string; decides: ReadonlySet<string> };
}

const takeoverOf = (orgId: string, action: DenialAction, list: DefaultListRow | null, titles: SoftwareTitleKey[]): Promise<ListTakeover> =>
  db.transaction((tx) => readListTakeover(tx, { orgId, action, titles, list }));

/**
 * The questions, right before the first write. Throws DenialStoppedError unless
 * there is nothing to ask or the caller sent the code of this very state.
 */
export async function judgeDenial(input: {
  orgId: string;
  action: DenialAction;
  /** The list as locked; null when the write creates it. */
  list: DefaultListRow | null;
  /** Every existing list that will hold the denials, as locked. Default: `list`. */
  deniedOn?: readonly DefaultListRow[];
  titles: SoftwareTitleKey[];
  comesIntoForce: boolean;
  confirm?: SoftwareListConfirm;
}): Promise<JudgedDenial> {
  const { orgId, action, list, titles, confirm } = input;
  const nothingAsked: JudgedDenial = {
    gainedDeviceIds: [], decidedBefore: null,
    ...(list?.mode === 'allowlist' ? { allowlist: { id: list.id, decides: await devicesDecidedBy(orgId, list.id) } } : {}),
  };
  // Before the question about the vendors, so nobody answers one for a request that is refused anyway.
  if (input.comesIntoForce && await tooManySingleDevices(orgId)) {
    throw new DenialStoppedError({ status: 409, body: { error: TOO_MANY_MESSAGE } });
  }

  const vendors = await askOtherVendors(orgId, action, input.deniedOn ?? (list ? [list] : []), list === null, titles, list?.mode === 'allowlist' ? list.id : null);
  if (vendors && confirm?.otherVendors !== vendors.confirmCode) {
    const first = vendors.titles[0]!;
    const more = vendors.titleCount > 1 ? ` and ${vendors.titleCount - 1} more` : '';
    throw new DenialStoppedError({
      status: 409,
      body: {
        error: `This also denies "${first.name}" from "${first.vendor}"${more}, because an entry without a vendor covers every vendor. `
          + 'Nothing was saved. Reload the page to see them, then confirm it.',
        code: SOFTWARE_DENY_OTHER_VENDORS,
        ...vendors,
      },
    });
  }

  if (!input.comesIntoForce) return nothingAsked;
  const takeover = await takeoverOf(orgId, action, list, titles);
  if (!takeover.ask) return nothingAsked;
  if (confirm?.takeover !== takeover.confirmCode) {
    throw new DenialStoppedError({
      status: 409,
      body: {
        error: takeoverMessage(takeover.facts),
        code: SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED,
        takeover: takeover.facts,
        // What the request writes: a title that it skips is not among them.
        titleCount: titles.length,
        confirmCode: takeover.confirmCode,
      },
    });
  }
  return { gainedDeviceIds: takeover.gainedDeviceIds, decidedBefore: list ? await devicesDecidedBy(orgId, list.id) : new Set() };
}

/** The organization's Default Blocklist as the default-list writer finds it: the oldest of that name. Takes no lock. */
async function readBlocklist(orgId: string): Promise<DefaultListRow | null> {
  const [row] = await db
    .select({
      id: softwarePolicies.id, name: softwarePolicies.name, mode: softwarePolicies.mode, isActive: softwarePolicies.isActive,
      enforceMode: softwarePolicies.enforceMode, remediationOptions: softwarePolicies.remediationOptions, rules: softwarePolicies.rules,
    })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME), eq(softwarePolicies.mode, 'blocklist'),
      isNull(softwarePolicies.managedByLinkId),
    ))
    .orderBy(asc(softwarePolicies.createdAt), asc(softwarePolicies.id))
    .limit(1);
  return (row as DefaultListRow | undefined) ?? null;
}

/**
 * Judged again on what the write did, before it commits. The list must have
 * nothing left to take over, and where a person confirmed a takeover the workers'
 * own resolver must give it exactly the devices of the question. A Deny on the
 * allowlist must still go there, and the allowlist must decide the same devices.
 * "Keep removing" asks the latter once more after its own write, with enforcement on.
 */
export async function assertWrittenAsJudged(orgId: string, action: DenialAction, titles: SoftwareTitleKey[], judged: JudgedDenial): Promise<void> {
  if (judged.allowlist) {
    const { id, decides } = judged.allowlist;
    const placement = await placeDenial(orgId, await readDefaultLists(orgId));
    if (!('list' in placement) || placement.list !== 'allowlist' || placement.row.id !== id) throw new DenialStateChangedError();
    if (!sameDevices(await devicesDecidedBy(orgId, id), decides)) throw new DenialStateChangedError();
    return;
  }
  const list = await readBlocklist(orgId);
  if (!list || (await takeoverOf(orgId, action, list, titles)).ask) throw new DenialStateChangedError();
  if (!judged.decidedBefore) return;
  const expected = new Set([...judged.decidedBefore, ...judged.gainedDeviceIds]);
  if (!sameDevices(await devicesDecidedBy(orgId, list.id), expected)) throw new DenialStateChangedError();
}

const sameDevices = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

const statusRows = (policyId: string, deviceIds: readonly string[]) =>
  sql`policy_id = ${policyId}::uuid AND device_id = ANY(${sql.param([...deviceIds])}::uuid[])`;
const comesIntoForceNow = (ids: readonly string[], now: Date) => db.update(softwareComplianceStatus)
  .set({ inForceSince: now, outOfForceAt: null })
  .where(sql`${softwareComplianceStatus.id} = ANY(${sql.param([...ids])}::uuid[])`);

/**
 * The list came into force on these devices now, so the wait before an automatic
 * uninstall starts now, also for a finding of an earlier time. A device without a
 * compliance row gets its start from the next pass.
 */
export async function startWaits(policyId: string, deviceIds: readonly string[]): Promise<void> {
  if (deviceIds.length === 0) return;
  const ids = await lockComplianceRows([], sql`(${statusRows(policyId, deviceIds)})`);
  if (ids.length > 0) await comesIntoForceNow(ids, new Date());
}

/**
 * startWaits for "keep removing", which holds the policy FOR UPDATE: a result
 * holds its row and then refers to the policy, so this never waits for a row
 * (restartGivenUpDevices has the same rule). False when a row is still held.
 */
export async function startWaitsWithoutWaiting(policyId: string, deviceIds: readonly string[]): Promise<boolean> {
  if (deviceIds.length === 0) return true;
  const now = new Date();
  const open = new Set((await db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus)
    .where(statusRows(policyId, deviceIds))).map((row) => row.id));
  for (let attempt = 1; open.size > 0; attempt += 1) {
    const free = await db.select({ id: softwareComplianceStatus.id }).from(softwareComplianceStatus)
      .where(sql`${softwareComplianceStatus.id} = ANY(${sql.param([...open])}::uuid[])`)
      .orderBy(asc(softwareComplianceStatus.id)).for('update', { skipLocked: true });
    if (free.length > 0) await comesIntoForceNow(free.map((row) => row.id), now);
    for (const row of free) open.delete(row.id);
    if (open.size === 0) return true;
    if (attempt >= HELD_TRIES) return false;
    await new Promise((resolve) => setTimeout(resolve, HELD_WAIT_MS));
  }
  return true;
}

/** What an approval of a Deny or of "keep removing" has to say. */
export interface DenialFacts {
  takeover: SoftwareListTakeover | null;
  otherVendors: { titles: SoftwareTitleKey[]; titleCount: number } | null;
  /** The Deny goes to `denied` of this list, and not to the Default Blocklist. With "keep removing" it gets the flag too. */
  deniedOn?: string;
  /** "Keep removing" on `deniedOn`: enforcement is off there and would be turned on. */
  turnsEnforcementOn?: true;
  /**
   * The second default list, which gets a plain denial that it does not hold yet. `uninstalls`: it is enforced and its
   * automatic uninstall is on, so it removes the title from the devices that it decides, without the flag.
   */
  alsoDeniedOn?: { name: string; uninstalls?: true };
}

/** `alsoDeniedOn` of a Deny whose own list has the mode `mode`. Only active default lists are written. */
function alsoDenied(rows: readonly DefaultListRow[], mode: 'allowlist' | 'blocklist', title: SoftwareTitleKey): Pick<DenialFacts, 'alsoDeniedOn'> {
  const gets = rows.filter((row) => row.isActive && row.mode !== mode && row.name === (row.mode === 'allowlist' ? DEFAULT_ALLOWLIST_NAME : DEFAULT_BLOCKLIST_NAME)
    && !readRuleList(row.rules, row.mode === 'allowlist' ? 'denied' : 'software').some((rule) => coversEveryVersion(rule, title)));
  if (gets.length === 0) return {};
  const uninstalls = gets.some((row) => evaluateRuleArming(row, { name: title.name }, row.mode === 'allowlist' ? 'denied' : 'software').armed);
  return { alsoDeniedOn: { name: gets[0]!.name, ...(uninstalls ? { uninstalls: true as const } : {}) } };
}

/** The facts of both questions as they stand now. Only reads, takes no lock and stores nothing: for an approval card. */
export async function readDenialFacts(orgId: string, action: DenialAction, title: SoftwareTitleKey): Promise<DenialFacts> {
  const rows = await readDefaultLists(orgId);
  const nothing: DenialFacts = { takeover: null, otherVendors: null };
  const allowlists = rows.filter((row) => row.isActive && row.mode === 'allowlist' && row.name === DEFAULT_ALLOWLIST_NAME);
  const list = await readBlocklist(orgId);
  const vendorsOn = async (lists: DefaultListRow[], creates: boolean, flagged: string | null = null) => {
    const vendors = await askOtherVendors(orgId, action, lists, creates, [title], flagged);
    return vendors && { titles: vendors.titles, titleCount: vendors.titleCount };
  };
  let also: Pick<DenialFacts, 'alsoDeniedOn'> = {};
  if (allowlists.length > 0) {
    const placement = await placeDenial(orgId, rows);
    if ('list' in placement) also = alsoDenied(rows, placement.list, title);
    if ('list' in placement && placement.list === 'allowlist') {
      const { row } = placement;
      return {
        ...nothing,
        otherVendors: await vendorsOn([...allowlists, ...(list?.isActive ? [list] : [])], false, row.id),
        deniedOn: row.name,
        ...(action === 'keep_removing' && !row.enforceMode ? { turnsEnforcementOn: true as const } : {}),
        ...also,
      };
    }
  }
  // The write is refused, whatever it would take over.
  if (list && !list.isActive) return nothing;
  const vendors = await vendorsOn([...allowlists, ...(list ? [list] : [])], list === null);
  const judged = await denialPutsListInForce(orgId, list?.id ?? null) && !(await tooManySingleDevices(orgId))
    ? await takeoverOf(orgId, action, list, [title])
    : { ask: false as const };
  return { takeover: judged.ask ? judged.facts : null, otherVendors: vendors, ...also };
}
