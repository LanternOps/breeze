/**
 * #14640: the organization's name for the approval text of the software
 * inventory actions that name one title in one organization and no devices
 * (`stop_removal`, `keep_removing_off`, `approve`, `deny`). Used for the stored summary and for
 * the chat card, so both name the same organization.
 *
 * Pinned to the intent's org and read only when that org is in the caller's
 * reach. Never fatal: without a name the text says "this organization". The
 * read has its own system-scoped transaction, so a failure cannot poison an
 * ambient request transaction (as `resolveCallerRemovalDeviceList`).
 */
import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { organizations } from '../../db/schema/orgs';
import type { AuthContext } from '../../middleware/auth';
import { captureException } from '../sentry';
import { isTitleInOrgAction } from './softwareRemovalImpact';

export async function resolveInventoryActionOrgName(
  toolName: string,
  input: Record<string, unknown>,
  orgId: string | null,
  reach: Pick<AuthContext, 'canAccessOrg'>,
): Promise<string | null> {
  if (toolName !== 'manage_software_inventory' || !(isTitleInOrgAction(input.action) || input.action === 'deny' || input.action === 'approve') || !orgId) return null;
  try {
    if (typeof reach.canAccessOrg !== 'function' || !reach.canAccessOrg(orgId)) return null;
    return await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const [row] = await db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
        return row?.name ?? null;
      }, 'actionIntents.approvalOrgName'),
    );
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[actionIntents] Failed to resolve the organization name for an approval:', err);
    return null;
  }
}
