/**
 * #15461: the facts for the approval text of a software deployment into the
 * maintenance window of each device (deploymentWindowImpact.ts): the package,
 * and how many of the devices have a window, counted when the approval is made.
 *
 * Read in the context of the person who asked, with their organization, sites
 * and exact devices, through the service of the preview. Never fatal: what
 * cannot be read is null, and the text says so. Each read has its own
 * transaction, so a failure cannot end an ambient one.
 */
import { and, eq, isNull, or } from 'drizzle-orm';
import type { PolicyWindowPreview } from '@breeze/shared';
import { db, runOutsideDbContext, withDbAccessContext } from '../../db';
import { softwareCatalog, softwareVersions } from '../../db/schema/software';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { softwareToolSchemas } from '../aiToolSchemasSoftware';
import type { UserPermissions } from '../permissions';
import { captureException } from '../sentry';
import { isWindowDeploymentCreate, type DeploymentWindowFacts } from './deploymentWindowImpact';

async function orNull<T>(what: string, auth: AuthContext, read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await runOutsideDbContext(() => withDbAccessContext(dbAccessContextFromAuth(auth), read));
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error(`[actionIntents] Failed to read ${what} for an approval:`, err);
    return null;
  }
}

export async function resolveDeploymentWindowFacts(
  toolName: string,
  input: Record<string, unknown>,
  orgId: string | null,
  auth: AuthContext,
): Promise<DeploymentWindowFacts | null> {
  if (!isWindowDeploymentCreate(toolName, input)) return null;
  const call = softwareToolSchemas.manage_software_deployments.safeParse(input);
  if (!call.success || !orgId || typeof auth.canAccessOrg !== 'function' || !auth.canAccessOrg(orgId)) return null;
  const { softwareVersionId, catalogId } = call.data;
  const deviceIds = [...new Set((call.data.deviceIds ?? []).map((id) => id.toLowerCase()))];

  // A package of this organization or a partner-wide one, as for the create.
  const ofOrg = and(isNull(softwareCatalog.deletedAt), or(isNull(softwareCatalog.orgId), eq(softwareCatalog.orgId, orgId)));
  const found = await orNull('the package', auth, async () => {
    if (softwareVersionId) {
      const [row] = await db.select({ name: softwareCatalog.name, version: softwareVersions.version })
        .from(softwareVersions).innerJoin(softwareCatalog, eq(softwareVersions.catalogId, softwareCatalog.id))
        .where(and(eq(softwareVersions.id, softwareVersionId), ofOrg)).limit(1);
      return row ?? null;
    }
    if (!catalogId) return null;
    const [row] = await db.select({ name: softwareCatalog.name }).from(softwareCatalog).where(and(eq(softwareCatalog.id, catalogId), ofOrg)).limit(1);
    return row ? { name: row.name, version: null } : null;
  });

  const outside = deviceIds.length === 0 || (auth.allowedDeviceIds !== undefined && deviceIds.some((id) => !auth.allowedDeviceIds!.includes(id)));
  const counts = outside ? null : await orNull('the maintenance windows', auth, async () => {
    // Loaded on demand: it reaches the software deployment services.
    const { previewPolicyWindows } = await import('../policyWindowPreview');
    const answer = await previewPolicyWindows({
      auth,
      permissions: auth.allowedSiteIds === undefined ? undefined : ({ allowedSiteIds: [...auth.allowedSiteIds] } as UserPermissions),
      orgId,
      target: { targetType: 'devices', targetIds: deviceIds },
      now: new Date(),
    });
    if (answer.status !== 200) return null;
    const { asOf, organizations } = answer.body as unknown as PolicyWindowPreview;
    const of = organizations[0]?.counts;
    // Fewer than listed: the others are not in this organization, and the create leaves them out as well.
    if (!of || of.devices === 0 || of.devices > deviceIds.length) return null;
    return { asOf, devices: of.devices, withWindow: of.withWindow, openNow: of.openNow, withoutWindow: of.withoutWindow.none + of.withoutWindow.opensTooLate };
  });
  return { package: found, counts };
}
