/**
 * Export of approved patch advisories for the feed publisher (#14138, plan W5b Task 1, spec §10.1).
 *
 *   GET /api/v1/internal/patch-advisories/export   { schemaVersion: 1, generatedAt, entries: FeedEntryDraft[] }
 *
 * Read by the `patch-advisory-feed` workflow, which merges the exports of every hosted instance,
 * numbers and signs the feed outside the API. The signing key never comes near this process.
 *
 * Gate, in order:
 *   1. PATCH_ADVISORY_EXPORT_TOKEN unset, blank or shorter than 32 characters → 404: the route does
 *      not exist on an instance that has not been set up to publish.
 *   2. `Authorization: Bearer <token>` compared in constant time (both sides hashed to equal length
 *      first) → 401 on any mismatch, before any database read.
 * No user, no tenant context: the read runs in a fresh system context and writes nothing. The body
 * holds only what an exported entry may hold (see services/patchAdvisories/feedEntry.ts).
 *
 * Mounted at `/api/v1/internal/patch-advisories` in apps/api/src/index.ts; exempt from the partner
 * guard (middleware/partnerGuard.ts) because it acts for no partner.
 */
import { Hono } from 'hono';
import { createHash, timingSafeEqual } from 'node:crypto';
import { loadFeedExport } from '../../services/patchAdvisories/feedEntry';

export const internalPatchAdvisoryExportRoutes = new Hono();

export const PATCH_ADVISORY_EXPORT_TOKEN_MIN_LENGTH = 32;

let warnedShortToken = false;

function configuredToken(): string | undefined {
  const token = process.env.PATCH_ADVISORY_EXPORT_TOKEN?.trim();
  if (!token) return undefined;
  if (token.length < PATCH_ADVISORY_EXPORT_TOKEN_MIN_LENGTH) {
    if (!warnedShortToken) {
      warnedShortToken = true;
      console.warn(
        `[patchAdvisoryExport] PATCH_ADVISORY_EXPORT_TOKEN is shorter than ${PATCH_ADVISORY_EXPORT_TOKEN_MIN_LENGTH} characters; the export stays off`,
      );
    }
    return undefined;
  }
  return token;
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

internalPatchAdvisoryExportRoutes.use('*', async (c, next) => {
  const expected = configuredToken();
  if (!expected) return c.json({ error: 'Not found' }, 404);
  if (!safeEqual(c.req.header('Authorization') ?? '', `Bearer ${expected}`)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return next();
});

internalPatchAdvisoryExportRoutes.get('/export', async (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    return c.json(await loadFeedExport());
  } catch (err) {
    // The publisher must stop rather than read a partial export: a missing row reads as a revoked
    // approval. The detail stays in the server log.
    console.error('[patchAdvisoryExport] could not build the patch advisory export', err);
    return c.json({ error: 'The patch advisory export could not be built' }, 500);
  }
});
