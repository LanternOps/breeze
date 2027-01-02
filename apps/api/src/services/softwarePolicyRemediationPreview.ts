/**
 * #3616 — the dry run behind the software-policy Remediate confirmation.
 *
 * Incident #3381: one click on an unlabelled Remediate icon POSTed an empty
 * body, the route resolved every violating device (up to 500) on its own, and
 * 259 machines had software uninstalled with no number shown beforehand. The
 * confirmation dialog now asks the server for this summary first, shows the
 * operator the blast radius, and confirms by sending back exactly
 * `deviceIds` — so the set that runs is the set that was shown, never a set
 * the route re-resolves after the fact.
 *
 * Only `unauthorized` violations are uninstall work (the remediation worker
 * skips everything else and marks a device with none as completed), so a
 * device whose row carries only `missing` violations is not a target here.
 * Neither is one whose only unauthorized titles are the Breeze agent and Breeze
 * Assist: the worker leaves them out (`isProtectedSoftwareTitle`).
 * Per-device dedupe mirrors the worker's normalizeSoftwareKey — trimmed,
 * lower-cased (name, version) — so the preview count is the command count.
 *
 * Coverage (#13824 A3c). The preview and the manual remediation select only
 * devices the policy covers when the selection is made
 * (`resolveSoftwarePolicyCoverage`, the compliance worker's own device set: the
 * policy's assignments, a group's execution members, the winning software
 * policy per device). The compliance rows are kept as history.
 *
 * Titles (#15436). The preview also lists, for each device, every title with
 * its vendor and version (`targets`). The confirmation sends that list back,
 * and the order holds the titles that are still findings of the device
 * (`confirmedRemediationTitles`). Two titles are the same when name, vendor and
 * version are (`remediationTitleKey`), so a title that updated itself is not
 * the one that the person saw.
 *
 * Managed software (#15438). A title that a Security agents setting installs on
 * the device is not removed from it, so it is no target and is in no count.
 * `managedByBreeze` names it instead; its finding stays.
 */

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { devices, softwareComplianceStatus, type SoftwareRemediationTitle } from '../db/schema';
import { resolveSoftwarePolicyCoverage } from './featureConfigResolver';
import { managedSoftwareOnDevices, type ManagedCheck } from './softwareManagedTitles';
import { isProtectedSoftwareTitle, PROTECTED_SOFTWARE_TITLE_NAMES } from './softwareProtectedTitles';
import { foldRuleName } from './softwareRuleNameMatch';

/** Upper bound on one remediation request — the remediate route's explicit
 *  deviceIds schema, its legacy implicit selection, and this preview. */
export const MAX_REMEDIATION_DEVICES = 500;

/** Upper bounds on the titles that one confirmation names. */
export const MAX_REMEDIATION_TITLES_PER_DEVICE = 1_000;
export const MAX_REMEDIATION_TITLES = 20_000;
/** What the preview offers must fit the body limit of the remediate route (middleware/bodyLimit.ts). */
export const MAX_REMEDIATION_TARGETS_BYTES = 4 * 1024 * 1024;

export const REMEDIATION_PREVIEW_SAMPLE_DEVICES = 10;
export const REMEDIATION_PREVIEW_TOP_SOFTWARE = 15;

export type RemediationPreviewRow = {
  deviceId: string;
  hostname: string | null;
  violations: unknown;
};

export type RemediationPreviewUninstall = { name: string; version?: string };

export type RemediationPreviewSummary = {
  /** Every device that would receive at least one uninstall, in row order. */
  deviceIds: string[];
  deviceCount: number;
  /** Total uninstall commands across all target devices. */
  uninstallCount: number;
  /** Most-affected software first, by name (case-insensitive), bounded. */
  software: Array<{ name: string; deviceCount: number }>;
  softwareDistinctCount: number;
  /** The first few target devices with exactly what each would lose. */
  sampleDevices: Array<{
    deviceId: string;
    hostname: string | null;
    uninstalls: RemediationPreviewUninstall[];
  }>;
};

function readUninstalls(violations: unknown): RemediationPreviewUninstall[] {
  if (!Array.isArray(violations)) return [];
  const out: RemediationPreviewUninstall[] = [];
  const seen = new Set<string>();
  for (const violation of violations) {
    if (!violation || typeof violation !== 'object') continue;
    const typed = violation as { type?: unknown; software?: { name?: unknown; version?: unknown } };
    if (typed.type !== 'unauthorized') continue;
    const name = typeof typed.software?.name === 'string' ? typed.software.name.trim() : '';
    if (!name || isProtectedSoftwareTitle(name)) continue;
    const version = typeof typed.software?.version === 'string' ? typed.software.version.trim() : '';
    const key = `${name.toLowerCase()}::${version.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(version ? { name, version } : { name });
  }
  return out;
}

const comparable = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();

/**
 * One text for one title: the name folded as the rules compare names, the
 * vendor and the version in lower case, all without outer white space. No
 * vendor and an empty one are the same.
 */
export function remediationTitleKey(title: { name: string; vendor?: string | null; version?: string | null }): string {
  return JSON.stringify([foldRuleName(title.name.trim()), comparable(title.vendor), comparable(title.version)]);
}

/** Every title of a device's findings that Remediate removes, once, with its vendor. */
export function readRemediationTitles(violations: unknown): SoftwareRemediationTitle[] {
  if (!Array.isArray(violations)) return [];
  const titles = new Map<string, SoftwareRemediationTitle>();
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  for (const violation of violations as Array<{ type?: unknown; software?: Record<string, unknown> } | null>) {
    if (!violation || typeof violation !== 'object' || violation.type !== 'unauthorized') continue;
    const name = text(violation.software?.name);
    if (!name || isProtectedSoftwareTitle(name)) continue;
    const title = { name, vendor: text(violation.software?.vendor), version: text(violation.software?.version) };
    const key = remediationTitleKey(title);
    if (!titles.has(key)) titles.set(key, title);
  }
  return [...titles.values()];
}

/** The findings that a person confirmed, with the values of the finding. A confirmed title that is no finding is dropped. */
export function confirmedRemediationTitles(
  findings: readonly SoftwareRemediationTitle[],
  confirmed: ReadonlyArray<{ name: string; vendor?: string | null; version?: string | null }>,
): SoftwareRemediationTitle[] {
  const keys = new Set(confirmed.map(remediationTitleKey));
  return findings.filter((title) => keys.has(remediationTitleKey(title)));
}

/** What each of the devices would lose, from the findings that the last pass stored. Runs in the caller's context. */
export async function remediationTitlesByDevice(
  policyId: string,
  deviceIds: readonly string[],
): Promise<Map<string, SoftwareRemediationTitle[]>> {
  if (deviceIds.length === 0) return new Map();
  const rows = await db
    .select({ deviceId: softwareComplianceStatus.deviceId, violations: softwareComplianceStatus.violations })
    .from(softwareComplianceStatus)
    .where(and(
      eq(softwareComplianceStatus.policyId, policyId),
      inArray(softwareComplianceStatus.deviceId, [...deviceIds]),
    ));
  return new Map(rows.map((row) => [row.deviceId, readRemediationTitles(row.violations)]));
}

export type RemediationTargets = {
  /** Every device of `deviceIds` with every title it would lose. Empty when `targetsCapped`. */
  targets: Array<{ deviceId: string; titles: SoftwareRemediationTitle[] }>;
  /** There are more titles than one confirmation may name, so `targets` is empty: a part would read as the whole. */
  targetsCapped: boolean;
  /** The titles of all devices, also when capped. */
  titleCount: number;
};

/**
 * Takes the managed titles out of the findings: `rows` is what Remediate can
 * remove, `managedByBreeze` what it leaves alone, per device.
 */
export function leaveOutManagedTitles(
  rows: RemediationPreviewRow[],
  managed: ReadonlyMap<string, ManagedCheck>,
): { rows: RemediationPreviewRow[]; managedByBreeze: RemediationTargets['targets'] } {
  const managedByBreeze: RemediationTargets['targets'] = [];
  const removable = rows.map((row) => {
    const isManaged = managed.get(row.deviceId);
    if (!isManaged || !Array.isArray(row.violations)) return row;
    const ofManaged = (violation: { software?: Parameters<ManagedCheck>[0] } | null) => isManaged(violation?.software);
    const titles = readRemediationTitles(row.violations.filter(ofManaged));
    if (titles.length > 0) managedByBreeze.push({ deviceId: row.deviceId, titles });
    return { ...row, violations: row.violations.filter((violation) => !ofManaged(violation)) };
  });
  return { rows: removable, managedByBreeze };
}

export function remediationTargets(rows: RemediationPreviewRow[]): RemediationTargets {
  const targets = rows
    .map((row) => ({ deviceId: row.deviceId, titles: readRemediationTitles(row.violations) }))
    .filter((target) => target.titles.length > 0);
  const titleCount = targets.reduce((sum, target) => sum + target.titles.length, 0);
  const targetsCapped = titleCount > MAX_REMEDIATION_TITLES
    || targets.some((target) => target.titles.length > MAX_REMEDIATION_TITLES_PER_DEVICE)
    || Buffer.byteLength(JSON.stringify(targets)) > MAX_REMEDIATION_TARGETS_BYTES;
  return { targets: targetsCapped ? [] : targets, targetsCapped, titleCount };
}

export function summarizeRemediationTargets(rows: RemediationPreviewRow[]): RemediationPreviewSummary {
  const perDevice = new Map<string, { hostname: string | null; uninstalls: RemediationPreviewUninstall[] }>();

  for (const row of rows) {
    const uninstalls = readUninstalls(row.violations);
    if (uninstalls.length === 0) continue;
    const existing = perDevice.get(row.deviceId);
    if (!existing) {
      perDevice.set(row.deviceId, { hostname: row.hostname, uninstalls });
      continue;
    }
    const keys = new Set(existing.uninstalls.map((u) => `${u.name.toLowerCase()}::${(u.version ?? '').toLowerCase()}`));
    for (const u of uninstalls) {
      const key = `${u.name.toLowerCase()}::${(u.version ?? '').toLowerCase()}`;
      if (!keys.has(key)) {
        keys.add(key);
        existing.uninstalls.push(u);
      }
    }
  }

  // Software tally by name: a device counts once per name even when it holds
  // several versions, because "how many machines lose Zoom" is the question.
  const software = new Map<string, { name: string; devices: Set<string> }>();
  let uninstallCount = 0;
  for (const [deviceId, entry] of perDevice) {
    uninstallCount += entry.uninstalls.length;
    for (const u of entry.uninstalls) {
      const key = u.name.toLowerCase();
      let bucket = software.get(key);
      if (!bucket) {
        bucket = { name: u.name, devices: new Set() };
        software.set(key, bucket);
      }
      bucket.devices.add(deviceId);
    }
  }

  const deviceIds = Array.from(perDevice.keys());
  return {
    deviceIds,
    deviceCount: deviceIds.length,
    uninstallCount,
    software: Array.from(software.values())
      .map((b) => ({ name: b.name, deviceCount: b.devices.size }))
      .sort((a, b) => b.deviceCount - a.deviceCount || a.name.localeCompare(b.name))
      .slice(0, REMEDIATION_PREVIEW_TOP_SOFTWARE),
    softwareDistinctCount: software.size,
    sampleDevices: deviceIds.slice(0, REMEDIATION_PREVIEW_SAMPLE_DEVICES).map((deviceId) => {
      const entry = perDevice.get(deviceId)!;
      return { deviceId, hostname: entry.hostname, uninstalls: entry.uninstalls };
    }),
  };
}

/**
 * The devices `policyId` covers now, as the compliance worker resolves them;
 * with `restrictToDeviceIds`, only those of them. Runs in the caller's context.
 */
export async function remediationCoveredDeviceIds(
  policyId: string,
  restrictToDeviceIds?: readonly string[],
): Promise<string[]> {
  if (restrictToDeviceIds?.length === 0) return [];
  const coverage = await resolveSoftwarePolicyCoverage(policyId, restrictToDeviceIds ? { restrictToDeviceIds } : {});
  return coverage.appliesToDeviceIds;
}

/**
 * Conditions selecting a policy's violating devices the caller may act on.
 * `orgCondition` is the caller's tenant filter on devices.org_id (undefined =
 * unrestricted system scope); `siteAllowedDeviceIds` is the app-layer site
 * ceiling (null = no site restriction); `coveredDeviceIds` are the devices the
 * policy covers now ({@link remediationCoveredDeviceIds}). Returns null when
 * the caller can reach no devices at all. Shared by this preview and the
 * remediate route's legacy implicit path so the two cannot drift.
 */
export function implicitRemediationConditions(
  policyId: string,
  orgCondition: SQL | undefined,
  siteAllowedDeviceIds: string[] | null,
  coveredDeviceIds: readonly string[],
): SQL[] | null {
  if (coveredDeviceIds.length === 0) return null;
  const conditions: SQL[] = [
    eq(softwareComplianceStatus.policyId, policyId),
    eq(softwareComplianceStatus.status, 'violation'),
    // One array parameter, however many devices the policy covers.
    sql`${softwareComplianceStatus.deviceId} = ANY(${sql.param([...coveredDeviceIds])}::uuid[])`,
  ];
  if (orgCondition) conditions.push(orgCondition);
  if (siteAllowedDeviceIds) {
    if (siteAllowedDeviceIds.length === 0) return null;
    conditions.push(inArray(softwareComplianceStatus.deviceId, siteAllowedDeviceIds));
  }
  return conditions;
}

/** What String.trim() takes off a reported name, for btrim(). */
const TRIMMED_CHARACTERS = ' \t\n\r\f\v\u00a0\ufeff';

/**
 * A row with at least one title the job would uninstall: `readUninstalls` as a
 * condition, so that the row limit and the uncapped count see the same devices
 * as the list. The containment goes first, for the rows with none at all.
 */
function hasUninstallWork(): SQL {
  const name = sql`lower(btrim(violation->'software'->>'name', ${TRIMMED_CHARACTERS}))`;
  return sql`(${softwareComplianceStatus.violations} @> '[{"type":"unauthorized"}]'::jsonb and exists (
    select 1 from jsonb_array_elements(
      case when jsonb_typeof(${softwareComplianceStatus.violations}) = 'array' then ${softwareComplianceStatus.violations} else '[]'::jsonb end
    ) as violation
    where violation->>'type' = 'unauthorized'
      and ${name} <> ''
      and ${name} <> all(${sql.param([...PROTECTED_SOFTWARE_TITLE_NAMES])}::text[])
  ))`;
}

/**
 * The first MAX_REMEDIATION_DEVICES devices with a title that Remediate would
 * remove, by hostname, their managed titles left out. A device whose titles are
 * all managed is no target and never leaves this list, so it takes no place:
 * the next devices are read instead. `read` counts the devices looked at.
 */
export async function readRemovableDevices(
  base: SQL[] | null,
): Promise<{ removable: RemediationPreviewRow[]; managedByBreeze: RemediationTargets['targets']; read: number }> {
  const removable: RemediationPreviewRow[] = [];
  const managedByBreeze: RemediationTargets['targets'] = [];
  let read = 0;
  for (let more = base !== null; more && removable.length < MAX_REMEDIATION_DEVICES;) {
    const page: RemediationPreviewRow[] = await db
      .select({
        deviceId: softwareComplianceStatus.deviceId,
        hostname: devices.hostname,
        violations: softwareComplianceStatus.violations,
      })
      .from(softwareComplianceStatus)
      .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
      .where(and(...base!, hasUninstallWork()))
      .orderBy(devices.hostname, softwareComplianceStatus.deviceId, softwareComplianceStatus.id)
      .limit(MAX_REMEDIATION_DEVICES)
      .offset(read);
    const managed = await managedSoftwareOnDevices(page.map((row) => ({ deviceId: row.deviceId, rows: readRemediationTitles(row.violations) })));
    const part = leaveOutManagedTitles(page, managed);
    const managedOf = new Map(part.managedByBreeze.map((entry) => [entry.deviceId, entry]));
    for (const row of part.rows) {
      if (removable.length === MAX_REMEDIATION_DEVICES) break;
      read += 1;
      const entry = managedOf.get(row.deviceId);
      if (entry && managedByBreeze.length < MAX_REMEDIATION_DEVICES) managedByBreeze.push(entry);
      if (readRemediationTitles(row.violations).length > 0) removable.push(row);
    }
    more = page.length === MAX_REMEDIATION_DEVICES;
  }
  return { removable, managedByBreeze, read };
}

export type RemediationPreviewResult = RemediationPreviewSummary & RemediationTargets & {
  /**
   * The titles that stay because a Security agents setting installs them on that
   * device: no target, and in no count. Of the devices that were read, and of
   * at most `maxDevices` of them.
   */
  managedByBreeze: RemediationTargets['targets'];
  /** Uncapped count of devices that qualify; >= deviceCount. When `capped`, a device not read counts even if all its titles are managed. */
  totalTargetDevices: number;
  capped: boolean;
  maxDevices: number;
  maxTitlesPerDevice: number;
  maxTitles: number;
};

/**
 * Resolve and summarize the uninstall target set for a policy. Narrowed to
 * devices the policy covers now whose violations contain an `unauthorized`
 * entry the uninstall worker acts on — ordered by hostname, capped at
 * MAX_REMEDIATION_DEVICES, with a separate uncapped COUNT(DISTINCT) so a
 * capped run says so rather than reporting the cap as the total.
 */
export async function queryRemediationPreview(input: {
  policyId: string;
  orgCondition: SQL | undefined;
  siteAllowedDeviceIds: string[] | null;
}): Promise<RemediationPreviewResult> {
  const base = implicitRemediationConditions(
    input.policyId, input.orgCondition, input.siteAllowedDeviceIds, await remediationCoveredDeviceIds(input.policyId),
  );

  const { removable, managedByBreeze, read } = await readRemovableDevices(base);
  const [countRow] = base ? await db
    .select({ count: sql<number>`count(distinct ${softwareComplianceStatus.deviceId})::int` })
    .from(softwareComplianceStatus)
    .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
    .where(and(...base, hasUninstallWork())) : [];
  const total = Number(countRow?.count ?? 0);

  const summary = summarizeRemediationTargets(removable);
  // Exact when every device was read. Else the devices that were not read count
  // as targets, although their titles may all be managed.
  const totalTargetDevices = summary.deviceCount + Math.max(0, total - read);
  return {
    ...summary,
    ...remediationTargets(removable),
    managedByBreeze,
    totalTargetDevices,
    capped: totalTargetDevices > summary.deviceCount,
    maxDevices: MAX_REMEDIATION_DEVICES,
    maxTitlesPerDevice: MAX_REMEDIATION_TITLES_PER_DEVICE,
    maxTitles: MAX_REMEDIATION_TITLES,
  };
}
