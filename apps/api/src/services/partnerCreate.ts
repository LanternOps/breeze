import { ensureDefaultProfile } from './billingProfileService';
import { normalizeSignupIntent, type SignupIntent } from '@breeze/shared';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  partners,
  users,
  roles,
  partnerUsers,
  rolePermissions,
  organizations,
  sites,
} from '../db/schema';
import type { PartnerStatus } from '../db/schema/orgs';
import { partnerTrustMode } from '../config/partnerTrustMode';
import { applyNewPartnerDefaultSettings } from './partnerDefaultSettings';
import { seedSystemTicketStatuses } from './ticketConfigService';
import { ensureBuiltInMonitorsForPartner } from './monitors/builtInMonitors';
import type { Tx as AuthLifecycleTransaction } from './authLifecycle';

export interface CreatePartnerInput {
  orgName: string;
  /** Stored in partners.purchase_selection. Omitted means the default cloud intent. */
  purchaseSelection?: SignupIntent;
  adminEmail: string;
  adminName: string;
  /** Null for MCP-originated bootstraps; users set their password later. */
  passwordHash: string | null;
  origin:
    | { mcp: false; ip?: string; userAgent?: string }
    | { mcp: true; ip?: string; userAgent?: string };
  /**
   * Initial partner status — REQUIRED so no future caller silently mints an
   * 'active' partner. Hosted signups pass 'pending' (partnerGuard blocks
   * features until breeze-billing activates post-payment + email verify).
   */
  status: PartnerStatus;
  /**
   * IANA zone of the person who signs up, already checked. Written to the company
   * and to the first site. Omitted: no zone for the company, UTC for the site.
   */
  timezone?: string;
}

export interface CreatePartnerResult {
  partnerId: string;
  orgId: string;
  siteId: string;
  adminUserId: string;
  adminRoleId: string;
  mcpOrigin: boolean;
}

/**
 * Create a new partner, admin role, admin user, partner-user link,
 * default org, and default site inside a single atomic transaction.
 *
 * Shared by `/register-partner` and the MCP `create_tenant` bootstrap tool.
 * Behavior for the non-MCP path is a direct transplant of the inline
 * transaction that previously lived in `register.ts`.
 */
export async function createPartner(
  input: CreatePartnerInput,
  options: Readonly<{ tx?: AuthLifecycleTransaction }> = {},
): Promise<CreatePartnerResult> {
  const normalizedEmail = input.adminEmail.toLowerCase();
  const mcpOrigin = input.origin.mcp;
  const purchaseSelection = normalizeSignupIntent(input.purchaseSelection);

  const createInTransaction = async (
    tx: AuthLifecycleTransaction,
  ): Promise<CreatePartnerResult> => {
    // Signup / bootstrap is an unauthenticated, system-initiated tenant-creation
    // flow. Elevate this tx to system scope so RLS policies on partners,
    // organizations, and any other tenant-root tables in this tx pass for rows
    // whose ids aren't yet in any accessible_*_ids list.
    await tx.execute(sql`select set_config('breeze.scope', 'system', true)`);
    await tx.execute(sql`select set_config('breeze.org_id', '', true)`);
    await tx.execute(sql`select set_config('breeze.accessible_org_ids', '*', true)`);
    await tx.execute(sql`select set_config('breeze.accessible_partner_ids', '*', true)`);

    // Resolve a unique slug (partners.slug has a unique constraint).
    const slug = await resolveUniqueSlug(tx, input.orgName);

    const [newPartner] = await tx
      .insert(partners)
      .values({
        name: input.orgName,
        slug,
        type: 'msp',
        plan: 'free',
        status: input.status,
        // New partners get `probation` whenever trust evaluation is running at
        // all (shadow OR enforce) — shadow mode needs the same starting state
        // so its hard-deny/promotion evaluation produces real denial data,
        // not just a no-op against partners that were never put in probation.
        ...(partnerTrustMode() !== 'off' ? { trustState: 'probation' as const } : {}),
        billingEmail: normalizedEmail,
        purchaseSelection,
        mcpOrigin,
        mcpOriginIp: mcpOrigin ? (input.origin as { ip?: string }).ip ?? null : null,
        mcpOriginUserAgent: mcpOrigin ? (input.origin as { userAgent?: string }).userAgent ?? null : null,
        signupIp: !mcpOrigin ? (input.origin as { ip?: string }).ip ?? null : null,
        signupUserAgent: !mcpOrigin ? (input.origin as { userAgent?: string }).userAgent ?? null : null,
        // Issue #3608 / #4520: new partners opt IN to inbound email-to-ticket.
        // The shape (and the reasoning for leaving the readers alone) lives in
        // services/partnerDefaultSettings.ts — shared with the platform-admin
        // POST /orgs/partners route and the dev seed so no creation path drifts.
        // The time zone is kept in the column and in `settings`, as PATCH
        // /orgs/partners/me does (#1318).
        ...(input.timezone ? { timezone: input.timezone } : {}),
        settings: applyNewPartnerDefaultSettings(input.timezone ? { timezone: input.timezone } : undefined),
      })
      .returning();

    if (!newPartner) {
      throw new Error('Failed to create company');
    }

    await ensureDefaultProfile(newPartner.id, newPartner.currencyCode, tx);

    const [adminRole] = await tx
      .insert(roles)
      .values({
        partnerId: newPartner.id,
        scope: 'partner',
        name: 'Partner Admin',
        description: 'Full access to partner and all organizations',
        isSystem: true,
        // RMM-QA-164: the system Partner Admin role forces MFA on every
        // creation path. A literal, not a copy of the global template: the
        // template lookup happens after this insert, and the invariant is
        // "system Partner Admin forces MFA", not "whatever the template says".
        // MFA_FORCE_FOR_PARTNER_ADMIN=false is the only relief valve.
        forceMfa: true,
      })
      .returning();

    if (!adminRole) {
      throw new Error('Failed to create admin role');
    }

    const [newUser] = await tx
      .insert(users)
      .values({
        partnerId: newPartner.id,
        email: normalizedEmail,
        name: input.adminName,
        passwordHash: input.passwordHash,
        status: 'active',
      })
      .returning();

    if (!newUser) {
      throw new Error('Failed to create user');
    }

    await tx.insert(partnerUsers).values({
      partnerId: newPartner.id,
      userId: newUser.id,
      roleId: adminRole.id,
      orgAccess: 'all',
    });

    // Copy permissions from the seeded system Partner Admin role so the new
    // partner's admin inherits the full permission set.
    const [systemPartnerAdmin] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(
        and(
          eq(roles.name, 'Partner Admin'),
          eq(roles.isSystem, true),
          isNull(roles.partnerId),
        ),
      )
      .limit(1);

    if (!systemPartnerAdmin) {
      throw new Error('System Partner Admin role not found — run seed first');
    }

    const systemPerms = await tx
      .select({ permissionId: rolePermissions.permissionId })
      .from(rolePermissions)
      .where(eq(rolePermissions.roleId, systemPartnerAdmin.id));

    for (const perm of systemPerms) {
      await tx.insert(rolePermissions).values({
        roleId: adminRole.id,
        permissionId: perm.permissionId,
      });
    }

    // Default organization.
    const orgSlug = slug + '-org';
    const [newOrg] = await tx
      .insert(organizations)
      .values({
        partnerId: newPartner.id,
        currencyCode: newPartner.currencyCode,
        name: input.orgName,
        slug: orgSlug,
        type: 'customer',
        status: 'active',
      })
      .returning();

    if (!newOrg) {
      throw new Error('Failed to create default organization');
    }

    // Seed the six system ticket statuses for this partner.
    await seedSystemTicketStatuses(tx, newPartner.id);

    // The built-in monitors (services/monitors/builtInMonitors.ts). They are
    // attached to no policy at first, so nothing is monitored until somebody
    // attaches them.
    await ensureBuiltInMonitorsForPartner(newPartner.id, { createdBy: newUser.id, exec: tx });

    // Default site.
    const [newSite] = await tx
      .insert(sites)
      .values({
        orgId: newOrg.id,
        name: 'Main Office',
        timezone: input.timezone ?? 'UTC',
      })
      .returning();

    if (!newSite) {
      throw new Error('Failed to create default site');
    }

    // Mark setup complete — new partners don't need the setup wizard. For the
    // MCP path the user hasn't logged in yet, so don't stamp lastLoginAt.
    const userUpdate: Record<string, unknown> = { setupCompletedAt: new Date() };
    if (!mcpOrigin) {
      userUpdate.lastLoginAt = new Date();
    }
    await tx.update(users).set(userUpdate).where(eq(users.id, newUser.id));

    return {
      partnerId: newPartner.id,
      orgId: newOrg.id,
      siteId: newSite.id,
      adminUserId: newUser.id,
      adminRoleId: adminRole.id,
      mcpOrigin,
    };
  };

  return options.tx
    ? createInTransaction(options.tx)
    : db.transaction(createInTransaction);
}

/**
 * Find the most recently created MCP-origin partner matching the given
 * org name + admin email. Used by the MCP `create_tenant` tool to make
 * bootstrap calls idempotent (retries don't create duplicate tenants).
 *
 * Not called from inside `createPartner` — the caller decides whether to
 * short-circuit based on the result.
 */
export async function findRecentMcpPartnerByAdminEmail(
  email: string,
  orgName: string,
  since: Date,
): Promise<{ id: string } | null> {
  const [row] = await db
    .select({ id: partners.id })
    .from(partners)
    .innerJoin(partnerUsers, eq(partnerUsers.partnerId, partners.id))
    .innerJoin(users, eq(users.id, partnerUsers.userId))
    .where(
      and(
        eq(partners.name, orgName),
        eq(partners.mcpOrigin, true),
        eq(users.email, email.toLowerCase()),
        gt(partners.createdAt, since),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Generate a URL-safe slug from a company name and ensure uniqueness by
 * appending a numeric suffix if needed.
 */
async function resolveUniqueSlug(tx: { select: any }, name: string): Promise<string> {
  const baseSlug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);

  let slug = baseSlug || 'partner';
  let suffix = 1;
  // Loop bound matches the previous register.ts behavior.
  while (suffix <= 100) {
    const existing = await tx
      .select({ id: partners.id })
      .from(partners)
      .where(or(eq(partners.slug, slug), eq(partners.inboundLocalPart, slug)))
      .limit(1);

    if (!existing || existing.length === 0) return slug;
    slug = `${baseSlug}-${suffix}`;
    suffix++;
  }
  throw new Error('Unable to generate unique company identifier');
}
