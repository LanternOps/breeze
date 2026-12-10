import { eq } from 'drizzle-orm';
import { db } from '../db';
import { organizations, sites } from '../db/schema';
import { builtinNameContextNeeds, type SourcedParameterNameContext } from './sourcedParameters';

/**
 * Load the two builtin values that are not columns on the device row.
 * `org.id`, `site.id` and `device.hostname` come off the widened device
 * projection for free; only `org.name` / `site.name` cost a query, and
 * {@link builtinNameContextNeeds} keeps both queries off the path for every
 * script that doesn't bind them — which is all of them today.
 *
 * Runs in the caller's ambient DB context deliberately: the caller was
 * already authorized to dispatch to this device, so an org-scoped request
 * transaction can read its own org/site, and the system-context callers
 * (automation worker, AI tools) are unconstrained. No context escape is
 * needed or wanted here.
 */
export async function loadBuiltinNameContext(
  definitions: unknown,
  device: { orgId: string; siteId: string | null },
): Promise<SourcedParameterNameContext> {
  const needs = builtinNameContextNeeds(definitions);
  if (!needs.orgName && !needs.siteName) return {};

  const context: SourcedParameterNameContext = {};
  if (needs.orgName) {
    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);
    context.orgName = org?.name ?? null;
  }
  if (needs.siteName && device.siteId) {
    const [site] = await db
      .select({ name: sites.name })
      .from(sites)
      .where(eq(sites.id, device.siteId))
      .limit(1);
    context.siteName = site?.name ?? null;
  }
  return context;
}
