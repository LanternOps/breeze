import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, runAfterDbContextCommit } from '../../db';
import { thirdPartyPackageCatalog } from '../../db/schema';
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

operationsRoutes.patch('/:id', zValidator('json', patchCatalogSchema), async (c) => {
  const id = c.req.param('id');
  const data = c.req.valid('json');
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
