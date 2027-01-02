/**
 * The list of agreement templates on a real database: `latestPublishedVersion`
 * beside `latestVersion`, and who sees it. Runs as `breeze_app`, so RLS holds.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { inArray, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { contractTemplates, contractTemplateVersions } from '../../db/schema';
import { listTemplates } from '../../services/contractTemplateService';
import type { AuthContext } from '../../middleware/auth';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Owner = { orgId: string; partnerId: null } | { orgId: null; partnerId: string };

/** A template with one version per status, numbered from 1. Each holds a file, which the list must not read. */
async function template(owner: Owner, name: string, statuses: ('draft' | 'published')[]) {
  const [row] = await db.insert(contractTemplates).values({ ...owner, name }).returning({ id: contractTemplates.id });
  await db.insert(contractTemplateVersions).values(statuses.map((status, i) => ({
    ...owner, templateId: row!.id, versionNumber: i + 1, status, sourceType: 'uploaded' as const,
    fileData: Buffer.from('%PDF-1.4 terms'), mime: 'application/pdf', byteSize: 14,
    declaredVariables: [{ name: `custom.v${i + 1}`, kind: 'manual' }],
    ...(status === 'published' ? { publishedAt: new Date() } : {}),
  })));
}

/** The list as a person of this scope gets it. */
function listFor(scope: 'organization' | 'partner', orgIds: string[], partnerId: string) {
  const orgId = scope === 'organization' ? orgIds[0]! : null;
  const auth = {
    scope, orgId, partnerId, accessibleOrgIds: orgIds,
    orgCondition: (column: PgColumn): SQL => inArray(column, orgIds),
    canAccessOrg: (id: string) => orgIds.includes(id),
  } as unknown as AuthContext;
  return withDbAccessContext(
    { scope, orgId, accessibleOrgIds: orgIds, accessiblePartnerIds: scope === 'partner' ? [partnerId] : [], currentPartnerId: partnerId, userId: null },
    () => listTemplates(auth),
  );
}

describe('the list of agreement templates', () => {
  runDb('names the newest published version, and shows nobody more than before', async () => {
    const { a, b, orgA, otherOrgA, orgB } = await withSystemDbAccessContext(async () => {
      const a = await createPartner();
      const b = await createPartner();
      const orgA = await createOrganization({ partnerId: a.id });
      const otherOrgA = await createOrganization({ partnerId: a.id });
      const orgB = await createOrganization({ partnerId: b.id });
      const own: Owner = { orgId: orgA.id, partnerId: null };
      await template(own, 'Only a draft', ['draft']);
      await template(own, 'Published, then a draft', ['published', 'draft']);
      await template(own, 'Published twice', ['published', 'published']);
      await template({ orgId: null, partnerId: a.id }, 'Partner-wide', ['published', 'draft']);
      return { a, b, orgA, otherOrgA, orgB };
    });

    const numbers = (rows: Awaited<ReturnType<typeof listTemplates>>) => Object.fromEntries(
      rows.map((r) => [r.name, [r.latestVersion?.versionNumber ?? null, r.latestPublishedVersion?.versionNumber ?? null]]));
    const ofOrgA = { 'Only a draft': [1, null], 'Published, then a draft': [2, 1], 'Published twice': [2, 2] };

    const rows = await listFor('organization', [orgA.id], a.id);
    expect(numbers(rows)).toEqual(ofOrgA);
    const published = rows.find((r) => r.name === 'Published, then a draft')!.latestPublishedVersion!;
    expect(published).toMatchObject({ status: 'published', orgId: orgA.id, declaredVariables: [{ name: 'custom.v1', kind: 'manual' }] });
    expect(published).not.toHaveProperty('fileData');
    expect(published).not.toHaveProperty('bodyHtml');

    expect(numbers(await listFor('partner', [orgA.id, otherOrgA.id], a.id))).toEqual({ ...ofOrgA, 'Partner-wide': [2, 1] });
    expect(await listFor('organization', [otherOrgA.id], a.id)).toEqual([]);
    expect(await listFor('partner', [orgB.id], b.id)).toEqual([]);
    expect(await listFor('organization', [orgB.id], b.id)).toEqual([]);
  });
});
