/**
 * Effective Breeze Helper settings for a device — the single resolver shared
 * by the agent heartbeat (helperEnabled/helperSettings), helperAuth (a Helper
 * disabled by policy stops authenticating) and GET /helper/config.
 *
 * Precedence: the winning `helper` configuration-policy feature link; only
 * when NO link matches does the legacy organizations.settings.helper.enabled
 * flag apply; otherwise defaults (enabled: false).
 */
import {
  ASSIST_FIRST_TABS,
  ASSIST_MAX_CUSTOM_LINKS,
  assistCustomLinkSchema,
  type AssistCustomLink,
  type AssistFirstTab,
} from '@breeze/shared';
import { z } from 'zod';
import { revokePrincipalTokens } from './helperPrincipalTokens';
import { assistRoleReadings } from './agentReportedDeviceRole';
import { hierarchyFor } from './deviceHierarchy';
import { policySetFor, sqlRoleOsMatch, type ApplicabilityRule, type DevicePolicySetOpts } from './devicePolicySet';
import { candidateGroupIdsForDevice, executionCandidatesWithLink, keepExecutionGroupAssignments } from './executionGatedAssignments';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { db, runAfterDbContextCommit, withDbTransaction } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
  organizations,
} from '../db/schema';
import { devicePolicyCacheOrg, readDevicePolicyCache, writeDeferredDevicePolicyCache, writeDevicePolicyCache } from './devicePolicyCache';
import { policyOwnershipCondition } from './configPolicyOwnership';
import {
  brandingScopeId,
  buildBrandingDecision,
  resolvePartnerOrgBranding,
  type BrandingCandidate,
  type BrandingDecision,
} from './helperBranding';
import { portalBase } from './portalUrl';

const LEVEL_PRIORITY: Record<string, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function getOrgHelperSettings(orgId: string): Promise<{ enabled: boolean }> {
  const [org] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const settings = isObject(org?.settings) ? org.settings : {};
  const helper = isObject(settings.helper) ? settings.helper : {};
  const enabled = typeof helper.enabled === 'boolean' ? helper.enabled : false;
  return { enabled };
}


export interface HelperSettings {
  enabled: boolean;
  showOpenPortal: boolean;
  showDeviceInfo: boolean;
  showRequestSupport: boolean;
  portalUrl?: string;
  /**
   * Helper lifecycle override for RDS hosts ('auto' | 'always-on' |
   * 'on-demand'). Undefined = auto. Precedence on the agent: explicit local
   * agent config > this value > RDS auto-detection. Cached with the rest of
   * the helper settings (120s) — mode changes land within TTL + heartbeat.
   */
  lifecycleMode?: 'auto' | 'always-on' | 'on-demand';
  /**
   * Endpoint messaging rollout flag (#8741), resolved per device. Absent on
   * entries cached before this field existed; consumers treat absent as off.
   *
   * `allowUserReply` (#8743 W03): whether the person at the device may answer
   * in a technician-opened live chat. Default ON when the policy is silent
   * (owner decision); a present non-boolean reads as off (fail closed).
   * Snapshotted on each conversation at open.
   */
  endpointMessaging?: { enabled: boolean; allowUserReply: boolean };
  /** Partner/organization runtime branding decision (Phase 2). Absent = no decision; the Agent keeps its last-known snapshot. */
  branding?: BrandingDecision;
  /**
   * Breeze Assist fields (#13240 W02). Always set when a policy decides;
   * absent on the no-policy fallback and on entries cached before they
   * existed, which the agent reads as the defaults below.
   * `assistantEnabled` turns off the assistant feature only, never Assist.
   */
  assistantEnabled?: boolean;
  firstTab?: AssistFirstTab;
  firstRunNotice?: boolean;
  customLinks?: AssistCustomLink[];
}

const ASSIST_DEFAULTS = {
  assistantEnabled: true,
  firstTab: 'home' as AssistFirstTab,
  firstRunNotice: false,
} as const;

/** Only well-formed https links reach a device, at most ASSIST_MAX_CUSTOM_LINKS. */
function customLinksFrom(raw: unknown): AssistCustomLink[] {
  if (!Array.isArray(raw)) return [];
  const links: AssistCustomLink[] = [];
  for (const entry of raw) {
    const parsed = assistCustomLinkSchema.safeParse(entry);
    if (parsed.success) links.push(parsed.data);
    if (links.length === ASSIST_MAX_CUSTOM_LINKS) break;
  }
  return links;
}

/**
 * A cached helper entry (services/devicePolicyCache) is served only in the
 * resolved shape: the four flags every decision carries, and each optional
 * field of its own type when present (an entry cached before a field existed
 * simply lacks it).
 */
const cachedHelperSettingsSchema = z.object({
  enabled: z.boolean(),
  showOpenPortal: z.boolean(),
  showDeviceInfo: z.boolean(),
  showRequestSupport: z.boolean(),
  portalUrl: z.string().optional(),
  lifecycleMode: z.enum(['auto', 'always-on', 'on-demand']).optional(),
  endpointMessaging: z.object({ enabled: z.boolean(), allowUserReply: z.boolean() }).optional(),
  branding: z.union([
    z.object({ state: z.literal('set'), scopeId: z.string(), values: z.record(z.string(), z.unknown()) }),
    z.object({ state: z.literal('cleared') }),
  ]).optional(),
  assistantEnabled: z.boolean().optional(),
  firstTab: z.enum(ASSIST_FIRST_TABS).optional(),
  firstRunNotice: z.boolean().optional(),
  customLinks: z.array(assistCustomLinkSchema).optional(),
});
function parseCachedHelperSettings(settings: unknown): HelperSettings {
  return cachedHelperSettingsSchema.parse(settings) as HelperSettings;
}

const HELPER_DEFAULTS: HelperSettings = {
  enabled: false,
  showOpenPortal: true,
  showDeviceInfo: true,
  showRequestSupport: true,
  endpointMessaging: { enabled: false, allowUserReply: true },
};

/** Absent => true (default on); boolean => itself; anything else => false. */
function allowUserReplyFrom(raw: unknown): boolean {
  const v = (raw as { allowUserReply?: unknown } | null | undefined)?.allowUserReply;
  if (v === undefined) return true;
  return v === true;
}

/** #8142: helper's own rules, as the policy set must apply them (raw partner, the assignment's role and OS filters). */
const HELPER_APPLICABILITY: ApplicabilityRule = { ownership: 'orgOrPartner', partnerTarget: 'partner', roleOs: 'sql', deviceRoles: assistRoleReadings };

interface HelperRankRow { level: string; assignmentPriority: number; inlineSettings: unknown }

/**
 * Ranking + mapping shared by the read path and the policy-set path (#8142).
 * Level DESC, then assignment priority ASC; input order (created_at, id) breaks
 * any remaining tie. A null winner inline payload means "no policy decides".
 */
export function helperSettingsFromRows(rows: readonly HelperRankRow[]): HelperSettings | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => {
    const levelDiff = (LEVEL_PRIORITY[b.level] ?? 0) - (LEVEL_PRIORITY[a.level] ?? 0);
    if (levelDiff !== 0) return levelDiff;
    return a.assignmentPriority - b.assignmentPriority;
  });
  const winner = sorted[0];
  if (!winner?.inlineSettings) return null;

  const s = winner.inlineSettings as Record<string, unknown>;
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : HELPER_DEFAULTS.enabled,
    showOpenPortal: typeof s.showOpenPortal === 'boolean' ? s.showOpenPortal : HELPER_DEFAULTS.showOpenPortal,
    showDeviceInfo: typeof s.showDeviceInfo === 'boolean' ? s.showDeviceInfo : HELPER_DEFAULTS.showDeviceInfo,
    showRequestSupport: typeof s.showRequestSupport === 'boolean' ? s.showRequestSupport : HELPER_DEFAULTS.showRequestSupport,
    portalUrl: typeof s.portalUrl === 'string' && s.portalUrl ? s.portalUrl : undefined,
    lifecycleMode: s.lifecycleMode === 'auto' || s.lifecycleMode === 'always-on' || s.lifecycleMode === 'on-demand'
      ? s.lifecycleMode
      : undefined,
    endpointMessaging: {
      enabled: (s.endpointMessaging as { enabled?: unknown } | null | undefined)?.enabled === true,
      allowUserReply: allowUserReplyFrom(s.endpointMessaging),
    },
    assistantEnabled: typeof s.assistantEnabled === 'boolean' ? s.assistantEnabled : ASSIST_DEFAULTS.assistantEnabled,
    firstTab: (ASSIST_FIRST_TABS as readonly unknown[]).includes(s.firstTab)
      ? (s.firstTab as AssistFirstTab)
      : ASSIST_DEFAULTS.firstTab,
    firstRunNotice: typeof s.firstRunNotice === 'boolean' ? s.firstRunNotice : ASSIST_DEFAULTS.firstRunNotice,
    customLinks: customLinksFrom(s.customLinks),
  };
}

/** An assignment row with its filters, as both read paths have it. */
interface HelperCandidateRow extends HelperRankRow {
  roleFilter: readonly string[] | null;
  osFilter: readonly string[] | null;
}

/**
 * What the policies give the device for each reading of its role
 * (`assistRoleReadings`), the stored role first; null where none decides.
 * Branding is attached to a decision: without an org id there is no scope, so no
 * decision is attached and the key stays absent.
 */
function helperSettingsByReading(
  rows: readonly HelperCandidateRow[],
  device: { deviceRole: string; deviceRoleSource?: string | null; osType: string | null },
  partnerId: string | null,
  orgId: string | null,
): Array<HelperSettings | null> {
  return assistRoleReadings(device).map((deviceRole) => {
    const applying = rows.filter((row) => sqlRoleOsMatch(row, { deviceRole, osType: device.osType }));
    const settings = helperSettingsFromRows(applying);
    if (!settings || !orgId) return settings;
    const candidates: BrandingCandidate[] = applying.map((row) => ({
      level: row.level, priority: row.assignmentPriority, inlineSettings: row.inlineSettings,
    }));
    return {
      ...settings,
      branding: buildBrandingDecision(resolvePartnerOrgBranding(candidates), brandingScopeId(partnerId ?? '', orgId)),
    };
  });
}

/**
 * The first settings, with what lets the person at the device do or see
 * something only where the other settings give it as well. The rest (addresses,
 * branding, first tab, lifecycle) is that of the first.
 */
export function stricterHelperSettings(first: HelperSettings, other: HelperSettings): HelperSettings {
  const otherLinks = new Set((other.customLinks ?? []).map((link) => JSON.stringify(link)));
  return {
    ...first,
    enabled: first.enabled && other.enabled,
    showOpenPortal: first.showOpenPortal && other.showOpenPortal,
    showDeviceInfo: first.showDeviceInfo && other.showDeviceInfo,
    showRequestSupport: first.showRequestSupport && other.showRequestSupport,
    endpointMessaging: {
      enabled: first.endpointMessaging?.enabled === true && other.endpointMessaging?.enabled === true,
      allowUserReply: first.endpointMessaging?.allowUserReply !== false && other.endpointMessaging?.allowUserReply !== false,
    },
    assistantEnabled: first.assistantEnabled !== false && other.assistantEnabled !== false,
    firstRunNotice: first.firstRunNotice === true || other.firstRunNotice === true,
    customLinks: (first.customLinks ?? []).filter((link) => otherLinks.has(JSON.stringify(link))),
  };
}

// Resolves the helper feature settings for a device from configuration
// policies. Returns null when NO helper feature link matched — callers
// distinguish "no policy" (legacy org fallback applies) from an explicit
// enabled:false (which must win; see buildHelperConfigUpdate).
export async function resolveDeviceHelperSettings(deviceId: string, opts?: DevicePolicySetOpts): Promise<HelperSettings | null> {
  const decided = (await readHelperSettings(deviceId, opts)).filter((settings) => settings !== null);
  return decided.length > 0 ? decided.reduce(stricterHelperSettings) : null;
}

/** One entry for each reading of the device's role; none for a device that is gone. */
async function readHelperSettings(deviceId: string, opts?: DevicePolicySetOpts): Promise<Array<HelperSettings | null>> {
  // #8053 W1a-1: the heartbeat passes the hierarchy it already loaded; every
  // other caller gets the three reads below, unchanged.
  const passed = hierarchyFor(deviceId, opts);

  // #8142: the heartbeat passes the beat's one-statement policy set.
  const set = policySetFor(deviceId, opts);
  if (set) {
    const linked = await executionCandidatesWithLink(set, 'helper', HELPER_APPLICABILITY);
    return helperSettingsByReading(
      linked.map(({ candidate, link }) => ({
        level: candidate.level,
        assignmentPriority: candidate.priority,
        roleFilter: candidate.roleFilter,
        osFilter: candidate.osFilter,
        inlineSettings: link.inlineSettings,
      })),
      set.hierarchy,
      passed?.org?.partnerId ?? null,
      passed?.orgId ?? null,
    );
  }

  // 1. Load device
  const [device] = passed
    ? [{ orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, deviceRoleSource: passed.deviceRoleSource, osType: passed.osType }]
    : await db
      .select({ orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, deviceRoleSource: devices.deviceRoleSource, osType: devices.osType })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

  if (!device) return [];

  // 2. Load org (for partnerId)
  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId }] : [])
    : await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);

  // 3. Candidate groups: stored and admitted. `helper` is execution-gated: a
  // group's row applies only where the device executes in the group (kept below).
  const groupIds = await candidateGroupIdsForDevice(deviceId, passed);

  // 4. Build target match conditions
  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId)),
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId)),
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId)),
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!
    );
  }
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  // 5. Single query: assignments → active policies → helper feature link (pure JSONB)
  const candidateRows = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'helper'),
    ))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      policyOwnershipCondition({ orgId: device.orgId, partnerId: org?.partnerId ?? null }),
      or(...targetConditions),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));
  // The assignment's role and OS filters, the rule HELPER_APPLICABILITY applies on the set path.
  const readings = assistRoleReadings(device);
  const rows = await keepExecutionGroupAssignments(deviceId, candidateRows.filter((row) =>
    readings.some((deviceRole) => sqlRoleOsMatch(row, { deviceRole, osType: device.osType }))));

  return helperSettingsByReading(rows, device, org?.partnerId ?? null, device.orgId);
}

/**
 * Whether any active helper policy these organizations can be governed by
 * (their own, or their partner's partner-wide ones) turns endpoint messaging
 * on. A device's flag comes only from the winning helper link among those
 * policies (the legacy organization fallback leaves it off), so false means
 * every device in these organizations resolves it as off, decided in one query
 * instead of one resolution per device. True is only a superset answer.
 */
export async function endpointMessagingMayBeEnabled(orgIds: readonly string[]): Promise<boolean> {
  const unique = [...new Set(orgIds)];
  if (unique.length === 0) return false;
  const orgs = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId })
    .from(organizations)
    .where(inArray(organizations.id, unique));
  if (orgs.length === 0) return false;
  const [row] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'helper'),
    ))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      or(...orgs.map((org) => policyOwnershipCondition({ orgId: org.id, partnerId: org.partnerId ?? null }))),
      sql`${configPolicyEffectiveFeatureLinks.inlineSettings} -> 'endpointMessaging' -> 'enabled' = 'true'::jsonb`,
    ))
    .limit(1);
  return row !== undefined;
}

/**
 * The customer portal base Assist's "Open Breeze Portal" opens, or undefined.
 * Without a link the app falls back to the agent's server address (the
 * technician app). Only https is offered: the app refuses anything else.
 * Never throws: a portal base that cannot be built leaves the link unset.
 */
function assistPortalUrlDefault(): string | undefined {
  try {
    const base = portalBase();
    return new URL(base).protocol === 'https:' ? base : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The helper settings as sent to the agent: a policy-set portalUrl wins;
 * otherwise the customer portal base. Applied on the way out (after any cache
 * read), so the device cache and helperSettingsFromRows (#8142) never hold
 * this env-derived value, and entries cached before it existed still get it.
 */
export function withAssistPortalDefault(settings: HelperSettings): HelperSettings {
  if (settings.portalUrl) return settings;
  const portalUrl = assistPortalUrlDefault();
  return portalUrl ? { ...settings, portalUrl } : settings;
}

const HELPER_CACHE_TTL_SECONDS = 120;

/**
 * Build helper config update payload for heartbeat response (also the
 * effective setting helperAuth and GET /helper/config use).
 * Resolves helper policy settings via the config policy hierarchy.
 * Falls back to org-level helperEnabled for backward compatibility,
 * then to defaults if no policy found.
 */
export interface HelperConfigUpdateOptions extends DevicePolicySetOpts {
  /** The caller already read the Redis entry this beat (and missed). */
  skipCacheRead?: boolean;
  /** Source of the legacy organizations.settings.helper flag; defaults to getOrgHelperSettings. */
  loadOrgHelperSettings?: (orgId: string) => Promise<{ enabled: boolean }>;
  /**
   * #8616: resolve without writing the per-device Redis entry (the heartbeat
   * sets it when its own hierarchy load failed; see PamConfigUpdateOptions).
   */
  skipCacheWrite?: boolean;
  /** Apply a resolved disable to issuances. Defaults on when publishing settings. */
  revokeOnDisable?: boolean;
}

/**
 * The device's cached helper settings for `orgId`, or null on a miss, an
 * entry cached while the device belonged to another org (#8257), or a Redis
 * error.
 */
export async function readCachedHelperSettings(deviceId: string, orgId: string): Promise<HelperSettings | null> {
  return readDevicePolicyCache('helper', deviceId, orgId, parseCachedHelperSettings);
}

export async function buildHelperConfigUpdate(
  deviceId: string,
  orgId: string,
  opts?: HelperConfigUpdateOptions,
): Promise<HelperSettings> {
  // Validate up front so a foreign hierarchy is a bug even on a cache hit here. The heartbeat
  // does its own Redis read first (readCachedHelperSettings) and never reaches this guard on a
  // hit; this covers direct callers of buildHelperConfigUpdate.
  // Validate before any cache short-circuit: a foreign set is a bug even on a hit,
  // and so is a hierarchy for another org than `orgId` (#8257).
  const cacheOrgId = devicePolicyCacheOrg(deviceId, { ...opts, orgId });
  if (!opts?.skipCacheRead) {
    const cached = await readDevicePolicyCache('helper', deviceId, cacheOrgId, parseCachedHelperSettings);
    if (cached) return cached;
  }

  // Try config policy resolution first
  const readings = await readHelperSettings(deviceId, opts);

  // Legacy org-level fallback applies ONLY when no policy matched at all. An
  // explicit enabled:false policy must win over organizations.settings.helper
  // (previously `!settings.enabled` fell through, and the fallback also
  // discarded the four resolved UI fields). With two readings of the device's
  // role, the fallback stands for the one that no policy decides; the flag is
  // not read when the other one has Assist off already.
  //
  // A failed read (policy resolution above, or the org flag here) throws and
  // is never cached: it must not turn into a cached enabled:false, which
  // helperAuth would serve as helper_disabled and the heartbeat would deliver
  // as an uninstall. Only Redis errors are soft.
  let fallback: HelperSettings | null = null;
  if (readings.length === 0 || readings.includes(null)) {
    const off = readings.some((reading) => reading?.enabled === false);
    const loadOrg = opts?.loadOrgHelperSettings ?? getOrgHelperSettings;
    fallback = { ...HELPER_DEFAULTS, enabled: !off && (await loadOrg(orgId)).enabled };
  }
  const settings = readings.length === 0
    ? fallback!
    : readings.map((reading) => reading ?? fallback!).reduce((first, other) => (first === other ? first : stricterHelperSettings(first, other)));

  if (!settings.enabled && (opts?.revokeOnDisable ?? !opts?.skipCacheWrite)) {
    // Publishing a disabled config or authorizing a credential applies the policy.
    // Read-only policy probes can run concurrently in a shared request transaction.
    await withDbTransaction(async () => {
      const [locked] = await db.select({ id: devices.id }).from(devices)
        .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId))).for('no key update');
      if (locked) await revokePrincipalTokens(deviceId, { reason: 'assist_disabled' });
    });
    if (!opts?.skipCacheWrite) {
      const disabled = settings;
      runAfterDbContextCommit('cache-disabled-helper-settings', () =>
        writeDeferredDevicePolicyCache('helper', deviceId, cacheOrgId, disabled, HELPER_CACHE_TTL_SECONDS));
    }
  } else if (!opts?.skipCacheWrite) {
    await writeDevicePolicyCache('helper', deviceId, cacheOrgId, settings, HELPER_CACHE_TTL_SECONDS);
  }

  return settings;
}
