/**
 * Make an organization-owned software package partner-wide (#15261): the same
 * catalog row changes owner, so versions, installers, install methods and
 * deployment history stay with it. Plan:
 * docs/superpowers/plans/integrations/2027-01-01-software-package-make-partner-wide.md
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import {
  automationResourceBindings,
  organizations,
  softwareCatalog,
  softwareUploadSessions,
  softwareVersions,
} from '../db/schema';

export type MakePartnerWideResult =
  | { kind: 'moved'; item: typeof softwareCatalog.$inferSelect }
  | { kind: 'not_found' }
  | { kind: 'partner_wide_denied' }
  | { kind: 'upload_active' }
  | { kind: 'name_taken'; name: string }
  | { kind: 'scripts_denied'; response: Response };

/**
 * Runs in the caller's request transaction, so RLS is the backstop: the update
 * needs organization access to the old row and partner access to the new one.
 * The caller authorizes first; `orgId` is the owner it was authorized against.
 */
export async function makeCatalogItemPartnerWide(params: {
  auth: Parameters<typeof canManagePartnerWidePolicies>[0];
  id: string;
  orgId: string;
  partnerId: string;
  denyUnlessDevicesExecute: () => Promise<Response | null>;
}): Promise<MakePartnerWideResult> {
  const { id, orgId, partnerId } = params;
  if (!canManagePartnerWidePolicies(params.auth)) return { kind: 'partner_wide_denied' };

  // Same first lock as the package delete.
  const [locked] = await db.select({ name: softwareCatalog.name })
    .from(softwareCatalog)
    .where(and(
      eq(softwareCatalog.id, id),
      eq(softwareCatalog.orgId, orgId),
      isNull(softwareCatalog.deletedAt),
    ))
    .for('update');
  if (!locked) return { kind: 'not_found' };

  // A session is booked to the old owner, and completion looks the package up
  // by that owner, so it could not finish after the move.
  const [session] = await db.select({ id: softwareUploadSessions.id })
    .from(softwareUploadSessions)
    .where(and(
      eq(softwareUploadSessions.catalogId, id),
      eq(softwareUploadSessions.status, 'active'),
    ))
    .limit(1);
  if (session) return { kind: 'upload_active' };

  // Stored scripts become dispatchable to every organization of the partner.
  const [scripted] = await db.select({ id: softwareVersions.id })
    .from(softwareVersions)
    .where(and(
      eq(softwareVersions.catalogId, id),
      eq(softwareVersions.installScriptsEnabled, true),
    ))
    .limit(1);
  if (scripted) {
    const response = await params.denyUnlessDevicesExecute();
    if (response) return { kind: 'scripts_denied', response };
  }

  // There is no unique index on the name; this serializes two moves.
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`software-catalog-partner-name:${partnerId}`}, 0))`);
  const [clash] = await db.select({ name: softwareCatalog.name })
    .from(softwareCatalog)
    .where(and(
      isNull(softwareCatalog.orgId),
      eq(softwareCatalog.partnerId, partnerId),
      isNull(softwareCatalog.deletedAt),
      sql`lower(btrim(${softwareCatalog.name})) = lower(btrim(${locked.name}))`,
    ))
    .limit(1);
  if (clash) return { kind: 'name_taken', name: clash.name };

  const [item] = await db.update(softwareCatalog)
    .set({ orgId: null, partnerId })
    .where(eq(softwareCatalog.id, id))
    .returning();
  if (!item) return { kind: 'not_found' };

  // An automation stores the owner it expects for each package it deploys and
  // refuses to run on a mismatch (automationRuntime.ts), so move that too.
  await db.update(automationResourceBindings)
    .set({ expectedResourceOrgId: null, expectedResourcePartnerId: partnerId, updatedAt: new Date() })
    .where(and(
      eq(automationResourceBindings.resourceKind, 'software_catalog'),
      eq(automationResourceBindings.resourceId, id),
      eq(automationResourceBindings.expectedResourceOrgId, orgId),
    ));

  return { kind: 'moved', item };
}

/** The partner an organization belongs to, as the caller may read it. */
export async function partnerOfOrganization(orgId: string): Promise<string | null> {
  const [org] = await db.select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return org?.partnerId ?? null;
}
