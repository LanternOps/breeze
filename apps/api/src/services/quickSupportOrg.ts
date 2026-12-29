import { randomBytes } from 'node:crypto';
import { ensureDefaultProfile } from './billingProfileService';
import { and, eq, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { devices, organizations, partners, sites } from '../db/schema';

/**
 * Excludes the hidden per-partner 'quick_support' org from a query over
 * `organizations` — for a partner-wide fan-out (monitors, automations,
 * config policies, …), its devices are a stranger's own machine mid support
 * session, never fleet the partner authored unattended work against.
 */
export function excludeQuickSupportOrgs(): SQL {
  return ne(organizations.type, 'quick_support');
}

/**
 * Excludes ephemeral (Quick Support session) devices from a query over
 * `devices`. Defense in depth alongside `excludeQuickSupportOrgs` — every
 * ephemeral device lives in the hidden quick_support org, so this only
 * matters when a caller queries devices without first excluding that org.
 */
export function excludeEphemeralDevices(): SQL {
  return eq(devices.isEphemeral, false);
}

/** True when an already-loaded org row is the hidden per-partner quick_support org. */
export function isQuickSupportOrgType(type: string | null | undefined): boolean {
  return type === 'quick_support';
}

/** Statuses under which a Quick Support org serves sessions as-is. */
const QUICK_SUPPORT_LIVE_STATUSES = new Set(['active', 'trial']);
/**
 * Statuses owned by a running lifecycle operation (offboarding drain, merge,
 * archive, purge). A member's request never revives one of these: reviving
 * would race the operation, and for an offboarding drain it would cancel the
 * drain's queued uninstalls from a request path.
 */
const QUICK_SUPPORT_FROZEN_STATUSES = ['offboarding', 'merging', 'archived', 'purging'] as const;

/** Set when the lookup brought a deleted or suspended row back to `active`. */
export interface QuickSupportOrgReactivation {
  priorStatus: string;
  wasDeleted: boolean;
}

/**
 * Resolve (creating on first use) the hidden 'quick_support' organization for a
 * partner, plus its default site.
 *
 * Quick Support devices are ephemeral and must not land in a real customer org,
 * so every partner gets exactly one hidden org — enforced by the partial unique
 * index `organizations_partner_quick_support_uniq`. It stays inside the tech's
 * accessibleOrgIds (so RLS lets them read their own support_sessions) but is
 * filtered out of every user-facing org enumeration and device/billing count.
 *
 * Self-healing: the one-per-partner index has no `deleted_at` term, so a
 * soft-deleted or deactivated row still answers the lookup. Handing that id
 * back would create sessions in an org that is outside every member's
 * accessible set (which admits only active/trial orgs). A deleted, suspended
 * or churned row (what the generic org surfaces could leave behind before
 * they refused this org) is reactivated in place instead: undeleted and set
 * back to `active`, and reported as `reactivated` so the caller records it in
 * its audit row. A row held by a lifecycle operation is refused. Agent
 * credentials of earlier sessions' ephemeral devices are deliberately NOT
 * restored; new sessions mint their own.
 *
 * Partner-level containment (partner suspension, trust restriction, partner
 * offboarding) lives on the partner row and is enforced before a session
 * reaches this lookup; no product surface sets this org's own status.
 *
 * Runs in a fresh system context: a just-created org id is not in the caller's
 * accessible_org_ids yet, so RLS would reject both the INSERT and its RETURNING
 * under the request context. Same pattern as POST /organizations.
 */
export async function getOrCreateQuickSupportOrg(
  partnerId: string,
): Promise<{ orgId: string; siteId: string; reactivated?: QuickSupportOrgReactivation }> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const findOrg = () => db
      .select({ id: organizations.id, status: organizations.status, deletedAt: organizations.deletedAt })
      .from(organizations)
      .where(and(
        eq(organizations.partnerId, partnerId),
        eq(organizations.type, 'quick_support'),
      ))
      .limit(1);

    let [org] = await findOrg();
    let reactivated: QuickSupportOrgReactivation | undefined;
    if (org && (org.deletedAt || !QUICK_SUPPORT_LIVE_STATUSES.has(org.status))) {
      const status = org.status;
      if ((QUICK_SUPPORT_FROZEN_STATUSES as readonly string[]).includes(status)) {
        throw new Error(`quick support org ${org.id} is held by the ${status} lifecycle and cannot serve sessions`);
      }
      const orgId = org.id;
      const [restored] = await db
        .update(organizations)
        .set({ status: 'active', deletedAt: null, updatedAt: new Date() })
        .where(and(
          eq(organizations.id, orgId),
          notInArray(organizations.status, [...QUICK_SUPPORT_FROZEN_STATUSES]),
        ))
        .returning({ id: organizations.id });
      // A lifecycle operation took the row between the read and the write.
      if (!restored) throw new Error(`quick support org ${orgId} could not be reactivated`);
      reactivated = { priorStatus: status, wasDeleted: Boolean(org.deletedAt) };
      console.warn('[quickSupportOrg] reactivated the Quick Support org', { orgId, partnerId, ...reactivated });
    }
    if (!org) {
      const [partnerRow] = await db
        .select({ currencyCode: partners.currencyCode })
        .from(partners)
        .where(eq(partners.id, partnerId))
        .limit(1);
      if (!partnerRow) throw new Error('quick support partner not found');

      await ensureDefaultProfile(partnerId, partnerRow.currencyCode, db);

      // onConflictDoNothing + re-select rather than catching a 23505: postgres.js
      // rethrows errors handled inside begin(), so relying on transaction-abort
      // recovery would surface as a 500 under concurrent creation.
      const defaultSlug = `quick-support-${partnerId}`;
      const insertQuickSupportOrg = (slug: string) => db.insert(organizations).values({
        partnerId,
        currencyCode: partnerRow.currencyCode,
        name: 'Quick Support',
        // Full uuid, not an 8-char prefix. Org slugs are unique per partner
        // (organizations_partner_slug_uniq, #3967) and both HTTP create
        // schemas accept an arbitrary string, so nothing makes this slug
        // collision-PROOF; the full uuid makes an accidental within-partner
        // collision astronomically unlikely, and a deliberate or historical
        // one is handled below.
        slug,
        type: 'quick_support',
        status: 'active',
      }).onConflictDoNothing();

      await insertQuickSupportOrg(defaultSlug);
      [org] = await findOrg();
      if (!org) {
        // The insert conflicted on something OTHER than the quick-support
        // partial index and onConflictDoNothing swallowed which one (#3967):
        // in practice another org of this partner holds the default slug, for
        // example a Quick Support org that was retyped to a customer org. Take
        // a free slug instead of wedging Quick Support until someone renames
        // that org. A concurrent creator that wins the partial index is still
        // found by the re-select.
        const [slugHolder] = await db
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(and(
            eq(organizations.partnerId, partnerId),
            sql`lower(${organizations.slug}) = lower(${defaultSlug})`,
          ))
          .limit(1);
        if (slugHolder) {
          await insertQuickSupportOrg(`${defaultSlug}-${randomBytes(4).toString('hex')}`);
          [org] = await findOrg();
        }
        if (!org) {
          throw new Error(
            slugHolder
              ? `quick support org provisioning failed: slug ${defaultSlug} is already held by organization ${slugHolder.id} ("${slugHolder.name}") and a free slug did not converge either`
              : 'quick support org provisioning failed',
          );
        }
      }
    }

    // Enrollment keys require a site_id, so the hidden org needs one.
    let [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.orgId, org.id))
      .limit(1);

    if (!site) {
      [site] = await db
        .insert(sites)
        .values({ orgId: org.id, name: 'Quick Support', timezone: 'UTC' })
        .returning({ id: sites.id });
    }
    // Enrollment keys require a site_id, so a missing site here would surface
    // much later as an opaque redeem failure. Fail at the source instead.
    if (!site) throw new Error('quick support site provisioning failed');

    return reactivated ? { orgId: org.id, siteId: site.id, reactivated } : { orgId: org.id, siteId: site.id };
  }));
}

/**
 * Whether `orgId` is this partner's live Quick Support org. A partner user with access to
 * selected organizations reaches it on every request although no list can name it
 * (`computeAccessibleOrgIds`, middleware/auth.ts); a check that rebuilds access from the
 * membership row alone has to ask this too. Runs in the caller's context, which must see the
 * organization (the approval checks run as system).
 */
export async function isLiveQuickSupportOrgOf(partnerId: string, orgId: string): Promise<boolean> {
  const [org] = await db
    .select({ status: organizations.status, deletedAt: organizations.deletedAt })
    .from(organizations)
    .where(and(
      eq(organizations.id, orgId),
      eq(organizations.partnerId, partnerId),
      eq(organizations.type, 'quick_support'),
    ))
    .limit(1);
  return !!org && !org.deletedAt && QUICK_SUPPORT_LIVE_STATUSES.has(org.status);
}
