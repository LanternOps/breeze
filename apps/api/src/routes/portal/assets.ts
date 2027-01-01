import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, exists, isNull, sql } from 'drizzle-orm';
import { db } from '../../db';
import { assetCheckouts, devices } from '../../db/schema';
import { byDeviceName } from '../../services/portal/deviceNameOrder';
import {
  listSchema,
  assetParamSchema,
  checkoutSchema,
  checkinSchema,
} from './schemas';
import {
  applyPortalCacheHeaders,
  buildWeakEtag,
  getPagination,
  isEtagFresh,
  validatePortalCookieCsrfRequest,
  writePortalAudit,
} from './helpers';

export const assetRoutes = new Hono();

assetRoutes.get('/assets', zValidator('query', listSchema), async (c) => {
  const auth = c.get('portalAuth');
  const query = c.req.valid('query');
  const { page, limit, offset } = getPagination(query);

  // #9773: the Equipment page is "Everything checked out to you" — only devices
  // with an open checkout held by the signed-in portal user. It used to list the
  // org's *available* (not checked-out) devices, so customers saw machines they
  // had never borrowed. EXISTS only narrows the org-scoped device set (the
  // checkout is pinned to the same org too), and unlike a join it cannot repeat
  // a device: nothing in the schema stops two open checkouts of one device, as
  // the checkout route checks before it inserts.
  const assetWhere = and(
    eq(devices.orgId, auth.user.orgId),
    // Ephemeral Quick Support devices are never checkoutable assets, and this is
    // an end-customer-facing surface — exclude them defensively.
    eq(devices.isEphemeral, false),
    exists(
      db
        .select({ one: sql`1` })
        .from(assetCheckouts)
        .where(
          and(
            eq(assetCheckouts.deviceId, devices.id),
            eq(assetCheckouts.orgId, auth.user.orgId),
            eq(assetCheckouts.checkedOutTo, auth.user.id),
            isNull(assetCheckouts.checkedInAt)
          )
        )
    )
  );

  const assetCountResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(devices)
    .where(assetWhere);
  const assetCount = assetCountResult[0]?.count ?? 0;

  const data = await db
    .select({
      id: devices.id,
      hostname: devices.hostname,
      displayName: devices.displayName,
      osType: devices.osType,
      status: devices.status,
      lastSeenAt: devices.lastSeenAt
    })
    .from(devices)
    .where(assetWhere)
    .orderBy(...byDeviceName())
    .limit(limit)
    .offset(offset);

  const payload = {
    data,
    pagination: { page, limit, total: Number(assetCount) }
  };

  applyPortalCacheHeaders(c, {
    scope: 'private',
    browserMaxAgeSeconds: 15,
    staleWhileRevalidateSeconds: 90,
    vary: ['Authorization', 'Cookie']
  });
  const etag = buildWeakEtag(payload);
  c.header('ETag', etag);

  if (isEtagFresh(c.req.header('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: c.res.headers });
  }

  return c.json(payload);
});

assetRoutes.post(
  '/assets/:id/checkout',
  zValidator('param', assetParamSchema),
  zValidator('json', checkoutSchema),
  async (c) => {
    const csrfError = validatePortalCookieCsrfRequest(c);
    if (csrfError) {
      return c.json({ error: csrfError }, 403);
    }

    const auth = c.get('portalAuth');
    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');

    const [device] = await db
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.orgId, auth.user.orgId)))
      .limit(1);

    if (!device) {
      return c.json({ error: 'Asset not found' }, 404);
    }

    const [activeCheckout] = await db
      .select({ id: assetCheckouts.id, checkedOutTo: assetCheckouts.checkedOutTo })
      .from(assetCheckouts)
      .where(
        and(
          eq(assetCheckouts.deviceId, id),
          eq(assetCheckouts.orgId, auth.user.orgId),
          isNull(assetCheckouts.checkedInAt)
        )
      )
      .limit(1);

    if (activeCheckout) {
      return c.json({ error: 'Asset is already checked out' }, 409);
    }

    const now = new Date();
    const expectedReturnAt = payload.expectedReturnAt ? new Date(payload.expectedReturnAt) : null;

    const [checkout] = await db
      .insert(assetCheckouts)
      .values({
        orgId: auth.user.orgId,
        deviceId: id,
        checkedOutTo: auth.user.id,
        checkedOutToName: auth.user.name ?? auth.user.email,
        checkedOutAt: now,
        expectedReturnAt,
        checkoutNotes: payload.checkoutNotes,
        condition: payload.condition,
        createdAt: now,
        updatedAt: now
      })
      .returning({
        id: assetCheckouts.id,
        deviceId: assetCheckouts.deviceId,
        checkedOutTo: assetCheckouts.checkedOutTo,
        checkedOutAt: assetCheckouts.checkedOutAt,
        expectedReturnAt: assetCheckouts.expectedReturnAt,
        checkoutNotes: assetCheckouts.checkoutNotes,
        condition: assetCheckouts.condition
      });
    if (!checkout) {
      return c.json({ error: 'Failed to checkout asset' }, 500);
    }

    writePortalAudit(c, {
      orgId: auth.user.orgId,
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'portal.asset.checkout',
      resourceType: 'asset_checkout',
      resourceId: checkout.id,
      details: {
        deviceId: checkout.deviceId,
      },
    });

    return c.json({ checkout }, 201);
  }
);

assetRoutes.post(
  '/assets/:id/checkin',
  zValidator('param', assetParamSchema),
  zValidator('json', checkinSchema),
  async (c) => {
    const csrfError = validatePortalCookieCsrfRequest(c);
    if (csrfError) {
      return c.json({ error: csrfError }, 403);
    }

    const auth = c.get('portalAuth');
    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');

    const [activeCheckout] = await db
      .select({ id: assetCheckouts.id, checkedOutTo: assetCheckouts.checkedOutTo })
      .from(assetCheckouts)
      .where(
        and(
          eq(assetCheckouts.deviceId, id),
          eq(assetCheckouts.orgId, auth.user.orgId),
          isNull(assetCheckouts.checkedInAt)
        )
      )
      .limit(1);

    if (!activeCheckout) {
      return c.json({ error: 'Asset is not checked out' }, 400);
    }
    if (activeCheckout.checkedOutTo !== auth.user.id) {
      return c.json({ error: 'Only the contact who checked out this asset may check it in' }, 403);
    }

    const now = new Date();
    const [checkout] = await db
      .update(assetCheckouts)
      .set({
        checkedInAt: now,
        checkinNotes: payload.checkinNotes,
        condition: payload.condition,
        updatedAt: now
      })
      .where(and(
        eq(assetCheckouts.id, activeCheckout.id),
        eq(assetCheckouts.deviceId, id),
        eq(assetCheckouts.orgId, auth.user.orgId),
        eq(assetCheckouts.checkedOutTo, auth.user.id),
        isNull(assetCheckouts.checkedInAt),
      ))
      .returning({
        id: assetCheckouts.id,
        deviceId: assetCheckouts.deviceId,
        checkedInAt: assetCheckouts.checkedInAt,
        checkinNotes: assetCheckouts.checkinNotes,
        condition: assetCheckouts.condition
      });
    if (!checkout) {
      return c.json({ error: 'Asset checkout changed before it could be checked in' }, 409);
    }

    writePortalAudit(c, {
      orgId: auth.user.orgId,
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'portal.asset.checkin',
      resourceType: 'asset_checkout',
      resourceId: checkout.id,
      details: {
        deviceId: checkout.deviceId,
      },
    });

    return c.json({ checkout });
  }
);
