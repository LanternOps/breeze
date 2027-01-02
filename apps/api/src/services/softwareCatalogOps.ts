/**
 * Software catalog operations shared by routes/software.ts,
 * routes/softwareInstallMethods.ts and the AI software tools: catalog-row
 * write authorization, catalog delete/archive, the catalog/version request
 * schemas, the value-building half of the version create/update handlers, and
 * the package-manager import transaction. Moved verbatim from the routes so
 * the REST handlers and the tools run the same code.
 */
import { z } from 'zod';
import { and, desc, eq, ne, sql, or, inArray, isNotNull, isNull, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  softwareCatalog,
  softwareVersions,
  softwareDeployments,
  softwareInventory,
  softwareInstallMethods,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  getBuiltinPackage,
  installArgPlaceholders,
  installArgsCarryPlaceholders,
  isBuiltinProvider,
} from './builtinDeploymentPackages';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { VERSION_UPDATE_INSTALLER_FIELDS, versionUpdateChangesInstaller, versionUpdateChangesSupportedOs } from './softwareInstallerChange';
import { deleteObjects } from './s3Storage';
import { captureMessage } from './sentry';
import {
  detectionRulesSchema,
  successExitCodesSchema,
  SOFTWARE_FILE_TYPES,
  defaultSilentArgsForFileType,
  deriveSoftwareFileTypeFromUrl,
} from '@breeze/shared';
import {
  authorizeCatalogItemRead,
  hasInstallScript,
  installSpecError,
  normalizeSupportedOs,
  resolveScopedOrgId,
  type AuthScopeContext,
  type SoftwareVersionInsert,
  CATALOG_MOVED_OR_REMOVED,
  lockSoftwareCatalogForWrite,
} from './softwareVersionShared';

/**
 * #6958 D1: a Breeze-defined built-in package (builtin_package_key set) is
 * provisioned in system context and, like an integration row, is immutable
 * outside system scope: no catalog edit or delete, no new version.
 */
export function isImmutableBuiltin(row: { builtinPackageKey?: string | null }, auth: { scope: string }): boolean {
  return row.builtinPackageKey != null && auth.scope !== 'system';
}
export const BUILTIN_PACKAGE_IMMUTABLE = 'Built-in packages are managed by Breeze and cannot be changed';

/**
 * The NULL-org (partner-owned) catalog rows that a catalog list or search ORs
 * in next to the caller's own org rows. RLS backs each branch, so none can
 * reach another partner's rows:
 * - integration built-ins (Huntress/S1), for every scope (2026-07-02 policy);
 * - partner scope: every partner-wide row of its own partner (#2135);
 * - org scope: its own partner's keyed built-ins (#10036). Their rows are
 *   visible through software_catalog_partner_wide_select, and their versions
 *   through software_versions_builtin_keyed_select. Un-keyed partner-wide
 *   custom packages stay out of org-scope lists. Their versions are
 *   partner-axis only, so the card would be a dead end.
 */
export function nullOrgCatalogBranches(auth: Pick<AuthContext, 'scope' | 'partnerId'>): SQL[] {
  const branches: SQL[] = [isNotNull(softwareCatalog.integrationProvider)];
  if (auth.scope === 'partner' && auth.partnerId) {
    branches.push(and(isNull(softwareCatalog.orgId), eq(softwareCatalog.partnerId, auth.partnerId))!);
  } else if (auth.scope === 'organization' && auth.partnerId) {
    branches.push(and(isNotNull(softwareCatalog.builtinPackageKey), eq(softwareCatalog.partnerId, auth.partnerId))!);
  }
  return branches;
}

export type ResolveCatalogListScopeResult =
  | { orgCondition?: SQL }
  | { empty: true }
  | { error: string; status: 400 | 403 };

export function resolveCatalogListScope(
  auth: AuthScopeContext,
  requestedOrgId?: string,
): ResolveCatalogListScopeResult {
  const scopedOrg = resolveScopedOrgId(auth, requestedOrgId);
  if ('orgId' in scopedOrg) {
    return { orgCondition: eq(softwareCatalog.orgId, scopedOrg.orgId) };
  }

  if (requestedOrgId || scopedOrg.status !== 400) return scopedOrg;

  if (auth.scope === 'partner') {
    const accessibleOrgIds = auth.accessibleOrgIds ?? [];
    if (accessibleOrgIds.length === 0) return { empty: true };
    return { orgCondition: inArray(softwareCatalog.orgId, accessibleOrgIds) };
  }

  if (auth.scope === 'system') {
    return {};
  }

  return scopedOrg;
}

/**
 * Authorize a write against a catalog row fetched by id (dual-axis, #2135).
 * Org-owned rows: the same resolved-org narrowing as the reads
 * (authorizeCatalogItemRead) — a partner caller acting as org A must not
 * mutate sibling org B's package, with the canAccessOrg fallback only in the
 * org-less All-organizations view. Partner-wide rows (org_id NULL): system
 * scope, or a full-partner admin of the owning partner.
 * Returns null when allowed, else the error response to send. 404 (not 403)
 * for foreign rows, matching the read routes' don't-reveal-existence behavior.
 */
export function authorizeCatalogItemWrite(
  auth: AuthContext,
  item: { orgId: string | null; partnerId: string | null },
  requestedOrgId: string | undefined,
): { error: string; status: 403 | 404 } | null {
  if (item.orgId !== null) {
    return authorizeCatalogItemRead(auth, item.orgId, requestedOrgId);
  }
  if (auth.scope === 'system') return null;
  if (auth.scope !== 'partner' || !auth.partnerId || item.partnerId !== auth.partnerId) {
    return { error: 'Catalog item not found', status: 404 };
  }
  return canManagePartnerWidePolicies(auth)
    ? null
    : {
        error: 'Modifying a partner-wide package requires full partner org access (orgAccess must be "all")',
        status: 403,
      };
}

/**
 * The built-in integration package definition a version's install args are
 * judged against, or null. Only when the catalog row is a built-in integration
 * package (Huntress, SentinelOne, …) AND the version's file type is the
 * package's own: an `.exe` uploaded to the SentinelOne (MSI) package is not
 * that package's installer, so its args follow the ordinary rules.
 */
function builtinPackageForFileType(
  item: { integrationProvider: string | null },
  fileType: string | null | undefined,
) {
  if (!isBuiltinProvider(item.integrationProvider)) return null;
  const normalized = typeof fileType === 'string' ? fileType.trim().toLowerCase() : '';
  const pkg = getBuiltinPackage(item.integrationProvider);
  return normalized !== '' && normalized === pkg.fileType.toLowerCase() ? pkg : null;
}

/**
 * Silent-args defaults for a new version of `item` (#9246). A built-in
 * integration package's own installer type gets the package's argument
 * template (SentinelOne MSI → `SITE_TOKEN={s1_site_token} /q /NORESTART`), so
 * blank args never fall through to the generic `msiexec` line that dispatch
 * refuses for lack of the per-org placeholder. Uninstall args keep the
 * file-type default. Everything else gets defaultSilentArgsForFileType.
 * Used by all three version-create paths (JSON, legacy multipart, chunked
 * complete).
 */
export function defaultSilentArgsForCatalogItem(
  item: { integrationProvider: string | null },
  fileType: string | null | undefined,
): { install: string | null; uninstall: string | null } | null {
  const generic = defaultSilentArgsForFileType(fileType);
  const pkg = builtinPackageForFileType(item, fileType);
  if (!pkg) return generic;
  return { install: pkg.silentInstallArgsTemplate, uninstall: generic?.uninstall ?? null };
}

/**
 * Write-time refusal (#9246, plan OD2) of install args that drop a built-in
 * integration package's per-org placeholder(s). Dispatch already refuses
 * SentinelOne args without `{s1_site_token}` and the security-agents readiness
 * check reports such a version not deployable; this surfaces it when the
 * version is written instead. Non-null only for the package's own file type
 * on a template that substitutes something. `{{name}}` (the tenant-variable
 * form) does not count — see installArgsCarryPlaceholders.
 */
export function integrationInstallArgsError(
  item: { integrationProvider: string | null },
  fileType: string | null | undefined,
  silentInstallArgs: string | null | undefined,
): { error: string; issues: ['install_args_missing_placeholders'] } | null {
  const pkg = builtinPackageForFileType(item, fileType);
  if (!pkg) return null;
  const placeholders = installArgPlaceholders(pkg.provider);
  if (placeholders.length === 0) return null;
  if (installArgsCarryPlaceholders(pkg.provider, silentInstallArgs)) return null;
  return {
    error: `Install arguments for ${pkg.name} must include ${placeholders.join(' and ')}`,
    issues: ['install_args_missing_placeholders'],
  };
}

export type CatalogDeleteIdentity = {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  integrationProvider: string | null;
};

export type CatalogDeleteResult =
  | { kind: 'deleted' }
  | { kind: 'not_found' }
  | { kind: 'archived'; deploymentCount: number; inventoryCount: number };

/**
 * Forward-looking catalog reads exclude archived (soft-deleted, #4980)
 * packages. Deployment-history joins and the dispatch of already-created
 * deployments deliberately do not use this.
 */
export const activeCatalog = isNull(softwareCatalog.deletedAt);

/**
 * Delete one catalog and its uploaded objects under a complete deployment
 * view. A catalog still referenced by deployment history (or legacy inventory
 * rows) cannot be hard-deleted — those FKs are NO ACTION and no route removes
 * deployment history — so it is archived instead (#4980): deleted_at is
 * stamped and its versions, methods and uploaded objects are kept for the
 * history that points at them. The request transaction is intentionally left before entering system
 * scope: partner-wide packages may be referenced by suspended organizations,
 * which request RLS correctly hides even from an `orgAccess=all` user.
 *
 * Authorization remains outside this helper. The authorization-relevant row
 * identity is re-read under the lock and must exactly match the row the caller
 * was authorized against, so the system context cannot widen the request.
 */
export async function deleteCatalogAndUploadedObjects(
  expected: CatalogDeleteIdentity,
): Promise<CatalogDeleteResult> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [lockedCatalog] = await db.select({
      id: softwareCatalog.id,
      orgId: softwareCatalog.orgId,
      partnerId: softwareCatalog.partnerId,
      integrationProvider: softwareCatalog.integrationProvider,
    })
      .from(softwareCatalog)
      .where(and(eq(softwareCatalog.id, expected.id), activeCatalog))
      .for('update');
    if (
      !lockedCatalog
      || lockedCatalog.orgId !== expected.orgId
      || lockedCatalog.partnerId !== expected.partnerId
      || lockedCatalog.integrationProvider !== expected.integrationProvider
    ) {
      return { kind: 'not_found' };
    }

    // Canonical lock order is catalog -> versions -> install methods. Both
    // deployment target FKs take KEY SHARE on their selected child, so locking
    // every child makes the complete reference inventory stable until commit.
    const storedVersions = await db.select({ s3Key: softwareVersions.s3Key })
      .from(softwareVersions)
      .where(eq(softwareVersions.catalogId, expected.id))
      .orderBy(softwareVersions.id)
      .for('update');
    await db.select({ id: softwareInstallMethods.id })
      .from(softwareInstallMethods)
      .where(eq(softwareInstallMethods.catalogId, expected.id))
      .orderBy(softwareInstallMethods.id)
      .for('update');
    const [deploymentRef] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(softwareDeployments)
      .where(or(
        inArray(
          softwareDeployments.softwareVersionId,
          db.select({ id: softwareVersions.id }).from(softwareVersions)
            .where(eq(softwareVersions.catalogId, expected.id)),
        ),
        inArray(
          softwareDeployments.installMethodId,
          db.select({ id: softwareInstallMethods.id }).from(softwareInstallMethods)
            .where(eq(softwareInstallMethods.catalogId, expected.id)),
        ),
      ));
    const deploymentCount = deploymentRef?.count ?? 0;
    const [inventoryRef] = await db.select({ count: sql<number>`count(*)::int` })
      .from(softwareInventory)
      .where(eq(softwareInventory.catalogId, expected.id));
    const inventoryCount = inventoryRef?.count ?? 0;
    if (deploymentCount > 0 || inventoryCount > 0) {
      await db.update(softwareCatalog)
        .set({ deletedAt: new Date() })
        .where(eq(softwareCatalog.id, expected.id));
      return { kind: 'archived', deploymentCount, inventoryCount };
    }

    const objectKeys = storedVersions.map((version) => version.s3Key)
      .filter((key): key is string => Boolean(key));
    await deleteObjects(objectKeys);
    await db.delete(softwareVersions).where(eq(softwareVersions.catalogId, expected.id));
    await db.delete(softwareCatalog).where(eq(softwareCatalog.id, expected.id));
    return { kind: 'deleted' };
  }, 'software.catalog.delete'));
}

export type VersionDeleteResult =
  | { kind: 'deleted'; version: string }
  | { kind: 'not_found' }
  | { kind: 'latest' }
  | { kind: 'referenced'; deploymentCount: number };

/**
 * Delete one version and its uploaded installer (#13702). Refused for the
 * latest version, and for one that a deployment of any organization points at:
 * the history keeps its target. System scope and the re-read of the package
 * identity have the reasons given at deleteCatalogAndUploadedObjects.
 */
export async function deleteCatalogVersionAndUploadedObject(
  expected: CatalogDeleteIdentity,
  versionId: string,
): Promise<VersionDeleteResult> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // Same lock order as the package delete, and the lock that promote takes.
    const [lockedCatalog] = await db.select({
      orgId: softwareCatalog.orgId,
      partnerId: softwareCatalog.partnerId,
      integrationProvider: softwareCatalog.integrationProvider,
    })
      .from(softwareCatalog)
      .where(and(eq(softwareCatalog.id, expected.id), activeCatalog))
      .for('update');
    if (
      !lockedCatalog
      || lockedCatalog.orgId !== expected.orgId
      || lockedCatalog.partnerId !== expected.partnerId
      || lockedCatalog.integrationProvider !== expected.integrationProvider
    ) {
      return { kind: 'not_found' };
    }

    // A new deployment takes KEY SHARE on this row, so the count below holds
    // until commit.
    const [version] = await db.select({
      version: softwareVersions.version,
      isLatest: softwareVersions.isLatest,
      s3Key: softwareVersions.s3Key,
    })
      .from(softwareVersions)
      .where(and(eq(softwareVersions.id, versionId), eq(softwareVersions.catalogId, expected.id)))
      .for('update');
    if (!version) return { kind: 'not_found' };
    if (version.isLatest) return { kind: 'latest' };

    const [deploymentRef] = await db.select({ count: sql<number>`count(*)::int` })
      .from(softwareDeployments)
      .where(eq(softwareDeployments.softwareVersionId, versionId));
    const deploymentCount = deploymentRef?.count ?? 0;
    if (deploymentCount > 0) return { kind: 'referenced', deploymentCount };

    // The row first: when the storage refuses, the transaction brings it back.
    await db.delete(softwareVersions).where(eq(softwareVersions.id, versionId));
    if (version.s3Key) await deleteObjects([version.s3Key]);
    return { kind: 'deleted', version: version.version };
  }, 'software.catalog.version.delete'));
}

/** How many deployments a refused version delete names. */
const NAMED_DEPLOYMENTS = 5;

/**
 * The newest deployments of a version that the caller may see. Runs in the
 * request's own context, so RLS leaves out other organizations; the caller of
 * this has already refused users with a site ceiling.
 */
export async function deploymentNamesOfVersion(versionId: string): Promise<string[]> {
  const rows = await db.select({ name: softwareDeployments.name })
    .from(softwareDeployments)
    .where(eq(softwareDeployments.softwareVersionId, versionId))
    .orderBy(desc(softwareDeployments.createdAt), desc(softwareDeployments.id))
    .limit(NAMED_DEPLOYMENTS);
  return rows.map((row) => row.name);
}

export const platformSchema = z.enum(['windows', 'macos', 'linux']);

export const createCatalogSchema = z.object({
  name: z.string().min(1).max(200),
  vendor: z.string().max(200).optional(),
  category: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  iconUrl: z.string().url().optional(),
  websiteUrl: z.string().url().optional(),
  isManaged: z.boolean().optional(),
  orgId: z.string().guid().optional(),
  // Ownership axis (#2135 Partner-Wide First): 'partner' creates a package
  // shared by every org under the caller's partner (org_id NULL). Create-only —
  // ownership never changes after creation.
  ownerScope: z.enum(['organization', 'partner']).optional()
});

export const updateCatalogSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  vendor: z.string().max(200).optional(),
  category: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  iconUrl: z.string().url().optional(),
  websiteUrl: z.string().url().optional(),
  isManaged: z.boolean().optional()
});

export const createVersionSchema = z.object({
  version: z.string().min(1).max(100),
  releaseDate: z.string().datetime().optional(),
  releaseNotes: z.string().max(5000).optional(),
  downloadUrl: z.string().url().optional(),
  // Explicit installer type, overriding what the URL's extension implies. The
  // agent switches on this to pick msiexec vs. direct exec, so a URL-created
  // version that omits it (and whose URL carries no usable extension) still
  // reaches the device as the historical 'exe' default.
  fileType: z.enum(SOFTWARE_FILE_TYPES).optional(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  fileSize: z.number().min(0).optional(),
  supportedOs: z.array(platformSchema).optional(),
  architecture: z.string().max(20).optional(),
  silentInstallArgs: z.string().max(2000).optional(),
  silentUninstallArgs: z.string().max(2000).optional(),
  preInstallScript: z.string().optional(),
  postInstallScript: z.string().optional(),
  detectionRules: detectionRulesSchema.optional(),
  // #7038: vendor-documented success exit codes, additive to the defaults.
  successExitCodes: successExitCodesSchema.optional()
});

// PATCH body: only provided keys change; explicit null clears a nullable
// field (notes, URL, OS, args, detection rules — version/releaseDate/
// architecture reject null). The binary-describing fields (checksum, fileSize,
// s3Key) and scripts are not editable — replacing the installer means adding
// a new version.
export const updateVersionSchema = z.object({
  version: z.string().min(1).max(100).optional(),
  releaseDate: z.string().datetime().optional(),
  releaseNotes: z.string().max(5000).nullable().optional(),
  downloadUrl: z.string().url().nullable().optional(),
  supportedOs: z.array(platformSchema).nullable().optional(),
  architecture: z.string().max(20).optional(),
  silentInstallArgs: z.string().max(2000).nullable().optional(),
  silentUninstallArgs: z.string().max(2000).nullable().optional(),
  detectionRules: detectionRulesSchema.nullable().optional(),
  // null or [] clears the declared codes back to the built-in defaults.
  successExitCodes: successExitCodesSchema.nullable().optional()
});
export type CreateSoftwareVersionPayload = z.infer<typeof createVersionSchema>;
export type UpdateSoftwareVersionPayload = z.infer<typeof updateVersionSchema>;
type SoftwareCatalogRow = typeof softwareCatalog.$inferSelect;
type SoftwareVersionRow = typeof softwareVersions.$inferSelect;

/**
 * A refusal the version builders hand back verbatim: `body` is exactly what
 * the route sends with `status`.
 */
export type SoftwareVersionWriteRefusal = {
  ok: false;
  status: 400 | 403 | 404 | 409;
  body: Record<string, unknown>;
};

/** 409 refusal when the catalog already has this (version, architecture); NULL architecture matches NULL. */
export async function duplicateVersionRefusal(
  catalogId: string,
  version: string,
  architecture: string | null | undefined,
  excludeId?: string,
): Promise<SoftwareVersionWriteRefusal | null> {
  const arch = architecture?.trim() || null;
  const [dup] = await db.select({ id: softwareVersions.id }).from(softwareVersions)
    .where(and(
      eq(softwareVersions.catalogId, catalogId),
      eq(softwareVersions.version, version),
      arch ? eq(softwareVersions.architecture, arch) : or(isNull(softwareVersions.architecture), eq(softwareVersions.architecture, '')),
      excludeId ? ne(softwareVersions.id, excludeId) : undefined,
    )).limit(1);
  if (!dup) return null;
  return { ok: false, status: 409, body: { error: `Version ${version}${arch ? ` (${arch})` : ''} already exists for this package` } };
}

/**
 * `duplicateVersionRefusal` for the transaction that writes the version (#13408):
 * the writers of one package take turns, so the second one sees the row of the
 * first, and two new versions do not both become the latest one. The lock lasts
 * until that transaction ends, so an upload asks this only after its bytes are
 * stored.
 *
 * Not a unique index: packages may already hold such pairs, which deployments
 * point at, and an index cannot be built over them.
 */
export async function claimVersionOrRefuse(
  catalogId: string,
  version: string,
  architecture: string | null | undefined,
  excludeId?: string,
): Promise<SoftwareVersionWriteRefusal | null> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`software-versions:${catalogId}`}, 0))`);
  return duplicateVersionRefusal(catalogId, version, architecture, excludeId);
}

/**
 * Why a version write asks for devices:execute: a non-blank install script
 * (#6958), or a change to what runs (a new installer, a download URL or
 * silent-args edit, a promote; services/softwareInstallerChange.ts).
 */
export type DevicesExecuteReason = 'install_script' | 'installer_change';

/**
 * Site ceiling for a version write that changes what runs: such a write
 * reaches every device the package installs on, across all sites, so a
 * site-restricted caller may not make it. null = allowed.
 */
export function installerChangeSiteDenial(auth: AuthContext): SoftwareVersionWriteRefusal | null {
  if (canMutateOrgWideGovernance(auth)) return null;
  return { ok: false, status: 403, body: { error: SITE_CEILING_WRITE_DENIED_MESSAGE } };
}

/**
 * Everything POST /catalog/:id/versions does between loading the catalog row
 * and inserting the version: dual-axis write authorization (#2135), the
 * built-in immutability rule (#6958), supportedOs normalization, the
 * devices.execute gate for install scripts, fileType inference, silent-arg
 * defaults and the install-spec check. Returns the exact values the route
 * hands to insertLatestSoftwareVersion.
 *
 * `denyUnlessDevicesExecute` runs when the payload carries a non-blank
 * script, and when it carries an installer field (a new version becomes the
 * latest one, which armed auto-install picks up); a non-null result is passed
 * back untouched as `{ ok: false, denied }` (the route returns the permission
 * middleware's own response). An installer write is also refused for a
 * site-restricted caller.
 */
export async function prepareSoftwareVersionCreate<D>(params: {
  auth: AuthContext;
  catalogItem: SoftwareCatalogRow;
  requestedOrgId: string | undefined;
  payload: CreateSoftwareVersionPayload;
  denyUnlessDevicesExecute: (reason: DevicesExecuteReason) => Promise<D | null>;
}): Promise<
  | { ok: true; values: SoftwareVersionInsert; fileType: string | null }
  | SoftwareVersionWriteRefusal
  | { ok: false; denied: D }
> {
  const { auth, catalogItem, requestedOrgId, payload, denyUnlessDevicesExecute } = params;

  const denied = authorizeCatalogItemWrite(auth, catalogItem, requestedOrgId);
  if (denied) return { ok: false, status: denied.status, body: { error: denied.error } };
  if (isImmutableBuiltin(catalogItem, auth)) {
    return { ok: false, status: 403, body: { error: BUILTIN_PACKAGE_IMMUTABLE } };
  }

  // Before the version turn-taking lock below: every writer takes them in this order.
  if (!await lockSoftwareCatalogForWrite(catalogItem)) {
    return { ok: false, status: 409, body: { error: CATALOG_MOVED_OR_REMOVED } };
  }
  const duplicate = await claimVersionOrRefuse(catalogItem.id, payload.version, payload.architecture);
  if (duplicate) return duplicate;

  // #6958: de-duplicate supportedOs BEFORE the single-OS rule runs.
  const normalizedOs = normalizeSupportedOs(payload.supportedOs);
  if (!normalizedOs.ok) return { ok: false, status: 400, body: { error: normalizedOs.error } };
  const supportedOs = normalizedOs.value ?? null;
  // A non-blank script runs as SYSTEM/root on every target: devices.execute.
  const scriptsEnabled = hasInstallScript(payload);
  if (scriptsEnabled) {
    const executeDenied = await denyUnlessDevicesExecute('install_script');
    if (executeDenied) return { ok: false, denied: executeDenied };
  }
  // Every new version becomes the package's latest (insertLatestSoftwareVersion),
  // which armed auto-install and `latest` deployments then run, so a create
  // changes what runs even when it carries no installer field.
  const siteDenied = installerChangeSiteDenial(auth);
  if (siteDenied) return siteDenied;
  const executeDenied = await denyUnlessDevicesExecute('installer_change');
  if (executeDenied) return { ok: false, denied: executeDenied };

  // A URL-created version never recorded a fileType, so the dispatcher fell
  // back to 'exe' and the agent exec'd the downloaded file directly — which
  // fails at CreateProcess for an MSI (ERROR_BAD_EXE_FORMAT) and misroutes the
  // operator's msiexec command into the MSI's own argv. Prefer an explicit
  // fileType, otherwise infer from the URL; null keeps prior behavior.
  const fileType = payload.fileType ?? deriveSoftwareFileTypeFromUrl(payload.downloadUrl);
  const silentDefaults = defaultSilentArgsForCatalogItem(catalogItem, fileType);
  const silentInstallArgs = payload.silentInstallArgs || silentDefaults?.install || null;

  const placeholderError = integrationInstallArgsError(catalogItem, fileType, silentInstallArgs);
  if (placeholderError) return { ok: false, status: 400, body: placeholderError };

  const specError = installSpecError({
    fileType,
    supportedOs,
    silentInstallArgs,
    preInstallScript: payload.preInstallScript,
    postInstallScript: payload.postInstallScript,
  });
  if (specError) return { ok: false, status: 400, body: specError };

  // Storing NULL means committing to a row we will later GUESS about at
  // dispatch. The web forms warn about it, but an API/MCP/script client gets
  // no such prompt, so record it server-side — otherwise nobody can even
  // count how often this happens in production. Not a 400: an extensionless
  // URL serving a real EXE is legitimate, and rejecting would break existing
  // scripted clients.
  if (payload.downloadUrl && fileType === null) {
    captureMessage('software version created with undetermined installer type', {
      eventCode: 'software_version_installer_type_unknown',
    });
  }

  return {
    ok: true,
    fileType,
    values: {
      version: payload.version,
      releaseDate: payload.releaseDate ? new Date(payload.releaseDate) : new Date(),
      releaseNotes: payload.releaseNotes ?? null,
      downloadUrl: payload.downloadUrl ?? null,
      fileType,
      checksum: payload.checksum ?? null,
      fileSize: payload.fileSize ?? null,
      supportedOs,
      architecture: payload.architecture?.trim() || null,
      silentInstallArgs,
      silentUninstallArgs: payload.silentUninstallArgs || silentDefaults?.uninstall || null,
      preInstallScript: payload.preInstallScript ?? null,
      postInstallScript: payload.postInstallScript ?? null,
      installScriptsEnabled: scriptsEnabled,
      detectionRules: payload.detectionRules ?? null,
      successExitCodes: payload.successExitCodes ?? [],
    },
  };
}

/**
 * Everything PATCH /catalog/:id/versions/:versionId does between loading the
 * catalog row and the UPDATE: dual-axis write authorization, the built-in
 * immutability rule, loading the version (404), the script-bound OS rules, the
 * devices.execute gate for a script-enabled version, the silent-args spec
 * check, the devices.execute gate and site ceiling for a download URL or
 * silent-args change, building the partial update and its two refusals. Returns the exact
 * `updates` record the route writes, plus the loaded version row.
 */
export async function prepareSoftwareVersionUpdate<D>(params: {
  auth: AuthContext;
  catalogItem: SoftwareCatalogRow;
  requestedOrgId: string | undefined;
  versionId: string;
  payload: UpdateSoftwareVersionPayload;
  denyUnlessDevicesExecute: (reason: DevicesExecuteReason) => Promise<D | null>;
}): Promise<
  | { ok: true; updates: Record<string, unknown>; existingVersion: SoftwareVersionRow }
  | SoftwareVersionWriteRefusal
  | { ok: false; denied: D }
> {
  const { auth, catalogItem, requestedOrgId, versionId, payload, denyUnlessDevicesExecute } = params;
  const id = catalogItem.id;

  const denied = authorizeCatalogItemWrite(auth, catalogItem, requestedOrgId);
  if (denied) return { ok: false, status: denied.status, body: { error: denied.error } };
  // #6958: a built-in package's versions are Breeze-pinned (URL, checksum,
  // scripts); neither editing nor re-promoting one is the caller's call.
  if (isImmutableBuiltin(catalogItem, auth)) {
    return { ok: false, status: 403, body: { error: BUILTIN_PACKAGE_IMMUTABLE } };
  }

  if (!await lockSoftwareCatalogForWrite(catalogItem)) {
    return { ok: false, status: 409, body: { error: CATALOG_MOVED_OR_REMOVED } };
  }

  const [existingVersion] = await db.select().from(softwareVersions)
    .where(and(
      eq(softwareVersions.id, versionId),
      eq(softwareVersions.catalogId, id),
    ));
  if (!existingVersion) return { ok: false, status: 404, body: { error: 'Version not found' } };

  if (payload.version !== undefined || payload.architecture !== undefined) {
    const duplicate = await claimVersionOrRefuse(
      id,
      payload.version ?? existingVersion.version,
      payload.architecture ?? existingVersion.architecture,
      versionId,
    );
    if (duplicate) return duplicate;
  }

  // #6958: scripts stay immutable here (the schema has no script keys). A
  // script-enabled version is bound to its one OS, which picks the script's
  // interpreter, so its supportedOs may be re-sent but not changed.
  let supportedOs: string[] | null | undefined = payload.supportedOs;
  if (supportedOs !== undefined) {
    const normalizedOs = normalizeSupportedOs(supportedOs);
    if (!normalizedOs.ok) return { ok: false, status: 400, body: { error: normalizedOs.error } };
    supportedOs = normalizedOs.value ?? null;
    if (existingVersion.installScriptsEnabled && hasInstallScript(existingVersion)) {
      if (!Array.isArray(supportedOs) || supportedOs.length !== 1) {
        return { ok: false, status: 400, body: { error: 'Invalid install spec: scripts_require_single_os', issues: ['scripts_require_single_os'] } };
      }
      const current = Array.isArray(existingVersion.supportedOs) ? existingVersion.supportedOs : [];
      if (current.length !== 1 || String(current[0]).toLowerCase() !== supportedOs[0]!.toLowerCase()) {
        return {
          ok: false,
          status: 400,
          body: {
            error: 'Install scripts are bound to this version\'s OS; create a new version to target another OS',
            issues: ['scripts_os_immutable'],
          },
        };
      }
    }
  }
  // A script-enabled version's download and args are what its SYSTEM/root
  // script operates on, so editing one needs devices.execute too.
  if (existingVersion.installScriptsEnabled && hasInstallScript(existingVersion)) {
    const executeDenied = await denyUnlessDevicesExecute('install_script');
    if (executeDenied) return { ok: false, denied: executeDenied };
  }
  // A download URL, silent-args or supported-OS edit changes what
  // auto-install and deployments run on this version, or where: refused for
  // a site-restricted caller, and devices.execute for everyone else.
  if (versionUpdateChangesInstaller(payload, existingVersion)) {
    const siteDenied = installerChangeSiteDenial(auth);
    if (siteDenied) return siteDenied;
    const executeDenied = await denyUnlessDevicesExecute('installer_change');
    if (executeDenied) return { ok: false, denied: executeDenied };
  }
  // NEW silent-install args on a type whose installer ignores them are
  // rejected rather than silently dropped (same rule as create). Re-sending
  // the value a legacy version already stores is not a new write.
  if (
    typeof payload.silentInstallArgs === 'string' &&
    payload.silentInstallArgs.trim() !== '' &&
    payload.silentInstallArgs !== existingVersion.silentInstallArgs
  ) {
    const specError = installSpecError({
      fileType: existingVersion.fileType,
      supportedOs: null,
      silentInstallArgs: payload.silentInstallArgs,
      preInstallScript: null,
      postInstallScript: null,
    });
    if (specError) return { ok: false, status: 400, body: specError };
  }
  // #9246: on a built-in integration package's own installer, any args write
  // (including clearing them) must keep the per-org placeholder(s). A PATCH
  // that leaves silentInstallArgs alone is not judged.
  if (payload.silentInstallArgs !== undefined) {
    const placeholderError = integrationInstallArgsError(
      catalogItem, existingVersion.fileType, payload.silentInstallArgs,
    );
    if (placeholderError) return { ok: false, status: 400, body: placeholderError };
  }

  // An installer field re-sent with its stored value (a form that posts every
  // field) is not written: the devices.execute gate above judged it as no
  // change, so writing it back could undo a concurrent installer change.
  const installerFieldChanged = (field: (typeof VERSION_UPDATE_INSTALLER_FIELDS)[number]): boolean =>
    payload[field] !== undefined && (payload[field] ?? null) !== (existingVersion[field] ?? null);

  const updates: Record<string, unknown> = {};
  if (payload.version !== undefined) updates.version = payload.version;
  if (payload.releaseDate !== undefined) updates.releaseDate = new Date(payload.releaseDate);
  if (payload.releaseNotes !== undefined) updates.releaseNotes = payload.releaseNotes;
  if (installerFieldChanged('downloadUrl')) updates.downloadUrl = payload.downloadUrl;
  // Re-sent unchanged, the list is not written (see installerFieldChanged).
  if (supportedOs !== undefined && versionUpdateChangesSupportedOs({ supportedOs }, existingVersion)) {
    updates.supportedOs = supportedOs;
  }
  if (payload.architecture !== undefined) updates.architecture = payload.architecture.trim() || null;
  if (installerFieldChanged('silentInstallArgs')) updates.silentInstallArgs = payload.silentInstallArgs;
  if (installerFieldChanged('silentUninstallArgs')) updates.silentUninstallArgs = payload.silentUninstallArgs;
  if (payload.detectionRules !== undefined) updates.detectionRules = payload.detectionRules;
  if (payload.successExitCodes !== undefined) updates.successExitCodes = payload.successExitCodes ?? [];
  // A URL-sourced version must not end up with neither URL nor uploaded file.
  if (payload.downloadUrl === null && !existingVersion.s3Key) {
    return { ok: false, status: 400, body: { error: 'This version has no uploaded file — it needs a download URL' } };
  }
  if (Object.keys(updates).length === 0) {
    // Only installer fields re-sent with their stored values: nothing to
    // write, and nothing wrong with the request.
    if (VERSION_UPDATE_INSTALLER_FIELDS.some((field) => payload[field] !== undefined) || payload.supportedOs !== undefined) {
      return { ok: true, updates, existingVersion };
    }
    return { ok: false, status: 400, body: { error: 'No fields to update' } };
  }

  return { ok: true, updates, existingVersion };
}

/** The validated body of POST /catalog/import-package (routes/softwareInstallMethods.ts). */
export type ImportCatalogPackagePayload = {
  name: string;
  vendor?: string;
  category?: string;
  description?: string;
  homepageUrl?: string;
  iconUrl?: string;
  methods: Array<{
    platform: 'windows' | 'macos';
    kind: 'winget' | 'homebrew_cask' | 'homebrew_formula';
    packageId: string;
  }>;
};

/** Exactly one axis is set (CHECK software_catalog_one_owner_chk). */
export type CatalogPackageOwner =
  | { orgId: string; partnerId: null }
  | { orgId: null; partnerId: string };

/**
 * One-shot import: creates a catalog row and its install methods in ONE
 * transaction, so a catalog row is never left with zero install methods (or
 * vice versa) if the request is interrupted partway through. `owner` must
 * already be resolved and access-checked by the caller: the owning org, or for
 * a partner-wide package the caller's own partner behind
 * `canManagePartnerWidePolicies`.
 */
export async function importCatalogPackage(params: {
  owner: CatalogPackageOwner;
  payload: ImportCatalogPackagePayload;
}) {
  const { owner, payload } = params;
  const { catalogItem, methods } = await db.transaction(async (tx) => {
    const [catalogItem] = await tx.insert(softwareCatalog).values({
      orgId: owner.orgId,
      partnerId: owner.partnerId,
      name: payload.name,
      vendor: payload.vendor,
      category: payload.category ?? 'application',
      description: payload.description,
      iconUrl: payload.iconUrl,
      websiteUrl: payload.homepageUrl,
    }).returning();

    const methods = await tx.insert(softwareInstallMethods).values(
      payload.methods.map((m) => ({
        catalogId: catalogItem!.id,
        platform: m.platform,
        kind: m.kind,
        packageId: m.packageId,
        enabled: true,
      }))
    ).returning();

    return { catalogItem: catalogItem!, methods };
  });

  return {
    catalogId: catalogItem.id,
    methodIds: methods.map((m) => m.id),
    catalogItem,
    methods,
  };
}
