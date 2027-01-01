/**
 * GET /admin/tenant-export/:orgId  — platform-admin GDPR Right-of-Access dump
 *
 * Returns a `application/zip` body containing one `<table>.json` file
 * per `getOrgCascadeDeleteOrder()` entry that exists in this deployment,
 * plus a `manifest.json` with sha256 + rowCount per file.
 *
 * Auth: platform admin + requireMfa(). Reads the entire tenant's PII —
 * the same blast radius as a 2-party-verified erasure for an attacker
 * with a stolen long-lived platform-admin token. The MFA claim is set at
 * mint and never refreshed, so requireMfa() at least proves the JWT
 * actually carries `mfa:true` rather than being a downgraded API-only
 * token. The fix is paired with the per-step-up flow on the roadmap;
 * until that ships, requireMfa() is the strongest signal we can enforce.
 *
 * The ZIP is complete on disk before the response starts, so a failure is a
 * JSON 500 and never a truncated download; see tenantExport.ts.
 */

import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { organizations } from '../../db/schema';
import { spoolOrgExportZip } from '../../services/tenantExport';
import { captureException } from '../../services/sentry';
import { requireMfa } from '../../middleware/auth';

export const tenantExportRoutes = new Hono();

tenantExportRoutes.get('/:orgId', requireMfa(), async (c) => {
  // Hono answers HEAD with this handler, which would build a whole export for nothing.
  if (c.req.method === 'HEAD') return c.body(null, 405, { Allow: 'GET' });

  const orgId = c.req.param('orgId');
  // Cheap UUID guard before going to the DB.
  if (!orgId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orgId)) {
    return c.json({ error: 'invalid orgId' }, 400);
  }

  const auth = c.get('auth');
  if (!auth) {
    return c.json({ error: 'unauthenticated' }, 401);
  }

  // Verify the org exists before opening an archive — surface 404 with a
  // JSON body instead of streaming an empty ZIP for typoed IDs. Out of the
  // request context first: a platform admin with a partner membership has a
  // partner-scoped request context, and a nested system context would keep
  // that scope and miss every other partner's org (#12299).
  const org = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const rows = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return rows[0] ?? null;
  }, 'admin.tenantExport.orgLookup'));
  if (!org) {
    return c.json({ error: 'org not found' }, 404);
  }

  try {
    const { size, stream } = await spoolOrgExportZip(
      orgId,
      auth.user.id,
      auth.user.email,
      c.req.raw.signal,
    );

    c.header('Content-Type', 'application/zip');
    c.header(
      'Content-Disposition',
      `attachment; filename="breeze-org-${orgId}-export.zip"`,
    );
    c.header('Content-Length', String(size));
    c.header('Cache-Control', 'no-store');
    return c.body(Readable.toWeb(stream) as ReadableStream);
  } catch (err) {
    if (!c.req.raw.signal.aborted) captureException(err, c);
    // Raw err.message suppressed in production — even admin-gated endpoints
    // can leak DB constraint names or internal paths via err.message. Sentry
    // + audit trail keep the full diagnostic context.
    const detail = process.env.NODE_ENV !== 'production' && err instanceof Error
      ? err.message
      : undefined;
    return c.json({ error: 'export failed', detail }, 500);
  }
});
