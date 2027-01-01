import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, runAfterDbContextCommit } from '../../db';
import { patches, thirdPartyPackageCatalog } from '../../db/schema';
import { upsertCatalogSchema } from './schemas';
import { platformAdminMiddleware } from '../../middleware/platformAdmin';
import { requireMfa } from '../../middleware/auth';
import {
  claimReleaseTest,
  executeWingetReleaseTest,
  settleStrandedReleaseTests,
} from '../../jobs/wingetReleaseTestWorker';
import { invalidateCatalogCache } from '../../services/thirdPartyEnrichment';

const triggerTestSchema = z.object({
  version: z.string().min(1).max(64),
});

export const operationsRoutes = new Hono();

operationsRoutes.use('*', platformAdminMiddleware);
// MFA step-up for every mutating catalog op. This router is all-mutating
// (reads live in list.ts), so gate it once at the router level rather than
// per-route — that also preserves Hono's handler typing on the validator-less
// DELETE, which breaks if a bare middleware precedes the handler inline.
operationsRoutes.use('*', requireMfa());

operationsRoutes.post('/', zValidator('json', upsertCatalogSchema), async (c) => {
  const data = c.req.valid('json');
  const [row] = await db.insert(thirdPartyPackageCatalog).values({
    source: data.source,
    packageId: data.packageId,
    vendor: data.vendor,
    friendlyName: data.friendlyName,
    category: data.category ?? 'application',
    defaultSeverity: data.defaultSeverity ?? 'unknown',
    breezeTested: data.breezeTested ?? false,
    notes: data.notes ?? null,
    homepageUrl: data.homepageUrl ?? null,
    osvEcosystem: data.osvEcosystem ?? null,
  }).returning();
  invalidateCatalogCache();
  return c.json(row, 201);
});

// .partial() for PATCH, but strip the create-time `source` default: v4 re-injects
// defaults on absent keys, and `data` is spread into .set() below — an omitted
// source would otherwise silently reset the row's source to 'third_party'.
export const patchCatalogSchema = upsertCatalogSchema
  .partial()
  .extend({ source: upsertCatalogSchema.shape.source.removeDefault().optional() });

/** Unmark the patch rows a catalog entry describes and clear the classification it gave them. */
async function clearCuratedClassification(catalogId: string): Promise<void> {
  await db.update(patches)
    .set({ severity: 'unknown', category: null, cveIds: null, curatedCatalogId: null, updatedAt: new Date() })
    .where(eq(patches.curatedCatalogId, catalogId));
}

operationsRoutes.patch('/:id', zValidator('json', patchCatalogSchema), async (c) => {
  const id = c.req.param('id');
  const data = c.req.valid('json');
  if (data.source !== undefined || data.packageId !== undefined || data.osvEcosystem !== undefined) {
    const [current] = await db.select({ source: thirdPartyPackageCatalog.source, packageId: thirdPartyPackageCatalog.packageId, osvEcosystem: thirdPartyPackageCatalog.osvEcosystem })
      .from(thirdPartyPackageCatalog)
      .where(eq(thirdPartyPackageCatalog.id, id))
      .limit(1);
    const rekeyed = current !== undefined && (
      (data.source !== undefined && data.source !== current.source)
      || (data.packageId !== undefined && data.packageId !== current.packageId)
    );
    // The entry now describes another package. The patch rows it was matched
    // to keep pointing at it (a later unmatched scan keeps the marker), and
    // their title, vendor and classification would then be read from the
    // other package's entry: unmark them and clear what the entry gave them,
    // as DELETE does, so the next matching scan re-derives them.
    // A wrong ecosystem brought the vulnerabilities of another package. Without
    // one nothing looks them up again, so they would stay for good.
    const ecosystemGone = Boolean(current?.osvEcosystem) && data.osvEcosystem !== undefined && data.osvEcosystem !== current?.osvEcosystem;
    if (rekeyed || ecosystemGone) await clearCuratedClassification(id);
  }
  const [row] = await db.update(thirdPartyPackageCatalog)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(thirdPartyPackageCatalog.id, id))
    .returning();
  if (!row) return c.json({ error: 'not found' }, 404);
  invalidateCatalogCache();
  return c.json(row);
});

operationsRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id');
  // The shared `patches` classification (severity, category, CVE ids) is
  // trusted only because this entry supplied it (routes/agents/patches.ts,
  // jobs/cveEnrichmentWorker.ts). The foreign key would only unmark the rows
  // (ON DELETE SET NULL) and leave that classification in place, read by every
  // tenant's approval rules. Clear it with the marker, as the reset migration
  // does for every unmarked third-party row, before the entry goes. Same
  // request transaction as the delete; a missing entry matches no rows here.
  await clearCuratedClassification(id);
  const result = await db.delete(thirdPartyPackageCatalog)
    .where(eq(thirdPartyPackageCatalog.id, id))
    .returning({ id: thirdPartyPackageCatalog.id });
  if (result.length === 0) return c.json({ error: 'not found' }, 404);
  invalidateCatalogCache();
  return c.json({ deleted: true });
});

operationsRoutes.post('/:id/test', zValidator('json', triggerTestSchema), async (c) => {
  const id = c.req.param('id');
  const { version } = c.req.valid('json');

  // Tests nothing is executing — a `queued` row (nothing runs those) or a
  // `running` row older than the longest a test can take — must not block
  // this entry forever (#12962). Settle them without a verdict first.
  const settled = await settleStrandedReleaseTests(id);
  if (settled.length > 0) {
    console.warn('[release-test] settled stranded tests without a verdict', { catalogId: id, testIds: settled });
  }

  // Concurrency guard: one running test per catalog entry. A platform admin
  // could otherwise start N concurrent SSH sessions on the test VM.
  const claim = await claimReleaseTest({ catalogId: id, version });
  if (claim.kind === 'in_progress') {
    return c.json({ error: 'test already in progress', testId: claim.testId }, 409);
  }
  if (claim.kind === 'not_testable') {
    return c.json(
      { error: 'cannot enqueue test', reason: 'catalog entry not found or not breeze-tested' },
      400
    );
  }

  // Start the run once this request's transaction has committed, outside it:
  // the claimed row must be visible to the executor, and the run outlives the
  // request. A failure is logged with the label.
  const testId = claim.testId;
  const { claimedAt } = claim;
  runAfterDbContextCommit('release-test execute', () => executeWingetReleaseTest({ testId, claimedAt }));
  return c.json({ testId, alreadyExisted: claim.alreadyExisted }, 202);
});
