import { inArray } from 'drizzle-orm';
import { securityAgentsInlineSettingsSchema } from '@breeze/shared/validators';
import { db } from '../../db';
import {
  configPolicyFeatureLinks,
  softwareCatalog,
  type SoftwarePolicyRulesDefinition,
  type SoftwarePolicyViolation,
} from '../../db/schema';
import {
  evaluatePlatformReadiness,
  loadOrgInstallerReadiness,
  type ReadinessReason,
  type ReadinessResult,
} from './installerReadiness';
import { vendorForCatalogPackage, type VendorKey } from './securityAgentVendors';
import { readDeployableUploadedBinaryCatalogIds, vendorRequiresUploadedBinary } from './managedPolicyOwnerCatalog';

/**
 * Which rules of a GENERATED (security agents) software policy apply to which
 * devices, for one compliance pass (#6960).
 *
 * A rule's vendor is derived from its catalogId: the catalog row's
 * integration_provider (EDR vendors) or builtin_package_key (tenant-variable
 * vendors, whose rows each serve exactly one OS). Its applicability on a
 * device is the installer readiness preflight: platform first (registry
 * support, the row's own OS, then the link's own platform list), then the
 * DEVICE's org (EDR mapping and keys, or the org's tenant variables).
 *
 * Every violation a managed rule can carry is filtered: `missing` (#6960 W02)
 * and the `service_running` bridge's `not_running` / `service_unverified`
 * (#6958 D5 obligation). The compliance pass runs this filter AFTER the bridge
 * (#10126), so a service violation the bridge adds for an inventory-matched
 * rule — one with no `missing` to drop — is filtered like any other. The pass
 * also derives service watches only for rules `isRuleApplicable` accepts, so a
 * not-ready device is never asked to monitor the vendor's service.
 *
 * Fail-closed: a rule whose catalog row is not a known vendor package, or a
 * device the pass did not describe, is not applicable. A managed policy only
 * ever installs through these checks.
 *
 * A rule whose package needs a partner-uploaded installer (SentinelOne's MSI)
 * cannot be INSTALLED while that package has no deployable latest version
 * (#9247): its `missing` violation, and the coverage row of a device without
 * the agent, read `installer_missing` (after the device's platform and org
 * checks). The generator keeps such a rule rather than dropping it, so this
 * check is what stops the install and what makes the cause partner-visible. A
 * device already running the agent is unaffected.
 *
 * Loaded once per pass: two queries (three when a rule needs an uploaded
 * installer) plus one batched readiness read per vendor, whatever the device
 * count. Runs in the compliance worker's system context.
 */

export type NotApplicableEntry = { catalogId: string; vendor: VendorKey | null; reason: ReadinessReason };

export type DeviceVendorReadiness = { catalogId: string; vendor: VendorKey; result: ReadinessResult };

export interface ManagedRuleApplicability {
  /**
   * Readiness of every known-vendor rule for one device, whether or not the
   * device has a violation for it (#6960 W03: persisted as coverage state).
   * Rules whose catalog row is not a vendor package are omitted: there is no
   * vendor to key a status row on.
   *
   * `presence.missingCatalogIds`: the rule catalog ids this pass found the
   * device MISSING (a `missing` violation). Only those can read
   * `installer_missing` (#9247); a device already running the agent keeps
   * reconciling. Absent presence is treated as missing for every rule.
   */
  evaluateDevice(deviceId: string, presence?: { missingCatalogIds: ReadonlySet<string> }): DeviceVendorReadiness[];
  /** Vendors this policy's rules resolve to, in rule order. */
  vendors(): VendorKey[];
  /**
   * Whether the rule pointing at `catalogId` applies to this device: the same
   * readiness `filterViolations` keeps a service violation on (#10126: gates
   * the device's derived service watches). `installer_missing` never applies
   * here: it blocks an install, not watching an agent already present.
   * Fail-closed, as everywhere here.
   */
  isRuleApplicable(deviceId: string, catalogId: string): boolean;
  filterViolations(
    deviceId: string,
    violations: SoftwarePolicyViolation[],
  ): { violations: SoftwarePolicyViolation[]; notApplicable: NotApplicableEntry[] };
}

/** Violation types that belong to a managed rule (and so to its vendor's readiness). */
const MANAGED_RULE_VIOLATION_TYPES: ReadonlySet<SoftwarePolicyViolation['type']> = new Set([
  'missing',
  'not_running',
  'service_unverified',
]);

/** Where the rules of generated policies can be installed, by platform alone: no org mapping and no installer. */
export interface ManagedRulePlatforms {
  vendorByCatalogId: ReadonlyMap<string, VendorKey | null>;
  /** The single OS a built-in (tenant-variable) row installs on; absent for EDR rows, which serve every platform the vendor supports. */
  platformByCatalogId: ReadonlyMap<string, string>;
  /** `missing` or `unparseable`: the per-vendor platform limits are unknown. */
  linkState(linkId: string): 'ok' | 'missing' | 'unparseable';
  /**
   * Registry support, the link's own platform list, then the row's own OS. A
   * catalog row that is no vendor package, and a link that cannot be read,
   * answer `vendor_unavailable`.
   */
  readiness(linkId: string, catalogId: string, osType: string): ReadinessResult;
}

/** Two queries (one without catalog ids), whatever the number of rules, links and devices. */
export async function loadManagedRulePlatforms(
  rules: ReadonlyArray<{ linkId: string; catalogIds: readonly string[] }>,
): Promise<ManagedRulePlatforms> {
  const catalogIds = Array.from(new Set(rules.flatMap((rule) => rule.catalogIds)));
  const linkIds = Array.from(new Set(rules.map((rule) => rule.linkId)));
  const vendorByCatalogId = new Map<string, VendorKey | null>();
  const platformByCatalogId = new Map<string, string>();
  if (catalogIds.length > 0) {
    const rows = await db
      .select({
        id: softwareCatalog.id,
        integrationProvider: softwareCatalog.integrationProvider,
        builtinPackageKey: softwareCatalog.builtinPackageKey,
      })
      .from(softwareCatalog)
      .where(inArray(softwareCatalog.id, catalogIds));
    for (const row of rows) {
      const pkg = vendorForCatalogPackage(row);
      vendorByCatalogId.set(row.id, pkg?.vendor ?? null);
      if (pkg?.platform) platformByCatalogId.set(row.id, pkg.platform);
    }
  }

  // The authored link each policy hangs on: its per-vendor platform list.
  const links = await db
    .select({ id: configPolicyFeatureLinks.id, inlineSettings: configPolicyFeatureLinks.inlineSettings })
    .from(configPolicyFeatureLinks)
    .where(inArray(configPolicyFeatureLinks.id, linkIds));
  const platformsByLink = new Map(links.map((link) => {
    const parsed = securityAgentsInlineSettingsSchema.safeParse(link.inlineSettings);
    return [link.id, parsed.success
      ? new Map<VendorKey, readonly string[] | undefined>(parsed.data.agents.map((agent) => [agent.vendor, agent.platforms] as const))
      : null] as const;
  }));

  return {
    vendorByCatalogId,
    platformByCatalogId,
    linkState(linkId) {
      const platforms = platformsByLink.get(linkId);
      return platforms ? 'ok' : platforms === null ? 'unparseable' : 'missing';
    },
    readiness(linkId, catalogId, osType) {
      const vendor = vendorByCatalogId.get(catalogId) ?? null;
      const platforms = platformsByLink.get(linkId);
      if (!vendor || !platforms) return { ok: false, reason: 'vendor_unavailable' };
      const platform = evaluatePlatformReadiness(vendor, osType, platforms.get(vendor));
      if (!platform.ok) return platform;
      // A per-OS row (Control D Windows vs macOS) only ever targets its own OS.
      const rowPlatform = platformByCatalogId.get(catalogId);
      return rowPlatform !== undefined && rowPlatform !== osType ? { ok: false, reason: 'platform_unsupported' } : { ok: true };
    },
  };
}

export async function loadManagedRuleApplicability(
  policy: { id: string; managedByLinkId: string; rules: SoftwarePolicyRulesDefinition },
  devices: ReadonlyArray<{ deviceId: string; orgId: string; osType: string }>,
): Promise<ManagedRuleApplicability> {
  const catalogIds = Array.from(new Set(
    (policy.rules.software ?? [])
      .map((rule) => rule.catalogId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  ));

  const linkId = policy.managedByLinkId;
  const platforms = await loadManagedRulePlatforms([{ linkId, catalogIds }]);
  const { vendorByCatalogId, platformByCatalogId } = platforms;
  // Without readable link settings the per-vendor platform limits are unknown,
  // so nothing applies (fail closed) rather than "every platform".
  if (platforms.linkState(linkId) !== 'ok') {
    console.error('[securityAgents] Generated policy link missing or unparseable; treating every rule as not applicable', {
      policyId: policy.id,
      managedByLinkId: linkId,
      found: platforms.linkState(linkId) !== 'missing',
    });
  }

  // #9247: a rule whose package needs a partner-uploaded installer applies only
  // while that package's latest version is deployable (the same test the
  // generator's write path refuses on). Partner-level, so it is read once here.
  const needsBinary = Array.from(vendorByCatalogId, ([catalogId, vendor]) => ({ catalogId, vendor }))
    .filter((entry): entry is { catalogId: string; vendor: VendorKey } => entry.vendor !== null && vendorRequiresUploadedBinary(entry.vendor));
  const deployableBinary = await readDeployableUploadedBinaryCatalogIds(db, needsBinary);
  const installerMissing = new Set(needsBinary.filter((entry) => !deployableBinary.has(entry.catalogId)).map((entry) => entry.catalogId));

  const deviceById = new Map(devices.map((device) => [device.deviceId, device] as const));
  const orgIds = Array.from(new Set(devices.map((device) => device.orgId)));
  const vendors = Array.from(new Set(Array.from(vendorByCatalogId.values()).filter((v): v is VendorKey => v !== null)));
  const orgReadinessByVendor = new Map<VendorKey, Map<string, ReadinessResult>>();
  for (const vendor of vendors) {
    orgReadinessByVendor.set(vendor, await loadOrgInstallerReadiness(vendor, orgIds));
  }

  /**
   * `forInstall`: the question is "can it be installed here" (a `missing`
   * violation, or a coverage row of a device without the agent). Only then
   * does a missing uploaded installer count; a device already running the
   * agent is judged on platform and org alone.
   */
  function readiness(deviceId: string, catalogId: string, forInstall: boolean): { vendor: VendorKey | null; result: ReadinessResult } {
    const vendor = vendorByCatalogId.get(catalogId) ?? null;
    if (!vendor || platforms.linkState(linkId) !== 'ok') return { vendor, result: { ok: false, reason: 'vendor_unavailable' } };
    const device = deviceById.get(deviceId);
    if (!device) return { vendor, result: { ok: false, reason: 'org_not_mapped' } };
    const platform = platforms.readiness(linkId, catalogId, device.osType);
    if (!platform.ok) return { vendor, result: platform };
    const org = orgReadinessByVendor.get(vendor)?.get(device.orgId) ?? { ok: false as const, reason: 'org_not_mapped' as const };
    // Last: the device's own platform and org blockers read first (a mapping
    // is needed whatever the installer), and a ready org is still not
    // installable while the partner's package has no deployable installer.
    if (org.ok && forInstall && installerMissing.has(catalogId)) {
      return { vendor, result: { ok: false, reason: 'installer_missing' } };
    }
    return { vendor, result: org };
  }

  // Vendor → its rule catalog ids, in rule order (several for a per-OS vendor).
  const vendorRules: Array<{ vendor: VendorKey; catalogIds: string[] }> = [];
  for (const catalogId of catalogIds) {
    const vendor = vendorByCatalogId.get(catalogId) ?? null;
    if (!vendor) continue;
    const entry = vendorRules.find((rule) => rule.vendor === vendor);
    if (entry) entry.catalogIds.push(catalogId);
    else vendorRules.push({ vendor, catalogIds: [catalogId] });
  }

  /** The vendor's rule for this device: the one for the device's OS, else its first. */
  function deviceCatalogId(deviceId: string, ruleCatalogIds: string[]): string {
    const osType = deviceById.get(deviceId)?.osType;
    return ruleCatalogIds.find((id) => {
      const rowPlatform = platformByCatalogId.get(id);
      return rowPlatform === undefined || rowPlatform === osType;
    }) ?? ruleCatalogIds[0]!;
  }

  return {
    evaluateDevice(deviceId, presence) {
      return vendorRules.map(({ vendor, catalogIds: ruleCatalogIds }) => {
        const catalogId = deviceCatalogId(deviceId, ruleCatalogIds);
        const forInstall = !presence || presence.missingCatalogIds.has(catalogId);
        return { catalogId, vendor, result: readiness(deviceId, catalogId, forInstall).result };
      });
    },
    vendors() {
      return vendorRules.map((rule) => rule.vendor);
    },
    isRuleApplicable(deviceId, catalogId) {
      // Service watches serve an agent that is (or will be) present; a missing
      // uploaded installer does not stop one already running.
      return readiness(deviceId, catalogId, false).result.ok;
    },
    filterViolations(deviceId, violations) {
      const kept: SoftwarePolicyViolation[] = [];
      const notApplicable: NotApplicableEntry[] = [];
      for (const violation of violations) {
        const catalogId = MANAGED_RULE_VIOLATION_TYPES.has(violation.type) ? violation.rule?.catalogId : undefined;
        if (!catalogId) {
          kept.push(violation);
          continue;
        }
        const { vendor, result } = readiness(deviceId, catalogId, violation.type === 'missing');
        if (result.ok) kept.push(violation);
        else notApplicable.push({ catalogId, vendor, reason: result.reason });
      }
      return { violations: kept, notApplicable };
    },
  };
}
