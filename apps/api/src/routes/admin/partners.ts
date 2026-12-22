/**
 * Platform-admin partner search, for pickers on admin pages.
 *
 *   GET /api/v1/admin/partners?search=&limit=
 *
 * Mounted under `platformAdminMiddleware` in admin/index.ts. The read spans
 * every partner, so it runs in a system DB context outside the request one.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, ilike, isNull, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { partners } from '../../db/schema/orgs';
import { zValidator } from '../../lib/validation';
import { escapeLike } from '../../utils/sql';

export const partnersAdminRoutes = new Hono();

const listQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25)
});

partnersAdminRoutes.get('/partners', zValidator('query', listQuerySchema), async (c) => {
  const { search, limit } = c.req.valid('query');

  const conditions: SQL[] = [isNull(partners.deletedAt)];
  if (search) conditions.push(ilike(partners.name, `%${escapeLike(search)}%`));

  const data = await runOutsideDbContext(() =>
    withSystemDbAccessContext(
      () =>
        db
          .select({ id: partners.id, name: partners.name, status: partners.status })
          .from(partners)
          .where(and(...conditions))
          .orderBy(asc(sql`lower(${partners.name})`), asc(partners.id))
          .limit(limit),
      'partners.admin.search'
    )
  );

  return c.json({ data });
});
